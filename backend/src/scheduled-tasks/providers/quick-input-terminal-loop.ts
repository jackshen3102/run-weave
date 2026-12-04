import { setTimeout as delay } from "node:timers/promises";
import type { PreviousSupervisionContinuation } from "@runweave/shared/task-supervision";
import type { TerminalSessionCreationOptions } from "../../terminal/application/create-session";
import { sendInputToSession } from "../../terminal/application/input-dispatcher";
import { resolveConversationTarget } from "../../terminal/application/conversation";
import type { buildPaneTarget } from "../../terminal/application/panel-common";
import type {
  TerminalPanelRecord,
  TerminalSessionManager,
} from "../../terminal/manager/manager";
import {
  beginSupervisorDelivery,
  hasPendingTerminalInput,
} from "../../terminal/runtime/input-admission";
import type { TmuxService } from "../../terminal/tmux/service";
import type { AppServerHistoryGateway } from "../../work-history/app-server-history-gateway";
import {
  evaluateQuickInputTurn,
  type QuickInputTurnClassifier,
} from "./quick-input-verdict";
import { stopTerminalChildren, terminalChildren } from "./terminal-processes";
import type { ScheduledProviderRequest, ScheduledProviderResult } from "./types";

interface ObservedTurnMessage {
  id: string;
  role: string;
  text: string;
  phase?: string;
}

interface ObservedTurn {
  id: string;
  status: string;
  itemsView: string;
  messages: ObservedTurnMessage[];
}

export async function observeQuickInputTerminalLoop(ctx: {
  classify: QuickInputTurnClassifier;
  history: AppServerHistoryGateway;
  manager: TerminalSessionManager;
  options: TerminalSessionCreationOptions;
  preserveAcrossShutdown: boolean;
  tmuxService: TmuxService;
  request: ScheduledProviderRequest;
  sessionId: string;
  panelId: string;
  operationId: string;
  target: ReturnType<typeof buildPaneTarget>;
  initialTurnCount: number;
  initialThreadId: string;
  deadlineAt: number;
  reattached: boolean;
  signal: AbortSignal;
  checkCancelled: () => void;
  assertOwned: () => void;
  markTakenOver: () => void;
}): Promise<{
  threadId: string;
  retainTerminal: boolean;
  result: ScheduledProviderResult;
}> {
  let threadId = ctx.initialThreadId;
  let unavailableSince: number | null = null;
  let unsettledSince: number | null = null;
  let reattachedCompletedSince: number | null = null;
  let seededPersistedOutput = !ctx.reattached;
  let expectedTurnIndex = ctx.initialTurnCount;
  let continuations = 0;
  let previousContinuation: PreviousSupervisionContinuation | undefined;
  const streamState = {
    outputBytes: 0,
    latestAssistantText: "",
    output: new Map<string, string>(),
  };
  const waitSignals: AbortSignal[] = [ctx.signal];
  if (ctx.preserveAcrossShutdown && ctx.request.shutdownSignal) {
    waitSignals.push(ctx.request.shutdownSignal);
  }
  const loopSignal = AbortSignal.any(waitSignals);

  while (true) {
    ctx.assertOwned();
    threadId = await syncObservedThreadId(ctx, threadId);
    if (threadId) {
      const response = await ctx.history
        .getThreadDetail(threadId)
        .catch(() => null);
      ctx.assertOwned();
      const detail =
        response?.availability === "available" &&
        response.detail &&
        "threadId" in response.detail &&
        response.detail.provider === "codex" &&
        response.detail.threadId === threadId
          ? response.detail
          : null;
      if (!detail) {
        unavailableSince ??= Date.now();
        if (Date.now() - unavailableSince >= 30_000) {
          throw new Error("provider_history_unavailable");
        }
      } else {
        unavailableSince = null;
        const runTurns = detail.turns.slice(ctx.initialTurnCount);
        if (!seededPersistedOutput) {
          seededPersistedOutput = true;
          seedPersistedTurnOutputs(
            runTurns,
            ctx.request.initialOutputText ?? "",
            streamState,
          );
          if (runTurns.length > 1) {
            expectedTurnIndex = ctx.initialTurnCount + runTurns.length - 1;
            continuations = Math.min(3, runTurns.length - 1);
          }
        }
        await emitNewTurnOutputs(runTurns, ctx.request, streamState);

        const turn = detail.turns[expectedTurnIndex];
        const reconciled = await reconcileReattachedIdleState({
          ctx,
          detailTurnCount: detail.turns.length,
          expectedTurnIndex,
          reattachedCompletedSince,
          threadId,
          turn,
        });
        reattachedCompletedSince = reconciled.reattachedCompletedSince;
        const currentPanel = reconciled.currentPanel;

        if (
          turn &&
          currentPanel?.terminalState?.state === "agent_idle" &&
          turn.status !== "inProgress" &&
          turn.itemsView === "full"
        ) {
          const outcome = await evaluateIdleTurn({
            continuations,
            ctx,
            currentPanel,
            latestAssistantText: streamState.latestAssistantText,
            loopSignal,
            previousContinuation,
            runTurns,
            threadId,
            turn,
            unsettledSince,
          });
          unsettledSince = outcome.unsettledSince;
          if (outcome.done) return outcome.done;
          if (outcome.continued) {
            previousContinuation = outcome.continued.nextPreviousContinuation;
            continuations += 1;
            expectedTurnIndex = detail.turns.length;
            await delay(500, undefined, { signal: loopSignal }).catch(() => {
              ctx.checkCancelled();
            });
            continue;
          }
          if (outcome.waitingBackground) {
            expectedTurnIndex = detail.turns.length;
            await delay(1_000, undefined, { signal: loopSignal }).catch(() => {
              ctx.checkCancelled();
            });
            continue;
          }
        } else {
          unsettledSince = null;
        }
      }
    }
    const pane = (await ctx.tmuxService.listPanes(ctx.target)).find(
      (item) => item.paneId === ctx.target.paneId,
    );
    if (
      !pane ||
      pane.agentPrepareExit?.startsWith(`exit:${ctx.operationId}:`)
    ) {
      throw new Error("provider_completion_missing");
    }
    await delay(1_000, undefined, { signal: loopSignal }).catch(() => {
      ctx.checkCancelled();
    });
  }
}

