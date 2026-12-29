/**
 * Redlines, projected for Bonsai to draw in the viewport.
 *
 * Phase 3 of `roadmapping/annotations-scope-and-way-forward.md`: the marks a
 * reviewer drew on a sheet, shown in the drawing camera view of the Blender
 * holding that model. Bonsai has a 2,200-line GPU decorator system already, so
 * this is a feed for a new subclass rather than new machinery.
 *
 * **Everything hard is done on this side.** Blender receives coordinates it can
 * draw and nothing else: no planes, no matrices, no inversions. The split of
 * units follows what Bonsai's own decorators want:
 *
 * - **Geometry in world metres**, because `worldspace_to_winspace` is the
 *   conversion every decorator starts with and the camera is already placed in
 *   the model.
 * - **Stroke widths and type sizes in paper millimetres**, because
 *   `draw_label` takes `font_size_mm` and `line_width` is converted through
 *   `get_viewport_drawing_scale`. Paper millimetres is also the unit a reviewer
 *   was working in when they picked a pen.
 *
 * Which means the scale factor is the *drawing's own*, taken from `ifc:matrix3`
 * - not the one a sheet gives it. In Blender the drawing is viewed at the scale
 * it was projected at; the rectangle some sheet puts it in has no meaning there.
 *
 * Nothing here reads the canvas. A redline is read from its record, which is
 * the only thing that knows where a mark is in the building.
 */
import { MM_TO_PX } from "./bonsaiLayout.js";
import { planePointToModel, type DrawingView } from "./viewpoint.js";

import type { Mark, Redline } from "./redline.js";

/** A point in the model, in metres, as Bonsai's decorators want it. */
export type WorldPoint = [number, number, number];

export type RedlineShape =
  | {
      kind: "polyline";
      points: WorldPoint[];
      /** Whether the last point joins the first. Saves repeating it. */
      closed: boolean;
      /** Pen width in paper millimetres. */
      widthMm: number;
      /** `#rrggbb`, as Excalidraw stores it. */
      colour: string;
      /** 0-1, from the element's own opacity. */
      alpha: number;
    }
  | {
      kind: "image";
      /**
       * The picture's own four corners, in this order: top-left, top-right,
       * bottom-right, bottom-left - as the *canvas* sees them, which is what
       * makes the texture come out the right way up.
       *
       * The plane's v axis may run either way against the sheet's, so a renderer
       * that worked out its own corners from a box would have the picture
       * upside down on half of all drawings. These are built from the element's
       * own offsets, so the order holds whichever way the plane runs.
       */
      corners: [WorldPoint, WorldPoint, WorldPoint, WorldPoint];
      /** An absolute path to the image stored beside the record. */
      path: string;
      alpha: number;
    }
  | {
      kind: "text";
      /** The top-left of the text box, the corner Excalidraw positions from. */
      at: WorldPoint;
      text: string;
      /** Cap height in paper millimetres. */
      sizeMm: number;
      colour: string;
      alpha: number;
    };

/** One remark, as Blender needs to see it. */
export type RedlineOverlay = {
  /** The IFC GlobalId of the drawing it is anchored to - Blender's lookup key. */
  drawing: string;
  /** The redline's ULID, so a later selection or resolve can name it. */
  id: string;
  note: string | null;
  status: string;
  shapes: RedlineShape[];
};

/**
 * Paper millimetres per metre on the plane, from the drawing's own projection.
 *
 * The root of the Jacobian's determinant, for the same reason as in
 * `redline.ts`: it is the conventional scalar for a stroke under an affine map,
 * and the only single number that can be right for a non-uniform one. Here it
 * is read off `ifc:matrix3` alone, with no placement involved - see the note at
 * the top of this file.
 */
const paperPerMetre = (view: DrawingView): number => {
  const [[a, b], [c, d]] = view.matrix3;
  return Math.sqrt(Math.abs(a * d - b * c));
};

/** `opacity` is 0-100 in Excalidraw and 0-1 everywhere a shader is involved. */
const alphaOf = (element: Record<string, unknown>): number => {
  const opacity = element.opacity;
  return typeof opacity === "number" ? Math.max(0, Math.min(1, opacity / 100)) : 1;
};

const colourOf = (element: Record<string, unknown>): string => {
  const stroke = element.strokeColor;
  return typeof stroke === "string" && /^#[0-9a-fA-F]{6}$/.test(stroke) ? stroke : "#e03131";
};

