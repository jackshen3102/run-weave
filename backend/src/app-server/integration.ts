import { syncPtyHostUpstreams } from "../terminal/runtime/pty-host-client";
import { settingText } from "@runweave/config-node";
import path from "node:path";
import {
  discoverAppServer,
  getAppServerStatus,
} from "@runweave/config-node/app-server/discovery";
import type { AppServerConnectionInfo } from "@runweave/shared/app-server/types";
import { logger } from "../logging/index";
import { resolveStoragePaths } from "../utils/path";
import type { RuntimeServices } from "../bootstrap/runtime-services";
import type { AppServerIntegrationStatus } from "../runtime-status/provider";
import { AppServerClient } from "./client";
import { AppServerEventConsumer } from "./event-consumer";
import { AppServerEventCursorStore } from "./event-cursor-store";
import { handleAgentCompletionEvent } from "./handlers/agent-completion";
import { handleAgentHookEvent } from "./handlers/agent-hook";
import { handleAgentLifecycleEvent } from "./handlers/agent-lifecycle";
import { isEventOwnedByThisBackend } from "./ownership";
import { startAppServerRuntimeStatusSource } from "./runtime-status-source";
import { StartingPanelStateReconciler } from "./starting-panel-reconciler";
import { CodexRunningRolloutReconciler } from "./codex-running-rollout-reconciler";
import { syncExistingTmuxSessionEnvironments } from "../terminal/tmux/session-environment-sync";

const APP_SERVER_AGENT_EVENT_CONSUMER_ID = "backend:agent-events";

const DISCOVERY_INTERVAL_MS = 5_000;

export async function initializeAppServerEventIntegration(
  services: RuntimeServices,
  backendBaseUrl: string,
): Promise<void> {
  const runtime = services.runtimeStatus;
  if (runtime.appServerIntegrationHandle) return;
  if (settingText("appServer.discovery")?.trim() === "disabled") {
    runtime.appServerIntegration = {
      state: "disabled",
      summary: "App Server 集成已主动禁用",
      observedAt: Date.now(),
    };
    return;
  }

  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<void> | null = null;
  let stopping: Promise<void> | null = null;
  let connection: AppServerConnectionInfo | null = null;
  let terminalsNeedConnection = false;
  // Published Hook credentials must not become explicit discovery overrides:
  // a restarted local App Server can change its port or token.
  const discoveryEnv = { ...process.env };
  const abort = new AbortController();
  const panelReconciler = new StartingPanelStateReconciler(services);
  const codexRolloutReconciler = new CodexRunningRolloutReconciler(services);

  const syncTerminalConnection = async (): Promise<void> => {
    if (stopped) return;
    try {
      // A maintained Host may have changed while this App Server stayed connected.
      if (connection) await syncPtyHostUpstreams({ backendUrl: backendBaseUrl, backendToken: process.env.RUNWEAVE_HOOK_TOKEN ?? "",
        appServerUrl: connection.baseUrl, appServerToken: connection.token });
      if (!terminalsNeedConnection) return;
      // Startup recovery may still be writing the previous launch environment.
      await services.terminalEnvironmentSync;
      if (stopped) return;
      const failures = await syncExistingTmuxSessionEnvironments(
        services.terminalSessionManager,
        services.tmuxService,
      );
      terminalsNeedConnection = failures.length > 0;
      for (const failure of failures)
        logger.warn("terminal.tmux.app-server-environment-sync.failed", {
          terminalSessionId: failure.terminalSessionId,
          message: "App Server connection refresh failed; the next integration cycle will retry",
        });
    } catch {
      // A tmux refresh failure must not disconnect the working event consumer.
      logger.warn("terminal.tmux.app-server-environment-sync.failed", {
        message: "App Server connection refresh failed; the next integration cycle will retry",
      });
    }
  };
  const stopConsumers = async (): Promise<void> => {
    await runtime.appServerSource?.stop();
    runtime.appServerSource = null;
    await runtime.eventConsumer?.stop();
    runtime.eventConsumer = null;
    connection = null;
  };
  const unavailable = (status: AppServerIntegrationStatus): void => {
    if (runtime.appServerIntegration.summary === status.summary) return;
    runtime.appServerIntegration = status;
    logger.info("backend.app-server.unavailable", {
      component: "app-server",
      message: status.summary,
    });
  };
  const reconcile = async (): Promise<void> => {
    // Always run local authoritative Codex rollout reconciliation for running
    // panels whose Stop hook was lost, even if App Server is temporarily offline.
    await codexRolloutReconciler.poll(abort.signal);
    // A connected stream needs no discovery polling. A disconnected stream
    // retains its cursor while we look for a replacement singleton address.
    if (runtime.eventConsumer?.getStatusSnapshot().state === "connected") {
      await syncTerminalConnection();
      if (connection)
        await panelReconciler.poll(
          new AppServerClient(connection),
          abort.signal,
        );
      return;
    }
    try {
      const next = await discoverAppServer({ env: discoveryEnv });
      if (stopped) return;
      if (!next) {
        if (!runtime.eventConsumer) {
          const status = await describeUnavailableAppServer(discoveryEnv);
          if (!stopped) unavailable(status);
        }
        return;
      }
      if (
        connection?.baseUrl === next.baseUrl &&
        connection.token === next.token
      )
        return;
      await stopConsumers();
      if (stopped) return;
      await connectAppServerEventIntegration(
        services,
        backendBaseUrl,
        next,
        AbortSignal.any([abort.signal, AbortSignal.timeout(5_000)]),
      );
      connection = next;
      // Hooks use only the owning Backend's verified launch context. Publish
      // discovery results for new terminals, then refresh already-running panes.
      Object.assign(process.env, {
        RUNWEAVE_APP_SERVER_URL: next.baseUrl,
        RUNWEAVE_APP_SERVER_TOKEN: next.token,
      });
      terminalsNeedConnection = true;
      await syncTerminalConnection();
    } catch (error) {
      await stopConsumers();
      if (stopped) return;
      unavailable({
        state: "unhealthy",
        summary:
          "App Server 事件集成初始化失败，正在自动重试；终端状态同步和完成事件补偿暂不可用",
        observedAt: Date.now(),
      });
      logger.warn("backend.app-server.integration.failed", {
        component: "app-server",
        message: "App Server integration failed; discovery will retry",
        error,
      });
    }
  };
  const run = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    inFlight ??= reconcile().finally(() => {
      inFlight = null;
      if (!stopped) {
        timer = setTimeout(() => void run(), DISCOVERY_INTERVAL_MS);
        timer.unref();
      }
    });
    return inFlight;
  };
  // Register the owner before the first await so startup rollback also drains it.
  runtime.appServerIntegrationHandle = {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      abort.abort();
      stopping ??= (async () => {
        await inFlight;
        await stopConsumers();
      })();
      return stopping;
    },
  };
  await run();
}

