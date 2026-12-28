/**
 * Reconcile a page against its Bonsai layout.
 *
 * Bonsai writes the layout on add_drawing, remove_drawing, add_document, and the
 * two update_*_sizes reflows - so it both adds and *moves* placements. (build(),
 * i.e. create_sheets, only writes sheets/, never the layout.) Without this, a
 * drawing added in Bonsai would never appear here, and a reflow would be
 * silently reverted the next time SketchSpace wrote positions back.
 *
 * Conflict rule: the file changed externally, so Bonsai is the more recent
 * writer and its positions win. Same last-writer-wins shape the canvas already
 * uses for elements.
 *
 * Redlines are never touched: they carry no `customData.bonsai`, so nothing here
 * matches them.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { assetPath, writeAsset } from "./assets.js";
import { inlineNestedImages, MM_TO_PX, parseLayout } from "./bonsaiLayout.js";
import { drawingSizesChanged, resizeToDrawings } from "./drawingSizes.js";
import { cachedAssetFor, rememberAsset } from "./linkedAssets.js";
import { newId, recordFile } from "./db.js";
import { indexBetween } from "./fracIndex.js";
import { getLayoutValues } from "./ifcValues.js";
import { renderTemplate, renderTitleblock } from "./templates.js";

import type { Layout, Placement } from "./bonsaiLayout.js";
import type { SyncElement } from "./types.js";

export type SyncSummary = {
  added: number;
  updated: number;
  removed: number;
  /** Elements to feed through the store; empty when nothing changed. */
  changed: SyncElement[];
};

/**
 * What makes a placement the *same* placement across a sync.
 *
 * Not the group key, which is what the write-back addresses a group by and is
 * nowhere near stable enough to be an identity. Bonsai reassigns `data-id` when
 * it regenerates a sheet, and Inkscape adds an `id` of its own - `id="g13"` - to
 * every group the first time a layout is saved. Either one changes the group key
 * of every placement on the sheet, and matching on it then sees thirteen brand
 * new drawings and thirteen that have vanished: the page is rebuilt, the
 * rebuilt placements land on top of everything, and a board's marks disappear
 * underneath them. That is a real afternoon, from one drawing moved in Inkscape.
 *
 * The GlobalId survives both, which is the whole reason the format carries it.
 * A titleblock has none and there is exactly one per sheet, so it identifies
 * itself by being the titleblock. Anything else with no GlobalId falls back to
 * the group key and is no worse off than before.
 */
const keyOf = (
  globalId: string | null | undefined,
  kind: string | undefined,
  groupKey: string,
  role: string,
): string => {
  const stable = globalId ?? (kind === "titleblock" ? "titleblock" : groupKey);
  return `${stable}::${role}`;
};

/**
 * SyncElement is deliberately loose - the server types only the fields
 * reconciliation is defined over. Imported placements are always images, so
 * narrow to the geometry we compare.
 */
type PlacedElement = SyncElement & {
  x: number;
  y: number;
  width: number;
  height: number;
  fileId: string | null;
};

/**
 * Store a linked SVG as a board file, inlining its own external references
 * first - a relative underlay reference dies once the SVG becomes a data: URL.
 *
 * `render` fills a template before anything else looks at it. The result is
 * stored under its own hash, so each view-title becomes its own file, and a
 * value that changes in the model changes the file - which is what makes an
 * edited name or scale show up through the same path as a redrawn drawing.
 */
