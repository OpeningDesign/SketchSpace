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
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseLayout, MM_TO_PX } from "../dist/server/bonsaiLayout.js";
import {
  elementFromMark,
  isOrphaned,
  listRedlines,
  markFromElement,
  readRedline,
  writeRedline,
  REDLINE_SCHEMA,
  MARKS_SCHEMA,
} from "../dist/server/redline.js";
import { readDrawingView, planePointToModel } from "../dist/server/viewpoint.js";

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

const offSheet = markFromElement(view, placed, {
  ...cloud,
  x: px(placed.x - 50),
  y: px(placed.y - 50),
});
check(
  "a mark off the drawing is not anchored to it",
  offSheet === null,
  "the caller decides it belongs to the sheet",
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
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nall checks passed\n" : `\n${failures} check(s) failed\n`);
process.exit(failures === 0 ? 0 : 1);
