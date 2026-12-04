import { realpathSync } from "node:fs";
import type { TerminalSessionManager, TerminalSessionRecord } from "../manager/manager";
import type { TerminalSessionCreationOptions } from "../application/create-session";
import { sendInputToSession } from "../application/input-dispatcher";
import { resolveConversationTarget } from "../application/conversation";
import { buildPaneTarget } from "../application/panel-common";
import { readCodexContext } from "../runtime/codex-context";
import {
  beginSupervisorDelivery,
  captureTerminalPaneInput,
  captureTerminalPaneReset,
  captureTerminalPaneSubmittedInput,
  clearTerminalDraft,
  hasPendingTerminalInput,
  INPUT_ADMISSION_RUNTIME_ID,
  snapshotTerminalPaneSequences,
  TerminalInputBusyError,
  type TerminalPaneSequenceSnapshot,
} from "../runtime/input-admission";
import type { TmuxPaneTarget } from "../tmux/service";

export { TerminalInputBusyError };

export interface SourceReplyBaseline extends TerminalPaneSequenceSnapshot {
  operationId?: string | null;
  /** Optional last ordinary user message ID observed when binding/preparing (for cross-process restart checks). */
  lastUserMessageId?: string | null;
  /** Optional count of ordinary user messages observed when binding/preparing (for cross-process restart checks). */
  userMessageCount?: number | null;
}

export interface SourceBinding {
  terminalId: string;
  projectId: string;
  rootPath: string;
  replyTarget?: {
    panelId: string | null;
    threadId: string;
    provider?: string;
    baseline?: SourceReplyBaseline;
  };
}

export interface SourceReplyLocator {
  panelId?: string;
  tmuxPaneId?: string;
}

export type SourceReplyDraftCheckMode = "strict_current" | "post_bind_when_running";

export interface BindSourceReplyOptions {
  draftCheckMode?: SourceReplyDraftCheckMode;
}

export type SourceReplyStatus = "ready" | "busy" | "draft_active" | "human" | "changed";

export interface PersistedSourceReplyTarget {
  panelId: string | null;
  threadId: string;
  provider?: string | null;
  baseline?: SourceReplyBaseline;
}

export function sameSourceReplyTargetIdentity(
  a: Pick<PersistedSourceReplyTarget, "panelId" | "threadId" | "provider"> | null | undefined,
  b: Pick<PersistedSourceReplyTarget, "panelId" | "threadId" | "provider"> | null | undefined,
): boolean {
  if (!a || !b) return a === b;
  return (
    (a.panelId ?? null) === (b.panelId ?? null) &&
    a.threadId === b.threadId &&
    (a.provider ?? null) === (b.provider ?? null)
  );
}

export type SourceReplyBindErrorCode =
  | "source_panel_unavailable"
  | "source_agent_unavailable"
  | "source_subthread_unsupported";

export class SourceReplyBindError extends Error {
  constructor(
    readonly status: number,
    readonly code: SourceReplyBindErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SourceReplyBindError";
  }
}

export interface BoundSourceReply {
  target: {
    panelId: string | null;
    threadId: string;
    provider: string;
    baseline: SourceReplyBaseline;
  };
  pane: TmuxPaneTarget | undefined;
  status: () => SourceReplyStatus;
  acquire: () => () => Promise<void>;
  /** Internal post-delivery hook to retire pre-bind submit-not-correlated ghosts once a supervisor turn is submitted cleanly. */
  onDelivered?: () => void;
}

export type WriteToSourceConversationResult =
  | { outcome: "written" }
  | { outcome: "aborted_before_write"; reason: Exclude<SourceReplyStatus, "ready"> };

/** Only code location and the originating terminal address; never conversation content. */
export function readSourceBinding(
  manager: TerminalSessionManager,
  terminalId: string,
): SourceBinding {
  const session = manager.getSession(terminalId);
  if (!session) throw new Error("来源终端不存在");
  const project = manager.getProject(session.projectId);
  if (!project?.path) throw new Error("来源终端工作区无法解析");
  return { terminalId, projectId: session.projectId, rootPath: realpathSync(project.path) };
}

