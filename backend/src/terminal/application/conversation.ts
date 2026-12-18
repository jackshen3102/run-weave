import type { ConversationTarget, TerminalConversationResponse } from "@runweave/shared/terminal/conversation";
import { discoverAppServer } from "@runweave/config-node/app-server/discovery";
import { AppServerClient, AppServerConversationError } from "../../app-server/client";
import type { TerminalSessionManager, TerminalSessionRecord, TerminalPanelRecord } from "../manager/manager";
import { getTerminalSessionAgent } from "../state/terminal-state-service";
import type { TerminalStateObservationPort } from "../state/observation-port";
import type { TmuxService } from "../tmux/service";
import { readClaudeConversationIdentity } from "../runtime/claude-conversation-identity";
import { resolveAgyConversationHierarchy } from "../runtime/agy-conversation-hierarchy";
import { readCodexContext } from "../runtime/codex-context";

export class TerminalConversationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function changed(): never {
  throw new TerminalConversationError(409, "CONVERSATION_TARGET_CHANGED", "会话已变化，请关闭后重新打开阅读页");
}

/** Only observes registered owners. Does not restore tmux, synchronize focus or start an Agent. */
function resolveConversationOwner(manager: TerminalSessionManager, sessionId: string, panelId?: string) {
  const session = manager.getSession(sessionId);
  if (!session) throw new TerminalConversationError(404, "TERMINAL_NOT_FOUND", "终端不存在");
  const workspace = manager.getPanelWorkspace(sessionId);
  const selectedPanelId = panelId ?? workspace?.activePanelId;
  let owner: TerminalSessionRecord | TerminalPanelRecord = session;
  if (selectedPanelId) {
    const panel = manager.getPanel(selectedPanelId);
    if (!panel || panel.terminalSessionId !== sessionId)
      throw new TerminalConversationError(404, "PANEL_NOT_FOUND", "终端面板不存在");
    owner = panel;
  } else if (manager.listPanels(sessionId).length) {
    throw new TerminalConversationError(409, "CONVERSATION_TARGET_CHANGED", "请先选择终端面板");
  }
  return { session, owner, selectedPanelId };
}

export function resolveConversationTarget(
  manager: TerminalSessionManager, sessionId: string, panelId?: string, observations?: TerminalStateObservationPort,
): {
  target: ConversationTarget | null; agent: string | null;
} {
  const { owner, selectedPanelId } = resolveConversationOwner(manager, sessionId, panelId);
  const agent = getTerminalSessionAgent(owner);
  const rawThreadId = owner.threadId ?? owner.lastThreadId;
  const provider = owner.threadId ? owner.threadProvider ?? "codex" : owner.lastThreadProvider;
  const threadId =
    rawThreadId && provider === "agy"
      ? (observations?.resolveAgyHierarchy ?? resolveAgyConversationHierarchy)(rawThreadId).rootConversationId
      : rawThreadId;
  if (threadId && provider && agent && provider !== agent) changed();
  return { agent, target: threadId && provider ? {
    terminalSessionId: sessionId, panelId: selectedPanelId ?? null, threadId, provider,
  } : null };
}

export async function resolveReadingTarget(
  manager: TerminalSessionManager, sessionId: string, panelId?: string, tmux?: TmuxService,
  reader = false, observations?: TerminalStateObservationPort,
) {
  const { session, owner, selectedPanelId } = resolveConversationOwner(manager, sessionId, panelId);
  const agent = getTerminalSessionAgent(owner);
  const panel = selectedPanelId ? manager.getPanel(selectedPanelId) : null;
  const running = owner.status === "running" && session.status === "running";
  if (reader && running && agent === "codex" && panel) {
    const { managed, context } = (observations?.readCodexContext ?? readCodexContext)(panel);
    if (managed) {
      const operation = manager.getPanelAgentOperationGeneration(sessionId, panel.id);
      if (!context?.displayedThreadId || context.closed || (operation && operation.operationId !== context.operationId))
        return { agent, target: null };
      return { agent, identity: context.generation, target: {
        terminalSessionId: sessionId, panelId: panel.id, provider: agent, threadId: context.displayedThreadId,
      } };
    }
  }
  const hasActiveAgentIdleThread = Boolean(
    running &&
      agent &&
      owner.lastThreadId &&
      owner.lastThreadProvider === agent,
  );
  if (
    reader &&
    !owner.threadId &&
    !hasActiveAgentIdleThread &&
    !(running && agent === "claude")
  )
    return { agent, target: null };
  if (!running || agent !== "claude") return resolveConversationTarget(manager, sessionId, panelId, observations);
  const identity = panel && tmux ? await readClaudeConversationIdentity(session, panel, tmux) : null;
  return { agent: "claude", identity, target: identity ? {
    terminalSessionId: sessionId, panelId: selectedPanelId ?? null, threadId: identity.threadId, provider: "claude" as const,
  } : null };
}

export async function readTerminalConversation(
  manager: TerminalSessionManager, sessionId: string,
  query: { reader?: boolean; panelId?: string; expectedThreadId?: string; handoffCwd?: string; includeActions?: boolean; metricsOnly?: boolean }, signal: AbortSignal,
  tmux?: TmuxService,
): Promise<TerminalConversationResponse> {
  try {
    const before = await resolveReadingTarget(manager, sessionId, query.panelId, tmux, query.reader);
    if (query.expectedThreadId && before.target?.threadId !== query.expectedThreadId) changed();
    const target = before.target;
    const supported = ["codex", "claude", "pi", "trae", "traecli", "traex", "agy"];
    if (!target || !supported.includes(target.provider)) return {
      target, availability: (target || (before.agent && !supported.includes(before.agent)))
        ? "provider_unsupported" : "no_thread",
      readAt: new Date().toISOString(), partial: false, turns: [],
    };
    const connection = await discoverAppServer({ env: process.env });
    if (!connection) throw new Error("App Server unavailable");
    const response = await new AppServerClient(connection).getConversation(target.threadId,
      AbortSignal.any([signal, AbortSignal.timeout(20_000)]), {
        provider: target.provider,
        handoffCwd: query.handoffCwd,
        includeActions: query.includeActions,
        metricsOnly: query.metricsOnly,
      });
    const after = await resolveReadingTarget(manager, sessionId, query.panelId, tmux, query.reader);
    if (JSON.stringify(before) !== JSON.stringify(after) || response.threadId !== target.threadId ||
      response.provider !== target.provider) changed();
    return {
      target,
      availability: response.availability,
      readAt: response.readAt,
      partial: response.partial,
      turns: response.turns,
      ...(response.sessionMetrics ? { sessionMetrics: response.sessionMetrics } : {}),
      ...(response.handoff && { handoff: response.handoff }),
    };
  } catch (error) {
    if (error instanceof TerminalConversationError) throw error;
    if (error instanceof AppServerConversationError && error.status === 409) {
      if (error.code === "HANDOFF_PROJECTION_UNAVAILABLE" && error.message)
        throw new TerminalConversationError(409, error.code, error.message);
      changed();
    }
    if (error instanceof AppServerConversationError && error.status === 413)
      throw new TerminalConversationError(413, "CONVERSATION_TOO_LARGE", "会话记录超过读取上限");
    throw new TerminalConversationError(503, "CONVERSATION_UNAVAILABLE", "会话读取暂不可用，请手动重试");
  }
}
