import { deviceStorage } from "../../device-storage";
const TERMINAL_PERF_LOG_PREFIX = "[terminal-perf-fe]";
const TERMINAL_PERF_LOG_STORAGE_KEY = "viewer.terminal.perfLogs";

let cachedPerfLoggingEnabled: boolean | null = null;
let storageListenerInstalled = false;

function ensureStorageInvalidationListener(): void {
  if (storageListenerInstalled || typeof window === "undefined") {
    return;
  }
  storageListenerInstalled = true;
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === TERMINAL_PERF_LOG_STORAGE_KEY) {
      cachedPerfLoggingEnabled = null;
    }
  });
}

function isTerminalPerfLoggingEnabled(): boolean {
  if (import.meta.env.VITE_TERMINAL_PERF_LOGS === "true") {
    return true;
  }
  if (cachedPerfLoggingEnabled !== null) {
    return cachedPerfLoggingEnabled;
  }
  ensureStorageInvalidationListener();
  try {
    cachedPerfLoggingEnabled =
      deviceStorage.getItem(TERMINAL_PERF_LOG_STORAGE_KEY) === "true";
  } catch {
    cachedPerfLoggingEnabled = false;
  }
  return cachedPerfLoggingEnabled;
}

export function summarizeTerminalChunk(data: string): { len: number; preview: string } {
  return {
    len: data.length,
    preview: JSON.stringify(data.slice(0, 32)),
  };
}

export function logTerminalPerf(
  event: string,
  details: Record<string, unknown> | (() => Record<string, unknown>),
): void {
  if (!isTerminalPerfLoggingEnabled()) {
    return;
  }

  const resolvedDetails = typeof details === "function" ? details() : details;
  console.info(TERMINAL_PERF_LOG_PREFIX, event, {
    at: new Date().toISOString(),
    ...resolvedDetails,
  });
}
