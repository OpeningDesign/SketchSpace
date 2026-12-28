import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, openSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import express from "express";
import { Server } from "socket.io";

import {
  checkPassword,
  clearCookie,
  isAuthed,
  issueToken,
  requireAuth,
  sessionCookie,
} from "./auth.js";
import {
  assetUrl,
  decodeDataURL,
  migrateDataUrlAssets,
  readAsset,
  writeAsset,
} from "./assets.js";
import { boardRoom, pageRoom, registerCollab } from "./collab.js";
import { config } from "./config.js";
import { since, startLagWatchdog, startTimestampingLogs } from "./log.js";
import {
  createBoard,
  deleteBoard,
  findFile,
  getBoard,
  getPage,
  listBoards,
  listPages,
  recordFile,
  renameBoard,
} from "./db.js";
import {
  flushLayoutAutosave,
  flushLayoutAutosaves,
  pushBoardToLayouts,
} from "./layoutWriter.js";
import { onBlenderAppeared, startBonsaiBridge } from "./bonsaiBridge.js";
import {
  drawingsFor,
  fieldsFor,
  placeDrawing,
  setValues,
  type ElementRef,
} from "./bonsaiEdit.js";
import { enableIfcExtraction } from "./ifcValues.js";
import { findBoardForLayoutsDir } from "./layoutImport.js";
import { startLayoutWatcher } from "./layoutWatcher.js";
import { inspectPoint } from "./pointInspect.js";
import { showRedlinesTo } from "./redlineFeed.js";
import {
  flushRedlineAutosaves,
  reprojectBoard,
  scheduleRedlineAutosave,
} from "./redlineWriter.js";
import { flushAll } from "./store.js";

startTimestampingLogs();
// From here on, anything that holds the event loop for more than a moment says so
// and names the work in flight. Cheap, unref'd, and the only way a "it hung"
// report turns into a line in the log.
startLagWatchdog();
const bootedAt = Date.now();

const here = path.dirname(fileURLToPath(import.meta.url));
const clientDir = path.resolve(here, "../client");

const app = express();
app.disable("x-powered-by");
// Images arrive as data URLs inside JSON, so the default 100kb limit is far
// too small.
app.use(express.json({ limit: "64mb" }));

/* ---------------------------------- auth --------------------------------- */

app.post("/api/login", (req, res) => {
  if (!checkPassword(req.body?.password)) {
    res.status(401).json({ error: "wrong password" });
    return;
  }
  res.setHeader("Set-Cookie", sessionCookie(issueToken()));
  res.json({ ok: true });
});

app.post("/api/logout", (_req, res) => {
  res.setHeader("Set-Cookie", clearCookie());
  res.json({ ok: true });
});

app.get("/api/session", (req, res) => {
  res.json({ authed: isAuthed(req) });
});

/* --------------------------------- boards -------------------------------- */

app.get("/api/boards", requireAuth, (_req, res) => {
  res.json({ boards: listBoards() });
});

app.post("/api/boards", requireAuth, (req, res) => {
  const name =
    typeof req.body?.name === "string" && req.body.name.trim()
      ? req.body.name.trim().slice(0, 120)
      : "Untitled board";
  res.json(createBoard(name));
});

app.get<{ boardId: string }>("/api/boards/:boardId", requireAuth, (req, res) => {
  const board = getBoard(req.params.boardId);
  if (!board) {
    res.status(404).json({ error: "not found" });
    return;
  }
  res.json({ board, pages: listPages(board.id) });
});

app.patch<{ boardId: string }>("/api/boards/:boardId", requireAuth, (req, res) => {
  if (!getBoard(req.params.boardId)) {
    res.status(404).json({ error: "not found" });
    return;
  }
  if (typeof req.body?.name === "string" && req.body.name.trim()) {
    renameBoard(req.params.boardId, req.body.name.trim().slice(0, 120));
  }
  res.json({ ok: true });
});

app.delete<{ boardId: string }>("/api/boards/:boardId", requireAuth, (req, res) => {
  deleteBoard(req.params.boardId);
  res.json({ ok: true });
});

