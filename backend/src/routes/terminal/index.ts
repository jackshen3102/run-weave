import { registerContextHandoffRoutes } from "./context-handoff";
import { TerminalContextHandoffService } from "../../terminal/application/context-handoff";
import { registerPrWatch } from "./pr-watch";
import type { PrWatchService } from "../../pr-watch/service";
import { registerTerminalCodeReviewRoutes } from "./code-review";
import type { CodeReviewService } from "../../terminal/code-review/service";
import { registerTerminalVideoPreviewRoutes } from "./preview/video";
import { createTerminalUnreadRouter } from "./unread";
import type { DesktopBadgeAccess } from "../../device-monitor/desktop-badge-access";
import type { TerminalBadges } from "../../device-monitor/terminal-badges";
import { registerTerminalQuestionRoutes } from "./questions";
import { registerTerminalAgentForkRoutes } from "./agent-fork";
import { TerminalAgentForkService } from "../../terminal/application/agent-fork";
import { registerTerminalTaskRoutes } from "./tasks";
import {
  TerminalTaskError,
  type TerminalTaskService,
} from "../../terminal/tasks/service";
import { registerTerminalConversationRoutes } from "./conversation";
import { registerTerminalScrollbackRoutes } from "./scrollback";
import { registerTerminalWaitRoutes } from "./wait";
import type { AttentionService } from "../../attention/attention-service";
import { TerminalWaitService } from "../../terminal/application/terminal-wait-service";
import type { TerminalQuestionsService } from "../../terminal/questions/service";
import type { TerminalTextAttachmentDelivery } from "../../terminal/attachments/text-attachment-delivery";
import { registerTerminalSessionUpdateRoute } from "./sessions/update";
import { Router } from "express";
import { registerBrowserAssistanceRoutes } from "./browser-assistance";
import { z } from "zod";
import type { TerminalCompletionEventListResponse } from "@runweave/shared/terminal/events";
import type {
  CreateTerminalSessionRequest,
  CreateTerminalSessionResponse,
  TerminalSessionStatusQuery,
} from "@runweave/shared/terminal/session";
import type { AuthService } from "../../auth/service";
import {
  recordTerminalSessionDeleted,
  type TerminalActivityDependencies,
} from "../../terminal/runtime/activity-events";
import { logger } from "../../logging/index";
import type { TerminalSessionManager } from "../../terminal/manager/manager";
import { registerTerminalPreviewRoutes } from "./preview/index";
import { registerTerminalProjectRoutes } from "./projects/index";
import { registerTerminalProjectContextRoutes } from "./projects/context";
import type { TerminalWorktreeDeletionOwnerHooks } from "../../terminal/workspace-service/worktree-deletion";
import { registerTerminalTmuxOrphanRoutes } from "./sessions/tmux-orphan";
import type { PtyService } from "../../terminal/runtime/pty-service";
import type { TerminalRuntimeRegistry } from "../../terminal/runtime/registry";
import type { TerminalCompletionEventService } from "../../terminal/completion/event-service";
import type { TerminalEventService } from "../../terminal/state/terminal-event-service";
import type { TerminalStateService } from "../../terminal/state/terminal-state-service";
import {
  isTmuxBackedSession,
  readTerminalScrollback,
  readTerminalScrollbackCapture,
} from "../../terminal/runtime/launcher";
import { deleteTerminalSession } from "../../terminal/application/delete-session";
import type { TmuxService } from "../../terminal/tmux/service";
import type { TmuxOutputWatcher } from "../../terminal/tmux/output-watcher";
import type { TerminalQuickInputService } from "../../terminal/quick-input/service";
import type { ScheduledTaskService } from "../../scheduled-tasks/service";
import {
  toHistoryPayload,
  toPanelWorkspacePayload,
  toSessionListItem,
  toStatusPayload,
} from "../../terminal/application/payloads";
import { resolveEffectiveTerminalState } from "../../terminal/application/terminal-state-projection";
import {
  createTerminalSessionSchema,
  sanitizeTerminalError,
  TerminalCreateDefaultsError,
} from "./sessions/helpers";
import { registerTerminalTicketRoutes } from "./input/ticket";
import { registerTerminalPrototypeGalleryRoutes } from "./preview/gallery";
import { registerTerminalHtmlPreviewRoutes } from "./preview/html";
import { registerTerminalQuickInputRoutes } from "./input/quick";
import { registerTerminalInputRoutes } from "./input/index";
import {
  registerTerminalPanelRoutes,
  resolvePanelTarget,
} from "./panels/index";
import type { WorkspaceServiceManager } from "../../terminal/workspace-service/manager";
import { createTerminalSession } from "../../terminal/application/create-session";
import {
  getTerminalAgentSettings,
  updateTerminalAgentSettings,
  TerminalAgentSettingsError,
} from "../../terminal/runtime/terminal-agent-settings";
import type { AgentModelCatalogService } from "../../agent-model-catalog/service";
import type { AgentProfilesService } from "../../agent-profiles/service";
import type { TaskSupervisionService } from "../../task-supervision/service";
import type { TrajectoryService } from "../../trajectory";
import { sendTerminalPanelRouteError } from "./panels/common";

