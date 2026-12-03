import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import type { TerminalState } from "@runweave/shared/terminal/state";
import type {
  TaskDispatchReceiptOutcome,
  TerminalTask,
  TerminalTaskDispatch,
} from "@runweave/shared/terminal/task";
import { buildReceiptDismissKey } from "../state/subtask-ui-store";

export interface SubtaskChildEntry {
  task: TerminalTask;
  session: TerminalSessionListItem;
}

export type ParentSubtaskBadgeTone = "rose" | "amber" | "sky" | "emerald" | "slate";

export interface ParentSubtaskBadgeSummary {
  parentSessionId: string;
  children: SubtaskChildEntry[];
  totalCount: number;
  activeCount: number;
  tone: ParentSubtaskBadgeTone;
  hasFailure: boolean;
  hasNeedsDecision: boolean;
  hasPendingOrManualReceipt: boolean;
}

export interface SubtaskChildTabMeta {
  parentSessionId: string;
  task: TerminalTask;
  isTemporaryActive: boolean;
}

export interface SubtaskTabGroupingResult {
  displayedTabSessions: TerminalSessionListItem[];
  childrenByParentId: Record<string, ParentSubtaskBadgeSummary>;
  childMetaBySessionId: Record<string, SubtaskChildTabMeta>;
  deliverToSourceTaskBySessionId: Record<string, TerminalTask>;
}

const FAILURE_OUTCOMES = new Set<TaskDispatchReceiptOutcome>([
  "startup_failed",
  "dispatch_failed",
  "execution_failed",
  "turn_failed",
]);

export function getLatestSubtaskDispatch(
  task: TerminalTask,
): TerminalTaskDispatch | null {
  return task.dispatches.length > 0
    ? (task.dispatches[task.dispatches.length - 1] ?? null)
    : null;
}

export function isSubtaskDispatchFailed(
  dispatch: TerminalTaskDispatch | null | undefined,
): boolean {
  const outcome = dispatch?.sourceDelivery?.receipt?.outcome;
  return Boolean(outcome && FAILURE_OUTCOMES.has(outcome));
}

export function isSubtaskEntryRunning(
  entry: SubtaskChildEntry,
  terminalStateBySessionId: Readonly<Record<string, TerminalState>>,
): boolean {
  const { task, session } = entry;
  if (task.phase === "creating" || task.phase === "created" || task.phase === "starting") {
    return true;
  }
  const latest = getLatestSubtaskDispatch(task);
  if (latest && (latest.status === "queued" || latest.sourceDelivery?.state === "not_ready")) {
    return true;
  }
  const state =
    terminalStateBySessionId[session.terminalSessionId]?.state ??
    session.terminalState?.state;
  return state === "agent_running" || state === "agent_starting";
}

export function countActiveSubtasksByParentId(
  tasks: readonly TerminalTask[],
  sessions: readonly TerminalSessionListItem[],
): Record<string, number> {
  const liveSessionIds = new Set(sessions.map((s) => s.terminalSessionId));
  const counts: Record<string, number> = {};
  for (const task of tasks) {
    if (
      task.deliverToSource !== true ||
      !task.sourceTerminalSessionId ||
      !task.terminalSessionId ||
      !liveSessionIds.has(task.terminalSessionId)
    ) {
      continue;
    }
    counts[task.sourceTerminalSessionId] =
      (counts[task.sourceTerminalSessionId] ?? 0) + 1;
  }
  return counts;
}

export function getSubtaskLaunchDisabledReason(
  session: TerminalSessionListItem | null | undefined,
  tasks: readonly TerminalTask[],
): string | null {
  if (!session) return "请先选择终端会话";
  const isChild = tasks.some(
    (task) =>
      task.deliverToSource === true &&
      task.terminalSessionId === session.terminalSessionId,
  );
  if (isChild) return "受控子任务终端内禁止再次派发二级子任务";
  if (
    session.source?.type === "terminal" &&
    session.source.relation === "code-review"
  ) {
    return "独立代码 Review 终端不支持派发子任务";
  }
  if (session.status !== "running") return "仅运行中的终端可派发子任务";
  return null;
}

