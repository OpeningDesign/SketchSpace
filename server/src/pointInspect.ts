/**
 * What is at this point on a sheet?
 *
 * The question a reviewer asks out loud - "which wall is this?" - and the one a
 * redline has to be able to answer before it can be anchored to anything. Given
 * a point in sheet millimetres it finds the drawing under it, converts to model
 * coordinates, and says which elements the point is on.
 *
 * All of it from the SVG: no Blender, no IFC, no model loaded. See the long note
 * at the top of `viewpoint.ts` for why that works and what it cost to be sure of.
 *
 * The model's path and commit come from git, so the `ifc://` URL names the real
 * thing. A project not in git gets everything except the URL.
 */
import { MM_TO_PX, parseLayout, type Placement } from "./bonsaiLayout.js";
import { listPages } from "./db.js";
import { getElements } from "./store.js";
import { readProjectRepo } from "./projectRepo.js";
import {
  ifcUrlForView,
  pickAt,
  readDrawingGeometry,
  readDrawingView,
  sheetPointToModel,
  type DrawingView,
  type Hit,
} from "./viewpoint.js";

/** How close to a line counts as on it, in paper millimetres. */
const TOLERANCE_MM = 1.5;

export type PointAnswer = {
  /** Where the question was asked, echoed back so the client can label it. */
  sheet: { x: number; y: number };
  drawing: {
    /** The drawing's file name, as the sheet places it. */
    name: string;
    /** `ifc:name` on the view group - "Elevation DETAIL 1". */
    view: string | null;
    /** `data-scale`, as Bonsai wrote it. */
    scale: string | null;
  } | null;
  /** Metres, in the IFC's world coordinates. */
  model: { x: number; y: number; z: number } | null;
  /** The elements the point is on, nearest or enclosing first. */
  hits: Hit[];
  /** When nothing is within tolerance: the closest thing, and how far. */
  nearest: Hit | null;
  url: string | null;
  repo: {
    repo: string | null;
    ref: string;
    head: string | null;
    model: string | null;
    dirty: boolean;
    /** Every tracked model beside the layouts, newest first, for a choice. */
    candidates: { path: string; modified: number }[];
  } | null;
  /** Why there is no answer, when there is none. */
  reason: string | null;
};

/**
 * Has this drawing been stretched on the canvas?
 *
 * A drawing's size is Bonsai's, not the reader's: it is a rendering at a stated
 * scale, and resizing it makes the scale a lie. The editor allows it all the
 * same, and the consequence here is specific - this reads the placement
 * rectangle from the *layout file*, so a drawing stretched on the canvas is
 * mapped through the rectangle it used to occupy. Every coordinate would come
 * back wrong, with nothing about the answer looking wrong.
 *
 * `layoutSync` restores the size at the next sync and nothing is written back
 * to Bonsai, so the state is temporary - but "temporary" is no comfort to
 * someone reading coordinates during it. Better to refuse than to answer.
 */
const stretchedBy = (
  layoutPath: string,
  placed: Placement,
  boardId: string | null,
): number | null => {
  if (!boardId) {
    return null;
  }
  const want = { w: placed.width * MM_TO_PX, h: placed.height * MM_TO_PX };
  for (const page of listPages(boardId)) {
    for (const el of getElements(page.id) as unknown as {
      isDeleted?: boolean;
      width?: number;
      height?: number;
      customData?: { bonsai?: { layout?: string; groupKey?: string; role?: string } };
    }[]) {
      const meta = el.customData?.bonsai;
      if (
        el.isDeleted ||
        meta?.layout !== layoutPath ||
        meta?.groupKey !== placed.groupKey ||
        // A group holds its view-title too, at its own size, so role has to match.
        meta?.role !== placed.role ||
        typeof el.width !== "number" ||
        typeof el.height !== "number"
      ) {
        continue;
      }
      const off = Math.max(Math.abs(el.width - want.w), Math.abs(el.height - want.h));
      // A pixel is a quarter of a millimetre: under that is rounding, not a drag.
      return off > 1 ? off / MM_TO_PX : null;
    }
  }
  return null;
};

