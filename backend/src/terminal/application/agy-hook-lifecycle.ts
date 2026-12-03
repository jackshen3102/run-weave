import { isDeepStrictEqual } from "node:util";
import {
  agyHookStatus,
  isNewerAgyContext,
  type AgyAgentContext,
} from "@runweave/shared/terminal/agy-agent";
import type { TerminalSessionManager } from "../manager/manager";
import type { TerminalPanelRecord, TerminalSessionRecord } from "../manager/records";
import { resolveAgyConversationHierarchy } from "../runtime/agy-conversation-hierarchy";
import type { TerminalStateObservationPort } from "../state/observation-port";

const queues = new WeakMap<TerminalSessionManager, Map<string, Promise<unknown>>>();

export async function withAgyHookQueue<T>(
  manager: TerminalSessionManager,
  id: string,
  action: () => Promise<T>,
): Promise<T> {
  let pendingBySession = queues.get(manager);
  if (!pendingBySession) queues.set(manager, (pendingBySession = new Map()));
  const pending = (pendingBySession.get(id) ?? Promise.resolve())
    .catch(() => {})
    .then(action);
  pendingBySession.set(id, pending);
  try {
    return await pending;
  } finally {
    if (pendingBySession.get(id) === pending) pendingBySession.delete(id);
  }
}

/** Call after the existing Panel/provider/operation gates, inside the session queue. */
export async function recordAgyHookContext(
  manager: TerminalSessionManager,
  session: TerminalSessionRecord,
  panel: TerminalPanelRecord | null,
  next: AgyAgentContext,
  observationPort?: TerminalStateObservationPort,
): Promise<
  | {
      accepted: true;
      status: "running" | "idle" | null;
      alreadyRunning: boolean;
      hierarchy: {
        isSubagent: boolean;
        depth: number;
        rootConversationId: string;
        source: "db" | "fs" | "reverse_panel" | "none";
      };
    }
  | {
      accepted: false;
      activityReplayAllowed: boolean;
      subagentFiltered?: boolean;
      hierarchy: {
        isSubagent: boolean;
        depth: number;
        rootConversationId: string;
        source: "db" | "fs" | "reverse_panel" | "none";
      };
    }
> {
  const owner = panel ?? session;
  const previous = owner.agy;
  const status = agyHookStatus(next);
  // Subagent conversations run inside the same agy process and must never
  // hijack the terminal/panel binding or emit terminal completions.
  const resolveHierarchy = (conversationId: string, candidateParentId?: string) =>
    observationPort?.resolveAgyHierarchy
      ? observationPort.resolveAgyHierarchy(conversationId, candidateParentId)
      : resolveAgyConversationHierarchy(conversationId, undefined, candidateParentId);
  const hierarchyResult = resolveHierarchy(
    next.conversationId,
    previous?.conversationId,
  );
  const hierarchy = {
    isSubagent: hierarchyResult.isSubagent,
    depth: hierarchyResult.depth ?? (hierarchyResult.isSubagent ? 1 : 0),
    rootConversationId: hierarchyResult.rootConversationId,
    source: hierarchyResult.source ?? (hierarchyResult.isSubagent ? ("db" as const) : ("none" as const)),
  };
  if (hierarchyResult.isSubagent) {
    return {
      accepted: false,
      activityReplayAllowed: false,
      subagentFiltered: true,
      hierarchy,
    };
  }
  const reclaimingFromSubagent = Boolean(
    previous &&
      previous.instanceId === next.instanceId &&
      previous.conversationId !== next.conversationId &&
      next.observedAt > previous.observedAt &&
      resolveHierarchy(previous.conversationId)
        .rootConversationId === next.conversationId,
  );
  // Only SessionStart or active work may acquire a new instance/conversation.
  // A subagent conversationId or delayed Stop from an unbound process is ignored.
  if (
    (!reclaimingFromSubagent && !isNewerAgyContext(next, previous)) ||
    ((!previous || previous.instanceId !== next.instanceId) &&
      next.event !== "sessionstart" &&
      status !== "running")
  ) {
    return {
      accepted: false,
      activityReplayAllowed: isDeepStrictEqual(previous, next),
      hierarchy,
    };
  }
  const alreadyRunning =
    previous?.conversationId === next.conversationId &&
    owner.terminalState?.state === "agent_running";
  owner.agy = next;
  if (panel) {
    await manager.upsertPanel(panel);
  } else {
    await manager.updateSessionThreadId(
      session.id,
      session.threadId ?? null,
      session.threadProvider ?? null,
      undefined,
      undefined,
      next,
    );
  }
  return { accepted: true, status, alreadyRunning, hierarchy };
}
