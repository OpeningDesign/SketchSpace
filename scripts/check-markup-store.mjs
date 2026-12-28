/**
 * The markup store: is a record ever removed when its marks are still there?
 *
 * `check:redline` proves the coordinate maths. This proves the thing that
 * actually threatened to lose work: the rule deciding when a record on disk is
 * stale enough to delete. The first version of that rule removed any record
 * this pass had not written - and a mark whose drawing has moved out from under
 * it is not written, so dragging a drawing across a sheet put every record on
 * that sheet one keystroke from deletion.
 *
 * So the cases are:
 *
 * - marks in the scene and over a drawing: the record is written;
 * - marks in the scene but over no drawing: the record is KEPT, untouched;
 * - marks deleted: the record is removed, because that is a person saying so;
 * - a record with an issue pointing at it: never removed, whatever the scene says.
 *
 *   npm run build:server
 *   npm run check:markup-store -- "<project>/layouts/A01 - this and that.svg"
 *
 * The sheet is copied into a temporary directory, along with the drawings it
 * references, and given a throwaway database. Nothing is read from, or written
 * to, a real project or the real data directory.
 */
import { copyFileSync, mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

let failures = 0;

const check = (label, ok, detail = "") => {
  console.log(`${ok ? "  ok  " : " FAIL "} ${label}${detail ? ` - ${detail}` : ""}`);
  if (!ok) {
    failures++;
  }
};

const [layoutArg] = process.argv.slice(2);
if (!layoutArg) {
  console.error("usage: npm run check:markup-store -- <layout.svg>");
  process.exit(2);
}
const realLayout = path.resolve(layoutArg);
if (!existsSync(realLayout)) {
  console.error(`no such sheet: ${realLayout}`);
  process.exit(2);
}

const work = mkdtempSync(path.join(tmpdir(), "sketchspace-store-"));

// The database has to be chosen before anything that reads config is imported,
// which is why every import below this line is dynamic.
process.env.SKETCHSPACE_DATA_DIR = path.join(work, "data");

try {
  const { parseLayout, MM_TO_PX } = await import("../dist/server/bonsaiLayout.js");
  const { readDrawingView } = await import("../dist/server/viewpoint.js");

  /* ------------------------- a throwaway project ------------------------- */

  // Copy the sheet and everything it points at, keeping the relative paths its
  // hrefs depend on, so the copy parses exactly as the original does.
  const realLayoutsDir = path.dirname(realLayout);
  const layoutsDir = path.join(work, "project", "layouts");
  mkdirSync(layoutsDir, { recursive: true });
  const layoutPath = path.join(layoutsDir, path.basename(realLayout));
  copyFileSync(realLayout, layoutPath);

  for (const placed of parseLayout(realLayout).placements) {
    if (!existsSync(placed.href)) {
      continue;
    }
    const target = path.join(layoutsDir, path.relative(realLayoutsDir, placed.href));
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(placed.href, target);
  }

  const layout = parseLayout(layoutPath);
  const drawing = layout.placements.find(
    (p) => p.kind === "drawing" && p.role === "foreground" && readDrawingView(p.href),
  );
  if (!drawing) {
    console.error("that sheet has no drawing with a projection");
    process.exit(2);
  }

  /* ----------------------------- a board ---------------------------------- */

  const { createBoard, saveSceneJSON } = await import("../dist/server/db.js");
  const { applyUpdate, getElements } = await import("../dist/server/store.js");
  const { listRedlines, readRedline, writeRedline } = await import("../dist/server/redline.js");
  const { pushBoardToRedlines, projectDirFor, writeBoardRedlines } = await import(
    "../dist/server/redlineWriter.js",
  );

  const { board, page } = createBoard("markup store check");
  const projectDir = projectDirFor(layoutPath);

  // Somewhere comfortably inside the drawing, and somewhere comfortably off the
  // sheet - a mark the writer cannot anchor to anything.
  const over = {
    x: (drawing.x + drawing.width / 2) * MM_TO_PX,
    y: (drawing.y + drawing.height / 2) * MM_TO_PX,
  };
  const nowhere = { x: -4000 * MM_TO_PX, y: -4000 * MM_TO_PX };

  const stroke = (id, at, extra = {}) => ({
    id,
    index: `Z${id}`,
    type: "line",
    x: at.x,
    y: at.y,
    width: 40,
    height: 30,
    points: [
      [0, 0],
      [40, 30],
    ],
    angle: 0,
    strokeColor: "#e03131",
    // Geometry, not style: it scales with the drawing, so a rescale has to be
    // able to be seen in it.
    strokeWidth: 2,
    version: 1,
    versionNonce: 1,
    updated: Date.now(),
    isDeleted: false,
    groupIds: ["g1"],
    customData: { redline: { id: "01TESTTESTTESTTESTTESTTEST" } },
    ...extra,
  });

  // The placements, as the importer builds them: position in pixels, and the
  // metadata the layout writer measures a move against. Real ones, so that
  // writing the layout back is exercised rather than mocked.
  const placementEl = (placed, i) => ({
    id: `b${i}`,
    // Below the marks, which is where drawings belong.
    index: `P${String(i).padStart(3, "0")}`,
    type: "image",
    x: placed.x * MM_TO_PX,
    y: placed.y * MM_TO_PX,
    width: placed.width * MM_TO_PX,
    height: placed.height * MM_TO_PX,
    angle: 0,
    version: 1,
    versionNonce: 1,
    updated: Date.now(),
    isDeleted: false,
    groupIds: [],
    customData: {
      bonsai: {
        layout: layoutPath,
        groupKey: placed.groupKey,
        role: placed.role,
        globalId: placed.globalId,
        kind: placed.kind,
        imgX: placed.imgX,
        imgY: placed.imgY,
        groupTx: placed.groupTx,
        groupTy: placed.groupTy,
      },
    },
  });

  saveSceneJSON(
    page.id,
    JSON.stringify([
      ...layout.placements.map(placementEl),
      stroke("m1", over),
      stroke("m2", over),
    ]),
  );

  /* ------------------------------- the cases ------------------------------- */

  const push = () => pushBoardToRedlines(board.id, true);

  let result = push();
  const id = "01TESTTESTTESTTESTTESTTEST";
  check(
    "two marks sharing a redline id are written once, as one record",
    result.projects.length === 1 &&
      result.projects[0].written.length === 1 &&
      result.projects[0].written[0] === id,
    `written ${JSON.stringify(result.projects[0]?.written ?? [])}`,
  );
  check(
    "and the record holds both marks",
    readRedline(projectDir, id)?.marks.length === 2,
    `${readRedline(projectDir, id)?.marks.length} mark(s)`,
  );

  // The drawing moves out from under them. In the app the marks follow it, but
  // the writer must survive the window where they have not yet - and the case
  // where the drawing has left the sheet altogether.
  applyUpdate(page.id, [
    stroke("m1", nowhere, { version: 2, versionNonce: 2 }),
    stroke("m2", nowhere, { version: 2, versionNonce: 2 }),
  ]);
  result = push();
  check(
    "a mark over no drawing does not delete its record",
    listRedlines(projectDir).includes(id) && (result.projects[0]?.removed.length ?? 0) === 0,
    `on disk: ${JSON.stringify(listRedlines(projectDir))}`,
  );
  check(
    "and the record is left exactly as it was",
    readRedline(projectDir, id)?.marks.length === 2,
    "still two marks, written against the drawing",
  );

  // Back over the drawing, and it writes again rather than having given up.
  applyUpdate(page.id, [
    stroke("m1", over, { version: 3, versionNonce: 3 }),
    stroke("m2", over, { version: 3, versionNonce: 3 }),
  ]);
  result = push();
  check(
    "a mark that comes back is written again",
    result.projects[0]?.written.includes(id) === true,
    `written ${JSON.stringify(result.projects[0]?.written ?? [])}`,
  );

  // Deleting the marks is a person saying the remark is gone.
  applyUpdate(page.id, [
    stroke("m1", over, { version: 4, versionNonce: 4, isDeleted: true }),
    stroke("m2", over, { version: 4, versionNonce: 4, isDeleted: true }),
  ]);
  result = push();
  check(
    "deleting every mark removes the record",
    !listRedlines(projectDir).includes(id) && result.projects[0]?.removed.includes(id) === true,
    `removed ${JSON.stringify(result.projects[0]?.removed ?? [])}`,
  );

  // A record an issue points at is never removed, whatever the scene says. The
  // scene is one board's view; an issue is a commitment someone else can see.
  const kept = "01KEEPKEEPKEEPKEEPKEEPKEEP";
  writeRedline(
    projectDir,
    {
      schema: "sketchspace.redline/1",
      id: kept,
      note: "check the head height here",
      author: null,
      guest: null,
      created: new Date().toISOString(),
      status: "open",
      resolved: null,
      issue: { host: "example", repo: "x/y", number: 7, url: "https://example/x/y/issues/7", cachedState: null, cachedAt: null },
      anchor: {
        kind: "model",
        drawing: drawing.globalId,
        visibility: "this-view",
        plane: readDrawingView(drawing.href).plane,
      },
      viewpoint: null,
      drawnOn: { layout: path.basename(layoutPath), scale: readDrawingView(drawing.href).scale },
    },
    [],
  );
  result = push();
  check(
    "a record with an issue is never removed",
    listRedlines(projectDir).includes(kept),
    `on disk: ${JSON.stringify(listRedlines(projectDir))}`,
  );

  // And a record belonging to another sheet is left alone, because this board
  // never looked at it.
  const other = "01OTHEROTHEROTHEROTHEROTHE";
  const otherRecord = JSON.parse(
    readFileSync(path.join(projectDir, "redlines", kept, "redline.json"), "utf8"),
  );
  otherRecord.id = other;
  otherRecord.issue = null;
  otherRecord.drawnOn.layout = "A99 - not on this board.svg";
  mkdirSync(path.join(projectDir, "redlines", other), { recursive: true });
  writeFileSync(
    path.join(projectDir, "redlines", other, "redline.json"),
    JSON.stringify(otherRecord, null, 2),
  );
  writeFileSync(
    path.join(projectDir, "redlines", other, "marks.json"),
    JSON.stringify({ schema: "sketchspace.marks/1", redline: other, marks: [] }, null, 2),
  );
  result = push();
  check(
    "a record for a sheet this board does not have is left alone",
    listRedlines(projectDir).includes(other),
    `on disk: ${JSON.stringify(listRedlines(projectDir))}`,
  );

  /* ---------------------------- empty notes ------------------------------ */

  // Undoing a note leaves a live text element with nothing in it - the undo
  // reverts what was typed, and the element only goes on a second undo. An
  // empty note is not a remark, and must not be filed as one.
  const emptyId = "01EMPTYEMPTYEMPTYEMPTYEMPT";
  const note = (text) => ({
    ...stroke("t1", over, { customData: { redline: { id: emptyId } }, groupIds: [] }),
    type: "text",
    text,
    originalText: text,
    points: undefined,
    fontSize: 20,
    fontFamily: 1,
  });

  applyUpdate(page.id, [note("check this head height")]);
  push();
  check(
    "a note with text in it is written",
    listRedlines(projectDir).includes(emptyId),
    "as any other mark",
  );

  applyUpdate(page.id, [{ ...note(""), version: 5, versionNonce: 5 }]);
  const afterEmptying = push();
  check(
    "emptying it takes its record away again",
    !listRedlines(projectDir).includes(emptyId) &&
      afterEmptying.projects[0]?.removed.includes(emptyId) === true,
    "an invisible, empty note has nothing to say",
  );

  applyUpdate(page.id, [
    { ...note(""), id: "t2", customData: { redline: { id: "01NEVERNEVERNEVERNEVERNEVE" } }, version: 1 },
  ]);
  push();
  check(
    "and an empty note is never written in the first place",
    !listRedlines(projectDir).includes("01NEVERNEVERNEVERNEVERNEVE"),
    `on disk: ${JSON.stringify(listRedlines(projectDir))}`,
  );

  // Clear them out before the move tests, which measure one mark.
  applyUpdate(
    page.id,
    ["t1", "t2"].map((id) => {
      const el = getElements(page.id).find((e) => e.id === id);
      return { ...el, isDeleted: true, version: el.version + 10, versionNonce: el.versionNonce + 1 };
    }),
  );
  push();

  /* --------------------- moving the drawing, and undo --------------------- */

  // A move and its undo are the same thing to the server: the drawing's
  // position changes and the layout is written. The marks on it have to follow
  // both ways, or the scene and the records drift apart by exactly one move -
  // which is how this was found.
  const { pushBoardToLayouts } = await import("../dist/server/layoutWriter.js");
  const { elementFromMark, drawingUnder } = await import("../dist/server/redline.js");
  const { reprojectBoard } = await import("../dist/server/redlineWriter.js");

  // Through `applyUpdate`, not `saveSceneJSON`: the store holds this page in
  // memory now, and writing the database behind its back would change nothing.
  const moveId = "01MOVEMOVEMOVEMOVEMOVEMOVE";
  applyUpdate(page.id, [
    stroke("m3", over, { customData: { redline: { id: moveId } }, groupIds: [] }),
  ]);
  push();

  /** Where the mark is now, and where its record says it should be. */
  const agreementOf = (markId, redlineId) => {
    const els = getElements(page.id);
    const mark = els.find((el) => el.id === markId);
    const placements = parseLayout(layoutPath).placements;
    const found = drawingUnder(placements, mark.x / MM_TO_PX, mark.y / MM_TO_PX);
    const record = readRedline(projectDir, redlineId);
    if (!found || !record?.marks.length) {
      return { mark, off: Infinity, over: Boolean(found) };
    }
    const back = elementFromMark(found.view, found.placed, record.marks[0]).element;
    return { mark, off: Math.hypot(back.x - mark.x, back.y - mark.y), over: true };
  };
  const agreement = () => agreementOf("m3", moveId);

  /**
   * Drag the drawing - and its view-title with it - by millimetres, then do
   * what the server does after a layout write: write the layout, then put the
   * marks back where their records say.
   */
  const dragDrawing = (dxMm, dyMm) => {
    const moved = getElements(page.id)
      .filter((el) => el.customData?.bonsai?.groupKey === drawing.groupKey)
      .map((el) => ({
        ...el,
        x: el.x + dxMm * MM_TO_PX,
        y: el.y + dyMm * MM_TO_PX,
        version: el.version + 1,
        versionNonce: el.versionNonce + 1,
      }));
    applyUpdate(page.id, moved);
    pushBoardToLayouts(board.id, true);
    reprojectBoard(board.id, true);
  };

  const started = agreement();
  check("a mark and its record agree to begin with", started.off < 0.01, `${started.off.toFixed(4)} px`);

  dragDrawing(73, 62);
  const afterMove = agreement();
  check(
    "the mark follows the drawing when it is moved",
    afterMove.over && afterMove.off < 0.01,
    afterMove.over ? `${afterMove.off.toFixed(4)} px from where its record puts it` : "left behind, over nothing",
  );

  dragDrawing(-73, -62);
  const afterUndo = agreement();
  check(
    "and follows it back when the move is undone",
    afterUndo.over && afterUndo.off < 0.01,
    afterUndo.over ? `${afterUndo.off.toFixed(4)} px from where its record puts it` : "left behind, over nothing",
  );

  // Further than the drawing is wide. Matching marks to a delta could never
  // have done this: the mark starts nowhere near the drawing's old rectangle,
  // which is exactly the shape of a drawing moved while nobody was looking.
  dragDrawing(drawing.width + 40, 0);
  const afterLeap = agreement();
  check(
    "a mark follows a move further than the drawing is wide",
    afterLeap.over && afterLeap.off < 0.01,
    afterLeap.over ? `${afterLeap.off.toFixed(4)} px from where its record puts it` : "left behind, over nothing",
  );
  dragDrawing(-(drawing.width + 40), 0);

  // Someone drags the mark itself, with the drawing sitting still. That is an
  // edit, and it must survive - its own write is still inside the debounce.
  // This is the case the placement test distinguishes it from, and it is why
  // the guard asks whether the *drawing* moved rather than comparing clocks.
  const nudge = (el, byMm) => [
    {
      ...el,
      x: el.x + byMm * MM_TO_PX,
      version: el.version + 1,
      versionNonce: el.versionNonce + 1,
    },
  ];
  const byHand = getElements(page.id).find((el) => el.id === "m3");
  applyUpdate(page.id, nudge(byHand, 25));
  const movedByHand = getElements(page.id).find((el) => el.id === "m3").x;
  reprojectBoard(board.id, true);
  check(
    "a mark moved by hand is left alone while its drawing sits still",
    getElements(page.id).find((el) => el.id === "m3").x === movedByHand,
    "the drawing has not moved, so the difference is someone's edit",
  );

  // Put it back, so what follows starts from agreement.
  applyUpdate(page.id, nudge(getElements(page.id).find((el) => el.id === "m3"), -25));
  check(
    "and putting it back restores agreement",
    agreement().off < 0.01,
    `${agreement().off.toFixed(4)} px from where its record puts it`,
  );

  /* ------------------- a placement whose baseline lies ------------------- */

  // The state an undo leaves behind: the drawing's position *and* the server's
  // baseline are both reverted, so the pair is self-consistent and wrong. The
  // writer sees no move, nothing reconciles, and the marks - which are placed
  // against the layout file - end up visibly off the drawing. Reloading does
  // not help, because the server is the confused one.
  const { rebaseFromLayout, resyncPlacements } = await import("../dist/server/layoutWriter.js");

  const drawingEl = () =>
    getElements(page.id).find(
      (el) =>
        el.customData?.bonsai?.groupKey === drawing.groupKey &&
        el.customData.bonsai.role === drawing.role,
    );
  const sceneMm = () => drawingEl().x / MM_TO_PX;
  const layoutMm = () =>
    parseLayout(layoutPath).placements.find(
      (q) => q.groupKey === drawing.groupKey && q.role === drawing.role,
    ).x;

  /** What an undo does: it reverts the position *and* the server's baseline. */
  const revertLikeUndo = (byMm) => {
    applyUpdate(
      page.id,
      getElements(page.id)
        .filter((el) => el.customData?.bonsai?.groupKey === drawing.groupKey)
        .map((el) => ({
          ...el,
          x: el.x + byMm * MM_TO_PX,
          customData: {
            ...el.customData,
            bonsai: { ...el.customData.bonsai, groupTx: el.customData.bonsai.groupTx + byMm },
          },
          version: el.version + 1,
          versionNonce: el.versionNonce + 1,
        })),
    );
  };

  revertLikeUndo(160);
  check(
    "a reverted baseline hides the move from the layout writer",
    pushBoardToLayouts(board.id, false).total === 0,
    "position minus baseline comes to zero, so nothing is written",
  );

  // The client asserted this position a moment ago, so the baseline is
  // refreshed from the file and the difference becomes the move it really is.
  rebaseFromLayout(board.id, page.id, new Set([drawing.groupKey]));
  check(
    "re-measuring against the layout exposes the move an undo hid",
    pushBoardToLayouts(board.id, false).total === 1,
    `${pushBoardToLayouts(board.id, false).total} move(s) now pending`,
  );

  pushBoardToLayouts(board.id, true);
  reprojectBoard(board.id, true);
  const undone = agreement();
  check(
    "the undone position reaches the layout, and the marks come with it",
    Math.abs(sceneMm() - layoutMm()) < 0.01 && undone.off < 0.01,
    `sheet and scene agree at ${layoutMm().toFixed(2)} mm, marks ${undone.off.toFixed(4)} px out`,
  );

  // The page-open path still heals a baseline nobody asserted - left stale by a
  // missed refresh, a crash mid-write, anything at all.
  revertLikeUndo(160);
  const healed = resyncPlacements(board.id, true);
  check(
    "a stale baseline nobody asserted is put back from the layout file",
    healed.length === 1 && Math.abs(sceneMm() - layoutMm()) < 0.01,
    `${sceneMm().toFixed(2)} mm, layout says ${layoutMm().toFixed(2)} mm`,
  );
  // Page open does both, in this order, and the marks have to end up on the
  // drawing - which is the whole of what the person sees.
  reprojectBoard(board.id, true);
  check(
    "and its marks line up with it again",
    agreement().off < 0.01,
    `${agreement().off.toFixed(4)} px from where its record puts it`,
  );

  // A real un-written move looks different - position minus baseline is not
  // zero - and must never be snapped back by this.
  applyUpdate(
    page.id,
    getElements(page.id)
      .filter((el) => el.customData?.bonsai?.groupKey === drawing.groupKey)
      .map((el) => ({
        ...el,
        x: el.x + 40 * MM_TO_PX,
        version: el.version + 1,
        versionNonce: el.versionNonce + 1,
      })),
  );
  const movedTo = sceneMm();
  resyncPlacements(board.id, true);
  check(
    "a move that has not been written yet is left where it is",
    Math.abs(sceneMm() - movedTo) < 0.001,
    "a pending drag is the writer's business, not this one's",
  );

  // ...and its marks go with it immediately, without waiting for the write.
  // The layout file still has the drawing 40 mm to the left; the canvas is the
  // only thing that knows about this move. Marks used to sit still until the
  // layout autosave fired two seconds later and the file caught up, which is
  // the entire lag between letting go of a drawing and its marks arriving.
  // Measured as a translation rather than against the record, because the
  // record is still right and it is the *file* that is behind: moving a
  // placement rectangle translates every point mapped through it by exactly the
  // same amount, so the mark has to move the 40 mm the drawing moved.
  const layoutBeforeDrag = readFileSync(layoutPath, "utf8");
  const markBeforeDrag = getElements(page.id).find((el) => el.id === "m3").x;
  const dragPatches = reprojectBoard(board.id, true);
  const markAfterDrag = getElements(page.id).find((el) => el.id === "m3").x;
  check(
    "and its marks follow it before anything is written",
    dragPatches.length > 0 &&
      Math.abs(markAfterDrag - markBeforeDrag - 40 * MM_TO_PX) < 0.05,
    `the mark moved ${((markAfterDrag - markBeforeDrag) / MM_TO_PX).toFixed(2)} mm with the drawing's 40.00`,
  );
  check(
    "and nothing was written to do it",
    readFileSync(layoutPath, "utf8") === layoutBeforeDrag,
    "the layout write is still the autosave's to make",
  );

  // Put it back, so the sections below start from a settled sheet.
  applyUpdate(
    page.id,
    getElements(page.id)
      .filter((el) => el.customData?.bonsai?.groupKey === drawing.groupKey)
      .map((el) => ({
        ...el,
        x: el.x - 40 * MM_TO_PX,
        version: el.version + 1,
        versionNonce: el.versionNonce + 1,
      })),
  );
  reprojectBoard(board.id, true);

  /* --------------------- a sheet re-saved in Inkscape --------------------- */

  // Inkscape gives every group an `id` of its own the first time it saves a
  // layout, and Bonsai reassigns `data-id` when it regenerates a sheet. Either
  // one used to change the identity of every placement on the sheet, so a sync
  // saw thirteen new drawings and thirteen vanished ones: the page was rebuilt,
  // the rebuilt placements landed on top, and the board's marks disappeared
  // underneath them - still there, still selectable, invisible.
  // Last, because renaming every group changes the key the other tests address
  // their drawing by. A live mark to be buried, first.
  const { syncPageWithLayout } = await import("../dist/server/layoutSync.js");

  // Over the drawing *as it sits now* - the tests above have moved it - so that
  // it gets a record to be put back from.
  const nowAt = parseLayout(layoutPath).placements.find(
    (q) => q.groupKey === drawing.groupKey && q.role === drawing.role,
  );
  const middle = {
    x: (nowAt.x + nowAt.width / 2) * MM_TO_PX,
    y: (nowAt.y + nowAt.height / 2) * MM_TO_PX,
  };
  applyUpdate(page.id, [
    stroke("buried", middle, {
      customData: { redline: { id: "01BURIEDBURIEDBURIEDBURIED" } },
    }),
    // A note beside it, because type is the part of a markup that people watch:
    // it is what someone notices has not scaled.
    stroke("note", middle, {
      type: "text",
      text: "revise door swing",
      fontSize: 20,
      fontFamily: 1,
      width: 120,
      height: 25,
      points: undefined,
      index: "Znote",
      customData: { redline: { id: "01NOTENOTENOTENOTENOTENOTE" } },
    }),
  ]);
  push();

  // Through the writer, not through `markFromElement` directly - `check:redline`
  // covers the conversion, and what is in question here is whether a note filed
  // by the store itself carries its size as geometry.
  const noteRecord = readRedline(projectDir, "01NOTENOTENOTENOTENOTENOTE");
  const noteMark = noteRecord?.marks?.[0];
  check(
    "a note is filed with its type size as geometry",
    Boolean(noteMark) &&
      typeof noteMark.font === "number" &&
      !("fontSize" in noteMark.element) &&
      !("width" in noteMark.element),
    noteMark
      ? `font ${noteMark.font} plane metres, size ${JSON.stringify(noteMark.size)}`
      : "no record",
  );
  check(
    "the buried mark has a record to be put back from",
    listRedlines(projectDir).includes("01BURIEDBURIEDBURIEDBURIED"),
    `on disk: ${JSON.stringify(listRedlines(projectDir))}`,
  );
  const placedBefore = getElements(page.id).filter(
    (el) => el.customData?.bonsai?.groupKey,
  ).length;

  // Rename the ones that have an id and give one to the ones that do not -
  // whichever state the sheet arrived in, a re-save changes them. `\sid="` does
  // not match `data-id="`, because the character before `id` there is a dash.
  let svg = readFileSync(layoutPath, "utf8");
  let n = 0;
  svg = svg.replace(/(<g\b[^>]*?)\sid="[^"]*"/g, (_m, head) => `${head} id="x${(n += 2)}"`);
  svg = svg.replace(/<g\b(?![^>]*\sid=)([^>]*)>/g, (_m, rest) => `<g${rest} id="x${(n += 2)}">`);
  writeFileSync(layoutPath, svg, "utf8");
  check(
    "the test really did rename every group, as Inkscape does",
    n > 0,
    `${n / 2} group(s) renamed, ${placedBefore} placement element(s) on the page`,
  );

  const summary = syncPageWithLayout(getElements(page.id), board.id, layoutPath);
  check(
    "a sheet re-saved in Inkscape is the same sheet, not a new one",
    summary.added === 0 && summary.removed === 0,
    `${summary.added} added, ${summary.removed} removed, ${summary.updated} updated`,
  );

  if (summary.changed.length > 0) {
    applyUpdate(page.id, summary.changed);
  }
  const after = getElements(page.id);
  const lowestMark = after
    .filter((el) => !el.isDeleted && !el.customData?.bonsai && typeof el.index === "string")
    .reduce((low, el) => (low === null || el.index < low ? el.index : low), null);
  const highestPlacement = after
    .filter((el) => !el.isDeleted && el.customData?.bonsai && typeof el.index === "string")
    .reduce((high, el) => (high === null || el.index > high ? el.index : high), null);
  check(
    "and the drawings stay underneath the marks",
    lowestMark !== null && highestPlacement !== null && highestPlacement < lowestMark,
    `drawings up to ${highestPlacement}, marks from ${lowestMark}`,
  );

  // Now move it in the file, as Inkscape does, and run the path the watcher
  // runs. This is the third place a placement can change - the other two being
  // a client update and opening a page - and the one that was missed, which is
  // why a drawing moved in Inkscape with the board open left its marks standing.
  const buriedId = "01BURIEDBURIEDBURIEDBURIED";
  push();
  const movedInFile = readFileSync(layoutPath, "utf8").replace(
    new RegExp(`<g\\b[^>]*data-drawing="${drawing.globalId}"[^>]*>`),
    (tag) =>
      /\stransform="translate\(/.test(tag)
        ? tag.replace(
            /\stransform="translate\(([-0-9.]+),([-0-9.]+)\)"/,
            (_m, x, y) => ` transform="translate(${Number(x) + 37},${Number(y) - 21})"`,
          )
        : tag.replace(/^<g\b/, '<g transform="translate(37,-21)"'),
  );
  writeFileSync(layoutPath, movedInFile, "utf8");

  const before = agreementOf("buried", buriedId);
  const external = syncPageWithLayout(getElements(page.id), board.id, layoutPath);
  applyUpdate(page.id, external.changed);
  check(
    "a drawing moved in the file arrives in the scene",
    external.updated > 0 && agreementOf("buried", buriedId).off > 1,
    `${external.updated} placement(s) refreshed, mark now ${agreementOf("buried", buriedId).off.toFixed(1)} px out`,
  );

  for (const patched of reprojectBoard(board.id, true, page.id)) {
    void patched;
  }
  const followed = agreementOf("buried", buriedId);
  check(
    "and its marks are put back on it",
    followed.over && followed.off < 0.01,
    followed.over
      ? `${followed.off.toFixed(4)} px from where its record puts it (was ${before.off.toFixed(4)})`
      : "left behind, over nothing",
  );

  /* ------------------- a drawing redrawn at another scale ----------------- */

  // `check:redline` proves the arithmetic of this - a mark stored in plane
  // metres comes back on the same feature, at half the paper size, when the
  // drawing is redrawn at half scale. What it cannot prove is that anything
  // *asks*: the record is only consulted when the placement is judged to have
  // changed, and a rescale is a change of size, not of position.
  const drawingSvg = nowAt.href;
  const drawingAsWas = readFileSync(drawingSvg, "utf8");
  // Bonsai writes the matrix as nested lists - `[[a,b,tx],[c,d,ty],[0,0,1]]` -
  // so halve the numbers where they sit rather than re-joining the tokens, or
  // the brackets come back as NaN.
  const halveMatrix = (svg) =>
    svg.replace(/ifc:matrix3="([^"]*)"/, (_m, v) => {
      let seen = 0;
      const halved = v.replace(/-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/g, (n) =>
        seen++ < 6 ? String(Number(n) / 2) : n,
      );
      return `ifc:matrix3="${halved}"`;
    });
  // A regeneration halves the matrix that maps the model onto the paper *and*
  // the viewBox, in the same pass. Halving only the matrix stretches the same
  // content into the same box, which is not a scale change at all.
  const halveViewBox = (svg) =>
    svg.replace(/<svg\b[^>]*>/, (root) =>
      root
        .replace(
          /viewBox="([^"]*)"/,
          (_m, v) =>
            `viewBox="${v
              .trim()
              .split(/[\s,]+/)
              .map((n) => Number(n) / 2)
              .join(" ")}"`,
        )
        .replace(
          /\s(width|height)="(-?[\d.]+)mm"/g,
          (_m, which, n) => ` ${which}="${Number(n) / 2}mm"`,
        ),
    );
  writeFileSync(
    drawingSvg,
    halveViewBox(halveMatrix(readFileSync(drawingSvg, "utf8"))).replace(
      /data-scale="[^"]*"/,
      'data-scale="redrawn at half"',
    ),
    "utf8",
  );

  // Note what is *not* done here: the rectangle the sheet gives the drawing is
  // left alone. That is Bonsai's actual behaviour - a regenerated drawing keeps
  // its old box until the sheet is reflowed by Open Layout or Create Sheets -
  // and it is the state this got wrong. The canvas has always resized drawings
  // to their own size; the redline store read the layout's rectangle raw, so it
  // mapped the new half-size viewBox onto the old full-size box. The two
  // cancelled exactly, marks came back at the paper positions they already had,
  // and it looked for all the world like reprojection never firing.
  const sizeBefore = getElements(page.id).find((el) => el.id === "buried").width;
  const strokeBefore = getElements(page.id).find((el) => el.id === "buried").strokeWidth;
  const rescalePatches = reprojectBoard(board.id, true, page.id);
  const afterRescale = getElements(page.id).find((el) => el.id === "buried");
  check(
    "a drawing redrawn at another scale takes its marks' size with it",
    rescalePatches.length > 0 && Math.abs(afterRescale.width - sizeBefore / 2) < 0.5,
    `mark ${sizeBefore.toFixed(1)} px wide became ${afterRescale.width.toFixed(1)} px, half would be ${(sizeBefore / 2).toFixed(1)}`,
  );
  check(
    "and its stroke width with it",
    Math.abs(afterRescale.strokeWidth - strokeBefore / 2) < 0.01,
    `${strokeBefore} px became ${afterRescale.strokeWidth}`,
  );

  const noteAfter = getElements(page.id).find((el) => el.id === "note");
  check(
    "and a note's type scales with it too",
    Math.abs(noteAfter.fontSize - 20 / 2) < 0.01 && Math.abs(noteAfter.width - 120 / 2) < 0.5,
    `20 px type became ${noteAfter.fontSize.toFixed(3)} px in a box ${noteAfter.width.toFixed(1)} px wide`,
  );

  // The store has to catch up as well as the canvas: reprojection rewrites a
  // record's bookkeeping in place, and a record still holding the paper sizes it
  // was first written with is how text came to visibly refuse to scale.
  pushBoardToRedlines(board.id, true);
  const reFiled = readRedline(projectDir, "01NOTENOTENOTENOTENOTENOTE");
  check(
    "and the record is re-derived from the corrected scene",
    reFiled.redline.drawnOn.scale === "redrawn at half" &&
      Math.abs(reFiled.marks[0].font - noteMark.font) < 1e-4,
    `scale now ${JSON.stringify(reFiled.redline.drawnOn.scale)}, font still ${reFiled.marks[0].font} m`,
  );

  /* --------------- and then Bonsai catches the sheet up ------------------- */

  // `update_sheet_drawing_sizes`, which Bonsai runs on Open Layout and Create
  // Sheets: the box is brought down to the drawing's own size. Nothing should
  // move, because nothing on the paper changes - the drawing was already being
  // drawn at that size. A reflow that shifted every mark would be a second bug
  // hiding behind the first one being fixed.
  const drawingFile = path.basename(drawingSvg);
  let rects = 0;
  writeFileSync(
    layoutPath,
    readFileSync(layoutPath, "utf8").replace(/<image\b[^>]*\/>/g, (tag) => {
      // Matched on the href, which the layout percent-encodes.
      const href = /\bhref="([^"]*)"/.exec(tag)?.[1] ?? "";
      let named = "";
      try {
        named = path.basename(decodeURIComponent(href));
      } catch {
        named = path.basename(href);
      }
      if (named !== drawingFile) {
        return tag;
      }
      rects += 1;
      return tag
        .replace(/\swidth="([-0-9.]+)"/, (_m, w) => ` width="${Number(w) / 2}"`)
        .replace(/\sheight="([-0-9.]+)"/, (_m, h) => ` height="${Number(h) / 2}"`);
    }),
    "utf8",
  );
  if (rects !== 1) {
    throw new Error(`the rescale test rewrote ${rects} image rectangles, expected 1`);
  }

  reprojectBoard(board.id, true, page.id);
  const afterReflow = getElements(page.id).find((el) => el.id === "buried");
  check(
    "and Bonsai reflowing the sheet afterwards moves nothing",
    Math.abs(afterReflow.x - afterRescale.x) < 0.05 &&
      Math.abs(afterReflow.y - afterRescale.y) < 0.05 &&
      Math.abs(afterReflow.width - afterRescale.width) < 0.05,
    `${Math.hypot(afterReflow.x - afterRescale.x, afterReflow.y - afterRescale.y).toFixed(4)} px, the box caught up with the drawing`,
  );

  /* ------------------ and then redrawn at its old scale ------------------- */

  // Down worked and up did not, on a real sheet. Both directions, in one go:
  // the only difference between them is the sign of the change, and anything
  // that treats them differently is reading state it should be deriving.
  writeFileSync(drawingSvg, drawingAsWas, "utf8");

  const backUp = reprojectBoard(board.id, true, page.id);
  const grown = getElements(page.id).find((el) => el.id === "buried");
  const noteGrown = getElements(page.id).find((el) => el.id === "note");
  check(
    "a drawing redrawn at its old scale takes its marks back up with it",
    backUp.length > 0 && Math.abs(grown.width - sizeBefore) < 0.5,
    `mark ${afterRescale.width.toFixed(1)} px went back to ${grown.width.toFixed(1)} px, was ${sizeBefore.toFixed(1)}`,
  );
  check(
    "and the type with it",
    Math.abs(noteGrown.fontSize - 20) < 0.01,
    `${noteAfter.fontSize.toFixed(3)} px went back to ${noteGrown.fontSize.toFixed(3)} px, was 20`,
  );

  /* ------------- a write that runs before the scene is corrected ----------- */

  // The bug that made a sheet regenerated at a larger scale keep its marks
  // small. `pushBoardToRedlines` re-derives every mark from the scene and
  // believes what it finds, so a write that lands before the scene has been
  // reprojected stores the stale geometry as though a person had drawn it that
  // way - and the record is then self-consistent at the wrong size, so
  // reprojection never finds anything to do again. Here the scene is left
  // deliberately uncorrected and the whole write is asked for in one call.
  writeFileSync(
    drawingSvg,
    halveViewBox(halveMatrix(drawingAsWas)).replace(
      /data-scale="[^"]*"/,
      'data-scale="redrawn at half again"',
    ),
    "utf8",
  );
  const fontOnDisk = readRedline(projectDir, "01NOTENOTENOTENOTENOTENOTE").marks[0].font;

  writeBoardRedlines(board.id);
  const rescued = getElements(page.id).find((el) => el.id === "note");
  check(
    "writing the store corrects the scene before it reads it",
    Math.abs(rescued.fontSize - 10) < 0.01 &&
      Math.abs(readRedline(projectDir, "01NOTENOTENOTENOTENOTENOTE").marks[0].font - fontOnDisk) <
        1e-4,
    `type is ${rescued.fontSize.toFixed(3)} px, half of 20, with the record's ${fontOnDisk} m intact`,
  );

  /* ------------------------- a mark across the edge ------------------------- */

  // A cloud drawn around the corner of a plan: its top-left corner is off the
  // drawing and most of it is on. Anchoring a remark on the corner of its first
  // mark filed this as a sheet mark, so it was never written and never reached
  // Bonsai - which looked exactly like the mark being ignored.
  //
  // Last, because it adds a mark the rest of the script does not expect.
  // What `stroke()` draws, in sheet millimetres rather than canvas pixels -
  // getting that wrong puts the whole mark in the margin and proves nothing.
  const boxW = 40 / MM_TO_PX;
  const boxH = 30 / MM_TO_PX;
  // Where the drawing is *now*, read the way the writer reads it: this script
  // has dragged and rescaled it, and regenerating the sheet renumbered every
  // group, so neither the layout it started from nor a groupKey still finds it.
  // The GlobalId does.
  const { placementsAsDrawn } = await import("../dist/server/drawingSizes.js");
  const current = placementsAsDrawn(parseLayout(layoutPath));
  const at = current.find((p) => p.kind === "drawing" && p.globalId === drawing.globalId);
  const others = current.filter((p) => p.kind === "drawing" && p !== at);
  const onAnother = (x, y) =>
    others.some((p) => x >= p.x && x <= p.x + p.width && y >= p.y && y <= p.y + p.height);
  const overlapsAnother = (box) =>
    others.some(
      (p) =>
        Math.min(box.x + boxW, p.x + p.width) > Math.max(box.x, p.x) &&
        Math.min(box.y + boxH, p.y + p.height) > Math.max(box.y, p.y),
    );

  // Whichever edge of this drawing has clear space beside it - so the answer is
  // about the overlap rule and not about what else this sheet happens to place.
  // Half the mark hangs off the edge, half of it is on the drawing.
  const corner = [
    { x: at.x - boxW / 2, y: at.y + at.height / 2 },
    { x: at.x + at.width / 2, y: at.y - boxH / 2 },
    { x: at.x - boxW / 2, y: at.y - boxH / 2 },
  ].find((c) => !onAnother(c.x, c.y) && !overlapsAnother(c));

  if (!corner) {
    console.log("  --   every edge of this drawing abuts another; skipping the straddle check");
  } else {
    const straddleId = "01EDGEEDGEEDGEEDGEEDGEEDGE";
    applyUpdate(page.id, [
      stroke(
        "edge1",
        { x: corner.x * MM_TO_PX, y: corner.y * MM_TO_PX },
        {
          index: "Zedge1",
          groupIds: ["g2"],
          customData: { redline: { id: straddleId } },
        },
      ),
    ]);
    pushBoardToRedlines(board.id, true);

    const straddleRecord = readRedline(projectDir, straddleId);
    check(
      "a mark straddling a drawing's edge is written, not written off as a sheet mark",
      straddleRecord !== null,
      `corner at ${corner.x.toFixed(1)}, ${corner.y.toFixed(1)} mm, outside the drawing`,
    );
    check(
      "and it is anchored to the drawing it overlaps",
      straddleRecord?.redline.anchor.kind === "model" &&
        straddleRecord?.redline.anchor.drawing === drawing.globalId,
      `${straddleRecord?.redline.anchor.kind} / ${straddleRecord?.redline.anchor.drawing}`,
    );
    check(
      "and the vertices outside the drawing are kept, not collapsed onto the anchor",
      straddleRecord?.marks[0]?.points?.every(
        ([u, v], i) => i === 0 || u !== 0 || v !== 0,
      ) === true,
      `${JSON.stringify(straddleRecord?.marks[0]?.points)}`,
    );
  }

  console.log(
    failures === 0
      ? `\nall ${"checks"} passed`
      : `\n${failures} check${failures === 1 ? "" : "s"} failed`,
  );
} finally {
  // Close the database before the directory goes, or Windows keeps the file.
  try {
    const { db } = await import("../dist/server/db.js");
    db.close();
  } catch {
    // Never opened; nothing to close.
  }
  rmSync(work, { recursive: true, force: true });
}

process.exit(failures === 0 ? 0 : 1);
