/**
 * Redlines, from the board's scene to the project repo.
 *
 * The counterpart to `layoutWriter`: that one writes where drawings sit, this
 * one writes what has been drawn on top of them. Both read through the store
 * rather than the database, because a mark made seconds ago may not have passed
 * the persistence debounce yet, and both are the server's job rather than the
 * client's - there is one writer, downstream of Excalidraw's own reconciliation,
 * so two people marking up the same sheet never race for a file.
 *
 * What this does *not* do is commit. Files are kept current; capturing a moment
 * in git is a person's act, by the decision in `roadmapping/markup-record.md`.
 */
import { existsSync, rmSync } from "node:fs";
import path from "node:path";

import { extensionForMime, readAsset } from "./assets.js";
import { MM_TO_PX, parseLayout } from "./bonsaiLayout.js";
import { findFile, listPages } from "./db.js";
import { placementsAsDrawn } from "./drawingSizes.js";
import { pushBoardRedlines } from "./redlineFeed.js";
import { flushLayoutAutosave } from "./layoutWriter.js";
import {
  drawingForMarks,
  elementFromMark,
  listRedlines,
  markFromElement,
  readRedline,
  redlineDir,
  round,
  syncRedlineImages,
  writeRedline,
  REDLINE_SCHEMA,
  type Mark,
  type MarkImage,
  type Redline,
  type SceneMark,
} from "./redline.js";
import { applyUpdate, getElements } from "./store.js";
import { readDrawingView, type PlacedRect } from "./viewpoint.js";

import type { SyncElement } from "./types.js";

/** A scene element as this module needs to see it. */
type Element = SceneMark & {
  isDeleted?: boolean;
  version?: number;
  updated?: number;
  groupIds?: string[];
  customData?: {
    bonsai?: { layout?: string; groupKey?: string; role?: string };
    redline?: { id?: string };
  };
};

export type RedlinePush = {
  /** Where records were written, one entry per project directory touched. */
  projects: { dir: string; written: string[]; removed: string[] }[];
  errors: string[];
};

/**
 * Where redline folders live for a given layout.
 *
 * Beside `layouts/` and `drawings/`, in the project's own content directory -
 * `<project>/SketchSpace/redlines/` - not at the git root. The records belong
 * next to the sheets they annotate, which is also what makes them reviewable in
 * the same pull request.
 */
export const projectDirFor = (layoutPath: string): string =>
  path.dirname(path.dirname(layoutPath));

/**
 * Which redline does this mark belong to?
 *
 * `customData.redline.id` is authoritative, because it is minted per redline and
 * survives ungrouping and regrouping - Excalidraw mints a fresh group id on a
 * regroup, which would orphan the record bound to the old one.
 *
 * The fallbacks exist so that marks drawn before any of this existed are still
 * captured rather than dropped: the outermost group id if there is one, else the
 * element's own id, which makes it a redline of one. Both are stable enough to
 * write, and both get replaced by a minted id the first time the mark is
 * touched.
 */
const redlineIdOf = (el: Element): string =>
  el.customData?.redline?.id ?? el.groupIds?.at(-1) ?? el.id;

/**
 * Is this a mark, as opposed to something Bonsai owns - or nothing at all?
 *
 * Text with no text in it is the "nothing at all" case, and it has to be
 * excluded here rather than tidied up afterwards. Excalidraw leaves a live,
 * empty text element behind when a text entry is undone - the undo reverts what
 * was typed, and the element itself only goes on a second undo - and an empty
 * note is not a remark about anything. Without this, every undone note writes a
 * folder into the project repo holding an invisible, zero-size mark, and it
 * stays there. Two of them were found on the first board this ran on.
 *
 * Excluding it here also removes any record it already had, because a redline
 * is removed exactly when its marks stop being marks.
 */
const isMark = (el: Element): boolean => {
  if (el.isDeleted || el.customData?.bonsai) {
    return false;
  }
  if (typeof el.x !== "number" || typeof el.y !== "number") {
    return false;
  }
  if (el.type === "text") {
    const text = (el as { text?: string }).text;
    return typeof text === "string" && text.trim() !== "";
  }
  return true;
};

/**
 * Keep what a person decided; replace what the canvas decided.
 *
 * A redline's geometry is the scene's to overwrite on every write. Its note,
 * status, resolution, issue and creation time are not - those were set by a
 * human or by an earlier write, and an autosave that reset them would quietly
 * undo work. So an existing record is read first and merged over.
 */