async function syncObservedThreadId(
  ctx: {
    manager: TerminalSessionManager;
    sessionId: string;
    panelId: string;
    request: ScheduledProviderRequest;
    markTakenOver: () => void;
  },
  currentThreadId: string,
): Promise<string> {
  const identity = resolveConversationTarget(
    ctx.manager,
    ctx.sessionId,
    ctx.panelId,
  ).target;
  if (!identity) return currentThreadId;
  if (
    identity.provider !== "codex" ||
    (currentThreadId && identity.threadId !== currentThreadId) ||
    (ctx.request.resumeThreadId &&
      identity.threadId !== ctx.request.resumeThreadId)
  ) {
    ctx.markTakenOver();
    throw new Error("provider_thread_mismatch");
  }
  if (!currentThreadId) {
    await ctx.request.onThread(identity.threadId);
    return identity.threadId;
  }
  return currentThreadId;
}

export function seedPersistedTurnOutputs(
  runTurns: ObservedTurn[],
  persistedText: string,
  state: {
    latestAssistantText: string;
    output: Map<string, string>;
  },
): void {
  if (!persistedText) return;
  let cursor = 0;
  for (const itemTurn of runTurns) {
    for (const message of itemTurn.messages.filter(
      (item) => item.role === "assistant",
    )) {
      if (cursor >= persistedText.length) return;
      let msgPos = 0;
      while (msgPos < message.text.length && cursor < persistedText.length) {
        const maxLen = Math.min(
          message.text.length - msgPos,
          persistedText.length - 1 - cursor,
        );
        if (maxLen <= 0) break;
        let commonLen = 0;
        while (
          commonLen < maxLen &&
          message.text.charCodeAt(msgPos + commonLen) ===
            persistedText.charCodeAt(cursor + commonLen)
        ) {
          commonLen += 1;
        }
        let matchedLen = 0;
        for (let len = commonLen; len >= 1; len -= 1) {
          if (persistedText.charCodeAt(cursor + len) === 10) {
            matchedLen = len;
            break;
          }
        }
        if (matchedLen === 0) break;
        msgPos += matchedLen;
        cursor += matchedLen + 1;
      }
      if (msgPos > 0) {
        const prefix = message.text.slice(0, msgPos);
        state.output.set(message.id, prefix);
        if (message.phase !== "commentary" && prefix.trim()) {
          state.latestAssistantText = prefix;
        }
      }
    }
  }
}

