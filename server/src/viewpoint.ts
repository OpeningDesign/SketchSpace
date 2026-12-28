/**
 * Where a point on a sheet is in the building.
 *
 * A redline drawn on a sheet is pixels on paper until something can say which
 * part of the model it landed on. That answer is already in the files: Bonsai
 * writes the whole projection onto the drawing's view group when it builds the
 * SVG.
 *
 *     <g ifc:name="Elevation DETAIL 1"
 *        ifc:plane="[[1,0,0,0],[0,0,-1,1.323589],[0,1,0,0],[0,0,0,1]]"
 *        ifc:matrix3="[[250,0,-978.444778],[0,250,624.793036],[0,0,1]]">
 *
 * `matrix3` is the 2D affine from model metres to the SVG's own user units -
 * the 250 is millimetres per metre at 1:4, which is what `scale-4` and
 * `data-scale="3&quot;=1'-0&quot;"` on the same file both say. `plane` is the
 * 4x4 that lifts a point on that flat drawing back into the model.
 *
 * Going the other way - paper to building - is the inverse of the first and
 * then the second, with a sign flip between them because SVG's y axis points
 * down. That flip is not a guess: `ifcopenshell/draw.py` does exactly this when
 * it reads its own output back, and this function is a transcription of it.
 *
 *     m44 = inv(matrix3 embedded in 4x4)
 *     xyzw = m44 @ [x, y, z, 1]
 *     xyzw[1] *= -1
 *     world = plane @ xyzw
 *
 * Checked against the model rather than reasoned about: in the troubleshooting
 * project every element on `DETAIL 1` has its placement origin at x = 14.000 ft
 * and every one of them comes back out of this at x = 4.267 m, which is 14 ft.
 * The window's lower edge lands on 1.000 m, its own placement z. Get the flip
 * wrong and the wall hangs ten feet below the floor instead of standing on it.
 *
 * Nothing here opens the IFC. The whole chain is in the SVG, which means a
 * sheet can be turned into model coordinates with Blender closed and the model
 * unloaded - which is the point, because that is how most reviewers will have
 * it.
 */
import { readFileSync, statSync } from "node:fs";

/** Rows, as they appear in the attribute. */
export type Mat3 = readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
];
export type Mat4 = readonly [
  readonly [number, number, number, number],
  readonly [number, number, number, number],
  readonly [number, number, number, number],
  readonly [number, number, number, number],
];

/** A point in the model, in metres, in the IFC's world coordinate system. */
export type ModelPoint = { x: number; y: number; z: number };

export type DrawingView = {
  /** The file this was read from. */
  path: string;
  /** `ifc:name` on the view group - "Elevation DETAIL 1". */
  name: string | null;
  /** Model metres to the drawing's own user units. */
  matrix3: Mat3;
  /** The drawing's plane, in model metres. */
  plane: Mat4;
  /** The root viewBox, in the same user units `matrix3` produces. */
  viewBox: { x: number; y: number; width: number; height: number };
  /** `data-scale` as Bonsai wrote it - `3"=1'-0"`. Display only. */
  scale: string | null;
};

/**
 * An orthographic camera looking at a drawing, in the terms BCF and `ifc://`
 * both use. Lengths in metres, which is what BCF fixes them to.
 */
export type OrthoCamera = {
  position: ModelPoint;
  direction: ModelPoint;
  up: ModelPoint;
  /** BCF's ViewToWorldScale: the view's visible vertical size, in metres. */
  viewToWorldScale: number;
  aspectRatio: number;
};

/* ------------------------------ reading the SVG ----------------------------- */

const numbers = (value: string): number[] | null => {
  try {
    const parsed: unknown = JSON.parse(value);
    const flat: number[] = [];
    const walk = (node: unknown): boolean => {
      if (typeof node === "number") {
        flat.push(node);
        return Number.isFinite(node);
      }
      return Array.isArray(node) && node.every(walk);
    };
    return walk(parsed) ? flat : null;
  } catch {
    return null;
  }
};

