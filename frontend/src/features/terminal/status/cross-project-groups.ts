import type { AttentionSlot } from "@runweave/shared/attention";
import type { TerminalPanelWorkspace } from "@runweave/shared/terminal/panel";
import type { TerminalProjectListItem } from "@runweave/shared/terminal/project";
import {
  resolveTerminalParentProjectId,
  type TerminalProjectContextListItem,
  type WorktreeGovernanceItem,
} from "@runweave/shared/terminal/project-context";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import type { TerminalState } from "@runweave/shared/terminal/state";
import { formatTerminalSessionName } from "../state/session-name";
import {
  makeSidebarSelectionKey,
  type SidebarCleanupItemKind,
} from "../state/sidebar-view-store";
import {
  TERMINAL_AGGREGATE_HAS_BELL,
  TERMINAL_AGGREGATE_HAS_COMPLETION,
  TERMINAL_AGGREGATE_IS_WORKING,
} from "../state/workspace-store";
import {
  SAFE_CLEANABLE_BUCKETS,
  getNeedsActionLabel,
  isSessionNeedsAction,
  isSessionRunning,
  resolveLiveSessionProgramStatus,
} from "./cleanup-safety";

export {
  evaluateTerminalCleanupSafety,
  evaluateWorktreeCleanupSafety,
  resolveStatusItemCleanupCandidate,
  type SidebarCleanupCandidate,
} from "./cleanup-safety";

export type CrossProjectStatusGroupId =
  | "needs_action"
  | "running"
  | "done_cleanable";

export interface CrossProjectStatusItem {
  selectionKey: string;
  kind: SidebarCleanupItemKind;
  id: string;
  group: CrossProjectStatusGroupId;
  parentProjectId: string;
  projectName: string;
  contextProjectId: string;
  contextName: string;
  branch: string | null;
  terminalSessionId: string | null;
  title: string;
  subtitle: string;
  agent: string | null;
  statusMask: number;
  safeToClean: boolean;
  canForceConfirm: boolean;
  unsafeReason: string | null;
  context?: TerminalProjectContextListItem;
  governance?: WorktreeGovernanceItem;
  session?: TerminalSessionListItem;
  lastActivityMs: number;
}

export interface CrossProjectStatusGroup {
  id: CrossProjectStatusGroupId;
  label: string;
  tone: "amber" | "sky" | "emerald";
  items: CrossProjectStatusItem[];
}

export interface SelectCrossProjectStatusGroupsInput {
  projects: readonly TerminalProjectListItem[];
  contextsByParentProjectId: Readonly<
    Record<string, readonly TerminalProjectContextListItem[]>
  >;
  governanceByParentProjectId: Readonly<
    Record<string, ReadonlyMap<string, WorktreeGovernanceItem>>
  >;
  sessions: readonly TerminalSessionListItem[];
  panelWorkspaceBySessionId?: Readonly<Record<string, TerminalPanelWorkspace>>;
  attentionSlotsBySessionId?: Readonly<Record<string, AttentionSlot>>;
  completionMarkers: Readonly<Record<string, number>>;
  terminalStateBySessionId: Readonly<Record<string, TerminalState>>;
  pendingRemovalKeys: ReadonlySet<string>;
  activeSubtaskCountByParentId?: Readonly<Record<string, number>>;
}

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatWorktreeCleanableSubtitle(
  governance: WorktreeGovernanceItem,
): string {
  if (governance.prState === "merged" && governance.prNumber) {
    return `PR #${governance.prNumber} · 已合并 · 干净`;
  }
  if (governance.bucket === "idle_hot_slot") {
    return "空闲热槽位 · 干净";
  }
  if (governance.bucket === "cleanable_stale") {
    return "久置已合并 · 干净";
  }
  return "已合并 · 干净";
}

