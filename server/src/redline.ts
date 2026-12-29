/**
 * A redline on disk, and the conversion between a canvas mark and an anchored
 * one.
 *
 * The format and the reasoning behind it are specified in
 * `roadmapping/markup-record.md`; this is that specification in code. The short
 * version:
 *
 * - One folder per redline, named with a ULID so the directory sorts by
 *   creation. `redline.json` is the reviewable part - intent, anchor,
 *   viewpoint, status - and `marks.json` is the machine-owned part.
 * - A mark stores its Excalidraw element verbatim *except* for its position,
 *   which cannot be verbatim: scene pixels are sheet-relative, and the whole
 *   point of anchoring is that a mark moves when its drawing does.
 * - Everything with a size is stored in plane metres, because a markup belongs
 *   to the building rather than to the page: position, extent, stroke width and
 *   text size all scale with the drawing when it is redrawn at another scale.
 *   Only style with no size in it - colour, fill, roughness, font family -
 *   rides along verbatim.
 *
 * Nothing here touches git. Files are written; committing is a person's act.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { MM_TO_PX, type Placement } from "./bonsaiLayout.js";
import {
  planePointToSheet,
  readDrawingView,
  sheetPointToPlane,
  type DrawingView,
  type Mat4,
  type PlacedRect,
  type PlanePoint,
} from "./viewpoint.js";

export const REDLINE_SCHEMA = "sketchspace.redline/1";
export const MARKS_SCHEMA = "sketchspace.marks/1";

/** Where redline folders live, relative to the project root. */
export const REDLINES_DIR = "redlines";

/**
 * Plane metres are rounded to six decimals - a micron - before being written.
 *
 * Far below anything a reviewer could mean, and it keeps float noise out of
 * diffs: without it a mark that was never touched can still come back with a
 * different sixteenth decimal and show up as a change.
 */
const PRECISION = 1e6;

export const round = (n: number): number => Math.round(n * PRECISION) / PRECISION;

/** A forge-verified author. Exactly one of this and `Guest` is set. */
export type Attribution = { forgeId: number; login: string };

/**
 * An author with no forge account.
 *
 * `source` is the distinction that matters: `invite` means the label came from
 * the share link, so whoever issued the link vouches for who holds it, while
 * `self` means the person typed it and it is worth recording and never
 * trusting. `link` answers *which invitation did this markup arrive through*,
 * which is what makes guest work accountable without an account.
 */
export type Guest = {
  label: string;
  source: "invite" | "self";
  link: string | null;
};

export type AnchorKind = "model" | "sheet";

export type RedlineStatus = "open" | "done";

export type Resolution = { by: Attribution | null; guest: Guest | null; at: string };

/** The forge issue a redline was promoted to, if any. */
export type IssueRef = {
  url: string;
  number: number;
  /** Explicitly a cache: the issue is authoritative once promoted. */
  cachedState: "open" | "closed";
  cachedAt: string;
};

export type Redline = {
  schema: typeof REDLINE_SCHEMA;
  id: string;
  /** The remark in one line. Null is allowed - a title is asked for at promotion. */
  note: string | null;
  author: Attribution | null;
  guest: Guest | null;
  created: string;
  status: RedlineStatus;
  resolved: Resolution | null;
  issue: IssueRef | null;
  anchor: {
    kind: AnchorKind;
    /** The drawing's IFC GlobalId, from `data-drawing`. Null for sheet-anchored. */
    drawing: string | null;
    visibility: "this-view" | "all-views";
    /** The `ifc:plane` this was drawn against, so camera drift is detectable. */
    plane: Mat4 | null;
  };
  viewpoint: {
    repo: string | null;
    ref: string;
    commit: string | null;
    model: string | null;
    elements: string[];
    camera: {
      position: [number, number, number];
      direction: [number, number, number];
      up: [number, number, number];
      scale: number;
    } | null;
    url: string | null;
  } | null;
  /** Provenance, not binding: which sheet the author was looking at. */
  /**
   * The sheet this was drawn on, and where its drawing sat at the time.
   *
   * `at` is the drawing's position in sheet millimetres when these marks were
   * last written. It is what tells a reader - and `reprojectBoard` - whether the
   * paper coordinates in the scene are still the ones this record was written
   * against. Without it the only way to ask that question is by comparing
   * timestamps across two machines' clocks, which is not a question anyone can
   * answer reliably.
   */
  drawnOn: { layout: string; scale: string | null; at: [number, number] | null } | null;
};

