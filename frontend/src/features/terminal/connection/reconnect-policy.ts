import { isTerminalOutputRecoveryClose } from "@runweave/shared/terminal/websocket";

export const MIN_TERMINAL_RECONNECT_LIFETIME_MS = 1_000;
export const MAX_TERMINAL_RECONNECT_ATTEMPTS = 5;

const MAX_RECONNECT_DELAY_MS = 5_000;
const BASE_RECONNECT_DELAY_MS = 250;
const TMUX_REATTACH_CLOSE_CODE = 1012;
const NON_RECONNECT_CLOSE_CODES = new Set([1000, 1008, 1011, 1013]);
const NON_RECONNECT_REASONS = new Set(["Terminal runtime not found"]);

export type TerminalReconnectRuntimeStatus = "running" | "exited" | null;

export function shouldAutoReconnectTerminalClose(params: {
  code: number;
  livedMs: number;
  reason?: string | null;
  reconnectAttempt?: number;
  terminalStatus?: TerminalReconnectRuntimeStatus;
}): boolean {
  if (params.terminalStatus === "exited") {
    return false;
  }

  if ((params.reconnectAttempt ?? 0) >= MAX_TERMINAL_RECONNECT_ATTEMPTS) {
    return false;
  }

  if (NON_RECONNECT_CLOSE_CODES.has(params.code) &&
      !isTerminalOutputRecoveryClose(params.code, params.reason)) {
    return false;
  }

  if (params.code === TMUX_REATTACH_CLOSE_CODE) {
    return true;
  }

  const reason = params.reason?.trim();
  if (reason && NON_RECONNECT_REASONS.has(reason)) {
    return false;
  }

  // A failed handshake or an early network drop still consumes the retry budget.
  // Connection lifetime only decides when that budget resets, not whether to retry.
  return true;
}

export function getTerminalReconnectDelay(attempt: number): number {
  return Math.min(
    BASE_RECONNECT_DELAY_MS * 2 ** Math.max(attempt, 0),
    MAX_RECONNECT_DELAY_MS,
  );
}

export function getTerminalCloseDiagnostic(code: number): { closeCode: number; code: string } {
  return {
    closeCode: code,
    code: Number.isInteger(code) && code >= 1000 && code <= 65535 ? `WS_CLOSE_${code}` : "WS_CLOSED",
  };
}

export function getTerminalConnectErrorDiagnostic(error: unknown): { status?: number; code: string } {
  if (error && typeof error === "object" && "status" in error && typeof error.status === "number") {
    const rawCode = "code" in error && typeof error.code === "string" && /^[A-Z0-9_]{1,64}$/.test(error.code)
      ? error.code
      : `HTTP_${error.status}`;
    return { status: error.status, code: rawCode };
  }
  return { code: error instanceof TypeError ? "NETWORK_ERROR" : "CONNECT_ERROR" };
}