/** How many segments an ellipse becomes. Enough that a cloud reads as round. */
const ELLIPSE_SEGMENTS = 48;

/**
 * How long an arrowhead is on a record that does not say, in paper millimetres.
 *
 * A head's length is normally stored in plane metres, like the pen and the type
 * size, so it scales with the building along with everything else in a markup.
 * This is only the fallback for a record written before it was stored - the same
 * situation as `stroke` and `font` falling back to the element's pixel value,
 * and the same bargain: a head that does not scale beats an arrow with no head.
 */
const HEAD_FALLBACK_MM = 3;

/** Half-angle of a barbed head, close enough to Excalidraw's own look. */
const BARB_RADIANS = Math.PI / 6;

/** Segments in a round head. Few, because it is never more than a few mm across. */
const HEAD_CIRCLE_SEGMENTS = 16;

/**
 * The outline of a mark, in plane metres, relative to its anchor.
 *
 * Returning offsets rather than absolute points keeps this independent of the
 * plane, so the shape of each element type is stated once and the conversion to
 * the model happens in one place below.
 *
 * `null` for a mark whose shape cannot be worked out - a type this does not
 * know, or one with no stored extent. Deliberately not a fallback box: a
 * rectangle drawn where a reviewer drew something else is a wrong answer, and a
 * mark that simply does not appear in Blender is a missing one.
 */
const outlineOf = (mark: Mark): { points: [number, number][]; closed: boolean } | null => {
  if (mark.points && mark.points.length >= 2) {
    const first = mark.points[0]!;
    const last = mark.points[mark.points.length - 1]!;
    // Excalidraw repeats the first point to close a shape; the overlay says
    // `closed` instead, so a renderer need not special-case a duplicate vertex.
    const closed =
      mark.points.length > 2 &&
      Math.abs(first[0] - last[0]) < 1e-9 &&
      Math.abs(first[1] - last[1]) < 1e-9;
    return {
      points: closed ? mark.points.slice(0, -1) : [...mark.points],
      closed,
    };
  }

  const size = mark.size;
  if (!size) {
    return null;
  }
  const [w, h] = size;
  const type = mark.element.type;

  if (type === "rectangle" || type === "image" || type === "frame") {
    return {
      points: [
        [0, 0],
        [w, 0],
        [w, h],
        [0, h],
      ],
      closed: true,
    };
  }
  if (type === "diamond") {
    return {
      points: [
        [w / 2, 0],
        [w, h / 2],
        [w / 2, h],
        [0, h / 2],
      ],
      closed: true,
    };
  }
  if (type === "ellipse") {
    const points: [number, number][] = [];
    for (let i = 0; i < ELLIPSE_SEGMENTS; i++) {
      const t = (i / ELLIPSE_SEGMENTS) * 2 * Math.PI;
      points.push([(w / 2) * (1 + Math.cos(t)), (h / 2) * (1 + Math.sin(t))]);
    }
    return { points, closed: true };
  }
  return null;
};

/** A point or direction on the plane, in metres. The plane's own u/v. */
type PlaneVec = [number, number];

/** An outline in plane metres, relative to a mark's anchor. */
type Outline = { points: PlaneVec[]; closed: boolean };

/**
 * `none` and a missing field both mean no head. Any other string is a head type
 * `headOutline` either knows or declines.
 */
const headKindOf = (value: unknown): string | null =>
  typeof value === "string" && value !== "none" ? value : null;

/**
 * The outward unit direction of a shaft at one of its ends.
 *
 * Walks in from `from` until it finds a point that is not coincident with the
 * tip, so a repeated vertex - which a freehand arrow can easily have - does not
 * leave the head pointing nowhere. `null` when every point is the same point.
 */
const directionAt = (points: PlaneVec[], from: number, step: number): PlaneVec | null => {
  const tip = points[from]!;
  for (let i = from + step; i >= 0 && i < points.length; i += step) {
    const dx = tip[0] - points[i]![0];
    const dy = tip[1] - points[i]![1];
    const length = Math.hypot(dx, dy);
    if (length > 1e-12) {
      return [dx / length, dy / length];
    }
  }
  return null;
};

/**
 * One arrowhead, in plane metres relative to the mark's anchor.
 *
 * `tip` is the end of the shaft and `dir` points out along it, so the start and
 * end of an arrow differ only in what is passed in here.
 *
 * `null` for a head this does not know - `crowfoot_many` and whatever
 * Excalidraw adds next. A head drawn as the wrong shape is a worse answer than
 * one that is missing, which is the rule `outlineOf` follows too.
 */