/**
 * One mark.
 *
 * `at` is the element's position: plane metres when `kind` is `model`, sheet
 * millimetres when it is `sheet`. `points` is present only for the element
 * types that have them, and is relative to `at` in the same units - which is
 * also how Excalidraw stores them, so the shape is unchanged.
 */
export type Mark = {
  id: string;
  kind: AnchorKind;
  at: [number, number];
  /**
   * The element's extent, in the same units as `at`, for shapes whose size *is*
   * their geometry - a rectangle, an ellipse, an image. See `extentOf`.
   */
  size?: [number, number];
  points?: [number, number][];
  /**
   * Stroke width in plane metres, when it could be measured.
   *
   * Absent on a record written before sizes scaled, and absent when the
   * placement is degenerate enough that a metre has no length on the paper. In
   * both cases the verbatim pixel value is still in `element` and is used.
   */
  stroke?: number;
  /** Font size in plane metres, on the same terms as `stroke`. */
  font?: number;
  /**
   * Arrowhead length in plane metres, for each end that carries one.
   *
   * Captured here rather than worked out when drawing, for the same reason as
   * `stroke` and `font`: a head is a size, so it belongs to the building. The
   * size itself is Excalidraw's - per head type, capped against the segment it
   * sits on - so what is stored is the head the reviewer actually saw, in units
   * that survive the drawing being reissued at another scale.
   *
   * Absent when the mark has no heads, and on a record written before this was
   * stored; see `redlineProjection.ts` for what happens then.
   */
  head?: { start?: number; end?: number };
  /** Set only when it differs from the redline's author. */
  by?: Attribution | null;
  byGuest?: Guest | null;
  /** The Excalidraw element, less its position. */
  element: Record<string, unknown>;
};

export type MarkFile = {
  schema: typeof MARKS_SCHEMA;
  redline: string;
  units: { position: "plane-metres" | "sheet-millimetres"; size: "plane-metres" };
  marks: Mark[];
};

/* -------------------------- which drawing is under -------------------------- */

/**
 * The drawing under a point on a sheet, and its projection.
 *
 * Reversed, so the topmost placement wins: a sheet paints in document order, and
 * where two drawings overlap the one drawn last is the one being looked at.
 * Placements without a projection - a titleblock, a schedule, a view-title, an
 * SVG drawn by hand - are skipped rather than refused, because a mark there is
 * legitimately sheet-anchored and saying "not a drawing" is the right answer.
 *
 * Shared by the Alt+click probe and the redline writer, which ask the same
 * question for different reasons: what did the reader point at, and what is this
 * mark anchored to.
 */
export const drawingUnder = (
  placements: readonly Placement[],
  sheetXMm: number,
  sheetYMm: number,
): { placed: Placement; view: DrawingView } | null => {
  for (let i = placements.length - 1; i >= 0; i--) {
    const placed = placements[i]!;
    if (
      placed.kind !== "drawing" ||
      sheetXMm < placed.x ||
      sheetXMm > placed.x + placed.width ||
      sheetYMm < placed.y ||
      sheetYMm > placed.y + placed.height
    ) {
      continue;
    }
    const view = readDrawingView(placed.href);
    if (view) {
      return { placed, view };
    }
  }
  return null;
};

/** A rectangle on the sheet, in millimetres, with its sides the right way round. */
export type SheetBox = { x: number; y: number; width: number; height: number };

const normalise = (box: SheetBox): SheetBox => ({
  x: Math.min(box.x, box.x + box.width),
  y: Math.min(box.y, box.y + box.height),
  width: Math.abs(box.width),
  height: Math.abs(box.height),
});

const overlapArea = (box: SheetBox, placed: Placement): number => {
  const across = Math.min(box.x + box.width, placed.x + placed.width) - Math.max(box.x, placed.x);
  const down = Math.min(box.y + box.height, placed.y + placed.height) - Math.max(box.y, placed.y);
  return across > 0 && down > 0 ? across * down : 0;
};

/**
 * The drawing a redline is about, given the rectangles its marks occupy.
 *
 * `drawingUnder` asks about a point, which is the right question for a click
 * and the wrong one for a remark. A cloud drawn around the corner of a plan, an
 * arrow starting in the margin and ending on a wall, a note bracketed to a
 * detail - each has a corner outside the drawing, and anchoring on the corner
 * filed them as sheet marks, so they never reached the model or Bonsai.
 *
 * Two passes, in this order:
 *
 * 1. **A mark whose own anchor lands on a drawing settles it**, taken in scene
 *    order, so the common case is decided exactly as before and a zero-area
 *    mark - a dot, a single-point path - still has a say.
 * 2. **Otherwise the drawing the marks overlap most**, summed over every mark,
 *    topmost winning a tie. A remark spanning two drawings is one remark about
 *    the one it mostly covers, which beats splitting it or dropping it.
 *
 * Still null when nothing is touched at all: that mark is sheet-anchored, and
 * saying so is right.
 */
