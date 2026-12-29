/**
 * The markup record: does a mark stay where it was put?
 *
 * The claim this has to earn is the one the whole design rests on - that
 * anchoring is a consequence of the coordinate system rather than of follow
 * logic. So the tests that matter are not round trips through the conversion
 * (those only prove it is self-consistent) but the ones that *change the
 * drawing underneath a stored mark* and require the mark to come back on the
 * same piece of the building:
 *
 * - move the drawing on the sheet, and the mark moves with it;
 * - regenerate the drawing at a different scale, and the mark still surrounds
 *   the same feature, at the same size on the building;
 * - write it twice, and get byte-identical files, because a store that churns
 *   is a store that loses things.
 *
 *   npm run build:server
 *   npm run check:redline -- "<project>/layouts/A01 - this and that.svg" ["drawing"]
 *
 * No server, no Blender, no forge. Files are written to a temporary directory,
 * never into a project.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseLayout, MM_TO_PX } from "../dist/server/bonsaiLayout.js";
import {
  drawingForMarks,
  elementFromMark,
  isOrphaned,
  listRedlines,
  markFromElement,
  readRedline,
  redlineImageFor,
  syncRedlineImages,
  writeRedline,
  REDLINE_SCHEMA,
  MARKS_SCHEMA,
} from "../dist/server/redline.js";
import { readDrawingView, planePointToModel } from "../dist/server/viewpoint.js";
import { shapeOf, shapesOf } from "../dist/server/redlineProjection.js";

let failures = 0;

const check = (label, ok, detail = "") => {
  console.log(`${ok ? "  ok  " : " FAIL "} ${label}${detail ? ` - ${detail}` : ""}`);
  if (!ok) {
    failures++;
  }
};

const [layoutArg, drawingArg] = process.argv.slice(2);
if (!layoutArg) {
  console.error("usage: npm run check:redline -- <layout.svg> [drawing]");
  process.exit(2);
}

const layout = parseLayout(path.resolve(layoutArg));
const drawings = layout.placements.filter(
  (p) => p.kind === "drawing" && p.role === "foreground" && readDrawingView(p.href),
);
if (drawings.length === 0) {
  console.error("that sheet has no drawing with a projection");
  process.exit(2);
}

const placed = drawingArg
  ? drawings.find((p) => path.basename(p.href, ".svg") === drawingArg)
  : drawings[0];
if (!placed) {
  console.error(`no drawing named "${drawingArg}". on this sheet:`);
  for (const p of drawings) {
    console.error(`  ${path.basename(p.href, ".svg")}`);
  }
  process.exit(2);
}

const view = readDrawingView(placed.href);
const name = path.basename(placed.href, ".svg");

console.log(`\nsheet: ${path.basename(layoutArg, ".svg")}`);
console.log(`drawing: ${name}  ${view.scale ?? ""}`);
console.log(
  `placed at ${placed.x.toFixed(1)}, ${placed.y.toFixed(1)} mm  ` +
    `(${placed.width.toFixed(1)} x ${placed.height.toFixed(1)})\n`,
);

/**
 * What the deliberate rounding costs, in pixels.
 *
 * Plane metres are stored to six decimals, so a position can be off by half a
 * micron *in the building*. On paper that is half a micron times the drawing's
 * own units-per-metre; in scene pixels, that again times `MM_TO_PX`. A relative
 * point carries two of those - its own and its origin's - so the bound is
 * doubled, and doubled again for headroom.
 *
 * Deriving it rather than picking a number is the point: it is what the format
 * promises, so a tighter tolerance would be testing the float and not the
 * design, and a looser one would hide a real error.
 */
const MICRON_PX = (0.5 / 1e6) * Math.abs(view.matrix3[0][0]) * MM_TO_PX;
const TOLERANCE_PX = 4 * MICRON_PX;
/**
 * The same bound in the model, where the projection for Bonsai lives.
 *
 * Plane metres are stored to six decimals, so each coordinate can be half a
 * micron out and a relative point carries two of those - its own and its
 * anchor's. Doubled again for headroom, as above. The plane is a rigid
 * transform, so a micron on the plane is a micron in the model.
 */
const TOLERANCE_M = 4 * (0.5 / 1e6) * 2;
console.log(
  `rounding to a micron of building allows ${TOLERANCE_PX.toExponential(2)} px of paper drift\n`,
);

/* ----------------------------- a redline to test --------------------------- */

// A box a quarter of the way into the drawing, in scene pixels - which is what
// the canvas would hand over. Deliberately not at the origin or the centre, so
// a dropped offset or a sign error cannot pass by symmetry.
const px = (mm) => mm * MM_TO_PX;
const boxAt = {
  x: px(placed.x + placed.width * 0.25),
  y: px(placed.y + placed.height * 0.25),
};
const cloud = {
  id: "mark0000000000000001",
  type: "line",
  x: boxAt.x,
  y: boxAt.y,
  points: [
    [0, 0],
    [px(30), 0],
    [px(30), px(20)],
    [0, px(20)],
    [0, 0],
  ],
  strokeColor: "#e03131",
  strokeWidth: 0.5,
  roughness: 1,
  opacity: 100,
  // Fields the canvas owns and the record must not keep.
  version: 17,
  versionNonce: 998,
  seed: 12345,
  isDeleted: false,
  customData: { redline: "01JGQ" },
};

