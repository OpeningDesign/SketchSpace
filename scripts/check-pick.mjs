/**
 * The hit test, on geometry made up for the purpose.
 *
 * `check-viewpoint.mjs` runs `pickAt` against real drawings, which is the better
 * test of the two - but real drawings do not cover it. Every Bonsai drawing
 * checked so far is open polylines: `M`, `L`, and a handful of `Z`s that all sit
 * outside the product groups. So the closed-subpath branch and the inside test
 * have no real data behind them, and would otherwise ship unexercised.
 *
 * Hence a square. It is a poor substitute for a building, and a fine way to find
 * out whether a ring's closing segment is counted and whether a point in the
 * middle of a filled region is reported as inside it rather than as 5 mm from an
 * edge.
 *
 *   npm run build:server
 *   npm run check:pick
 *
 * No sheet, no project, no server.
 */
import { pickAt } from "../dist/server/viewpoint.js";

let failures = 0;

const check = (label, ok, detail = "") => {
  console.log(`${ok ? "  ok  " : " FAIL "} ${label}${detail ? ` - ${detail}` : ""}`);
  if (!ok) {
    failures++;
  }
};

/** A 10 x 10 closed square, and an open L standing well clear of it. */
const square = {
  guid: "SQUARE",
  ifcClass: "IfcSlab",
  name: "Square",
  subpaths: [{ points: [[0, 0], [10, 0], [10, 10], [0, 10]], closed: true }],
};
const open = {
  guid: "OPEN",
  ifcClass: "IfcBeam",
  name: "Open",
  subpaths: [{ points: [[20, 0], [30, 0], [30, 10]], closed: false }],
};
const drawing = [square, open];
const at = (x, y, tolerance = 1.5) => pickAt(drawing, x, y, tolerance);

console.log("\nthe hit test, on a square:\n");

check(
  "a point in the middle of a closed region is inside it",
  at(5, 5)[0]?.guid === "SQUARE" && at(5, 5)[0]?.inside === true,
  "not reported as 5 mm from an edge",
);
check("and nothing else claims it", at(5, 5).length === 1);
check("a point on an edge is found", at(10, 5)[0]?.guid === "SQUARE");
// The segment from the last point back to the first exists only because the
// subpath is closed. Miss it and a ring has a gap down one side.
check(
  "the closing segment is counted",
  at(-0.5, 5)[0]?.guid === "SQUARE",
  `${at(-0.5, 5)[0]?.distance.toFixed(2)} mm from the 0,10 - 0,0 edge`,
);
check("a point well outside hits nothing", at(50, 50).length === 0);
check(
  "a point just outside hits the edge, but is not inside",
  at(11, 5)[0]?.guid === "SQUARE" && at(11, 5)[0]?.inside === false,
  `${at(11, 5)[0]?.distance.toFixed(2)} mm`,
);
check("an open path encloses nothing", at(25, 5, 10)[0]?.inside === false);
// Distance to the segment, not to the nearest vertex: 25,2 is 2 mm above the
// middle of a segment whose ends are both further away than that.
check(
  "distance is to the segment, not the vertex",
  Math.abs(at(25, 2, 10).find((h) => h.guid === "OPEN").distance - 2) < 1e-9,
  `${at(25, 2, 10).find((h) => h.guid === "OPEN")?.distance} mm`,
);
check(
  "being inside outranks being nearer",
  (() => {
    const hair = {
      guid: "HAIR",
      ifcClass: "IfcWall",
      name: null,
      subpaths: [{ points: [[5, 5], [5, 5.0001]], closed: false }],
    };
    const result = pickAt([square, hair], 5, 5, 1.5);
    return result[0].guid === "SQUARE" && result[0].inside;
  })(),
  "a line through the point does not displace the region containing it",
);
// Bonsai emits plenty of zero-length paths - "M a,b L a,b" - so this is not
// hypothetical.
check(
  "a single-point path is measured rather than crashed on",
  Math.abs(
    pickAt([{ guid: "DOT", ifcClass: "IfcPile", name: null, subpaths: [{ points: [[0, 0]], closed: false }] }], 3, 4, 10)[0]
      .distance - 5,
  ) < 1e-9,
  "3,4 is 5 from the origin",
);

console.log(failures === 0 ? "\nall checks passed\n" : `\n${failures} check(s) failed\n`);
process.exit(failures === 0 ? 0 : 1);
