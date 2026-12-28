import { CaptureUpdateAction, reconcileElements } from "@excalidraw/excalidraw";
import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "./api";
import { newRedlineId, oldestRedlineId } from "./redlineId";
import { getSocket, request } from "./socket";

import type { Board, Page, PresenceUser } from "./types";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type {
  BinaryFileData,
  BinaryFiles,
  Collaborator,
  ExcalidrawImperativeAPI,
  SocketId,
} from "@excalidraw/excalidraw/types";

type AnyElement = OrderedExcalidrawElement & { fileId?: string };

/** The rectangle a Bonsai-owned image is supposed to occupy, in scene pixels. */
type Rect = { x: number; y: number; width: number; height: number };

/** The redline a mark already belongs to, if it has been stamped. */
const redlineIdOf = (el: AnyElement): string | null =>
  (el.customData as { redline?: { id?: string } } | undefined)?.redline?.id ?? null;

/** True for the images a layout owns: drawings, view-titles, the titleblock. */
const isBonsai = (el: AnyElement): boolean =>
  Boolean((el.customData as { bonsai?: unknown } | undefined)?.bonsai);

/**
 * A text element with nothing in it, which is not a remark about anything.
 *
 * Undoing a note leaves one behind: the undo reverts what was typed and the
 * element itself only goes on a second undo. Giving it a redline id would file
 * an invisible, empty note in the project repo, so it is left unnamed until it
 * has something to say. The server declines to write one for the same reason.
 */
const isEmptyText = (el: AnyElement): boolean =>
  el.type === "text" && (el as { text?: string }).text?.trim() === "";

/**
 * Under a tenth of a pixel is the server's own rounding - it writes placement
 * rectangles to two decimals - rather than anybody's drag.
 */
const SIZE_EPSILON = 0.05;

const collectFileIds = (elements: readonly AnyElement[]): string[] => {
  const ids = new Set<string>();
  for (const el of elements) {
    if (el.fileId) {
      ids.add(el.fileId);
    }
  }
  return [...ids];
};

const POINTER_INTERVAL_MS = 40;