const mark = markFromElement(view, placed, cloud);
check("a mark over the drawing is anchored", mark !== null);
if (!mark) {
  console.log("\ncannot continue without a mark\n");
  process.exit(1);
}

check(
  "it is stored in plane metres, not pixels",
  Math.abs(mark.at[0]) < 1e4 && Math.abs(mark.at[1]) < 1e4,
  `at ${mark.at[0]}, ${mark.at[1]}`,
);
check(
  "the element's style survives verbatim",
  mark.element.strokeColor === "#e03131" &&
    mark.element.roughness === 1 &&
    mark.element.type === "line",
);
check(
  "stroke width is geometry, not style, and leaves the element body",
  !("strokeWidth" in mark.element) && typeof mark.stroke === "number",
  `stored as ${mark.stroke} plane metres`,
);
check(
  "the canvas's own fields do not",
  !("version" in mark.element) &&
    !("versionNonce" in mark.element) &&
    !("seed" in mark.element) &&
    !("isDeleted" in mark.element) &&
    !("customData" in mark.element) &&
    !("x" in mark.element) &&
    !("points" in mark.element),
  "version, seed, isDeleted, customData, x, points",
);

/* ------------------------------- round trip -------------------------------- */

const back = elementFromMark(view, placed, mark);
const drift = Math.max(Math.abs(back.element.x - cloud.x), Math.abs(back.element.y - cloud.y));
check(
  "it comes back on the same pixel",
  drift < TOLERANCE_PX,
  `${drift.toExponential(2)} px, within the micron the format rounds to`,
);
check("and inside the drawing", back.inside === true);

const pointDrift = Math.max(
  ...cloud.points.map((p, i) =>
    Math.max(Math.abs(p[0] - back.element.points[i][0]), Math.abs(p[1] - back.element.points[i][1])),
  ),
);
check(
  "every point of the box comes back too",
  pointDrift < TOLERANCE_PX,
  `worst ${pointDrift.toExponential(2)} px over ${cloud.points.length} points`,
);

/* ------------------- the claim: the mark follows the drawing ---------------- */

// Moving a drawing is a real edit, written back to the sheet. A mark anchored
// to it must move by exactly the same amount - not approximately, and not by
// the same *pixels* on a sheet that might have been scaled.
const moved = { ...placed, x: placed.x + 73.4, y: placed.y - 21.9 };
const afterMove = elementFromMark(view, moved, mark);
const expected = { x: cloud.x + px(73.4), y: cloud.y - px(21.9) };
const moveError = Math.max(
  Math.abs(afterMove.element.x - expected.x),
  Math.abs(afterMove.element.y - expected.y),
);
check(
  "moving the drawing moves the mark with it",
  moveError < TOLERANCE_PX,
  `off by ${moveError.toExponential(2)} px after a 73.4, -21.9 mm move`,
);

// And nothing about the mark changed to make that happen: the stored anchor is
// identical, because the drawing moved and the building did not.
const remark = markFromElement(view, moved, afterMove.element);
check(
  "and the stored anchor is unchanged by the move",
  remark !== null &&
    Math.abs(remark.at[0] - mark.at[0]) < 1e-6 &&
    Math.abs(remark.at[1] - mark.at[1]) < 1e-6,
  "the building did not move, so the anchor did not",
);

/* ------------------ the harder claim: a regenerated drawing ---------------- */

// Bonsai regenerating a drawing at a different scale rewrites `ifc:matrix3` and
// the viewBox, but not `ifc:plane`. A mark stored in paper millimetres would
// land somewhere else entirely; stored in plane metres it must still sit on the
// same feature. Half the scale, half the paper size.
const rescaled = {
  ...view,
  matrix3: [
    [view.matrix3[0][0] / 2, view.matrix3[0][1] / 2, view.matrix3[0][2] / 2],
    [view.matrix3[1][0] / 2, view.matrix3[1][1] / 2, view.matrix3[1][2] / 2],
    [0, 0, 1],
  ],
  viewBox: {
    x: view.viewBox.x / 2,
    y: view.viewBox.y / 2,
    width: view.viewBox.width / 2,
    height: view.viewBox.height / 2,
  },
};
const halfPlaced = { ...placed, width: placed.width / 2, height: placed.height / 2 };
const afterRescale = elementFromMark(rescaled, halfPlaced, mark);

// The test is in the model, not on the page: the mark's anchor must still name
// the same point of the building, whatever the paper says.
const asDrawn = planePointToModel(view, { u: mark.at[0], v: mark.at[1] });
const remarkAfter = markFromElement(rescaled, halfPlaced, afterRescale.element);
const asRedrawn =
  remarkAfter && planePointToModel(rescaled, { u: remarkAfter.at[0], v: remarkAfter.at[1] });
const modelError = asRedrawn
  ? Math.max(
      Math.abs(asDrawn.x - asRedrawn.x),
      Math.abs(asDrawn.y - asRedrawn.y),
      Math.abs(asDrawn.z - asRedrawn.z),
    )
  : Infinity;