const storeLinkedSvg = (
  href: string,
  boardId: string,
  render?: (svg: string) => string,
): string | null => {
  if (!existsSync(href)) {
    return null;
  }

  // Nothing here depends on anything but the files when there is no template to
  // fill, so an unchanged drawing already has its asset and there is no reason to
  // read 21MB to arrive at the same hash. A rendered view-title depends on model
  // values as well, so it is never cached.
  if (!render) {
    const cached = cachedAssetFor(href);
    // The asset itself has to still be there: the cache maps a drawing to a
    // fileId, and a fileId is per board, so another board may know it and this
    // one not have it yet.
    if (cached && existsSync(assetPath(boardId, cached))) {
      recordFile(cached, boardId, "image/svg+xml");
      return cached;
    }
  }

  const raw = readFileSync(href, "utf8");
  const { svg, sources } = inlineNestedImages(render ? render(raw) : raw, path.dirname(href));
  const buf = Buffer.from(svg, "utf8");
  const fileId = createHash("sha256").update(buf).digest("hex").slice(0, 40);

  writeAsset(boardId, fileId, buf);
  recordFile(fileId, boardId, "image/svg+xml");
  if (!render) {
    rememberAsset(href, sources, fileId);
  }
  return fileId;
};

const bonsaiMetaFor = (p: Placement, layoutPath: string) => ({
  kind: p.kind,
  role: p.role,
  globalId: p.globalId,
  stepId: p.stepId,
  groupKey: p.groupKey,
  imgX: p.imgX,
  imgY: p.imgY,
  groupTx: p.groupTx,
  groupTy: p.groupTy,
  layout: layoutPath,
  href: path.relative(path.dirname(layoutPath), p.href).replace(/\\/g, "/"),
});

export const placementToElement = (
  p: Placement,
  fileId: string,
  index: string,
  layoutPath: string,
): SyncElement =>
  ({
    id: newId(20),
    type: "image",
    x: Math.round(p.x * MM_TO_PX * 100) / 100,
    y: Math.round(p.y * MM_TO_PX * 100) / 100,
    width: Math.round(p.width * MM_TO_PX * 100) / 100,
    height: Math.round(p.height * MM_TO_PX * 100) / 100,
    angle: 0,
    strokeColor: "transparent",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 1,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [`bonsai:${p.groupKey}`],
    frameId: null,
    roundness: null,
    seed: Math.floor(Math.random() * 2 ** 31),
    version: 1,
    versionNonce: Math.floor(Math.random() * 2 ** 31),
    index,
    isDeleted: false,
    boundElements: null,
    updated: Date.now(),
    link: null,
    locked: p.locked,
    status: "saved",
    fileId,
    scale: [1, 1],
    crop: null,
    customData: { bonsai: bonsaiMetaFor(p, layoutPath) },
  }) as unknown as SyncElement;

/**
 * How each placement's template is filled, if it is one - mirroring which
 * images Bonsai renders with data in `build_titleblock`, `build_drawings` and
 * `build_documents`.
 *
 * A view-title is matched to its sheet reference through the drawing or
 * document it sits beside in the layout group, by file: the group's `data-id`
 * is a STEP id and does not survive a re-serialised IFC. A drawing's title
 * falls back to its GlobalId - needed when the values come from a saved model
 * that still names a drawing's old file, which Blender has already renamed.
 *
 * With no values yet (no Python, an unreadable model, an extraction still
 * running) nothing is rendered, and the raw placeholders show - exactly as
 * before this existed.
 */
type TemplateRendering = {
  rendererFor: (p: Placement) => ((svg: string) => string) | undefined;
  /**
   * A view-title that has values to be filled from but cannot be matched to
   * them right now. It keeps whatever image it already has: re-reading the
   * template would put raw `{{placeholders}}` back over a filled title.
   */
  isUnmatched: (p: Placement) => boolean;
};

const templateRenderers = (layout: Layout, layoutPath: string): TemplateRendering => {
  const values = getLayoutValues(layoutPath);
  if (!values) {
    return { rendererFor: () => undefined, isUnmatched: () => false };
  }

  const contentOf = new Map<string, string>();
  for (const p of layout.placements) {
    if (p.role !== "view-title" && !contentOf.has(p.groupKey)) {
      contentOf.set(p.groupKey, p.href);
    }
  }

  const dataFor = (p: Placement) => {
    const content = contentOf.get(p.groupKey);
    return (
      (content ? values.placement(content) : undefined) ??
      (p.globalId ? values.drawing(p.globalId) : undefined)
    );
  };

  return {
    rendererFor: (p) => {
      if (p.kind === "titleblock") {
        return (svg) => renderTitleblock(svg, values.titleblock, values.north);
      }
      if (p.role !== "view-title") {
        return undefined;
      }
      const data = dataFor(p);
      return data ? (svg) => renderTemplate(svg, data) : undefined;
    },
    isUnmatched: (p) => p.role === "view-title" && !dataFor(p),
  };
};