export const useCollab = (boardId: string, initialPageId: string | null = null) => {
  const [excalidrawAPI, setExcalidrawAPI] =
    useState<ExcalidrawImperativeAPI | null>(null);
  const [board, setBoard] = useState<Board | null>(null);
  const [pages, setPages] = useState<Page[]>([]);
  const [activePageId, setActivePageId] = useState<string | null>(null);
  const [users, setUsers] = useState<PresenceUser[]>([]);
  const [error, setError] = useState<string | null>(null);

  /**
   * Last version we know the server has for each element - updated both when
   * we send and when we receive. Diffing against it is what stops us echoing
   * a remote change straight back to the server.
   */
  const syncedVersions = useRef(new Map<string, number>());
  const uploadedFiles = useRef(new Set<string>());
  const activePageIdRef = useRef<string | null>(null);
  const collaborators = useRef(new Map<SocketId, Collaborator>());
  const lastPointerSent = useRef(0);

  /**
   * The rectangle each Bonsai-owned image is supposed to occupy.
   *
   * Seeded from whatever the server sends, which is the only authority on it:
   * a drawing's size comes from Bonsai's placement, and a re-render at a new
   * scale legitimately changes it. See `snapBack` for what it is used for.
   */
  const bonsaiRects = useRef(new Map<string, Rect>());
  /** Whether a gesture is in progress, so a resize is corrected once, at the end. */
  const dragging = useRef(false);

  const setActive = (pageId: string | null) => {
    activePageIdRef.current = pageId;
    setActivePageId(pageId);
  };

  /** Take the server's word for where each Bonsai image belongs. */
  const rememberRects = useCallback((elements: readonly AnyElement[]) => {
    for (const el of elements) {
      if (isBonsai(el)) {
        bonsaiRects.current.set(el.id, {
          x: el.x,
          y: el.y,
          width: el.width,
          height: el.height,
        });
      }
    }
  }, []);

  /**
   * Undo any resize of a Bonsai-owned image.
   *
   * A drawing is a rendering at a stated scale, so its size is Bonsai's to set
   * and resizing it makes the scale a lie. Nothing downstream honours the
   * resize either - `layoutWriter` writes a placement's position and never its
   * size, and `layoutSync` restores it at the next sync - but in between, the
   * Alt+click probe reads the projection from the layout file and so maps
   * clicks through the rectangle the drawing used to occupy. Rather than let
   * that window exist, the resize is reverted here as soon as the gesture ends.
   *
   * Moving is left alone: that is a real edit, written back to the sheet. A
   * resize from a corner handle moves the element as well, which is why the
   * whole rectangle is restored and not just its size - a plain move never
   * reaches that branch, because the size is what the branch tests.
   */
  const snapBack = useCallback(() => {
    if (!excalidrawAPI) {
      return;
    }
    const all = excalidrawAPI.getSceneElementsIncludingDeleted() as readonly AnyElement[];
    let fixed = false;
    const next = all.map((el) => {
      const want = isBonsai(el) ? bonsaiRects.current.get(el.id) : undefined;
      if (!want) {
        return el;
      }
      if (
        Math.abs(el.width - want.width) < SIZE_EPSILON &&
        Math.abs(el.height - want.height) < SIZE_EPSILON
      ) {
        // The right size, so any move since is legitimate: take the new
        // position as the one to restore to if it is ever resized.
        want.x = el.x;
        want.y = el.y;
        return el;
      }
      fixed = true;
      return {
        ...el,
        ...want,
        version: el.version + 1,
        versionNonce: Math.floor(Math.random() * 2 ** 31),
        updated: Date.now(),
      };
    });

    if (fixed) {
      excalidrawAPI.updateScene({
        elements: next as unknown as OrderedExcalidrawElement[],
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    }
  }, [excalidrawAPI]);

  /**
   * Give every mark a redline id, and make a group agree on one.
   *
   * The id has to live on the element rather than be read off `groupIds`,
   * because Excalidraw mints a fresh group id whenever something is ungrouped
   * and regrouped - which would orphan the record, and any issue bound to it,
   * every time someone tidied their selection.
   *
   * So: a mark with no id gets one. A mark in a group adopts the group's
   * oldest id, which is how several strokes become one remark rather than
   * several. Oldest rather than first-selected so that the result does not
   * depend on the order things were clicked, or on which person grouped them.
   *
   * Ungrouping deliberately does *not* split a redline. The marks keep the id
   * they agreed on, because splitting a remark in two is a decision a person
   * should make explicitly, not a side effect of tidying a selection.
   */
  const stampRedlines = useCallback(() => {
    if (!excalidrawAPI) {
      return;
    }
    const all = excalidrawAPI.getSceneElementsIncludingDeleted() as readonly AnyElement[];

    // What each group has already settled on, before anything is minted: a
    // group with one named member should adopt that name, not invent a new one.
    const byGroup = new Map<string, string[]>();
    for (const el of all) {
      const group = el.groupIds?.at(-1);
      const id = redlineIdOf(el);
      if (!isBonsai(el) && !el.isDeleted && group && id) {
        byGroup.set(group, [...(byGroup.get(group) ?? []), id]);
      }
    }

    let changed = false;
    const next = all.map((el) => {
      if (isBonsai(el) || el.isDeleted || isEmptyText(el)) {
        return el;
      }
      const group = el.groupIds?.at(-1);
      const want =
        (group ? oldestRedlineId(byGroup.get(group) ?? []) : null) ??
        redlineIdOf(el) ??
        newRedlineId();
      if (redlineIdOf(el) === want) {
        return el;
      }
      changed = true;
      return {
        ...el,
        customData: { ...(el.customData ?? {}), redline: { id: want } },
        version: el.version + 1,
        versionNonce: Math.floor(Math.random() * 2 ** 31),
        updated: Date.now(),
      };
    });

    if (changed) {
      excalidrawAPI.updateScene({
        elements: next as unknown as OrderedExcalidrawElement[],
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    }
  }, [excalidrawAPI]);

  /**
   * A resize is corrected when the pointer comes up, not during the drag:
   * Excalidraw recomputes the size from the pointer on every move, so undoing
   * it mid-gesture is a fight it would win on the next event anyway.
   */
  useEffect(() => {
    const down = () => {
      dragging.current = true;
    };
    // On the next frame, not in the handler: Excalidraw finalises its own
    // resize on pointerup as well, and which of the two listeners runs first is
    // not ours to decide. A frame later the scene has settled either way.
    const up = () => {
      dragging.current = false;
      requestAnimationFrame(() => {
        snapBack();
        // A finished stroke, a completed group: both land here, and both need
        // an id before the server's two second debounce writes the record.
        stampRedlines();
      });
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
    };
  }, [snapBack, stampRedlines]);

  /** Pull down any images referenced by these elements that we don't have. */
  const ensureFiles = useCallback(
    async (elements: readonly AnyElement[]) => {
      if (!excalidrawAPI) {
        return;
      }
      const have = excalidrawAPI.getFiles();
      const missing = collectFileIds(elements).filter((id) => !have[id]);
      if (missing.length === 0) {
        return;
      }
      const { files } = await api.fetchFiles(boardId, missing);
      if (files.length > 0) {
        for (const file of files) {
          uploadedFiles.current.add(file.id);
        }
        excalidrawAPI.addFiles(files as unknown as BinaryFileData[]);
      }
    },
    [boardId, excalidrawAPI],
  );

  const openPage = useCallback(
    async (pageId: string) => {
      if (!excalidrawAPI) {
        return;
      }
      try {
        const { elements } = await request<{ elements: AnyElement[] }>(
          "page:open",
          pageId,
        );

        setActive(pageId);

        // Record what the server gave us before touching the scene, so the
        // onChange this triggers diffs to nothing.
        for (const el of elements) {
          syncedVersions.current.set(el.id, el.version);
        }

        // A different page holds different elements, so the old sizes are of
        // no use and would only keep growing the map.
        bonsaiRects.current.clear();
        rememberRects(elements);

        excalidrawAPI.updateScene({
          elements,
          captureUpdate: CaptureUpdateAction.NEVER,
        });

        void ensureFiles(elements);
      } catch (err) {
        setError((err as Error).message);
      }
    },
    [excalidrawAPI, ensureFiles, rememberRects],
  );

  /* ------------------------------ join board ----------------------------- */

  useEffect(() => {
    if (!excalidrawAPI) {
      return;
    }
    let cancelled = false;

    (async () => {
      try {
        const result = await request<{ board: Board; pages: Page[] }>(
          "board:join",
          boardId,
        );
        if (cancelled) {
          return;
        }
        setBoard(result.board);
        setPages(result.pages);

        // An explicitly requested page wins over the one this browser last had
        // open - a deep link is a deliberate instruction.
        const remembered = localStorage.getItem(`sketchspace:page:${boardId}`);
        const target =
          result.pages.find((p) => p.id === initialPageId) ??
          result.pages.find((p) => p.id === remembered) ??
          result.pages[0];
        if (target) {
          void openPage(target.id);
        }
      } catch (err) {
        if (!cancelled) {
          setError((err as Error).message);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [boardId, initialPageId, excalidrawAPI, openPage]);

  useEffect(() => {
    if (activePageId) {
      localStorage.setItem(`sketchspace:page:${boardId}`, activePageId);
    }
  }, [boardId, activePageId]);

  /* --------------------------- server -> client -------------------------- */

  useEffect(() => {
    if (!excalidrawAPI) {
      return;
    }
    const socket = getSocket();

    const onPatch = (payload: { pageId: string; elements: AnyElement[] }) => {
      if (payload.pageId !== activePageIdRef.current) {
        return;
      }

      const local = excalidrawAPI.getSceneElementsIncludingDeleted();
      const reconciled = reconcileElements(
        local,
        payload.elements as unknown as Parameters<typeof reconcileElements>[1],
        excalidrawAPI.getAppState(),
      );

      for (const el of payload.elements) {
        syncedVersions.current.set(el.id, el.version);
      }

      // A sync can legitimately change a drawing's size - a re-render at
      // another scale - so the server's rectangle replaces the remembered one.
      rememberRects(payload.elements);

      excalidrawAPI.updateScene({
        elements: reconciled,
        captureUpdate: CaptureUpdateAction.NEVER,
      });

      void ensureFiles(payload.elements);
    };

    const onPages = (payload: { boardId: string; pages: Page[] }) => {
      if (payload.boardId !== boardId) {
        return;
      }
      setPages(payload.pages);

      // The page we were on may have been deleted by someone else.
      const current = activePageIdRef.current;
      if (current && !payload.pages.some((p) => p.id === current)) {
        const fallback = payload.pages[0];
        if (fallback) {
          void openPage(fallback.id);
        }
      }
    };

    const onPresence = (payload: {
      boardId: string;
      users: PresenceUser[];
    }) => {
      if (payload.boardId === boardId) {
        setUsers(payload.users);
      }
    };

    const onPointer = (payload: {
      pageId: string;
      socketId: SocketId;
      username: string;
      color: string;
      pointer: { x: number; y: number; tool: "pointer" | "laser" };
      button: "up" | "down";
      selectedElementIds?: Readonly<{ [id: string]: true }>;
    }) => {
      if (payload.pageId !== activePageIdRef.current) {
        return;
      }
      const next = new Map(collaborators.current);
      next.set(payload.socketId, {
        socketId: payload.socketId,
        username: payload.username,
        pointer: payload.pointer,
        button: payload.button,
        selectedElementIds: payload.selectedElementIds,
        color: { background: payload.color, stroke: payload.color },
      });
      collaborators.current = next;
      excalidrawAPI.updateScene({ collaborators: next });
    };

    socket.on("scene:patch", onPatch);
    socket.on("pages:update", onPages);
    socket.on("presence", onPresence);
    socket.on("pointer", onPointer);

    return () => {
      socket.off("scene:patch", onPatch);
      socket.off("pages:update", onPages);
      socket.off("presence", onPresence);
      socket.off("pointer", onPointer);
    };
  }, [boardId, excalidrawAPI, ensureFiles, openPage, rememberRects]);

  /**
   * Drop cursors for anyone who is no longer on our page. Without this, a
   * collaborator who switches away leaves a ghost cursor behind.
   */
  useEffect(() => {
    if (!excalidrawAPI) {
      return;
    }
    const onPage = new Set(
      users.filter((u) => u.pageId === activePageId).map((u) => u.socketId),
    );
    let changed = false;
    const next = new Map(collaborators.current);
    for (const socketId of next.keys()) {
      if (!onPage.has(socketId)) {
        next.delete(socketId);
        changed = true;
      }
    }
    if (changed) {
      collaborators.current = next;
      excalidrawAPI.updateScene({ collaborators: next });
    }
  }, [users, activePageId, excalidrawAPI]);

  /* --------------------------- client -> server -------------------------- */

  const onChange = useCallback(
    (_elements: readonly OrderedExcalidrawElement[], _appState: unknown, files: BinaryFiles) => {
      const pageId = activePageIdRef.current;
      if (!excalidrawAPI || !pageId) {
        return;
      }

      // Diff against what the server already has. Deletions come through as
      // elements with isDeleted set and a bumped version, which is why we read
      // the including-deleted list rather than onChange's argument.
      const all =
        excalidrawAPI.getSceneElementsIncludingDeleted() as readonly AnyElement[];
      const changed = all.filter(
        (el) => syncedVersions.current.get(el.id) !== el.version,
      );

      if (changed.length > 0) {
        for (const el of changed) {
          syncedVersions.current.set(el.id, el.version);
        }
        getSocket().emit("scene:push", { pageId, elements: changed });
      }

      // A resize that was not dragged - typed into the stats panel, or pasted -
      // comes through here with no gesture to wait for.
      if (!dragging.current && changed.some(isBonsai)) {
        snapBack();
      }
      // Likewise a mark that arrived without a gesture: pasted, imported, or
      // undone back into existence. Mid-drag is left alone - bumping an
      // element's version while Excalidraw is still mutating it invites a
      // fight, and a stroke is stamped the moment the pointer comes up anyway.
      if (!dragging.current && changed.some((el) => !isBonsai(el))) {
        stampRedlines();
      }

      for (const [fileId, file] of Object.entries(files)) {
        if (uploadedFiles.current.has(fileId)) {
          continue;
        }
        uploadedFiles.current.add(fileId);
        void api
          .uploadFile(boardId, {
            id: fileId,
            mimeType: file.mimeType,
            dataURL: file.dataURL as unknown as string,
          })
          .catch((err) => {
            uploadedFiles.current.delete(fileId);
            console.error("[sketchspace] file upload failed", err);
          });
      }
    },
    [boardId, excalidrawAPI, snapBack, stampRedlines],
  );

  const onPointerUpdate = useCallback(
    (payload: {
      pointer: { x: number; y: number; tool: "pointer" | "laser" };
      button: "up" | "down";
    }) => {
      const pageId = activePageIdRef.current;
      if (!pageId || !excalidrawAPI) {
        return;
      }
      const now = Date.now();
      if (now - lastPointerSent.current < POINTER_INTERVAL_MS) {
        return;
      }
      lastPointerSent.current = now;

      getSocket().emit("pointer", {
        pageId,
        pointer: payload.pointer,
        button: payload.button,
        selectedElementIds: excalidrawAPI.getAppState().selectedElementIds,
      });
    },
    [excalidrawAPI],
  );

  /* ------------------------------ page ops ------------------------------- */

  const createPage = useCallback(async () => {
    const { page } = await request<{ page: Page }>("page:create", {
      boardId,
      afterPageId: activePageIdRef.current,
    });
    await openPage(page.id);
  }, [boardId, openPage]);

  const renamePage = useCallback((pageId: string, name: string) => {
    getSocket().emit("page:rename", { pageId, name });
  }, []);

  const deletePage = useCallback((pageId: string) => {
    getSocket().emit("page:delete", { pageId });
  }, []);

  const movePage = useCallback(
    (pageId: string, afterPageId: string | null, beforePageId: string | null) => {
      getSocket().emit("page:move", { pageId, afterPageId, beforePageId });
    },
    [],
  );

  return {
    excalidrawAPI,
    setExcalidrawAPI,
    board,
    pages,
    activePageId,
    users,
    error,
    openPage,
    createPage,
    renamePage,
    deletePage,
    movePage,
    onChange,
    onPointerUpdate,
  };
};