export function computeSubtaskTabGrouping(input: {
  visibleSessions: readonly TerminalSessionListItem[];
  tasks: readonly TerminalTask[];
  activeSessionId: string | null;
  expandedParentIds: Readonly<Record<string, boolean>>;
  terminalStateBySessionId: Readonly<Record<string, TerminalState>>;
  dismissedReceiptKeys: Readonly<Record<string, true>>;
  scope: string;
}): SubtaskTabGroupingResult {
  const {
    visibleSessions,
    tasks,
    activeSessionId,
    expandedParentIds,
    terminalStateBySessionId,
    dismissedReceiptKeys,
    scope,
  } = input;

  const visibleById = new Map<string, TerminalSessionListItem>(
    visibleSessions.map((session) => [session.terminalSessionId, session]),
  );

  const deliverToSourceTaskBySessionId: Record<string, TerminalTask> = {};
  const groupedChildTaskBySessionId = new Map<string, TerminalTask>();
  const rawChildrenByParentId = new Map<string, SubtaskChildEntry[]>();

  for (const task of tasks) {
    if (task.deliverToSource !== true || !task.terminalSessionId) continue;
    deliverToSourceTaskBySessionId[task.terminalSessionId] = task;

    const childSession = visibleById.get(task.terminalSessionId);
    const parentSessionId = task.sourceTerminalSessionId;
    if (
      !childSession ||
      !parentSessionId ||
      parentSessionId === task.terminalSessionId ||
      !visibleById.has(parentSessionId)
    ) {
      continue;
    }
    // Never fold non-task sessions such as code-review, context-handoff, or agent-fork.
    if (
      childSession.source?.type === "terminal" &&
      childSession.source.relation &&
      childSession.source.relation !== "task"
    ) {
      continue;
    }
    if (groupedChildTaskBySessionId.has(task.terminalSessionId)) continue;
    groupedChildTaskBySessionId.set(task.terminalSessionId, task);
    const existing = rawChildrenByParentId.get(parentSessionId) ?? [];
    existing.push({ task, session: childSession });
    rawChildrenByParentId.set(parentSessionId, existing);
  }

  // Keep children in their visibleSessions relative order.
  const visibleOrder = new Map(
    visibleSessions.map((session, index) => [session.terminalSessionId, index]),
  );
  const childrenByParentId: Record<string, ParentSubtaskBadgeSummary> = {};
  for (const [parentSessionId, entries] of rawChildrenByParentId.entries()) {
    entries.sort(
      (a, b) =>
        (visibleOrder.get(a.session.terminalSessionId) ?? 0) -
        (visibleOrder.get(b.session.terminalSessionId) ?? 0),
    );

    let activeCount = 0;
    let hasFailure = false;
    let hasNeedsDecision = false;
    let hasPendingOrManualReceipt = false;

    for (const entry of entries) {
      const latest = getLatestSubtaskDispatch(entry.task);
      const delivery = latest?.sourceDelivery;
      const receipt = delivery?.receipt;
      const running = isSubtaskEntryRunning(entry, terminalStateBySessionId);
      const failed =
        entry.task.phase === "unavailable" || isSubtaskDispatchFailed(latest);
      const needsDecision = Boolean(receipt?.needsDecision);
      const unignoredManual =
        delivery?.state === "manual_only" &&
        Boolean(receipt) &&
        !dismissedReceiptKeys[
          buildReceiptDismissKey(
            scope,
            entry.task.taskId,
            latest!.dispatchId,
            receipt!.completedAt,
          )
        ];
      const pendingDelivery =
        delivery?.state === "pending" || delivery?.state === "writing";

      if (failed) hasFailure = true;
      if (needsDecision) hasNeedsDecision = true;
      if (pendingDelivery || unignoredManual) {
        hasPendingOrManualReceipt = true;
      }
      if (running || pendingDelivery || unignoredManual || needsDecision) {
        activeCount += 1;
      }
    }

    const tone: ParentSubtaskBadgeTone = hasFailure
      ? "rose"
      : hasNeedsDecision
        ? "amber"
        : hasPendingOrManualReceipt || activeCount > 0
          ? "sky"
          : "emerald";

    childrenByParentId[parentSessionId] = {
      parentSessionId,
      children: entries,
      totalCount: entries.length,
      activeCount,
      tone,
      hasFailure,
      hasNeedsDecision,
      hasPendingOrManualReceipt,
    };
  }

  const displayedTabSessions: TerminalSessionListItem[] = [];
  const childMetaBySessionId: Record<string, SubtaskChildTabMeta> = {};

  for (const session of visibleSessions) {
    if (groupedChildTaskBySessionId.has(session.terminalSessionId)) {
      continue;
    }
    displayedTabSessions.push(session);
    const group = childrenByParentId[session.terminalSessionId];
    if (!group) continue;
    const isExpanded = Boolean(expandedParentIds[session.terminalSessionId]);
    if (isExpanded) {
      for (const child of group.children) {
        displayedTabSessions.push(child.session);
        childMetaBySessionId[child.session.terminalSessionId] = {
          parentSessionId: session.terminalSessionId,
          task: child.task,
          isTemporaryActive: false,
        };
      }
    } else if (activeSessionId) {
      const activeChild = group.children.find(
        (child) => child.session.terminalSessionId === activeSessionId,
      );
      if (activeChild) {
        displayedTabSessions.push(activeChild.session);
        childMetaBySessionId[activeChild.session.terminalSessionId] = {
          parentSessionId: session.terminalSessionId,
          task: activeChild.task,
          isTemporaryActive: true,
        };
      }
    }
  }

  return {
    displayedTabSessions,
    childrenByParentId,
    childMetaBySessionId,
    deliverToSourceTaskBySessionId,
  };
}