export function bindSourceReply(
  manager: TerminalSessionManager,
  options: TerminalSessionCreationOptions,
  source: SourceBinding,
  locator: SourceReplyLocator = {},
  hasHumanControl: () => boolean = () => false,
  bindOptions?: BindSourceReplyOptions,
): BoundSourceReply {
  const session = manager.getSession(source.terminalId);
  const panels = manager.listPanels(source.terminalId).filter((panel) => panel.status === "running");
  const panel = locator.panelId
    ? panels.find((item) => item.id === locator.panelId)
    : locator.tmuxPaneId
      ? panels.find((item) => item.tmuxPaneId === locator.tmuxPaneId)
      : panels.length === 1
        ? panels[0]
        : undefined;
  const runtime =
    session?.runtimeKind === "pty"
      ? options.runtimeRegistry?.getSessionRuntime(session.id)
      : undefined;
  if (
    !session ||
    session.status !== "running" ||
    (session.runtimeKind === "tmux"
      ? !panel || !options.tmuxService || (locator.tmuxPaneId && panel.tmuxPaneId !== locator.tmuxPaneId)
      : !runtime || panel || locator.tmuxPaneId || (locator.panelId && locator.panelId !== "default"))
  ) {
    throw new SourceReplyBindError(
      409,
      "source_panel_unavailable",
      "无法确定回传面板；请从原 Agent 会话发起，或显式指定 --panel-id",
    );
  }
  const { target, agent } = resolveConversationTarget(manager, session.id, panel?.id);
  if (!target || !agent || target.provider !== agent) {
    throw new SourceReplyBindError(
      409,
      "source_agent_unavailable",
      "原终端没有可回传的 Agent 会话",
    );
  }
  const context = panel && agent === "codex" ? readCodexContext(panel) : undefined;
  if (
    context?.managed &&
    (context.context?.closed ||
      context.context?.displayedThreadId !== target.threadId ||
      context.context?.primaryThreadId !== target.threadId)
  ) {
    throw new SourceReplyBindError(
      409,
      "source_subthread_unsupported",
      "请从 Codex 原主会话发起",
    );
  }
  const panelId = panel?.id ?? null;
  const generation = () =>
    manager.getPanelAgentOperationGeneration(session.id, panelId ?? "default")?.operationId;
  const operationId = generation();
  const paneId = panel?.tmuxPaneId ?? null;
  const tmuxService = options.tmuxService;
  const pane = panel && tmuxService ? buildPaneTarget(session, tmuxService, panel) : undefined;
  const tmuxSocket = session.tmuxSocketPath;
  const tmuxSession = session.tmuxSessionName;
  const owner = panel ?? session;
  const draftCheckMode = bindOptions?.draftCheckMode ?? "strict_current";
  const ignoreInitialPendingDraft =
    draftCheckMode === "post_bind_when_running" &&
    (owner.terminalState?.state === "agent_running" ||
      Boolean(context?.managed && context.context?.displayedRunning));
  const baseline: SourceReplyBaseline = {
    ...snapshotTerminalPaneSequences(session, paneId),
    operationId: operationId ?? null,
  };
  const paneReset = captureTerminalPaneReset(session, paneId);
  const inputChanged = captureTerminalPaneInput(session, paneId);
  const submittedInputChanged = captureTerminalPaneSubmittedInput(session, paneId);
  const status = (): SourceReplyStatus => {
    if (
      manager.getSession(session.id) !== session ||
      session.status !== "running" ||
      session.projectId !== source.projectId ||
      generation() !== operationId ||
      session.tmuxSocketPath !== tmuxSocket ||
      session.tmuxSessionName !== tmuxSession ||
      (runtime && options.runtimeRegistry?.getSessionRuntime(session.id) !== runtime) ||
      (panel &&
        (manager.getPanel(panel.id) !== panel ||
          panel.status !== "running" ||
          panel.tmuxPaneId !== paneId)) ||
      paneReset()
    ) {
      return "changed";
    }
    try {
      const current = resolveConversationTarget(manager, session.id, panel?.id);
      if (
        current.agent !== agent ||
        current.target?.threadId !== target.threadId ||
        current.target.panelId !== panelId
      ) {
        return "changed";
      }
    } catch {
      return "changed";
    }
    const observed = panel && agent === "codex" ? readCodexContext(panel) : undefined;
    if (observed?.managed) {
      if (
        !observed.context ||
        observed.context.closed ||
        observed.context.primaryThreadId !== target.threadId
      ) {
        return "changed";
      }
    }
    if (hasHumanControl() || submittedInputChanged()) {
      return "human";
    }
    const pendingDraft = hasPendingTerminalInput(session, paneId);
    if (pendingDraft && (!ignoreInitialPendingDraft || inputChanged())) {
      return "draft_active";
    }
    if (observed?.managed) {
      if (
        observed.context!.displayedThreadId !== target.threadId ||
        observed.context!.displayedRunning !== false
      ) {
        return "busy";
      }
    }
    return owner.terminalState?.state === "agent_idle" && owner.terminalState.agent === agent
      ? "ready"
      : "busy";
  };
  const acquire = () => beginSupervisorDelivery(session);
  const onDelivered = ignoreInitialPendingDraft
    ? () => {
        if (!inputChanged()) {
          clearTerminalDraft(session, paneId, "source-reply-delivered");
          if (paneId !== null) {
            clearTerminalDraft(session, null, "source-reply-delivered");
          }
        }
      }
    : undefined;
  return {
    target: { panelId, threadId: target.threadId, provider: target.provider, baseline },
    pane,
    status,
    acquire,
    onDelivered,
  };
}