const merge = (fresh: Redline, existing: Redline | null): Redline =>
  existing
    ? {
        ...fresh,
        note: existing.note,
        author: existing.author,
        guest: existing.guest,
        created: existing.created,
        status: existing.status,
        resolved: existing.resolved,
        issue: existing.issue,
        anchor: { ...fresh.anchor, visibility: existing.anchor.visibility },
      }
    : fresh;

/**
 * @param write when false, computes what would be written without touching a file.
 */
/** Assets already complained about, so a missing one is logged once. */
const missingAssets = new Set<string>();

/**
 * The images a record's marks refer to, read from the board's assets.
 *
 * Deduplicated by `fileId`, because the same photo pasted twice is one file:
 * ids are content hashes, so two marks sharing one are sharing the bytes too.
 *
 * A mark whose asset cannot be read is *not* dropped. The image is a copy for
 * other readers; the mark itself is anchored geometry and still worth writing,
 * so a missing file costs an unfilled box in Blender rather than a lost remark.
 */
const imagesFor = (boardId: string, marks: readonly Mark[]): MarkImage[] => {
  const images = new Map<string, MarkImage>();
  for (const mark of marks) {
    const fileId = mark.element.fileId;
    if (mark.element.type !== "image" || typeof fileId !== "string" || images.has(fileId)) {
      continue;
    }
    const record = findFile(fileId, boardId);
    try {
      images.set(fileId, {
        fileId,
        extension: extensionForMime(record?.mime_type ?? ""),
        bytes: readAsset(boardId, fileId),
      });
    } catch (error) {
      if (!missingAssets.has(fileId)) {
        missingAssets.add(fileId);
        console.warn(
          `[sketchspace] redline image ${fileId} could not be read, so it is not stored ` +
            `beside the record; the mark is written anyway:`,
          error,
        );
      }
    }
  }
  return [...images.values()];
};

export const pushBoardToRedlines = (boardId: string, write: boolean): RedlinePush => {
  const errors: string[] = [];
  const projects = new Map<
    string,
    { written: string[]; removed: string[]; seen: Set<string>; layouts: Set<string> }
  >();

  for (const page of listPages(boardId)) {
    const elements = getElements(page.id) as unknown as Element[];

    // Which layout is this page? The Bonsai elements say so; a page with none is
    // a plain whiteboard, and a mark on it is anchored to nothing we can name.
    const layoutPath = elements.find((el) => el.customData?.bonsai?.layout)?.customData?.bonsai
      ?.layout;
    if (!layoutPath || !existsSync(layoutPath)) {
      continue;
    }

    let placements;
    try {
      placements = placementsAsDrawn(parseLayout(layoutPath));
    } catch (error) {
      errors.push(`${page.name}: cannot read its sheet - ${(error as Error).message}`);
      continue;
    }

    const dir = projectDirFor(layoutPath);
    const project =
      projects.get(dir) ??
      { written: [], removed: [], seen: new Set<string>(), layouts: new Set<string>() };
    projects.set(dir, project);
    project.layouts.add(path.basename(layoutPath));

    // Group the marks first, so a redline is written once with all of its marks
    // rather than once per mark.
    const grouped = new Map<string, Element[]>();
    for (const el of elements) {
      if (!isMark(el)) {
        continue;
      }
      const id = redlineIdOf(el);
      // Seen, whatever becomes of it below. A redline still present in the
      // scene is never removed from disk, even if this pass declines to write
      // it - see the removal loop.
      project.seen.add(id);
      const list = grouped.get(id);
      if (list) {
        list.push(el);
      } else {
        grouped.set(id, [el]);
      }
    }

    for (const [id, marks] of grouped) {
      // The redline as a whole is anchored to one drawing, chosen from the
      // rectangles all of its marks occupy - not from the corner of the first
      // one, which filed a mark straddling the edge of a drawing as a sheet
      // mark and so kept it out of the model entirely.
      const found = drawingForMarks(
        placements,
        marks.map((el) => ({
          x: el.x / MM_TO_PX,
          y: el.y / MM_TO_PX,
          width: span(el.width) / MM_TO_PX,
          height: span(el.height) / MM_TO_PX,
        })),
      );
      if (!found) {
        // Sheet-anchored: a general note, a titleblock mark. Deliberately not
        // written yet - see the note at the end of this file.
        continue;
      }

      const anchored: Mark[] = [];
      for (const el of marks) {
        const mark = markFromElement(found.view, found.placed, el);
        if (mark) {
          anchored.push(mark);
        }
      }
      if (anchored.length === 0) {
        continue;
      }

      const fresh: Redline = {
        schema: REDLINE_SCHEMA,
        id,
        note: null,
        author: null,
        guest: null,
        created: new Date().toISOString(),
        status: "open",
        resolved: null,
        issue: null,
        anchor: {
          kind: "model",
          drawing: found.placed.globalId,
          visibility: "this-view",
          plane: found.view.plane,
        },
        viewpoint: null,
        drawnOn: {
          layout: path.basename(layoutPath),
          scale: found.view.scale,
          at: [round(found.placed.x), round(found.placed.y)],
        },
      };

      const existing = readRedline(dir, id);
      const record = merge(fresh, existing?.redline ?? null);
      if (write) {
        writeRedline(dir, record, anchored);
        // Here and not in `writeRedline`, because this is the one pass that has
        // seen the record's whole mark set - the only safe place to prune from.
        syncRedlineImages(dir, id, imagesFor(boardId, anchored));
      }
      project.written.push(id);
    }
  }

  // A redline whose marks have all gone is removed - but only one this board
  // owns, only one with no issue pointing at it, and only after its own sheet
  // has been seen in this pass. Anything else and a half-loaded board could
  // delete records it simply had not looked at.
  //
  // The test is whether the marks are still in the scene, NOT whether this pass
  // wrote them. Those differ: a mark whose drawing has gone from the sheet is
  // skipped by the loop above, and treating that as "gone" would delete a record
  // whose marks are sitting on screen. That is how a moved drawing came within
  // one keystroke of destroying three records.
  for (const [dir, project] of projects) {
    for (const id of listRedlines(dir)) {
      if (project.seen.has(id)) {
        continue;
      }
      const existing = readRedline(dir, id);
      if (
        !existing ||
        existing.redline.issue ||
        !existing.redline.drawnOn ||
        !project.layouts.has(existing.redline.drawnOn.layout)
      ) {
        continue;
      }
      if (write) {
        rmSync(redlineDir(dir, id), { recursive: true, force: true });
      }
      project.removed.push(id);
    }
  }

  return {
    projects: [...projects].map(([dir, p]) => ({
      dir,
      written: p.written,
      removed: p.removed,
    })),
    errors,
  };
};