async function emitNewTurnOutputs(
  runTurns: ObservedTurn[],
  request: ScheduledProviderRequest,
  state: {
    outputBytes: number;
    latestAssistantText: string;
    output: Map<string, string>;
  },
): Promise<void> {
  for (const itemTurn of runTurns) {
    for (const message of itemTurn.messages.filter(
      (item) => item.role === "assistant",
    )) {
      const previous = state.output.get(message.id) ?? "";
      if (previous === message.text) continue;
      const delta = `${message.text.startsWith(previous) ? message.text.slice(previous.length) : message.text}\n`;
      state.outputBytes += Buffer.byteLength(delta);
      if (
        state.outputBytes > request.maxOutputBytes ||
        !(await request.onOutput(delta))
      ) {
        throw new Error("provider_output_limit_exceeded");
      }
      state.output.set(message.id, message.text);
      if (message.phase !== "commentary" && message.text.trim()) {
        state.latestAssistantText = message.text;
      }
    }
  }
}

async function reconcileReattachedIdleState(params: {
  ctx: {
    reattached: boolean;
    manager: TerminalSessionManager;
    panelId: string;
    operationId: string;
  };
  detailTurnCount: number;
  expectedTurnIndex: number;
  reattachedCompletedSince: number | null;
  threadId: string;
  turn: ObservedTurn | undefined;
}): Promise<{
  currentPanel: TerminalPanelRecord | undefined;
  reattachedCompletedSince: number | null;
}> {
  const { ctx, detailTurnCount, expectedTurnIndex, threadId, turn } = params;
  let currentPanel = ctx.manager.getPanel(ctx.panelId);
  let since = params.reattachedCompletedSince;
  if (
    ctx.reattached &&
    turn &&
    turn.status === "completed" &&
    turn.itemsView === "full" &&
    detailTurnCount === expectedTurnIndex + 1 &&
    currentPanel?.terminalState?.state !== "agent_idle"
  ) {
    const contextIdle =
      currentPanel?.codexContext?.primaryThreadId === threadId &&
      !currentPanel.codexContext.closed &&
      !currentPanel.codexContext.displayedRunning;
    since ??= Date.now();
    if (contextIdle || Date.now() - since >= 2_000) {
      if (currentPanel) {
        await ctx.manager.stateCoordinator?.setPanelTerminalState({
          terminalSessionId: currentPanel.terminalSessionId,
          panelId: ctx.panelId,
          terminalState: { state: "agent_idle", agent: "codex" },
          reason: "agent_hook",
          operationId: ctx.operationId,
        });
      }
      currentPanel = ctx.manager.getPanel(ctx.panelId);
    }
    return { currentPanel, reattachedCompletedSince: since };
  }
  return { currentPanel, reattachedCompletedSince: null };
}

type CodexTurns = Parameters<typeof evaluateQuickInputTurn>[0]["turns"];