export function buildReorderedProjectSessionIds(input: {
  projectSessions: readonly TerminalSessionListItem[];
  displayedTabSessions: readonly TerminalSessionListItem[];
  childrenByParentId: Readonly<Record<string, ParentSubtaskBadgeSummary>>;
  fromIndex: number;
  toIndex: number;
}): string[] {
  const {
    projectSessions,
    displayedTabSessions,
    childrenByParentId,
    fromIndex,
    toIndex,
  } = input;
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= displayedTabSessions.length ||
    toIndex >= displayedTabSessions.length
  ) {
    return projectSessions.map((session) => session.terminalSessionId);
  }

  const reorderedDisplayed = [...displayedTabSessions];
  const [moved] = reorderedDisplayed.splice(fromIndex, 1);
  if (moved) {
    reorderedDisplayed.splice(toIndex, 0, moved);
  }

  const displayedIds = new Set(
    reorderedDisplayed.map((session) => session.terminalSessionId),
  );
  const result: string[] = [];
  const seen = new Set<string>();

  for (const session of reorderedDisplayed) {
    if (!seen.has(session.terminalSessionId)) {
      result.push(session.terminalSessionId);
      seen.add(session.terminalSessionId);
    }
    const group = childrenByParentId[session.terminalSessionId];
    if (group) {
      for (const child of group.children) {
        const childId = child.session.terminalSessionId;
        if (!displayedIds.has(childId) && !seen.has(childId)) {
          result.push(childId);
          seen.add(childId);
        }
      }
    }
  }

  for (const session of projectSessions) {
    if (!seen.has(session.terminalSessionId)) {
      result.push(session.terminalSessionId);
      seen.add(session.terminalSessionId);
    }
  }

  return result;
}
