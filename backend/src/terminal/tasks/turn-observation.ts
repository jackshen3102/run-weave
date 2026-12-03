import type { AppServerThreadDetailTurn } from "@runweave/shared/app-server-events";
import type { TerminalTask, TerminalTaskProvider } from "@runweave/shared/terminal/task";
import type { AppServerHistoryGateway } from "../../work-history/app-server-history-gateway";
import { resolveConversationTarget } from "../application/conversation";
import type { TerminalSessionManager } from "../manager/manager";
import { conflict } from "./contracts";
import { buildTaskDispatchMarker } from "./receipt";

export async function readNativeTaskTurns(input: {
  history: AppServerHistoryGateway;
  manager: TerminalSessionManager;
  task: TerminalTask;
  expectedProvider: TerminalTaskProvider;
  sessionId: string;
  panelId?: string;
  threadId?: string;
  assertIdentity: () => void;
}): Promise<{ turns: AppServerThreadDetailTurn[]; partial: boolean }> {
  const { history, manager, expectedProvider, sessionId, panelId, threadId, assertIdentity } = input;
  if (!threadId) return { turns: [], partial: false };
  if (expectedProvider === "codex") {
    const response = await history.getThreadDetail(threadId);
    assertIdentity();
    if (resolveConversationTarget(manager, sessionId, panelId).target?.threadId !== threadId) {
      conflict("target_changed", "Thread changed while reading");
    }
    if (
      response.availability !== "available" ||
      !response.detail ||
      !("threadId" in response.detail) ||
      response.detail.provider !== "codex" ||
      response.detail.threadId !== threadId
    ) {
      throw new Error("Native Codex turn history unavailable");
    }
    return {
      turns: response.detail.turns,
      partial: response.detail.turns.some((turn) => turn.itemsView !== "full"),
    };
  }
  const response = await history.getConversation(threadId, { provider: "agy" });
  assertIdentity();
  if (resolveConversationTarget(manager, sessionId, panelId).target?.threadId !== threadId) {
    conflict("target_changed", "Thread changed while reading");
  }
  if (
    !response ||
    response.availability !== "available" ||
    response.provider !== "agy" ||
    response.threadId !== threadId
  ) {
    throw new Error("Native AGY turn history unavailable");
  }
  const turns: AppServerThreadDetailTurn[] = response.turns.map((turn) => ({
    id: turn.id,
    status: turn.inProgress ? "inProgress" : turn.completedAt ? "completed" : "interrupted",
    ...(turn.startedAt ?? turn.messages[0]?.createdAt
      ? { startedAt: turn.startedAt ?? turn.messages[0]?.createdAt }
      : {}),
    ...(turn.completedAt ? { completedAt: turn.completedAt } : {}),
    itemsView: response.partial ? "summary" : "full",
    itemCount: turn.messages.length,
    messages: turn.messages.map((m) => ({
      id: m.id,
      role: m.role,
      text: m.text,
      ...(m.phase ? { phase: m.phase } : {}),
    })),
  }));
  return { turns, partial: response.partial };
}

export function reconcileTaskDispatchesWithTurns(
  task: TerminalTask,
  turns: readonly AppServerThreadDetailTurn[],
): boolean {
  let changed = false;
  for (const dispatch of task.dispatches) {
    if (
      dispatch.status === "queued" ||
      dispatch.status === "failed_before_send" ||
      !dispatch.wireText.trim()
    ) {
      continue;
    }
    const marker = buildTaskDispatchMarker(task.taskId, dispatch.dispatchId);
    const matches = turns.filter((turn) =>
      turn.messages.some(
        (m) =>
          m.role === "user" &&
          (m.text.trim() === dispatch.wireText.trim() ||
            (dispatch.wireText.startsWith(marker) && m.text.includes(marker))),
      ),
    );
    if (matches.length !== 1) continue;
    const turn = matches[0]!;
    if (dispatch.turnId && dispatch.turnId !== turn.id) continue;
    if (dispatch.status !== "received" || dispatch.turnStatus !== turn.status) {
      dispatch.status = "received";
      dispatch.turnId = turn.id;
      dispatch.turnStatus = turn.status;
      changed = true;
    }
  }
  return changed;
}
