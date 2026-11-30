import type {
  TerminalProjectContextListItem,
  WorktreeGovernanceItem,
} from "@runweave/shared/terminal/project-context";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import type { TerminalState } from "@runweave/shared/terminal/state";
import {
  makeSidebarSelectionKey,
  type SidebarCleanupItemKind,
} from "../state/sidebar-view-store";

export interface SidebarCleanupCandidate {
  selectionKey: string;
  kind: SidebarCleanupItemKind;
  id: string;
  parentProjectId: string;
  label: string;
  branch?: string | null;
  projectName?: string;
  safe: boolean;
  canForceConfirm: boolean;
  unsafeReason: string | null;
  dirtyPreviewFiles?: string[];
  changedFilesCount?: number;
  untrackedFilesCount?: number;
}

export const SAFE_CLEANABLE_BUCKETS = new Set([
  "cleanable_merged",
  "cleanable_stale",
  "idle_hot_slot",
]);

export function isSessionNeedsAction(
  session: TerminalSessionListItem,
  bellMarkers: Readonly<Record<string, boolean>>,
): boolean {
  return (
    Boolean(bellMarkers[session.terminalSessionId]) ||
    session.programStatus?.state === "blocked" ||
    session.programStatus?.state === "error"
  );
}

export function isSessionRunning(
  session: TerminalSessionListItem,
  terminalStateBySessionId: Readonly<Record<string, TerminalState>>,
): boolean {
  const terminalState =
    terminalStateBySessionId[session.terminalSessionId] ?? session.terminalState;
  return (
    terminalState?.state === "agent_running" ||
    terminalState?.state === "agent_starting" ||
    session.programStatus?.state === "working" ||
    session.programStatus?.state === "starting"
  );
}

export function getNeedsActionLabel(
  session: TerminalSessionListItem,
  bellMarkers: Readonly<Record<string, boolean>>,
): string {
  const programStatus = session.programStatus;
  if (programStatus?.state === "blocked") {
    if (programStatus.kind === "permission") return "待确认权限";
    if (programStatus.kind === "question") return "待回答提问";
    if (programStatus.kind === "auth") return "需认证授权";
    return "等待人工接管";
  }
  if (programStatus?.state === "error") {
    return "执行异常";
  }
  if (bellMarkers[session.terminalSessionId]) {
    return "待处理提醒";
  }
  return "待处理";
}

export function evaluateWorktreeCleanupSafety(input: {
  context: TerminalProjectContextListItem;
  governance?: WorktreeGovernanceItem;
  sessions: readonly TerminalSessionListItem[];
  bellMarkers: Readonly<Record<string, boolean>>;
  terminalStateBySessionId: Readonly<Record<string, TerminalState>>;
  projectName?: string;
}): SidebarCleanupCandidate {
  const {
    context,
    governance,
    sessions,
    bellMarkers,
    terminalStateBySessionId,
    projectName,
  } = input;
  const selectionKey = makeSidebarSelectionKey("worktree", context.projectId);
  const contextSessions = sessions.filter(
    (session) => session.projectId === context.projectId,
  );
  const hasRunningLiveSession = contextSessions.some((session) =>
    isSessionRunning(session, terminalStateBySessionId),
  );
  const hasBlockedLiveSession = contextSessions.some((session) =>
    isSessionNeedsAction(session, bellMarkers),
  );

  const base = {
    selectionKey,
    kind: "worktree" as const,
    id: context.projectId,
    parentProjectId: context.parentProjectId,
    label: context.name,
    branch: context.branch,
    projectName,
  };

  if (context.isPrimary) {
    return {
      ...base,
      safe: false,
      canForceConfirm: false,
      unsafeReason: "主目录永久置顶保护，不可删除",
    };
  }
  if (context.pinned || governance?.pinned) {
    return {
      ...base,
      safe: false,
      canForceConfirm: false,
      unsafeReason: "已置顶保护（需先取消置顶才可删除）",
    };
  }
  if (
    hasRunningLiveSession ||
    hasBlockedLiveSession ||
    (governance?.runningAgentCount ?? 0) > 0
  ) {
    return {
      ...base,
      safe: false,
      canForceConfirm: false,
      unsafeReason: hasBlockedLiveSession
        ? "存在待确认或阻塞中的 Agent 终端"
        : "存在运行中的 Agent 终端",
    };
  }
  if (context.availability !== "available") {
    return {
      ...base,
      safe: false,
      canForceConfirm: false,
      unsafeReason:
        context.availability === "missing"
          ? "Worktree 目录缺失，请在整理弹窗执行 prune"
          : "Worktree 路径不可用，无法安全删除",
    };
  }
  if (!governance) {
    return {
      ...base,
      safe: false,
      canForceConfirm: true,
      unsafeReason: "尚未完成 Git 合并与工作区状态检查",
    };
  }
  if (governance.isDirty) {
    const dirtySummary =
      governance.changedFilesCount + governance.untrackedFilesCount > 0
        ? `（${governance.changedFilesCount} 个已修改 / ${governance.untrackedFilesCount} 个未跟踪）`
        : "";
    return {
      ...base,
      safe: false,
      canForceConfirm: true,
      unsafeReason: `存在未提交或未跟踪改动${dirtySummary}`,
      dirtyPreviewFiles: governance.dirtyPreviewFiles,
      changedFilesCount: governance.changedFilesCount,
      untrackedFilesCount: governance.untrackedFilesCount,
    };
  }
  if (
    governance.canSafeDelete &&
    governance.mergedIntoBase === true &&
    SAFE_CLEANABLE_BUCKETS.has(governance.bucket)
  ) {
    return {
      ...base,
      safe: true,
      canForceConfirm: false,
      unsafeReason: null,
    };
  }
  return {
    ...base,
    safe: false,
    canForceConfirm: true,
    unsafeReason:
      governance.blockReason ??
      (governance.mergedIntoBase === false
        ? "仍有未合入主分支的提交"
        : "无法确认是否已合入主分支"),
  };
}

