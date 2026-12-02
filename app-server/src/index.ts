import { AnalysisEvidenceReader } from "./agents/analysis-evidence-reader.js";
import path from "node:path";
import { SupervisionConversationReader } from "./agents/supervision-reader.js";
import { ConversationReader } from "./agents/conversation-reader.js";
import { CodexConversationReader } from "./codex/conversation-reader.js";
import { AgyConversationReader } from "./agy/conversation-reader.js";
import { AgySessionReader } from "./agy/session-reader.js";
import { ClaudeConversationReader } from "./claude/conversation-reader.js";
import { ClaudeSessionReader } from "./claude/session-reader.js";
import { configuration, acquireConfigurationOwner, ConfigurationError } from "@runweave/config-node";
import { settingText } from "@runweave/config-node";
import { PiSessionReader } from "./pi/session-reader.js";
import { ThreadPreviewReader } from "./agents/thread-previews.js";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import type { WebSocketServer } from "ws";
import { resolveAppServerConfig } from "./config.js";
import { loadOrCreateToken } from "./auth.js";
import { AppServerCloudSyncSim } from "./cloud-sync-sim.js";
import { AgyQuotaService } from "./agy/quota.js";
import { CodexQuotaService } from "./codex/quota.js";
import { CodexAppServerClient } from "./codex/client.js";
import { CodexRolloutLifecycleReader } from "./codex/lifecycle-reader.js";
import {
  AgentThreadStatusReconciler,
  parseOptionalPositiveInteger,
} from "./state/reconciler.js";
import { AppServerEventCenter } from "./events/center.js";
import { AppServerEventStore } from "./events/store.js";
import { createHttpApp } from "./server/http.js";
import { AppServerStateProjector } from "./state/projector.js";
import { AppServerStateStore } from "./state/store.js";
import { TraeThreadLifecycleReader } from "./trae/lifecycle-reader.js";
import { TraeConversationReader } from "./trae/conversation-reader.js";
import {
  acquireSingletonLock,
  preflightSingleton,
  releaseLock,
  type AppServerLock,
} from "./singleton.js";
import { attachEventStreamWebSocketServer } from "./server/websocket.js";
import { createAppServerRuntimeStatusReport } from "./runtime-status.js";

export async function startAppServer(prepareRuntime?: () => void): Promise<void> {
  let config = resolveAppServerConfig();
  const owner = acquireConfigurationOwner(configuration().context, "app-server");
  process.once("exit", () => owner.release());
  const serviceInstanceId =
    config.serviceInstanceId ?? `app-server:${randomUUID()}`;
  await mkdir(config.stateDir, { recursive: true });

  const preflight = await preflightSingleton(config.lockPath);
  if (preflight.status === "owned") {
    logInfo("Runweave app-server already running", {
      phase: "preflight",
      ...buildLockLogFields(preflight.lock),
    });
    owner.release();
    return;
  }

  // Standalone Server may activate its release only while this process owns
  // the instance. Keep that ownership through activation and service startup.
  prepareRuntime?.();
  config = resolveAppServerConfig();
  configuration().register("agents.agy", () => {});

  const token = await loadOrCreateToken(config.tokenPath);
  const store = new AppServerEventStore(config.eventLogPath);
  await store.initialize();
  const stateStore = new AppServerStateStore(config.threadStatePath);
  await stateStore.initialize();
  stateStore.clear();
  const stateProjector = new AppServerStateProjector(stateStore);
  for (const event of store.listAll()) {
    stateProjector.project(event);
  }
  await stateStore.persist();
  const sourceInstanceId = serviceInstanceId;
  const cloudSync = new AppServerCloudSyncSim({
    syncDir: config.cloudSyncDir,
    stateDir: config.stateDir,
    instanceId: sourceInstanceId,
    version: config.version,
  });
  await cloudSync.initialize();
  await cloudSync.sync({
    events: store.listAll(),
    ...stateStore.getSnapshot(),
    threadChanges: [],
  });
  const eventCenter = new AppServerEventCenter(store, {
    sourceInstanceId,
    stateStore,
    stateProjector,
    cloudSync,
  });
  const traeLifecycleReader = new TraeThreadLifecycleReader();
  const piSessionReader = new PiSessionReader();
  const codexAppServerClient = new CodexAppServerClient();
  const codexRolloutLifecycleReader = new CodexRolloutLifecycleReader();
  let claudeConversationReader: ClaudeConversationReader | undefined;
  try {
    claudeConversationReader = new ClaudeConversationReader(new ClaudeSessionReader());
  } catch (error) {
    // Invalid saved domains remain fatal; an unusable native environment reference
    // disables only the optional reader, without choosing another user's directory.
    if (!(error instanceof ConfigurationError) || error.code !== "CONFIG_FIELD_VALUE_INVALID") throw error;
    logInfo("Claude conversation reader unavailable", { reason: "configuration_invalid" });
  }
  let agyConversationReader: AgyConversationReader | undefined;
  try {
    agyConversationReader = new AgyConversationReader(new AgySessionReader());
  } catch (error) {
    if (!(error instanceof ConfigurationError) || error.code !== "CONFIG_FIELD_VALUE_INVALID") throw error;
    logInfo("AGY conversation reader unavailable", { reason: "configuration_invalid" });
  }
  const threadPreviews = new ThreadPreviewReader(
    codexRolloutLifecycleReader, traeLifecycleReader, claudeConversationReader, agyConversationReader,
  );
  const conversations = new ConversationReader(new CodexConversationReader(codexRolloutLifecycleReader), piSessionReader, new TraeConversationReader(traeLifecycleReader), new SupervisionConversationReader(codexRolloutLifecycleReader, path.join(config.stateDir, "supervision-cache")), new AnalysisEvidenceReader(codexRolloutLifecycleReader), claudeConversationReader, agyConversationReader);
  const agentThreadStatusReconciler = new AgentThreadStatusReconciler({
    eventCenter,
    sourceInstanceId,
    codexStatusReader: codexAppServerClient,
    codexRolloutLifecycleReader,
    traeLifecycleReader,
    piSessionReader,
    startDelayMs: parseOptionalPositiveInteger(
      settingText("appServer.threadStatusStartDelayMs") ??
        settingText("appServer.codexStatusStartDelayMs"),
    ),
    intervalMs: parseOptionalPositiveInteger(
      settingText("appServer.threadStatusIntervalMs") ??
        settingText("appServer.codexStatusIntervalMs"),
    ),
  });
  const app = createHttpApp({
    eventCenter,
    token,
    version: config.version,
    serviceInstanceId,
    devSessionId: config.devSessionId,
    sourceRevision: config.sourceRevision,
    traeLifecycleReader,
    piSessionReader,
    codexThreadDetailReader: codexAppServerClient,
    codexQuota: new CodexQuotaService(codexAppServerClient),
    agyQuota: new AgyQuotaService(),
    agyConversationReader,
    threadPreviews,
    conversations,
    claudeConversationReader,
    getRuntimeStatusReport: () =>
      createAppServerRuntimeStatusReport({
        eventCenter,
        reconciler: agentThreadStatusReconciler,
        serviceInstanceId,
        version: config.version,
        sourceRevision: config.sourceRevision,
        releaseId: config.releaseId,
      }),
  });
  const server = http.createServer(app);
  const eventStreamServer = attachEventStreamWebSocketServer({
    server,
    eventCenter,
    token,
  });

  const port = await listen(server, config.requestedPort, config.host);
  const lock: AppServerLock = {
    pid: process.pid,
    host: config.host,
    port,
    startedAt: new Date().toISOString(),
    version: config.version,
    source: config.source,
    releaseId: config.releaseId,
    entry: config.entry,
    runtimeRoot: config.runtimeRoot,
    serviceInstanceId,
    ...(config.devSessionId ? { devSessionId: config.devSessionId } : {}),
    ...(config.sourceRevision ? { sourceRevision: config.sourceRevision } : {}),
  };
  const acquire = await acquireSingletonLock(config.lockPath, lock);
  if (acquire.status === "owned") {
    await closeServer(server);
    logInfo("Runweave app-server already running", {
      phase: "acquire",
      attemptedPort: port,
      ...buildLockLogFields(acquire.lock),
    });
    return;
  }
  logInfo("Runweave app-server listening", {
    phase: "listening",
    requestedPort: config.requestedPort,
    ...buildLockLogFields(lock),
    stateDir: config.stateDir,
    eventLogPath: config.eventLogPath,
    threadStatePath: config.threadStatePath,
    cloudSyncDir: config.cloudSyncDir,
  });
  agentThreadStatusReconciler.start();

  attachShutdownHandlers(
    server,
    eventStreamServer,
    config.lockPath,
    agentThreadStatusReconciler,
    threadPreviews,
  );
}

