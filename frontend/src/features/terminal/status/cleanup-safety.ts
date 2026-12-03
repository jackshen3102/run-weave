import type { AttentionSlot, AttentionSnapshot } from "@runweave/shared/attention";
import type { TerminalPanelWorkspace } from "@runweave/shared/terminal/panel";
import {
  aggregateProgramStatus,
  type TerminalProgramStatus,
} from "@runweave/shared/terminal/program-status";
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

export interface SessionActionState {
  kind: "blocked" | "error";
  badgeLabel: string;
  detailLabel: string;
}

export function indexAttentionSlotsBySessionId(
  snapshot: AttentionSnapshot | null | undefined,
): Record<string, AttentionSlot> {
  if (!snapshot?.slots.length) return {};
  const bySessionId: Record<string, AttentionSlot> = {};
  for (const slot of snapshot.slots) {
    if (!bySessionId[slot.terminalSessionId]) {
      bySessionId[slot.terminalSessionId] = slot;
    }
  }
  return bySessionId;
}

export function resolveLiveSessionProgramStatus(
  session: TerminalSessionListItem,
  panelWorkspaceBySessionId?: Readonly<Record<string, TerminalPanelWorkspace>>,
): TerminalProgramStatus | undefined {
  if (session.status !== "running") return undefined;
  const workspace = panelWorkspaceBySessionId?.[session.terminalSessionId];
  return workspace
    ? aggregateProgramStatus(workspace.panels)
    : session.programStatus;
}

export function resolveSessionActionState(
  session: TerminalSessionListItem,
  panelWorkspaceBySessionId?: Readonly<Record<string, TerminalPanelWorkspace>>,
  attentionSlotsBySessionId?: Readonly<Record<string, AttentionSlot>>,
): SessionActionState | null {
  const programStatus = resolveLiveSessionProgramStatus(
    session,
    panelWorkspaceBySessionId,
  );
  if (programStatus?.state === "blocked") {
    if (programStatus.kind === "permission") {
      return { kind: "blocked", badgeLabel: "待确认", detailLabel: "待确认权限" };
    }
    if (programStatus.kind === "question") {
      return { kind: "blocked", badgeLabel: "待回答", detailLabel: "待回答提问" };
    }
    if (programStatus.kind === "auth") {
      return { kind: "blocked", badgeLabel: "需认证", detailLabel: "需认证授权" };
    }
    return { kind: "blocked", badgeLabel: "待确认", detailLabel: "等待人工接管" };
  }
  if (programStatus?.state === "error") {
    return { kind: "error", badgeLabel: "出错", detailLabel: "执行异常" };
  }

  if (session.status !== "running") return null;
  const slot = attentionSlotsBySessionId?.[session.terminalSessionId];
  if (!slot) return null;
  // Live panel workspaces update immediately over WS; do not let a lagged OSC
  // attention poll override a freshly cleared OSC program status.
  if (
    slot.source.evidence.startsWith("osc7501:") &&
    panelWorkspaceBySessionId?.[session.terminalSessionId]
  ) {
    return null;
  }
  if (slot.state === "needs_action" || slot.state === "blocked") {
    if (slot.actionKind === "permission") {
      return { kind: "blocked", badgeLabel: "待确认", detailLabel: "待确认权限" };
    }
    if (slot.actionKind === "question") {
      return { kind: "blocked", badgeLabel: "待回答", detailLabel: "待回答提问" };
    }
    if (slot.actionKind === "auth") {
      return { kind: "blocked", badgeLabel: "需认证", detailLabel: "需认证授权" };
    }
    if (slot.actionKind === "pr_attention") {
      return {
        kind: "blocked",
        badgeLabel: "PR 待处理",
        detailLabel: "PR 值守待处理",
      };
    }
    return { kind: "blocked", badgeLabel: "待确认", detailLabel: "等待人工接管" };
  }
  if (slot.state === "failed") {
    return { kind: "error", badgeLabel: "出错", detailLabel: "执行异常" };
  }
  return null;
}

export function isSessionNeedsAction(
  session: TerminalSessionListItem,
  panelWorkspaceBySessionId?: Readonly<Record<string, TerminalPanelWorkspace>>,
  attentionSlotsBySessionId?: Readonly<Record<string, AttentionSlot>>,
): boolean {
  return (
    resolveSessionActionState(
      session,
      panelWorkspaceBySessionId,
      attentionSlotsBySessionId,
    ) !== null
  );
}

export function isSessionRunning(
  session: TerminalSessionListItem,
  terminalStateBySessionId: Readonly<Record<string, TerminalState>>,
  panelWorkspaceBySessionId?: Readonly<Record<string, TerminalPanelWorkspace>>,
): boolean {
  const programStatus = resolveLiveSessionProgramStatus(
    session,
    panelWorkspaceBySessionId,
  );
  if (programStatus?.source === "osc") {
    return (
      programStatus.state === "working" || programStatus.state === "starting"
    );
  }
  const terminalState =
    terminalStateBySessionId[session.terminalSessionId] ?? session.terminalState;
  return (
    terminalState?.state === "agent_running" ||
    terminalState?.state === "agent_starting"
  );
}

