import { isAgyAgentContext } from "@runweave/shared/terminal/agy-agent";
import { isClaudeAgentContext } from "@runweave/shared/terminal/claude-agent";
import { codexHookBelongsToPrimary } from "../../terminal/runtime/codex-context";
import { recoverCodexToolConversation } from "../../terminal/application/codex-tool-conversation";
import { resolveHookPanel } from "../../terminal/application/resolve-hook-panel";
import { isPiAgentContext } from "@runweave/shared/terminal/pi-agent";
import { Router } from "express";
import { z } from "zod";
import type {
  AgentHookStateRequest,
  AgentHookStateResponse,
  TerminalStateResponse,
} from "@runweave/shared/terminal/events";
import { logger } from "../../logging/index";
import type { TerminalSessionManager } from "../../terminal/manager/manager";
import type { TerminalStateService } from "../../terminal/state/terminal-state-service";
import type { AttentionService } from "../../attention/attention-service";
import { buildTerminalStateExplain } from "../../terminal/application/terminal-state-explain";
import { resolveEffectiveTerminalState } from "../../terminal/application/terminal-state-projection";
import type { TmuxService } from "../../terminal/tmux/service";
import type { TerminalActivityDependencies } from "../../terminal/runtime/activity-events";
import type { ActivityEventInput } from "@runweave/shared/activity";
import { existsSync, unlinkSync } from "node:fs";
import {
  recordAgentHookActivity,
  resolveActivityActorAgent,
} from "./state-activity";
export { resolveActivityActorAgent };
import { processTerminalAgentHook } from "../../terminal/application/agent-hook-processor";
import type { TerminalQuestionNotifications } from "../../terminal/questions/notifications";
import type { TerminalQuestionsService } from "../../terminal/questions/service";
import type {
  HookDiagnosticService,
  HookDiagnosticSource,
} from "../../terminal/hook-diagnostics/service";
import type { ExperienceProactiveInjector } from "../../experience/proactive-injector";

const terminalStateLogger = logger.child({ component: "terminal-state" });
const AGENT_HOOKS = ["codex", "claude", "trae", "traecli", "traex", "pi", "agy"] as const;

function boundHookText(value: string): string {
  if (value.length <= 8_000) return value;
  const suffix = "\n...[truncated]";
  let end = 8_000 - suffix.length;
  if (/[\uD800-\uDBFF]/.test(value[end - 1] ?? "")) end -= 1;
  return `${value.slice(0, end)}${suffix}`;
}

const agentHookStateSchema = z
  .object({
    agy: z.custom<import("@runweave/shared/terminal/agy-agent").AgyAgentContext>(isAgyAgentContext).optional(),
    claude: z.custom<import("@runweave/shared/terminal/claude-agent").ClaudeAgentContext>(isClaudeAgentContext).optional(),
    pi: z
      .custom<
        import("@runweave/shared/terminal/pi-agent").PiAgentContext
      >(isPiAgentContext)
      .optional(),
    activityEventId: z.string().uuid().optional(),
    operationId: z.string().trim().min(1).max(256).optional(),
    trajectoryId: z.string().trim().min(1).max(256).optional(),
    parentSpanId: z.string().trim().min(1).max(256).optional(),
    terminalSessionId: z.string().trim().min(1),
    projectId: z.string().trim().min(1).optional(),
    threadId: z.string().trim().min(1).optional(),
    turnId: z.string().trim().min(1).max(256).optional(),
    panelId: z.string().trim().min(1).nullable().optional(),
    tmuxPaneId: z.string().trim().min(1).nullable().optional(),
    commandName: z.string().trim().min(1).nullable().optional(),
    rawHookEvent: z.string().trim().min(1).max(128).optional(),
    sessionSource: z.enum(["startup", "resume"]).optional(),
    query: z.string().transform(boundHookText).optional(),
    response: z.string().transform(boundHookText).optional(),
    agent: z.enum(AGENT_HOOKS),
    hookEvent: z.enum([
      "SessionStart",
      "UserPromptSubmit",
      "Stop",
      "ToolRequested",
      "ToolCompleted",
      "AgentMetadata",
    ]),
    toolUseId: z.string().trim().min(1).max(256).optional(),
    toolName: z.string().trim().min(1).max(256).optional(),
    toolInput: z.unknown().optional(),
    toolResult: z.unknown().optional(),
    toolStepIndex: z.number().int().min(0).safe().optional(),
    userInputStepIndex: z.number().int().min(0).safe().optional(),
    hookBundleSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    toolExecution: z
      .object({
        exitCode: z.number().int().safe().optional(),
        isError: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.hookEvent === "ToolRequested" ||
        value.hookEvent === "ToolCompleted") &&
      (!value.toolUseId || !value.toolName)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Tool hooks require toolUseId and toolName",
        path: ["toolUseId"],
      });
    }
  });