const nothing = (x: number, y: number, reason: string): PointAnswer => ({
  sheet: { x, y },
  drawing: null,
  model: null,
  hits: [],
  nearest: null,
  url: null,
  repo: null,
  reason,
});

/**
 * The drawing under a point, and its projection.
 *
 * Reversed, so the topmost placement wins: a sheet paints in document order, and
 * where two drawings overlap the one drawn last is the one being looked at.
 * Placements without a projection - a titleblock, a schedule, a view-title, an
 * SVG drawn by hand - are skipped rather than refused, because a mark there is
 * legitimately sheet-anchored and saying "not a drawing" is the right answer.
 */
const drawingAt = (
  placements: readonly Placement[],
  x: number,
  y: number,
): { placed: Placement; view: DrawingView } | null => {
  for (let i = placements.length - 1; i >= 0; i--) {
    const placed = placements[i]!;
    if (
      placed.kind !== "drawing" ||
      x < placed.x ||
      x > placed.x + placed.width ||
      y < placed.y ||
      y > placed.y + placed.height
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

/**
 * Answer for one point on one sheet.
 *
 * The SVG is read and parsed on every call. That is a few hundred kilobytes for
 * a click, which nobody will notice; it would want caching by mtime, the way
 * `parseLayout` does it, before anything calls this per pointer move.
 */
export const inspectPoint = (
  layoutPath: string,
  x: number,
  y: number,
  modelOverride?: string | null,
  boardId?: string | null,
): PointAnswer => {
  const layout = parseLayout(layoutPath);
  const found = drawingAt(layout.placements, x, y);
  if (!found) {
    return nothing(x, y, "no drawing is under that point - a mark there belongs to the sheet");
  }

  const { placed, view } = found;
  const stretched = stretchedBy(layoutPath, placed, boardId ?? null);
  if (stretched !== null) {
    return nothing(
      x,
      y,
      `this drawing has been resized on the canvas, by ${stretched.toFixed(1)} mm, so sheet` +
        ` coordinates no longer line up with it. Undo the resize - a drawing is a rendering at` +
        ` a stated scale, and Bonsai sets its size.`,
    );
  }
  const model = sheetPointToModel(view, placed, x, y);
  if (!model) {
    return nothing(x, y, "that point is outside the drawing's frame");
  }

  const local = {
    x: view.viewBox.x + ((x - placed.x) / placed.width) * view.viewBox.width,
    y: view.viewBox.y + ((y - placed.y) / placed.height) * view.viewBox.height,
  };
  const geometry = readDrawingGeometry(placed.href);
  const hits = pickAt(geometry, local.x, local.y, TOLERANCE_MM);
  // "Nothing here" is more useful with a distance attached: it is how a reviewer
  // tells a near miss from empty paper.
  const nearest = hits.length > 0 ? null : (pickAt(geometry, local.x, local.y, Infinity)[0] ?? null);

  // Any element the drawing names will do to tell several models apart - they
  // all came from the same one.
  const where = readProjectRepo(layoutPath, {
    prefer: modelOverride,
    identify: geometry[0]?.guid ?? null,
  });
  // The section boundary is drawn as an IfcVirtualElement; it is the extent of
  // the cut, not a thing to select in a viewer.
  const selection = hits.filter((h) => h.ifcClass !== "IfcVirtualElement").map((h) => h.guid);

  return {
    sheet: { x, y },
    drawing: {
      name: placed.href.split(/[\\/]/).pop()?.replace(/\.svg$/i, "") ?? "",
      view: view.name,
      scale: view.scale,
    },
    model,
    hits,
    nearest,
    url:
      where.repo && where.model
        ? ifcUrlForView(view, {
            repo: where.repo,
            ref: where.ref,
            path: where.model,
            selection,
          })
        : null,
    repo: where.inRepo
      ? {
          repo: where.repo,
          ref: where.ref,
          head: where.head,
          model: where.model,
          dirty: where.dirty,
          candidates: where.candidates,
        }
      : null,
    reason: null,
  };
};
