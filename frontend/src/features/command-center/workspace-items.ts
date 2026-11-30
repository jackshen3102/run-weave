import type { AttentionSlot } from "@runweave/shared/attention";
import type { TerminalPanelWorkspace } from "@runweave/shared/terminal/panel";
import type { TerminalProjectListItem } from "@runweave/shared/terminal/project";
import type { TerminalProjectContextListItem } from "@runweave/shared/terminal/project-context";
import {
  parseTerminalChildProjectId,
  resolveTerminalParentProjectId,
} from "@runweave/shared/terminal/project-context";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import type { TerminalState } from "@runweave/shared/terminal/state";
import { loadRecentTerminalSelection } from "../terminal/input/recent-selection";
import { formatTerminalSessionName } from "../terminal/state/session-name";
import type { ProjectNavigationEntry } from "../terminal/state/workspace-store";
import {
  isSessionRunning,
  resolveLiveSessionProgramStatus,
  resolveSessionActionState,
} from "../terminal/status/cleanup-safety";
import type {
  CommandCenterStatusTone,
  CommandCenterWorkspaceItem,
} from "./types";

export function scoreCommandQuery(
  query: string,
  primaryText: string,
  secondaryFields: ReadonlyArray<string | null | undefined>,
): number {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return 1;
  }
  const tokens = trimmed.split(/\s+/u).filter(Boolean);
  const primary = primaryText.toLowerCase();
  const haystack = [
    primary,
    ...secondaryFields
      .filter((field): field is string => Boolean(field))
      .map((field) => field.toLowerCase()),
  ].join(" ");

  let score = 0;
  for (const token of tokens) {
    if (!haystack.includes(token)) {
      return 0;
    }
    if (primary === token) {
      score += 120;
    } else if (primary.startsWith(token)) {
      score += 80;
    } else if (primary.includes(token)) {
      score += 45;
    } else {
      score += 20;
    }
  }
  return score;
}