export const drawingForMarks = (
  placements: readonly Placement[],
  boxes: readonly SheetBox[],
): { placed: Placement; view: DrawingView } | null => {
  for (const box of boxes) {
    const found = drawingUnder(placements, box.x, box.y);
    if (found) {
      return found;
    }
  }

  const ranked: { placed: Placement; area: number }[] = [];
  for (let i = placements.length - 1; i >= 0; i--) {
    const placed = placements[i]!;
    if (placed.kind !== "drawing") {
      continue;
    }
    const area = boxes.reduce((sum, box) => sum + overlapArea(normalise(box), placed), 0);
    if (area > 0) {
      ranked.push({ placed, area });
    }
  }
  // Stable, so the reverse document order above breaks ties: the topmost wins.
  ranked.sort((a, b) => b.area - a.area);

  for (const { placed } of ranked) {
    const view = readDrawingView(placed.href);
    if (view) {
      return { placed, view };
    }
  }
  return null;
};

/* ------------------------------ scene <-> mark ----------------------------- */

/**
 * The scene element a mark is made from and turns back into.
 *
 * Only the fields this module moves are named; everything else rides along in
 * `element` untouched, which is the point.
 */
export type SceneMark = {
  id: string;
  x: number;
  y: number;
  points?: readonly (readonly [number, number])[];
  [key: string]: unknown;
};

/** Fields that are the canvas's business and are never stored. */
const TRANSIENT = new Set([
  "id",
  "x",
  "y",
  "points",
  "version",
  "versionNonce",
  "updated",
  "seed",
  "isDeleted",
  "customData",
]);

/**
 * How an element's size is decided, which is not the same question for all of
 * them.
 *
 * `width` and `height` look like style and are not: for some elements they
 * *are* the geometry, and storing them verbatim in scene pixels would mean a
 * rectangle coming back the same size on paper whatever the scale - the exact
 * thing this format exists to prevent. Two cases:
 *
 * - **`points`** - a line, arrow or freehand stroke. The extent is implied by
 *   the points, which are already anchored, so width and height are derived and
 *   are recomputed on the way back rather than stored at all.
 * - **`model`** - everything else, text included. Nothing else says how big it
 *   is, so the extent is converted to plane metres like any other geometry and
 *   comes back scaled to whatever the drawing now is. For text that only holds
 *   together because `font` scales by the same factor: a box sized for 20 px
 *   type around 10 px type would be wrong in a more visible way than either.
 */
const extentOf = (element: SceneMark): "points" | "model" =>
  element.points ? "points" : "model";

/**
 * How long Excalidraw draws each head type, in canvas pixels.
 *
 * Its own numbers, from `getArrowheadSize` in `packages/element/src/bounds.ts`.
 * Copied rather than imported because the server does not load the editor, and
 * the point of storing a head size at all is to record what the reviewer saw.
 */
const HEAD_PX: Record<string, number> = {
  arrow: 25,
  diamond: 12,
  diamond_outline: 12,
};
const HEAD_PX_DEFAULT = 15;

/**
 * Excalidraw shrinks a head on a short arrow so it does not swallow the line,
 * against the length of the segment it sits on rather than the whole shaft.
 */
const headCapFactor = (kind: string): number =>
  kind === "diamond" || kind === "diamond_outline" ? 0.25 : 0.5;

/**
 * The length of one head in canvas pixels, as drawn.
 *
 * `points` are the element's own, so this is measured on the segment the head
 * is on: the last for an end head, the first for a start head.
 */
const headPixels = (
  kind: string,
  points: readonly (readonly [number, number])[],
  atEnd: boolean,
): number => {
  const [tip, next] = atEnd
    ? [points[points.length - 1]!, points[points.length - 2]!]
    : [points[0]!, points[1]!];
  const segment = Math.hypot(tip[0] - next[0], tip[1] - next[1]);
  const size = HEAD_PX[kind] ?? HEAD_PX_DEFAULT;
  return Math.min(size, segment * headCapFactor(kind));
};