const headOutline = (kind: string, tip: PlaneVec, dir: PlaneVec, length: number): Outline | null => {
  const perp: PlaneVec = [-dir[1], dir[0]];
  // Back along the shaft by `in`, then across it by `across`.
  const at = (into: number, across: number): PlaneVec => [
    tip[0] - dir[0] * into + perp[0] * across,
    tip[1] - dir[1] * into + perp[1] * across,
  ];

  switch (kind) {
    case "arrow": {
      const back = length * Math.cos(BARB_RADIANS);
      const out = length * Math.sin(BARB_RADIANS);
      return { points: [at(back, out), tip, at(back, -out)], closed: false };
    }
    case "triangle":
    case "triangle_outline":
      return { points: [tip, at(length, length / 2), at(length, -length / 2)], closed: true };
    case "diamond":
    case "diamond_outline":
      return {
        points: [tip, at(length / 2, length / 2), at(length, 0), at(length / 2, -length / 2)],
        closed: true,
      };
    case "dot":
    case "circle":
    case "circle_outline": {
      // Centred a radius back from the tip, so the circle touches the end of
      // the shaft rather than overshooting it.
      const r = length / 2;
      const points: PlaneVec[] = [];
      for (let i = 0; i < HEAD_CIRCLE_SEGMENTS; i++) {
        const t = (i / HEAD_CIRCLE_SEGMENTS) * 2 * Math.PI;
        points.push([tip[0] - dir[0] * r + r * Math.cos(t), tip[1] - dir[1] * r + r * Math.sin(t)]);
      }
      return { points, closed: true };
    }
    case "bar":
      return { points: [at(0, length / 2), at(0, -length / 2)], closed: false };
    default:
      return null;
  }
};

/**
 * The arrowheads of a mark, in plane metres relative to its anchor.
 *
 * Only an open shaft has ends to put one on: a closed stroke has none, and a
 * mark whose extent *is* its geometry - a rectangle, an ellipse - is not a line.
 *
 * The length comes from the record, in plane metres, so it is the head the
 * reviewer drew: Excalidraw's own size for that head type, already capped
 * against the segment it sits on, measured at the scale it was drawn at. Nothing
 * is recomputed or re-capped here, because the geometry it would be capped
 * against is the same geometry it was capped against then.
 */
const headOutlines = (mark: Mark, shaft: Outline, perMetre: number): Outline[] => {
  if (shaft.closed || shaft.points.length < 2) {
    return [];
  }
  const start = headKindOf(mark.element.startArrowhead);
  const end = headKindOf(mark.element.endArrowhead);
  if (!start && !end) {
    return [];
  }

  /** Plane metres, from the record, or the paper-sized fallback. */
  const lengthOf = (stored: number | undefined): number | null => {
    if (typeof stored === "number" && stored > 0) {
      return stored;
    }
    return perMetre > 0 ? HEAD_FALLBACK_MM / perMetre : null;
  };

  const heads: Outline[] = [];
  for (const [kind, stored, from, step] of [
    [end, mark.head?.end, shaft.points.length - 1, -1],
    [start, mark.head?.start, 0, 1],
  ] as const) {
    if (!kind) {
      continue;
    }
    const length = lengthOf(stored);
    const dir = length === null ? null : directionAt(shaft.points, from, step);
    const head = dir && headOutline(kind, shaft.points[from]!, dir, length!);
    if (head) {
      heads.push(head);
    }
  }
  return heads;
};

const asWorld = (view: DrawingView, u: number, v: number): WorldPoint => {
  const p = planePointToModel(view, { u, v });
  return [p.x, p.y, p.z];
};

/**
 * The body of one mark - its shaft, its outline or its text - or null when that
 * cannot be worked out.
 *
 * This is not what a renderer wants: an arrow's heads are shapes of their own.
 * Use `shapesOf`, which is this plus those.
 */
