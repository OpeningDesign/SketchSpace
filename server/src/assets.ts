/**
 * Board assets on disk.
 *
 * Files are stored as **raw bytes** and served from an HTTP endpoint, rather
 * than as `data:` URLs embedded in JSON. Excalidraw loads an image with
 * `image.src = dataURL` on a plain `new Image()`, so a same-origin URL works
 * just as well - and being same-origin keeps the canvas untainted, so PNG and
 * SVG export still work.
 *
 * That change buys three things on a real drawing set, where assets run to
 * hundreds of megabytes:
 *
 *   - no base64 expansion (~33%) on disk or on the wire;
 *   - browser caching, since ids are content hashes and can be served immutable,
 *     so a title block shared by fourteen sheets is fetched once;
 *   - no multi-megabyte JSON to parse - images load lazily and in parallel.
 *
 * What this does NOT fix: raster underlays referenced *inside* a drawing SVG
 * still have to be inlined as data URLs. An SVG loaded through <img> runs in
 * secure static mode and cannot fetch external resources at all, so an HTTP
 * reference there simply renders nothing. Bonsai's sioserver.py inlines for the
 * same reason.
 */
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { config } from "./config.js";

const filesDir = () => path.join(config.dataDir, "files");

export const assetPath = (boardId: string, fileId: string): string =>
  path.join(filesDir(), `${boardId}.${fileId}`);

export const writeAsset = (
  boardId: string,
  fileId: string,
  bytes: Buffer,
): void => {
  writeFileSync(assetPath(boardId, fileId), bytes);
};

export const readAsset = (boardId: string, fileId: string): Buffer =>
  readFileSync(assetPath(boardId, fileId));

/** `data:<mime>;base64,<payload>` -> bytes. Returns null if not a data URL. */
export const decodeDataURL = (
  value: string,
): { mimeType: string; bytes: Buffer } | null => {
  const match = /^data:([^;,]+)(;base64)?,/.exec(value);
  if (!match) {
    return null;
  }
  const payload = value.slice(match[0].length);
  return {
    mimeType: match[1] ?? "application/octet-stream",
    bytes: match[2]
      ? Buffer.from(payload, "base64")
      : Buffer.from(decodeURIComponent(payload), "utf8"),
  };
};

/**
 * The file extension for a stored asset's MIME type, dot included.
 *
 * Assets on disk are named by content hash alone, which is right for something
 * served over HTTP with its type in a header. A copy meant to be opened by name
 * - by Blender, by an image viewer, by whoever is reading the project repo -
 * needs the type back in the name, because nothing else there carries it.
 *
 * Empty for a type not listed, rather than a guessed extension: a `.png` that is
 * not a PNG is worse than a file with no extension, which most readers sniff.
 */
export const extensionForMime = (mimeType: string): string =>
  ({
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/svg+xml": ".svg",
    "image/bmp": ".bmp",
    "image/avif": ".avif",
  })[mimeType.toLowerCase().split(";")[0]!.trim()] ?? "";

/** The URL an element's `dataURL` points at. Same-origin, so it just works. */
export const assetUrl = (boardId: string, fileId: string): string =>
  `/api/boards/${boardId}/assets/${fileId}`;

/**
 * Records that the data-URL migration has been done, so it is not done again.
 *
 * Nothing writes a data URL any more - `storeAsset` writes raw bytes - so once a
 * pass has been through the directory there is nothing for a later one to find.
 * Without this it walked every asset on every boot: 1476 files here.
 *
 * Delete this file to force another pass, which is what to do after restoring a
 * backup old enough to contain data URLs.
 */
const MIGRATION_MARKER = () => path.join(config.dataDir, ".assets-migrated");

/**
 * One-time migration: assets used to be stored as `data:` URL text. Rewrite any
 * that still are, which also reclaims the base64 overhead.
 *
 * Runs before the server listens, so its cost is time the browser spends waiting
 * for a port. It used to cost 4.5s of every startup by reading all 1821 MB of
 * assets to look at five bytes of each - `readFileSync(full).subarray(0, 5)` reads
 * the whole file first. Now it reads five bytes, and after the first pass it does
 * not read at all.
 */
export const migrateDataUrlAssets = (): void => {
  if (existsSync(MIGRATION_MARKER())) {
    return;
  }

  let converted = 0;
  let saved = 0;

  let entries: string[];
  try {
    entries = readdirSync(filesDir());
  } catch {
    return;
  }

  const probe = Buffer.alloc(5);
  for (const name of entries) {
    const full = path.join(filesDir(), name);
    try {
      if (!statSync(full).isFile()) {
        continue;
      }
      // Only data URLs start with "data:", and five bytes is all that takes.
      // Reading the file to find out costs as much as the whole migration.
      let head = "";
      const handle = openSync(full, "r");
      try {
        const read = readSync(handle, probe, 0, probe.length, 0);
        head = probe.subarray(0, read).toString("latin1");
      } finally {
        closeSync(handle);
      }
      if (head !== "data:") {
        continue;
      }
      const decoded = decodeDataURL(readFileSync(full, "utf8"));
      if (!decoded) {
        continue;
      }
      const before = statSync(full).size;
      const tmp = `${full}.tmp`;
      writeFileSync(tmp, decoded.bytes);
      renameSync(tmp, full);
      converted++;
      saved += before - decoded.bytes.length;
    } catch (error) {
      console.error(`[sketchspace] could not migrate asset ${name}:`, error);
    }
  }

  if (converted > 0) {
    console.log(
      `[sketchspace] converted ${converted} asset(s) from data URLs to raw bytes, ` +
        `reclaiming ${(saved / 1024 / 1024).toFixed(0)} MB`,
    );
  }

  // Written even when nothing was converted - especially then, since that is the
  // case where walking the directory again would be pure waste.
  try {
    writeFileSync(
      MIGRATION_MARKER(),
      `${new Date().toISOString()} checked ${entries.length} asset(s), converted ${converted}
`,
    );
  } catch (error) {
    console.warn(`[sketchspace] could not record the asset migration:`, error);
  }
};
