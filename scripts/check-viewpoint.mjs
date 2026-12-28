/**
 * Does a point on a sheet land where the building actually is?
 *
 * This is the one thing the whole annotation plan rests on. If a redline drawn
 * over a wall cannot be turned into model coordinates and back without moving,
 * nothing anchored is worth storing, so this check comes before any schema or
 * any UI.
 *
 * Run it from the repo, not from the project - the sheet is an argument:
 *
 *   npm run build:server
 *   node scripts/check-viewpoint.mjs \
 *     "D:/.../Community_Troubleshooting/SketchSpace/layouts/A01 - this and that.svg" \
 *     "DETAIL 1" [--at <xmm>,<ymm>] [--ifc <model.ifc>]
 *
 * With no drawing name it lists what is on the sheet. `--at` answers for one
 * point by hand; `--ifc` says which model the URLs should name, for a project
 * holding more than one.
 *
 * It reads only SVG - no Blender, no IFC, no running server. The IFC's path is
 * read from git for the URLs, but the file itself is never opened.
 *
 * The expected numbers are not invented here. They were established separately
 * by reading the IFC's own placements: in the troubleshooting model every
 * element on DETAIL 1 has its placement origin at x = 14 ft, the model is in
 * feet while the projection is in metres, and 14 ft is 4.2672 m. So "the right
 * edge of every element comes back as 4.2672" is a statement about the building,
 * checked against a drawing that knows nothing about it.
 *
 * The z checks are the ones that catch a wrong sign. Without the y flip the
 * wall hangs ten feet below the floor instead of standing on it, and every x
 * check still passes - x is untouched by the flip on this elevation. That is
 * exactly how the sign error was missed the first time.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative as relativePath, resolve } from "node:path";

import { parseLayout } from "../dist/server/bonsaiLayout.js";
import { placementsAsDrawn, RESIZE_EPSILON_MM } from "../dist/server/drawingSizes.js";
import { readProjectRepo } from "../dist/server/projectRepo.js";
import {
  cameraForView,
  drawingPointToModel,
  ifcUrlForView,
  modelPointToDrawing,
  modelPointToSheet,
  pickAt,
  readDrawingGeometry,
  readDrawingView,
  sheetPointToModel,
} from "../dist/server/viewpoint.js";

const args = process.argv.slice(2);

// --at <x>,<y> asks one question by hand: what is under this point on the sheet?
// Everything else is the automated run.
const atIndex = args.indexOf("--at");
const AT =
  atIndex === -1
    ? null
    : (args[atIndex + 1] ?? "").split(",").map(Number);
if (atIndex !== -1) {
  args.splice(atIndex, 2);
}
if (AT && (AT.length !== 2 || AT.some((n) => !Number.isFinite(n)))) {
  console.error("--at wants two numbers in sheet millimetres, e.g. --at 120.5,540");
  process.exit(2);
}

// --ifc <path> names which model the URL should point at, for a project that
// holds more than one.
const ifcIndex = args.indexOf("--ifc");
const IFC_ARG = ifcIndex === -1 ? null : args[ifcIndex + 1];
if (ifcIndex !== -1) {
  args.splice(ifcIndex, 2);
}

const LAYOUT = args[0];
const WANTED = args[1];

if (!LAYOUT) {
  console.error(
    "usage: node scripts/check-viewpoint.mjs <layout.svg> [drawing name] [--at <xmm>,<ymm>]",
  );
  process.exit(2);
}

let failures = 0;

const check = (label, ok, detail = "") => {
  console.log(`${ok ? "  ok  " : " FAIL "} ${label}${detail ? ` - ${detail}` : ""}`);
  if (!ok) {
    failures++;
  }
};

/** Metres. Generous enough for float noise, tight enough to catch a real slip. */
const TOL = 1e-4;
/** Paper millimetres - roughly how precisely a person points at a line. */
const TOLERANCE_MM = 1.5;
const near = (a, b, tol = TOL) => Math.abs(a - b) <= tol;
const fmt = (n) => n.toFixed(4).padStart(9);

