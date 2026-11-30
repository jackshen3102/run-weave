import { create } from "zustand";
import { deviceStorage } from "../../device-storage";

export type SidebarGroupMode = "project" | "status";
export type SidebarCleanupItemKind = "worktree" | "terminal";
export type PendingCleanupBatchKind = "worktree" | "terminal" | "mixed";

export const SIDEBAR_GROUP_MODE_STORAGE_KEY =
  "viewer.terminal.worktree-rail-group-mode.v1";
export const CLEANUP_UNDO_DURATION_MS = 6_000;

export interface PendingCleanupBatchItem {
  id: string;
  kind: SidebarCleanupItemKind;
  parentProjectId?: string;
  label: string;
}

export interface PendingCleanupBatch {
  batchId: string;
  scope: string;
  kind: PendingCleanupBatchKind;
  items: PendingCleanupBatchItem[];
  durationMs: number;
  expiresAtMs: number;
  remainingMs: number;
  paused: boolean;
}

export function makeSidebarSelectionKey(
  kind: SidebarCleanupItemKind,
  id: string,
): string {
  return `${kind}:${id}`;
}

export function parseSidebarSelectionKey(
  key: string,
): { kind: SidebarCleanupItemKind; id: string } | null {
  if (key.startsWith("worktree:")) {
    return { kind: "worktree", id: key.slice("worktree:".length) };
  }
  if (key.startsWith("terminal:")) {
    return { kind: "terminal", id: key.slice("terminal:".length) };
  }
  return null;
}

function readInitialGroupMode(): SidebarGroupMode {
  try {
    return deviceStorage.getItem(SIDEBAR_GROUP_MODE_STORAGE_KEY) === "status"
      ? "status"
      : "project";
  } catch {
    return "project";
  }
}

function persistGroupMode(mode: SidebarGroupMode): void {
  try {
    deviceStorage.setItem(SIDEBAR_GROUP_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage unavailability in restricted browser contexts.
  }
}

function resolveBatchKind(
  items: readonly PendingCleanupBatchItem[],
): PendingCleanupBatchKind {
  const hasWorktree = items.some((item) => item.kind === "worktree");
  const hasTerminal = items.some((item) => item.kind === "terminal");
  if (hasWorktree && hasTerminal) return "mixed";
  return hasTerminal ? "terminal" : "worktree";
}

function extractBatchKeys(batch: PendingCleanupBatch): string[] {
  return batch.items.map((item) => makeSidebarSelectionKey(item.kind, item.id));
}

function dedupeStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}

interface SidebarViewState {
  groupMode: SidebarGroupMode;
  activeScope: string | null;
  selectedIds: string[];
  anchorId: string | null;
  lastFocusedId: string | null;
  pendingBatchesByScope: Record<string, PendingCleanupBatch[]>;
  flushQueueByScope: Record<string, PendingCleanupBatch[]>;
  committingKeysByScope: Record<string, string[]>;
}

interface SidebarViewActions {
  setGroupMode: (mode: SidebarGroupMode) => void;
  syncScope: (scope: string) => void;
  setLastFocusedId: (key: string | null) => void;
  enterMultiSelect: (key: string) => void;
  toggleSelection: (key: string) => void;
  selectRange: (visibleSelectableKeys: readonly string[], targetKey: string) => void;
  clearSelection: () => void;
  pruneSelection: (validKeys: ReadonlySet<string>) => void;
  enqueuePendingBatch: (
    scope: string,
    items: PendingCleanupBatchItem[],
    nowMs?: number,
  ) => PendingCleanupBatch | null;
  pausePendingBatch: (scope: string, batchId: string, nowMs?: number) => void;
  resumePendingBatch: (scope: string, batchId: string, nowMs?: number) => void;
  undoPendingBatch: (scope: string, batchId: string) => PendingCleanupBatch | null;
  takePendingBatchForCommit: (
    scope: string,
    batchId: string,
  ) => PendingCleanupBatch | null;
  takeAllPendingBatchesForCommit: (scope: string) => PendingCleanupBatch[];
  takeFlushQueue: (scope: string) => PendingCleanupBatch[];
  releaseCommittingKeys: (scope: string, keys: readonly string[]) => void;
}

export type SidebarViewStore = SidebarViewState & SidebarViewActions;

export const EMPTY_PENDING_BATCHES: readonly PendingCleanupBatch[] = [];
export const EMPTY_COMMITTING_KEYS: readonly string[] = [];

export function collectPendingRemovalKeys(
  pendingBatches: readonly PendingCleanupBatch[],
  committingKeys: readonly string[],
): Set<string> {
  const keys = new Set<string>(committingKeys);
  for (const batch of pendingBatches) {
    for (const item of batch.items) {
      keys.add(makeSidebarSelectionKey(item.kind, item.id));
    }
  }
  return keys;
}