check(
  "regenerating at another scale keeps the mark on the same point of the building",
  modelError < 1e-9,
  `${modelError.toExponential(2)} m at half scale`,
);

// Its size on the building is also unchanged, which is the other half of the
// claim: the cloud still surrounds the same closet, not half of it.
const spanOf = (el) => {
  const xs = el.points.map((p) => p[0]);
  const ys = el.points.map((p) => p[1]);
  return { w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
};
const original = spanOf(cloud);
const redrawn = spanOf(afterRescale.element);
check(
  "and the mark is half the paper size, being the same size on the building",
  Math.abs(redrawn.w - original.w / 2) < TOLERANCE_PX &&
    Math.abs(redrawn.h - original.h / 2) < TOLERANCE_PX,
  `${(original.w / MM_TO_PX).toFixed(1)} mm of paper became ${(redrawn.w / MM_TO_PX).toFixed(1)} mm`,
);

/* ----------------------- shapes, whose size is geometry -------------------- */

// A rectangle has no points: `width` and `height` *are* its geometry. Stored
// verbatim in pixels they would come back the same size on paper at any scale,
// which is the one thing this format exists to prevent. The first version of
// this module did exactly that, and the check above could not see it, because a
// line carries points and so never takes that branch.
const box = {
  id: "mark0000000000000002",
  type: "rectangle",
  x: boxAt.x,
  y: boxAt.y,
  width: px(40),
  height: px(25),
  strokeColor: "#e03131",
};
const boxMark = markFromElement(view, placed, box);
check(
  "a rectangle's size is stored as geometry, not as pixels",
  boxMark !== null && Array.isArray(boxMark.size) && !("width" in boxMark.element),
  boxMark?.size ? `${boxMark.size[0]} x ${boxMark.size[1]} m of building` : "no size stored",
);

const boxBack = elementFromMark(view, placed, boxMark);
const boxDrift = Math.max(
  Math.abs(boxBack.element.width - box.width),
  Math.abs(boxBack.element.height - box.height),
);
check("and comes back the same size", boxDrift < TOLERANCE_PX, `${boxDrift.toExponential(2)} px`);

const boxHalf = elementFromMark(rescaled, halfPlaced, boxMark);
check(
  "and halves on paper when the drawing is redrawn at half scale",
  Math.abs(boxHalf.element.width - box.width / 2) < TOLERANCE_PX &&
    Math.abs(boxHalf.element.height - box.height / 2) < TOLERANCE_PX,
  `${(box.width / MM_TO_PX).toFixed(1)} mm became ${(boxHalf.element.width / MM_TO_PX).toFixed(1)} mm`,
);

// Text used to be the exception - its box kept in pixels, so a note stayed
// legible at any scale. It is not any more: a markup is drawn on the building,
// and half of it scaling while the other half did not changed the composition
// every time a view was reissued. Type now shrinks with the plan, which is the
// trade accepted when this was decided.
const label = {
  id: "mark0000000000000003",
  type: "text",
  x: boxAt.x,
  y: boxAt.y,
  width: px(22),
  height: px(4),
  fontSize: 3.5,
  text: '30" clear min.',
};
const labelMark = markFromElement(view, placed, label);
check(
  "a note's size is geometry too",
  !("width" in labelMark.element) &&
    !("fontSize" in labelMark.element) &&
    typeof labelMark.font === "number",
  `font stored as ${labelMark.font} plane metres`,
);
check(
  "and comes back as it was at the scale it was drawn",
  Math.abs(elementFromMark(view, placed, labelMark).element.width - label.width) < TOLERANCE_PX &&
    Math.abs(elementFromMark(view, placed, labelMark).element.fontSize - label.fontSize) <
      TOLERANCE_PX,
  `${(label.width / MM_TO_PX).toFixed(1)} mm, ${label.fontSize} px type`,
);

const labelHalf = elementFromMark(rescaled, halfPlaced, labelMark).element;
check(
  "a note halves with its drawing, box and type together",
  Math.abs(labelHalf.width - label.width / 2) < TOLERANCE_PX &&
    Math.abs(labelHalf.fontSize - label.fontSize / 2) < TOLERANCE_PX,
  `${label.fontSize} px type became ${labelHalf.fontSize} px in a box ${(labelHalf.width / MM_TO_PX).toFixed(1)} mm wide`,
);

// The box and the type have to halve by the *same* factor or the text no longer
// fits the box it is drawn in, which is a more visible wrong than either alone.
check(
  "and by the same factor, so the type still fits the box",
  Math.abs(labelHalf.width / label.width - labelHalf.fontSize / label.fontSize) < 1e-6,
  `box x${(labelHalf.width / label.width).toFixed(6)}, type x${(labelHalf.fontSize / label.fontSize).toFixed(6)}`,
);

// Stroke width is geometry on the same argument, whatever the element's own
// extent does: a cloud drawn with a fine pen is a fine pen on the building.
const cloudHalf = afterRescale.element;
check(
  "stroke width halves with the drawing",
  Math.abs(cloudHalf.strokeWidth - cloud.strokeWidth / 2) < TOLERANCE_PX,
  `${cloud.strokeWidth} px became ${cloudHalf.strokeWidth} px`,
);
check(
  "and comes back untouched at the scale it was drawn",
  Math.abs(elementFromMark(view, placed, mark).element.strokeWidth - cloud.strokeWidth) <
    TOLERANCE_PX,
  `${cloud.strokeWidth} px`,
);

/* ------------------------------ off the edge ------------------------------- */

/*
 * Whether a mark belongs to this drawing is `drawingForMarks`'s question, not
 * this conversion's. Handed a mark, it converts the mark: the view plane is the
 * camera's placement and is infinite, and the viewBox is only the crop that was
 * printed, so a point past the edge is a real place on that plane. The tests
 * that matter are therefore about a mark that *straddles* the edge, which is
 * the shape of a cloud drawn around a corner of a plan.
 */
const straddling = {
  ...cloud,
  // Far enough left that the first two vertices are off the drawing entirely.
  x: px(placed.x - 20),
  y: px(placed.y + placed.height * 0.25),
};
const across = markFromElement(view, placed, straddling);
check("a mark straddling the edge is still anchored", across !== null);

if (across) {
  const back = elementFromMark(view, placed, across).element;
  const worst = Math.max(
    ...straddling.points.map(([dx, dy], i) =>
      Math.hypot(back.points[i][0] - dx, back.points[i][1] - dy),
    ),
  );
  check(
    "and every vertex of it survives, inside the drawing and out",
    worst < TOLERANCE_PX,
    `worst vertex is ${worst.toExponential(1)} px out`,
  );

  // The bug this replaces: an off-drawing vertex came back null and was stored
  // as [0, 0], which is not "unknown" - it is the anchor. A stroke leaving the
  // drawing collapsed onto its own first point, and nothing said so.
  // A closing vertex is legitimately back at the anchor; one that was drawn
  // elsewhere is not.
  const collapsed = across.points.filter(
    ([u, v], i) => u === 0 && v === 0 && (straddling.points[i][0] !== 0 || straddling.points[i][1] !== 0),
  );
  check(
    "and none of them collapsed onto the anchor",
    collapsed.length === 0,
    `${across.points.length} vertices, ${collapsed.length} wrongly at the origin`,
  );

  const anchor = planePointToModel(view, { u: across.at[0], v: across.at[1] });
  const moved = { ...placed, x: placed.x + 40, y: placed.y - 15 };
  const afterMove = markFromElement(view, moved, elementFromMark(view, moved, across).element);
  const anchorAfter = planePointToModel(view, { u: afterMove.at[0], v: afterMove.at[1] });
  const drift = Math.hypot(
    anchorAfter.x - anchor.x,
    anchorAfter.y - anchor.y,
    anchorAfter.z - anchor.z,
  );
  check(
    "and it follows the drawing from outside the frame just as well",
    drift < TOLERANCE_M,
    `${drift.toExponential(1)} m after a 40, -15 mm move`,
  );
}

const refused = markFromElement(view, { ...placed, width: 0 }, cloud);
check(
  "a placement with no area is refused rather than divided by",
  refused === null,
  "the only thing this conversion declines",
);

/* --------------------- which drawing a remark is about --------------------- */

/*
 * Against a made-up sheet rather than this one, so the answers are about the
 * rule and not about what happens to be placed next door.
 */
const alone = [{ ...placed }];
const neighbour = {
  ...placed,
  globalId: `${placed.globalId}-neighbour`,
  x: placed.x - placed.width - 10,
};
const pair = [neighbour, { ...placed }]; // `placed` painted last, so topmost
const mm = (x, y, width, height) => ({ x, y, width, height });

check(
  "a remark inside a drawing is about that drawing",
  drawingForMarks(alone, [mm(placed.x + placed.width * 0.25, placed.y + placed.height * 0.25, 30, 20)])
    ?.placed.globalId === placed.globalId,
);
check(
  "a remark straddling its edge is about it too",
  drawingForMarks(alone, [mm(placed.x - 5, placed.y + placed.height * 0.25, 30, 20)])?.placed
    .globalId === placed.globalId,
  "anchoring on the first corner filed this one as a sheet mark",
);
check(
  "a remark touching no drawing is still about the sheet",
  drawingForMarks(alone, [mm(placed.x - 900, placed.y - 900, 10, 10)]) === null,
);
check(
  "a remark whose first mark is in the margin follows its other marks",
  drawingForMarks(alone, [
    mm(placed.x - 900, placed.y - 900, 10, 10),
    mm(placed.x + placed.width * 0.25, placed.y + placed.height * 0.25, 30, 20),
  ])?.placed.globalId === placed.globalId,
  "a leader line drawn from the margin inwards",
);
check(
  "a remark over two drawings is about the one it covers most",
  drawingForMarks(pair, [
    mm(neighbour.x + 10, neighbour.y - 5, 10, 10), // 10 x 5 mm of the neighbour
    mm(placed.x + 10, placed.y - 5, 40, 10), // 40 x 5 mm of this one
  ])?.placed.globalId === placed.globalId,
  "neither corner is on a drawing, so this is the overlap rule alone",
);

// Not by shrinking the *placement*: that scales the drawing and the mark
// together, so the mark stays a quarter of the way in and is still inside. It
// takes a regenerated drawing with a tighter crop - a smaller viewBox over the
// same plane - to leave an old mark outside the frame. That is the real case:
// the building did not move, the window onto it got smaller.
const cropped = {
  ...view,
  viewBox: { ...view.viewBox, width: view.viewBox.width / 8, height: view.viewBox.height / 8 },
};
const stranded = elementFromMark(cropped, placed, mark);
check(
  "a mark left outside a regenerated crop is returned, but flagged",
  stranded.inside === false && Number.isFinite(stranded.element.x),
  "shown and flagged rather than silently dropped",
);

/* --------------------------------- on disk --------------------------------- */

const root = mkdtempSync(path.join(tmpdir(), "sketchspace-redline-"));
try {
  const id = "01JGQ8F3K2ZB7X9W4NRYT6VHMC";
  const redline = {
    schema: REDLINE_SCHEMA,
    id,
    note: null,
    author: null,
    guest: { label: "Dana - Acme Structural", source: "invite", link: "sl_01JGQ8H2M9P4R6T8" },
    created: "2026-12-28T00:00:00Z",
    status: "open",
    resolved: null,
    issue: null,
    anchor: {
      kind: "model",
      drawing: placed.globalId,
      visibility: "this-view",
      plane: view.plane,
    },
    viewpoint: null,
    drawnOn: { layout: path.basename(layoutArg), scale: view.scale },
  };

  const dir = writeRedline(root, redline, [mark]);
  const first = readFileSync(path.join(dir, "marks.json"), "utf8");
  writeRedline(root, redline, [mark]);
  const second = readFileSync(path.join(dir, "marks.json"), "utf8");
  check(
    "writing the same redline twice is byte-identical",
    first === second,
    "a store that churns is a store that loses things",
  );
  check(
    "positions are rounded to a micron",
    !/\d\.\d{7,}/.test(first),
    "no sixteenth decimal to show up as a change",
  );

  /* ------------------- images stored beside the record ------------------- */

  // An image mark's bytes live in the server's data directory, keyed by board,
  // which the project repo cannot reach. A copy beside the record is what makes
  // a redline self-contained - and what gives Blender a path it can open.
  const photo = Buffer.from("not really a png, but bytes are bytes");
  syncRedlineImages(root, id, [{ fileId: "abc123", extension: ".png", bytes: photo }]);
  const stored = redlineImageFor(root, id, "abc123");
  check(
    "an image mark's bytes are stored beside its record",
    stored !== null && readFileSync(stored).equals(photo),
    stored ? path.relative(dir, stored).replace(/\\/g, "/") : "nothing written",
  );

  // Ids are content hashes, so a file already there is already right. This runs
  // on every autosave, and rewriting bytes would churn git and Dropbox for
  // nothing - so the check is that the file is not touched, not merely correct.
  const before = statSync(stored).mtimeMs;
  syncRedlineImages(root, id, [{ fileId: "abc123", extension: ".png", bytes: photo }]);
  check(
    "and storing them again does not rewrite the file",
    statSync(redlineImageFor(root, id, "abc123")).mtimeMs === before,
    "a content hash that is already on disk is already right",
  );

  // Pruning one of two is the case the loop is for. Checking only the empty set
  // would pass with no pruning at all, since that path removes the folder
  // wholesale - which is exactly what an earlier version of this check did.
  const another = Buffer.from("a different image");
  syncRedlineImages(root, id, [
    { fileId: "abc123", extension: ".png", bytes: photo },
    { fileId: "def456", extension: ".jpg", bytes: another },
  ]);
  syncRedlineImages(root, id, [{ fileId: "def456", extension: ".jpg", bytes: another }]);
  const kept = redlineImageFor(root, id, "def456");
  check(
    "dropping one image of two keeps the other",
    redlineImageFor(root, id, "abc123") === null &&
      kept !== null &&
      readFileSync(kept).equals(another),
    kept ? `${path.basename(kept)} stayed, abc123.png went` : "the wrong one went",
  );

  syncRedlineImages(root, id, []);
  check(
    "an image the marks no longer refer to is dropped, folder and all",
    redlineImageFor(root, id, "abc123") === null &&
      !existsSync(path.join(dir, "images")) &&
      readRedline(root, id) !== null,
    "a record that never had an image looks like one whose image was deleted",
  );

  const loaded = readRedline(root, id);
  check("it reads back", loaded !== null);
  check(
    "the mark survives the file",
    loaded &&
      loaded.marks.length === 1 &&
      loaded.marks[0].at[0] === mark.at[0] &&
      loaded.marks[0].at[1] === mark.at[1] &&
      loaded.marks[0].element.strokeColor === "#e03131",
  );
  check(
    "the units are recorded in the file, not assumed",
    JSON.parse(second).units.position === "plane-metres" &&
      JSON.parse(second).units.size === "plane-metres",
  );
  check("and it is listed", listRedlines(root).includes(id));
  check(
    "a schema it does not know is refused rather than guessed at",
    (() => {
      const other = { ...redline, id: "01JGQ8F3K2ZB7X9W4NRYT6VHMD", schema: "sketchspace.redline/99" };
      writeRedline(root, other, []);
      return readRedline(root, other.id) === null;
    })(),
  );

  /* -------------------------------- orphans -------------------------------- */

  const onSheets = new Set(
    layout.placements.map((p) => p.globalId).filter((g) => typeof g === "string"),
  );
  check(
    "a redline whose drawing is on a sheet is not an orphan",
    isOrphaned(redline, onSheets) === false,
    placed.globalId ?? "(no GlobalId)",
  );
  check(
    "one whose drawing is on no sheet is",
    isOrphaned(redline, new Set()) === true,
    "derived at read time, never stored",
  );
  check(
    "a sheet-anchored redline is never an orphan",
    isOrphaned({ ...redline, anchor: { ...redline.anchor, kind: "sheet" } }, new Set()) === false,
    "it was never anchored to a drawing",
  );
  /* ------------------- projected for Bonsai to draw ---------------------- */

  // Phase 3 sends Blender world metres and paper millimetres, so that the
  // decorator has no plane arithmetic to do. The claims worth checking are the
  // ones that could be wrong without looking wrong.
  const cloudShape = shapeOf(view, mark);
  check(
    "a stroke projects to a polyline in the model",
    cloudShape?.kind === "polyline" && cloudShape.points.length === 4 && cloudShape.closed,
    cloudShape ? `${cloudShape.points.length} points, closed ${cloudShape.closed}` : "nothing",
  );

  // The first point has to be the anchor itself, in the model. Anything else
  // means the offsets were applied in the wrong frame - which a round trip
  // through this module would never catch, because it would be consistent.
  const anchorInModel = planePointToModel(view, { u: mark.at[0], v: mark.at[1] });
  const firstOff = Math.max(
    Math.abs(cloudShape.points[0][0] - anchorInModel.x),
    Math.abs(cloudShape.points[0][1] - anchorInModel.y),
    Math.abs(cloudShape.points[0][2] - anchorInModel.z),
  );
  check(
    "and its first point is the anchor, in the model",
    firstOff < 1e-9,
    `${firstOff.toExponential(2)} m`,
  );

  // Excalidraw repeats the first point to close a shape. The overlay says
  // `closed` instead, so a decorator need not special-case a duplicate vertex -
  // and the five stored points become four.
  check(
    "a closed stroke is not sent with its first point twice",
    cloudShape.points.length === cloud.points.length - 1,
    `${cloud.points.length} stored, ${cloudShape.points.length} sent`,
  );

  // **The projection does not depend on the sheet.** In Blender the drawing is
  // viewed at the scale it was projected at; whatever rectangle a sheet gives
  // it is a fact about the sheet. Nothing here takes a placement at all, and
  // this is what says so.
  // `remark` is the mark as it was re-derived after the drawing moved and the
  // mark followed it across the paper - the same remark, stored again.
  const movedShape = shapeOf(view, remark);
  const sheetDrift = Math.max(
    ...cloudShape.points.flatMap((p, i) =>
      p.map((v, axis) => Math.abs(v - movedShape.points[i][axis])),
    ),
  );
  check(
    "moving the drawing on the sheet changes nothing in the model",
    sheetDrift < TOLERANCE_M,
    `${sheetDrift.toExponential(2)} m after a 73.4, -21.9 mm move`,
  );

  // A rescale is the other half of the same claim: the building did not move,
  // so the world geometry is identical - while the pen, being paper, halves.
  const halfShape = shapeOf(rescaled, mark);
  const rescaleDrift = Math.max(
    ...cloudShape.points.flatMap((p, i) =>
      p.map((v, axis) => Math.abs(v - halfShape.points[i][axis])),
    ),
  );
  check(
    "redrawing at another scale changes nothing in the model either",
    rescaleDrift < TOLERANCE_M,
    `${rescaleDrift.toExponential(2)} m at half scale`,
  );
  check(
    "but the pen halves, because a pen is paper",
    Math.abs(halfShape.widthMm - cloudShape.widthMm / 2) < 1e-6,
    `${cloudShape.widthMm.toFixed(4)} mm became ${halfShape.widthMm.toFixed(4)} mm`,
  );
  check(
    "and the pen is the width it was drawn with, in paper millimetres",
    Math.abs(cloudShape.widthMm - cloud.strokeWidth / MM_TO_PX) < 1e-4,
    `${cloud.strokeWidth} px of canvas is ${cloudShape.widthMm.toFixed(4)} mm of paper`,
  );

  // Shapes whose extent is their geometry, each with its own outline. A
  // rectangle that came back as a rectangle proves little; an ellipse that came
  // back as a box would be a wrong answer drawn confidently.
  const boxShape = shapeOf(view, boxMark);
  check(
    "a rectangle projects to its four corners",
    boxShape.kind === "polyline" && boxShape.points.length === 4 && boxShape.closed,
    `${boxShape.points.length} points`,
  );
  /* ------------------------ a picture, not a box ------------------------- */

  // An image mark arrives as its four corners and a path Blender can open. The
  // corners are in *canvas* order - top-left, top-right, bottom-right,
  // bottom-left - because the plane's v axis may run either way against the
  // sheet's, and a renderer deriving its own corners from a box would have the
  // picture upside down on half of all drawings.
  const photoMark = markFromElement(view, placed, {
    ...box,
    id: "mark0000000000000010",
    type: "image",
    fileId: "abc123",
  });
  const photoShape = shapesOf(view, photoMark, () => "/somewhere/images/abc123.png")[0];
  check(
    "an image projects to a picture, not an outline",
    photoShape.kind === "image" &&
      photoShape.corners.length === 4 &&
      photoShape.path === "/somewhere/images/abc123.png",
    photoShape.kind,
  );

  // The first corner is the element's own anchor and the third is diagonally
  // opposite it. Corners in the wrong order is the failure that looks like a
  // correctly placed picture that is mirrored or upside down - invisible to a
  // check that only counts them.
  const photoAnchor = planePointToModel(view, { u: photoMark.at[0], v: photoMark.at[1] });
  const photoFar = planePointToModel(view, {
    u: photoMark.at[0] + photoMark.size[0],
    v: photoMark.at[1] + photoMark.size[1],
  });
  check(
    "and its corners run from the anchor, diagonally opposite",
    Math.abs(photoShape.corners[0][0] - photoAnchor.x) < 1e-9 &&
      Math.abs(photoShape.corners[0][1] - photoAnchor.y) < 1e-9 &&
      Math.abs(photoShape.corners[2][0] - photoFar.x) < 1e-9 &&
      Math.abs(photoShape.corners[2][1] - photoFar.y) < 1e-9,
    "top-left, top-right, bottom-right, bottom-left - the canvas's order",
  );

  // Without the bytes there is nothing to draw, and an outline where the
  // picture goes still says a remark is there.
  const noBytes = shapesOf(view, photoMark, () => null)[0];
  check(
    "an image with no stored copy falls back to its outline",
    noBytes.kind === "polyline" && noBytes.points.length === 4 && noBytes.closed,
    "the box it occupies beats nothing at all",
  );

  const ellipseShape = shapeOf(view, markFromElement(view, placed, { ...box, id: "mark0000000000000004", type: "ellipse" }));
  check(
    "an ellipse projects to a ring, not a box",
    ellipseShape.points.length > 8 && ellipseShape.closed,
    `${ellipseShape.points.length} segments`,
  );
  const diamondShape = shapeOf(view, markFromElement(view, placed, { ...box, id: "mark0000000000000005", type: "diamond" }));
  check(
    "a diamond projects to its four edge midpoints",
    diamondShape.points.length === 4 && diamondShape.closed,
    `${diamondShape.points.length} points`,
  );

  const labelShape = shapeOf(view, labelMark);
  check(
    "a note projects as text at a point, sized in paper millimetres",
    labelShape?.kind === "text" &&
      labelShape.text === label.text &&
      Math.abs(labelShape.sizeMm - label.fontSize / MM_TO_PX) < 1e-4,
    labelShape ? `${labelShape.sizeMm.toFixed(3)} mm type` : "nothing",
  );

  /* ----------------------------- arrowheads ------------------------------ */

  // An arrow with no head is a line, and the head is the half that says which
  // way the remark points. It is geometry generated here rather than stored, so
  // the checks are about the frame it is generated in and the size it comes out.
  const arrow = {
    id: "mark0000000000000006",
    type: "arrow",
    x: boxAt.x,
    y: boxAt.y,
    points: [
      [0, 0],
      [px(30), px(10)],
    ],
    strokeColor: "#e03131",
    strokeWidth: 0.5,
    opacity: 100,
    startArrowhead: null,
    endArrowhead: "arrow",
  };
  const arrowMark = markFromElement(view, placed, arrow);
  const arrowShapes = shapesOf(view, arrowMark);
  const head = arrowShapes[1];
  check(
    "an arrow's head is sent as a polyline of its own",
    arrowShapes.length === 2 && head.kind === "polyline" && head.points.length === 3 && !head.closed,
    arrowShapes.length === 2 ? `shaft plus ${head.points.length} points, open` : `${arrowShapes.length} shapes`,
  );

  // The head is built on the far end of the shaft, which is the one thing about
  // it that cannot be eyeballed in a viewport: a head generated in the wrong
  // frame still looks like an arrowhead, just one on the wrong end or at the
  // anchor. The middle point of a barbed head is its tip.
  const far = planePointToModel(view, {
    u: arrowMark.at[0] + arrowMark.points[1][0],
    v: arrowMark.at[1] + arrowMark.points[1][1],
  });
  const tipOff = Math.max(
    Math.abs(head.points[1][0] - far.x),
    Math.abs(head.points[1][1] - far.y),
    Math.abs(head.points[1][2] - far.z),
  );
  check(
    "and its tip is the end of the shaft, in the model",
    tipOff < 1e-9,
    `${tipOff.toExponential(2)} m from the arrow's own far end`,
  );

  // Paper millimetres per plane metre, derived rather than imported: the pen is
  // stored in plane metres and sent in paper millimetres, so the two together
  // say what the scale is. That makes this an independent reading of it.
  const paperPerMetre = (shape, mark) => shape.widthMm / mark.stroke;
  const barbLength = (shape) =>
    Math.hypot(
      shape.points[0][0] - shape.points[1][0],
      shape.points[0][1] - shape.points[1][1],
      shape.points[0][2] - shape.points[1][2],
    );
  // The head is the size Excalidraw drew it, converted once when the mark was
  // written: 25 px for a barbed head, capped at half the segment it sits on.
  // Checked in paper millimetres because that is the only place the number is
  // recognisable - in the model it is a length in metres of building.
  const headMm = barbLength(head) * paperPerMetre(arrowShapes[0], arrowMark);
  check(
    "a head is the size Excalidraw drew it",
    Math.abs(headMm - 25 / MM_TO_PX) < 1e-3,
    `${headMm.toFixed(3)} mm of paper, from 25 px of canvas`,
  );
  check(
    "and it is stored as a building size, not a paper one",
    typeof arrowMark.head?.end === "number" && arrowMark.head.start === undefined,
    `${arrowMark.head?.end} m on the plane, end only`,
  );

  // **A head scales like everything else in a markup**, which is the whole
  // reason it is stored rather than worked out here. Reissue the drawing at half
  // the scale and the head halves on the page exactly as the pen does - the
  // arrow stays one drawn thing instead of coming apart.
  const halfArrow = shapesOf(rescaled, arrowMark);
  const halfMm = barbLength(halfArrow[1]) * paperPerMetre(halfArrow[0], arrowMark);
  check(
    "and it halves at half the scale, in step with the pen",
    Math.abs(halfMm - headMm / 2) < 1e-6 &&
      Math.abs(halfArrow[0].widthMm - arrowShapes[0].widthMm / 2) < 1e-6,
    `${headMm.toFixed(3)} mm of head became ${halfMm.toFixed(3)}, pen ${arrowShapes[0].widthMm.toFixed(4)} became ${halfArrow[0].widthMm.toFixed(4)}`,
  );

  // The same arrow drawn short: Excalidraw shrinks a head rather than letting it
  // swallow the line, and the cap belongs at write time because the segment it
  // is capped against is the one on the canvas.
  const stub = markFromElement(view, placed, {
    ...arrow,
    id: "mark0000000000000007",
    points: [
      [0, 0],
      [px(4), 0],
    ],
  });
  const stubMm = barbLength(shapesOf(view, stub)[1]) * paperPerMetre(shapesOf(view, stub)[0], stub);
  check(
    "a head on a short arrow is shrunk, not left to swallow it",
    Math.abs(stubMm - px(4) / 2 / MM_TO_PX) < 1e-3,
    `${stubMm.toFixed(3)} mm on a ${px(4).toFixed(1)} px arrow - half the segment`,
  );

  // A record written before head sizes were stored still has to draw an arrow,
  // and the only size available then is a paper one.
  const legacy = { ...arrowMark, head: undefined };
  const legacyMm = barbLength(shapesOf(view, legacy)[1]) * paperPerMetre(shapesOf(view, legacy)[0], legacy);
  check(
    "a record that does not say falls back to a paper-sized head",
    Math.abs(legacyMm - 3) < 1e-3,
    `${legacyMm.toFixed(3)} mm - an unscaled head beats an arrow with none`,
  );

  const twoHeaded = markFromElement(view, placed, {
    ...arrow,
    id: "mark0000000000000008",
    startArrowhead: "triangle",
  });
  check(
    "a head on each end is two heads, each its own size",
    shapesOf(view, twoHeaded).length === 3 &&
      Math.abs(twoHeaded.head.start - (15 / 25) * twoHeaded.head.end) < 1e-6,
    `shaft, end at ${twoHeaded.head.end} m, start at ${twoHeaded.head.start} m - 25 px against 15`,
  );
  const triangleHead = shapesOf(
    view,
    markFromElement(view, placed, { ...arrow, id: "mark0000000000000009", endArrowhead: "triangle" }),
  )[1];
  check(
    "a triangle head closes and a barbed one does not",
    triangleHead.closed === true && triangleHead.points.length === 3 && head.closed === false,
    "a filled head comes back as an outline - a decorator draws lines",
  );
  check(
    "a head type it does not know is left off, and the shaft still drawn",
    shapesOf(view, { ...arrowMark, element: { ...arrowMark.element, endArrowhead: "crowfoot_many" } })
      .length === 1,
    "the same rule as an unknown element type",
  );
  check(
    "a closed stroke carries no head, having no ends",
    shapesOf(view, { ...mark, element: { ...mark.element, endArrowhead: "arrow" } }).length === 1,
    "asked for one anyway",
  );

  // Refusing to draw is the right answer for a shape this cannot work out. A
  // fallback box would be a mark the reviewer never made, in a place they never
  // put one, and nothing about it would look wrong in the viewport.
  check(
    "a type it does not know is not drawn as a box",
    shapeOf(view, { ...boxMark, element: { ...boxMark.element, type: "embeddable" } }) === null,
    "a mark that does not appear beats a mark that was never drawn",
  );
  check(
    "and neither is an empty note",
    shapeOf(view, { ...labelMark, element: { ...labelMark.element, text: "  " } }) === null,
    "nothing to say, nothing to draw",
  );

} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nall checks passed\n" : `\n${failures} check(s) failed\n`);
process.exit(failures === 0 ? 0 : 1);