/* -------------------------- where the model lives --------------------------- */

/* ----------------------------- find the drawing ---------------------------- */

let layout;
try {
  layout = parseLayout(LAYOUT);
} catch (error) {
  console.error(`\ncannot read that sheet: ${error.message}\n`);
  process.exit(2);
}
console.log(`\nsheet: ${layout.name}  (${layout.widthMm} x ${layout.heightMm} mm)`);
console.log(`placements: ${layout.placements.length}, missing: ${layout.missing.length}\n`);

const nameOf = (p) => basename(p.href).replace(/\.svg$/i, "");
const listPlacements = () => {
  console.log("  on this sheet:");
  for (const p of layout.placements) {
    console.log(`    ${p.kind.padEnd(11)} ${nameOf(p)}`);
  }
  console.log();
};

// Named nothing: say what there is to name. A sheet's own view-titles are
// placements too, so the list is longer than the drawings on it.
if (!WANTED) {
  listPlacements();
  console.log("pass one of these as the second argument.\n");
  process.exit(0);
}

// Through `placementsAsDrawn`, as every conversion between paper and the model
// does: a drawing regenerated at another scale keeps its old rectangle in the
// layout until Bonsai reflows the sheet, and the drawing's own size is what it
// is actually drawn at.
const placed = placementsAsDrawn(layout).find(
  (p) => p.kind === "drawing" && nameOf(p) === WANTED,
);
check(`sheet has a drawing "${WANTED}"`, Boolean(placed));
if (!placed) {
  console.log();
  listPlacements();
  process.exit(1);
}

console.log(
  `  placed at ${placed.x.toFixed(3)}, ${placed.y.toFixed(3)} mm, ` +
    `${placed.width.toFixed(3)} x ${placed.height.toFixed(3)} mm`,
);

const view = readDrawingView(placed.href);
check("drawing carries ifc:plane and ifc:matrix3", Boolean(view));
if (!view) {
  process.exit(1);
}

// The geometry walk used to live here, duplicated from nothing. It is product
// code now - the server has to hit-test a click - so it lives in viewpoint.ts
// and this checks that rather than a second copy of it.
const geometry = readDrawingGeometry(placed.href);
const pointsOf = (element) => element.subpaths.flatMap((s) => s.points);

console.log(`  view "${view.name}", scale ${view.scale ?? "(none)"}`);
console.log(
  `  viewBox ${view.viewBox.x} ${view.viewBox.y} ` +
    `${view.viewBox.width.toFixed(4)} ${view.viewBox.height.toFixed(4)}`,
);

// Resolved once, and said here rather than beside the URLs further down: a
// reader needs to know which model and which commit before reading any
// coordinates, not after.
// Any element the drawing names will do to tell several models apart - they all
// came from the same one.
const where = readProjectRepo(LAYOUT, { prefer: IFC_ARG, identify: geometry[0]?.guid ?? null });
if (!where.inRepo) {
  console.log("  repo  not in git, so the URLs below are examples");
} else {
  console.log(`  repo  ${where.repo ?? "(no origin remote)"} @ ${where.ref} (${where.head})`);
  if (where.candidates.length === 0) {
    console.log("  note  no tracked .ifc beside layouts/, so the URLs name a placeholder");
  } else if (!where.model) {
    console.log(
      `  note  ${where.candidates.length} models here and nothing to tell them apart, so the ` +
        "URLs name a placeholder - pass --ifc to choose:",
    );
    for (const c of where.candidates) {
      console.log(`          ${new Date(c.modified).toISOString().slice(0, 10)}  ${c.path}`);
    }
    console.log(
      "        nothing in the files says which is current - an old snapshot has the " +
        "same sheets and GlobalIds, so the date is the usual tell",
    );
  } else {
    console.log(`  model ${where.model}`);
    if (where.dirty) {
      console.log(
        `  warn  it has uncommitted changes, so ${where.ref} is not what you see`,
      );
    }
  }
}
console.log();

/* --------------------- the leg that was never verified --------------------- */

