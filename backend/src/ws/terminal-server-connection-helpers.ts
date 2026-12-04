import type { IncomingMessage } from "node:http";
import type {
  TerminalClientMessage,
  TerminalServerMessage,
} from "@runweave/shared/terminal/websocket";
import type { WebSocket } from "ws";
import { logger } from "../logging/index";
import { getLiveTerminalScrollback } from "../terminal/scrollback/live-scrollback";
import type {
  TerminalSessionManager,
  TerminalSessionRecord,
} from "../terminal/manager/manager";
import type { TerminalRuntimeRegistry } from "../terminal/runtime/registry";
import type { TerminalRecoveryFailure } from "../terminal/runtime/pty-service";
import type { TmuxPaneMetadata, TmuxService } from "../terminal/tmux/service";
import {
  isTmuxBackedSession,
  readTerminalScrollback,
  resolveTmuxTarget,
} from "../terminal/runtime/launcher";

export const TERMINAL_RECOVERY_CLOSE_REASONS = {
  "mirror-limit": "Terminal mirror output limit",
  "host-disconnected": "Terminal host connection lost",
  "host-operation-failed": "Terminal host operation failed",
};

export const TMUX_INITIAL_REPAINT_SETTLE_MS = 50;
export const TMUX_METADATA_SYNC_DELAY_MS = 100;
// JSON escaping can expand a bounded 512 KiB ANSI snapshot beyond its raw size.
const TERMINAL_WS_MAX_PENDING_BYTES = 4 * 1024 * 1024;
const terminalWsLogger = logger.child({ component: "terminal-ws" });
const socketContexts = new WeakMap<WebSocket, { terminalSessionId: string }>();
export function registerTerminalSocketContext(socket: WebSocket, terminalSessionId: string): void {
  socketContexts.set(socket, { terminalSessionId });
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseTerminalClientMessage(
  rawData: string,
): TerminalClientMessage | null {
  try {
    const parsed = JSON.parse(rawData) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }

    const candidate = parsed as Record<string, unknown>;
    if (candidate.type === "scroll-stop" && typeof candidate.gestureId === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(candidate.gestureId)) {
      return { type: "scroll-stop", gestureId: candidate.gestureId };
    }
    if (candidate.type === "scroll" &&
      typeof candidate.gestureId === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(candidate.gestureId) &&
      Number.isSafeInteger(candidate.sequence) && (candidate.sequence as number) >= 0 &&
      Number.isInteger(candidate.deltaSteps) && Math.abs(candidate.deltaSteps as number) <= 128 && candidate.deltaSteps !== 0 &&
      (candidate.phase === "direct" || candidate.phase === "momentum")) {
      return { type: "scroll", gestureId: candidate.gestureId, sequence: candidate.sequence as number,
        deltaSteps: candidate.deltaSteps as number, phase: candidate.phase };
    }
    if (candidate.type === "input" && typeof candidate.data === "string") {
      return { type: "input", data: candidate.data };
    }
    if (
      candidate.type === "resize" &&
      typeof candidate.cols === "number" &&
      typeof candidate.rows === "number"
    ) {
      return {
        type: "resize",
        cols: candidate.cols,
        rows: candidate.rows,
      };
    }
    if (
      candidate.type === "signal" &&
      (candidate.signal === "SIGINT" ||
        candidate.signal === "SIGTERM" ||
        candidate.signal === "SIGKILL")
    ) {
      return {
        type: "signal",
        signal: candidate.signal,
      };
    }
    if (candidate.type === "request-status") {
      return { type: "request-status" };
    }
  } catch {
    return null;
  }

  return null;
}

export function sendEvent(
  socket: WebSocket,
  event: TerminalServerMessage,
): boolean {
  if (socket.readyState !== 1) {
    return false;
  }

  const payload = JSON.stringify(event);
  if (
    socket.bufferedAmount + Buffer.byteLength(payload, "utf8") >
    TERMINAL_WS_MAX_PENDING_BYTES
  ) {
    closeSlowTerminalSocket(socket, "Terminal output backpressure; reconnect manually", {
      trigger: "send-buffer-limit", payloadBytes: Buffer.byteLength(payload, "utf8"),
      limitBytes: TERMINAL_WS_MAX_PENDING_BYTES, messageType: event.type,
    });
    return false;
  }
  socket.send(payload);
  return true;
}