/* ------------------------------ reprojection ------------------------------ */

export type Reprojection = { pageId: string; elements: SyncElement[] };

/** A placement has moved if it is further than this (mm) from where it was. */
const PLACEMENT_EPSILON = 0.01;

/** A width or a height off an element of unknown shape. */
const span = (value: unknown): number => (typeof value === "number" ? value : 0);

/**
 * Put every mark back where its record says it belongs.
 *
 * This is the one mechanism that keeps the scene and the store in step, and it
 * replaced a worse one. The first attempt shifted marks by the same delta it had
 * just written to the layout - which works only if *every* move is caught. Miss
 * one, and the scene drifts from the records with nothing to detect or repair
 * it: an undo, a drawing Bonsai moves while the board is closed, a move a client
 * applies that no write-back sees. All of those are the same bug, and all of
 * them are fixed by deriving the position instead of tracking the change.
 *
 * So: a mark's position in the scene is *derived*. The record holds where the
 * remark is on the building, which is the thing that was meant and the thing
 * that does not change when a drawing is moved, re-scaled or re-cropped. Paper
 * coordinates are a view of it, recomputed from the drawing's current placement
 * whenever that placement might have changed.
 *
 * The exception is a mark someone has just moved by hand, whose own write is
 * still inside the debounce: reprojecting that would revert it. Telling the two
 * apart is done by asking whether the *drawing* has moved since the record was
 * written - `drawnOn.at` against the placement now - and not by comparing
 * timestamps. A mark's `updated` comes from whichever machine drew it, so a
 * laptop whose clock runs fast would have its marks look permanently newer than
 * their records and quietly stop being reprojected at all. Two clocks cannot
 * answer this; the sheet can.
 *
 * So: if the drawing has moved, the paper coordinates in the scene are stale by
 * definition and the record wins. If it has not, any disagreement is someone's
 * edit and the scene wins until its write lands.
 *
 * @param write when false, computes the patches without applying them.
 * @param onlyPageId limits the work to one page - a board can hold sixty-four
 *   sheets, and opening one is no reason to read the records of the other
 *   sixty-three.
 */