// Sheet millimetres to drawing units. If the placement rectangle and the
// viewBox disagree about the drawing's size, everything downstream is skewed by
// that ratio and nothing else here would notice.
check(
  "placement rectangle matches the drawing's own size",
  near(placed.width, view.viewBox.width, RESIZE_EPSILON_MM) &&
    near(placed.height, view.viewBox.height, RESIZE_EPSILON_MM),
  `${placed.width.toFixed(4)} x ${placed.height.toFixed(4)} mm vs viewBox ` +
    `${view.viewBox.width.toFixed(4)} x ${view.viewBox.height.toFixed(4)}`,
);

// The four corners of the placement must be the four corners of the viewBox.
for (const [label, sx, sy, ex, ey] of [
  ["top left", placed.x, placed.y, view.viewBox.x, view.viewBox.y],
  ["top right", placed.x + placed.width, placed.y, view.viewBox.x + view.viewBox.width, view.viewBox.y],
  [
    "bottom right",
    placed.x + placed.width,
    placed.y + placed.height,
    view.viewBox.x + view.viewBox.width,
    view.viewBox.y + view.viewBox.height,
  ],
]) {
  const model = sheetPointToModel(view, placed, sx, sy);
  const back = modelPointToDrawing(view, model);
  check(
    `${label} of the placement is ${label} of the viewBox`,
    near(back.x, ex, 1e-3) && near(back.y, ey, 1e-3),
    `${back.x.toFixed(3)}, ${back.y.toFixed(3)}`,
  );
}

// A point outside the frame belongs to the sheet, not to the drawing.
check(
  "a point off the drawing is refused",
  sheetPointToModel(view, placed, placed.x - 5, placed.y + 5) === null,
);

/* ------------------------------- round trips ------------------------------- */

// Sheet -> model -> sheet, on a scatter of points across the frame. This only
// tests the algebra against itself, but an inverse that is not an inverse is
// worth ruling out before reading anything into the numbers below.
let worstRoundTrip = 0;
for (let i = 1; i < 10; i++) {
  for (let j = 1; j < 10; j++) {
    const sx = placed.x + (placed.width * i) / 10;
    const sy = placed.y + (placed.height * j) / 10;
    const model = sheetPointToModel(view, placed, sx, sy);
    const back = modelPointToSheet(view, placed, model);
    worstRoundTrip = Math.max(worstRoundTrip, Math.hypot(back.x - sx, back.y - sy));
  }
}
check(
  "sheet -> model -> sheet returns the same point",
  worstRoundTrip < 1e-6,
  `worst drift ${worstRoundTrip.toExponential(2)} mm over 81 points`,
);

/* ----------------------- against the building itself ----------------------- */

