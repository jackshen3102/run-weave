import { recordPerfTelemetry } from "../../diagnostic-logs/quality-uploader";

export interface ConnectionRecoverStagesTracker {
  markRequestStarted(): void;
  markTicketReceived(): void;
  markWsOpen(): void;
  markConnected(mode?: "snapshot" | "resume"): void;
  markSnapshotCommitted(): void;
  markRecoveryReady(mode: "snapshot" | "resume"): void;
  abort(): void;
}

/**
 * Tracks monotonic stage boundaries for one `connection_recover` attempt and emits
 * at most one atomic `connection_recover_stages` record into `QualityPerfQueue`:
 * - `includeSnapshot === false`: emits immediately on `connected` (`recoveryMode: "live_only"`).
 * - `includeSnapshot === true` + `resume`: emits on `recovery_ready(resume)`.
 * - `includeSnapshot === true` + `snapshot`: emits once BOTH snapshot commit AND `recovery_ready(snapshot)` arrive.
 * - Failed/cancelled attempts call `abort()` and emit nothing.
 */
export function createConnectionRecoverStagesTracker(options: {
  apiBase: string;
  terminalSessionId: string;
  operationId: string;
  includeSnapshot: boolean;
}): ConnectionRecoverStagesTracker {
  const { apiBase, terminalSessionId, operationId, includeSnapshot } = options;
  let tRequestStart: number | null = null;
  let tTicketReceived: number | null = null;
  let tWsOpen: number | null = null;
  let tSnapshotCommitted: number | null = null;
  let tRecoveryReady: number | null = null;
  let recoveryMode: "snapshot" | "resume" | null = null;
  let emitted = false;
  let aborted = false;

  const baseTimings = () => {
    const ticketMs =
      tRequestStart !== null && tTicketReceived !== null
        ? Math.max(0, Math.round(tTicketReceived - tRequestStart))
        : undefined;
    const wsHandshakeMs =
      tTicketReceived !== null && tWsOpen !== null
        ? Math.max(0, Math.round(tWsOpen - tTicketReceived))
        : undefined;
    return { ticketMs, wsHandshakeMs };
  };

  const tryEmitSnapshot = () => {
    if (
      emitted ||
      aborted ||
      !includeSnapshot ||
      recoveryMode !== "snapshot" ||
      tSnapshotCommitted === null ||
      tRecoveryReady === null
    ) {
      return;
    }
    emitted = true;
    const readyAt = Math.max(tSnapshotCommitted, tRecoveryReady);
    const { ticketMs, wsHandshakeMs } = baseTimings();
    const recoveryMs =
      tWsOpen !== null ? Math.max(0, Math.round(readyAt - tWsOpen)) : undefined;
    recordPerfTelemetry(apiBase, {
      kind: "connection_recover_stages",
      operationId,
      terminalSessionId,
      recoveryMode: "snapshot",
      ...(ticketMs !== undefined ? { ticketMs } : {}),
      ...(wsHandshakeMs !== undefined ? { wsHandshakeMs } : {}),
      ...(recoveryMs !== undefined ? { recoveryMs } : {}),
    });
  };

  return {
    markRequestStarted() {
      if (tRequestStart === null) tRequestStart = performance.now();
    },
    markTicketReceived() {
      if (tTicketReceived === null) tTicketReceived = performance.now();
    },
    markWsOpen() {
      if (tWsOpen === null) tWsOpen = performance.now();
    },
    markConnected(mode) {
      if (emitted || aborted) return;
      if (!includeSnapshot) {
        emitted = true;
        const { ticketMs, wsHandshakeMs } = baseTimings();
        recordPerfTelemetry(apiBase, {
          kind: "connection_recover_stages",
          operationId,
          terminalSessionId,
          recoveryMode: "live_only",
          ...(ticketMs !== undefined ? { ticketMs } : {}),
          ...(wsHandshakeMs !== undefined ? { wsHandshakeMs } : {}),
        });
        return;
      }
      if (mode) recoveryMode = mode;
    },
    markSnapshotCommitted() {
      if (emitted || aborted || !includeSnapshot) return;
      if (tSnapshotCommitted === null) tSnapshotCommitted = performance.now();
      tryEmitSnapshot();
    },
    markRecoveryReady(mode) {
      if (emitted || aborted || !includeSnapshot) return;
      recoveryMode = mode;
      if (tRecoveryReady === null) tRecoveryReady = performance.now();
      if (mode === "resume") {
        emitted = true;
        const { ticketMs, wsHandshakeMs } = baseTimings();
        const recoveryMs =
          tWsOpen !== null
            ? Math.max(0, Math.round(tRecoveryReady - tWsOpen))
            : undefined;
        recordPerfTelemetry(apiBase, {
          kind: "connection_recover_stages",
          operationId,
          terminalSessionId,
          recoveryMode: "resume",
          ...(ticketMs !== undefined ? { ticketMs } : {}),
          ...(wsHandshakeMs !== undefined ? { wsHandshakeMs } : {}),
          ...(recoveryMs !== undefined ? { recoveryMs } : {}),
        });
        return;
      }
      tryEmitSnapshot();
    },
    abort() {
      aborted = true;
    },
  };
}