/**
 * The arrowhead lengths of an element, in plane metres.
 *
 * Undefined when it has no heads, so the field stays off a mark that is not an
 * arrow rather than being written as an empty object.
 */
const headOf = (
  element: SceneMark,
  perMetre: number,
): { start?: number; end?: number } | undefined => {
  const points = element.points;
  if (!points || points.length < 2) {
    return undefined;
  }
  const head: { start?: number; end?: number } = {};
  const start = element.startArrowhead;
  const end = element.endArrowhead;
  if (typeof end === "string" && end !== "none") {
    head.end = round(headPixels(end, points, true) / perMetre);
  }
  if (typeof start === "string" && start !== "none") {
    head.start = round(headPixels(start, points, false) / perMetre);
  }
  return head.start === undefined && head.end === undefined ? undefined : head;
};

/**
 * Scene pixels per metre on the drawing's plane, at this placement.
 *
 * This is what turns a stroke width or a font size - both in pixels, both
 * belonging to the building now rather than to the page - into something that
 * survives a rescale.
 *
 * Measured through the mapping rather than read off `ifc:matrix3`, so it
 * accounts for the rectangle the sheet gives the drawing as well as the scale
 * the drawing was projected at. Those are two independent factors and only
 * their product is visible on paper.
 *
 * The scalar is the square root of the Jacobian's determinant - the factor an
 * area is multiplied by, rooted. For the uniform mapping a drawing normally has
 * it is simply that uniform factor; for a stretched one it is the middle of the
 * two, which is the conventional answer for a stroke under an affine map and
 * the only single number that can be right at all.
 *
 * Null when a metre has no length on the paper - a degenerate placement, a
 * zero-width rectangle - because dividing by it would poison the record.
 */
const pixelsPerMetre = (view: DrawingView, placed: PlacedRect): number | null => {
  const at = planePointToSheet(view, placed, { u: 0, v: 0 });
  const alongU = planePointToSheet(view, placed, { u: 1, v: 0 });
  const alongV = planePointToSheet(view, placed, { u: 0, v: 1 });
  const det =
    (alongU.x - at.x) * (alongV.y - at.y) - (alongV.x - at.x) * (alongU.y - at.y);
  const perMm = Math.sqrt(Math.abs(det));
  return Number.isFinite(perMm) && perMm > 1e-9 ? perMm * MM_TO_PX : null;
};

/** A number off an element whose shape is not known. */
const numberOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const elementBody = (element: SceneMark): Record<string, unknown> => {
  const body: Record<string, unknown> = {};
  for (const key of Object.keys(element).sort()) {
    if (!TRANSIENT.has(key)) {
      body[key] = element[key];
    }
  }
  return body;
};

/**
 * A scene element to an anchored mark.
 *
 * Scene pixels are sheet millimetres times `MM_TO_PX` with no origin offset -
 * the same conversion *Add to Sheet* uses to place a drawing where you click -
 * so the route is pixels to sheet millimetres to plane metres.
 *
 * Returns null when the element is not over the drawing. That is not a failure:
 * a mark on open paper is legitimately sheet-anchored, and the caller decides
 * which it meant.
 */
