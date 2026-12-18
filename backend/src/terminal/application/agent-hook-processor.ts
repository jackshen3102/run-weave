import { syncAgentThreadMetadata } from "./agent-hook-thread-metadata";
import {
  observeAgyMobilePrompt,
  observeClaudeMobilePrompt,
  observePiMobilePrompt,
} from "./agent-hook-mobile-prompts";
import { recordAgyHookContext, withAgyHookQueue } from "./agy-hook-lifecycle";
import { recordClaudeHookContext, withClaudeHookQueue } from "./claude-hook-lifecycle";
import { isAgyAgentContext } from "@runweave/shared/terminal/agy-agent";
import { isClaudeAgentContext } from "@runweave/shared/terminal/claude-agent";
import { resolveHookPanel } from "./resolve-hook-panel";
import { codexHookBelongsToPrimary } from "../runtime/codex-context";
import { readCodexRolloutSessionMeta } from "../runtime/codex-rollout-meta";
import { isPiAgentContext, isNewerPiContext } from "@runweave/shared/terminal/pi-agent";
import { isDeepStrictEqual } from "node:util";
import type { TerminalState } from "@runweave/shared/terminal/state";
import type {
  ProcessTerminalAgentHookContext,
  ProcessTerminalAgentHookInput,
  ProcessTerminalAgentHookResult,
} from "./agent-hook-types";
export type {
  ProcessTerminalAgentHookContext,
  ProcessTerminalAgentHookInput,
  ProcessTerminalAgentHookResult,
} from "./agent-hook-types";
import { logger } from "../../logging/index";
import {
  AI_COMPLETION_ACTIVE_COMMAND_GRACE_MS,
  getCompletionSourceForCommand,
  isCompletionSourceAllowedForCommand,
} from "../completion/source-gate";
import type { TerminalSessionManager } from "../manager/manager";
import {
  aggregatePanelTerminalState,
  getTerminalSessionAgent,
  resolveAgentHookTerminalState,
  type TerminalStateService,
} from "../state/terminal-state-service";
import { acknowledgeTerminalPrompt } from "../runtime/input-admission";
import { isWrapperActiveCommand } from "../tmux/node-wrapped-command";
import { persistNodeWrapperAgentIdentity } from "./node-wrapper-agent-identity";
import { RUNWEAVE_TASK_RESULT_PREFIX } from "@runweave/shared/terminal/task";
import type { TerminalStateTraceEnvSnapshot } from "@runweave/shared/terminal/events";
import type { TerminalStateObservationPort } from "../state/observation-port";
import { hashTraceIdentifier, recordAgentHookTraceResult, snapshotTraceProjectionForManager } from "../state/terminal-state-trace";

const agentHookProcessorLogger = logger.child({
  component: "terminal-agent-hook",
});

export async function processTerminalAgentHook(
  ...args: Parameters<typeof processTerminalAgentHookUnlocked>
): Promise<ProcessTerminalAgentHookResult> {
  const [options, input] = args;
  const processHook = () => processTerminalAgentHookUnlocked(...args);
  return input.agent === "claude"
    ? withClaudeHookQueue(options.terminalSessionManager, input.terminalSessionId, processHook)
    : input.agent === "agy"
      ? withAgyHookQueue(options.terminalSessionManager, input.terminalSessionId, processHook)
      : processHook();
}

async function processTerminalAgentHookUnlocked(
  options: {
    terminalSessionManager: TerminalSessionManager;
    terminalStateService: TerminalStateService;
    observationPort?: TerminalStateObservationPort;
  },
  input: ProcessTerminalAgentHookInput,
  context: ProcessTerminalAgentHookContext = {},
): Promise<ProcessTerminalAgentHookResult> {
  const nowMs = options.observationPort?.nowMs?.() ?? Date.now();
  const previousProjection = snapshotTraceProjectionForManager(options.terminalSessionManager, input.terminalSessionId);
  const traceEnv: TerminalStateTraceEnvSnapshot = {
    nowMs,
    ...(context.codexNativeTurn ? { codexRolloutMeta: { isSubagent: false, nativeTurnPhase: context.codexNativeTurn.phase, turnIdHash: hashTraceIdentifier(context.codexNativeTurn.turnId) } } : {}),
  };
  let reasonDetail: "subagent_filtered" | "agy_waiting_subagents" | "osc_child_cleared" | null = null;
  const result = await processTerminalAgentHookCore(options, input, context, traceEnv, (d) => { reasonDetail = d; });
  recordAgentHookTraceResult({ manager: options.terminalSessionManager, input, traceEnv, reasonDetail, previousProjection, result });
  return result;
}

