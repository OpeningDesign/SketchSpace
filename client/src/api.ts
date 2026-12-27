import type { Board } from "./types";

/** Which placement an edit is about, taken from the element's customData. */
export type BonsaiRef = {
  layout: string;
  groupKey: string;
  kind?: string;
  globalId?: string | null;
};

export type EditableField = {
  name: string;
  value: string;
  editable: boolean;
  reason?: string;
  /** A choice rather than text: the values it can take, with "" for none. */
  options?: { value: string; label: string }[];
};

export type BonsaiDrawing = {
  /** A drawing, or a schedule or reference - both documents, with no GlobalId. */
  kind: "drawing" | "schedule" | "reference";
  globalId: string;
  name: string;
  file: string;
  onSheet: boolean;
  generated: boolean;
};

/** One element under a point, and how far from it, in paper millimetres. */
export type PointHit = {
  guid: string;
  ifcClass: string | null;
  name: string | null;
  distance: number;
  inside: boolean;
};

/** What the server found at a point on a sheet. Mirrors `PointAnswer`. */
export type PointAnswer = {
  sheet: { x: number; y: number };
  drawing: { name: string; view: string | null; scale: string | null } | null;
  /** Metres, in the IFC's world coordinates. */
  model: { x: number; y: number; z: number } | null;
  hits: PointHit[];
  nearest: PointHit | null;
  url: string | null;
  repo: {
    repo: string | null;
    ref: string;
    head: string | null;
    model: string | null;
    dirty: boolean;
    candidates: { path: string; modified: number }[];
  } | null;
  reason: string | null;
};

export type ViewFields = {
  sheet: string;
  view: string;
  connected: boolean;
  fields: EditableField[];
  note?: string;
};

const json = async <T,>(res: Response): Promise<T> => {
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `request failed (${res.status})`);
  }
  return (await res.json()) as T;
};

export const api = {
  session: () =>
    fetch("/api/session").then((r) => json<{ authed: boolean }>(r)),

  login: (password: string) =>
    fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    }).then((r) => json<{ ok: true }>(r)),

  logout: () => fetch("/api/logout", { method: "POST" }).then((r) => json(r)),

  stopServer: () => fetch("/api/server/stop", { method: "POST" }).then((r) => json(r)),

  restartServer: () => fetch("/api/server/restart", { method: "POST" }).then((r) => json(r)),

  listBoards: () =>
    fetch("/api/boards").then((r) => json<{ boards: Board[] }>(r)),

  createBoard: (name: string) =>
    fetch("/api/boards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    }).then((r) => json<{ board: Board }>(r)),

  deleteBoard: (id: string) =>
    fetch(`/api/boards/${id}`, { method: "DELETE" }).then((r) => json(r)),

  renameBoard: (id: string, name: string) =>
    fetch(`/api/boards/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    }).then((r) => json(r)),

  uploadFile: (
    boardId: string,
    file: { id: string; mimeType: string; dataURL: string },
  ) =>
    fetch(`/api/boards/${boardId}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(file),
    }).then((r) => json(r)),

  /** The template fields behind a selected placement - see server/bonsaiEdit.ts. */
  bonsaiFields: (ref: BonsaiRef) =>
    fetch("/api/bonsai/fields", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ref),
    }).then((r) => json<ViewFields>(r)),

  /** Type those values back into the model Blender has open. */
  setBonsaiValues: (ref: BonsaiRef, values: Record<string, string>) =>
    fetch("/api/bonsai/values", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...ref, values }),
    }).then((r) => json<{ changed: string[]; layout: string }>(r)),

  /** Drawings in the model behind this sheet, to add one from. */
  bonsaiDrawings: (layout: string) =>
    fetch("/api/bonsai/drawings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ layout }),
    }).then((r) => json<{ connected: boolean; drawings: BonsaiDrawing[] }>(r)),

  /**
   * Place one on the sheet, at a point in millimetres.
   *
   * Named by GlobalId where there is one, and by file where there is not: a
   * schedule and a reference are documents, so the file they are placed from is
   * all they have.
   */
  /** What is at this point on the sheet, in sheet millimetres. Read-only. */
  inspectBonsaiPoint: (layout: string, x: number, y: number, model?: string | null) =>
    fetch("/api/bonsai/at", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ layout, x, y, model: model ?? undefined }),
    }).then((r) => json<PointAnswer>(r)),

  placeBonsaiDrawing: (layout: string, drawing: BonsaiDrawing, x: number, y: number) =>
    fetch("/api/bonsai/place", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        layout,
        globalId: drawing.globalId,
        path: drawing.globalId ? undefined : drawing.file,
        x,
        y,
      }),
      // `moved: false` means Bonsai placed it, but not at the point asked for.
    }).then((r) => json<{ added: string; moved?: boolean }>(r)),

  fetchFiles: (boardId: string, ids: string[]) =>
    fetch(
      `/api/boards/${boardId}/files?ids=${encodeURIComponent(ids.join(","))}`,
    ).then((r) =>
      json<{
        files: {
          id: string;
          mimeType: string;
          dataURL: string;
          created: number;
        }[];
      }>(r),
    ),
};
