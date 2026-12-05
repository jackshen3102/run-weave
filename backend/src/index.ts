import { createSessionSearchRouter } from "./routes/session-search";
import { createQualityWorkflowRouter, installQualityWorkflowBodyParsers } from "./routes/diagnostics/quality-workflow";
import { createScreenRecordingAnalysisRouter } from "./routes/screen-recording-analysis";
import { createScreenRecordingRouter } from "./routes/screen-recording";
import { createServerManagementRouter } from "./routes/server-management";
import { createSideChatRouter } from "./routes/side-chat";
import { createVideoPreviewRouter } from "./routes/terminal/preview/video";
import { createFeishuRouter } from "./routes/feishu";
import { registerConnectionRoutes } from "./routes/connection-identity";
import { createResourceMonitorRouter } from "./routes/resource-monitor";
import { createDesktopLocalBrowserRouter, createLocalBrowserCapabilitiesRouter } from "./routes/browser-local";
import { registerTerminalTaskRoutes } from "./routes/registration/task-routes";
import { initializeBackendConfiguration } from "./bootstrap/configuration";
import { createConfigurationRouter } from "./routes/configuration";
import { settingText } from "@runweave/config-node";
import { createKnowledgeInboxRouter } from "./routes/knowledge-inbox";
import { attachLocalBrowserWebSocketServer } from "./ws/browser-local-server";
import { createExperienceRouter } from "./routes/experience";
import { createTerminalSnapshotShareRouter } from "./routes/terminal/snapshot-share";
import { createAgyQuotaRouter } from "./routes/agy-quota";
import { createCodexQuotaRouter } from "./routes/codex-quota";
import { createDeviceNotificationsRouter } from "./routes/device-notifications";
import { createDeviceStatusRouter } from "./routes/device-status";
import { createMobileLoginRouter } from "./routes/mobile-login";
import http from "node:http";
import { existsSync } from "node:fs";
import path from "node:path";
import express from "express";
import { ResourceScope } from "./bootstrap/resource-scope";
import { TransportRuntime } from "./server/transport-runtime";
import { createRequireAuth } from "./auth/middleware";
import { initializeAppServerEventIntegration } from "./app-server/integration";
import { diagnosticLogRecorder } from "./diagnostic-logs/recorder";
import {
  createRequestContextMiddleware,
  flushAndCloseLogger,
  logger,
} from "./logging/index";
import { createAuthRouter } from "./routes/auth";
import { createAppHomeOverviewRouter } from "./routes/app/home-overview";
import { createAppServerStateRouter } from "./routes/app-server/state";
import { createDiagnosticLogsRouter } from "./routes/diagnostics/logs";
import { createAgentModelCatalogRouter } from "./routes/agent-model-catalog";
import { createAgentProfilesRouter } from "./routes/agent-profiles";
import { createAgentCapabilitiesRouter } from "./routes/agent-capabilities";
import { createAgentProvidersRouter } from "./routes/agent-providers";
import { createRaceRouter } from "./routes/race";
import { registerActivityRoutes } from "./routes/activity/registration";
import { createTerminalStateRouter } from "./routes/terminal/state";
import { createTerminalRouter } from "./routes/terminal/index";
import { createTestRouter } from "./routes/test";
import { createPrototypePreviewRouter } from "./routes/prototype/preview";
import { createHtmlPreviewRouter } from "./routes/prototype/html-preview";
import { createVoiceRouter } from "./routes/voice";
import { createWorkHistoryRouter } from "./routes/work-history";
import { createTrajectoryRouter } from "./routes/trajectory";
import { createAttentionRouter } from "./routes/attention";
import { registerMonitoringRoutes } from "./routes/registration/monitoring";
import { registerInternalTerminalRoutes } from "./routes/registration/internal-terminal";
import { createEvolutionActivationRouter } from "./routes/evolution/activation";
import { createEvolutionFoundationRouter } from "./routes/evolution/foundation";
import { createEvolutionMcpRouter } from "./routes/evolution/mcp";
import { createScheduledTasksRouter } from "./routes/scheduled-tasks";
import { createDailyOverviewRouter } from "./routes/daily-overview";
import { createCorsMiddleware, parseConfiguredOrigins } from "./server/cors";
import { resolveFrontendDistDir } from "./server/frontend-dist";
import {
  isLocalDirectRequest,
  isValidLocalCdpEndpoint,
} from "./server/local-cdp-endpoint";
import {
  createTunnelAuthMiddleware,
  createTunnelTokenBootstrapMiddleware,
  loadTunnelAuthConfig,
  type TunnelAuthConfig,
} from "./server/tunnel-auth";
import { TERMINAL_CLIPBOARD_IMAGE_JSON_LIMIT } from "./terminal/preview/clipboard-image";
import { sanitizeCurrentTerminalProcessEnv } from "./terminal/runtime/env";
import { listenWithFallback } from "./server/listen";
import { createHttpUpgradeRouter } from "./server/http-upgrade-router";
import {
  acquireBackendProfileLock,
  type BackendProfileLock,
} from "./server/profile-lock";
import { resolveRuntimeConfig } from "./server/runtime-config";
import { resolveStoragePaths } from "./utils/path";
import { registerRemoteBrowserRoutes } from "./remote/routes";
import { attachTerminalEventsWebSocketServer } from "./ws/terminal-events-server";
import { attachTerminalWebSocketServer } from "./ws/terminal-server";
import { codexAppServerClient, traexAppServerClient } from "./voice/codex-app-server-client";
import {
  createRuntimeServices,
  type RuntimeServices,
} from "./bootstrap/runtime-services";
import {
  attachWorkspaceServiceUpgradeProxy,
  createWorkspaceServiceHttpProxy,
} from "./terminal/workspace-service/proxy";
import { TerminalWorktreeDeletionError } from "./terminal/workspace-service/worktree-deletion";
import { setBackendRuntimeStatusListener } from "./bootstrap/runtime-status";
import { reconcileHostedTerminals } from "./terminal/runtime/pty-host-runtime";
const HASHED_ASSET_CACHE_CONTROL =
  "public, max-age=31536000, s-maxage=31536000, immutable";