export const reprojectBoard = (
  boardId: string,
  write: boolean,
  onlyPageId?: string,
): Reprojection[] => {
  const out: Reprojection[] = [];

  for (const page of listPages(boardId)) {
    if (onlyPageId && page.id !== onlyPageId) {
      continue;
    }
    const elements = getElements(page.id) as unknown as Element[];
    const layoutPath = elements.find((el) => el.customData?.bonsai?.layout)?.customData?.bonsai
      ?.layout;
    if (!layoutPath || !existsSync(layoutPath)) {
      continue;
    }

    let placements;
    try {
      placements = placementsAsDrawn(parseLayout(layoutPath));
    } catch {
      continue; // the sheet is mid-write; the next pass will catch it
    }

    const live = new Map<string, Element>();
    // Where the canvas currently has each drawing, which is not always where
    // the layout file has it - see `onCanvas` below.
    const onCanvas = new Map<string, PlacedRect>();
    for (const el of elements) {
      if (el.isDeleted) {
        continue;
      }
      const meta = el.customData?.bonsai;
      if (!meta) {
        live.set(el.id, el);
        continue;
      }
      if (
        meta.layout === layoutPath &&
        meta.groupKey &&
        meta.role === "foreground" &&
        typeof el.width === "number" &&
        typeof el.height === "number"
      ) {
        onCanvas.set(meta.groupKey, {
          x: el.x / MM_TO_PX,
          y: el.y / MM_TO_PX,
          width: el.width / MM_TO_PX,
          height: el.height / MM_TO_PX,
        });
      }
    }
    if (live.size === 0) {
      continue;
    }

    const dir = projectDirFor(layoutPath);
    const sheet = path.basename(layoutPath);
    const patches: SyncElement[] = [];

    for (const id of listRedlines(dir)) {
      const record = readRedline(dir, id);
      if (!record || record.redline.drawnOn?.layout !== sheet) {
        continue;
      }

      // The drawing this redline is anchored to, as this sheet places it now.
      // Gone means the drawing has been taken off the sheet: the record is an
      // orphan and its marks are left exactly where they are, because moving
      // them would be guessing.
      let target: { placed: (typeof placements)[number]; view: NonNullable<ReturnType<typeof readDrawingView>> } | null =
        null;
      for (const placed of placements) {
        if (placed.kind !== "drawing" || placed.globalId !== record.redline.anchor.drawing) {
          continue;
        }
        const view = readDrawingView(placed.href);
        if (view) {
          // The canvas's rectangle, not the file's, when the canvas has one.
          //
          // A mark belongs on the drawing *as drawn*, and the canvas is where
          // it is drawn. The layout file is a couple of seconds behind during a
          // drag - the write is debounced - and waiting for it was the whole of
          // the lag between letting go of a drawing and its marks catching up.
          //
          // Trusting the canvas here is not the same as trusting it for the
          // record: `pushBoardToRedlines` still measures against the file, and
          // flushes the layout first so the two agree before anything is
          // written. Display follows the screen; the store follows the file.
          //
          // **Position only, and only when it genuinely differs.** Two reasons,
          // both learned the hard way:
          //
          // - The canvas's *size* lags the drawing. A drawing regenerated at
          //   another scale is a new file long before anything resizes the
          //   rectangle on screen, and mapping the new viewBox onto the old
          //   rectangle cancels the rescale exactly - the same cancellation
          //   that made a rescaled sheet keep its marks the size they were.
          //   Size comes from `placementsAsDrawn`, which reads the drawing.
          // - A canvas rectangle is millimetres rounded through pixels, so it
          //   is a lossy copy of the file's. Preferring it unconditionally put
          //   a few thousandths of a pixel of drift into every reprojection for
          //   no reason at all.
          const canvas = onCanvas.get(placed.groupKey);
          const pending =
            canvas &&
            (Math.abs(canvas.x - placed.x) > PLACEMENT_EPSILON ||
              Math.abs(canvas.y - placed.y) > PLACEMENT_EPSILON);
          target = {
            placed: pending ? { ...placed, x: canvas.x, y: canvas.y } : placed,
            view,
          };
          break;
        }
      }
      if (!target) {
        continue;
      }

      // Has the drawing moved *or been redrawn* since these marks were written?
      // That - and only that - is what makes the scene's paper coordinates
      // stale. A record from before `at` was stored says nothing either way, and
      // is reprojected: it is the state this was built to repair, and the next
      // write fills it in.
      //
      // The scale is checked as well as the position, and not because the two
      // are independent in practice - Bonsai re-centres a drawing's image
      // whenever it resizes it, so a rescaled drawing nearly always moves too.
      // Nearly always is not a guarantee, and a drawing redrawn at a new scale
      // whose corner happened to stay put would leave every mark on it at its
      // old paper size: right place, wrong size, which is harder to notice than
      // being in the wrong place entirely.
      const at = record.redline.drawnOn?.at ?? null;
      const placementChanged =
        !at ||
        Math.abs(target.placed.x - at[0]) > PLACEMENT_EPSILON ||
        Math.abs(target.placed.y - at[1]) > PLACEMENT_EPSILON ||
        (record.redline.drawnOn?.scale ?? null) !== (target.view.scale ?? null);

      let moved = false;
      for (const mark of record.marks) {
        const current = live.get(mark.id);
        if (!current) {
          continue;
        }
        const { element } = elementFromMark(target.view, target.placed, mark);
        // Size as well as position: a mark on a rescaled drawing whose corner
        // happened to stay put is in the right place at the wrong size, and
        // comparing only the origin would call that settled.
        const sameSpot = Math.hypot(element.x - current.x, element.y - current.y) < 0.05;
        const sameSize =
          Math.abs(span(element.width ?? current.width) - span(current.width)) < 0.05 &&
          Math.abs(span(element.height ?? current.height) - span(current.height)) < 0.05 &&
          // Stroke width and font size scale with the drawing as well, and a
          // tighter tolerance: a hairline is a fraction of a pixel wide and a
          // 0.05 slack would swallow a doubling of it.
          Math.abs(span(element.strokeWidth ?? current.strokeWidth) - span(current.strokeWidth)) <
            0.001 &&
          Math.abs(span(element.fontSize ?? current.fontSize) - span(current.fontSize)) < 0.001;
        if (sameSpot && sameSize) {
          continue; // already where it belongs, at the size it belongs at
        }
        if (!placementChanged) {
          continue; // the drawing has not moved, so this is someone's own edit
        }
        moved = true;
        patches.push({
          ...current,
          ...element,
          id: current.id,
          // Not a person's edit, so `updated` is left alone - bumping it would
          // make this mark look newer than its record and exclude it from the
          // next reprojection, which is exactly when it would be needed again.
          updated: current.updated,
          version: (current.version ?? 1) + 1,
          versionNonce: Math.floor(Math.random() * 2 ** 31),
        } as unknown as SyncElement);
      }

      // `at` has to mean "the placement these paper positions correspond to",
      // so it is refreshed here as well as by a write. Leaving it to the writer
      // alone breaks as soon as a drawing is moved and then moved *back*: the
      // placement would match a stale `at`, this would conclude the drawing had
      // never moved, and the marks would be stranded at the position the last
      // reprojection gave them. The record's geometry is untouched - only this
      // one bookkeeping field changes.
      if (moved && write) {
        writeRedline(
          dir,
          {
            ...record.redline,
            drawnOn: record.redline.drawnOn
              ? {
                  ...record.redline.drawnOn,
                  // The scale alongside it, for the same reason: left stale,
                  // it disagrees with the drawing for ever and every later
                  // pass concludes the placement has changed again.
                  scale: target.view.scale,
                  at: [round(target.placed.x), round(target.placed.y)],
                }
              : null,
          },
          record.marks,
        );
      }
    }

    if (patches.length === 0) {
      continue;
    }
    if (write) {
      const accepted = applyUpdate(page.id, patches);
      if (accepted.length > 0) {
        out.push({ pageId: page.id, elements: accepted });
      }
    } else {
      out.push({ pageId: page.id, elements: patches });
    }
  }

  return out;
};