async function processTerminalAgentHookCore(
  options: {
    terminalSessionManager: TerminalSessionManager;
    terminalStateService: TerminalStateService;
    observationPort?: TerminalStateObservationPort;
  },
  input: ProcessTerminalAgentHookInput,
  context: ProcessTerminalAgentHookContext = {},
  traceEnv: TerminalStateTraceEnvSnapshot = { nowMs: Date.now() },
  setReasonDetail?: (detail: "subagent_filtered" | "agy_waiting_subagents" | "osc_child_cleared" | null) => void,
): Promise<ProcessTerminalAgentHookResult> {
  let session = options.terminalSessionManager.getSession(
    input.terminalSessionId,
  );
  if (!session) {
    return {
      status: "not_found",
      terminalSessionId: input.terminalSessionId,
    };
  }
  if (session.status === "exited") {
    return {
      status: "exited",
      terminalSessionId: session.id,
      terminalState: options.terminalStateService.getCurrent(
        session.id,
        session,
      ),
    };
  }

  // Old Toolkit hooks carry no native process identity and remain non-authoritative.
  if (input.agent === "claude" && (!isClaudeAgentContext(input.claude) || input.claude.sessionId !== input.threadId)) {
    return {
      status: "ignored", terminalSessionId: session.id, agent: input.agent,
      hookEvent: input.hookEvent, activeCommand: session.activeCommand,
      terminalState: options.terminalStateService.getCurrent(session.id, session),
      panelId: null, ignoreReason: "agent_lifecycle_unavailable",
    };
  }
  if (input.agent === "agy" && (!isAgyAgentContext(input.agy) || input.agy.conversationId !== input.threadId)) {
    return {
      status: "ignored", terminalSessionId: session.id, agent: input.agent,
      hookEvent: input.hookEvent, activeCommand: session.activeCommand,
      terminalState: options.terminalStateService.getCurrent(session.id, session),
      panelId: null, ignoreReason: "agent_lifecycle_unavailable",
    };
  }

  const panelResolution = resolveHookPanel(options.terminalSessionManager, session.id, input.panelId ?? null, input.tmuxPaneId ?? null);
  const runningPanelCount = options.terminalSessionManager.listPanels(session.id).filter((c) => c.status === "running").length;
  traceEnv.paneLookup = {
    resolvedPanelId: panelResolution.ok ? (panelResolution.panel?.id ?? null) : null,
    runningPanelCount,
  };
  if (!panelResolution.ok) {
    return {
      status: "ignored",
      terminalSessionId: session.id,
      agent: input.agent,
      hookEvent: input.hookEvent,
      activeCommand: session.activeCommand,
      terminalState: options.terminalStateService.getCurrent(
        session.id,
        session,
      ),
      panelId: null,
      ignoreReason: "panel_identity_mismatch",
    };
  }
  const panel = panelResolution.panel;
  if (input.agent === "codex") {
    const codexThreadId = input.threadId?.trim() || null;
    const rolloutMeta = input.subagentHint?.isSubagent
      ? { isSubagent: true, parentThreadId: input.subagentHint.parentThreadId ?? null }
      : options.observationPort?.readCodexRolloutMeta && codexThreadId
        ? options.observationPort.readCodexRolloutMeta(codexThreadId)
        : codexThreadId ? await readCodexRolloutSessionMeta(codexThreadId) : null;
    if (rolloutMeta?.isSubagent) {
      traceEnv.codexRolloutMeta = { ...traceEnv.codexRolloutMeta, isSubagent: true, parentThreadIdHash: hashTraceIdentifier(rolloutMeta.parentThreadId ?? null) };
      setReasonDetail?.("subagent_filtered");
      return { status: "ignored", terminalSessionId: session.id, agent: input.agent, hookEvent: input.hookEvent, activeCommand: panel?.activeCommand ?? session.activeCommand, terminalState: options.terminalStateService.getCurrent(session.id, session), panelId: panel?.id ?? null, ignoreReason: "codex_context_mismatch" };
    }
  }
  if (panel && input.agent === "codex" &&
      !(await codexHookBelongsToPrimary(panel, input.threadId, input.hookEvent === "SessionStart", session, options.observationPort))) {
    return {
      status: "ignored", terminalSessionId: session.id, agent: input.agent,
      hookEvent: input.hookEvent, activeCommand: panel.activeCommand,
      terminalState: options.terminalStateService.getCurrent(session.id, session),
      panelId: panel.id, ignoreReason: "codex_context_mismatch",
    };
  }

  const hookThreadId = input.threadId?.trim() || null;
  const currentThreadOwner = panel ?? session;
  const lastThreadOwner =
    panel?.lastThreadId || panel?.lastThreadProvider ? panel : session;
  const persistedLastThreadProvider =
    lastThreadOwner.lastThreadProvider ??
    (lastThreadOwner.lastThreadId ? "codex" : null);
  const resumedLastThreadIdentityMatched = Boolean(
    input.agent !== "claude" &&
    input.hookEvent === "UserPromptSubmit" &&
    hookThreadId &&
    !currentThreadOwner.threadId &&
    !currentThreadOwner.threadProvider &&
    lastThreadOwner.lastThreadId === hookThreadId &&
    persistedLastThreadProvider === input.agent,
  );
  const operationGenerationTracked = Boolean(
    panel
      ? options.terminalSessionManager.hasPanelAgentOperationGeneration(
          session.id,
          panel.id,
        )
      : options.terminalSessionManager.hasSessionAgentPreparation(session.id),
  );
  const operationIdentityMatched = Boolean(
    panel &&
    input.operationId &&
    options.terminalSessionManager.matchesPanelAgentOperationGeneration(
      session.id,
      panel.id,
      input.operationId,
      input.agent,
    ),
  );
  const trustedCurrentThreadIdentityMatched = Boolean(
    context.currentThreadIdentityMatched || resumedLastThreadIdentityMatched,
  );
  if (
    operationGenerationTracked &&
    !operationIdentityMatched &&
    !trustedCurrentThreadIdentityMatched
  ) {
    return {
      status: "ignored",
      terminalSessionId: session.id,
      agent: input.agent,
      hookEvent: input.hookEvent,
      activeCommand: session.activeCommand,
      terminalState:
        panel?.terminalState ??
        session.terminalState ??
        ({ state: "shell_idle", agent: null } satisfies TerminalState),
      panelId: panel?.id ?? null,
      ignoreReason: "operation_identity_mismatch",
    };
  }
  const currentThreadIdentityMatched =
    operationIdentityMatched || trustedCurrentThreadIdentityMatched;

  const sessionAgent = getTerminalSessionAgent(session);
  const panelAgent = panel ? getTerminalSessionAgent(panel) : null;
  const activeAgent = panel ? panelAgent : sessionAgent;
  const threadOwner =
    panel?.threadId || panel?.threadProvider ? panel : session;
  const currentThreadProvider =
    threadOwner.threadProvider ?? (threadOwner.threadId ? "codex" : null);
  const expectedProvider = activeAgent ?? currentThreadProvider;
  if (
    !currentThreadIdentityMatched &&
    expectedProvider &&
    !isCompletionSourceAllowedForCommand(input.agent, expectedProvider)
  ) {
    return {
      status: "ignored",
      terminalSessionId: session.id,
      agent: input.agent,
      hookEvent: input.hookEvent,
      activeCommand: session.activeCommand,
      terminalState: options.terminalStateService.getCurrent(
        session.id,
        session,
      ),
      panelId: panel?.id ?? null,
      ignoreReason: "agent_identity_mismatch",
    };
  }
  const effectiveAgent = currentThreadIdentityMatched
    ? input.agent
    : panel &&
        panelAgent &&
        isCompletionSourceAllowedForCommand(input.agent, panel.activeCommand)
      ? panelAgent
      : sessionAgent &&
          isCompletionSourceAllowedForCommand(
            input.agent,
            session.activeCommand,
          )
        ? sessionAgent
        : input.agent;
  const targetActiveCommand = panel?.activeCommand ?? session.activeCommand;
  const recentAgentActivity =
    options.terminalSessionManager.getRecentAgentActivity(
      session.id,
      panel?.id ?? null,
    );
  const targetCommandSource = getCompletionSourceForCommand(
    targetActiveCommand,
  );
  const reportedCommandMatchesCurrentTarget =
    targetCommandSource === input.agent &&
    targetCommandSource ===
      getCompletionSourceForCommand(input.commandName ?? null);
  const currentCommandMatches =
    isCompletionSourceAllowedForCommand(input.agent, targetActiveCommand) ||
    reportedCommandMatchesCurrentTarget ||
    sessionAgent === effectiveAgent ||
    panelAgent === effectiveAgent;
  const graceCommandMatches =
    input.hookEvent === "Stop" &&
    targetActiveCommand === null &&
    recentAgentActivity?.phase === "grace" &&
    recentAgentActivity.source === input.agent &&
    recentAgentActivity.clearedAt !== null &&
    (recentAgentActivity.operationId === null
      ? !operationGenerationTracked
      : recentAgentActivity.operationId === input.operationId) &&
    (options.observationPort?.nowMs?.() ?? Date.now()) - recentAgentActivity.clearedAt <=
      AI_COMPLETION_ACTIVE_COMMAND_GRACE_MS;
  const currentTargetState =
    panel?.terminalState ??
    options.terminalStateService.getCurrent(session.id, session);
  const activeRunningStopMatchesThread =
    input.hookEvent === "Stop" && currentTargetState.state === "agent_running" && currentTargetState.agent === effectiveAgent &&
    Boolean(hookThreadId && currentThreadOwner.threadId === hookThreadId && (currentThreadOwner.threadProvider ?? "codex") === effectiveAgent);
  const canFallbackToCurrentStateAgent =
    (input.hookEvent !== "Stop" && currentTargetState.agent === effectiveAgent) || activeRunningStopMatchesThread;

  if (
    input.hookEvent !== "SessionStart" &&
    !currentThreadIdentityMatched &&
    !currentCommandMatches &&
    !graceCommandMatches &&
    !canFallbackToCurrentStateAgent
  ) {
    return {
      status: "ignored",
      terminalSessionId: session.id,
      agent: effectiveAgent,
      hookEvent: input.hookEvent,
      activeCommand: session.activeCommand,
      terminalState: currentTargetState,
      panelId: panel?.id ?? null,
      ignoreReason: "inactive_agent",
    };
  }

  if (effectiveAgent === "codex") {
    const turn = context.codexNativeTurn;
    if (turn?.phase === "start" && hookThreadId) {
      currentThreadOwner.codexNativeTurn = { threadId: hookThreadId, turnId: turn.turnId };
    } else if (!context.lifecycleObservation && (input.hookEvent === "UserPromptSubmit" || input.hookEvent === "SessionStart")) {
      delete currentThreadOwner.codexNativeTurn;
      if (panel) delete panel.oscNativeTurnEndedAt;
    }
  }
  const activeCodexTurn = currentThreadOwner.codexNativeTurn;
  const verifiedCodexTurnEnd = effectiveAgent === "codex" && context.codexNativeTurn?.phase === "end" &&
    activeCodexTurn?.threadId === hookThreadId && activeCodexTurn.turnId === context.codexNativeTurn.turnId;

  let stateHookEvent = input.hookEvent;
  let agyAlreadyRunning = false;
  if (input.agent === "agy" && isAgyAgentContext(input.agy)) {
    const result = await recordAgyHookContext(options.terminalSessionManager, session, panel ?? null, input.agy, options.observationPort);
    traceEnv.agyHierarchy = { isSubagent: result.hierarchy.isSubagent, depth: result.hierarchy.depth, rootIdHash: hashTraceIdentifier(result.hierarchy.rootConversationId), source: result.hierarchy.source };
    traceEnv.processGenerationValid = result.accepted;
    if (!result.accepted) {
      if (result.subagentFiltered) setReasonDetail?.("subagent_filtered");
      return {
        status: "ignored", terminalSessionId: session.id, agent: input.agent,
        hookEvent: input.hookEvent, activeCommand: targetActiveCommand,
        terminalState: currentTargetState, panelId: panel?.id ?? null,
        ignoreReason: "operation_identity_mismatch", activityReplayAllowed: result.activityReplayAllowed,
      };
    }
    agyAlreadyRunning = result.alreadyRunning;
    if (input.agy.event === "stop" && input.agy.fullyIdle === false) setReasonDetail?.("agy_waiting_subagents");
    if (panel) {
      const pending = panel.pendingAgyQuestion;
      if (input.hookEvent === "ToolRequested" && input.toolName === "ask_question") {
        panel.pendingAgyQuestion = {
          observedAt: input.agy.observedAt,
          processGeneration: input.agy.instanceId,
          conversationId: input.agy.conversationId,
          eventId: input.agy.eventId,
        };
        await options.terminalSessionManager.upsertPanel(panel);
      } else if (pending && pending.eventId !== input.agy.eventId) {
        delete panel.pendingAgyQuestion;
        await options.terminalSessionManager.upsertPanel(panel);
      }
    }
    observeAgyMobilePrompt(options.terminalSessionManager.mobilePrompts, session.id, panel?.id ?? null, input.hookEvent, input.toolName, input.toolUseId, input.agy);
    const { status } = result;
    if (!status) {
      return {
        status: "recorded", terminalSessionId: session.id, agent: effectiveAgent,
        hookEvent: input.hookEvent, terminalState: currentTargetState, panelId: panel?.id ?? null,
      };
    }
    stateHookEvent = status === "running" ? "UserPromptSubmit" : "Stop";
  }
  if (input.agent === "claude" && isClaudeAgentContext(input.claude)) {
    const result = await recordClaudeHookContext(options.terminalSessionManager, session, panel ?? null, input.claude);
    traceEnv.processGenerationValid = result.accepted;
    if (!result.accepted) {
      return { status: "ignored", terminalSessionId: session.id, agent: input.agent,
        hookEvent: input.hookEvent, activeCommand: targetActiveCommand,
        terminalState: currentTargetState, panelId: panel?.id ?? null,
        ignoreReason: "operation_identity_mismatch", activityReplayAllowed: result.activityReplayAllowed };
    }
    if (panel) {
      const pending = panel.pendingPermissionRequest;
      const clearPending = pending?.processGeneration === input.claude.instanceId && (
        ["posttooluse", "pretooluse", "userpromptsubmit", "stop"].includes(input.claude.event) ||
        (input.claude.event === "notification" && input.claude.notificationType === "idle_prompt")
      );
      if (input.claude.event === "permissionrequest") {
        panel.pendingPermissionRequest = {
          hookTimestamp: input.claude.observedAt,
          processGeneration: input.claude.instanceId,
          sessionId: input.claude.sessionId,
        };
        await options.terminalSessionManager.upsertPanel(panel);
      } else if (clearPending) {
        delete panel.pendingPermissionRequest;
        await options.terminalSessionManager.upsertPanel(panel);
      }
    }
    observeClaudeMobilePrompt(options.terminalSessionManager.mobilePrompts, session.id, panel?.id ?? null, input.hookEvent, input.toolName, input.toolUseId, input.claude);
    const { status } = result;
    if (!status) {
      return { status: "recorded", terminalSessionId: session.id, agent: effectiveAgent,
        hookEvent: input.hookEvent, terminalState: currentTargetState, panelId: panel?.id ?? null };
    }
    stateHookEvent = status === "running" ? "UserPromptSubmit" : "Stop";
  }
  if (input.agent === "pi") {
    if (!isPiAgentContext(input.pi) || input.pi.sessionId !== hookThreadId ||
        !isNewerPiContext(input.pi, currentThreadOwner.pi)) {
      return { status: "ignored", terminalSessionId: session.id, agent: input.agent,
        hookEvent: input.hookEvent, activeCommand: targetActiveCommand,
        terminalState: currentTargetState, panelId: panel?.id ?? null,
        ignoreReason: "operation_identity_mismatch",
        activityReplayAllowed: isPiAgentContext(input.pi) &&
          input.pi.sessionId === hookThreadId &&
          isDeepStrictEqual(input.pi, currentThreadOwner.pi),
      };
    }
    if (panel) {
      panel.pi = input.pi;
      await options.terminalSessionManager.upsertPanel(panel);
    }
    if (!panel || options.terminalSessionManager.listPanels(session.id).length <= 1) {
      await options.terminalSessionManager.updateSessionThreadId(session.id,
        session.threadId ?? null, session.threadProvider ?? null, input.pi);
    }
    const event = input.pi.event;
    observePiMobilePrompt(options.terminalSessionManager.mobilePrompts, session.id, panel?.id ?? null, input.pi);
    if (event === "ui_prompt_start" || (event === "agent_settled" && input.pi.outcome === "failed")) {
      options.terminalStateService.notifyPi(session.id, session.projectId,
        event === "ui_prompt_start" ? "Pi 需要你处理" : "Pi 本轮执行失败");
    }
  }
  if (input.hookEvent === "AgentMetadata" && input.agent !== "claude" && input.agent !== "agy") {
    return { status: "recorded", terminalSessionId: session.id, agent: effectiveAgent,
      hookEvent: input.hookEvent, terminalState: currentTargetState, panelId: panel?.id ?? null };
  }

  if (!context.lifecycleObservation && input.agent !== "claude" && input.agent !== "agy" && input.agent !== "pi") {
    if (input.hookEvent === "UserPromptSubmit") {
      options.terminalSessionManager.mobilePrompts?.resolvePrompt(session.id, panel?.id ?? null, "resolved");
    } else if (input.hookEvent === "Stop") {
      options.terminalSessionManager.mobilePrompts?.resolvePrompt(session.id, panel?.id ?? null, "closed");
    }
  }

  if (input.hookEvent === "UserPromptSubmit" && !context.lifecycleObservation && !(input.agent === "agy" && agyAlreadyRunning)) {
    await options.terminalSessionManager.mobileReplies?.beginTurn(
      session.id, panel?.id ?? null, hookThreadId, effectiveAgent, input.query,
      input.pi?.runId ? `${input.pi.instanceId}:${input.pi.runId}` : input.activityEventId,
    ).catch((error) => { agentHookProcessorLogger.warn("terminal-agent-hook.mobile-reply.failed", { error }); });
    if (input.agent !== "claude") await options.terminalSessionManager.feishuNotifications.beginTurn(
      session.id, panel?.id ?? null, hookThreadId, effectiveAgent, input.query,
      input.pi?.runId ? `${input.pi.instanceId}:${input.pi.runId}` : input.activityEventId,
    ).catch((error) => { agentHookProcessorLogger.warn("terminal-agent-hook.feishu-policy.failed", { error }); });
  }

  if (input.hookEvent === "SessionStart") {
    await persistNodeWrapperAgentIdentity(
      options.terminalSessionManager, session, panel, effectiveAgent,
      targetActiveCommand, input.commandName ?? null,
    );
  }

  let terminalState: TerminalState;
  const coordinator = options.terminalSessionManager.stateCoordinator;
  if (panel) {
    // A native AGY root can start before either command is observed. Split
    // sessions keep their command unset, so bind the accepted panel directly.
    const nativeAgyStart = input.agent === "agy" && input.agy?.event === "sessionstart" &&
      (targetActiveCommand === null || isWrapperActiveCommand(targetActiveCommand) ||
        (panel.activeCommand === null && sessionAgent === "agy"));
    if (input.hookEvent === "SessionStart" && (operationIdentityMatched || nativeAgyStart)) {
      // Bind the verified launch before a Node wrapper or synchronous hook is
      // observed as the foreground process. Panel reconciliation can then retain
      // the Agent identity until its process exits or another command replaces it.
      await options.terminalSessionManager.observePanelActiveCommand(
        session.id, panel.id, panel.activeCommand, effectiveAgent,
      );
      panel.activeCommand = effectiveAgent;
      await options.terminalSessionManager.upsertPanel(panel);
      if (nativeAgyStart && runningPanelCount === 1) {
        await options.terminalSessionManager.updateSessionMetadata(session.id, {
          cwd: session.cwd, activeCommand: effectiveAgent,
        });
      }
    }
    const panelTerminalState = resolveAgentHookTerminalState(
      effectiveAgent,
      stateHookEvent,
    );
    let clearOsc = false;
    if (effectiveAgent === "codex") {
      if (input.hookEvent === "UserPromptSubmit") {
        delete panel.oscNativeTurnEndedAt;
        if (panel.oscProgramStatus && ["idle", "done", "error"].includes(panel.oscProgramStatus.state)) {
          clearOsc = true;
        }
      } else if (verifiedCodexTurnEnd && panel.codexNativeTurn === activeCodexTurn) {
        delete panel.codexNativeTurn;
        if (panel.oscProgramStatus?.state === "working" || panel.oscProgramStatus?.state === "blocked") {
          clearOsc = true;
          delete panel.oscNativeTurnEndedAt;
          setReasonDetail?.("osc_child_cleared");
        }
      }
    }
    if (coordinator) {
      terminalState = (await coordinator.setPanelTerminalState({
        terminalSessionId: session.id,
        panelId: panel.id,
        terminalState: panelTerminalState,
        reason: "agent_hook",
        operationId: input.operationId,
        clearOsc,
      })).sessionState;
    } else {
      terminalState = aggregatePanelTerminalState(
        options.terminalSessionManager.listPanels(session.id),
      );
    }
  } else {
    const nextState = resolveAgentHookTerminalState(effectiveAgent, stateHookEvent);
    const clearOsc = effectiveAgent === "codex" && session.runtimeKind === "pty" &&
      input.hookEvent === "UserPromptSubmit" &&
      Boolean(session.oscProgramStatus && ["idle", "done", "error"].includes(session.oscProgramStatus.state));
    if (coordinator) {
      terminalState = (await coordinator.setSessionTerminalState({
        terminalSessionId: session.id,
        terminalState: nextState,
        reason: "agent_hook",
        clearOsc,
      })).sessionState;
    } else {
      terminalState = options.terminalStateService.handleAgentHook(
        session.id,
        effectiveAgent,
        stateHookEvent,
        { projectId: session.projectId, reason: "agent_hook" },
      );
    }
    if (effectiveAgent === "codex" && session.runtimeKind === "pty" && verifiedCodexTurnEnd && session.codexNativeTurn === activeCodexTurn) {
      const status = session.oscProgramStatus;
      delete session.codexNativeTurn;
      if (status?.state === "working" || status?.state === "blocked") {
        const { terminalSessionManager, terminalStateService } = options;
        const target = session;
        setTimeout(() => {
          if (terminalSessionManager.getSession(target.id)?.oscProgramStatus === status &&
            terminalStateService.getCurrent(target.id, target).state === "agent_idle") {
            terminalSessionManager.stateCoordinator?.setSessionProgramStatus(target.id);
          }
        }, 750).unref();
      }
    }
  }
  if (hookThreadId) {
    session =
      (await syncAgentThreadMetadata({
        terminalSessionManager: options.terminalSessionManager,
        session,
        panel,
        provider: effectiveAgent,
        hookEvent: input.hookEvent === "SessionStart" ? "SessionStart" : stateHookEvent,
        threadId: hookThreadId,
        operationId: input.operationId,
      })) ?? session;
  }
  // A submitted prompt retires pending completion attention and draft protection.
  if (input.hookEvent === "UserPromptSubmit") {
    if (!context.lifecycleObservation && !input.query?.includes("[runweave-task-supervision:") &&
        !input.query?.trimStart().startsWith(RUNWEAVE_TASK_RESULT_PREFIX) && !input.query?.trimStart().startsWith("[runweave-code-review-feedback:")) {
      acknowledgeTerminalPrompt(session, panel?.tmuxPaneId ?? input.tmuxPaneId ?? null);
    }
    await options.terminalSessionManager.acknowledgeSessionCompletion(
      session.id,
      session.completionRevision,
    );
    await options.terminalSessionManager.setSessionDone?.(session.id, false);
  }
  return {
    status: "recorded",
    terminalSessionId: session.id,
    agent: effectiveAgent,
    hookEvent: input.hookEvent,
    terminalState,
    panelId: panel?.id ?? null,
    ...(input.agent === "agy" && agyAlreadyRunning && input.hookEvent === "UserPromptSubmit" ? { agyMidTurnInvocation: true } : {}),
  };
}