const REVALIDATED_STATIC_CACHE_CONTROL = "no-cache";
type BackendStartStage =
  | "runtime-config"
  | "storage-migration"
  | "profile-lock"
  | "tunnel-auth-config"
  | "runtime-services"
  | "http-app"
  | "websocket-servers"
  | "listen"
  | "lifecycle-handlers";
class BackendStartError extends Error {
  constructor(
    readonly stage: BackendStartStage,
    readonly originalError: unknown,
  ) {
    super(`Backend start failed during ${stage}`);
    this.name = "BackendStartError";
  }
}

sanitizeCurrentTerminalProcessEnv();

function createHttpApp(
  services: RuntimeServices,
  tunnelAuthConfig: TunnelAuthConfig | null,
  backendIdentity?: { backendId: string },
): express.Express {
  const app = express();
  const requireAuth = createRequireAuth(services.authService);
  const requireTunnelAuth = createTunnelAuthMiddleware(tunnelAuthConfig);
  // Only the central Host serves snapshots. Reject legacy local links before logging or SPA.
  app.use("/share/terminal", (_req, res) => { res.status(404).set("Cache-Control", "no-store").end(); });
  app.use(createRequestContextMiddleware());
  app.use(createWorkspaceServiceHttpProxy(services.workspaceServiceManager));
  app.use("/api/device/notifications", express.json({ limit: "8kb" }));
  app.use("/api/connection", express.json({ limit: "1kb" }));
  app.use("/api/daily-overview", express.json({ limit: "32kb" }));
  installQualityWorkflowBodyParsers(app, requireTunnelAuth, requireAuth);
  app.use(express.json({ limit: TERMINAL_CLIPBOARD_IMAGE_JSON_LIMIT }));
  app.use(
    createCorsMiddleware(parseConfiguredOrigins(settingText("backend.server.frontendOrigin"))),
  );
  app.use(createTunnelTokenBootstrapMiddleware(tunnelAuthConfig));
  app.use("/api/screen-recording/analysis", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); }, requireTunnelAuth, requireAuth, createScreenRecordingAnalysisRouter(services.screenRecording, services.authService, services.workHistoryService));
  app.use("/api/screen-recording", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); }, requireTunnelAuth, requireAuth, createScreenRecordingRouter(services.screenRecording, services.authService));
  app.use("/api/server", createServerManagementRouter(services.scheduledTaskRuntime, services.runtimeStatus.registry, services.scheduledTaskService.migration?.maintenance));
  app.use("/api/configuration", requireTunnelAuth, requireAuth, createConfigurationRouter());

  app.use("/prototype-preview", requireTunnelAuth, createPrototypePreviewRouter(
    services.terminalSessionManager,
    services.authService,
  ));
  app.use("/html-preview", requireTunnelAuth, createHtmlPreviewRouter(services.terminalSessionManager, services.authService));
  app.use("/video-preview", requireTunnelAuth, createVideoPreviewRouter(services.terminalSessionManager, services.authService));

  registerConnectionRoutes(app, services.connectionIdentity, services.authService, requireTunnelAuth, backendIdentity);
  // Internal endpoint for Electron to propagate CDP proxy endpoint in dev mode.
  // In production, the env is inherited via child process spawn.
  app.put("/internal/cdp-endpoint", requireTunnelAuth, (req, res) => {
    if (!isLocalDirectRequest(req)) {
      res.status(403).json({ error: "Local request required" });
      return;
    }

    const { endpoint } = req.body as { endpoint?: string };
    if (typeof endpoint !== "string" || !isValidLocalCdpEndpoint(endpoint)) {
      res.status(400).json({ error: "valid local endpoint required" });
      return;
    }

    process.env.PLAYWRIGHT_MCP_CDP_ENDPOINT = endpoint;
    logger.info("backend.cdp-endpoint.updated", {
      component: "backend",
      message: "CDP endpoint set via internal API",
      endpoint,
    });
    res.json({ ok: true });
  });

  registerInternalTerminalRoutes(
    app,
    services,
    requireTunnelAuth,
    process.env.RUNWEAVE_HOOK_TOKEN,
  );
  registerActivityRoutes(app, {
    services,
    requireAuth,
    requireTunnelAuth,
    backendInstanceId: backendIdentity?.backendId ?? `backend:${process.pid}`,
    hookToken: process.env.RUNWEAVE_HOOK_TOKEN,
  });
  app.use(
    "/internal/evolution/mcp",
    createEvolutionMcpRouter({
      activityStore: services.activityStore,
      appServerHistoryGateway: services.appServerHistoryGateway,
      contextPackStore: services.evolutionContextPackStore,
      tokenRegistry: services.evolutionToolTokenRegistry,
    }),
  );

  if (process.env.RUNWEAVE_E2E_TEST_ROUTES === "true") {
    app.use("/test", createTestRouter());
  }
  app.use("/test", (_req, res) => {
    res.status(404).json({ message: "Not found" });
  });
  app.use("/api", requireTunnelAuth);
  app.use("/api/feishu", requireAuth, createFeishuRouter(services.feishuConnector, services.terminalSessionManager));
  registerRemoteBrowserRoutes(app, services.authService, services.terminalSessionManager, requireTunnelAuth, resolveStoragePaths().browserProfileDir, backendIdentity?.backendId ?? String(process.pid));
  app.use(
    "/api/auth",
    createAuthRouter(services.authService, {
      refreshCookieName: services.authCookieName,
      secureCookies: services.authSecureCookies,
      trustProxyHeaders: tunnelAuthConfig !== null,
    }),
  );
  app.use(
    "/api/auth/mobile-login",
    createMobileLoginRouter(services.mobileLoginService, services.authService),
  );
  diagnosticLogRecorder.configurePersistence({
    persistRoot: resolveStoragePaths().backendLogDir,
  });
  app.use(
    "/api/diagnostic-logs",
    requireAuth,
    createDiagnosticLogsRouter(diagnosticLogRecorder),
  );
  app.use("/api/quality-workflow", requireTunnelAuth, requireAuth, createQualityWorkflowRouter(services.qualityWorkflow));
  registerMonitoringRoutes(app, requireAuth, services);
  app.use("/api/browser/local", requireAuth, createLocalBrowserCapabilitiesRouter(services.authService, services.localBrowserService));
  app.use("/api/browser/local/desktop", requireAuth, createDesktopLocalBrowserRouter(services.authService, services.localBrowserService));
  app.use("/api/codex/quota", requireAuth, createCodexQuotaRouter());
  app.use("/api/agy/quota", requireAuth, createAgyQuotaRouter());
  app.use("/api/device/resources", requireAuth, createResourceMonitorRouter(services.resourceMonitor, services.authService));
  app.use(
    "/api/device",
    requireAuth,
    createDeviceStatusRouter(services.deviceMonitor),
  );
  app.use(
    "/api/device/notifications",
    requireAuth,
    createDeviceNotificationsRouter(
      services.batteryAlerts?.subscriptions ?? null,
      services.authService,
    ),
  );
  app.use(
    "/api/app",
    requireAuth,
    createAppHomeOverviewRouter({
      terminalSessionManager: services.terminalSessionManager,
      terminalStateService: services.terminalStateService,
    }),
  );
  app.use(
    "/api/app-server",
    requireAuth,
    createAppServerStateRouter(services.appServerHistoryGateway),
  );
  registerTerminalTaskRoutes(app, services, requireAuth, requireTunnelAuth);
  app.use(
    "/api/work-history",
    requireAuth,
    createWorkHistoryRouter(services.workHistoryService),
  );
  app.use(
    "/api/trajectory",
    requireAuth,
    createTrajectoryRouter(services.trajectoryService),
  );
  app.use(
    "/api/attention",
    requireAuth,
    createAttentionRouter(services.attentionService),
  );
  app.use(
    "/api/agent-model-catalogs",
    requireAuth,
    createAgentModelCatalogRouter(services.agentModelCatalogService),
  );
  app.use("/api/agent-profiles", requireAuth, createAgentProfilesRouter(services.agentProfilesService));
  app.use("/api/agent-capabilities", requireAuth, createAgentCapabilitiesRouter(services.agentCapabilitiesService));
  app.use("/api/agent-providers", requireAuth, createAgentProvidersRouter({ registry: services.agentProviderRegistry, capabilitiesService: services.agentCapabilitiesService, modelCatalogService: services.agentModelCatalogService }));
  app.use("/api/race", requireAuth, createRaceRouter(services.raceService));
  app.use("/api/session-search", requireAuth, createSessionSearchRouter(services.sessionSearch));
  app.use("/api/side-chats", requireTunnelAuth, requireAuth, createSideChatRouter(services.sideChatService));
  app.use("/api/scheduled-tasks", requireAuth, createScheduledTasksRouter(services.scheduledTaskService));
  app.use("/api/daily-overview", requireAuth, createDailyOverviewRouter(services.dailyOverviewService));
  app.use("/api/knowledge-inbox", createKnowledgeInboxRouter(services.knowledgeInboxService, services.authService));
  app.use(
    "/api/experience",
    requireAuth,
    createExperienceRouter(
      services.experienceService,
      services.experienceLearning,
      services.evolutionService.repositories,
    ),
  );
  app.use(
    "/api/evolution",
    requireAuth,
    createEvolutionFoundationRouter(services.evolutionService),
    createEvolutionActivationRouter(
      services.evolutionActivationStore,
      services.evolutionService.repositories,
    ),
  );
  app.use(
    "/api/terminal",
    requireAuth,
    createTerminalSnapshotShareRouter(services.terminalSnapshotShareService),
    createTerminalStateRouter({
      terminalSessionManager: services.terminalSessionManager,
      terminalStateService: services.terminalStateService,
      tmuxService: services.tmuxService,
      attentionService: services.attentionService,
      terminalQuestionsService: services.terminalQuestionsService,
    }),
    createTerminalRouter(services.terminalSessionManager, {
      attentionService: services.attentionService,
      terminalBadges: services.terminalBadges,
      desktopBadgeAccess: services.desktopBadgeAccess,
      terminalTaskService: services.terminalTaskService,
      prWatchService: services.prWatchService,
      codeReviewService: services.codeReviewService,
      textAttachmentDelivery: services.textAttachmentDelivery,
      terminalQuestionsService: services.terminalQuestionsService,
      ptyService: services.ptyService,
      runtimeRegistry: services.terminalRuntimeRegistry,
      tmuxService: services.tmuxService,
      tmuxOutputWatcher: services.tmuxOutputWatcher,
      authService: services.authService,
      completionEventService: services.terminalCompletionEventService,
      terminalEventService: services.terminalEventService,
      terminalStateService: services.terminalStateService,
      quickInputService: services.terminalQuickInputService,
      scheduledTaskService: services.scheduledTaskService,
      agentModelCatalogService: services.agentModelCatalogService,
      agentProfilesService: services.agentProfilesService,
      taskSupervisionService: services.taskSupervisionService,
      trajectoryService: services.trajectoryService,
      activity: services.terminalActivity,
      workspaceServiceManager: services.workspaceServiceManager,
      worktreeDeletionOwnerHooks: {
        beforeDelete: async ({ childProjectId }) => {
          try {
            return await services.workspaceServiceManager.acquireDeletionGuard([
              childProjectId,
            ]);
          } catch (error) {
            throw new TerminalWorktreeDeletionError(
              error instanceof Error
                ? error.message
                : "Worktree has an active Workspace Service",
              409,
              "workspace_service_active",
            );
          }
        },
        afterDelete: async ({ parentProjectId, childProjectId }) => {
          try {
            await services.raceService.markWorktreeRemoved(
              parentProjectId,
              childProjectId,
            );
          } finally {
            services.workspaceServiceManager.forgetContexts([childProjectId]);
          }
        },
      },
    }),
  );
  app.use("/api/voice", requireAuth, createVoiceRouter());

  const frontendDistDir = resolveFrontendDistDir();
  if (existsSync(frontendDistDir)) {
    app.use(
      express.static(frontendDistDir, {
        setHeaders: setFrontendStaticHeaders,
      }),
    );

    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/api") || req.path.startsWith("/ws")) {
        next();
        return;
      }

      res.setHeader("Cache-Control", REVALIDATED_STATIC_CACHE_CONTROL);
      res.sendFile(path.join(frontendDistDir, "index.html"));
    });
  }

  return app;
}