/* --------------------------------- files --------------------------------- */

/**
 * Assets are stored as raw bytes and served from here, not embedded as data
 * URLs in JSON. See server/src/assets.ts for why.
 */
app.post<{ boardId: string }>("/api/boards/:boardId/files", requireAuth, (req, res) => {
  const { boardId } = req.params;
  if (!getBoard(boardId)) {
    res.status(404).json({ error: "not found" });
    return;
  }

  const { id, mimeType, dataURL } = req.body ?? {};
  if (
    typeof id !== "string" ||
    !/^[A-Za-z0-9_-]{1,255}$/.test(id) ||
    typeof mimeType !== "string" ||
    typeof dataURL !== "string"
  ) {
    res.status(400).json({ error: "bad request" });
    return;
  }

  // The editor hands us a data URL; store the bytes it carries.
  const decoded = decodeDataURL(dataURL);
  if (!decoded) {
    res.status(400).json({ error: "expected a data URL" });
    return;
  }

  writeAsset(boardId, id, decoded.bytes);
  recordFile(id, boardId, mimeType || decoded.mimeType);
  res.json({ ok: true });
});

/**
 * Metadata only. `dataURL` is a same-origin URL rather than the bytes, so the
 * response stays small and the browser fetches and caches each asset itself.
 */
app.get<{ boardId: string }>("/api/boards/:boardId/files", requireAuth, (req, res) => {
  const { boardId } = req.params;
  const ids = String(req.query.ids ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z0-9_-]{1,255}$/.test(s));

  const files = [];
  for (const id of ids) {
    const record = findFile(id, boardId);
    if (!record) {
      continue;
    }
    files.push({
      id,
      mimeType: record.mime_type,
      dataURL: assetUrl(boardId, id),
      created: Date.now(),
    });
  }
  res.json({ files });
});

/**
 * The bytes. Ids are content hashes, so a response can be cached forever -
 * which is what stops a title block shared by fourteen sheets being refetched
 * fourteen times.
 */
app.get<{ boardId: string; fileId: string }>(
  "/api/boards/:boardId/assets/:fileId",
  requireAuth,
  (req, res) => {
    const { boardId, fileId } = req.params;
    if (!/^[A-Za-z0-9_-]{1,255}$/.test(fileId)) {
      res.status(400).end();
      return;
    }
    const record = findFile(fileId, boardId);
    if (!record) {
      res.status(404).end();
      return;
    }
    try {
      const bytes = readAsset(boardId, fileId);
      res.setHeader("Content-Type", record.mime_type);
      // Private: the asset is behind the instance password.
      res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
      res.setHeader("ETag", `"${fileId}"`);
      res.send(bytes);
    } catch {
      res.status(404).end();
    }
  },
);

/* --------------------------------- bonsai -------------------------------- */

/**
 * Write drawing positions back into the board's Bonsai layout.
 *
 * POST with {dryRun: true} to preview: the response lists what would move, in
 * millimetres, without touching a file. This writes into the user's project
 * repository, so the UI always previews first and asks before committing to it.
 */