export function closeSlowTerminalSocket(
  socket: WebSocket,
  reason = "Terminal output recovery required",
  details: { trigger?: string; payloadBytes?: number; limitBytes?: number; messageType?: string } = {},
): void {
  if (socket.readyState !== 1) return;
  terminalWsLogger.warn("terminal.output.recovery.required", {
    ...socketContexts.get(socket), reason, bufferedBytes: socket.bufferedAmount, ...details,
  });
  socket.close(1013, reason);
  // Stop producers immediately, even if the close handshake cannot cross the network.
  socket.emit("terminal-output-stopped");
  const timer = setTimeout(() => socket.terminate(), 1000);
  timer.unref();
  socket.once("close", () => clearTimeout(timer));
}

export function closeTerminalForRecovery(socket: WebSocket, failure: TerminalRecoveryFailure): void {
  terminalWsLogger.warn("terminal.runtime.recovery.failed", { ...socketContexts.get(socket), ...failure });
  closeSlowTerminalSocket(socket, TERMINAL_RECOVERY_CLOSE_REASONS[failure.kind]);
}

export function closeTerminalForLifecycle(socket: WebSocket, batcher: { flush(): void }, reason: "delete" | "restart"): void {
  batcher.flush();
  if (reason === "delete") socket.close(1000, "Terminal session closed");
  else socket.close(1012, "Terminal runtime restarting");
  socket.emit("terminal-output-stopped");
  const timer = setTimeout(() => { if (socket.readyState !== 3) socket.terminate(); }, 1000);
  timer.unref();
}

export function sendStatusEvent(
  socket: WebSocket,
  status: TerminalSessionRecord["status"],
  exitCode?: number,
): void {
  sendEvent(socket, {
    type: "status",
    status,
    exitCode,
  });
}

export function shouldSendInitialSnapshot(request: IncomingMessage): boolean {
  const searchParams = new URL(request.url ?? "/", "http://localhost")
    .searchParams;
  return searchParams.get("snapshot") !== "0";
}

export function shouldSettleInitialTmuxRepaint(
  session: ReturnType<TerminalSessionManager["getSession"]>,
  tmuxService?: TmuxService,
): boolean {
  return Boolean(session && isTmuxBackedSession(session) && tmuxService);
}

export async function resolveLiveScrollback(
  terminalSessionManager: TerminalSessionManager,
  terminalSessionId: string,
  fallbackScrollback: string,
  tmuxService?: TmuxService,
): Promise<string> {
  const session = terminalSessionManager.getSession(terminalSessionId);
  if (session && isTmuxBackedSession(session) && tmuxService) {
    return readTerminalScrollback(
      session,
      terminalSessionManager,
      tmuxService,
      "live",
    );
  }

  const manager = terminalSessionManager as TerminalSessionManager & {
    readLiveScrollback?: (terminalSessionId: string) => Promise<string>;
    getLiveScrollback?: (terminalSessionId: string) => string;
  };
  return (
    (await manager.readLiveScrollback?.(terminalSessionId)) ??
    manager.getLiveScrollback?.(terminalSessionId) ??
    getLiveTerminalScrollback(fallbackScrollback)
  );
}

export function resolveInitialSnapshot(
  terminalSessionManager: TerminalSessionManager,
  runtimeRegistry: TerminalRuntimeRegistry,
  terminalSessionId: string,
  fallbackScrollback: string,
  tmuxService?: TmuxService,
): Promise<string> | string {
  const session = terminalSessionManager.getSession(terminalSessionId);
  if (session && isTmuxBackedSession(session) && tmuxService) {
    return runtimeRegistry.getBufferedOutput(terminalSessionId);
  }

  return resolveLiveScrollback(
    terminalSessionManager,
    terminalSessionId,
    fallbackScrollback,
    tmuxService,
  );
}

export function getTmuxPaneMetadataReader(
  tmuxService?: TmuxService,
):
  | ((
      target: ReturnType<typeof resolveTmuxTarget>,
      shellCommand?: string,
    ) => Promise<TmuxPaneMetadata | null>)
  | null {
  const reader = (
    tmuxService as
      | {
          readPaneMetadata?: (
            target: ReturnType<typeof resolveTmuxTarget>,
            shellCommand?: string,
          ) => Promise<TmuxPaneMetadata | null>;
        }
      | undefined
  )?.readPaneMetadata;
  return reader ? reader.bind(tmuxService) : null;
}

export function handleRuntimeActionError(
  socket: WebSocket,
  terminalSessionId: string,
  action: "input" | "resize" | "signal",
  error: unknown,
): void {
  terminalWsLogger.error("terminal.input.failed", {
    message: "Terminal runtime action failed",
    terminalSessionId,
    action,
    error,
  });
  sendEvent(socket, {
    type: "error",
    message: `Terminal ${action} failed: ${String(error)}`,
  });
}