export function getNeedsActionLabel(
  session: TerminalSessionListItem,
  panelWorkspaceBySessionId?: Readonly<Record<string, TerminalPanelWorkspace>>,
  attentionSlotsBySessionId?: Readonly<Record<string, AttentionSlot>>,
): string {
  return (
    resolveSessionActionState(
      session,
      panelWorkspaceBySessionId,
      attentionSlotsBySessionId,
    )?.detailLabel ?? "待处理"
  );
}

export function evaluateWorktreeCleanupSafety(input: {
  context: TerminalProjectContextListItem;
  governance?: WorktreeGovernanceItem;
  sessions: readonly TerminalSessionListItem[];
  panelWorkspaceBySessionId?: Readonly<Record<string, TerminalPanelWorkspace>>;
  attentionSlotsBySessionId?: Readonly<Record<string, AttentionSlot>>;
  terminalStateBySessionId: Readonly<Record<string, TerminalState>>;
  projectName?: string;
}): SidebarCleanupCandidate {
  const {
    context,
    governance,
    sessions,
    panelWorkspaceBySessionId,
    attentionSlotsBySessionId,
    terminalStateBySessionId,
    projectName,
  } = input;
  const selectionKey = makeSidebarSelectionKey("worktree", context.projectId);
  const contextSessions = sessions.filter(
    (session) => session.projectId === context.projectId,
  );
  const hasRunningLiveSession = contextSessions.some((session) =>
    isSessionRunning(
      session,
      terminalStateBySessionId,
      panelWorkspaceBySessionId,
    ),
  );
  const hasBlockedLiveSession = contextSessions.some((session) =>
    isSessionNeedsAction(
      session,
      panelWorkspaceBySessionId,
      attentionSlotsBySessionId,
    ),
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
  panelWorkspaceBySessionId?: Readonly<Record<string, TerminalPanelWorkspace>>;
  attentionSlotsBySessionId?: Readonly<Record<string, AttentionSlot>>;
  terminalStateBySessionId: Readonly<Record<string, TerminalState>>;
  activeSubtaskCountByParentId?: Readonly<Record<string, number>>;
}): SidebarCleanupCandidate {
  const {
    session,
    parentProjectId,
    label,
    projectName,
    panelWorkspaceBySessionId,
    attentionSlotsBySessionId,
    terminalStateBySessionId,
    activeSubtaskCountByParentId,
  } = input;
  const base = {
    selectionKey: makeSidebarSelectionKey("terminal", session.terminalSessionId),
    kind: "terminal" as const,
    id: session.terminalSessionId,
    parentProjectId,
    label,
    projectName,
  };
  if (
    isSessionNeedsAction(
      session,
      panelWorkspaceBySessionId,
      attentionSlotsBySessionId,
    )
  ) {
    return {
      ...base,
      safe: false,
      canForceConfirm: true,
      unsafeReason: `终端正在等待处理（${getNeedsActionLabel(
        session,
        panelWorkspaceBySessionId,
        attentionSlotsBySessionId,
      )}）`,
    };
  }
  if (
    isSessionRunning(
      session,
      terminalStateBySessionId,
      panelWorkspaceBySessionId,
    )
  ) {
    return {
      ...base,
      safe: false,
      canForceConfirm: true,
      unsafeReason: "终端内存在运行中的 Agent",
    };
  }
  const activeSubtaskCount =
    activeSubtaskCountByParentId?.[session.terminalSessionId] ?? 0;
  if (activeSubtaskCount > 0) {
    return {
      ...base,
      safe: false,
      canForceConfirm: true,
      unsafeReason: `名下有 ${activeSubtaskCount} 个存活子任务终端`,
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
  panelWorkspaceBySessionId?: Readonly<Record<string, TerminalPanelWorkspace>>;
  attentionSlotsBySessionId?: Readonly<Record<string, AttentionSlot>>;
  terminalStateBySessionId: Readonly<Record<string, TerminalState>>;
  activeSubtaskCountByParentId?: Readonly<Record<string, number>>;
}): SidebarCleanupCandidate {
  const {
    item,
    governanceByParentProjectId,
    sessions,
    panelWorkspaceBySessionId,
    attentionSlotsBySessionId,
    terminalStateBySessionId,
    activeSubtaskCountByParentId,
  } = input;
  if (item.kind === "worktree" && item.context) {
    return evaluateWorktreeCleanupSafety({
      context: item.context,
      governance:
        item.governance ??
        governanceByParentProjectId[item.parentProjectId]?.get(item.id),
      sessions,
      panelWorkspaceBySessionId,
      attentionSlotsBySessionId,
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
      panelWorkspaceBySessionId,
      attentionSlotsBySessionId,
      terminalStateBySessionId,
      activeSubtaskCountByParentId,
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