async function evaluateIdleTurn(params: {
  continuations: number;
  ctx: {
    classify: QuickInputTurnClassifier;
    history: AppServerHistoryGateway;
    manager: TerminalSessionManager;
    options: TerminalSessionCreationOptions;
    request: ScheduledProviderRequest;
    sessionId: string;
    target: ReturnType<typeof buildPaneTarget>;
    deadlineAt: number;
    initialTurnCount: number;
    checkCancelled: () => void;
    assertOwned: () => void;
  };
  currentPanel: TerminalPanelRecord;
  latestAssistantText: string;
  loopSignal: AbortSignal;
  previousContinuation: PreviousSupervisionContinuation | undefined;
  runTurns: CodexTurns;
  threadId: string;
  turn: CodexTurns[number] & { status: string };
  unsettledSince: number | null;
}): Promise<{
  unsettledSince: number | null;
  done?: {
    threadId: string;
    retainTerminal: boolean;
    result: ScheduledProviderResult;
  };
  continued?: { nextPreviousContinuation: PreviousSupervisionContinuation };
  waitingBackground?: boolean;
}> {
  const { ctx, currentPanel, latestAssistantText, threadId, turn } = params;
  if (
    currentPanel.oscProgramStatus?.state === "blocked" ||
    currentPanel.pendingPermissionRequest
  ) {
    return {
      unsettledSince: params.unsettledSince,
      done: {
        threadId,
        retainTerminal: true,
        result: {
          provider: "codex",
          threadId,
          outcome: "blocked",
          summary:
            latestAssistantText || "终端等待权限或交互确认，已保留终端。",
          reason:
            "终端存在待确认的权限或交互请求，已保留执行终端供直接处理。",
        },
      },
    };
  }
  if (turn.status !== "completed") {
    const since = params.unsettledSince ?? Date.now();
    if (Date.now() - since >= 10_000) {
      return {
        unsettledSince: since,
        done: {
          threadId,
          retainTerminal: true,
          result: {
            provider: "codex",
            threadId,
            outcome: "blocked",
            summary:
              latestAssistantText || "终端轮次未正常结束，已保留现场供检查。",
            reason: "终端轮次未确认完成，遵循宁留勿删原则已保留执行终端。",
          },
        },
      };
    }
    return { unsettledSince: since };
  }

  const final = turn.messages
    .filter((m) => m.role === "assistant" && m.phase !== "commentary")
    .at(-1);
  if (!final?.text.trim()) {
    return {
      unsettledSince: null,
      done: {
        threadId,
        retainTerminal: true,
        result: {
          provider: "codex",
          threadId,
          outcome: "blocked",
          summary: "终端轮次已结束，但未读取到最终文本回复，已保留终端。",
          reason: "未读取到最终文本回复，已保留执行终端供检查。",
        },
      },
    };
  }

  const session = ctx.manager.getSession(ctx.sessionId)!;
  const conversationWithActions =
    typeof ctx.history.getConversation === "function"
      ? await ctx.history
          .getConversation(threadId, { provider: "codex", includeActions: true })
          .catch(() => null)
      : null;
  const turnsWithActions =
    conversationWithActions?.availability === "available"
      ? conversationWithActions.turns.slice(ctx.initialTurnCount)
      : undefined;
  const evaluated = await evaluateQuickInputTurn({
    classify: ctx.classify,
    request: ctx.request,
    threadId,
    turns: params.runTurns as Parameters<typeof evaluateQuickInputTurn>[0]["turns"],
    ...(turnsWithActions ? { turnsWithActions } : {}),
    finalMessage: final as Parameters<typeof evaluateQuickInputTurn>[0]["finalMessage"],
    rawTurnId: turn.id || final.id,
    continuations: params.continuations,
    previousContinuation: params.previousContinuation,
    hasPendingUserInput: hasPendingTerminalInput(
      session,
      currentPanel.tmuxPaneId,
    ),
    deadlineAt: ctx.deadlineAt,
    signal: params.loopSignal,
    checkCancelled: ctx.checkCancelled,
  });
  ctx.assertOwned();
  if (evaluated.kind === "complete") {
    return {
      unsettledSince: null,
      done: { threadId, retainTerminal: false, result: evaluated.result },
    };
  }
  if (evaluated.kind === "retain") {
    return {
      unsettledSince: null,
      done: { threadId, retainTerminal: true, result: evaluated.result },
    };
  }
  if (evaluated.kind === "wait_background") {
    return {
      unsettledSince: null,
      waitingBackground: true,
    };
  }
  const release = beginSupervisorDelivery(session);
  try {
    await sendInputToSession(
      ctx.manager,
      {
        ...ctx.options,
        supervisorInput: true,
        validateSupervisorTarget: ctx.assertOwned,
      },
      session,
      evaluated.followUpPrompt,
      "prompt_paste",
      evaluated.decisionId,
      ctx.target,
    );
  } finally {
    await release();
  }
  return {
    unsettledSince: null,
    continued: {
      nextPreviousContinuation: evaluated.nextPreviousContinuation,
    },
  };
}

export async function interruptQuickInputTerminal(params: {
  manager: TerminalSessionManager;
  options: TerminalSessionCreationOptions;
  tmuxService: TmuxService | undefined;
  sessionId: string;
  panelId: string;
  operationId: string;
  threadId: string;
  target: ReturnType<typeof buildPaneTarget>;
  takenOver: () => boolean;
}): Promise<boolean> {
  const { manager, tmuxService, sessionId, panelId, operationId, threadId } =
    params;
  const session = manager.getSession(sessionId);
  const panel = manager.getPanel(panelId);
  if (!session || !panel || !tmuxService) return true;
  const owned = (): boolean => {
    const current = resolveConversationTarget(manager, sessionId, panelId).target;
    return (
      !params.takenOver() &&
      manager.matchesPanelAgentOperationGeneration(
        sessionId,
        panelId,
        operationId,
        "codex",
      ) &&
      (!threadId ||
        !current ||
        (current.provider === "codex" && current.threadId === threadId))
    );
  };
  if (!owned()) return false;
  const panePid = await tmuxService.readPaneProcessId(params.target);
  const children = await terminalChildren(panePid);
  if (!owned()) return false;
  await sendInputToSession(
    manager,
    {
      ...params.options,
      supervisorInput: true,
      validateSupervisorTarget: () => {
        if (!owned()) throw new Error("provider_terminal_taken_over");
      },
    },
    session,
    "\u001b",
    "raw",
    undefined,
    params.target,
  );
  if (!owned()) return false;
  const afterInterrupt = await terminalChildren(panePid);
  if (!owned()) return false;
  await stopTerminalChildren([...children, ...afterInterrupt]);
  return !params.takenOver();
}