export const markFromElement = (
  view: DrawingView,
  placed: PlacedRect,
  element: SceneMark,
): Mark | null => {
  const origin = sheetPointToPlane(view, placed, element.x / MM_TO_PX, element.y / MM_TO_PX);
  if (!origin) {
    return null;
  }

  const mark: Mark = {
    id: element.id,
    kind: "model",
    at: [round(origin.u), round(origin.v)],
    element: elementBody(element),
  };

  const extent = extentOf(element);
  // Derived from the points, or stored as `size` below - either way the
  // pixel values would be stale the moment the drawing is redrawn.
  delete mark.element.width;
  delete mark.element.height;

  // Stroke width and font size are geometry too, by the same argument: a markup
  // is drawn on the building, so it is redrawn at whatever scale the building
  // is. Left in `element` verbatim when a metre cannot be measured, which is
  // the only honest fallback - a width of zero is not a thinner line.
  const perMetre = pixelsPerMetre(view, placed);
  if (perMetre !== null) {
    const strokeWidth = numberOf(element.strokeWidth);
    if (strokeWidth !== null) {
      mark.stroke = round(strokeWidth / perMetre);
      delete mark.element.strokeWidth;
    }
    const fontSize = numberOf(element.fontSize);
    if (fontSize !== null) {
      mark.font = round(fontSize / perMetre);
      delete mark.element.fontSize;
    }
    // The head type stays in `element` - it is notation, not a size - while how
    // big it was drawn becomes building metres like everything else.
    const head = headOf(element, perMetre);
    if (head) {
      mark.head = head;
    }
  }

  if (extent === "model") {
    const w = typeof element.width === "number" ? element.width : 0;
    const h = typeof element.height === "number" ? element.height : 0;
    const far = sheetPointToPlane(
      view,
      placed,
      (element.x + w) / MM_TO_PX,
      (element.y + h) / MM_TO_PX,
    );
    // Null only on a degenerate placement. A corner past the edge of the
    // drawing is converted like any other: a box drawn half off the plan is
    // half off the plan, not a box of unknown size.
    if (far) {
      mark.size = [round(far.u - origin.u), round(far.v - origin.v)];
    }
  }

  if (element.points) {
    // Points are relative to the element's own origin, in both frames, so each
    // is converted as an absolute position and then re-relativised. Scaling the
    // offsets directly would be wrong the moment a plane is not axis-aligned.
    mark.points = element.points.map(([dx, dy]) => {
      const p = sheetPointToPlane(
        view,
        placed,
        (element.x + dx) / MM_TO_PX,
        (element.y + dy) / MM_TO_PX,
      );
      // A vertex past the edge of the drawing used to come back null and was
      // stored as [0, 0] - which is not "unknown", it is the anchor, so a
      // stroke leaving the drawing collapsed onto its own first point. Only a
      // degenerate placement can refuse now, and then the whole mark is gone
      // before this line.
      return p ? [round(p.u - origin.u), round(p.v - origin.v)] : [0, 0];
    });
  }

  return mark;
};

/**
 * An anchored mark back to a scene element.
 *
 * The inverse, run on every render: this is what makes a mark follow its drawing
 * when the drawing is moved, rescaled or regenerated. `inside` is false when the
 * anchor has drifted off the edge of the drawing it belongs to - the element is
 * still returned, because that is a thing to show and flag rather than drop.
 */
export const elementFromMark = (
  view: DrawingView,
  placed: PlacedRect,
  mark: Mark,
): { element: SceneMark; inside: boolean } => {
  const at: PlanePoint = { u: mark.at[0], v: mark.at[1] };
  const origin = planePointToSheet(view, placed, at);

  const element: SceneMark = {
    ...mark.element,
    id: mark.id,
    x: origin.x * MM_TO_PX,
    y: origin.y * MM_TO_PX,
  };

  // Before the extent, because a text box is sized for the type inside it and
  // both come off the same factor.
  const perMetre = pixelsPerMetre(view, placed);
  if (perMetre !== null) {
    if (typeof mark.stroke === "number") {
      element.strokeWidth = mark.stroke * perMetre;
    }
    if (typeof mark.font === "number") {
      element.fontSize = mark.font * perMetre;
    }
  }

  if (mark.points) {
    const points = mark.points.map(([du, dv]) => {
      const p = planePointToSheet(view, placed, { u: at.u + du, v: at.v + dv });
      return [(p.x - origin.x) * MM_TO_PX, (p.y - origin.y) * MM_TO_PX] as [number, number];
    });
    element.points = points;
    // Recomputed, never stored: the extent of a stroke is its points, and a
    // width left over from another scale is worse than no width at all.
    element.width = Math.max(...points.map((p) => p[0])) - Math.min(...points.map((p) => p[0]));
    element.height = Math.max(...points.map((p) => p[1])) - Math.min(...points.map((p) => p[1]));
  } else if (mark.size) {
    const far = planePointToSheet(view, placed, {
      u: at.u + mark.size[0],
      v: at.v + mark.size[1],
    });
    element.width = (far.x - origin.x) * MM_TO_PX;
    element.height = (far.y - origin.y) * MM_TO_PX;
  }

  return { element, inside: origin.inside };
};

/* -------------------------------- on disk --------------------------------- */

/**
 * Written with a trailing newline and two-space indent, keys in the order the
 * type declares them, so a diff shows what changed rather than a reflow.
 */
const asJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export const redlineDir = (projectRoot: string, id: string): string =>
  path.join(projectRoot, REDLINES_DIR, id);