const terminalLogger = logger.child({ component: "terminal" });

async function readTerminalHistory(
  session: NonNullable<ReturnType<TerminalSessionManager["getSession"]>>,
  terminalSessionManager: TerminalSessionManager,
  tmuxService: TmuxService | undefined,
  terminalEventService: TerminalEventService | undefined,
) {
  if (!tmuxService || !isTmuxBackedSession(session)) {
    return readTerminalScrollbackCapture(
      session,
      terminalSessionManager,
      tmuxService,
      "history",
    );
  }

  const target = tmuxService.buildTarget(session.id);
  try {
    if (!(await tmuxService.hasSession(target))) {
      return { data: await terminalSessionManager.readScrollback(session.id) };
    }
    const { paneTarget } = await resolvePanelTarget(
      terminalSessionManager,
      session,
      { tmuxService, terminalEventService },
      {},
      "default-history",
    );
    const capture = await tmuxService.capturePane(paneTarget);
    return { data: capture.data, sourceCols: capture.sourceCols };
  } catch (error) {
    terminalLogger.warn("terminal.session.history.tmux-fallback", {
      message: "Terminal history fell back to persisted scrollback",
      terminalSessionId: session.id,
      error,
    });
    return { data: await terminalSessionManager.readScrollback(session.id) };
  }
}