function listen(
  server: http.Server,
  port: number,
  host: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to resolve app-server listen address"));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function closeEventStreamServer(wss: WebSocketServer): Promise<void> {
  for (const client of wss.clients) {
    client.close();
  }
  return new Promise((resolve) => {
    const forceClose = setTimeout(() => {
      for (const client of wss.clients) {
        client.terminate();
      }
    }, 1000);
    wss.close(() => {
      clearTimeout(forceClose);
      resolve();
    });
  });
}

function attachShutdownHandlers(
  server: http.Server,
  eventStreamServer: WebSocketServer,
  lockPath: string,
  agentThreadStatusReconciler: AgentThreadStatusReconciler,
  threadPreviews: ThreadPreviewReader,
): void {
  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await agentThreadStatusReconciler.stop();
    await threadPreviews.stop();
    await closeEventStreamServer(eventStreamServer);
    await closeServer(server);
    await releaseLock(lockPath);
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });
}

function buildLockLogFields(lock: AppServerLock): Record<string, unknown> {
  return {
    pid: lock.pid,
    baseUrl: `http://${lock.host}:${lock.port}`,
    host: lock.host,
    port: lock.port,
    startedAt: lock.startedAt,
    version: lock.version,
    source: lock.source,
    releaseId: lock.releaseId,
    entry: lock.entry,
    runtimeRoot: lock.runtimeRoot,
    serviceInstanceId: lock.serviceInstanceId,
    devSessionId: lock.devSessionId,
    sourceRevision: lock.sourceRevision,
  };
}

function logInfo(message: string, fields: Record<string, unknown>): void {
  console.log(formatLogEntry("info", message, fields));
}

function logError(message: string, fields: Record<string, unknown>): void {
  console.error(formatLogEntry("error", message, fields));
}

function formatLogEntry(
  level: "info" | "error",
  message: string,
  fields: Record<string, unknown>,
): string {
  return JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    service: "runweave-app-server",
    message,
    ...fields,
  });
}

function serializeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      errorName: error.name,
      errorMessage: error.message,
      stack: error.stack,
    };
  }
  return {
    error: String(error),
  };
}

// Source ESM starts directly; the bundled CJS entry can also be bootstrapped by
// Standalone Server, which supplies release activation after ownership checks.
if (typeof require === "undefined" || require.main === module) {
  void startAppServer().catch((error: unknown) => {
    logError("Runweave app-server failed", serializeError(error));
    process.exitCode = 1;
  });
}