export const writeRedline = (
  projectRoot: string,
  redline: Redline,
  marks: Mark[],
): string => {
  const dir = redlineDir(projectRoot, redline.id);
  mkdirSync(dir, { recursive: true });

  const file: MarkFile = {
    schema: MARKS_SCHEMA,
    redline: redline.id,
    units: {
      position: redline.anchor.kind === "sheet" ? "sheet-millimetres" : "plane-metres",
      size: "plane-metres",
    },
    marks,
  };

  writeFileSync(path.join(dir, "redline.json"), asJson(redline), "utf8");
  writeFileSync(path.join(dir, "marks.json"), asJson(file), "utf8");
  return dir;
};

/** The bytes one image mark refers to, ready to be stored beside its record. */
export type MarkImage = { fileId: string; extension: string; bytes: Buffer };

/** Where a record keeps the images its marks refer to. */
export const redlineImagesDir = (projectRoot: string, id: string): string =>
  path.join(redlineDir(projectRoot, id), "images");

/**
 * The file an image mark's bytes are in, or null when they were never stored.
 *
 * Found by `fileId` rather than by a path written on the mark, deliberately:
 * the element already carries `fileId`, so a stored path would be a second copy
 * of the same fact - one that every rebuild of a mark from the scene would have
 * to remember to carry, and would silently drop when it did not. The extension
 * is whatever the image is, hence a search rather than a join.
 */
export const redlineImageFor = (
  projectRoot: string,
  id: string,
  fileId: string,
): string | null => {
  const dir = redlineImagesDir(projectRoot, id);
  if (!existsSync(dir)) {
    return null;
  }
  const found = readdirSync(dir).find(
    (name) => name === fileId || name.startsWith(`${fileId}.`),
  );
  return found ? path.join(dir, found) : null;
};

/**
 * Store the images a record's marks refer to, and drop the ones they no longer
 * do.
 *
 * **A redline has to be self-contained.** The bytes live in the server's data
 * directory, keyed by board, which is not somewhere the project repo can reach:
 * restore a backup without `--assets` and the mark would survive while its image
 * did not, and a Blender asked to draw it has no path to open. A copy beside the
 * record fixes both, and costs a duplicate of something small.
 *
 * Ids are content hashes, so a file that is already there is already right and
 * is left alone - this runs on every autosave, and rewriting bytes would churn
 * git and Dropbox for nothing.
 *
 * Call it only from a writer that has seen the record's *whole* mark set.
 * Pruning against a partial set would delete images still in use.
 */
export const syncRedlineImages = (
  projectRoot: string,
  id: string,
  images: readonly MarkImage[],
): void => {
  const dir = redlineImagesDir(projectRoot, id);
  const wanted = new Map(images.map((image) => [`${image.fileId}${image.extension}`, image]));

  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (!wanted.has(name)) {
        rmSync(path.join(dir, name), { force: true });
      }
    }
  }
  if (wanted.size === 0) {
    // Nothing to keep: take the folder with it, so a record that never had an
    // image looks no different from one whose image was deleted.
    rmSync(dir, { recursive: true, force: true });
    return;
  }

  mkdirSync(dir, { recursive: true });
  for (const [name, image] of wanted) {
    const file = path.join(dir, name);
    if (!existsSync(file)) {
      writeFileSync(file, image.bytes);
    }
  }
};

export const readRedline = (
  projectRoot: string,
  id: string,
): { redline: Redline; marks: Mark[] } | null => {
  const dir = redlineDir(projectRoot, id);
  const head = path.join(dir, "redline.json");
  const body = path.join(dir, "marks.json");
  if (!existsSync(head) || !existsSync(body)) {
    return null;
  }

  const redline = JSON.parse(readFileSync(head, "utf8")) as Redline;
  const file = JSON.parse(readFileSync(body, "utf8")) as MarkFile;
  if (redline.schema !== REDLINE_SCHEMA || file.schema !== MARKS_SCHEMA) {
    return null;
  }
  return { redline, marks: file.marks ?? [] };
};

/** Every redline in a project, newest first - which is ULID order, reversed. */
export const listRedlines = (projectRoot: string): string[] => {
  const dir = path.join(projectRoot, REDLINES_DIR);
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse();
};

/**
 * Is this redline displayed anywhere?
 *
 * Orphanhood is derived, never stored: a stored flag would go stale the moment
 * the drawing is re-placed, and it would collide with the lifecycle, since a
 * `done` redline whose drawing is gone is both at once. `placedDrawings` is the
 * set of `data-drawing` GlobalIds across the project's sheets.
 */
export const isOrphaned = (redline: Redline, placedDrawings: ReadonlySet<string>): boolean =>
  redline.anchor.kind === "model" &&
  (!redline.anchor.drawing || !placedDrawings.has(redline.anchor.drawing));
