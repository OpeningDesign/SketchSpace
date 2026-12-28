/**
 * Write a board's redlines into its project repo, from the command line.
 *
 *   npm run export:redlines -- <boardId> [--dry-run]
 *   npm run export:redlines            # lists boards
 *
 * The same `writeBoardRedlines` the autosave calls, so both paths behave
 * identically - including reprojecting the scene first, which matters most
 * here: this runs with the server stopped, so a drawing regenerated while it
 * was down leaves a scene that has never been corrected, and writing records
 * from that would bake the stale sizes in permanently. Mainly useful for seeing what *would* be written before letting
 * the autosave write it: these files land in the project repo beside the model
 * and the layouts, which is a repo you probably care about.
 *
 * Nothing here commits. By the decision in `roadmapping/markup-record.md`,
 * capturing a moment in git is a person's act.
 */
import path from "node:path";

import { config } from "../dist/server/config.js";
import { getBoard, listBoards, listPages } from "../dist/server/db.js";
import { pushBoardToRedlines, writeBoardRedlines } from "../dist/server/redlineWriter.js";
import { readRedline } from "../dist/server/redline.js";
import { requireServerStopped } from "./lib/require-server-stopped.mjs";

/** `writeBoardRedlines` reprojects and writes; this keeps its report. */
const writeBoardRedlinesWithReport = (id) => {
  writeBoardRedlines(id);
  // Re-read: the write has happened, so a second pass reports the settled state
  // without changing it.
  return pushBoardToRedlines(id, false);
};

const boardId = process.argv[2];
const dryRun = process.argv.includes("--dry-run");

if (!boardId) {
  console.log("\nusage: npm run export:redlines -- <boardId> [--dry-run]\n\nboards:");
  for (const board of listBoards()) {
    console.log(`  ${board.id}  ${board.name}  (${listPages(board.id).length} page(s))`);
  }
  console.log();
  process.exit(2);
}

const board = getBoard(boardId);
if (!board) {
  console.error(`\nno board ${boardId}\n`);
  process.exit(2);
}

// A real write is the running server's job to schedule; doing it from outside
// while it runs would race its own autosave. Previewing is read-only.
if (!dryRun) {
  await requireServerStopped(config.port);
}

console.log(`\nboard: ${board.name}${dryRun ? "   (dry run - nothing is written)" : ""}\n`);

// A dry run must touch nothing at all, so it cannot reproject either; it reports
// what would be written from the scene as it stands.
const result = dryRun ? pushBoardToRedlines(boardId, false) : writeBoardRedlinesWithReport(boardId);

if (result.projects.length === 0) {
  console.log("  no page on this board is a Bonsai sheet, so there is nothing to anchor to\n");
}

for (const project of result.projects) {
  console.log(`  ${project.dir}`);
  console.log(`    ${path.join("redlines", "")}`);
  for (const id of project.written) {
    const loaded = dryRun ? null : readRedline(project.dir, id);
    const marks = loaded ? `${loaded.marks.length} mark(s)` : "";
    const note = loaded?.redline.note ? ` "${loaded.redline.note}"` : "";
    const where = loaded?.redline.drawnOn ? ` on ${loaded.redline.drawnOn.layout}` : "";
    console.log(`      ${dryRun ? "would write" : "wrote"}  ${id}  ${marks}${note}${where}`);
  }
  for (const id of project.removed) {
    console.log(`      ${dryRun ? "would remove" : "removed"}  ${id}  (no marks left)`);
  }
  if (project.written.length === 0 && project.removed.length === 0) {
    console.log("      nothing to write - no marks over a drawing on any sheet");
  }
}

for (const e of result.errors) {
  console.warn(`  ! ${e}`);
}

console.log();
process.exit(result.errors.length === 0 ? 0 : 1);