function buildTerminalTitle(
  session: TerminalSessionListItem,
  context: TerminalProjectContextListItem | undefined,
  projectName: string,
): string {
  const alias = session.alias?.trim();
  const contextLabel = context
    ? context.isPrimary
      ? projectName
      : context.name
    : projectName;
  if (alias) {
    return context && !context.isPrimary ? `${context.name} · ${alias}` : alias;
  }
  if (context && !context.isPrimary) {
    return context.branch ? `${context.name} · ${context.branch}` : context.name;
  }
  const sessionName = formatTerminalSessionName({
    alias: session.alias,
    cwd: session.cwd,
    activeCommand: session.activeCommand,
  });
  if (context?.branch) {
    return `${contextLabel} · ${context.branch}`;
  }
  return sessionName || contextLabel;
}

export function selectCrossProjectStatusGroups(
  input: SelectCrossProjectStatusGroupsInput,
): CrossProjectStatusGroup[] {
  const {
    projects,
    contextsByParentProjectId,
    governanceByParentProjectId,
    sessions,
    panelWorkspaceBySessionId,
    attentionSlotsBySessionId,
    completionMarkers,
    terminalStateBySessionId,
    pendingRemovalKeys,
    activeSubtaskCountByParentId,
  } = input;

  const projectById = new Map<string, TerminalProjectListItem>(
    projects.map((project) => [project.projectId, project]),
  );
  const contextByProjectId = new Map<string, TerminalProjectContextListItem>();
  for (const project of projects) {
    for (const context of contextsByParentProjectId[project.projectId] ?? []) {
      contextByProjectId.set(context.projectId, context);
    }
  }

  const needsActionItems: CrossProjectStatusItem[] = [];
  const runningItems: CrossProjectStatusItem[] = [];
  const doneCleanableItems: CrossProjectStatusItem[] = [];
  const activeOrBlockedContextIds = new Set<string>();

  for (const session of sessions) {
    const terminalKey = makeSidebarSelectionKey(
      "terminal",
      session.terminalSessionId,
    );
    const worktreeKey = makeSidebarSelectionKey("worktree", session.projectId);
    if (
      pendingRemovalKeys.has(terminalKey) ||
      pendingRemovalKeys.has(worktreeKey)
    ) {
      continue;
    }

    const parentProjectId = resolveTerminalParentProjectId(session.projectId);
    const parentProject = projectById.get(parentProjectId);
    if (!parentProject) continue;

    const context = contextByProjectId.get(session.projectId);
    const terminalState =
      terminalStateBySessionId[session.terminalSessionId] ??
      session.terminalState;
    const programStatus = resolveLiveSessionProgramStatus(
      session,
      panelWorkspaceBySessionId,
    );
    const needsAction = isSessionNeedsAction(
      session,
      panelWorkspaceBySessionId,
      attentionSlotsBySessionId,
    );
    const running = isSessionRunning(
      session,
      terminalStateBySessionId,
      panelWorkspaceBySessionId,
    );
    const hasUnreadCompletion =
      Boolean(completionMarkers[session.terminalSessionId]) ||
      session.completionRevision > session.acknowledgedCompletionRevision;
    const isDone =
      hasUnreadCompletion ||
      programStatus?.state === "done" ||
      Boolean(session.doneAt);

    let statusMask = 0;
    if (needsAction) statusMask |= TERMINAL_AGGREGATE_HAS_BELL;
    if (running) statusMask |= TERMINAL_AGGREGATE_IS_WORKING;
    if (hasUnreadCompletion || isDone) {
      statusMask |= TERMINAL_AGGREGATE_HAS_COMPLETION;
    }

    const title = buildTerminalTitle(session, context, parentProject.name);
    const contextName = context?.name ?? parentProject.name;
    const branch = context?.branch ?? null;
    const agent = terminalState?.agent ?? session.threadProvider ?? null;
    const lastActivityMs = Math.max(
      parseTimestampMs(session.lastActivityAt),
      parseTimestampMs(session.createdAt),
    );
    const baseItem = {
      selectionKey: terminalKey,
      kind: "terminal" as const,
      id: session.terminalSessionId,
      parentProjectId,
      projectName: parentProject.name,
      contextProjectId: session.projectId,
      contextName,
      branch,
      terminalSessionId: session.terminalSessionId,
      title,
      agent,
      statusMask,
      context,
      session,
      lastActivityMs,
    };

    if (needsAction) {
      activeOrBlockedContextIds.add(session.projectId);
      const reason = getNeedsActionLabel(
        session,
        panelWorkspaceBySessionId,
        attentionSlotsBySessionId,
      );
      needsActionItems.push({
        ...baseItem,
        group: "needs_action",
        subtitle: [agent, reason].filter(Boolean).join(" · "),
        safeToClean: false,
        canForceConfirm: true,
        unsafeReason: `终端正在等待处理（${reason}）`,
      });
      continue;
    }

    if (running) {
      activeOrBlockedContextIds.add(session.projectId);
      const runningLabel =
        programStatus?.source === "osc"
          ? programStatus.state === "starting"
            ? "启动中"
            : "运行中"
          : terminalState?.state === "agent_starting"
            ? "启动中"
            : "运行中";
      runningItems.push({
        ...baseItem,
        group: "running",
        subtitle: [agent, runningLabel].filter(Boolean).join(" · "),
        safeToClean: false,
        canForceConfirm: true,
        unsafeReason: "终端内存在运行中的 Agent",
      });
      continue;
    }

    if (isDone) {
      const doneLabel = hasUnreadCompletion ? "已完成 · 未读" : "已完成";
      const activeSubtaskCount =
        activeSubtaskCountByParentId?.[session.terminalSessionId] ?? 0;
      doneCleanableItems.push({
        ...baseItem,
        group: "done_cleanable",
        subtitle: [
          agent,
          doneLabel,
          activeSubtaskCount > 0 ? `含 ${activeSubtaskCount} 个存活子任务` : null,
        ]
          .filter(Boolean)
          .join(" · "),
        safeToClean: activeSubtaskCount === 0,
        canForceConfirm: activeSubtaskCount > 0,
        unsafeReason:
          activeSubtaskCount > 0
            ? `名下有 ${activeSubtaskCount} 个存活子任务终端`
            : null,
      });
    }
  }

  for (const project of projects) {
    const governanceMap = governanceByParentProjectId[project.projectId];
    if (!governanceMap) continue;
    for (const context of contextsByParentProjectId[project.projectId] ?? []) {
      if (context.isPrimary || context.pinned) continue;
      if (activeOrBlockedContextIds.has(context.projectId)) continue;
      const worktreeKey = makeSidebarSelectionKey("worktree", context.projectId);
      if (pendingRemovalKeys.has(worktreeKey)) continue;
      const governance = governanceMap.get(context.projectId);
      if (
        !governance ||
        !governance.canSafeDelete ||
        governance.isDirty ||
        governance.pinned ||
        governance.runningAgentCount > 0 ||
        governance.mergedIntoBase !== true ||
        !SAFE_CLEANABLE_BUCKETS.has(governance.bucket)
      ) {
        continue;
      }
      doneCleanableItems.push({
        selectionKey: worktreeKey,
        kind: "worktree",
        id: context.projectId,
        group: "done_cleanable",
        parentProjectId: project.projectId,
        projectName: project.name,
        contextProjectId: context.projectId,
        contextName: context.name,
        branch: context.branch,
        terminalSessionId: null,
        title: context.name,
        subtitle: formatWorktreeCleanableSubtitle(governance),
        agent: null,
        statusMask: 0,
        safeToClean: true,
        canForceConfirm: false,
        unsafeReason: null,
        context,
        governance,
        lastActivityMs: parseTimestampMs(governance.lastActivityAt),
      });
    }
  }

  const sortItems = (a: CrossProjectStatusItem, b: CrossProjectStatusItem) =>
    b.lastActivityMs - a.lastActivityMs ||
    a.projectName.localeCompare(b.projectName) ||
    a.title.localeCompare(b.title);

  needsActionItems.sort(sortItems);
  runningItems.sort(sortItems);
  doneCleanableItems.sort(sortItems);

  return [
    { id: "needs_action", label: "待处理", tone: "amber", items: needsActionItems },
    { id: "running", label: "运行中", tone: "sky", items: runningItems },
    {
      id: "done_cleanable",
      label: "已完成 / 可清理",
      tone: "emerald",
      items: doneCleanableItems,
    },
  ];
}