app.post<{ boardId: string }>(
  "/api/boards/:boardId/push-layout",
  requireAuth,
  (req, res) => {
    const { boardId } = req.params;
    if (!getBoard(boardId)) {
      res.status(404).json({ error: "not found" });
      return;
    }
    const dryRun = req.body?.dryRun !== false;
    try {
      res.json(pushBoardToLayouts(boardId, !dryRun));
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  },
);

/**
 * The template fields behind a selected placement, and typing them back.
 *
 * The board element says which layout and which group in it; the rest is
 * resolved from the layout file, so the client never names an IFC entity. Only
 * a layout in a folder some board was imported from is accepted - a request
 * naming any other file is refused rather than read. By folder rather than by
 * file, because renaming a sheet renames its layout: the page still names the
 * old one until the watcher catches up, and the very next question is about
 * the new one.
 *
 * Edits go to the Blender holding that model, never to the file (see
 * `bonsaiEdit.ts`). What changes on disk comes back through the layout watcher.
 */
const refFromBody = (body: unknown): ElementRef | null => {
  const { layout, groupKey, kind, globalId } = (body ?? {}) as Record<string, unknown>;
  if (typeof layout !== "string" || typeof groupKey !== "string") {
    return null;
  }
  return {
    layout,
    groupKey,
    kind: typeof kind === "string" ? kind : undefined,
    globalId: typeof globalId === "string" ? globalId : null,
  };
};

const withRef = (
  handler: (ref: ElementRef, req: express.Request) => Promise<unknown>,
) => async (req: express.Request, res: express.Response) => {
  const ref = refFromBody(req.body);
  if (!ref) {
    res.status(400).json({ error: "a layout and a group are needed" });
    return;
  }
  if (!findBoardForLayoutsDir(path.dirname(ref.layout))) {
    res.status(404).json({ error: "that sheet is not open in SketchSpace" });
    return;
  }
  try {
    res.json(await handler(ref, req));
  } catch (error) {
    res.status(502).json({ error: (error as Error).message });
  }
};

app.post("/api/bonsai/fields", requireAuth, withRef((ref) => fieldsFor(ref)));

/**
 * What could be added to this sheet, and adding one.
 *
 * Both take a layout rather than an element: there is no placement to point at
 * yet. The same folder guard as the others - only a layout in a folder some
 * board was imported from.
 */
const withLayout =
  (handler: (layout: string, req: express.Request) => Promise<unknown>) =>
  async (req: express.Request, res: express.Response) => {
    const layout = (req.body as { layout?: unknown })?.layout;
    if (typeof layout !== "string") {
      res.status(400).json({ error: "a layout is needed" });
      return;
    }
    if (!findBoardForLayoutsDir(path.dirname(layout))) {
      res.status(404).json({ error: "that sheet is not open in SketchSpace" });
      return;
    }
    try {
      res.json(await handler(layout, req));
    } catch (error) {
      res.status(502).json({ error: (error as Error).message });
    }
  };

app.post("/api/bonsai/drawings", requireAuth, withLayout((layout) => drawingsFor(layout)));

app.post(
  "/api/bonsai/place",
  requireAuth,
  withLayout(async (layout, req) => {
    const { globalId, path, x, y } = req.body as {
      globalId?: unknown;
      path?: unknown;
      x?: unknown;
      y?: unknown;
    };
    // Either handle will do: a drawing has a GlobalId, a schedule or a
    // reference only the file it is placed from.
    const target =
      typeof globalId === "string" && globalId
        ? { globalId }
        : typeof path === "string" && path
          ? { path }
          : null;
    if (!target || typeof x !== "number" || typeof y !== "number") {
      throw new Error("a drawing and a point are needed");
    }
    return placeDrawing(layout, target, { x, y });
  }),
);

// What is at this point on the sheet? Read-only, and from the SVG alone, so it
// answers with Blender closed and the model unloaded - which is how most
// reviewers will have it.
app.post(
  "/api/bonsai/at",
  requireAuth,
  withLayout(async (layout, req) => {
    const { x, y, model } = req.body as { x?: unknown; y?: unknown; model?: unknown };
    if (typeof x !== "number" || typeof y !== "number") {
      throw new Error("a point is needed");
    }
    // A move is written back to the layout on a two second debounce, and this
    // reads the layout. Without flushing first, a click just after dragging a
    // drawing is answered about where the drawing used to be.
    const board = findBoardForLayoutsDir(path.dirname(layout));
    if (board) {
      flushLayoutAutosave(board.boardId);
    }
    // `model` only ever selects one of this project's own tracked models; a
    // value matching none of them is ignored rather than opened.
    return inspectPoint(
      layout,
      x,
      y,
      typeof model === "string" ? model : null,
      board?.boardId ?? null,
    );
  }),
);

app.post(
  "/api/bonsai/values",
  requireAuth,
  withRef(async (ref, req) => {
    const values = (req.body as { values?: unknown }).values;
    if (!values || typeof values !== "object") {
      throw new Error("no values were given");
    }
    const text: Record<string, string> = {};
    for (const [name, value] of Object.entries(values as Record<string, unknown>)) {
      text[name] = String(value ?? "");
    }
    return setValues(ref, text);
  }),
);

/* --------------------------------- server -------------------------------- */

/**
 * Stopping and restarting from the app.
 *
 * Both go through `shutdown`, so pending layout writes and scenes are flushed
 * first. Killing the process does not do that on Windows: `Stop-Process` and
 * `process.kill` terminate it outright, and no signal handler runs.
 *
 * Anyone past the password can do this - there is one password, and everyone
 * past it is trusted alike. The session cookie is SameSite=lax, so another site
 * cannot post here on a visitor's behalf.
 */
const relaunchable = () => {
  if (process.pid === 1) {
    return "SketchSpace is the container's main process - restart the container instead.";
  }
  if (!/dist[\\/]server[\\/]index\.js$/.test(process.argv[1] ?? "")) {
    return "SketchSpace is running in development mode - it restarts itself when its code changes.";
  }
  return null;
};

app.post("/api/server/stop", requireAuth, (_req, res) => {
  res.json({ ok: true });
  res.on("finish", () => shutdown("stop requested from the app"));
});

app.post("/api/server/restart", requireAuth, (_req, res) => {
  const refusal = relaunchable();
  if (refusal) {
    res.status(409).json({ error: refusal });
    return;
  }
  res.json({ ok: true });
  res.on("finish", () => shutdown("restart requested from the app", { restart: true }));
});

/* --------------------------------- client -------------------------------- */

if (existsSync(clientDir)) {
  app.use(
    express.static(clientDir, {
      setHeaders: (res, filePath) => {
        // Vite puts a content hash in every asset's name, so a given URL never
        // changes what it holds - but they were being revalidated on every
        // load. index.html is what names them, so it must not be cached.
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        }
      },
    }),
  );
  // SPA fallback: anything that is not an API route serves the app shell.
  app.get(/^\/(?!api\/|socket\.io\/).*/, (_req, res) => {
    res.sendFile(path.join(clientDir, "index.html"));
  });
}

