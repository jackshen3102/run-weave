import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import type { AuthService } from "../auth/service";
import { logger } from "../logging/index";
import type { TunnelAuthConfig } from "../server/tunnel-auth";
import type { TerminalSessionManager } from "../terminal/manager/manager";
import { TerminalOutputBatcher } from "../terminal/runtime/output-batcher";
import {
  logTerminalPerf,
  summarizeTerminalChunk,
} from "../terminal/runtime/perf-logging";
import type { PtyService } from "../terminal/runtime/pty-service";
import type { TerminalRuntimeRegistry } from "../terminal/runtime/registry";
import {
  ensureTerminalRuntime,
  isTmuxBackedSession,
} from "../terminal/runtime/launcher";
import { createTerminalRuntimeRecorder } from "../terminal/runtime/recorder";
import { createShellPromptTracker } from "../terminal/runtime/shell-integration";
import type { TmuxLifecycleCoordinator } from "../terminal/tmux/lifecycle-coordinator";
import type { TerminalStateService } from "../terminal/state/terminal-state-service";
import type { TmuxService } from "../terminal/tmux/service";
import type { TmuxOutputWatcher } from "../terminal/tmux/output-watcher";
import { createHeartbeatController } from "./heartbeat";
import { validateTerminalWebSocketHandshake } from "./terminal-handshake";
import {
  delay,
  resolveInitialSnapshot,
  resolveLiveScrollback,
  parseTerminalClientMessage,
  sendEvent,
  sendStatusEvent,
  shouldSendInitialSnapshot,
  shouldSettleInitialTmuxRepaint,
  TMUX_INITIAL_REPAINT_SETTLE_MS,
} from "./terminal-server-connection-helpers";
import { attachTerminalUpgradeHandler } from "./terminal-upgrade";
import type { HttpUpgradeRouter } from "../server/http-upgrade-router";
import {
  createTerminalInputHandler,
  type TerminalClientInputState,
} from "./terminal-input-handler";
import { logTerminalConnectionOpened } from "./terminal-connection-logging";
import { createTerminalMetadataSyncController } from "./terminal-metadata-sync";
import { createTerminalOutputRecovery } from "./terminal-output-recovery";
import { closeSlowTerminalSocket, registerTerminalSocketContext, closeTerminalForRecovery, closeTerminalForLifecycle } from "./terminal-server-connection-helpers";

const terminalWsLogger = logger.child({ component: "terminal-ws" });

