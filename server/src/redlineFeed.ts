/**
 * Sending a board's redlines to the Blender that holds its model.
 *
 * `redlineProjection.ts` turns a record into coordinates Bonsai can draw;
 * this finds which records belong to which drawing, and which Blender to send
 * them to. The split is so that the arithmetic can be checked with no server,
 * no password and no Blender - see the note at the top of that module.
 *
 * **Display is advisory.** A Bonsai without the handler simply never answers,
 * which is logged once per Blender and then stopped, exactly as the template
 * values do. Nothing is inconsistent as a result: the records are the truth and
 * the viewport overlay is a view of them.
 */
import path from "node:path";

import { askToShowRedlines } from "./bonsaiBridge.js";
import { parseLayout } from "./bonsaiLayout.js";
import { listBoards, listPages } from "./db.js";
import { placementsAsDrawn } from "./drawingSizes.js";
import { liveSourceForLayout } from "./ifcValues.js";
import { listRedlines, readRedline, redlineImageFor } from "./redline.js";
import { overlayFromRecord, type RedlineOverlay } from "./redlineProjection.js";
import { getElements } from "./store.js";
import { readDrawingView } from "./viewpoint.js";

/**
 * Add one board's redlines to `bySource`, projected into the model.
 *
 * A board's pages are walked because a record names its drawing by GlobalId and
 * only a layout says which file that is. A record whose drawing is on no sheet
 * of this board is skipped: it is an orphan, and there is no projection to put
 * it in.
 *
 * The same redline is added once even when its drawing is placed on two sheets,
 * or when two boards look at the same project. Blender shows the *drawing*, not
 * the sheet it was marked up on, so a second copy would be the same marks drawn
 * twice in the same place - `seen` is shared across the whole walk for that
 * reason.
 *
 * A source whose board has no redlines at all is still entered, with an empty
 * list. A push replaces everything the Blender is showing, so the empty list is
 * how the last mark on a model gets taken off the screen when it is deleted.
 */
const walkBoard = (
  boardId: string,
  bySource: Map<string, RedlineOverlay[]>,
  seen: Set<string>,
  incomplete: Set<string>,
  offline: Set<string>,
): void => {
  for (const page of listPages(boardId)) {
    const elements = getElements(page.id) as unknown as {
      customData?: { bonsai?: { layout?: string } };
    }[];
    const layoutPath = elements.find((el) => el.customData?.bonsai?.layout)?.customData?.bonsai
      ?.layout;
    if (!layoutPath) {
      continue; // a plain whiteboard page
    }

    const source = liveSourceForLayout(layoutPath);
    if (!source) {
      // No connected Blender holds this model, so there is nobody to tell.
      // Recorded rather than passed over: the only trace this used to leave was
      // the *absence* of a log line, which is indistinguishable from the
      // feature being broken. The usual cause is Bonsai's *Keep Web Connection*
      // preference being off, in which case a restarted Blender never
      // reconnects and nothing live reaches it until a sheet operator does it
      // by hand.
      offline.add(path.basename(layoutPath));
      continue;
    }
    if (!bySource.has(source)) {
      bySource.set(source, []);
    }

    let placements;
    try {
      placements = placementsAsDrawn(parseLayout(layoutPath));
    } catch {
      // Mid-write. "The next push carries it" was true when a push was a
      // delta; it is a lie now that a push replaces everything, because what
      // would go out is this sheet's marks *missing* - and a layout is being
      // rewritten precisely when Bonsai regenerates, which is when the marks
      // matter most. Nothing is sent to this Blender until it can be told the
      // truth in full.
      incomplete.add(source);
      continue;
    }

    const dir = path.dirname(path.dirname(layoutPath));
    const sheet = path.basename(layoutPath);

    for (const id of listRedlines(dir)) {
      if (seen.has(id)) {
        continue;
      }
      const record = readRedline(dir, id);
      if (!record || record.redline.drawnOn?.layout !== sheet) {
        continue;
      }
      const anchored = record.redline.anchor.drawing;
      if (record.redline.anchor.kind !== "model" || !anchored) {
        continue; // sheet-anchored: nothing in the model to draw it against
      }

      const placed = placements.find((p) => p.kind === "drawing" && p.globalId === anchored);
      if (!placed) {
        continue; // an orphan: its drawing is not on this sheet
      }
      const view = readDrawingView(placed.href);
      if (!view) {
        // Not `incomplete`: one unreadable drawing should cost its own marks,
        // not every mark on the model. Said once per file, because silence
        // here looks exactly like a redline that was never made.
        if (!unreadable.has(placed.href)) {
          unreadable.add(placed.href);
          console.warn(
            `[sketchspace] no projection in ${path.basename(placed.href)} - ` +
              `its redlines cannot be drawn in Bonsai`,
          );
        }
        continue;
      }
      unreadable.delete(placed.href);

      // Blender opens the file itself rather than being sent its bytes: a site
      // photo is megabytes on a queue meant for small operator payloads, and
      // Bonsai's server binds 127.0.0.1, so the two are on the same machine by
      // construction. The path is the copy beside the record, which is the only
      // one the project repo can offer.
      const overlay = overlayFromRecord(view, record.redline, record.marks, (fileId) =>
        redlineImageFor(dir, id, fileId),
      );
      if (!overlay) {
        continue;
      }

      seen.add(id);
      bySource.get(source)!.push(overlay);
    }
  }
};