/**
 * Re-exported: a sheet is checked for resized drawings as part of adopting it,
 * and the watcher asks this module about sheets.
 */
export { drawingSizesChanged };

/**
 * Diff a page's imported placements against the layout on disk.
 * Returns only the elements that need to change.
 */
export const syncPageWithLayout = (
  current: readonly SyncElement[],
  boardId: string,
  layoutPath: string,
  options: {
    /**
     * Only re-render the templates already on the page - titleblocks and
     * view-titles - for when model values changed and the layout did not.
     * Nothing moves, appears, or disappears: a title dragged a moment ago, not
     * yet written back, must not be snapped back by a change of scale. And it
     * skips re-reading every drawing, which a full sync does.
     */
    templatesOnly?: boolean;
  } = {},
): SyncSummary => {
  const layout = parseLayout(layoutPath);
  const { rendererFor, isUnmatched } = templateRenderers(layout, layoutPath);
  const resized = resizeToDrawings(layout);
  const changed: SyncElement[] = [];
  let added = 0;
  let updated = 0;
  let removed = 0;

  const mine = new Map<string, PlacedElement>();
  let maxIndex: string | null = null;
  // The lowest-stacked thing that is *not* a placement - which in practice means
  // the bottom of the marks. New placements go underneath it; see `nextIndex`.
  let markFloor: string | null = null;
  for (const el of current) {
    const b = (el.customData as { bonsai?: Record<string, unknown> } | undefined)
      ?.bonsai;
    if (b?.layout === layoutPath && typeof b.groupKey === "string") {
      const k = keyOf(
        b.globalId as string | null | undefined,
        b.kind as string | undefined,
        b.groupKey,
        String(b.role ?? "content"),
      );
      // A live element beats a deleted one for the same identity. Boards that
      // were rebuilt before identity moved to the GlobalId hold both: the old
      // group key deleted, the new one live. Letting the deleted one win would
      // revive it and leave the page with two of every drawing.
      const prior = mine.get(k);
      if (!prior || (prior.isDeleted && !el.isDeleted)) {
        mine.set(k, el as PlacedElement);
      }
    }
    if (!b && !el.isDeleted && typeof el.index === "string") {
      if (markFloor === null || el.index < markFloor) {
        markFloor = el.index;
      }
    }
    if (typeof el.index === "string" && (maxIndex === null || el.index > maxIndex)) {
      maxIndex = el.index;
    }
  }

  if (options.templatesOnly) {
    for (const p of layout.placements) {
      const existing = mine.get(keyOf(p.globalId, p.kind, p.groupKey, p.role));
      const render = rendererFor(p);
      if (!existing || existing.isDeleted || !render) {
        continue;
      }
      const fileId = storeLinkedSvg(p.href, boardId, render);
      if (!fileId || fileId === existing.fileId) {
        continue;
      }
      changed.push({
        ...existing,
        fileId,
        version: existing.version + 1,
        versionNonce: Math.floor(Math.random() * 2 ** 31),
        updated: Date.now(),
      } as unknown as SyncElement);
      updated++;
    }
    return { added, updated, removed, changed };
  }

  /**
   * Where a newly imported placement goes in the stack.
   *
   * Underneath the marks, when there are any. A drawing is the thing being
   * marked up - it is background - and a placement added above an existing mark
   * hides it completely: the titleblock alone covers the whole sheet. The mark
   * is still there and still selectable, which makes it look like a rendering
   * bug rather than an ordering one, and cost an hour to see.
   *
   * With no marks on the page the old behaviour stands: straight on top, in the
   * layout's own order.
   */
  let below: string | null = null;
  const nextIndex = (): string => {
    if (markFloor !== null) {
      below = indexBetween(below, markFloor);
      return below;
    }
    maxIndex = indexBetween(maxIndex, null);
    return maxIndex;
  };

  const seen = new Set<string>();

  for (const raw of layout.placements) {
    const p = resized(raw);
    const key = keyOf(p.globalId, p.kind, p.groupKey, p.role);
    seen.add(key);
    const existing = mine.get(key);

    if (!existing) {
      const fileId = storeLinkedSvg(p.href, boardId, rendererFor(p));
      if (!fileId) {
        continue;
      }
      changed.push(placementToElement(p, fileId, nextIndex(), layoutPath));
      added++;
      continue;
    }

    const x = Math.round(p.x * MM_TO_PX * 100) / 100;
    const y = Math.round(p.y * MM_TO_PX * 100) / 100;
    const width = Math.round(p.width * MM_TO_PX * 100) / 100;
    const height = Math.round(p.height * MM_TO_PX * 100) / 100;

    const moved =
      Math.abs(existing.x - x) > 0.01 ||
      Math.abs(existing.y - y) > 0.01 ||
      Math.abs(existing.width - width) > 0.01 ||
      Math.abs(existing.height - height) > 0.01;

    // A placement we had marked deleted is back in the layout - a drawing
    // removed from a sheet and put back, or a bad sync being corrected. Without
    // this it stays deleted forever: the geometry matches, so nothing else here
    // would produce an update, and the element is never revived.
    const revived = existing.isDeleted === true;

    // A regenerated drawing changes bytes without necessarily moving, so the
    // stored image may be stale even when the geometry matches.
    // An unmatched view-title keeps its current image (see isUnmatched).
    const fileId = isUnmatched(p) ? null : storeLinkedSvg(p.href, boardId, rendererFor(p));
    const refreshed = fileId !== null && fileId !== existing.fileId;

    if (!moved && !refreshed && !revived) {
      continue;
    }

    changed.push({
      ...existing,
      x,
      y,
      width,
      height,
      isDeleted: false,
      ...(fileId ? { fileId } : {}),
      version: existing.version + 1,
      versionNonce: Math.floor(Math.random() * 2 ** 31),
      updated: Date.now(),
      customData: { bonsai: bonsaiMetaFor(p, layoutPath) },
    } as unknown as SyncElement);
    updated++;
  }

  // Anything we imported that the layout no longer has was deleted in Bonsai.
  for (const [key, el] of mine) {
    if (seen.has(key) || el.isDeleted) {
      continue;
    }
    changed.push({
      ...el,
      isDeleted: true,
      version: el.version + 1,
      versionNonce: Math.floor(Math.random() * 2 ** 31),
      updated: Date.now(),
    } as unknown as SyncElement);
    removed++;
  }

  return { added, updated, removed, changed };
};


/**
 * Repoint a page's placements at a renamed layout file.
 *
 * Bonsai renames the layout when a sheet is renamed, and a layout carries no
 * identity of its own - so matching on path alone sees a brand new sheet,
 * orphaning the old tab and duplicating it. Callers identify the rename by the
 * set of drawing GlobalIds; this rewrites the stored path so the page follows.
 */
export const rebindLayoutPath = (
  current: readonly SyncElement[],
  oldLayoutPath: string,
  newLayoutPath: string,
): SyncElement[] => {
  const changed: SyncElement[] = [];
  for (const el of current) {
    const b = (el.customData as { bonsai?: Record<string, unknown> } | undefined)
      ?.bonsai;
    if (!b || b.layout !== oldLayoutPath) {
      continue;
    }
    changed.push({
      ...el,
      customData: { bonsai: { ...b, layout: newLayoutPath } },
      version: el.version + 1,
      versionNonce: Math.floor(Math.random() * 2 ** 31),
      updated: Date.now(),
    } as unknown as SyncElement);
  }
  return changed;
};