/* --------------------------------- server -------------------------------- */

// Assets used to be stored as data URL text; rewrite any that still are.
migrateDataUrlAssets();

const httpServer = createServer(app);
const io = new Server(httpServer, {
  maxHttpBufferSize: 64 * 1024 * 1024,
});

registerCollab(io);

/**
 * Everything that has to happen before the server is fully itself, but not
 * before it can answer.
 *
 * This used to run before `listen`, which meant the port stayed shut until
 * every board had been adopted - twelve seconds on a machine with seven
 * projects, and over forty on a cold one. Nothing was visibly wrong; Blender's
 * "open layout" button simply did nothing for that long, because
 * `open-layout.mjs` waits for the port before it will launch a browser, and it
 * gives up at forty-five seconds - so the slowest starts opened nothing at all.
 *
 * Serving first is safe: pages come from the database, which is already
 * correct. Adoption re-reads layouts and their assets, and anything it changes
 * reaches open tabs the same way a change made later does. The one visible
 * consequence is that a tab renamed in Bonsai while the server was down may
 * show its old name for a moment after a reload.
 */
let stopIfcExtraction = () => {};
let stopBonsaiBridge = () => {};
let stopLayoutWatcher = () => {};

const startBackgroundWork = () => {
  const started = Date.now();

  // Read the model values view-titles and titleblocks show. Only the server
  // does this; CLIs use what it has cached. Must precede the watcher, which
  // asks for values as it adopts each layout.
  stopIfcExtraction = enableIfcExtraction();
  // ...and take them live from any Blender that has the model open.
  //
  // A Blender that opens a model is told the redlines on it straight away.
  // Everything else the bridge carries is asked for when it is wanted, but a
  // redline is pushed, so a Bonsai started after the last write would otherwise
  // show nothing until the next mark was drawn.
  onBlenderAppeared(showRedlinesTo);
  stopBonsaiBridge = startBonsaiBridge();

  // Pull in changes Bonsai makes to imported layouts - drawings added or
  // removed, and the reflow that follows a regenerated drawing changing size.
  stopLayoutWatcher = startLayoutWatcher(
    (pageId, elements) => {
      io.to(pageRoom(pageId)).emit("scene:patch", { pageId, elements });

      // A drawing that moved in Bonsai or Inkscape takes its marks with it.
      // Their paper positions are derived from their records, so the records
      // need nothing - but the scene's copy of them does, and this is the third
      // entry point where a placement can change. The other two are a client
      // update and opening a page; missing this one is why a drawing moved in
      // Inkscape with the board open left its marks behind.
      if (!elements.some((el) => (el.customData as { bonsai?: unknown } | undefined)?.bonsai)) {
        return;
      }
      const page = getPage(pageId);
      if (!page) {
        return;
      }
      for (const patched of reprojectBoard(page.boardId, true, pageId)) {
        io.to(pageRoom(patched.pageId)).emit("scene:patch", patched);
      }
      // And re-derive the records from the corrected scene. Reprojection only
      // rewrites a record's bookkeeping; anything the marks themselves carry in
      // paper terms - the scale they were drawn at, their stroke width, their
      // font size - is stale until the store is written from the scene again.
      scheduleRedlineAutosave(page.boardId, (patched) => {
        for (const one of patched) {
          io.to(pageRoom(one.pageId)).emit("scene:patch", one);
        }
      });
    },
    // Tabs added, renamed or removed in Bonsai have to reach open tab strips
    // too, not just the scene.
    (boardId) => {
      io.to(boardRoom(boardId)).emit("pages:update", {
        boardId,
        pages: listPages(boardId),
      });
    },
    () => console.log(`[sketchspace] boards adopted in ${since(started)}`),
  );
};