// Every element the drawing names, and where its geometry puts it in the model.
// The coordinates come out of the sheet, through the placement, through the
// projection - the whole chain, not just the last link.
const svg = readFileSync(placed.href, "utf8");
const guids = [...new Set([...svg.matchAll(/ifc:guid="([^"]+)"/g)].map((m) => m[1]))];
check("drawing names the elements it shows", guids.length > 0, `${guids.length} GlobalIds`);

const drawingToSheet = (x, y) => ({
  x: placed.x + ((x - view.viewBox.x) / view.viewBox.width) * placed.width,
  y: placed.y + ((y - view.viewBox.y) / view.viewBox.height) * placed.height,
});

check(
  "the drawing's geometry parses",
  geometry.length > 0,
  `${geometry.length} elements, ` +
    `${geometry.reduce((n, e) => n + e.subpaths.length, 0)} subpaths, ` +
    `${geometry.reduce((n, e) => n + pointsOf(e).length, 0)} points`,
);

// Point at a line the element itself drew, and that element had better be the
// answer. Every vertex of every element, which is the whole drawing.
let missed = null;
let notFirst = 0;
for (const element of geometry) {
  for (const [x, y] of pointsOf(element)) {
    const hits = pickAt(geometry, x, y, TOLERANCE_MM);
    const self = hits.find((h) => h.guid === element.guid);
    if (!self) {
      missed ??= `${element.guid} at ${x.toFixed(3)},${y.toFixed(3)}`;
    } else if (hits[0].guid !== element.guid && !hits[0].inside) {
      // Another element's line runs through this vertex and is no further away.
      // Legitimate where two elements meet, so counted rather than failed.
      notFirst++;
    }
  }
}
check("every element is found on its own linework", missed === null, missed ?? "every vertex");
check(
  "a point far from the drawing hits nothing",
  pickAt(geometry, view.viewBox.x - 10_000, view.viewBox.y - 10_000, TOLERANCE_MM).length === 0,
);
if (notFirst > 0) {
  console.log(`  note  ${notFirst} vertices are shared, where another element ranks first`);
}

// A drawing holds the whole view's linework and crops it with the root viewBox.
// On a detail at 1:4 that crop is a few hundred millimetres of building, so most
// of the geometry is legitimately off-frame and is projected directly rather
// than through the sheet. Whatever does fall inside the frame is then checked to
// come out the same way round, which is what ties the two legs together.
const extents = [];
let inFrame = 0;
let worstViaSheet = 0;

for (const element of geometry) {
  const { guid, ifcClass } = element;
  const points = pointsOf(element);
  if (points.length === 0) {
    continue;
  }

  const world = points.map(([x, y]) => drawingPointToModel(view, x, y));

  for (const [i, [x, y]] of points.entries()) {
    const sheet = drawingToSheet(x, y);
    const viaSheet = sheetPointToModel(view, placed, sheet.x, sheet.y);
    if (viaSheet) {
      inFrame++;
      const direct = world[i];
      worstViaSheet = Math.max(
        worstViaSheet,
        Math.hypot(viaSheet.x - direct.x, viaSheet.y - direct.y, viaSheet.z - direct.z),
      );
    }
  }

  extents.push({
    guid,
    ifcClass: ifcClass ?? "?",
    points: points.length,
    xMin: Math.min(...world.map((w) => w.x)),
    xMax: Math.max(...world.map((w) => w.x)),
    yMin: Math.min(...world.map((w) => w.y)),
    yMax: Math.max(...world.map((w) => w.y)),
    zMin: Math.min(...world.map((w) => w.z)),
    zMax: Math.max(...world.map((w) => w.z)),
  });
}
check("elements have geometry to check", extents.length > 0, `${extents.length} with linework`);
check(
  "geometry inside the frame agrees whether read via the sheet or direct",
  inFrame > 0 && worstViaSheet < 1e-9,
  `${inFrame} points on frame, worst gap ${worstViaSheet.toExponential(2)} m`,
);

console.log("\n  element extents in the model, metres:");
console.log(
  `  ${"GlobalId".padEnd(24)} ${"class".padEnd(18)} ${"pts".padStart(4)}  ` +
    `${"x".padStart(19)} ${"y".padStart(19)} ${"z".padStart(19)}`,
);
for (const e of extents) {
  console.log(
    `  ${e.guid.padEnd(24)} ${e.ifcClass.padEnd(18)} ${String(e.points).padStart(4)}  ` +
      // All three as ranges. Printing y as a single number suited an elevation,
      // where y is the flat axis, and quietly dropped the y extent on a plan,
      // where the flat axis is z instead.
      `${fmt(e.xMin)}..${fmt(e.xMax)} ${fmt(e.yMin)}..${fmt(e.yMax)} ` +
        `${fmt(e.zMin)}..${fmt(e.zMax)}`,
  );
}
console.log();

// 1. A drawing is flat: every point on it sits on the view plane, whichever way
// that plane faces. Measured as depth off the plane rather than as a world axis,
// so this means the same thing for a plan as for an elevation.
let worstDepth = 0;
for (const element of geometry) {
  for (const [x, y] of pointsOf(element)) {
    const model = drawingPointToModel(view, x, y);
    worstDepth = Math.max(worstDepth, Math.abs(modelPointToDrawing(view, model).depth));
  }
}
check(
  "every element lies on the view plane",
  worstDepth < 1e-9,
  `worst depth off plane ${worstDepth.toExponential(2)} m`,
);

// The checks below are about the building, so the view's own furniture is not
// part of them. Bonsai draws the section boundary as an IfcVirtualElement named
// "Plane"; it is the extent of the cut, and it reaches well past the walls.
const built = extents.filter((e) => e.ifcClass !== "IfcVirtualElement");
check("the drawing shows real elements", built.length > 0, `${built.length} of ${extents.length}`);

// 2. The building's own numbers, read out of the IFC separately and asserted
// here against a drawing that carries none of them. These are specific to the
// troubleshooting model, so they only run for the drawings they describe; any
// other drawing still gets every check above.
if (WANTED === "DETAIL 1") {
  // 14 ft is where this elevation was cut, and the face of every element on it
  // reaches exactly that far.
  check(
    "every element's face is at 14 ft (4.2672 m)",
    built.every((e) => near(e.xMax, 14 * 0.3048)),
    built.map((e) => e.xMax.toFixed(4)).join(" "),
  );

  // Nothing is below the floor. This is the check the sign error failed: drop the
  // y flip and every element hangs below slab level instead of standing on it,
  // while every x check above still passes.
  const lowest = Math.min(...built.map((e) => e.zMin));
  check("nothing sits below the floor", lowest >= -TOL, `lowest point ${lowest.toFixed(4)} m`);

  // The walls are ten feet tall, the right way up.
  const highest = Math.max(...built.map((e) => e.zMax));
  check(
    "the tallest element is 10 ft (3.048 m) high",
    near(highest, 10 * 0.3048, 1e-3),
    `${highest.toFixed(4)} m`,
  );

  // And the window sits in the wall rather than at its foot - a second, separate
  // reading of the same sign, from the one element whose placement z is not zero.
  const window = built.find((e) => e.ifcClass === "IfcWindow" && e.points > 2);
  check(
    "the window starts at its own placement height (1.000 m)",
    Boolean(window) && near(window.zMin, 1.0, 1e-3),
    window ? `${window.zMin.toFixed(4)} m` : "no window with geometry",
  );
} else {
  console.log(`  note  no model-specific expectations recorded for "${WANTED}"`);
}

/* --------------------------- the point you asked for ------------------------ */

// Read a position off the sheet in Bonsai or a PDF viewer, pass it here, and see
// where it lands. This is the manual counterpart to the checks above: they prove
// the arithmetic, this lets you point at something you recognise and confirm the
// answer is the part of the building you were pointing at.
if (AT) {
  const [atX, atY] = AT;
  console.log(`\n  --- the point you asked about ---`);
  console.log(`  on the sheet        ${atX} , ${atY} mm`);

  const model = sheetPointToModel(view, placed, atX, atY);
  if (!model) {
    console.log(
      `  that point is not on "${WANTED}" - it sits between ` +
        `${placed.x.toFixed(1)}..${(placed.x + placed.width).toFixed(1)} and ` +
        `${placed.y.toFixed(1)}..${(placed.y + placed.height).toFixed(1)} mm on this sheet`,
    );
  } else {
    const local = modelPointToDrawing(view, model);
    console.log(`  in drawing units    ${local.x.toFixed(3)} , ${local.y.toFixed(3)}`);
    console.log(
      `  in the model        ${model.x.toFixed(4)} , ${model.y.toFixed(4)} , ` +
        `${model.z.toFixed(4)} m`,
    );
    console.log(
      `                      ${(model.x / 0.3048).toFixed(3)} , ` +
        `${(model.y / 0.3048).toFixed(3)} , ${(model.z / 0.3048).toFixed(3)} ft`,
    );

    // The real thing: distance to the drawn lines, and enclosure by the closed
    // ones. The tolerance is in paper millimetres, so a click means the same
    // size of gesture on a 1:4 detail as on a 1:50 plan.
    const hits = pickAt(geometry, local.x, local.y, TOLERANCE_MM);
    if (hits.length === 0) {
      console.log(`  nothing within ${TOLERANCE_MM} mm of that point`);
      // Say what was nearest anyway - "nothing here" is more useful with a
      // distance attached, and it is how you tell a near miss from empty paper.
      const nearest = pickAt(geometry, local.x, local.y, Infinity)[0];
      if (nearest) {
        console.log(
          `  nearest is ${nearest.ifcClass ?? "?"} ${nearest.guid} at ` +
            `${nearest.distance.toFixed(2)} mm`,
        );
      }
    } else {
      console.log(`  on (within ${TOLERANCE_MM} mm of the drawn lines):`);
      for (const h of hits) {
        console.log(
          `      ${(h.ifcClass ?? "?").padEnd(18)} ${h.guid}  ` +
            (h.inside ? "inside" : `${h.distance.toFixed(2)} mm away`) +
            (h.name ? `  (${h.name})` : ""),
        );
      }
    }

    // The section plane is a view boundary, not something to select in a viewer.
    const pick = hits.filter((h) => h.ifcClass !== "IfcVirtualElement");
    console.log(
      `\n  a URL for that point${where.model ? "" : " (placeholder model - see the note above)"}:`,
    );
    console.log(
      `  ${ifcUrlForView(view, {
        repo: where.repo ?? "example.org/acme/project",
        ref: where.ref,
        path: where.model ?? "model.ifc",
        selection: pick.map((h) => h.guid),
      })}`,
    );
  }
  console.log();
}

/* -------------------------------- the camera ------------------------------- */

const cam = cameraForView(view);
console.log(
  `\n  camera at ${cam.position.x.toFixed(4)}, ${cam.position.y.toFixed(4)}, ` +
    `${cam.position.z.toFixed(4)}`,
);
console.log(
  `  looking ${cam.direction.x}, ${cam.direction.y}, ${cam.direction.z}  ` +
    `up ${cam.up.x}, ${cam.up.y}, ${cam.up.z}`,
);
console.log(
  `  shows ${cam.viewToWorldScale.toFixed(4)} m vertically, aspect ` +
    `${cam.aspectRatio.toFixed(4)}\n`,
);

// Not "up is +Z": that holds for an elevation and not for a plan, where up is
// the direction north on the paper. What has to hold for either is that the two
// axes are unit length and at right angles, or the viewer gets a skewed frame.
const length = (v) => Math.hypot(v.x, v.y, v.z);
check(
  "the camera's axes are unit length",
  near(length(cam.direction), 1) && near(length(cam.up), 1),
  `direction ${length(cam.direction).toFixed(6)}, up ${length(cam.up).toFixed(6)}`,
);
check(
  "the camera looks square to its up axis",
  near(cam.direction.x * cam.up.x + cam.direction.y * cam.up.y + cam.direction.z * cam.up.z, 0),
  "direction is perpendicular to up",
);
// The scale factor is the drawing's own: 1:4 puts 250 mm of paper on a metre of
// building, so a 170 mm tall view shows 0.68 m of it.
check(
  "the view's height agrees with its scale",
  near(cam.viewToWorldScale, view.viewBox.height / view.matrix3[0][0], 1e-6),
  `${cam.viewToWorldScale.toFixed(4)} m at ${view.matrix3[0][0]} units per metre`,
);
// The camera should sit in the middle of what the drawing shows.
const camOnSheet = modelPointToSheet(view, placed, cam.position);
check(
  "the camera points at the middle of the drawing",
  near(camOnSheet.x, placed.x + placed.width / 2, 1e-6) &&
    near(camOnSheet.y, placed.y + placed.height / 2, 1e-6),
  `${camOnSheet.x.toFixed(3)}, ${camOnSheet.y.toFixed(3)} mm`,
);

/* --------------------------------- the URL --------------------------------- */

// Two elements, one of them with a "$" in its GlobalId, so the selector has both
// a union separator and a character that must survive unescaped.
const selection = [
  guids.find((g) => g.includes("$")) ?? guids[0],
  guids.find((g) => !g.includes("$")) ?? guids[1],
].filter(Boolean);

const source = {
  repo: where.repo ?? "example.org/acme/project",
  ref: where.ref,
  path: where.model ?? "model.ifc",
  selection,
};
const url = ifcUrlForView(view, source);
console.log(`\n  a URL for the whole view, selecting two elements to exercise the escaping:`);
console.log(`  ${url}\n`);

// ifcurl reads the query with parse_qs, which turns a literal "+" into a space.
// Since "+" is also the selector's union separator, it has to arrive encoded or
// a multi-element selection matches nothing. ifcurl's own tests expect
// "selector=IfcWall%2BIfcSlab".
check(
  "the selector's union separator is encoded, not literal",
  !/selector=[^&]*\+/.test(url),
  "a literal + would be read as a space",
);
// GlobalIds contain "$", which ifcurl passes through with safe="$".
check(
  "GlobalIds keep their $",
  !url.includes("%24"),
  guids.find((g) => g.includes("$")) ?? "(none in this drawing)",
);
check(
  "the URL carries a camera and a scale",
  url.includes("camera=") && url.includes("scale="),
);
// An orthographic camera with neither scale nor fov is rejected outright.
check("camera has exactly nine numbers", /camera=(-?[\d.]+,){8}-?[\d.]+(&|$)/.test(url));
check("the same view gives the same URL twice", url === ifcUrlForView(view, source));

/* ------------------------ and what ifcurl makes of it ----------------------- */

// The checks above are this project's reading of the scheme. This one is the
// scheme's own parser, which is the only reading that counts. It is skipped
// rather than failed when ifcurl is not installed - it is not a dependency of
// SketchSpace, and the transform checks above stand without it.
// Read straight from the environment rather than importing the server's config,
// which insists on a password. Nothing here needs a configured instance.
//
// ifcurl is not packaged anywhere yet, so point SKETCHSPACE_IFCURL at a checkout
// of https://github.com/brunopostle/ifcurl to turn these on.
const python = process.env.SKETCHSPACE_PYTHON ?? "python";
const ifcurlRepo = process.env.SKETCHSPACE_IFCURL ?? "";
const parsed = spawnSync(
  python,
  [
    "-c",
    `import json, sys
if sys.argv[2]:
    sys.path.insert(0, sys.argv[2])
from ifcurl.url import IfcUrl
u = IfcUrl.parse(sys.argv[1])
print(json.dumps({
    "repo_path": u.repo_path, "ref": u.ref, "path": u.path,
    "selector": u.selector, "camera": u.camera, "scale": u.scale,
}))`,
    url,
    ifcurlRepo,
  ],
  { encoding: "utf8" },
);

if (parsed.status !== 0) {
  const why = `${parsed.stderr ?? ""}`.trim().split("\n").pop() ?? "could not run";
  console.log(`  skip  ifcurl parses it back - ${why}`);
} else {
  const got = JSON.parse(parsed.stdout);
  check("ifcurl accepts the URL", true, `repo ${got.repo_path} @ ${got.ref}`);
  check(
    source.path.includes(" ")
      ? "ifcurl reads the path, space and all"
      : "ifcurl reads the path unchanged",
    got.path === source.path,
    JSON.stringify(got.path),
  );
  check(
    "ifcurl reads the selector as separate elements",
    got.selector === selection.join("+"),
    JSON.stringify(got.selector),
  );
  check(
    "ifcurl reads the camera unchanged",
    got.camera.length === 9 &&
      near(got.camera[0], cam.position.x, 1e-6) &&
      near(got.camera[1], cam.position.y, 1e-6) &&
      near(got.camera[2], cam.position.z, 1e-6) &&
      near(got.camera[4], cam.direction.y, 1e-6) &&
      near(got.camera[8], cam.up.z, 1e-6),
    got.camera.join(", "),
  );
  check("ifcurl reads the scale", near(got.scale, cam.viewToWorldScale, 1e-6), `${got.scale}`);
}

console.log(failures === 0 ? "\nall checks passed\n" : `\n${failures} check(s) failed\n`);
process.exit(failures === 0 ? 0 : 1);