export const shapeOf = (view: DrawingView, mark: Mark): RedlineShape | null => {
  const perMetre = paperPerMetre(view);
  const colour = colourOf(mark.element);
  const alpha = alphaOf(mark.element);

  if (mark.element.type === "text") {
    const text = mark.element.text;
    if (typeof text !== "string" || text.trim() === "") {
      return null;
    }
    return {
      kind: "text",
      at: asWorld(view, mark.at[0], mark.at[1]),
      text,
      // `font` is the plane-metre size; absent on a record written before sizes
      // scaled, where the pixel value in the element is all there is.
      sizeMm:
        typeof mark.font === "number"
          ? mark.font * perMetre
          : typeof mark.element.fontSize === "number"
            ? mark.element.fontSize / MM_TO_PX
            : 2.5,
      colour,
      alpha,
    };
  }

  const outline = outlineOf(mark);
  if (!outline) {
    return null;
  }
  return {
    kind: "polyline",
    points: outline.points.map(([du, dv]) => asWorld(view, mark.at[0] + du, mark.at[1] + dv)),
    closed: outline.closed,
    widthMm:
      typeof mark.stroke === "number"
        ? mark.stroke * perMetre
        : typeof mark.element.strokeWidth === "number"
          ? mark.element.strokeWidth / MM_TO_PX
          : 0.35,
    colour,
    alpha,
  };
};

/**
 * Everything one mark draws: its body, then any arrowheads.
 *
 * A head is a separate polyline rather than part of the shaft because it is a
 * different shape from the line it sits on - a barbed head is open, a triangle
 * is closed, and the shaft is neither. It inherits the body's pen, colour and
 * opacity, because it is the same stroke of the same pen.
 *
 * A filled head comes back as an outline: Bonsai's decorators draw line
 * geometry, so there is nothing to fill it with. That is a visible difference
 * from the canvas for `triangle` and `dot`, and the honest alternative - not
 * drawing the head at all - is worse.
 */
/**
 * Where the bytes of an image mark are, given the element's `fileId`.
 *
 * Injected rather than looked up here, because this module reads no files: it
 * is the arithmetic, and `check:redline` exercises it with nothing but a layout.
 * `null` for an image whose copy is not beside the record - an old record, or an
 * asset that could not be read - and then the mark falls back to its outline, so
 * the remark still appears as the box it occupies.
 */
export type ImageResolver = (fileId: string) => string | null;

/** The picture of an image mark, or null when there is nothing to draw it with. */
const imageShapeOf = (
  view: DrawingView,
  mark: Mark,
  resolve: ImageResolver | undefined,
): RedlineShape | null => {
  const fileId = mark.element.fileId;
  if (mark.element.type !== "image" || typeof fileId !== "string" || !resolve || !mark.size) {
    return null;
  }
  const file = resolve(fileId);
  if (!file) {
    return null;
  }
  const [w, h] = mark.size;
  const corner = (du: number, dv: number): WorldPoint =>
    asWorld(view, mark.at[0] + du, mark.at[1] + dv);
  return {
    kind: "image",
    // Canvas order: an element's offsets run from its top-left corner, so these
    // are the picture's corners whatever the plane does with them.
    corners: [corner(0, 0), corner(w, 0), corner(w, h), corner(0, h)],
    path: file,
    alpha: alphaOf(mark.element),
  };
};

export const shapesOf = (
  view: DrawingView,
  mark: Mark,
  resolveImage?: ImageResolver,
): RedlineShape[] => {
  const picture = imageShapeOf(view, mark, resolveImage);
  if (picture) {
    return [picture];
  }
  const body = shapeOf(view, mark);
  if (!body) {
    return [];
  }
  if (body.kind !== "polyline") {
    return [body];
  }
  const shaft = outlineOf(mark);
  if (!shaft) {
    return [body];
  }
  return [
    body,
    ...headOutlines(mark, shaft, paperPerMetre(view)).map(
      (head): RedlineShape => ({
        kind: "polyline",
        points: head.points.map(([du, dv]) => asWorld(view, mark.at[0] + du, mark.at[1] + dv)),
        closed: head.closed,
        widthMm: body.widthMm,
        colour: body.colour,
        alpha: body.alpha,
      }),
    ),
  ];
};

/**
 * A record to an overlay.
 *
 * Nothing in this module reads a database, a layout or the canvas, and that is
 * deliberate: it is the part with arithmetic in it, so it has to be checkable
 * without a server - `check:redline` runs with no password, no port and no
 * Blender. Finding which drawing a record belongs to is the caller's job.
 */
export const overlayFromRecord = (
  view: DrawingView,
  redline: Redline,
  marks: Mark[],
  resolveImage?: ImageResolver,
): RedlineOverlay | null => {
  const shapes = marks.flatMap((mark) => shapesOf(view, mark, resolveImage));
  if (shapes.length === 0 || !redline.anchor.drawing) {
    return null;
  }
  return {
    drawing: redline.anchor.drawing,
    id: redline.id,
    note: redline.note,
    status: redline.status,
    shapes,
  };
};