httpServer.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") {
    console.error(
      `\n[sketchspace] port ${config.port} is already in use.\n\n` +
        `  Something else is listening - most likely an older sketchspace.\n` +
        `  Find and stop it:\n\n` +
        `    Get-NetTCPConnection -LocalPort ${config.port} -State Listen |\n` +
        `      ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }\n\n` +
        `  Or run on a different port:  PORT=3001 npm start\n`,
    );
    process.exit(1);
  }
  throw error;
});

httpServer.listen(config.port, () => {
  console.log(`[sketchspace] listening on http://localhost:${config.port} (${since(bootedAt)})`);
  console.log(`[sketchspace] data directory: ${path.resolve(config.dataDir)}`);
  // On the next tick, so this callback returns and the first requests are
  // served while the boards are still being adopted.
  setImmediate(startBackgroundWork);
});

/**
 * Start a new server the way this one was started, detached - after this one
 * has let go of the port. It outlives this process, so its output goes to the
 * same log `open-layout.mjs` uses rather than to a console that is going away.
 */
const relaunch = () => {
  const log = openSync(path.join(config.dataDir, "server.log"), "a");
  spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
    cwd: process.cwd(),
    detached: true,
    stdio: ["ignore", log, log],
    windowsHide: true,
  }).unref();
  console.log(`[sketchspace] restarting - output continues in ${path.join(config.dataDir, "server.log")}`);
};

let shuttingDown = false;
const shutdown = (signal: string, { restart = false } = {}) => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`[sketchspace] ${signal}, flushing scenes...`);
  stopLayoutWatcher();
  stopBonsaiBridge();
  stopIfcExtraction();
  flushLayoutAutosaves();
  flushRedlineAutosaves();
  flushAll();
  let exited = false;
  const exit = () => {
    if (exited) {
      return;
    }
    exited = true;
    if (restart) {
      relaunch();
    }
    process.exit(0);
  };
  io.close(() => {
    httpServer.close(exit);
  });
  // Don't hang forever on a stuck socket.
  setTimeout(exit, 5000).unref();
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