/* -------------------------------- autosave -------------------------------- */

const AUTOSAVE_MS = 2000;

const pending = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Is this element one this module would write?
 *
 * The trigger has to be its own, because marks carry no `customData.bonsai` and
 * so never reach the layout autosave - which is exactly how a first attempt at
 * this wired nothing to anything.
 */
export const touchesRedlines = (el: unknown): boolean =>
  !(el as { customData?: { bonsai?: unknown } | null } | null)?.customData?.bonsai;

/**
 * Write this board's redlines after a pause in drawing.
 *
 * The layout is flushed first, for the same reason the Alt+click probe flushes
 * it: a mark is anchored against the layout *file*, so a drawing moved moments
 * ago has to be where it now is before anything is anchored to where it was.
 * Unlike the probe, getting this wrong would persist the mistake.
 *
 * Moving a drawing does not dirty a redline's *geometry* - that is the point of
 * anchoring - but it does dirty what the record says about the drawing it was
 * anchored against, and a rescale changes the paper size of everything derived
 * from it. So the Bonsai-side paths schedule this too, after they reproject.
 *
 * Not doing so was a real bug and an instructive one. A sheet rescaled in
 * Bonsai reprojected the canvas correctly and then nothing re-derived the
 * records, because `reprojectBoard` rewrites a record *in place* - old marks,
 * refreshed bookkeeping. The marks therefore kept the paper font size and
 * stroke width they were first written with, and text visibly refused to scale
 * while everything around it did. The scene was right and the store was a
 * version behind, which is the hardest pair of states to tell apart by looking.
 *
 * @param onReprojected receives any marks this pass had to move, so the caller
 *   can push them to open clients. Flushing the layout here can move drawings,
 *   and a client that is not told keeps drawing against stale paper.
 */
