import { create } from "zustand";
import { deviceStorage } from "../../device-storage";

const STORAGE_KEY = "runweave.terminal.subtask-ui.v1";
const MAX_DISMISSED_KEYS = 400;

interface PersistedSubtaskUiState {
  expandedParentIds: Record<string, boolean>;
  dismissedReceiptKeys: Record<string, true>;
}

function readPersistedState(): PersistedSubtaskUiState {
  try {
    const raw = deviceStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return { expandedParentIds: {}, dismissedReceiptKeys: {} };
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { expandedParentIds: {}, dismissedReceiptKeys: {} };
    }
    const record = parsed as Record<string, unknown>;
    const expandedParentIds: Record<string, boolean> = {};
    if (
      record.expandedParentIds &&
      typeof record.expandedParentIds === "object" &&
      !Array.isArray(record.expandedParentIds)
    ) {
      for (const [key, value] of Object.entries(record.expandedParentIds)) {
        if (typeof value === "boolean") {
          expandedParentIds[key] = value;
        }
      }
    }
    const dismissedReceiptKeys: Record<string, true> = {};
    if (
      record.dismissedReceiptKeys &&
      typeof record.dismissedReceiptKeys === "object" &&
      !Array.isArray(record.dismissedReceiptKeys)
    ) {
      for (const [key, value] of Object.entries(record.dismissedReceiptKeys)) {
        if (value === true) {
          dismissedReceiptKeys[key] = true;
        }
      }
    }
    return { expandedParentIds, dismissedReceiptKeys };
  } catch {
    return { expandedParentIds: {}, dismissedReceiptKeys: {} };
  }
}

function writePersistedState(state: PersistedSubtaskUiState): void {
  try {
    deviceStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

export function buildReceiptDismissKey(
  scope: string,
  taskId: string,
  dispatchId: string,
  completedAt: string,
): string {
  return `${scope}::${taskId}::${dispatchId}::${completedAt}`;
}

export interface SubtaskUiNotice {
  id: number;
  tone: "info" | "success" | "warning" | "error";
  title: string;
  message?: string;
}

interface SubtaskUiStoreState extends PersistedSubtaskUiState {
  notice: SubtaskUiNotice | null;
  toggleParentExpanded: (parentSessionId: string) => void;
  setParentExpanded: (parentSessionId: string, expanded: boolean) => void;
  dismissReceipt: (key: string) => void;
  showNotice: (notice: Omit<SubtaskUiNotice, "id">) => void;
  clearNotice: () => void;
}

const initialPersisted = readPersistedState();
let nextNoticeId = 1;

export const useSubtaskUiStore = create<SubtaskUiStoreState>((set) => ({
  ...initialPersisted,
  notice: null,
  toggleParentExpanded: (parentSessionId) =>
    set((state) => {
      const nextExpanded = !state.expandedParentIds[parentSessionId];
      const expandedParentIds = { ...state.expandedParentIds };
      if (nextExpanded) {
        expandedParentIds[parentSessionId] = true;
      } else {
        delete expandedParentIds[parentSessionId];
      }
      writePersistedState({
        expandedParentIds,
        dismissedReceiptKeys: state.dismissedReceiptKeys,
      });
      return { expandedParentIds };
    }),
  setParentExpanded: (parentSessionId, expanded) =>
    set((state) => {
      if (Boolean(state.expandedParentIds[parentSessionId]) === expanded) {
        return state;
      }
      const expandedParentIds = { ...state.expandedParentIds };
      if (expanded) {
        expandedParentIds[parentSessionId] = true;
      } else {
        delete expandedParentIds[parentSessionId];
      }
      writePersistedState({
        expandedParentIds,
        dismissedReceiptKeys: state.dismissedReceiptKeys,
      });
      return { expandedParentIds };
    }),
  dismissReceipt: (key) =>
    set((state) => {
      if (state.dismissedReceiptKeys[key]) return state;
      const entries = Object.keys(state.dismissedReceiptKeys);
      const nextDismissed: Record<string, true> = {};
      const kept =
        entries.length >= MAX_DISMISSED_KEYS
          ? entries.slice(entries.length - MAX_DISMISSED_KEYS + 1)
          : entries;
      for (const existingKey of kept) {
        nextDismissed[existingKey] = true;
      }
      nextDismissed[key] = true;
      writePersistedState({
        expandedParentIds: state.expandedParentIds,
        dismissedReceiptKeys: nextDismissed,
      });
      return { dismissedReceiptKeys: nextDismissed };
    }),
  showNotice: (notice) =>
    set({
      notice: {
        ...notice,
        id: nextNoticeId++,
      },
    }),
  clearNotice: () => set({ notice: null }),
}));