export function evaluateTerminalCleanupSafety(input: {
  session: TerminalSessionListItem;
  parentProjectId: string;
  label: string;
  projectName?: string;
  bellMarkers: Readonly<Record<string, boolean>>;
  terminalStateBySessionId: Readonly<Record<string, TerminalState>>;
}): SidebarCleanupCandidate {
  const {
    session,
    parentProjectId,
    label,
    projectName,
    bellMarkers,
    terminalStateBySessionId,
  } = input;
  const base = {
    selectionKey: makeSidebarSelectionKey("terminal", session.terminalSessionId),
    kind: "terminal" as const,
    id: session.terminalSessionId,
    parentProjectId,
    label,
    projectName,
  };
  if (isSessionNeedsAction(session, bellMarkers)) {
    return {
      ...base,
      safe: false,
      canForceConfirm: true,
      unsafeReason: `终端正在等待处理（${getNeedsActionLabel(session, bellMarkers)}）`,
    };
  }
  if (isSessionRunning(session, terminalStateBySessionId)) {
    return {
      ...base,
      safe: false,
      canForceConfirm: true,
      unsafeReason: "终端内存在运行中的 Agent",
    };
  }
  return {
    ...base,
    safe: true,
    canForceConfirm: false,
    unsafeReason: null,
  };
}

export function resolveStatusItemCleanupCandidate(input: {
  item: {
    selectionKey: string;
    kind: SidebarCleanupItemKind;
    id: string;
    parentProjectId: string;
    title: string;
    branch: string | null;
    projectName: string;
    safeToClean: boolean;
    canForceConfirm: boolean;
    unsafeReason: string | null;
    context?: TerminalProjectContextListItem;
    governance?: WorktreeGovernanceItem;
    session?: TerminalSessionListItem;
  };
  governanceByParentProjectId: Readonly<
    Record<string, ReadonlyMap<string, WorktreeGovernanceItem>>
  >;
  sessions: readonly TerminalSessionListItem[];
  bellMarkers: Readonly<Record<string, boolean>>;
  terminalStateBySessionId: Readonly<Record<string, TerminalState>>;
}): SidebarCleanupCandidate {
  const {
    item,
    governanceByParentProjectId,
    sessions,
    bellMarkers,
    terminalStateBySessionId,
  } = input;
  if (item.kind === "worktree" && item.context) {
    return evaluateWorktreeCleanupSafety({
      context: item.context,
      governance:
        item.governance ??
        governanceByParentProjectId[item.parentProjectId]?.get(item.id),
      sessions,
      bellMarkers,
      terminalStateBySessionId,
      projectName: item.projectName,
    });
  }
  if (item.session) {
    return evaluateTerminalCleanupSafety({
      session: item.session,
      parentProjectId: item.parentProjectId,
      label: item.title,
      projectName: item.projectName,
      bellMarkers,
      terminalStateBySessionId,
    });
  }
  return {
    selectionKey: item.selectionKey,
    kind: item.kind,
    id: item.id,
    parentProjectId: item.parentProjectId,
    label: item.title,
    branch: item.branch,
    projectName: item.projectName,
    safe: item.safeToClean,
    canForceConfirm: item.canForceConfirm,
    unsafeReason: item.unsafeReason,
  };
}