export const scheduleRedlineAutosave = (
  boardId: string,
  onReprojected?: (patched: Reprojection[]) => void,
): void => {
  clearTimeout(pending.get(boardId));
  pending.set(
    boardId,
    setTimeout(() => {
      pending.delete(boardId);
      try {
        // Flush first: a mark is anchored against the layout *file*, so a
        // drawing moved moments ago has to be where it now is.
        flushLayoutAutosave(boardId);

        const patched = writeBoardRedlines(boardId);
        if (patched.length > 0) {
          onReprojected?.(patched);
        }
      } catch (error) {
        console.error(`[sketchspace] redline autosave failed for ${boardId}:`, error);
      }
    }, AUTOSAVE_MS),
  );
};

/**
 * Put every mark where its record says, then write the records.
 *
 * **The only way redlines should ever be written.** The two steps are not
 * independent: `pushBoardToRedlines` re-derives each mark from the scene and
 * believes what it finds, so running it against a scene that has not been
 * reprojected writes stale geometry into the record as though a person had
 * drawn it that way. The record is then self-consistent with the wrong size -
 * `drawnOn` matches the drawing, so reprojection finds nothing to do - and
 * nothing corrects it ever again.
 *
 * A single function rather than a documented ordering, because a rule that has
 * to be remembered at four call sites is a rule that will be forgotten at one.
 *
 * @returns the marks that had to move, for the caller to broadcast.
 */
export const writeBoardRedlines = (boardId: string): Reprojection[] => {
  const patched = reprojectBoard(boardId, true);
  const result = pushBoardToRedlines(boardId, true);
  for (const project of result.projects) {
    if (project.written.length > 0 || project.removed.length > 0) {
      console.log(
        `[sketchspace] redlines ${boardId}: ${project.written.length} written, ` +
          `${project.removed.length} removed in ${project.dir}`,
      );
    }
  }
  for (const e of result.errors) {
    console.warn(`[sketchspace] redlines ${boardId}: ${e}`);
  }

  // And on to whichever Blender holds the model, to be drawn in its drawing
  // views. After the write rather than before it, so what Blender is shown is
  // what is on disk; not awaited, because a reviewer's mark is stored whether
  // or not Blender is listening and a socket has no business on the critical
  // path of saving.
  pushBoardRedlines(boardId);

  return patched;
};

/** Flush any pending redline write immediately - used on shutdown. */
export const flushRedlineAutosaves = (): void => {
  for (const [boardId, timer] of pending) {
    clearTimeout(timer);
    try {
      // Nothing can be broadcast at shutdown, but a record written from a
      // scene that was never corrected is permanent, and this is the one pass
      // with no later one behind it.
      writeBoardRedlines(boardId);
    } catch (error) {
      console.warn(`[sketchspace] flushing redlines for ${boardId}: ${error}`);
    }
  }
  pending.clear();
};

/*
 * Sheet-anchored marks are not written yet.
 *
 * The record supports them - `kind: "sheet"`, positions in sheet millimetres -
 * but writing every stray mark on a whiteboard page into a project repo is a
 * different decision from writing a remark about a drawing, and it wants the
 * client to say which was meant rather than the server inferring it from where
 * the mark happens to sit. Until then a mark over no drawing stays in the scene
 * and out of git, which is the status quo and loses nothing.
 */