/**
 * A projection, and the Blenders it could not be completed for.
 *
 * `incomplete` is the important half. A push replaces everything a Blender is
 * showing, so sending a projection that is missing a sheet is not a smaller
 * truth, it is a wrong one - those sources are left alone until the next push
 * can tell them everything.
 */
export type Projection = {
  bySource: Map<string, RedlineOverlay[]>;
  incomplete: Set<string>;
  /** Sheets whose model no connected Blender has open, by file name. */
  offline: Set<string>;
};

/** One board's redlines, grouped by the Blender that should draw them. */
export const projectBoardRedlines = (boardId: string): Projection => {
  const projection: Projection = {
    bySource: new Map(),
    incomplete: new Set(),
    offline: new Set(),
  };
  walkBoard(boardId, projection.bySource, new Set(), projection.incomplete, projection.offline);
  return projection;
};

/**
 * Every board's redlines, grouped by Blender.
 *
 * What a Blender is sent, because a push replaces everything it shows and two
 * boards can look at the same model: sending one board's marks alone would wipe
 * the other's off the screen. Which Blenders get sent to is a narrower question
 * - see `pushBoardRedlines`.
 */
export const projectAllRedlines = (): Projection => {
  const projection: Projection = {
    bySource: new Map(),
    incomplete: new Set(),
    offline: new Set(),
  };
  const seen = new Set<string>();
  for (const board of listBoards()) {
    walkBoard(board.id, projection.bySource, seen, projection.incomplete, projection.offline);
  }
  return projection;
};

/**
 * Blenders that have been told this board's redlines and did not answer.
 *
 * Keyed by source, so one Bonsai without the handler is complained about once
 * rather than every two seconds for the rest of the session.
 */
const silent = new Set<string>();
/** One push at a time per Blender, so a slow answer cannot stack up behind it. */
const inFlight = new Set<string>();
/** Drawings whose projection could not be read, complained about once each. */
const unreadable = new Set<string>();
/** Boards already reported as having no Blender to draw them. */
const unreachable = new Set<string>();

const send = (source: string, overlays: RedlineOverlay[]): void => {
  if (silent.has(source) || inFlight.has(source)) {
    return;
  }
  inFlight.add(source);
  void askToShowRedlines(source, overlays)
    .then((drawn) => {
      console.log(
        `[sketchspace] redlines on screen: ${overlays.length} sent to ` +
          `Blender ${source}, ${drawn} drawn`,
      );
    })
    .catch((error: Error) => {
      silent.add(source);
      console.log(
        `[sketchspace] Blender ${source} does not show redlines ` +
          `(${error.message}) - not asking it again`,
      );
    })
    .finally(() => {
      inFlight.delete(source);
    });
};

/**
 * Push redlines to whichever Blenders hold this board's models.
 *
 * Called after a redline write, which is the only thing that changes what there
 * is to draw. Deliberately not awaited by its callers: a reviewer's mark is
 * stored whether or not Blender is listening, and making a write wait on a
 * socket would put Blender's availability on the critical path of saving.
 *
 * Note the two different questions. *Which* Blenders to tell comes from this
 * board, because only this board changed; *what* to tell each of them comes
 * from every board, because a push replaces the lot.
 */
export const pushBoardRedlines = (boardId: string): void => {
  let targets;
  let everything;
  try {
    targets = projectBoardRedlines(boardId);
    everything = projectAllRedlines();
  } catch (error) {
    console.warn(`[sketchspace] could not project redlines for ${boardId}:`, error);
    return;
  }

  for (const source of targets.bySource.keys()) {
    if (everything.incomplete.has(source)) {
      continue; // told nothing rather than told wrong; the next push catches up
    }
    send(source, everything.bySource.get(source) ?? []);
  }

  // Said once per board, and again if it ever goes offline a second time, so a
  // feature that is doing nothing says why it is doing nothing.
  if (targets.bySource.size === 0 && targets.offline.size > 0) {
    if (!unreachable.has(boardId)) {
      unreachable.add(boardId);
      console.log(
        `[sketchspace] redlines not shown in Bonsai: no connected Blender has the model ` +
          `behind ${[...targets.offline].join(", ")}. Turn on Bonsai's ` +
          `"Keep Web Connection" preference - without it a restarted Blender does not reconnect.`,
      );
    }
  } else {
    unreachable.delete(boardId);
  }
};

/**
 * Push to one Blender that has just opened a model.
 *
 * Redlines are pushed rather than asked for, so without this a Bonsai started
 * after the last write would show nothing until somebody drew the next mark.
 * Wired to the bridge's `onBlenderAppeared` in `index.ts`.
 */
export const showRedlinesTo = (source: string): void => {
  silent.delete(source); // a Blender that has just arrived deserves another ask
  let everything;
  try {
    everything = projectAllRedlines();
  } catch (error) {
    console.warn(`[sketchspace] could not project redlines for ${source}:`, error);
    return;
  }
  const overlays = everything.bySource.get(source);
  if (overlays?.length && !everything.incomplete.has(source)) {
    send(source, overlays);
  }
};

/** A Blender that reconnects deserves another chance to be asked. */
export const forgetSilentBlenders = (): void => {
  silent.clear();
};
