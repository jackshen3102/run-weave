import { useTerminalScrollTransport } from "./use-scroll-transport";
import { beginDiagnosticAction } from "../../../lib/action-diagnostics";
import { useMemoizedFn } from "ahooks";
import { useEffect, useRef, useState } from "react";
import { isTerminalOutputRecoveryClose } from "@runweave/shared/terminal/websocket";
import type {
  TerminalScrollState, TerminalModeState,
  TerminalServerMessage,
} from "@runweave/shared/terminal/websocket";
import { HttpError } from "../../../services/http";
import { createTerminalWsTicket } from "../../../services/terminal/index";
import { getTerminalCloseDiagnostic, getTerminalConnectErrorDiagnostic, getTerminalReconnectDelay, MAX_TERMINAL_RECONNECT_ATTEMPTS, MIN_TERMINAL_RECONNECT_LIFETIME_MS, shouldAutoReconnectTerminalClose } from "./reconnect-policy";
import { logTerminalPerf, summarizeTerminalChunk } from "../output/performance";
import { buildTerminalWsUrl, sendMessage } from "./socket-transport";
import { createConnectionRecoverStagesTracker } from "./recover-stages-tracker";
import {
  TerminalClientOutputRecovery, TerminalOutputBackpressureError,
  hasTerminalDimensions, type TerminalOutputDelivery,
} from "./output-recovery";

type ConnectionStatus = "connecting" | "connected" | "closed";
type TerminalRuntimeStatus = "running" | "exited" | null;
type TerminalRuntimeKind = "tmux" | "pty" | null;