function setFrontendStaticHeaders(
  res: express.Response,
  filePath: string,
): void {
  const relativePath = filePath.split(path.sep).join("/");
  const fileName = path.basename(filePath);

  if (relativePath.includes("/assets/")) {
    res.setHeader("Cache-Control", HASHED_ASSET_CACHE_CONTROL);
    return;
  }

  if (
    fileName === "index.html" ||
    fileName === "manifest.webmanifest" ||
    fileName === "sw.js"
  ) {
    res.setHeader("Cache-Control", REVALIDATED_STATIC_CACHE_CONTROL);
  }
}

function attachLifecycleHandlers(resources: ResourceScope): void {
  let shuttingDown = false;

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    logger.info("backend.shutdown.started", {
      component: "backend",
      message: "Backend shutdown started",
    });
    try {
      await resources.dispose();
      logger.info("backend.shutdown.completed", {
        component: "backend",
        message: "Backend shutdown completed",
      });
      await flushAndCloseLogger();
      process.exit(0);
    } catch (error) {
      logger.error("backend.shutdown.failed", {
        component: "backend",
        message: "Backend shutdown failed",
        error,
      });
      await flushAndCloseLogger();
      process.exit(1);
    }
  };

  process.on("SIGINT", () => {
    void shutdown();
  });

  process.on("SIGTERM", () => {
    void shutdown();
  });
}