/**
 * Rebind a persisted source reply target after Backend restart (or cache miss)
 * only when the exact terminal, panel, threadId, and provider still match.
 */
export function rebindPersistedSourceReply(
  manager: TerminalSessionManager,
  options: TerminalSessionCreationOptions,
  source: SourceBinding,
  persistedTarget: PersistedSourceReplyTarget | null | undefined,
  hasHumanControl: () => boolean = () => false,
  bindOptions?: BindSourceReplyOptions,
): BoundSourceReply | undefined {
  if (!persistedTarget?.threadId) return undefined;
  const locator: SourceReplyLocator =
    persistedTarget.panelId && persistedTarget.panelId !== "default"
      ? { panelId: persistedTarget.panelId }
      : {};
  let rebound: BoundSourceReply;
  try {
    rebound = bindSourceReply(
      manager,
      options,
      source,
      locator,
      hasHumanControl,
      bindOptions,
    );
  } catch {
    return undefined;
  }
  if (
    rebound.target.threadId !== persistedTarget.threadId ||
    rebound.target.panelId !== (persistedTarget.panelId ?? null) ||
    (persistedTarget.provider && rebound.target.provider !== persistedTarget.provider)
  ) {
    return undefined;
  }
  const baseline = persistedTarget.baseline;
  if (!baseline) {
    return rebound;
  }
  const liveSession = manager.getSession(source.terminalId);
  if (!liveSession) return undefined;
  const paneId = rebound.pane?.paneId ?? null;
  const panelKey = rebound.target.panelId ?? "default";
  const sameRuntime = baseline.runtimeId === INPUT_ADMISSION_RUNTIME_ID;
  const status = (): SourceReplyStatus => {
    const base = rebound.status();
    if (base === "changed") return "changed";
    if (baseline.operationId !== undefined) {
      const currentOpId =
        manager.getPanelAgentOperationGeneration(liveSession.id, panelKey)?.operationId ?? null;
      if (currentOpId !== baseline.operationId) {
        return "changed";
      }
    }
    if (sameRuntime) {
      const currentSeq = snapshotTerminalPaneSequences(liveSession, paneId);
      if (
        currentSeq.resetPaneSeq !== baseline.resetPaneSeq ||
        currentSeq.resetUnknownSeq !== baseline.resetUnknownSeq
      ) {
        return "changed";
      }
      if (
        base === "human" ||
        currentSeq.submittedPaneSeq !== baseline.submittedPaneSeq ||
        currentSeq.submittedUnknownSeq !== baseline.submittedUnknownSeq
      ) {
        return "human";
      }
    }
    return base;
  };
  return {
    ...rebound,
    target: { ...rebound.target, baseline },
    status,
  };
}

export async function writeToSourceConversation(input: {
  manager: TerminalSessionManager;
  options: TerminalSessionCreationOptions;
  session: TerminalSessionRecord;
  text: string;
  deliveryId: string;
  reply?: BoundSourceReply;
}): Promise<WriteToSourceConversationResult> {
  const { manager, options, session, text, deliveryId, reply } = input;
  if (reply) {
    const currentStatus = reply.status();
    if (currentStatus !== "ready") {
      return { outcome: "aborted_before_write", reason: currentStatus };
    }
  }
  const validateSupervisorTarget = () => {
    if (reply && reply.status() !== "ready") {
      throw new Error("Original source conversation is no longer ready");
    }
  };
  await sendInputToSession(
    manager,
    reply ? { ...options, supervisorInput: true, validateSupervisorTarget } : options,
    session,
    text,
    "prompt_paste",
    deliveryId,
    reply?.pane,
  );
  reply?.onDelivered?.();
  return { outcome: "written" };
}