function parseTimestamp(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatRelativeAge(timestampMs: number): string | null {
  if (!timestampMs) return null;
  const diffSeconds = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSeconds < 60) return "刚刚";
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes} 分钟前`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours} 小时前`;
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays} 天前`;
}

function resolveSessionStatus(
  session: TerminalSessionListItem,
  terminalStateBySessionId: Readonly<Record<string, TerminalState>>,
  panelWorkspaceBySessionId: Readonly<Record<string, TerminalPanelWorkspace>>,
  attentionSlotsBySessionId: Readonly<Record<string, AttentionSlot>>,
  completionMarkers: Record<string, number>,
): { tone: CommandCenterStatusTone; label: string | null } {
  const actionState = resolveSessionActionState(
    session,
    panelWorkspaceBySessionId,
    attentionSlotsBySessionId,
  );
  if (actionState) {
    return {
      tone: "attention",
      label: actionState.badgeLabel,
    };
  }
  if (
    isSessionRunning(
      session,
      terminalStateBySessionId,
      panelWorkspaceBySessionId,
    )
  ) {
    return { tone: "working", label: "运行中" };
  }
  const programStatus = resolveLiveSessionProgramStatus(
    session,
    panelWorkspaceBySessionId,
  );
  if (
    completionMarkers[session.terminalSessionId] ||
    programStatus?.state === "done"
  ) {
    return { tone: "completed", label: "已完成" };
  }
  return { tone: "idle", label: null };
}

export interface BuildWorkspaceItemsInput {
  scope: string;
  query: string;
  projects: readonly TerminalProjectListItem[];
  sessions: readonly TerminalSessionListItem[];
  contextsByParentProjectId: Readonly<
    Record<string, readonly TerminalProjectContextListItem[]>
  >;
  activeParentProjectId: string | null;
  activeProjectId: string | null;
  activeSessionId: string | null;
  panelWorkspaceBySessionId: Readonly<Record<string, TerminalPanelWorkspace>>;
  attentionSlotsBySessionId: Readonly<Record<string, AttentionSlot>>;
  completionMarkers: Record<string, number>;
  terminalStateBySessionId: Record<string, TerminalState>;
  projectNavigationHistory: readonly ProjectNavigationEntry[];
}

export function buildCommandCenterWorkspaceItems(
  input: BuildWorkspaceItemsInput,
): CommandCenterWorkspaceItem[] {
  const projectById = new Map(
    input.projects.map((project) => [project.projectId, project]),
  );
  const contextByProjectId = new Map<string, TerminalProjectContextListItem>();
  for (const list of Object.values(input.contextsByParentProjectId)) {
    for (const context of list) {
      contextByProjectId.set(context.projectId, context);
    }
  }

  const recentSelection = loadRecentTerminalSelection(input.scope);
  const recentRankBySessionId = new Map<string, number>();
  const recentRankByProjectId = new Map<string, number>();
  let nextRecentRank = 1;
  for (
    let index = input.projectNavigationHistory.length - 1;
    index >= 0;
    index -= 1
  ) {
    const entry = input.projectNavigationHistory[index];
    if (!entry) continue;
    if (
      entry.terminalSessionId &&
      !recentRankBySessionId.has(entry.terminalSessionId)
    ) {
      recentRankBySessionId.set(entry.terminalSessionId, nextRecentRank);
      nextRecentRank += 1;
    }
    if (!recentRankByProjectId.has(entry.projectId)) {
      recentRankByProjectId.set(entry.projectId, nextRecentRank);
      nextRecentRank += 1;
    }
  }
  if (
    recentSelection?.terminalSessionId &&
    !recentRankBySessionId.has(recentSelection.terminalSessionId)
  ) {
    recentRankBySessionId.set(recentSelection.terminalSessionId, nextRecentRank);
    nextRecentRank += 1;
  }
  if (recentSelection) {
    for (const [contextProjectId, sessionId] of Object.entries(
      recentSelection.projectSessionIds,
    )) {
      if (!recentRankBySessionId.has(sessionId)) {
        recentRankBySessionId.set(sessionId, nextRecentRank);
        nextRecentRank += 1;
      }
      if (!recentRankByProjectId.has(contextProjectId)) {
        recentRankByProjectId.set(contextProjectId, nextRecentRank);
        nextRecentRank += 1;
      }
    }
  }

  const scored: Array<{
    item: CommandCenterWorkspaceItem;
    score: number;
    recentRank: number;
  }> = [];
  const projectIdsWithSessions = new Set<string>();

  for (const session of input.sessions) {
    projectIdsWithSessions.add(session.projectId);
    const parentProjectId = resolveTerminalParentProjectId(session.projectId);
    const parentProject = projectById.get(parentProjectId);
    const context = contextByProjectId.get(session.projectId);
    const childInfo = parseTerminalChildProjectId(session.projectId);
    const terminalState =
      input.terminalStateBySessionId[session.terminalSessionId] ??
      session.terminalState;
    const status = resolveSessionStatus(
      session,
      input.terminalStateBySessionId,
      input.panelWorkspaceBySessionId,
      input.attentionSlotsBySessionId,
      input.completionMarkers,
    );
    const sessionName = formatTerminalSessionName(session);
    const worktreeLabel =
      childInfo?.worktreeName ??
      (context && !context.isPrimary ? context.name : null);
    const branch = context?.branch ?? null;
    const titleParts = worktreeLabel
      ? [
          worktreeLabel,
          branch && branch !== worktreeLabel ? branch : null,
          session.alias?.trim() || null,
        ]
      : [sessionName, branch];
    const title = titleParts.filter(Boolean).join(" · ") || sessionName;
    const provider =
      terminalState?.agent ??
      session.threadProvider ??
      session.lastThreadProvider ??
      null;
    const lastActivityMs = parseTimestamp(
      session.lastThreadUpdatedAt ?? session.lastActivityAt ?? session.createdAt,
    );
    const relativeAge = formatRelativeAge(lastActivityMs);
    const subtitle = [
      parentProject?.name ?? "项目",
      worktreeLabel ? sessionName : null,
      provider,
      status.label ?? relativeAge,
    ]
      .filter(Boolean)
      .join(" · ");
    const keywords = [
      parentProject?.name ?? "",
      worktreeLabel ?? "",
      branch ?? "",
      sessionName,
      session.alias ?? "",
      provider ?? "",
      session.cwd,
      status.label ?? "",
    ].filter(Boolean);

    const score = scoreCommandQuery(input.query, title, [subtitle, ...keywords]);
    if (score <= 0) {
      continue;
    }

    const isActive =
      input.activeSessionId === session.terminalSessionId &&
      input.activeProjectId === session.projectId;
    const recentRank =
      recentRankBySessionId.get(session.terminalSessionId) ??
      recentRankByProjectId.get(session.projectId) ??
      Number.MAX_SAFE_INTEGER;
    const priorityRank =
      status.tone === "attention"
        ? 0
        : recentRank < Number.MAX_SAFE_INTEGER || isActive
          ? 1
          : status.tone === "completed" || status.tone === "working"
            ? 2
            : 3;

    scored.push({
      score,
      recentRank,
      item: {
        id: `session:${session.terminalSessionId}`,
        kind: "workspace",
        title,
        subtitle,
        keywords,
        parentProjectId,
        projectId: session.projectId,
        terminalSessionId: session.terminalSessionId,
        statusTone: status.tone,
        statusLabel: status.label,
        isActive,
        priorityRank,
        lastActivityMs,
      },
    });
  }

  for (const context of contextByProjectId.values()) {
    if (projectIdsWithSessions.has(context.projectId)) {
      continue;
    }
    const parentProject = projectById.get(context.parentProjectId);
    const title =
      context.branch && context.branch !== context.name
        ? `${context.name} · ${context.branch}`
        : context.name;
    const subtitle = [
      parentProject?.name ?? "项目",
      context.isPrimary ? "主工作区" : "Worktree",
      "无活跃终端",
    ].join(" · ");
    const keywords = [
      parentProject?.name ?? "",
      context.name,
      context.branch ?? "",
      context.path ?? "",
    ].filter(Boolean);
    const score = scoreCommandQuery(input.query, title, [subtitle, ...keywords]);
    if (score <= 0) {
      continue;
    }
    const isActive =
      input.activeProjectId === context.projectId && !input.activeSessionId;
    const recentRank =
      recentRankByProjectId.get(context.projectId) ?? Number.MAX_SAFE_INTEGER;
    scored.push({
      score,
      recentRank,
      item: {
        id: `context:${context.projectId}`,
        kind: "workspace",
        title,
        subtitle,
        keywords,
        parentProjectId: context.parentProjectId,
        projectId: context.projectId,
        terminalSessionId: null,
        statusTone: "idle",
        statusLabel: null,
        isActive,
        priorityRank: recentRank < Number.MAX_SAFE_INTEGER || isActive ? 1 : 4,
        lastActivityMs: 0,
      },
    });
  }

  const hasQuery = Boolean(input.query.trim());
  scored.sort((left, right) => {
    if (hasQuery && left.score !== right.score) {
      return right.score - left.score;
    }
    if (left.item.priorityRank !== right.item.priorityRank) {
      return left.item.priorityRank - right.item.priorityRank;
    }
    if (left.recentRank !== right.recentRank) {
      return left.recentRank - right.recentRank;
    }
    if (left.item.lastActivityMs !== right.item.lastActivityMs) {
      return right.item.lastActivityMs - left.item.lastActivityMs;
    }
    return left.item.title.localeCompare(right.item.title);
  });

  return scored.map((entry) => entry.item);
}