export function createTerminalStateRouter(options: {
  terminalSessionManager: TerminalSessionManager;
  terminalStateService: TerminalStateService;
  tmuxService?: TmuxService;
  attentionService?: AttentionService;
  terminalQuestionsService?: Pick<
    TerminalQuestionsService,
    "findActivePendingQuestion"
  > | null;
}): Router {
  const router = Router();

  router.get("/session/:terminalSessionId/state", async (req, res) => {
    const session = options.terminalSessionManager.getSession(
      req.params.terminalSessionId,
    );
    if (!session) {
      res.status(404).json({ message: "Terminal session not found" });
      return;
    }

    const terminalState = resolveEffectiveTerminalState(
      options.terminalSessionManager,
      options.terminalStateService,
      session,
    );
    const includeExplain =
      req.query.explain === "1" || req.query.explain === "true";
    const includeTrace =
      req.query.trace === "1" || req.query.trace === "true";

    if (includeTrace && (req.query.flush === "1" || req.query.flush === "true")) {
      await options.terminalSessionManager.stateTraceRecorder?.flush(true);
    }

    const payload: TerminalStateResponse =
      includeExplain || includeTrace
        ? {
            terminalState,
            explain: buildTerminalStateExplain({
              terminalSessionManager: options.terminalSessionManager,
              terminalStateService: options.terminalStateService,
              attentionService: options.attentionService,
              terminalQuestionsService: options.terminalQuestionsService,
              session,
              includeTrace,
            }),
          }
        : { terminalState };
    res.json(payload);
  });

  return router;
}