async function startRuntime(): Promise<void> {
  let stage: BackendStartStage = "runtime-config";
  const resources = new ResourceScope();
  try {
    const config = initializeBackendConfiguration(resources);
    const runtimeConfig = resolveRuntimeConfig();
    stage = "storage-migration";
    const storagePaths = resolveStoragePaths();
    stage = "profile-lock";
    const profileLock: BackendProfileLock = await acquireBackendProfileLock({
      devSessionId: config.context.kind === "dev" ? config.context.instanceId : undefined,
      profileDir: storagePaths.browserProfileDir,
      port: runtimeConfig.preferredPort,
      host: runtimeConfig.host,
      runtimeReleaseId: process.env.RUNWEAVE_RUNTIME_RELEASE_ID,
    });
    resources.defer("profile-lock", () => profileLock.release());
    resources.defer("agent-clients", () => { codexAppServerClient.shutdown(); traexAppServerClient.shutdown(); });
    stage = "tunnel-auth-config";
    const tunnelAuthConfig = loadTunnelAuthConfig();
    stage = "runtime-services";
    const services = await createRuntimeServices(
      `backend:${profileLock.getOwner().backendId}`,
    );
    resources.defer("runtime-services", () => services.dispose());
    config.markApplied("backend.server", "backend.auth", "backend.tunnelAuth", "storage", "terminal", "logging", "agents.codex", "agents.traex", "agents.claude");
    for (const domain of ["scheduledTasks", "knowledge", "appServer"]) {
      try { config.requireDomain(domain); config.markApplied(domain); } catch { config.reportError(domain); }
    }
    resources.defer("voice-configuration", config.register("voice", () => {}));
    stage = "http-app";
    const app = createHttpApp(
      services,
      tunnelAuthConfig,
      profileLock.getOwner(),
    );
    const server = http.createServer(app);
    const transport = new TransportRuntime(server);
    resources.defer("transport", () => transport.dispose());
    const upgradeRouter = createHttpUpgradeRouter(server);
    transport.addWebSocket(
      attachLocalBrowserWebSocketServer(
        upgradeRouter,
        services.localBrowserService,
        services.authService,
        tunnelAuthConfig,
      ),
    );

    stage = "websocket-servers";
    attachWorkspaceServiceUpgradeProxy(
      upgradeRouter,
      services.workspaceServiceManager,
    );
    const terminalWebSocketServer = attachTerminalWebSocketServer(
      upgradeRouter,
      services.terminalSessionManager,
      services.terminalRuntimeRegistry,
      services.authService,
      services.ptyService,
      services.tmuxService,
      {
        tunnelAuthConfig,
        tmuxOutputWatcher: services.tmuxOutputWatcher,
        tmuxLifecycleCoordinator: services.tmuxLifecycleCoordinator,
        terminalStateService: services.terminalStateService,
      },
    );
    transport.addWebSocket(terminalWebSocketServer);
    const terminalEventsWebSocketServer = attachTerminalEventsWebSocketServer(
      upgradeRouter,
      services.authService,
      services.terminalEventService,
      { tunnelAuthConfig, deviceMonitor: services.deviceMonitor },
    );
    transport.addWebSocket(terminalEventsWebSocketServer);
    stage = "listen";
    const port = await listenWithFallback(server, runtimeConfig.preferredPort, {
      host: runtimeConfig.host,
      maxAttempts: runtimeConfig.strictPort ? 1 : undefined,
    });
    services.workspaceServiceManager.setProxyPort(port);
    await profileLock.update({ port, host: runtimeConfig.host ?? null });
    const controlPlaneBaseUrl = setBackendRuntimeStatusListener(services, {
      host: runtimeConfig.host,
      port,
    });
    // Pin terminal control-plane and Hook addresses to the actual listener,
    // including fallback ports, before restoring any missing Host processes.
    await initializeAppServerEventIntegration(services, controlPlaneBaseUrl);
    await reconcileHostedTerminals(services.terminalSessionManager, services.terminalRuntimeRegistry);
    services.start(controlPlaneBaseUrl);

    stage = "lifecycle-handlers";
    attachLifecycleHandlers(resources);
    logger.info("backend.started", {
      component: "backend",
      message: "Backend started",
      logDir: resolveStoragePaths().backendLogDir,
      host: runtimeConfig.host,
      port,
      runtimeReleaseId: process.env.RUNWEAVE_RUNTIME_RELEASE_ID?.trim() || null,
    });
  } catch (error) {
    try {
      await resources.dispose();
    } catch (cleanupError) {
      logger.error("backend.start.cleanup.failed", {
        stage,
        error: cleanupError,
      });
    }
    throw new BackendStartError(stage, error);
  }
}


startRuntime().catch(async (error: unknown) => {
  const startError =
    error instanceof BackendStartError
      ? error
      : new BackendStartError("runtime-config", error);
  logger.error("backend.start.failed", {
    component: "backend",
    message: "Backend start failed",
    stage: startError.stage,
    error: startError.originalError,
  });
  await flushAndCloseLogger();
  process.exitCode = 1;
});