export const useSidebarViewStore = create<SidebarViewStore>((set, get) => ({
  groupMode: readInitialGroupMode(),
  activeScope: null,
  selectedIds: [],
  anchorId: null,
  lastFocusedId: null,
  pendingBatchesByScope: {},
  flushQueueByScope: {},
  committingKeysByScope: {},

  setGroupMode: (mode) => {
    persistGroupMode(mode);
    set((state) =>
      state.groupMode === mode
        ? state
        : {
            groupMode: mode,
            selectedIds: [],
            anchorId: null,
            lastFocusedId: null,
          },
    );
  },

  syncScope: (scope) =>
    set((state) => {
      if (state.activeScope === scope) {
        return state;
      }
      return {
        activeScope: scope,
        selectedIds: [],
        anchorId: null,
        lastFocusedId: null,
      };
    }),

  setLastFocusedId: (key) =>
    set((state) =>
      state.lastFocusedId === key ? state : { lastFocusedId: key },
    ),

  enterMultiSelect: (key) =>
    set({
      selectedIds: [key],
      anchorId: key,
      lastFocusedId: key,
    }),

  toggleSelection: (key) =>
    set((state) => {
      const exists = state.selectedIds.includes(key);
      const nextSelected = exists
        ? state.selectedIds.filter((item) => item !== key)
        : [...state.selectedIds, key];
      return {
        selectedIds: nextSelected,
        anchorId: nextSelected.length > 0 ? key : null,
        lastFocusedId: key,
      };
    }),

  selectRange: (visibleSelectableKeys, targetKey) =>
    set((state) => {
      const targetIndex = visibleSelectableKeys.indexOf(targetKey);
      if (targetIndex < 0) {
        return state;
      }
      const effectiveAnchor =
        state.selectedIds.length > 0 &&
        state.anchorId &&
        visibleSelectableKeys.includes(state.anchorId)
          ? state.anchorId
          : targetKey;
      const anchorIndex = visibleSelectableKeys.indexOf(effectiveAnchor);
      const start = Math.min(anchorIndex, targetIndex);
      const end = Math.max(anchorIndex, targetIndex);
      const rangeKeys = visibleSelectableKeys.slice(start, end + 1);
      const nextSelected =
        state.selectedIds.length > 0
          ? dedupeStrings([...state.selectedIds, ...rangeKeys])
          : rangeKeys;
      return {
        selectedIds: nextSelected,
        anchorId: effectiveAnchor,
        lastFocusedId: targetKey,
      };
    }),

  clearSelection: () =>
    set((state) =>
      state.selectedIds.length === 0 && state.anchorId === null
        ? state
        : { selectedIds: [], anchorId: null },
    ),

  pruneSelection: (validKeys) =>
    set((state) => {
      if (state.selectedIds.length === 0) {
        return state;
      }
      const nextSelected = state.selectedIds.filter((key) => validKeys.has(key));
      if (nextSelected.length === state.selectedIds.length) {
        return state;
      }
      const nextAnchor =
        state.anchorId && validKeys.has(state.anchorId) && nextSelected.length > 0
          ? state.anchorId
          : (nextSelected[nextSelected.length - 1] ?? null);
      return {
        selectedIds: nextSelected,
        anchorId: nextAnchor,
      };
    }),

  enqueuePendingBatch: (scope, items, nowMs = Date.now()) => {
    if (items.length === 0) {
      return null;
    }
    const batch: PendingCleanupBatch = {
      batchId: crypto.randomUUID(),
      scope,
      kind: resolveBatchKind(items),
      items,
      durationMs: CLEANUP_UNDO_DURATION_MS,
      expiresAtMs: nowMs + CLEANUP_UNDO_DURATION_MS,
      remainingMs: CLEANUP_UNDO_DURATION_MS,
      paused: false,
    };
    set((state) => {
      const existingPending = state.pendingBatchesByScope[scope] ?? [];
      const existingFlush = state.flushQueueByScope[scope] ?? [];
      const existingCommitting = state.committingKeysByScope[scope] ?? [];
      const newlyFlushedKeys = existingPending.flatMap(extractBatchKeys);
      return {
        selectedIds: [],
        anchorId: null,
        pendingBatchesByScope: {
          ...state.pendingBatchesByScope,
          [scope]: [batch],
        },
        flushQueueByScope:
          existingPending.length > 0
            ? {
                ...state.flushQueueByScope,
                [scope]: [...existingFlush, ...existingPending],
              }
            : state.flushQueueByScope,
        committingKeysByScope:
          newlyFlushedKeys.length > 0
            ? {
                ...state.committingKeysByScope,
                [scope]: dedupeStrings([
                  ...existingCommitting,
                  ...newlyFlushedKeys,
                ]),
              }
            : state.committingKeysByScope,
      };
    });
    return batch;
  },

  pausePendingBatch: (scope, batchId, nowMs = Date.now()) =>
    set((state) => {
      const list = state.pendingBatchesByScope[scope];
      if (!list?.length) return state;
      let changed = false;
      const next = list.map((batch) => {
        if (batch.batchId !== batchId || batch.paused) return batch;
        changed = true;
        return {
          ...batch,
          paused: true,
          remainingMs: Math.max(0, batch.expiresAtMs - nowMs),
        };
      });
      if (!changed) return state;
      return {
        pendingBatchesByScope: {
          ...state.pendingBatchesByScope,
          [scope]: next,
        },
      };
    }),

  resumePendingBatch: (scope, batchId, nowMs = Date.now()) =>
    set((state) => {
      const list = state.pendingBatchesByScope[scope];
      if (!list?.length) return state;
      let changed = false;
      const next = list.map((batch) => {
        if (batch.batchId !== batchId || !batch.paused) return batch;
        changed = true;
        return {
          ...batch,
          paused: false,
          expiresAtMs: nowMs + batch.remainingMs,
        };
      });
      if (!changed) return state;
      return {
        pendingBatchesByScope: {
          ...state.pendingBatchesByScope,
          [scope]: next,
        },
      };
    }),

  undoPendingBatch: (scope, batchId) => {
    const currentList = get().pendingBatchesByScope[scope] ?? [];
    const target = currentList.find((batch) => batch.batchId === batchId) ?? null;
    if (!target) {
      return null;
    }
    set((state) => {
      const list = state.pendingBatchesByScope[scope] ?? [];
      const nextList = list.filter((batch) => batch.batchId !== batchId);
      const nextMap = { ...state.pendingBatchesByScope };
      if (nextList.length > 0) {
        nextMap[scope] = nextList;
      } else {
        delete nextMap[scope];
      }
      return { pendingBatchesByScope: nextMap };
    });
    return target;
  },

  takePendingBatchForCommit: (scope, batchId) => {
    const currentList = get().pendingBatchesByScope[scope] ?? [];
    const target = currentList.find((batch) => batch.batchId === batchId) ?? null;
    if (!target) {
      return null;
    }
    set((state) => {
      const list = state.pendingBatchesByScope[scope] ?? [];
      const nextList = list.filter((batch) => batch.batchId !== batchId);
      const nextPending = { ...state.pendingBatchesByScope };
      if (nextList.length > 0) {
        nextPending[scope] = nextList;
      } else {
        delete nextPending[scope];
      }
      const existingCommitting = state.committingKeysByScope[scope] ?? [];
      return {
        pendingBatchesByScope: nextPending,
        committingKeysByScope: {
          ...state.committingKeysByScope,
          [scope]: dedupeStrings([
            ...existingCommitting,
            ...extractBatchKeys(target),
          ]),
        },
      };
    });
    return target;
  },

  takeAllPendingBatchesForCommit: (scope) => {
    const currentList = get().pendingBatchesByScope[scope] ?? [];
    if (currentList.length === 0) {
      return [];
    }
    set((state) => {
      const list = state.pendingBatchesByScope[scope] ?? [];
      if (list.length === 0) return state;
      const nextPending = { ...state.pendingBatchesByScope };
      delete nextPending[scope];
      const existingCommitting = state.committingKeysByScope[scope] ?? [];
      return {
        pendingBatchesByScope: nextPending,
        committingKeysByScope: {
          ...state.committingKeysByScope,
          [scope]: dedupeStrings([
            ...existingCommitting,
            ...list.flatMap(extractBatchKeys),
          ]),
        },
      };
    });
    return currentList;
  },

  takeFlushQueue: (scope) => {
    const queue = get().flushQueueByScope[scope] ?? [];
    if (queue.length === 0) {
      return [];
    }
    set((state) => {
      const nextFlush = { ...state.flushQueueByScope };
      delete nextFlush[scope];
      return { flushQueueByScope: nextFlush };
    });
    return queue;
  },

  releaseCommittingKeys: (scope, keys) =>
    set((state) => {
      const existing = state.committingKeysByScope[scope];
      if (!existing?.length || keys.length === 0) {
        return state;
      }
      const removeSet = new Set(keys);
      const next = existing.filter((key) => !removeSet.has(key));
      if (next.length === existing.length) {
        return state;
      }
      const nextMap = { ...state.committingKeysByScope };
      if (next.length > 0) {
        nextMap[scope] = next;
      } else {
        delete nextMap[scope];
      }
      return { committingKeysByScope: nextMap };
    }),
}));