const asMat3 = (value: string): Mat3 | null => {
  const n = numbers(value);
  if (!n || n.length !== 9) {
    return null;
  }
  return [
    [n[0]!, n[1]!, n[2]!],
    [n[3]!, n[4]!, n[5]!],
    [n[6]!, n[7]!, n[8]!],
  ];
};

const asMat4 = (value: string): Mat4 | null => {
  const n = numbers(value);
  if (!n || n.length !== 16) {
    return null;
  }
  return [
    [n[0]!, n[1]!, n[2]!, n[3]!],
    [n[4]!, n[5]!, n[6]!, n[7]!],
    [n[8]!, n[9]!, n[10]!, n[11]!],
    [n[12]!, n[13]!, n[14]!, n[15]!],
  ];
};

const attr = (tag: string, name: string): string | null => {
  // Attribute values here are JSON or plain text, never containing a quote of
  // their own - Bonsai writes them itself. `data-scale` does carry `&quot;`,
  // which is decoded below rather than matched.
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return m ? m[1]! : null;
};

const decodeEntities = (text: string): string =>
  text
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

/**
 * Cached by mtime and size, the way `parseLayout` does it.
 *
 * A projection is a dozen numbers off the front of a file that is usually
 * hundreds of kilobytes, and the same drawings are asked about over and over:
 * once per mark on every autosave, once per Alt+click. On a Dropbox path the
 * open is what costs, not the parsing - this codebase has measured that at
 * 135 ms cold - so re-reading a drawing that has not changed is the one thing
 * worth avoiding here.
 *
 * Null results are cached too. A titleblock is asked about as often as a
 * drawing and is never going to become one.
 */
const views = new Map<string, { mtimeMs: number; size: number; view: DrawingView | null }>();

/**
 * Read the projection off a drawing SVG.
 *
 * Returns null for anything that is not a Bonsai drawing with a view group -
 * a titleblock, a schedule, a reference image, an SVG someone drew by hand.
 * Those are legitimately not anchorable, so the caller falls back to treating
 * the mark as sheet-anchored rather than failing.
 */
export const readDrawingView = (svgPath: string): DrawingView | null => {
  let stats;
  try {
    stats = statSync(svgPath);
  } catch {
    return null;
  }
  const hit = views.get(svgPath);
  if (hit && hit.mtimeMs === stats.mtimeMs && hit.size === stats.size) {
    return hit.view;
  }
  const view = parseDrawingView(svgPath);
  views.set(svgPath, { mtimeMs: stats.mtimeMs, size: stats.size, view });
  return view;
};

const parseDrawingView = (svgPath: string): DrawingView | null => {
  let svg: string;
  try {
    svg = readFileSync(svgPath, "utf8");
  } catch {
    return null;
  }

  const group = /<g\b[^>]*\bifc:plane="[^"]*"[^>]*>/.exec(svg);
  const root = /<svg\b[^>]*>/.exec(svg);
  if (!group || !root) {
    return null;
  }

  const planeText = attr(group[0], "ifc:plane");
  const matrixText = attr(group[0], "ifc:matrix3");
  const viewBoxText = attr(root[0], "viewBox");
  if (!planeText || !matrixText || !viewBoxText) {
    return null;
  }

  const plane = asMat4(planeText);
  const matrix3 = asMat3(matrixText);
  const box = viewBoxText.trim().split(/[\s,]+/).map(Number);
  if (!plane || !matrix3 || box.length !== 4 || box.some((v) => !Number.isFinite(v))) {
    return null;
  }
  // A singular matrix3 cannot be inverted, so the drawing is unusable here.
  const [[a, b], [c, d]] = matrix3;
  if (Math.abs(a * d - b * c) < 1e-12) {
    return null;
  }

  const scale = attr(root[0], "data-scale");
  const name = attr(group[0], "ifc:name");
  return {
    path: svgPath,
    name: name === null ? null : decodeEntities(name),
    matrix3,
    plane,
    viewBox: { x: box[0]!, y: box[1]!, width: box[2]!, height: box[3]! },
    scale: scale === null ? null : decodeEntities(scale),
  };
};

