import { SessionSearchService } from "../session-search/service";
import { DailyOverviewService } from "../daily-overview/service";
import { ScreenRecordingAnalysisRuntime } from "../screen-recording-analysis/runtime";
import { ScreenRecordingService } from "../screen-recording/service";
import { SideChatService } from "../side-chat/service";
import { SideChatStore } from "../side-chat/store";
import { observeCodexPane } from "../terminal/application/codex-context-sync";
import { createFeishuNode } from "../feishu/runtime";
import { createAuthRuntime } from "./auth-runtime";
import { DevResourcesService } from "../dev-resources/service";
import {
  createTerminalCompletionEvents,
  createTerminalTaskMonitoring,
  createTerminalTaskServices,
} from "./terminal-task-monitoring";
import { createDeviceMonitoringRuntime } from "./device-monitoring-runtime";
import { TerminalQuestionsService } from "../terminal/questions/service";
import { TerminalTextAttachmentService } from "../terminal/attachments/text-attachment-service";
import { TerminalTextAttachmentDelivery } from "../terminal/attachments/text-attachment-delivery";
import { settingText, configuration } from "@runweave/config-node";
import type { RuntimeServices } from "./runtime-services-contract";
export type { RuntimeServices } from "./runtime-services-contract";
import { createKnowledgeInboxRuntime } from "./knowledge-inbox";
import { createEvolutionStorage } from "./evolution-storage";
import { prepareEvolutionRepositoryMigration } from "./evolution-migration";
import { LocalBrowserService } from "../browser-local/service";
import { resolveTmuxShutdownPolicy } from "./tmux-shutdown-policy";
import { MobileLoginService } from "../auth/mobile-login";
import path from "node:path";
import { createExperienceLearning } from "../experience/bootstrap";
import { createDefaultAgentProviderRegistry } from "../agent-providers";
import { AgentModelCatalogStore } from "../agent-model-catalog/store";
import { AgentModelCatalogService } from "../agent-model-catalog/service";
import { AgentCapabilitiesService } from "../agent-capabilities/service";
import { ActivityRuntime } from "../activity/runtime";
import { ResourceScope } from "./resource-scope";
import { logger } from "../logging/index";
import { LowDbTerminalQuickInputStore } from "../terminal/quick-input/lowdb-store";
import { TerminalQuickInputService } from "../terminal/quick-input/service";
import { loadOrCreateHookToken } from "../terminal/application/hook-token";
import { createTerminalSnapshotShares } from "./terminal-snapshot-shares";
import { PtyService } from "../terminal/runtime/pty-service";
import {
  createTerminalSessionManagerObserver,
  registerTerminalDoneInputObserver,
} from "./terminal-session-observer";
import { registerTerminalRuntimeRegistry } from "./terminal-runtime";
import { TerminalRuntimeRegistry } from "../terminal/runtime/registry";
import { TmuxLifecycleCoordinator } from "../terminal/tmux/lifecycle-coordinator";
import { TmuxOutputWatcher } from "../terminal/tmux/output-watcher";
import { TmuxService } from "../terminal/tmux/service";
import { TerminalSessionManager } from "../terminal/manager/manager";
import { RuntimeStatusWorkspaceServiceManager } from "../runtime-status/workspace-service-manager";
import { TerminalEventService } from "../terminal/state/terminal-event-service";
import { createTerminalStateCoordinator } from "../terminal/state/terminal-state-coordinator";
import { TerminalStateService } from "../terminal/state/terminal-state-service";
import { TerminalStateStore } from "../terminal/state/terminal-state-store";
import { TerminalStateTraceRecorder } from "../terminal/state/terminal-state-trace";
import { LowDbTerminalSessionStore } from "../terminal/store/lowdb-store";
import { logOrphanedTmuxSessions } from "../terminal/tmux/orphan-scan";
import { syncExistingTmuxSessionEnvironments } from "../terminal/tmux/session-environment-sync";
import { resolveEvolutionStoragePaths, resolveStoragePaths } from "../utils/path";
import { WorkHistoryService } from "../work-history/work-history-service";
import { AttentionService } from "../attention/attention-service";
import { EvolutionAnalysisOrchestrator } from "../evolution/analysis/orchestrator";
import { EvolutionContextPackBuilder } from "../evolution/context-pack";
import { EvolutionEvidenceReconciler } from "../evolution/knowledge/evidence-reconciler";
import { EvolutionRuntime } from "../evolution/runtime";
import { DefaultEvolutionSupplementalSourceReader } from "../evolution/supplemental-sources";
import { RaceRecordStore } from "../race/race-record-store";
import { RaceService } from "../race/race-service";
import { BackendRuntimeStatusService } from "../runtime-status/service";
import { createRuntimeStatusTriageRuntime } from "../runtime-status-triage/bootstrap";
import { createScheduledTasks } from "./scheduled-tasks";
import { BackendEventLoopWatchdog } from "../terminal/runtime/perf-watchdog";
import { resolveDefaultTmuxSocketPath } from "./tmux-paths";
function resolveTerminalHookToken(
  env: NodeJS.ProcessEnv,
  tokenFilePath: string,
): string {
  const existing = env.RUNWEAVE_HOOK_TOKEN?.trim();
  return existing || loadOrCreateHookToken(tokenFilePath);
}
function shouldScanTmuxOrphans(): boolean {
  return (
    settingText("terminal.tmux.scanOrphansOnStart")?.trim().toLowerCase() === "true" ||
    settingText("terminal.tmux.cleanupOrphans")?.trim().toLowerCase() === "true"
  );
}
export async function createRuntimeServices(
  serviceInstanceId?: string,
): Promise<RuntimeServices> {
  const resources = new ResourceScope();
  try {
    return await assembleRuntimeServices(resources, serviceInstanceId);
  } catch (error) {
    try {
      await resources.dispose();
    } catch (cleanupError) {
      logger.error("backend.start.cleanup.failed", { error: cleanupError });
    }
    throw error;
  }
}
async function assembleRuntimeServices(
  resources: ResourceScope,
  serviceInstanceId?: string,
): Promise<RuntimeServices> {
  const storagePaths = resolveStoragePaths();
  const evolutionPaths = resolveEvolutionStoragePaths();
  await prepareEvolutionRepositoryMigration();
  const runtimeChannel = configuration().context.kind;
  const tmuxShutdownPolicy = resolveTmuxShutdownPolicy(runtimeChannel);
  const activity = await ActivityRuntime.create({
    env: process.env,
    keyStorage: settingText("storage.activityKeyStorage") === "file" ? "file" : "system",
    browserProfileDir: storagePaths.browserProfileDir,
    runtimeChannel,
  });
  resources.defer("activity", () => activity.dispose());
  const {
    store: activityStore,
    recorder: activityRecorder,
    queryService: activityQueryService,
    eventFactory: activityEventFactory,
    instanceId: activityInstanceId,
  } = activity;
  const { experienceService, experienceLearning, experienceProactiveInjector, experienceEmbedding } = createExperienceLearning(activityStore, runtimeChannel);
  resources.defer("experience-embedding", () => experienceEmbedding.dispose());
  resources.defer("experience-learning", () => experienceLearning.dispose());
  const terminalActivity = {
    recorder: activityRecorder,
    eventFactory: activityEventFactory,
  };
  const { connectionIdentity, authConfig, authStore, authService } = await createAuthRuntime(storagePaths, resources);
  const terminalSessionStore = new LowDbTerminalSessionStore(
    storagePaths.terminalSessionStoreFile,
  );
  const terminalQuickInputStore = new LowDbTerminalQuickInputStore(
    storagePaths.terminalQuickInputStoreFile,
  );
  resources.defer("terminal-quick-input-store", () =>
    terminalQuickInputStore.dispose(),
  );
  await terminalQuickInputStore.initialize();
  const agentProviderRegistry = createDefaultAgentProviderRegistry(
    process.env,
    { ownsProcessSingletons: true },
  );
  resources.defer("agent-provider-registry", () => agentProviderRegistry.dispose());
  const agentModelCatalogStore = new AgentModelCatalogStore(storagePaths.agentModelCatalogStoreFile);
  resources.defer("agent-model-catalog", () => agentModelCatalogStore.dispose());
  await agentModelCatalogStore.initialize();
  const agentModelCatalogService = new AgentModelCatalogService(
    agentModelCatalogStore,
    process.env,
    agentProviderRegistry,
  );
  resources.defer("agent-model-catalog-service", () => agentModelCatalogService.dispose());
  agentModelCatalogService.startBackgroundRefresh();
  const terminalQuickInputService = new TerminalQuickInputService(terminalQuickInputStore);
  const terminalEventService = new TerminalEventService();
  let terminalStateService: TerminalStateService | null = null;
  let textAttachmentFiles: TerminalTextAttachmentService | null = null;
  let prWatchOwner: import("../pr-watch/service").PrWatchService | null = null;
  let sideChatService: SideChatService | null = null;
  let qualityRuntimeRef: import("../quality-workflow/runtime").QualityRuntime | null = null;
  const terminalStateTraceRecorder = new TerminalStateTraceRecorder({ snapshotFilePath: path.join(path.dirname(storagePaths.terminalSessionStoreFile), "terminal-state-trace-snapshot.json") });
  resources.defer("terminal-state-trace", () => terminalStateTraceRecorder.dispose());
  const terminalSessionManager: TerminalSessionManager = new TerminalSessionManager(
    terminalSessionStore,
    createTerminalSessionManagerObserver({
      getTerminalSessionManager: () => terminalSessionManager,
      getTerminalStateService: () => terminalStateService,
      getTextAttachmentFiles: () => textAttachmentFiles,
      getPrWatchOwner: () => prWatchOwner,
      getSideChatService: () => sideChatService,
      getQualityRuntime: () => qualityRuntimeRef,
      terminalEventService,
    }),
  );
  terminalSessionManager.stateTraceRecorder = terminalStateTraceRecorder;
  resources.defer("terminal-session-manager", () =>
    terminalSessionManager.dispose(),
  );
  const stopObservingSubmittedInput = registerTerminalDoneInputObserver(
    terminalSessionManager,
  );
  resources.defer("terminal-submitted-input-observer", () =>
    stopObservingSubmittedInput(),
  );
  const { appServerHistoryGateway, taskSupervisionService } = await createTerminalTaskMonitoring(
    storagePaths.browserProfileDir, terminalSessionManager, resources,
  );
  const terminalCompletionEventService = createTerminalCompletionEvents(
    terminalEventService, terminalSessionManager, experienceLearning,
    { injector: experienceProactiveInjector, history: appServerHistoryGateway },
  );
  const terminalRuntimeRegistry = new TerminalRuntimeRegistry();
  const tmuxLifecycleCoordinator = new TmuxLifecycleCoordinator();
  process.env.RUNWEAVE_HOOK_TOKEN = resolveTerminalHookToken(
    process.env,
    path.join(storagePaths.browserProfileDir, "runweave-hook-token"),
  );
  process.env.RUNWEAVE_HOOK_DEBUG_LOG ??= path.join(
    storagePaths.browserProfileDir,
    "logs",
    "hook-bridge-debug.jsonl",
  );
  const ptyService = new PtyService();
  const tmuxService = new TmuxService({
    socketPath:
      resolveDefaultTmuxSocketPath(
        storagePaths.browserProfileDir,
        runtimeChannel,
      ),
    env: process.env,
  });
  const tmuxSocketPathsToCleanOnShutdown = tmuxShutdownPolicy === "preserve"
    ? []
    : [
        tmuxService.socketPath,
      ];
  for (const socketPath of new Set(tmuxSocketPathsToCleanOnShutdown)) {
    resources.defer("tmux-server", () =>
      tmuxService.killServer(socketPath).then(() => undefined),
    );
  }
  registerTerminalRuntimeRegistry(resources, terminalRuntimeRegistry);
  const tmuxOutputWatcher = new TmuxOutputWatcher({
    onPaneObservation: (sessionId, paneId) => observeCodexPane(terminalSessionManager, terminalEventService, sessionId, paneId),
    outputDir: path.join(
      path.dirname(storagePaths.terminalSessionStoreFile),
      "tmux-output",
    ),
    terminalSessionManager,
    tmuxService,
    tmuxLifecycleCoordinator,
  });
  resources.defer("tmux-output-watcher", () => tmuxOutputWatcher.dispose());
  await terminalSessionManager.initialize();
  const sideChatStore = new SideChatStore(path.join(storagePaths.browserProfileDir, "side-chats.sqlite"));
  sideChatService = new SideChatService(sideChatStore, terminalSessionManager, storagePaths.browserProfileDir, { ptyService, runtimeRegistry: terminalRuntimeRegistry, tmuxService, tmuxOutputWatcher, terminalStateService: terminalStateService ?? undefined });
  resources.defer("side-chat", () => sideChatService!.dispose());
  await sideChatService.recover();
  textAttachmentFiles = new TerminalTextAttachmentService(path.join(storagePaths.browserProfileDir, "terminal-text-attachments"));
  resources.defer("terminal-text-attachments", () => textAttachmentFiles?.dispose());
  await textAttachmentFiles.initialize();
  const textAttachmentDelivery = new TerminalTextAttachmentDelivery(textAttachmentFiles, terminalSessionManager, tmuxService, terminalRuntimeRegistry, ptyService);
  resources.defer("terminal-text-attachment-delivery", () => textAttachmentDelivery.dispose());
  const terminalSnapshotShareService = createTerminalSnapshotShares(resources, terminalSessionManager, tmuxService);
  const workspaceServiceManager = new RuntimeStatusWorkspaceServiceManager(
    terminalSessionManager,
  );
  resources.defer("workspace-services", () =>
    workspaceServiceManager.dispose(),
  );
  const environmentSync = syncExistingTmuxSessionEnvironments(
    terminalSessionManager,
    tmuxService,
  )
    .then((failures) => {
      for (const failure of failures) {
        logger.warn("terminal.tmux.environment-sync.startup.failed", {
          message: "Failed to refresh terminal tmux environment during startup",
          terminalSessionId: failure.terminalSessionId,
          socketPath: failure.socketPath,
          error: failure.error,
        });
      }
    })
    .catch((error) => {
      logger.warn("terminal.tmux.environment-sync.startup.failed", {
        message: "Failed to refresh terminal tmux environments during startup",
        error,
      });
    });
  resources.defer("tmux-environment-recovery", () => environmentSync);
  terminalStateService = new TerminalStateService(
    new TerminalStateStore(
      terminalSessionManager
        .listSessions()
        .flatMap((session) =>
          session.terminalState
            ? [[session.id, session.terminalState] as const]
            : [],
        ),
    ),
    terminalEventService,
    (terminalSessionId, terminalState) => {
      void terminalSessionManager.updateSessionTerminalState(
        terminalSessionId,
        terminalState,
      );
    },
  );
  const terminalStateCoordinator = createTerminalStateCoordinator({ manager: terminalSessionManager, stateService: terminalStateService, eventService: terminalEventService });
  terminalSessionManager.stateCoordinator = terminalStateCoordinator;
  const terminalTaskServices = await createTerminalTaskServices(
    storagePaths.browserProfileDir, terminalSessionManager,
    { ptyService, runtimeRegistry: terminalRuntimeRegistry, tmuxService, tmuxOutputWatcher,
      terminalEventService, terminalStateService, activity: terminalActivity },
    appServerHistoryGateway, resources, taskSupervisionService, agentModelCatalogService, { activityQueryService, experienceService, terminalCodeReviewsDir: storagePaths.terminalCodeReviewsDir },
  );
  prWatchOwner = terminalTaskServices.prWatchService;
  const scheduledTasks = await createScheduledTasks(resources, {
    browserProfileDir: storagePaths.browserProfileDir,
    terminalSessionManager,
    terminalRuntimeRegistry,
    ptyService,
    tmuxService,
    tmuxOutputWatcher,
    terminalEventService,
    terminalStateService,
    terminalActivity,
    tmuxShutdownPolicy,
  });
  if (shouldScanTmuxOrphans()) {
    await logOrphanedTmuxSessions(terminalSessionManager, tmuxService);
  }
  const outputRecovery = tmuxOutputWatcher
    .watchExistingSessions()
    .catch((error) => {
      logger.warn("terminal.tmux.output-watch.startup.failed", {
        message: "Failed to recover tmux output watchers during startup",
        error,
      });
    });
  resources.defer("tmux-output-recovery", () => outputRecovery);
  const {
    evolutionActivationStore,
    evolutionAnalysisStore,
    evolutionFoundationStore,
    evolutionContextPackStore,
    evolutionProviderAvailability,
    evolutionService,
    evolutionToolTokenRegistry,
  } = await createEvolutionStorage(
    evolutionPaths,
    resources,
    terminalSessionManager,
    activityQueryService,
  );
  const { knowledgeInboxService, hookDiagnostics, agentToolchain } = createKnowledgeInboxRuntime(resources, {
    evolutionService, evolutionAnalysisStore, evolutionFoundationStore,
    activityQueryService, experienceService, terminalSessionManager,
    agentProviderRegistry,
  });
  const raceService = new RaceService({
    terminalSessionManager,
    terminalEventService,
    ptyService,
    runtimeRegistry: terminalRuntimeRegistry,
    terminalStateService,
    tmuxService,
    tmuxOutputWatcher,
    store: new RaceRecordStore(
      path.join(storagePaths.browserProfileDir, "race", "current.json"),
    ),
  });
  await raceService.initialize();
  const workHistoryService = new WorkHistoryService(
    terminalSessionManager,
    activityQueryService,
    appServerHistoryGateway,
  );
  const evolutionOrchestrator =
    evolutionFoundationStore &&
    evolutionAnalysisStore &&
    evolutionContextPackStore &&
    activityStore
      ? new EvolutionAnalysisOrchestrator(
          evolutionFoundationStore,
          evolutionAnalysisStore,
          new EvolutionContextPackBuilder(
            activityQueryService,
            evolutionContextPackStore,
            undefined,
            new DefaultEvolutionSupplementalSourceReader(
              appServerHistoryGateway,
              (learningScopeId) =>
                terminalSessionManager.getProjectContext(learningScopeId)
                  ?.path ??
                terminalSessionManager.getProject(learningScopeId)?.path ??
                null,
            ),
          ),
          evolutionToolTokenRegistry,
          evolutionProviderAvailability,
          evolutionPaths.temporaryDir,
        )
      : null;
  const evolutionRuntime = new EvolutionRuntime(
    evolutionFoundationStore,
    evolutionService,
    evolutionOrchestrator,
    (error) => {
      logger.warn("evolution.maintenance.failed", {
        component: "evolution",
        message: "Evolution recovery or scheduler pass failed",
        error,
      });
    },
    evolutionAnalysisStore && activityStore
      ? new EvolutionEvidenceReconciler(
          activityQueryService,
          evolutionAnalysisStore,
        )
      : null,
  );
  resources.defer("evolution-runtime", () => evolutionRuntime.dispose());
  const sessionSearch = new SessionSearchService(path.join(storagePaths.browserProfileDir, "session-search", "index.sqlite"),
    id => terminalSessionManager.getProjectContext(id)?.path ?? terminalSessionManager.getProject(id)?.path);
  resources.defer("session-search", () => sessionSearch.dispose());
  const qualityRuntime = await (await import("../quality-workflow/runtime")).createQualityRuntime(resources, storagePaths, connectionIdentity, terminalSessionManager, { options: { ptyService, runtimeRegistry: terminalRuntimeRegistry, tmuxService, tmuxOutputWatcher, terminalEventService, terminalStateService, activity: terminalActivity }, attachments: textAttachmentDelivery });
  qualityRuntimeRef = qualityRuntime;
  const devResources = new DevResourcesService();
  resources.defer("dev-resources", () => devResources.dispose());
  const runtimeStatus = new BackendRuntimeStatusService(
    serviceInstanceId ?? activityInstanceId,
    {
      activityStoreAvailable: () => activityStore?.isAvailable() ?? false,
      evolutionRuntime, workspaceServiceManager, hookDiagnostics, agentToolchain,
    },
  );
  resources.defer("runtime-status", () => runtimeStatus.dispose());
  const runtimeStatusTriage = await createRuntimeStatusTriageRuntime({
    browserProfileDir: storagePaths.browserProfileDir,
    registry: runtimeStatus.registry,
    scheduledTaskService: scheduledTasks.service,
    scheduledTaskStore: scheduledTasks.store,
  });
  if (runtimeStatusTriage) {
    resources.defer("runtime-status-triage", () => runtimeStatusTriage.dispose());
    resources.defer(
      "runtime-status-triage-config",
      configuration().register("runtimeStatusTriage", () => {
        void runtimeStatusTriage.tick();
      }),
    );
  }
  const feishuConnector = createFeishuNode(connectionIdentity, terminalSessionManager, {
    ptyService, runtimeRegistry: terminalRuntimeRegistry, tmuxService, tmuxOutputWatcher, terminalEventService, terminalStateService, quickInputService: terminalQuickInputService,
  }, runtimeStatus.registry);
  resources.defer("feishu-node", () => feishuConnector?.close());
  const {
    deviceMonitoring,
    resourceMonitor,
    terminalBadges,
    desktopBadgeAccess,
    taskAlerts,
  } = await createDeviceMonitoringRuntime(resources, {
    browserProfileDir: storagePaths.browserProfileDir,
    authService,
    terminalSessionManager,
    terminalEventService,
    workspaceServiceManager,
    scheduledTaskStore: scheduledTasks.store,
  });
  const terminalQuestionsService = new TerminalQuestionsService(terminalSessionManager, tmuxService, deviceMonitoring.batteryAlerts?.subscriptions);
  terminalSessionManager.mobilePrompts = terminalQuestionsService.notifications;
  resources.defer("terminal-questions", async () => {
    terminalSessionManager.mobilePrompts = undefined;
    await terminalQuestionsService.dispose();
  });
  const attentionService = new AttentionService(
    terminalSessionManager, terminalCompletionEventService, terminalStateService,
    terminalQuestionsService, terminalTaskServices.prWatchService,
  );
  terminalBadges?.setPendingPromptCheck((session) => attentionService.hasActionablePrompt(session));
  const mobileLoginService = new MobileLoginService(authService);
  resources.defer("mobile-login", () => mobileLoginService.dispose());
  const localBrowserService = new LocalBrowserService((authId, terminalId) =>
    Boolean(
      (authService.getActiveAppSession(authId) || authService.getActiveDesktopSession(authId)) &&
      terminalSessionManager.getSession(terminalId),
    ),
  );
  resources.defer("local-browser", () => localBrowserService.dispose());
  const agentCapabilitiesService = new AgentCapabilitiesService(
    () => scheduledTasks.service.capabilities(),
    process.env,
    agentProviderRegistry,
  );
  resources.defer("agent-capabilities", () => agentCapabilitiesService.dispose());
  resources.defer(
    "agent-provider-config-invalidation",
    configuration().register("agents.agy", () => {
      agentProviderRegistry.invalidate("agy");
      agentCapabilitiesService.invalidate();
    }),
  );
  const screenRecording = new ScreenRecordingService();
  resources.defer("screen-recording", () => screenRecording.dispose());
  const screenRecordingAnalysis = new ScreenRecordingAnalysisRuntime(workHistoryService);
  resources.defer("screen-recording-analysis", () => screenRecordingAnalysis.dispose());
  screenRecordingAnalysis.start();
  const dailyOverviewService = new DailyOverviewService(
    storagePaths.dailyOverviewDir,
    scheduledTasks.service,
    qualityRuntime.service,
  );
  resources.defer("daily-overview", () => dailyOverviewService.dispose());
  const perfWatchdog = new BackendEventLoopWatchdog();
  resources.defer("backend-perf-watchdog", () => perfWatchdog.dispose());
  let disposed = false;
  const services: RuntimeServices = {
    sessionSearch, qualityWorkflow: qualityRuntime.service, screenRecording,
    screenRecordingAnalysis,
    ...deviceMonitoring,
    terminalBadges,
    desktopBadgeAccess,
    resourceMonitor,
    start: (controlPlaneBaseUrl) => {
      if (disposed) return;
      feishuConnector?.start();
      textAttachmentFiles?.start();
      activity.start(); qualityRuntime.start(); perfWatchdog.start();
      evolutionRuntime.start(controlPlaneBaseUrl);
      for (const owner of [experienceLearning, terminalTaskServices.codeReviewService, terminalTaskServices.terminalTaskSourceDeliveryService]) owner.start();
      terminalTaskServices.prWatchService.start(terminalEventService);
      scheduledTasks.runtime?.start();
      dailyOverviewService.start();
      runtimeStatusTriage?.start();
      taskAlerts?.start();
      terminalBadges?.start();
    },
    dispose: () => {
      disposed = true;
      return resources.dispose();
    },
    runtimeStatus,
    runtimeStatusTriage,
    feishuConnector,
    devResources,
    activityStore,
    activityRecorder,
    activityQueryService,
    activityEventFactory,
    terminalActivity,
    authStore,
    authService,
    connectionIdentity,
    mobileLoginService,
    localBrowserService,
    authCookieName: authConfig.refreshCookieName,
    authSecureCookies: authConfig.secureCookies,
    terminalSessionManager,
    terminalSnapshotShareService,
    workspaceServiceManager,
    terminalQuickInputStore,
    terminalQuickInputService,
    terminalStateService,
    terminalStateCoordinator,
    terminalStateTraceRecorder,
    agentProviderRegistry,
    agentModelCatalogStore,
    agentModelCatalogService,
    agentCapabilitiesService,
    raceService,
    appServerHistoryGateway,
    workHistoryService,
    ...terminalTaskServices,
    taskSupervisionService,
    textAttachmentDelivery,
    terminalQuestionsService,
    sideChatService,
    terminalEventService,
    terminalCompletionEventService,
    attentionService,
    terminalRuntimeRegistry,
    tmuxLifecycleCoordinator,
    ptyService,
    tmuxService,
    tmuxOutputWatcher,
    tmuxSocketPathsToCleanOnShutdown,
    terminalEnvironmentSync: environmentSync,
    evolutionActivationStore,
    evolutionAnalysisStore,
    evolutionContextPackStore,
    evolutionToolTokenRegistry,
    evolutionRuntime,
    evolutionService,
    knowledgeInboxService,
    hookDiagnostics,
    experienceService,
    experienceLearning,
    experienceProactiveInjector,
    scheduledTaskRuntime: scheduledTasks.runtime,
    scheduledTaskService: scheduledTasks.service,
    dailyOverviewService,
  };
  return services;
}