export function attachTerminalWebSocketServer(
  upgradeRouter: HttpUpgradeRouter,
  terminalSessionManager: TerminalSessionManager,
  runtimeRegistry: TerminalRuntimeRegistry,
  authService: AuthService,
  ptyService?: PtyService,
  tmuxService?: TmuxService,
  options?: {
    tunnelAuthConfig?: TunnelAuthConfig | null;
    tmuxOutputWatcher?: TmuxOutputWatcher;
    tmuxLifecycleCoordinator?: TmuxLifecycleCoordinator;
    terminalStateService?: TerminalStateService;
  },
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  attachTerminalUpgradeHandler(upgradeRouter, wss, options?.tunnelAuthConfig);

  wss.on("connection", async (socket, request) => {
    const handshake = validateTerminalWebSocketHandshake({
      request,
      authService,
      terminalSessionManager,
    });
    if (!handshake.ok) {
      terminalWsLogger.warn("terminal-ws.handshake.rejected", {
        message: "Terminal websocket handshake rejected",
        reason: handshake.closeReason,
        ...handshake.logMeta,
      });
      sendEvent(socket, { type: "error", message: handshake.errorMessage });
      socket.close(1008, handshake.closeReason);
      return;
    }

    const { terminalSessionId } = handshake;
    registerTerminalSocketContext(socket, terminalSessionId);
    const connectedAt = Date.now();
    const session = terminalSessionManager.getSession(terminalSessionId);
    const params = new URL(request.url ?? "/", "http://localhost").searchParams;
    const requestedViewerId = params.get("resumeClientId");
    const viewerId = requestedViewerId && /^[a-zA-Z0-9_-]{16,128}$/.test(requestedViewerId)
      ? requestedViewerId : randomUUID();
    const runtimeId = session && isTmuxBackedSession(session)
      ? runtimeRegistry.displayRuntimeId(terminalSessionId, viewerId)
      : terminalSessionId;
    const sendInitialSnapshot = shouldSendInitialSnapshot(request);
    const settleInitialTmuxRepaint = shouldSettleInitialTmuxRepaint(
      session,
      tmuxService,
    );
    const pendingClientMessages: Array<{ data: string; isBinary: boolean }> =
      [];
    let handleClientMessage:
      | ((data: string, isBinary: boolean) => void)
      | null = null;
    let pendingClientBytes = 0;
    socket.on("message", (data, isBinary) => {
      const rawData = String(data);
      if (!handleClientMessage) {
        pendingClientBytes += Buffer.byteLength(rawData, "utf8");
        if (
          pendingClientBytes > 64 * 1024 ||
          pendingClientMessages.length >= 64
        ) {
          closeSlowTerminalSocket(
            socket,
            "Terminal initialization input limit",
          );
          return;
        }
        pendingClientMessages.push({ data: rawData, isBinary });
        return;
      }

      handleClientMessage(rawData, isBinary);
    });

    let runtime = session?.status === "exited" ? undefined : runtimeRegistry.getRuntime(runtimeId);
    if (
      runtime &&
      session &&
      isTmuxBackedSession(session) &&
      ptyService &&
      tmuxService &&
      runtimeRegistry.getAttachedClientCount(runtimeId) === 0 &&
      !runtimeRegistry.getOutputRecovery(runtimeId)
    ) {
      terminalWsLogger.info("terminal.tmux.attach-runtime.disposed", {
        message:
          "Disposed idle tmux runtime before attaching terminal websocket",
        terminalSessionId,
      });
      await runtimeRegistry.disposeRuntime(runtimeId);
      runtime = undefined;
    }
    if (!runtime && session?.status === "running" && ptyService) {
      try {
        const ensured = await ensureTerminalRuntime({
          session,
          displayRuntimeId: runtimeId,
          terminalSessionManager,
          runtimeRegistry,
          ptyService,
          tmuxService,
          tmuxOutputWatcher: options?.tmuxOutputWatcher,
        });
        runtime = ensured.runtime;
        if (ensured.warning) {
          sendEvent(socket, {
            type: "notice",
            message: ensured.warning,
          });
        }
      } catch (error) {
        terminalWsLogger.error("terminal.runtime.recreate.failed", {
          message: "Failed to recreate terminal runtime",
          terminalSessionId,
          error,
        });
        if (terminalSessionManager.getSession(terminalSessionId)?.status !== "exited") {
          sendEvent(socket, {
            type: "error",
            message: `Failed to recreate terminal runtime: ${String(error)}`,
          });
          socket.close(1011, "Failed to recreate terminal runtime");
          return;
        }
      }
    }
    if (!runtime) {
      const archived = terminalSessionManager.getSession(terminalSessionId);
      if (archived?.status === "exited") {
        // Exited terminals remain readable without creating a replacement PTY.
        handleClientMessage = (data) => {
          if (parseTerminalClientMessage(data)?.type === "request-status") {
            sendStatusEvent(socket, "exited", archived.exitCode);
          }
        };
        pendingClientMessages.length = 0;
        sendEvent(socket, { type: "connected", terminalSessionId, runtimeKind: archived.runtimeKind });
        if (sendInitialSnapshot) {
          sendEvent(socket, {
            type: "snapshot",
            data: await resolveLiveScrollback(terminalSessionManager, terminalSessionId, archived.scrollback),
            modes: { bracketedPasteMode: false },
          });
        }
        sendStatusEvent(socket, "exited", archived.exitCode);
        const heartbeat = createHeartbeatController(socket, { heartbeatTimer: null, isAlive: true });
        socket.on("pong", heartbeat.markAlive);
        socket.on("close", heartbeat.stop);
        socket.on("error", heartbeat.stop);
        socket.on("terminal-output-stopped", heartbeat.stop);
        if (socket.readyState === 1) heartbeat.start();
        return;
      }
      terminalWsLogger.error("terminal.runtime.missing", {
        message: "Terminal runtime not found",
        terminalSessionId,
        sessionStatus: session?.status ?? null,
      });
      sendEvent(socket, {
        type: "error",
        message: "Terminal runtime not found",
      });
      socket.close(1011, "Terminal runtime not found");
      return;
    }
    const activeRuntime = runtime;
    if (socket.readyState !== 1) {
      if (session && isTmuxBackedSession(session))
        runtimeRegistry.retainIdleRuntime(runtimeId);
      return;
    }
    const initialSize = new URL(request.url ?? "/", "http://localhost")
      .searchParams;
    const cols = Number(initialSize.get("cols"));
    const rows = Number(initialSize.get("rows"));
    if (
      runtimeRegistry.getOutputRecovery(runtimeId) &&
      Number.isInteger(cols) &&
      Number.isInteger(rows) &&
      cols >= 2 &&
      cols <= 500 &&
      rows >= 1 &&
      rows <= 200
    ) {
      try {
        activeRuntime.resize(cols, rows);
      } catch {
        closeSlowTerminalSocket(socket, "Terminal initial resize failed");
        runtimeRegistry.retainIdleRuntime(runtimeId);
        return;
      }
    }

    if (!session || !isTmuxBackedSession(session)) {
      runtimeRegistry.ensureRecorder(
        terminalSessionId,
        createTerminalRuntimeRecorder(
          terminalSessionManager,
          terminalSessionId,
        ),
      );
    }

    const clientId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const heartbeatState = {
      heartbeatTimer: null as NodeJS.Timeout | null,
      isAlive: true,
    };
    const correlationId = (name: string) => {
      const value = request.headers[name];
      return typeof value === "string" && /^[a-zA-Z0-9:_-]{1,160}$/.test(value)
        ? value
        : undefined;
    };
    const correlation = {
      connectionId: correlationId("x-connection-id"),
      attemptId: correlationId("x-connection-attempt-id"),
    };
    const heartbeat = createHeartbeatController(socket, heartbeatState, () => {
      terminalWsLogger.warn("terminal-ws.heartbeat.timeout", {
        ...correlation,
        clientId,
        terminalSessionId,
        durationMs: Date.now() - connectedAt,
      });
    });
    terminalWsLogger.info("terminal-ws.connected", {
      ...correlation,
      clientId,
      terminalSessionId,
      runtimeId,
      cols: Number.isInteger(cols) ? cols : undefined,
      rows: Number.isInteger(rows) ? rows : undefined,
    });
    const inputState: TerminalClientInputState = {
      lastInputAt: null,
      sequence: 0,
    };
    let runtimeOutputSequence = 0;
    let flushedOutputSequence = 0;
    const outputBatcher = new TerminalOutputBatcher((output, range) => {
      flushedOutputSequence += 1;
      logTerminalPerf("terminal.ws.output.flush", () => ({
        terminalSessionId,
        clientId,
        seq: flushedOutputSequence,
        sinceLastInputMs:
          inputState.lastInputAt === null
            ? null
            : Date.now() - inputState.lastInputAt,
        ...summarizeTerminalChunk(output),
      }));
      sendEvent(socket, { type: "output", data: output, range });
    }, `${terminalSessionId}/${clientId}`);
    const outputRecovery = createTerminalOutputRecovery({
      request,
      socket,
      registry: runtimeRegistry,
      terminalSessionId,
      batcher: outputBatcher,
      runtimeId,
      includeSnapshot: sendInitialSnapshot,
    });
    let snapshotDelivered = false;
    let pendingInitialOutput = "";
    const shellPromptTracker = createShellPromptTracker({
      cwd: session?.cwd ?? null,
      activeCommand: session?.activeCommand ?? null,
    });
    const metadataSync = createTerminalMetadataSyncController({
      session,
      socket,
      terminalSessionId,
      terminalSessionManager,
      terminalStateService: options?.terminalStateService,
      tmuxService,
    });

    logTerminalConnectionOpened({
      terminalSessionId,
      clientId,
      runtimeExists: Boolean(runtime),
      sessionStatus: session?.status ?? null,
      runtimeKind: session && isTmuxBackedSession(session) ? "tmux" : "pty",
    });
    const releaseTmuxLifecycleClient =
      session && isTmuxBackedSession(session)
        ? options?.tmuxLifecycleCoordinator?.registerAttachedClient(
            terminalSessionId,
          )
        : undefined;
    runtimeRegistry.attachClient(runtimeId, clientId);
    let unsubscribe = () => undefined as void;
    let cleanedUp = false;
    const cleanupConnection = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      handleClientMessage = () => undefined;
      pendingClientMessages.length = 0;
      heartbeat.stop();
      unsubscribe();
      outputRecovery?.dispose();
      outputBatcher.dispose();
      releaseTmuxLifecycleClient?.();
      metadataSync.clearTmuxPaneMetadataSync();
      // An old attach's delayed close must not affect its replacement runtime.
      if (runtimeRegistry.getRuntime(runtimeId) !== activeRuntime)
        return;
      runtimeRegistry.detachClient(runtimeId, clientId);
      if (session && isTmuxBackedSession(session))
        runtimeRegistry.retainIdleRuntime(runtimeId);
    };
    socket.on("terminal-output-stopped", cleanupConnection);
    socket.on("error", cleanupConnection);
    socket.on("close", (code, reason) => {
      terminalWsLogger.info("terminal-ws.closed", {
        ...correlation,
        message: "Terminal websocket closed",
        terminalSessionId,
        clientId,
        code,
        reason: String(reason),
        durationMs: Date.now() - connectedAt,
      });
      cleanupConnection();
    });
    socket.on("pong", () => heartbeat.markAlive());
    unsubscribe = runtimeRegistry.subscribe(runtimeId, {
      onRestart: () => closeTerminalForLifecycle(socket, outputBatcher, "restart"),
      onSessionClosing: () => closeTerminalForLifecycle(socket, outputBatcher, "delete"),
      onOutputFrame: (frame) => outputRecovery?.onFrame(frame),
      onResize: (cols, rows) => outputRecovery?.onResize(cols, rows),
      onRecoveryError: failure => closeTerminalForRecovery(socket, failure),
      onData(data) {
        runtimeOutputSequence += 1;
        logTerminalPerf("terminal.runtime.output", () => ({
          terminalSessionId,
          clientId,
          seq: runtimeOutputSequence,
          snapshotDelivered,
          sinceLastInputMs:
            inputState.lastInputAt === null
              ? null
              : Date.now() - inputState.lastInputAt,
          ...summarizeTerminalChunk(data),
        }));
        const metadata = shellPromptTracker.consume(data);
        metadataSync.setShellPromptCommandActive(
          Boolean(metadata.activeCommand),
        );

        if (metadata.metadataChanged && metadata.cwd) {
          void metadataSync
            .publishMetadata(
              {
                cwd: metadata.cwd,
                activeCommand: metadata.activeCommand,
              },
              { forceSend: true },
            )
            .catch((error: unknown) => {
              terminalWsLogger.error("terminal.tmux.metadata-sync.failed", {
                message: "Terminal metadata update failed",
                terminalSessionId,
                error,
              });
            });
        }
        metadataSync.scheduleTmuxPaneMetadataSync();

        if (outputRecovery || !metadata.output) {
          return;
        }

        if (!snapshotDelivered) {
          logTerminalPerf("terminal.runtime.output.buffered-before-snapshot", () => ({
            terminalSessionId,
            clientId,
            seq: runtimeOutputSequence,
            ...summarizeTerminalChunk(metadata.output),
          }));
          pendingInitialOutput += metadata.output;
          if (Buffer.byteLength(pendingInitialOutput, "utf8") > 512 * 1024) {
            pendingInitialOutput = "";
            closeSlowTerminalSocket(socket, "Terminal initial output queue exceeded", { trigger: "initial-output-limit", limitBytes: 512 * 1024 });
          }
          return;
        }

        logTerminalPerf("terminal.runtime.output.to-batcher", () => ({
          terminalSessionId,
          clientId,
          seq: runtimeOutputSequence,
          ...summarizeTerminalChunk(metadata.output),
        }));
        outputBatcher.push(metadata.output);
      },
      onExit(event) {
        outputBatcher.flush();
        if (
          session &&
          isTmuxBackedSession(session) &&
          ptyService &&
          tmuxService
        ) {
          void (async () => {
            const recover = async (): Promise<void> => {
              await runtimeRegistry.disposeRuntime(runtimeId);
              const ensured = await ensureTerminalRuntime({
                session,
                displayRuntimeId: runtimeId,
                terminalSessionManager,
                runtimeRegistry,
                ptyService,
                tmuxService,
                tmuxOutputWatcher: options?.tmuxOutputWatcher,
              });
              if (ensured.warning) {
                sendEvent(socket, {
                  type: "notice",
                  message: ensured.warning,
                });
              }
              runtimeRegistry.retainIdleRuntime(runtimeId);
              sendStatusEvent(socket, "running");
              socket.close(1012, "Terminal tmux attach reattached");
            };
            try {
              if (options?.tmuxLifecycleCoordinator) {
                await options.tmuxLifecycleCoordinator.runRecovery(
                  terminalSessionId,
                  recover,
                );
              } else {
                await recover();
              }
            } catch (error) {
              terminalWsLogger.error("terminal.runtime.recreate.failed", {
                message: "Failed to recover tmux terminal runtime",
                terminalSessionId,
                error,
              });
              sendEvent(socket, {
                type: "error",
                message: `Failed to recover tmux terminal runtime: ${String(error)}`,
              });
              socket.close(1011, "Failed to recover tmux terminal runtime");
            }
          })();
          return;
        }
        terminalSessionManager.markExited(terminalSessionId, event.exitCode);
        const exitedSession =
          terminalSessionManager.getSession(terminalSessionId);
        if (exitedSession) {
          terminalSessionManager.stateCoordinator?.syncSessionFromMetadata(
            terminalSessionId,
            exitedSession,
            "exit",
          );
        }
        sendStatusEvent(socket, "exited", event.exitCode);
        sendEvent(socket, {
          type: "exit",
          exitCode: event.exitCode,
        });
      },
    });

    if (outputRecovery) {
      await outputRecovery.start();
      if (cleanedUp || socket.readyState !== 1) return;
      snapshotDelivered = true;
      if (session) sendStatusEvent(socket, session.status, session.exitCode);
    } else {
      sendEvent(socket, {
        type: "connected",
        terminalSessionId,
        runtimeKind: session && isTmuxBackedSession(session) ? "tmux" : "pty",
        tmuxScrollMode: session && isTmuxBackedSession(session) ? "single-row" : undefined,
        scrollInput: session && isTmuxBackedSession(session) ? "normalized-v1" : undefined,
        supportsExitCopyModeOnInput: session && isTmuxBackedSession(session) ? true : undefined,
      });
      if (session) {
        if (sendInitialSnapshot) {
          if (settleInitialTmuxRepaint) {
            await delay(TMUX_INITIAL_REPAINT_SETTLE_MS);
          }
          sendEvent(socket, {
            type: "snapshot",
            data: await resolveInitialSnapshot(
              terminalSessionManager,
              runtimeRegistry,
              terminalSessionId,
              session.scrollback,
              tmuxService,
            ),
            modes: {
              bracketedPasteMode:
                runtimeRegistry.getBracketedPasteMode(runtimeId),
            },
          });
        }
        snapshotDelivered = true;
        sendStatusEvent(socket, session.status, session.exitCode);
      } else {
        sendEvent(socket, {
          type: "snapshot",
          data: "",
          modes: {
            bracketedPasteMode: null,
          },
        });
        snapshotDelivered = true;
      }
      if (settleInitialTmuxRepaint) {
        pendingInitialOutput = "";
      }
      if (pendingInitialOutput) {
        outputBatcher.push(pendingInitialOutput);
        pendingInitialOutput = "";
      }
    }
    if (cleanedUp || socket.readyState !== 1) return;
    heartbeat.start();

    handleClientMessage = createTerminalInputHandler({
      tmuxService,
      clientId,
      inputState,
      outputBatcher,
      runtime: activeRuntime,
      scheduleMetadataSync: () => metadataSync.scheduleTmuxPaneMetadataSync(),
      socket,
      terminalSessionId,
      terminalSessionManager,
      terminalStateService: options?.terminalStateService,
    });
    for (const pendingMessage of pendingClientMessages.splice(0)) {
      handleClientMessage(pendingMessage.data, pendingMessage.isBinary);
    }
    void metadataSync.syncTmuxPaneMetadata().catch(() => undefined);
  });

  return wss;
}