/* ------------------------------ what it draws ------------------------------ */

/** A run of points in the drawing's own units. `closed` ones came from a `Z`. */
export type SubPath = { points: readonly (readonly [number, number])[]; closed: boolean };

/** One IFC product, as the drawing draws it. */
export type ElementGeometry = {
  guid: string;
  /** The IFC class, which Bonsai puts first in the group's class list. */
  ifcClass: string | null;
  /** `ifc:name` on the product group. */
  name: string | null;
  subpaths: readonly SubPath[];
};

/**
 * Parse the `d` of a product path.
 *
 * Bonsai's drawings use only `M`, `L` and `Z` - checked across a detail, a plan
 * and a section, 1,900 paths between them, no curves at all. So this handles
 * exactly those, and a point-to-segment distance over the result is the true
 * distance to the drawn line rather than an approximation of it. A curve would
 * need flattening; if one ever appears, its command is ignored rather than
 * silently read as a line, which would invent geometry.
 *
 * Both `M12,34 L56,78` and `M 12 34 L 56 78` occur, so separators are not
 * assumed. Coordinates are absolute - there are no lowercase commands in any
 * drawing checked - and a relative one would be dropped by the same rule.
 */
const parsePath = (d: string): SubPath[] => {
  const tokens = d.match(/[A-Za-z]|-?\d*\.?\d+(?:[eE][-+]?\d+)?/g) ?? [];
  const subpaths: SubPath[] = [];
  let current: [number, number][] = [];
  let command = "";
  let i = 0;

  const flush = (closed: boolean) => {
    if (current.length > 0) {
      subpaths.push({ points: current, closed });
    }
    current = [];
  };

  while (i < tokens.length) {
    const token = tokens[i]!;
    if (/[A-Za-z]/.test(token)) {
      command = token;
      i += 1;
      if (command === "Z" || command === "z") {
        flush(true);
        command = "";
      } else if (command === "M") {
        flush(false);
      } else if (command !== "L") {
        // Anything else - a curve, a relative move - ends the run rather than
        // being guessed at.
        flush(false);
        command = "";
      }
      continue;
    }
    if (command !== "M" && command !== "L") {
      i += 1;
      continue;
    }
    const x = Number(token);
    const y = Number(tokens[i + 1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      break;
    }
    current.push([x, y]);
    i += 2;
    // A second pair after an M is an implicit L, per the SVG spec.
    if (command === "M") {
      command = "L";
    }
  }
  flush(false);
  return subpaths;
};

const attrOf = (attrs: string, name: string): string | null => {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return m ? m[1]! : null;
};

/**
 * Every IFC product the drawing draws, with its linework.
 *
 * Walks the tree rather than matching each group's text: a non-greedy match for
 * the closing tag stops at the first nested one, which cuts a product's geometry
 * off at its first child.
 *
 * Subtrees carrying a `transform` are skipped. A drawing places its tags and
 * symbols in nested groups with their own transform - the window tag's is a
 * 0.0265 scale - so those coordinates are in symbol space, not the drawing's,
 * and mixing them in makes a wall eight thousand millimetres wide. Composing
 * those transforms would bring the annotations in too; they are labels, not the
 * thing being annotated, so they are left out deliberately rather than by
 * omission.
 *
 * This reads the file again rather than sharing `readDrawingView`'s read. Fine
 * for a check or a single click; worth threading through if it ever runs per
 * frame.
 */
export const readDrawingGeometry = (svgPath: string): ElementGeometry[] => {
  let svg: string;
  try {
    svg = readFileSync(svgPath, "utf8");
  } catch {
    return [];
  }

  const found = new Map<string, ElementGeometry>();
  const stack: { name: string; guid?: string; ifcClass?: string; ifcName?: string; transformed: boolean }[] = [];
  const tag = /<(\/?)([A-Za-z][\w:.-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;

  for (const match of svg.matchAll(tag)) {
    const [, closing, name, attrs, selfClosing] = match as unknown as [string, string, string, string, string];

    if (closing) {
      while (stack.length > 0 && stack.pop()!.name !== name) {
        // Recover from an unclosed tag rather than losing the rest of the file.
      }
      continue;
    }

    const parent = stack[stack.length - 1];
    const guid = attrOf(attrs, "ifc:guid") ?? parent?.guid;
    const frame = {
      name,
      guid,
      ifcClass: /class="(Ifc\w+)/.exec(attrs)?.[1] ?? parent?.ifcClass,
      ifcName: attrOf(attrs, "ifc:name") ?? parent?.ifcName,
      transformed: Boolean(parent?.transformed) || /\stransform=/.test(attrs),
    };

    const d = attrOf(attrs, "d");
    if (d !== null && frame.guid && !frame.transformed) {
      const subpaths = parsePath(d);
      if (subpaths.length > 0) {
        const existing = found.get(frame.guid);
        if (existing) {
          (existing.subpaths as SubPath[]).push(...subpaths);
        } else {
          found.set(frame.guid, {
            guid: frame.guid,
            ifcClass: frame.ifcClass ?? null,
            name: frame.ifcName ?? null,
            subpaths,
          });
        }
      }
    }

    if (!selfClosing) {
      stack.push(frame);
    }
  }

  return [...found.values()];
};

/* -------------------------------- the maths -------------------------------- */

/**
 * A point on the drawing's plane, in metres.
 *
 * The frame a redline is stored in. It is the view plane's own 2D coordinate
 * system: `u` along the plane's local x, `v` along its local y, both in metres,
 * with the plane's origin at (0, 0).
 *
 * Why this rather than world metres or paper millimetres, which the module also
 * speaks. Paper millimetres move under a mark the moment a drawing is
 * regenerated at another scale, because `ifc:matrix3` carries the scale and
 * changes with it; `ifc:plane` is the view's placement and does not. World
 * metres are stable but three-dimensional, and a 2D remark has no honest depth
 * to put in the third number. Plane metres are both stable and two-dimensional,
 * and nothing is lost: world coordinates are one multiply away whenever BCF or
 * a viewer wants them.
 */
export type PlanePoint = { u: number; v: number };

/**
 * The drawing's own user units to plane metres.
 *
 * This is the inverse of `ifc:matrix3`, written out rather than inverted
 * generally: the embedded matrix is identity in z and w, so there is nothing to
 * invert there. The y negation is the same one `draw.py` applies reading its own
 * output back - SVG's y axis points down and the plane's does not.
 */
export const drawingPointToPlane = (
  view: DrawingView,
  svgX: number,
  svgY: number,
): PlanePoint => {
  const [[a, b, tx], [c, d, ty]] = view.matrix3;
  const det = a * d - b * c;
  const px = (d * (svgX - tx) - b * (svgY - ty)) / det;
  const py = (-c * (svgX - tx) + a * (svgY - ty)) / det;
  return { u: px, v: -py };
};

/** Plane metres back to the drawing's own user units. */
export const planePointToDrawing = (
  view: DrawingView,
  point: PlanePoint,
): { x: number; y: number } => {
  const [[a, b, tx], [c, d, ty]] = view.matrix3;
  const py = -point.v;
  return { x: a * point.u + b * py + tx, y: c * point.u + d * py + ty };
};

/**
 * Plane metres to the model, `depth` metres off the plane.
 *
 * The plane is a 4x4 placing the view in the world: its first two columns are
 * the axes `u` and `v` run along, the third is the normal, the fourth is the
 * origin.
 */
export const planePointToModel = (
  view: DrawingView,
  point: PlanePoint,
  depth = 0,
): ModelPoint => {
  const [r0, r1, r2] = view.plane;
  return {
    x: r0[0] * point.u + r0[1] * point.v + r0[2] * depth + r0[3],
    y: r1[0] * point.u + r1[1] * point.v + r1[2] * depth + r1[3],
    z: r2[0] * point.u + r2[1] * point.v + r2[2] * depth + r2[3],
  };
};

/**
 * The model to plane metres, plus how far off the plane the point sits.
 *
 * `plane`'s rotation is orthonormal - a view basis, not an arbitrary transform -
 * so its inverse is its transpose and no division is needed.
 */
export const modelPointToPlane = (
  view: DrawingView,
  point: ModelPoint,
): PlanePoint & { depth: number } => {
  const [r0, r1, r2] = view.plane;
  const dx = point.x - r0[3];
  const dy = point.y - r1[3];
  const dz = point.z - r2[3];
  return {
    u: r0[0] * dx + r1[0] * dy + r2[0] * dz,
    v: r0[1] * dx + r1[1] * dy + r2[1] * dz,
    depth: r0[2] * dx + r1[2] * dy + r2[2] * dz,
  };
};

/**
 * A point in the drawing's own user units, to a point in the model.
 *
 * `depth` is how far behind the drawing's plane to place the result, in metres,
 * and is 0 for a mark drawn on the drawing itself. It exists because the other
 * use of this is casting a ray into the model to find out what was clicked:
 * `draw.py` picks elements by projecting the same point at 0 and at -100 and
 * asking the spatial tree what lies between.
 */
export const drawingPointToModel = (
  view: DrawingView,
  svgX: number,
  svgY: number,
  depth = 0,
): ModelPoint =>
  planePointToModel(view, drawingPointToPlane(view, svgX, svgY), depth);

/**
 * A point in the model, back to the drawing's own user units.
 *
 * This is the direction that matters at draw time: a mark anchored in the model
 * has to be put back on the canvas every time the drawing moves, is rescaled or
 * is regenerated. `plane`'s rotation is orthonormal - it is a view basis, not an
 * arbitrary transform - so its inverse is its transpose and no division is
 * needed.
 *
 * `depth` comes back as the third number: how far the point sits off the
 * drawing's plane, in metres. A mark made on the drawing has depth 0; a mark
 * anchored to an element the drawing cuts through will not, and a large value is
 * how a caller can tell that an anchor no longer belongs to this view.
 */
export const modelPointToDrawing = (
  view: DrawingView,
  point: ModelPoint,
): { x: number; y: number; depth: number } => {
  const local = modelPointToPlane(view, point);
  return { ...planePointToDrawing(view, local), depth: local.depth };
};

/**
 * Where a drawing sits on its sheet, in millimetres - what `parseLayout` gives
 * for a placement. Only the rectangle matters here.
 */
export type PlacedRect = { x: number; y: number; width: number; height: number };

/**
 * How far outside the frame still counts as inside, as a fraction of it.
 *
 * A point on the border divides out to 1 plus a float error's worth, so without
 * this a mark snapped to the edge of a drawing is read as belonging to the
 * sheet. At 162 mm wide this tolerance is a fraction of a nanometre - it forgives
 * arithmetic, not a genuinely stray mark.
 */
const EDGE_EPSILON = 1e-9;

const within = (t: number): boolean => t >= -EDGE_EPSILON && t <= 1 + EDGE_EPSILON;

/**
 * A point on the sheet, in millimetres, to a point in the model.
 *
 * The sheet places the drawing in a rectangle; the drawing's viewBox says what
 * that rectangle shows. Usually the two agree to the millimetre and this is a
 * translation, but a sheet is free to scale a placement and then it is not, so
 * the ratio is applied rather than assumed to be 1.
 *
 * Returns null when the point is outside the placement - a mark there belongs
 * to the sheet, not to this drawing, and saying so is better than extrapolating
 * the projection past the edge of what it describes.
 */
export const sheetPointToModel = (
  view: DrawingView,
  placed: PlacedRect,
  sheetXMm: number,
  sheetYMm: number,
  depth = 0,
): ModelPoint | null => {
  if (placed.width <= 0 || placed.height <= 0) {
    return null;
  }
  const u = (sheetXMm - placed.x) / placed.width;
  const v = (sheetYMm - placed.y) / placed.height;
  if (!within(u) || !within(v)) {
    return null;
  }
  return drawingPointToModel(
    view,
    view.viewBox.x + u * view.viewBox.width,
    view.viewBox.y + v * view.viewBox.height,
    depth,
  );
};

/**
 * A point on the sheet, in millimetres, to plane metres.
 *
 * What a redline's geometry is captured in: the author draws on a sheet, and
 * this is where that lands on the drawing's plane.
 *
 * `inside` is false past the edge of the drawing, and the point is returned
 * anyway - the mirror of `planePointToSheet`, and for the same reason. The view
 * plane is the camera's placement and is infinite; the viewBox is only the crop
 * that was printed. A point beyond it is a real place on that plane - where the
 * camera would have seen it had the crop been wider - and it converts back
 * identically after the drawing is moved or redrawn at another scale, because
 * `ifc:matrix3` is affine everywhere, not just inside the frame.
 *
 * That matters for a mark that straddles the edge: a cloud drawn around a
 * corner of the plan, an arrow starting in the margin. Refusing the outside
 * half did not make such a mark sheet-anchored, it mangled it.
 *
 * Deciding *whether* a mark belongs to this drawing is a different question,
 * and `inside` is there to answer it. The Alt+click probe wants the strict
 * answer and keeps it: `sheetPointToModel` still returns null.
 */
export const sheetPointToPlane = (
  view: DrawingView,
  placed: PlacedRect,
  sheetXMm: number,
  sheetYMm: number,
): (PlanePoint & { inside: boolean }) | null => {
  if (placed.width <= 0 || placed.height <= 0) {
    return null;
  }
  const u = (sheetXMm - placed.x) / placed.width;
  const v = (sheetYMm - placed.y) / placed.height;
  return {
    ...drawingPointToPlane(
      view,
      view.viewBox.x + u * view.viewBox.width,
      view.viewBox.y + v * view.viewBox.height,
    ),
    inside: within(u) && within(v),
  };
};

/**
 * Plane metres back to millimetres on the sheet.
 *
 * The direction that runs on every render: a stored mark, put back where it
 * belongs on a sheet whose drawing may since have moved, been rescaled or been
 * regenerated. Coordinates come back even when `inside` is false, because a mark
 * whose anchor has drifted off the edge of a regenerated drawing is something to
 * show and flag rather than silently drop.
 */
export const planePointToSheet = (
  view: DrawingView,
  placed: PlacedRect,
  point: PlanePoint,
): { x: number; y: number; inside: boolean } => {
  const local = planePointToDrawing(view, point);
  const u = (local.x - view.viewBox.x) / view.viewBox.width;
  const v = (local.y - view.viewBox.y) / view.viewBox.height;
  return {
    x: placed.x + u * placed.width,
    y: placed.y + v * placed.height,
    inside: within(u) && within(v),
  };
};

/**
 * A point in the model, back to millimetres on the sheet.
 *
 * `inside` is false when the point falls outside the drawing's frame. Unlike the
 * other direction this still returns coordinates, because a mark whose anchor
 * has drifted off the edge of a regenerated drawing is a thing the reviewer
 * needs shown and told about, not silently dropped.
 */
export const modelPointToSheet = (
  view: DrawingView,
  placed: PlacedRect,
  point: ModelPoint,
): { x: number; y: number; depth: number; inside: boolean } => {
  const local = modelPointToDrawing(view, point);
  const u = (local.x - view.viewBox.x) / view.viewBox.width;
  const v = (local.y - view.viewBox.y) / view.viewBox.height;
  return {
    x: placed.x + u * placed.width,
    y: placed.y + v * placed.height,
    depth: local.depth,
    inside: within(u) && within(v),
  };
};

const unit = (p: ModelPoint): ModelPoint => {
  const n = Math.hypot(p.x, p.y, p.z);
  return n < 1e-12 ? p : { x: p.x / n, y: p.y / n, z: p.z / n };
};

/**
 * The camera that looks at this drawing.
 *
 * The plane's columns are its axes in the model: local x and y span the paper,
 * local z is the normal. The camera looks *into* the model, which is along
 * -z - the direction draw.py casts its picking ray.
 *
 * `viewToWorldScale` is BCF's own definition, the visible vertical size in
 * metres, which falls out of the viewBox and the scale factor: a 170.24 unit
 * tall view at 250 units per metre shows 0.681 m of building.
 */
export const cameraForView = (view: DrawingView): OrthoCamera => {
  const [r0, r1, r2] = view.plane;
  const { x: bx, y: by, width, height } = view.viewBox;

  const centre = drawingPointToModel(view, bx + width / 2, by + height / 2);
  const perMetre = Math.hypot(view.matrix3[0][0], view.matrix3[1][0]) || 1;

  return {
    position: centre,
    direction: unit({ x: -r0[2], y: -r1[2], z: -r2[2] }),
    up: unit({ x: r0[1], y: r1[1], z: r2[1] }),
    viewToWorldScale: height / perMetre,
    aspectRatio: height === 0 ? 1 : width / height,
  };
};

/* ------------------------------- what you hit ------------------------------ */

/** One element under a point, and how far from it. */
export type Hit = {
  guid: string;
  ifcClass: string | null;
  name: string | null;
  /** Distance to the nearest drawn line, in the drawing's units - paper mm. */
  distance: number;
  /** The point is enclosed by one of the element's closed subpaths. */
  inside: boolean;
};

/** Distance from a point to a line segment, not to the infinite line. */
const distanceToSegment = (
  px: number, py: number,
  ax: number, ay: number,
  bx: number, by: number,
): number => {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  // A zero-length segment is a point, and Bonsai emits plenty of them.
  if (lengthSquared < 1e-18) {
    return Math.hypot(px - ax, py - ay);
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};

/** Ray casting, counting crossings of a closed ring. */
const isInsideRing = (px: number, py: number, points: readonly (readonly [number, number])[]): boolean => {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i]!;
    const [xj, yj] = points[j]!;
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
};

/**
 * Which elements are under a point in the drawing's own units.
 *
 * Ordered by what a person pointing at something means: anything the point is
 * actually inside comes first, then whatever is nearest, so the head of the list
 * is the answer and the tail is context. A bounding box would have said four
 * things in a case where one is wanted - a box is not a shape, and the section
 * plane's box covers the whole drawing.
 *
 * `tolerance` is in paper millimetres, because that is the unit a person is
 * pointing in - 1 mm on a 1:4 detail is 4 mm of building, and on a 1:50 plan it
 * is 50. A click should mean the same size of gesture either way.
 *
 * This is the 2D route. `draw.py` does it in 3D instead, projecting the point at
 * two depths and asking the spatial tree what lies between
 * (`tree.select_ray`) - which is more accurate about what is in front of what,
 * and needs the IFC open. Here the drawing already says which element drew each
 * line, so the answer is in the file.
 */
export const pickAt = (
  geometry: readonly ElementGeometry[],
  x: number,
  y: number,
  tolerance = 1.5,
): Hit[] => {
  const hits: Hit[] = [];

  for (const element of geometry) {
    let best = Infinity;
    let inside = false;

    for (const subpath of element.subpaths) {
      const { points } = subpath;
      if (points.length === 1) {
        best = Math.min(best, Math.hypot(x - points[0]![0], y - points[0]![1]));
        continue;
      }
      for (let i = 1; i < points.length; i++) {
        const [ax, ay] = points[i - 1]!;
        const [bx, by] = points[i]!;
        best = Math.min(best, distanceToSegment(x, y, ax, ay, bx, by));
      }
      if (subpath.closed) {
        const [fx, fy] = points[0]!;
        const [lx, ly] = points[points.length - 1]!;
        best = Math.min(best, distanceToSegment(x, y, lx, ly, fx, fy));
        if (isInsideRing(x, y, points)) {
          inside = true;
        }
      }
    }

    if (inside || best <= tolerance) {
      hits.push({
        guid: element.guid,
        ifcClass: element.ifcClass,
        name: element.name,
        distance: best,
        inside,
      });
    }
  }

  return hits.sort((a, b) =>
    a.inside === b.inside ? a.distance - b.distance : Number(b.inside) - Number(a.inside),
  );
};

/* --------------------------------- the URL --------------------------------- */

/** Everything the URL needs that the drawing cannot know. */
export type UrlSource = {
  /** `host/org/repo`, as the ifc:// scheme spells a git source. */
  repo: string;
  /** A commit hash, or `heads/main` / `tags/v1` for a moving ref. */
  ref: string;
  /** The IFC's path inside the repository. */
  path: string;
  /** GlobalIds to select, if the point has been picked against the model. */
  selection?: readonly string[];
};

const round = (n: number, places = 6): string => {
  // Fixed precision, so the same view always produces the same URL - a redline
  // record that re-serialises differently every save is a diff for nothing.
  const s = n.toFixed(places);
  return s.replace(/\.?0+$/, "") || "0";
};

/**
 * Percent-encode the way `ifcurl` does, which is Python's `quote(s, safe=...)`.
 *
 * This is not cosmetic. `ifcurl` reads the query with `parse_qs`, which turns a
 * literal `+` into a space, and `+` is the selector's own union separator - so a
 * selector joined with a literal `+` arrives as one nonsense term and matches
 * nothing. Its own tests spell the encoded form out: `selector=IfcWall%2BIfcSlab`.
 *
 * `$` has to survive unescaped in a selector because IFC GlobalIds contain it -
 * `2CDKj$L_n3KOGydkEKFn88` is a window in the test model - and `ifcurl` passes
 * `safe="$"` for exactly that reason.
 *
 * `encodeURIComponent` differs from Python's `quote` on `!*'()`, which it leaves
 * alone, so those are escaped here to match. The numbers are formatted our own
 * way rather than Python's `repr`, which is a difference `float()` does not care
 * about.
 */
const quote = (text: string, safe = ""): string => {
  let encoded = encodeURIComponent(text).replace(
    /[!*'()]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  for (const char of safe) {
    const hex = `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;
    encoded = encoded.split(hex).join(char);
  }
  return encoded;
};

/**
 * An `ifc://` URL for a drawing's view.
 *
 * The scheme is specified at https://github.com/brunopostle/ifcurl - `camera`
 * carries nine numbers in world coordinates and must be accompanied by `scale`
 * for an orthographic view, which is what a drawing always is.
 *
 * Two things a drawing has that the URL cannot yet carry: the aspect ratio, and
 * which sheet and drawing this is. BCF has `AspectRatio`; `ifc://` does not.
 * Until it does, a reader that needs the frame has to get it from the markup
 * record instead.
 */
export const ifcUrlForView = (view: DrawingView, source: UrlSource): string => {
  const cam = cameraForView(view);

  // Parameter order follows ifcurl's own serialiser, so a URL written here and
  // one the viewer round-trips differ only where the numbers do.
  const parts = [`path=${quote(source.path, "/")}`];
  if (source.selection && source.selection.length > 0) {
    parts.push(`selector=${quote(source.selection.join("+"), "$")}`);
  }
  parts.push(
    `camera=${[
      cam.position.x, cam.position.y, cam.position.z,
      cam.direction.x, cam.direction.y, cam.direction.z,
      cam.up.x, cam.up.y, cam.up.z,
    ]
      .map((n) => round(n))
      .join(",")}`,
  );
  // An orthographic camera needs scale; ifcurl rejects one with neither scale
  // nor fov, and a drawing is always orthographic.
  parts.push(`scale=${round(cam.viewToWorldScale)}`);

  return `ifc://${source.repo}@${source.ref}?${parts.join("&")}`;
};