export function createInternalTerminalAgentHookRouter(options: {
  terminalSessionManager: TerminalSessionManager;
  terminalStateService: TerminalStateService;
  hookToken: string | undefined;
  activity?: TerminalActivityDependencies;
  questionNotifications?: TerminalQuestionNotifications;
  terminalQuestionsService?: Pick<TerminalQuestionsService, "observeQuestion">;
  hookDiagnostics?: HookDiagnosticService;
  proactiveInjector?: Pick<ExperienceProactiveInjector, "resolve">;
}): Router {
  const router = Router();
  const hookActivityEvents = new Map<string, ActivityEventInput>();
  const resolveHookTrajectory = async (
    hook: AgentHookStateRequest,
    session?: ReturnType<TerminalSessionManager["getSession"]>,
  ): Promise<AgentHookStateRequest> => {
    if (session) {
      const threadMatched =
        typeof options.terminalSessionManager.resolveTrajectoryIdForThread === "function"
          ? options.terminalSessionManager.resolveTrajectoryIdForThread(
              session.id,
              hook.threadId,
            )
          : undefined;
      const authoritative = threadMatched ?? session.trajectoryId?.trim();
      if (authoritative) {
        return hook.trajectoryId === authoritative
          ? hook
          : { ...hook, trajectoryId: authoritative };
      }
      if (
        session.status !== "exited" &&
        typeof options.terminalSessionManager.ensureSessionTrajectoryId === "function"
      ) {
        const assigned = await options.terminalSessionManager
          .ensureSessionTrajectoryId(session.id)
          .catch(() => undefined);
        if (assigned) return { ...hook, trajectoryId: assigned };
      }
    }
    if (hook.trajectoryId?.trim()) return hook;
    return hook;
  };
  const resolveHookInjection = async (
    hook: AgentHookStateRequest,
    cwd: string | undefined,
  ) => {
    if (!options.proactiveInjector || !cwd) return undefined;
    const budgetMs = 950;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        options.proactiveInjector.resolve(hook, cwd, { signal: controller.signal }),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve(undefined);
          }, budgetMs);
          timer.unref();
        }),
      ]);
    } catch {
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const recordAcceptedDiagnostic = (
    terminalSessionId: string,
    source: HookDiagnosticSource,
  ): void => {
    try {
      options.hookDiagnostics?.recordAccepted(terminalSessionId, source);
    } catch {
      // Diagnostic tracking must remain fail-open.
    }
  };

  router.post("/", async (req, res) => {
    const expectedToken = options.hookToken?.trim();
    const providedToken = String(req.headers["x-runweave-hook-token"] ?? "");
    if (!expectedToken || providedToken !== expectedToken) {
      terminalStateLogger.warn("terminal-state.hook.unauthorized", {
        message: "Terminal agent hook rejected",
      });
      res.status(401).json({ message: "Unauthorized" });
      return;
    }

    const parsed = agentHookStateSchema.safeParse(
      req.body as AgentHookStateRequest,
    );
    if (!parsed.success) {
      terminalStateLogger.warn("terminal-state.hook.invalid", {
        message: "Invalid terminal agent hook body",
        errors: parsed.error.flatten(),
      });
      res.status(400).json({
        message: "Invalid request body",
        errors: parsed.error.flatten(),
      });
      return;
    }

    if (
      parsed.data.hookEvent === "ToolRequested" ||
      parsed.data.hookEvent === "ToolCompleted"
    ) {
      const session = options.terminalSessionManager.getSession(
        parsed.data.terminalSessionId,
      );
      if (!session) {
        res.status(404).json({ message: "Terminal session not found" });
        return;
      }
      if (parsed.data.agent === "codex") {
        const target = resolveHookPanel(options.terminalSessionManager, session.id, parsed.data.panelId ?? null, parsed.data.tmuxPaneId ?? null);
        if (!target.ok || (target.panel && !(await codexHookBelongsToPrimary(target.panel, parsed.data.threadId, false, session)))) {
          res.status(202).json({ disposition: "ignored" });
          return;
        }
        if (target.panel) await recoverCodexToolConversation(options.terminalSessionManager,
          target.panel, parsed.data.threadId, parsed.data.operationId);
        const { hookEvent, toolName, threadId, turnId, toolUseId } = parsed.data;
        const isCodexQuestion = toolName === "request_user_input" || toolName === "functions.request_user_input";
        if (hookEvent === "ToolRequested" && isCodexQuestion && toolUseId) {
          if (target.panel && threadId && turnId) {
            const origin = {
              terminalId: session.id, panelId: target.panel.id, threadId, turnId, itemId: toolUseId,
            };
            options.terminalQuestionsService?.observeQuestion(origin);
            options.questionNotifications?.observe(origin);
          } else {
            options.questionNotifications?.observePrompt({
              terminalId: session.id,
              panelId: target.panel?.id ?? null,
              source: "codex",
              actionKind: "question",
              dedupeKey: `codex:question:${threadId ?? session.id}:${turnId ?? "turn"}:${toolUseId}`,
              title: "Codex 等你回答",
              body: "打开 Runweave 回到原终端确认选项。",
              specificity: 350,
              toolUseId,
            });
          }
        } else if (hookEvent === "ToolCompleted") {
          options.questionNotifications?.resolvePrompt(
            session.id,
            target.panel?.id ?? null,
            "resolved",
            toolUseId ? { toolUseId } : undefined,
          );
        }
      }
      if (parsed.data.agent === "pi" || parsed.data.agent === "claude" || parsed.data.agent === "agy") {
        const result = await processTerminalAgentHook(options, {
          ...parsed.data,
          hookEvent: parsed.data.agent === "claude" || parsed.data.agent === "agy" ? parsed.data.hookEvent : "AgentMetadata",
        });
        if (
          result.status !== "recorded" &&
          !(result.status === "ignored" && result.activityReplayAllowed)
        ) {
          res.status(202).json({ disposition: "ignored" });
          return;
        }
      }
      if (
        session.status !== "exited" &&
        (parsed.data.agent === "codex" ||
          parsed.data.agent === "pi" ||
          parsed.data.agent === "claude" ||
          parsed.data.agent === "agy" ||
          resolveHookPanel(
            options.terminalSessionManager,
            session.id,
            parsed.data.panelId ?? null,
            parsed.data.tmuxPaneId ?? null,
          ).ok)
      ) {
        recordAcceptedDiagnostic(session.id, parsed.data.agent);
      }
      const toolCwd = resolveHookActivityCwd(
        options.terminalSessionManager,
        parsed.data,
      );
      const hookWithTrajectory = await resolveHookTrajectory(
        parsed.data,
        session,
      );
      recordAgentHookActivity(
        options.activity,
        hookWithTrajectory,
        hookActivityEvents,
        toolCwd,
        session,
      );
      const experienceInjection = await resolveHookInjection(
        hookWithTrajectory,
        toolCwd,
      );
      res.status(202).json({
        terminalState: options.terminalStateService.getCurrent(
          session.id,
          session,
        ),
        disposition: "recorded",
        ...(experienceInjection ? { experienceInjection } : {}),
      } satisfies AgentHookStateResponse);
      return;
    }

    // Isolated Dev Session one-shot S5c Stop hook drop fault injection (zero production path).
    const evalDropStopFile = process.env.RUNWEAVE_EVAL_DROP_NEXT_STOP_HOOK_FILE;
    if (
      parsed.data.hookEvent === "Stop" &&
      process.env.RUNWEAVE_DEV_SESSION_ID &&
      evalDropStopFile &&
      existsSync(evalDropStopFile)
    ) {
      try {
        unlinkSync(evalDropStopFile);
        terminalStateLogger.info("terminal-state.hook.eval-dropped-stop", {
          message: "Dropped single Stop hook for isolated Dev Session S5c evaluation",
          terminalSessionId: parsed.data.terminalSessionId,
          agent: parsed.data.agent,
        });
        const session = options.terminalSessionManager.getSession(
          parsed.data.terminalSessionId,
        );
        res.status(202).json({
          terminalState: session
            ? resolveEffectiveTerminalState(
                options.terminalSessionManager,
                options.terminalStateService,
                session,
              )
            : { state: "shell_idle", agent: null },
          disposition: "ignored",
          ignoreReason: "inactive_agent",
        } satisfies AgentHookStateResponse);
        return;
      } catch {
        // Already consumed concurrently; proceed normally.
      }
    }

    const result = await processTerminalAgentHook(options, parsed.data);
    if (result.status === "not_found") {
      res.status(404).json({ message: "Terminal session not found" });
      return;
    }
    if (result.status === "exited") {
      res.status(202).json({
        terminalState: result.terminalState,
        disposition: "exited",
      } satisfies AgentHookStateResponse);
      return;
    }
    if (result.status === "ignored") {
      // App Server and the direct hook share sequencing, but only the direct
      // hook carries Activity content and synchronous proactive injection.
      let experienceInjection:
        | AgentHookStateResponse["experienceInjection"]
        | undefined;
      if (result.activityReplayAllowed) {
        const replayCwd = resolveHookActivityCwd(
          options.terminalSessionManager,
          parsed.data,
        );
        const replaySession = options.terminalSessionManager.getSession(
          result.terminalSessionId,
        );
        const replayHook = await resolveHookTrajectory(
          parsed.data,
          replaySession,
        );
        recordAcceptedDiagnostic(result.terminalSessionId, parsed.data.agent);
        recordAgentHookActivity(
          options.activity,
          replayHook,
          hookActivityEvents,
          replayCwd,
          replaySession,
        );
        experienceInjection = await resolveHookInjection(
          replayHook,
          replayCwd,
        );
      }
      terminalStateLogger.info("terminal-state.hook.ignored", {
        message: "Terminal agent hook ignored because agent is not current",
        terminalSessionId: result.terminalSessionId,
        agent: result.agent,
        hookEvent: result.hookEvent,
        activeCommand: result.activeCommand,
        panelId: result.panelId,
        ignoreReason: result.ignoreReason,
      });
      res.status(202).json({
        terminalState: result.terminalState,
        disposition: "ignored",
        ignoreReason: result.ignoreReason,
        ...(experienceInjection ? { experienceInjection } : {}),
      } satisfies AgentHookStateResponse);
      return;
    }

    recordAcceptedDiagnostic(result.terminalSessionId, parsed.data.agent);

    terminalStateLogger.info("terminal-state.hook.recorded", {
      message: "Terminal agent hook recorded",
      terminalSessionId: result.terminalSessionId,
      agent: result.agent,
      hookEvent: result.hookEvent,
      panelId: result.panelId,
      state: result.terminalState.state,
    });
    const hookCwd = resolveHookActivityCwd(
      options.terminalSessionManager,
      parsed.data,
    );
    const recordedSession = options.terminalSessionManager.getSession(
      result.terminalSessionId,
    );
    const hookWithTrajectory = await resolveHookTrajectory(
      parsed.data.panelId || !result.panelId
        ? parsed.data
        : { ...parsed.data, panelId: result.panelId },
      recordedSession,
    );
    recordAgentHookActivity(
      options.activity,
      hookWithTrajectory,
      hookActivityEvents,
      hookCwd,
      recordedSession,
    );
    const experienceInjection = await resolveHookInjection(
      hookWithTrajectory,
      hookCwd,
    );
    res.status(202).json({
      terminalState: result.terminalState,
      disposition: "recorded",
      panelId: result.panelId,
      ...(experienceInjection ? { experienceInjection } : {}),
    } satisfies AgentHookStateResponse);
  });

  return router;
}

function resolveHookActivityCwd(
  manager: TerminalSessionManager,
  hook: AgentHookStateRequest,
): string | undefined {
  const session = manager.getSession(hook.terminalSessionId);
  if (!session) return undefined;
  if (hook.panelId) {
    const panel = manager.getPanel(hook.panelId);
    return panel?.terminalSessionId === session.id
      ? (panel.cwd ?? undefined)
      : undefined;
  }
  if (hook.tmuxPaneId) {
    const panel = manager
      .listPanels(session.id)
      .find((item) => item.tmuxPaneId === hook.tmuxPaneId);
    return panel?.cwd ?? undefined;
  }
  return session.cwd;
}