export function useTerminalConnection(params: {
  apiBase: string;
  terminalSessionId: string;
  token: string;
  onAuthExpired?: () => void;
  onSnapshot?: (
    data: string,
    modes?: TerminalModeState,
    delivery?: TerminalOutputDelivery,
  ) => void;
  onOutput?: (data: string, delivery?: TerminalOutputDelivery) => void;
  onScrollState?: (state: TerminalScrollState) => void;
  includeSnapshot?: boolean;
}) {
  const {
    apiBase,
    terminalSessionId,
    token,
    onAuthExpired,
    onSnapshot,
    onOutput,
    includeSnapshot = true,
  } = params;
  const socketRef = useRef<WebSocket | null>(null);
  const singleRowScrollRef = useRef(false);
  const scroll = useTerminalScrollTransport(socketRef, params.onScrollState);
  const orderedResizeRef = useRef(false);
  const outputRecoveryRef = useRef<TerminalClientOutputRecovery | null>(null);
  const outputRecoveryScopeRef = useRef<string | null>(null);
  const tokenRef = useRef(token);
  const pendingResizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const stableConnectionTimerRef = useRef<number | null>(null);
  const reconnectCountRef = useRef(0);
  const connectedAtRef = useRef<number | null>(null);
  const closeReasonRef = useRef<string | null>(null);
  const terminalStatusRef = useRef<TerminalRuntimeStatus>(null);
  const outboundSequenceRef = useRef(0);
  const inboundSequenceRef = useRef(0);
  const connectionStatusRef = useRef<ConnectionStatus>("connecting");
  // Keep onOutput in a ref so it never needs to be in the effect's dep array.
  const onSnapshotRef = useRef(onSnapshot);
  const onOutputRef = useRef(onOutput);
  useEffect(() => {
    tokenRef.current = token;
  }, [token]);
  useEffect(() => {
    onSnapshotRef.current = onSnapshot;
  }, [onSnapshot]);
  useEffect(() => {
    onOutputRef.current = onOutput;
  }, [onOutput]);
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("connecting");
  const [terminalStatus, setTerminalStatus] =
    useState<TerminalRuntimeStatus>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [runtimeKind, setRuntimeKind] = useState<TerminalRuntimeKind>(null);
  const [error, setError] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [manualReconnectNonce, setManualReconnectNonce] = useState(0);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [failureSince, setFailureSince] = useState<number | null>(null);
  const [lastCloseReason, setLastCloseReason] = useState<string | null>(null);

  const setNextConnectionStatus = useMemoizedFn(
    (status: ConnectionStatus): void => {
      connectionStatusRef.current = status;
      setConnectionStatus(status);
    },
  );
  const setNextTerminalStatus = useMemoizedFn(
    (status: TerminalRuntimeStatus): void => {
      terminalStatusRef.current = status;
      setTerminalStatus(status);
    },
  );

  useEffect(() => {
    setNextConnectionStatus("connecting");
    setNextTerminalStatus(null);
    setExitCode(null);
    setError(null);
    setInputError(null);
    setNotice(null);
    let cancelled = false;
    const ticketController = new AbortController();
    let recoveryAttempts = 0;
    let lastRecoveryAt = 0;
    const scope = JSON.stringify([apiBase, terminalSessionId]);
    const previousRecovery =
      outputRecoveryScopeRef.current === scope
        ? null
        : outputRecoveryRef.current;
    const outputRecovery =
      outputRecoveryScopeRef.current === scope && outputRecoveryRef.current
        ? outputRecoveryRef.current
        : new TerminalClientOutputRecovery();
    outputRecoveryRef.current = outputRecovery;
    outputRecoveryScopeRef.current = scope;

    const clearReconnectTimer = () => {
      if (reconnectTimerRef.current === null) {
        return;
      }

      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    };

    const clearStableConnectionTimer = () => {
      if (stableConnectionTimerRef.current === null) {
        return;
      }

      window.clearTimeout(stableConnectionTimerRef.current);
      stableConnectionTimerRef.current = null;
    };

    const connect = async (): Promise<void> => {
      const diagnostics = beginDiagnosticAction("connection_recover", undefined, { apiBase, terminalSessionId });
      let recoverSettled = false;
      const settleRecover = (emit: () => void) => { if (!recoverSettled) { recoverSettled = true; emit(); } };
      const stageTracker = createConnectionRecoverStagesTracker({ apiBase, terminalSessionId, operationId: diagnostics.id, includeSnapshot });
      if (cancelled) { stageTracker.abort(); return; }

      clearReconnectTimer();
      singleRowScrollRef.current = false; scroll.reset();
      setNextConnectionStatus("connecting");
      setError(null);
      logTerminalPerf("ws.connect.start", {
        terminalSessionId,
        reconnectCount: reconnectCountRef.current,
      });

      try {
        await previousRecovery?.reconnectCursor();
        const cursor = await outputRecovery.reconnectCursor();
        if (cancelled) { stageTracker.abort(); return; }
        diagnostics.stage("request_started");
        stageTracker.markRequestStarted();
        const ticketPayload = await createTerminalWsTicket(apiBase, tokenRef.current, terminalSessionId, ticketController.signal);
        if (cancelled) { stageTracker.abort(); return; }
        stageTracker.markTicketReceived();

        const wsUrl = new URL(
          buildTerminalWsUrl(
            apiBase,
            terminalSessionId,
            ticketPayload.ticket,
            includeSnapshot,
          ),
        );
        if (includeSnapshot && onSnapshotRef.current && onOutputRef.current) {
          wsUrl.searchParams.set("resizeMode", "ordered");
          wsUrl.searchParams.set("resumeClientId", outputRecovery.clientId);
          if (cursor) {
            wsUrl.searchParams.set("resumeStreamId", cursor.streamId);
            wsUrl.searchParams.set("resumeOffset", String(cursor.offset));
          }
          if (pendingResizeRef.current) {
            wsUrl.searchParams.set(
              "cols",
              String(pendingResizeRef.current.cols),
            );
            wsUrl.searchParams.set(
              "rows",
              String(pendingResizeRef.current.rows),
            );
          }
        }

        const socket = new WebSocket(wsUrl);
        socketRef.current = socket;

        socket.addEventListener("open", () => {
          if (socketRef.current !== socket) return;
          diagnostics.stage("response_received");
          stageTracker.markWsOpen();
          connectedAtRef.current = Date.now();
          closeReasonRef.current = null;
          setFailureSince(null);
          setLastCloseReason(null);
          clearStableConnectionTimer();
          stableConnectionTimerRef.current = window.setTimeout(() => {
            if (socketRef.current === socket) {
              reconnectCountRef.current = 0;
              setReconnectAttempt(0);
            }
            stableConnectionTimerRef.current = null;
          }, MIN_TERMINAL_RECONNECT_LIFETIME_MS);
          setError(null);
          setNextConnectionStatus("connected");
          logTerminalPerf("ws.open", {
            terminalSessionId,
            pendingResize: pendingResizeRef.current,
          });
          if (pendingResizeRef.current) {
            sendMessage(socket, {
              type: "resize",
              cols: pendingResizeRef.current.cols,
              rows: pendingResizeRef.current.rows,
            });
          }
        });
        socket.addEventListener("close", (event) => {
          const isCancelled = cancelled || socketRef.current !== socket;
          stageTracker.abort();
          settleRecover(() => diagnostics.stage(isCancelled ? "cancelled" : "failed", isCancelled ? undefined : getTerminalCloseDiagnostic(event.code)));
          if (socketRef.current !== socket) {
            return;
          }

          socketRef.current = null;
          singleRowScrollRef.current = false;
          clearStableConnectionTimer();

          if (event.code === 1008 && event.reason === "Unauthorized") {
            setNextConnectionStatus("closed");
            onAuthExpired?.();
            return;
          }

          const connectedAt = connectedAtRef.current;
          const livedMs = connectedAt ? Date.now() - connectedAt : 0;
          connectedAtRef.current = null;
          logTerminalPerf("ws.close", {
            terminalSessionId,
            code: event.code,
            reason: event.reason,
            livedMs,
            closeReason: closeReasonRef.current,
            reconnectAttempt: reconnectCountRef.current,
            terminalStatus: terminalStatusRef.current,
          });

          const closeReason = closeReasonRef.current || event.reason || null;
          const failedAt = Date.now();
          setFailureSince((current) => current ?? failedAt);
          setLastCloseReason(closeReason);
          const recoverOutput = isTerminalOutputRecoveryClose(event.code, event.reason);
          if (recoverOutput) {
            // Do not replay the backlog that caused this connection to fall behind.
            outputRecovery.invalidate();
            if (failedAt - lastRecoveryAt >= 30_000) recoveryAttempts = 0;
            lastRecoveryAt = failedAt;
            recoveryAttempts += 1;
          }
          const reconnectAttempt = Math.max(reconnectCountRef.current, recoverOutput ? recoveryAttempts - 1 : 0);
          if (
            !cancelled &&
            shouldAutoReconnectTerminalClose({
              code: event.code,
              livedMs,
              reason: closeReason,
              reconnectAttempt,
              terminalStatus: terminalStatusRef.current,
            })
          ) {
            const delay = getTerminalReconnectDelay(reconnectAttempt);
            reconnectCountRef.current = reconnectAttempt + 1;
            setReconnectAttempt(reconnectAttempt + 1);
            setNextConnectionStatus("connecting");
            clearReconnectTimer();
            reconnectTimerRef.current = window.setTimeout(() => {
              void connect();
            }, delay);
            return;
          }

          setNextConnectionStatus("closed");
          setReconnectAttempt(reconnectCountRef.current);
          if (closeReasonRef.current || event.reason) {
            setError(
              closeReasonRef.current ||
                event.reason ||
                "Terminal connection closed.",
            );
          }
        });
        socket.addEventListener("message", (event) => {
          if (socketRef.current !== socket) {
            return;
          }

          try {
            const parsed = JSON.parse(
              String(event.data),
            ) as TerminalServerMessage;
            inboundSequenceRef.current += 1;
            if (parsed.type === "connected") {
              scroll.enabled.current = parsed.scrollInput === "normalized-v1";
              orderedResizeRef.current = parsed.resizeMode === "ordered";
              settleRecover(() => { diagnostics.stage("confirmed"); diagnostics.stage("state_updated"); });
              stageTracker.markConnected(parsed.recovery?.mode);
              singleRowScrollRef.current = parsed.runtimeKind === "tmux" && parsed.tmuxScrollMode === "single-row";
              if (parsed.recovery?.mode !== "resume")
                outputRecovery.invalidate();
              if (parsed.recovery?.mode === "snapshot" && cursor)
                setNotice(
                  "断线较久或输出已超出恢复窗口，已同步当前屏幕；未回放旧输出。",
                );
              setRuntimeKind(parsed.runtimeKind ?? null);
              return;
            }
            if (parsed.type === "recovery_ready") {
              stageTracker.markRecoveryReady(parsed.mode);
              return;
            }
            if (parsed.type === "scroll-state") { scroll.receive(parsed); return; }
            if (parsed.type === "resize") {
              if (!orderedResizeRef.current || !hasTerminalDimensions(parsed))
                throw new Error("Invalid terminal resize boundary");
              const delivery = outputRecovery.resize(parsed.cursor, parsed);
              if (onOutputRef.current) onOutputRef.current("", delivery);
              else delivery.commit(false);
              return;
            }
            if (parsed.type === "snapshot") {
              if (
                (parsed.cols !== undefined || parsed.rows !== undefined) &&
                !hasTerminalDimensions(parsed)
              )
                throw new Error("Invalid terminal snapshot dimensions");
              logTerminalPerf("ws.message.snapshot", {
                terminalSessionId,
                seq: inboundSequenceRef.current,
                ...summarizeTerminalChunk(parsed.data),
              });
              const delivery = outputRecovery.snapshot(
                parsed.data,
                parsed.cursor,
                parsed.cols && parsed.rows ? { cols: parsed.cols, rows: parsed.rows } : undefined,
              );
              const desired = pendingResizeRef.current;
              if (orderedResizeRef.current && desired &&
                  (desired.cols !== parsed.cols || desired.rows !== parsed.rows))
                outputRecovery.invalidate();
              delivery.cols = parsed.cols;
              delivery.rows = parsed.rows;
              delivery.resizeMode = orderedResizeRef.current ? "ordered" : undefined;
              if (onSnapshotRef.current) {
                if (!parsed.cursor) delivery.commit(false);
                const trackedDelivery: TerminalOutputDelivery | undefined = parsed.cursor
                  ? { ...delivery, commit: (accepted) => { delivery.commit(accepted); if (accepted !== false) stageTracker.markSnapshotCommitted(); } }
                  : undefined;
                onSnapshotRef.current(parsed.data, parsed.modes, trackedDelivery);
              } else delivery.commit(false);
              return;
            }
            if (parsed.type === "output") {
              logTerminalPerf("ws.message.output", {
                terminalSessionId,
                seq: inboundSequenceRef.current,
                ...summarizeTerminalChunk(parsed.data),
              });
              const delivery = outputRecovery.output(
                parsed.data,
                includeSnapshot ? parsed.range : undefined,
              );
              if (onOutputRef.current) {
                if (!parsed.range || !includeSnapshot) delivery.commit(false);
                onOutputRef.current(
                  parsed.data,
                  parsed.range && includeSnapshot ? delivery : undefined,
                );
              } else delivery.commit(false);
              return;
            }
            if (parsed.type === "metadata") {
              logTerminalPerf("ws.message.metadata", {
                terminalSessionId,
                seq: inboundSequenceRef.current,
                cwd: parsed.cwd,
                activeCommand: parsed.activeCommand,
              });
              return;
            }
            if (parsed.type === "status") {
              logTerminalPerf("ws.message.status", {
                terminalSessionId,
                seq: inboundSequenceRef.current,
                status: parsed.status,
                exitCode: parsed.exitCode ?? null,
              });
              setNextTerminalStatus(parsed.status);
              setExitCode(parsed.exitCode ?? null);
              return;
            }
            if (parsed.type === "exit") {
              logTerminalPerf("ws.message.exit", {
                terminalSessionId,
                seq: inboundSequenceRef.current,
                exitCode: parsed.exitCode ?? null,
              });
              setNextTerminalStatus("exited");
              setExitCode(parsed.exitCode ?? null);
              return;
            }
            if (parsed.type === "notice") {
              setNotice(parsed.message);
              return;
            }
            if (parsed.type === "error") {
              logTerminalPerf("ws.message.error", {
                terminalSessionId,
                seq: inboundSequenceRef.current,
                message: parsed.message,
              });
              closeReasonRef.current = parsed.message;
              setError(parsed.message);
              if (parsed.message === "Unauthorized") {
                onAuthExpired?.();
              }
            }
          } catch (error) {
            outputRecovery.invalidate();
            socket.close(4000, "Terminal output requires resynchronization");
            const reason = error instanceof TerminalOutputBackpressureError
              ? error.message
              : "Invalid terminal message";
            closeReasonRef.current = reason;
            setError(reason);
          }
        });
      } catch (error) {
        stageTracker.abort();
        if (cancelled) {
          settleRecover(() => diagnostics.stage("cancelled"));
          return;
        }
        settleRecover(() => diagnostics.stage("failed", getTerminalConnectErrorDiagnostic(error)));

        if (error instanceof HttpError && error.status === 401) {
          onAuthExpired?.();
          return;
        }

        logTerminalPerf("ws.connect.error", {
          terminalSessionId,
          error: String(error),
        });
        closeReasonRef.current = String(error);
        setFailureSince((current) => current ?? Date.now());
        setLastCloseReason(String(error));
        setError(String(error));
        const reconnectAttempt = reconnectCountRef.current;
        if (reconnectAttempt < MAX_TERMINAL_RECONNECT_ATTEMPTS) {
          reconnectCountRef.current = reconnectAttempt + 1;
          setReconnectAttempt(reconnectAttempt + 1);
          setNextConnectionStatus("connecting");
          clearReconnectTimer();
          reconnectTimerRef.current = window.setTimeout(() => {
            void connect();
          }, getTerminalReconnectDelay(reconnectAttempt));
          return;
        }
        setReconnectAttempt(MAX_TERMINAL_RECONNECT_ATTEMPTS);
        setNextConnectionStatus("closed");
      }
    };

    const connectTimer = window.setTimeout(() => {
      void connect();
    }, 0);

    return () => {
      cancelled = true;
      ticketController.abort();
      connectedAtRef.current = null;
      closeReasonRef.current = null;
      reconnectCountRef.current = 0;
      window.clearTimeout(connectTimer);
      clearReconnectTimer();
      clearStableConnectionTimer();
      socketRef.current?.close();
      socketRef.current = null;
      singleRowScrollRef.current = false;
    };
  }, [
    scroll, apiBase,
    includeSnapshot,
    manualReconnectNonce,
    onAuthExpired,
    setNextConnectionStatus,
    setNextTerminalStatus,
    terminalSessionId,
  ]);

  const handleUnavailableInput = useMemoizedFn(
    (socketReadyState: number | null): void => {
      setInputError("Terminal is reconnecting. Input was not sent.");
      if (socketReadyState === null || socketReadyState === WebSocket.CLOSED) {
        if (connectionStatusRef.current !== "connecting") {
          setNextConnectionStatus("connecting");
          setManualReconnectNonce((current) => current + 1);
        }
      }
    },
  );

  return {
    invalidateOutputRecovery: useMemoizedFn(() =>
      outputRecoveryRef.current?.invalidate(),
    ),
    connectionStatus,
    terminalStatus,
    exitCode,
    runtimeKind, ...scroll.connection,
    singleRowScrollRef,
    orderedResizeRef,
    reconnectAttempt,
    failureSince,
    lastCloseReason,
    error: inputError ?? error,
    notice,
    sendInput: useMemoizedFn((data: string) => {
      outboundSequenceRef.current += 1;
      const socket = socketRef.current;
      const browserOffline =
        typeof navigator !== "undefined" && navigator.onLine === false;
      logTerminalPerf("ws.send.input", {
        terminalSessionId,
        seq: outboundSequenceRef.current,
        socketReadyState: socket?.readyState ?? null,
        browserOffline,
        ...summarizeTerminalChunk(data),
      });
      if (browserOffline || !socket || socket.readyState !== WebSocket.OPEN) {
        handleUnavailableInput(socket?.readyState ?? null);
        return;
      }

      setInputError(null);
      sendMessage(socket, {
        type: "input",
        data,
      });
    }),
    sendResize: useMemoizedFn((cols: number, rows: number) => {
      const previous = pendingResizeRef.current;
      if (previous && (previous.cols !== cols || previous.rows !== rows))
        outputRecoveryRef.current?.invalidate();
      pendingResizeRef.current = { cols, rows };
      outboundSequenceRef.current += 1;
      logTerminalPerf("ws.send.resize", {
        terminalSessionId,
        seq: outboundSequenceRef.current,
        socketReadyState: socketRef.current?.readyState ?? null,
        cols,
        rows,
      });
      sendMessage(socketRef.current, {
        type: "resize",
        cols,
        rows,
      });
    }),
    sendSignal: useMemoizedFn((signal: "SIGINT" | "SIGTERM" | "SIGKILL") => {
      outboundSequenceRef.current += 1;
      logTerminalPerf("ws.send.signal", {
        terminalSessionId,
        seq: outboundSequenceRef.current,
        socketReadyState: socketRef.current?.readyState ?? null,
        signal,
      });
      sendMessage(socketRef.current, {
        type: "signal",
        signal,
      });
    }),
  };
}
