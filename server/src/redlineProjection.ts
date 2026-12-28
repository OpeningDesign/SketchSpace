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

const asWorld = (view: DrawingView, u: number, v: number): WorldPoint => {
  const p = planePointToModel(view, { u, v });
  return [p.x, p.y, p.z];
};

/** One mark to one shape, or null when its outline cannot be worked out. */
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
): RedlineOverlay | null => {
  const shapes = marks
    .map((mark) => shapeOf(view, mark))
    .filter((shape): shape is RedlineShape => shape !== null);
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