export function createTerminalRouter(
  terminalSessionManager: TerminalSessionManager,
  options?: {
    attentionService?: AttentionService;
    terminalBadges?: TerminalBadges | null;
    desktopBadgeAccess?: DesktopBadgeAccess | null;
    terminalTaskService?: TerminalTaskService;
    prWatchService?: PrWatchService;
    codeReviewService?: CodeReviewService;
    textAttachmentDelivery?: TerminalTextAttachmentDelivery;
    terminalQuestionsService?: TerminalQuestionsService;
    ptyService?: PtyService;
    runtimeRegistry?: TerminalRuntimeRegistry;
    tmuxService?: TmuxService;
    tmuxOutputWatcher?: TmuxOutputWatcher;
    authService?: AuthService;
    completionEventService?: TerminalCompletionEventService;
    terminalEventService?: TerminalEventService;
    terminalStateService?: TerminalStateService;
    quickInputService?: TerminalQuickInputService;
    scheduledTaskService?: ScheduledTaskService;
    activity?: TerminalActivityDependencies;
    worktreeDeletionOwnerHooks?: TerminalWorktreeDeletionOwnerHooks;
    workspaceServiceManager?: WorkspaceServiceManager;
    agentModelCatalogService?: AgentModelCatalogService;
    agentProfilesService?: AgentProfilesService;
    taskSupervisionService?: TaskSupervisionService;
    trajectoryService?: TrajectoryService;
  },
): Router {
  const router = Router();
  if (options?.prWatchService) registerPrWatch(router, options.prWatchService);
  router.use("/unread", createTerminalUnreadRouter(
    options?.terminalBadges ?? null, options?.desktopBadgeAccess ?? null, options?.authService,
  ));
  router.post("/session/:id/completion-viewed", async (req, res) => {
    const parsed = z.object({
      completionRevision: z.number().int().nonnegative(),
      panelIds: z.array(z.string().min(1)).max(100),
    }).strict().safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ message: "Invalid completion view" }); return; }
    const session = terminalSessionManager.getSession(req.params.id);
    if (!session) { res.status(404).json({ message: "Terminal session not found" }); return; }
    if (parsed.data.completionRevision > session.completionRevision) {
      res.status(409).json({ message: "Completion revision is not available" }); return;
    }
    try {
      await terminalSessionManager.feishuNotifications.viewed(session.id, parsed.data.completionRevision, parsed.data.panelIds);
      res.status(204).end();
    } catch (error) {
      terminalLogger.warn("terminal.completion-viewed.failed", { error });
      res.status(503).json({ message: "Completion view could not be saved" });
    }
  });
  registerTerminalTaskRoutes(router, options?.terminalTaskService);
  registerTerminalCodeReviewRoutes(router, options?.codeReviewService);
  registerTerminalQuestionRoutes(
    router,
    options?.terminalQuestionsService,
    options?.authService,
    () => terminalSessionManager.mobileReplies,
  );
  registerContextHandoffRoutes(
    router,
    new TerminalContextHandoffService(
      terminalSessionManager,
      options ?? {},
      options?.textAttachmentDelivery,
      options?.taskSupervisionService
        ? (sessionId) => options.taskSupervisionService!.getTerminalGoalSummary(sessionId)
        : undefined,
      options?.trajectoryService
        ? (sessionId) =>
            options.trajectoryService!.getDigestMarkdownByTerminal(sessionId, {
              maxBytes: 2_048,
              onlyCrossTerminal: true,
            })
        : undefined,
    ),
  );
  registerTerminalAgentForkRoutes(router, new TerminalAgentForkService(terminalSessionManager, options ?? {}));

  const agentSettingsUpdateSchema = z.object({
    panelId: z.string().min(1).nullable(),
    threadId: z.string().min(1).nullable(),
    expectedRevision: z.string().min(1),
    model: z.string().min(1),
    reasoningEffort: z.string().min(1),
  }).strict();
  const sendAgentSettingsError = (res: Parameters<typeof sendTerminalPanelRouteError>[0], error: unknown) => {
    if (error instanceof TerminalAgentSettingsError) {
      res.status(error.status).json({ code: error.code, message: error.message });
    } else if (!sendTerminalPanelRouteError(res, error)) {
      terminalLogger.warn("terminal.agent-settings.failed", { error });
      res.status(503).json({ code: "agent_settings_unavailable", message: "Agent 设置暂不可用" });
    }
  };
  router.get("/session/:id/agent-settings", async (req, res) => {
    try {
      const session = terminalSessionManager.getSession(req.params.id);
      if (!session) { res.status(404).json({ code: "agent_settings_unavailable", message: "终端不存在" }); return; }
      if (!options?.tmuxService) { res.status(503).json({ code: "agent_settings_unavailable", message: "终端服务不可用" }); return; }
      const panelId = typeof req.query.panelId === "string" ? req.query.panelId : undefined;
      res.json(await getTerminalAgentSettings(
        terminalSessionManager, options.tmuxService, session, panelId, options.agentModelCatalogService, options.runtimeRegistry,
      ));
    } catch (error) { sendAgentSettingsError(res, error); }
  });
  router.put("/session/:id/agent-settings", async (req, res) => {
    const parsed = agentSettingsUpdateSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ code: "invalid_request", message: "模型设置参数无效" }); return; }
    try {
      const session = terminalSessionManager.getSession(req.params.id);
      if (!session) { res.status(404).json({ code: "agent_settings_unavailable", message: "终端不存在" }); return; }
      if (!options?.tmuxService) { res.status(503).json({ code: "agent_settings_unavailable", message: "终端服务不可用" }); return; }
      res.json(await updateTerminalAgentSettings(
        terminalSessionManager, options.tmuxService, session, parsed.data, options.agentModelCatalogService, options.runtimeRegistry,
      ));
    } catch (error) { sendAgentSettingsError(res, error); }
  });

  registerTerminalProjectRoutes(router, terminalSessionManager, {
    runtimeRegistry: options?.runtimeRegistry,
    tmuxService: options?.tmuxService,
    tmuxOutputWatcher: options?.tmuxOutputWatcher,
    terminalEventService: options?.terminalEventService,
    workspaceServiceManager: options?.workspaceServiceManager,
  });
  registerTerminalProjectContextRoutes(router, terminalSessionManager, {
    ptyService: options?.ptyService,
    runtimeRegistry: options?.runtimeRegistry,
    terminalStateService: options?.terminalStateService,
    terminalEventService: options?.terminalEventService,
    tmuxService: options?.tmuxService,
    tmuxOutputWatcher: options?.tmuxOutputWatcher,
    activity: options?.activity,
    ownerHooks: options?.worktreeDeletionOwnerHooks,
    agentProfilesService: options?.agentProfilesService,
  });
  registerTerminalPreviewRoutes(router, terminalSessionManager);
  registerTerminalConversationRoutes(router, terminalSessionManager, options?.tmuxService);
  registerTerminalScrollbackRoutes(router, terminalSessionManager, {
    tmuxService: options?.tmuxService,
    terminalEventService: options?.terminalEventService,
  });

  const reorderSessionsSchema = z
    .object({
      projectId: z.string().trim().min(1),
      orderedIds: z.array(z.string().min(1)).min(1),
    })
    .strict();

  router.put("/session/reorder", async (req, res) => {
    const parsed = reorderSessionsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        message: "Invalid request body",
        errors: parsed.error.flatten(),
      });
      return;
    }

    try {
      await terminalSessionManager.reorderSessions(
        parsed.data.projectId,
        parsed.data.orderedIds,
      );
      res.status(204).send();
    } catch (error) {
      terminalLogger.error("terminal.session.reorder.failed", {
        message: "Terminal session reorder failed",
        error,
      });
      res.status(500).json({
        message: "Terminal session reorder failed",
        error: String(error),
      });
    }
  });

  router.get("/session", (_req, res) => {
    const payload = terminalSessionManager
      .listSessions()
      .map((session) =>
        toSessionListItem(
          session,
          resolveEffectiveTerminalState(
            terminalSessionManager,
            options?.terminalStateService,
            session,
          ),
          toPanelWorkspacePayload(terminalSessionManager, session.id),
        ),
      );

    res.json(payload);
  });

  router.get("/completion-events", (req, res) => {
    const after =
      typeof req.query.after === "string" && req.query.after.trim()
        ? req.query.after.trim()
        : null;
    const payload: TerminalCompletionEventListResponse = {
      events: options?.completionEventService?.listAfter(after) ?? [],
    };
    res.json(payload);
  });

  registerTerminalTicketRoutes(router, terminalSessionManager, {
    authService: options?.authService,
    terminalEventService: options?.terminalEventService,
  });
  registerTerminalPrototypeGalleryRoutes(
    router,
    terminalSessionManager,
    options?.authService,
  );
  registerTerminalHtmlPreviewRoutes(router, terminalSessionManager, options?.authService);
  registerTerminalVideoPreviewRoutes(router, terminalSessionManager, options?.authService);
  if (options?.quickInputService) {
    registerTerminalQuickInputRoutes(router, options.quickInputService, options.scheduledTaskService);
  }
  registerTerminalPanelRoutes(router, terminalSessionManager, {
    ptyService: options?.ptyService,
    runtimeRegistry: options?.runtimeRegistry,
    tmuxService: options?.tmuxService,
    tmuxOutputWatcher: options?.tmuxOutputWatcher,
    terminalEventService: options?.terminalEventService,
    terminalStateService: options?.terminalStateService,
  });

  router.post("/session", async (req, res) => {
    const parsed = createTerminalSessionSchema.safeParse(
      req.body as CreateTerminalSessionRequest,
    );
    if (!parsed.success) {
      res.status(400).json({
        message: "Invalid request body",
        errors: parsed.error.flatten(),
      });
      return;
    }

    try {
      terminalLogger.info("terminal.session.create.requested", {
        message: "Terminal session create requested",
        projectId: parsed.data.projectId,
        runtimePreference: parsed.data.runtimePreference ?? "auto",
        cwdProvided: Boolean(parsed.data.cwd),
        commandProvided: Boolean(parsed.data.command),
      });
      const session = await createTerminalSession(
        terminalSessionManager,
        parsed.data,
        {
          ptyService: options?.ptyService,
          runtimeRegistry: options?.runtimeRegistry,
          tmuxService: options?.tmuxService,
          tmuxOutputWatcher: options?.tmuxOutputWatcher,
          terminalEventService: options?.terminalEventService,
          terminalStateService: options?.terminalStateService,
          activity: options?.activity,
        },
      );
      const payload: CreateTerminalSessionResponse = {
        terminalSessionId: session.id,
        terminalUrl: `/terminal/${session.id}`,
      };
      res.status(201).json(payload);
    } catch (error) {
      if (error instanceof TerminalCreateDefaultsError) {
        res.status(error.statusCode).json({ message: error.message });
        return;
      }
      const sanitizedError = sanitizeTerminalError(error);
      terminalLogger.error("terminal.session.create.failed", {
        message: "Create terminal session failed",
        error: sanitizedError,
      });
      res.status(500).json({
        message: "Failed to create terminal session",
        error: sanitizedError,
      });
    }
  });

  registerTerminalTmuxOrphanRoutes(
    router,
    terminalSessionManager,
    options?.tmuxService,
  );

  router.get("/session/:id/history", async (req, res) => {
    const session = terminalSessionManager.getSession(req.params.id);
    if (!session) {
      res.status(404).json({ message: "Terminal session not found" });
      return;
    }

    const historyScrollback = await readTerminalHistory(
      session,
      terminalSessionManager,
      options?.tmuxService,
      options?.terminalEventService,
    );

    res.json(
      toHistoryPayload(
        session,
        historyScrollback.data,
        historyScrollback.sourceCols,
      ),
    );
  });

  router.get("/session/:id", async (req, res) => {
    const session = terminalSessionManager.getSession(req.params.id);
    if (!session) {
      res.status(404).json({ message: "Terminal session not found" });
      return;
    }

    const query: TerminalSessionStatusQuery = { includeScrollback: req.query.includeScrollback !== "false" };
    res.json(
      toStatusPayload(
        session,
        query.includeScrollback ? await readTerminalScrollback(
          session,
          terminalSessionManager,
          options?.tmuxService,
          "live",
        ) : "",
      ),
    );
  });

  registerTerminalSessionUpdateRoute(router, terminalSessionManager, options?.terminalStateService, options?.terminalEventService);
  registerTerminalInputRoutes(router, terminalSessionManager, options);
  registerTerminalWaitRoutes(
    router,
    terminalSessionManager,
    new TerminalWaitService(terminalSessionManager, options ?? {}),
    options?.authService,
  );
  registerBrowserAssistanceRoutes(router, terminalSessionManager, options);

  const closeSessionWithChildrenSchema = z
    .object({
      childSubtasks: z.enum(["close", "unbind"]),
      expectedChildren: z
        .array(
          z
            .object({
              taskId: z.string().trim().min(1).max(160),
              terminalSessionId: z.string().trim().min(1).max(160),
              control: z.enum(["supervisor", "human"]),
            })
            .strict(),
        )
        .max(64),
    })
    .strict();

  router.post("/session/:id/close", async (req, res) => {
    const parsed = closeSessionWithChildrenSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        code: "invalid_request",
        message: "Invalid close session request",
        errors: parsed.error.flatten(),
      });
      return;
    }
    if (!options?.terminalTaskService) {
      res.status(503).json({
        code: "terminal_task_unavailable",
        message: "Terminal task service unavailable",
      });
      return;
    }
    try {
      const outcome =
        await options.terminalTaskService.closeSourceSessionWithChildren(
          req.params.id,
          parsed.data,
        );
      if (!outcome) {
        res.status(404).json({
          code: "session_not_found",
          message: "Terminal session not found",
        });
        return;
      }
      res.json(outcome);
    } catch (error) {
      if (error instanceof TerminalTaskError) {
        res.status(error.status).json({
          ...(error.details ?? {}),
          code: error.code,
          message: error.message,
        });
        return;
      }
      terminalLogger.error("terminal.session.close.failed", {
        message: "Terminal session close failed",
        terminalSessionId: req.params.id,
        error,
      });
      res.status(500).json({
        code: "session_close_failed",
        message: "Failed to close terminal session",
        error: String(error),
      });
    }
  });

  router.delete("/session/:id", async (req, res) => {
    const session = terminalSessionManager.getSession(req.params.id);
    terminalLogger.info("terminal.session.delete.started", {
      message: "Terminal session delete started",
      terminalSessionId: req.params.id,
      existed: Boolean(session),
    });
    try {
      const deleted = await deleteTerminalSession(req.params.id, {
        ...options,
        terminalSessionManager,
      });
      if (!deleted) {
        res.status(404).json({ message: "Terminal session not found" });
        return;
      }
    } catch (error) {
      terminalLogger.error("terminal.session.delete.failed", {
        message: "Terminal session delete failed",
        terminalSessionId: req.params.id,
        error,
      });
      res.status(500).json({
        message: "Failed to delete terminal session",
        error: String(error),
      });
      return;
    }

    options?.terminalEventService?.record({
      kind: "terminal_session_deleted",
      terminalSessionId: req.params.id,
      projectId: session?.projectId ?? null,
      payload: {
        terminalSessionId: req.params.id,
        projectId: session?.projectId ?? null,
      },
    });
    recordTerminalSessionDeleted(options?.activity, session);
    res.status(204).send();
  });

  return router;
}