async function connectAppServerEventIntegration(
  services: RuntimeServices,
  backendBaseUrl: string,
  connection: AppServerConnectionInfo,
  signal: AbortSignal,
): Promise<void> {
  const client = new AppServerClient(connection);
  const storagePaths = resolveStoragePaths();
  const backendInstanceId = `backend:${process.pid}:${backendBaseUrl}`;
  const startedEvent = await client.postEvent(
    {
      kind: "backend.started",
      source: {
        app: "backend",
        instanceId: backendInstanceId,
        pid: process.pid,
      },
      dedupeKey: `backend.started:${backendInstanceId}`,
      payload: {
        baseUrl: backendBaseUrl,
      },
    },
    signal,
  );
  if (!startedEvent)
    throw new Error("App Server rejected backend registration");

  const cursorStore = new AppServerEventCursorStore(
    path.join(
      path.dirname(storagePaths.terminalSessionStoreFile),
      "app-server-event-cursors.json",
    ),
  );
  const consumer = new AppServerEventConsumer({
    client,
    cursorStore,
    consumerId: APP_SERVER_AGENT_EVENT_CONSUMER_ID,
    kinds: ["agent.hook", "agent.completion", "agent.lifecycle.observed"],
    isRelevant: (event) =>
      isEventOwnedByThisBackend(event, services.terminalSessionManager) &&
      event.source.instanceId !== backendInstanceId,
    handler: async (event) => {
      if (event.kind === "agent.hook") {
        await handleAgentHookEvent(event, {
          terminalSessionManager: services.terminalSessionManager,
          terminalStateService: services.terminalStateService,
        });
        await services.taskSupervisionService.observeEvent(event);
        return;
      }
      if (event.kind === "agent.lifecycle.observed") {
        await handleAgentLifecycleEvent(event, {
          terminalSessionManager: services.terminalSessionManager,
          terminalStateService: services.terminalStateService,
          activity: services.terminalActivity,
        });
        await services.taskSupervisionService.observeEvent(event);
        return;
      }
      if (event.kind === "agent.completion") {
        await handleAgentCompletionEvent(event, {
          terminalSessionManager: services.terminalSessionManager,
          terminalStateService: services.terminalStateService,
        });
        await services.taskSupervisionService.observeEvent(event);
      }
    },
  });
  services.runtimeStatus.eventConsumer = consumer;
  await consumer.start();
  services.runtimeStatus.appServerSource = startAppServerRuntimeStatusSource(
    client,
    services.runtimeStatus.registry,
  );

  logger.info("backend.app-server.connected", {
    component: "app-server",
    message: "Backend connected to Runweave app-server event center",
    consumerId: APP_SERVER_AGENT_EVENT_CONSUMER_ID,
  });
}

async function describeUnavailableAppServer(env: NodeJS.ProcessEnv): Promise<AppServerIntegrationStatus> {
  let configured = Boolean(
    env.RUNWEAVE_APP_SERVER_URL?.trim() ||
    env.RUNWEAVE_APP_SERVER_TOKEN?.trim(),
  );
  if (settingText("appServer.discovery")?.trim() !== "explicit") {
    const status = await getAppServerStatus({ env });
    configured ||= Boolean(
      status.lock || status.hasToken || status.currentRuntime,
    );
  }
  return {
    state: configured ? "unhealthy" : "disabled",
    summary: configured
      ? "App Server 暂时无法连接，正在自动重试；终端状态同步和完成事件补偿暂不可用"
      : "App Server 集成未启用，不检查健康状态",
    observedAt: Date.now(),
  };
}
