import type { TerminalTaskChangedEventPayload } from "@runweave/shared/terminal/events";
import type {
  CloseTerminalSessionChildSummary,
  CloseTerminalSessionRequest,
  CloseTerminalSessionResponse,
  TerminalTask,
} from "@runweave/shared/terminal/task";
import type { TerminalSessionCreationOptions } from "../application/create-session";
import { deleteTerminalSession } from "../application/delete-session";
import type { TerminalSessionManager } from "../manager/manager";
import { recordTerminalSessionDeleted } from "../runtime/activity-events";
import { type TaskSourceDeliveryHook, TerminalTaskError } from "./contracts";
import type { TerminalTaskStore } from "./store";

export function listLiveDeliverToSourceChildSnapshots(
  store: TerminalTaskStore,
  manager: TerminalSessionManager,
  parentSessionId: string,
): CloseTerminalSessionChildSummary[] {
  const children: CloseTerminalSessionChildSummary[] = [];
  for (const task of store.tasks.values()) {
    if (
      task.deliverToSource !== true ||
      task.sourceTerminalSessionId !== parentSessionId ||
      !task.terminalSessionId ||
      !manager.getSession(task.terminalSessionId)
    ) {
      continue;
    }
    children.push({
      taskId: task.taskId,
      terminalSessionId: task.terminalSessionId,
      control: task.control,
      goal: task.goal,
      phase: task.phase,
    });
  }
  return children;
}

export interface CloseSourceSessionDeps {
  store: TerminalTaskStore;
  manager: TerminalSessionManager;
  options: TerminalSessionCreationOptions;
  sourceDelivery?: TaskSourceDeliveryHook;
  unwatchTaskSession: (taskId: string) => void;
  mutateTask: <T>(
    id: string,
    mutator: (task: TerminalTask) => Promise<{ changed: boolean; result: T }> | { changed: boolean; result: T },
    emitReason?: TerminalTaskChangedEventPayload["reason"],
  ) => Promise<T | undefined>;
}

export async function executeCloseSourceSessionWithChildren(
  deps: CloseSourceSessionDeps,
  parentSessionId: string,
  request: CloseTerminalSessionRequest,
): Promise<CloseTerminalSessionResponse | null> {
  const { store, manager, options, sourceDelivery, unwatchTaskSession, mutateTask } = deps;
  const parentSession = manager.getSession(parentSessionId);
  if (!parentSession) return null;

  const currentChildren = listLiveDeliverToSourceChildSnapshots(store, manager, parentSessionId);
  const snapshotKey = (item: { taskId: string; terminalSessionId: string; control: string }) =>
    `${item.taskId}\u0000${item.terminalSessionId}\u0000${item.control}`;
  const expectedKeys = request.expectedChildren.map(snapshotKey).sort();
  const currentKeys = currentChildren.map(snapshotKey).sort();
  const uniqueExpected = new Set(expectedKeys);
  const matches =
    uniqueExpected.size === expectedKeys.length &&
    expectedKeys.length === currentKeys.length &&
    expectedKeys.every((entry, idx) => entry === currentKeys[idx]);
  if (!matches) {
    throw new TerminalTaskError(
      409,
      "child_subtasks_changed",
      "父终端名下子任务列表或人工接管状态已变化，请核对最新列表后重新确认",
      { currentChildren },
    );
  }

  const deleteAndEmit = async (
    sessionId: string,
    sessionRecord: NonNullable<ReturnType<TerminalSessionManager["getSession"]>>,
  ): Promise<boolean> => {
    const deleted = await deleteTerminalSession(sessionId, {
      ...options,
      terminalSessionManager: manager,
    });
    if (deleted) {
      options.terminalEventService?.record({
        kind: "terminal_session_deleted",
        terminalSessionId: sessionId,
        projectId: sessionRecord.projectId,
        payload: {
          terminalSessionId: sessionId,
          projectId: sessionRecord.projectId,
        },
      });
      recordTerminalSessionDeleted(options.activity, sessionRecord);
    }
    return deleted;
  };

  if (request.childSubtasks === "unbind") {
    const unboundTaskIds: string[] = [];
    for (const child of currentChildren) {
      await manager.clearSessionSource(child.terminalSessionId);
      unwatchTaskSession(child.taskId);
      sourceDelivery?.cancelIdleRecycle(child.taskId);
      sourceDelivery?.clearTaskBindings(child.taskId);
      await mutateTask(
        child.taskId,
        (live) => {
          live.deliverToSource = false;
          live.control = "human";
          live.controlReason = "parent_detached";
          live.idleRecycleAt = null;
          for (const d of live.dispatches) {
            if (d.status === "queued") {
              d.status = "failed_before_send";
              d.sentAt = null;
            }
            if (
              d.sourceDelivery &&
              (d.sourceDelivery.state === "not_ready" ||
                d.sourceDelivery.state === "pending")
            ) {
              d.sourceDelivery = {
                ...d.sourceDelivery,
                state: "manual_only",
                manualReason: "parent_deleted",
              };
            }
          }
          return { changed: true, result: undefined };
        },
        "detached",
      );
      unboundTaskIds.push(child.taskId);
    }

    const deletedParent = await deleteAndEmit(parentSessionId, parentSession);
    return {
      closedSessionIds: deletedParent ? [parentSessionId] : [],
      unboundTaskIds,
    };
  }

  const closedSessionIds: string[] = [];
  const failedChildSessionIds: string[] = [];
  for (const child of currentChildren) {
    const childSession = manager.getSession(child.terminalSessionId);
    if (childSession) {
      try {
        if (await deleteAndEmit(child.terminalSessionId, childSession)) {
          closedSessionIds.push(child.terminalSessionId);
        }
      } catch (error) {
        failedChildSessionIds.push(child.terminalSessionId);
        throw new TerminalTaskError(
          500,
          "child_session_delete_failed",
          error instanceof Error
            ? `删除子终端失败，已中止关闭父终端：${error.message}`
            : "删除子终端失败，已中止关闭父终端",
          { failedChildSessionIds },
        );
      }
    }
    unwatchTaskSession(child.taskId);
    sourceDelivery?.cancelIdleRecycle(child.taskId);
    sourceDelivery?.clearTaskBindings(child.taskId);
    await mutateTask(
      child.taskId,
      (live) => {
        let changed = false;
        if (live.idleRecycleAt != null) {
          live.idleRecycleAt = null;
          changed = true;
        }
        for (const d of live.dispatches) {
          if (d.status === "queued") {
            d.status = "failed_before_send";
            d.sentAt = null;
            changed = true;
          }
          if (
            d.sourceDelivery &&
            (d.sourceDelivery.state === "not_ready" ||
              d.sourceDelivery.state === "pending")
          ) {
            d.sourceDelivery = {
              ...d.sourceDelivery,
              state: "manual_only",
              manualReason: "interrupted_or_closed",
            };
            changed = true;
          }
        }
        return { changed, result: undefined };
      },
      "deleted",
    );
  }

  if (await deleteAndEmit(parentSessionId, parentSession)) {
    closedSessionIds.push(parentSessionId);
  }
  return { closedSessionIds, unboundTaskIds: [] };
}
