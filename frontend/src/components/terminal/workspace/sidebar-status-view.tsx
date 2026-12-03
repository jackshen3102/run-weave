import { useMemo } from "react";
import { useQueries } from "@tanstack/react-query";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { AttentionSlot } from "@runweave/shared/attention";
import type { TerminalPanelWorkspace } from "@runweave/shared/terminal/panel";
import type { TerminalProjectListItem } from "@runweave/shared/terminal/project";
import type {
  TerminalProjectContextListItem,
  WorktreeGovernanceItem,
} from "@runweave/shared/terminal/project-context";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import type { TerminalState } from "@runweave/shared/terminal/state";
import { terminalQueryKeys } from "../../../features/terminal/queries/keys";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import {
  EMPTY_TERMINAL_TASKS,
  useTerminalSubtasksQuery,
} from "../../../features/terminal/queries/tasks";
import { countActiveSubtasksByParentId } from "../../../features/terminal/subtasks/tab-grouping";
import {
  selectCrossProjectStatusGroups,
  type CrossProjectStatusGroup,
  type CrossProjectStatusGroupId,
  type CrossProjectStatusItem,
} from "../../../features/terminal/status/cross-project-groups";
import {
  getWorktreeGovernance,
  listTerminalProjectContexts,
} from "../../../services/terminal/index";
import { StatusRailRow } from "./worktree-rail-row";

const GROUP_TONE_CLASSES: Record<
  "amber" | "sky" | "emerald",
  { header: string; badge: string }
> = {
  amber: {
    header: "text-amber-300",
    badge: "bg-amber-500/20 text-amber-200",
  },
  sky: {
    header: "text-sky-300",
    badge: "bg-sky-500/20 text-sky-200",
  },
  emerald: {
    header: "text-emerald-300",
    badge: "bg-emerald-500/20 text-emerald-200",
  },
};

export function useCrossProjectStatusGroups(input: {
  enabled: boolean;
  projects: readonly TerminalProjectListItem[];
  parentProjectId: string | null;
  currentContexts: readonly TerminalProjectContextListItem[];
  currentGovernanceItems?: readonly WorktreeGovernanceItem[];
  sessions: readonly TerminalSessionListItem[];
  panelWorkspaceBySessionId: Readonly<Record<string, TerminalPanelWorkspace>>;
  attentionSlotsBySessionId: Readonly<Record<string, AttentionSlot>>;
  completionMarkers: Readonly<Record<string, number>>;
  terminalStateBySessionId: Readonly<Record<string, TerminalState>>;
  pendingRemovalKeys: ReadonlySet<string>;
}) {
  const {
    enabled,
    projects,
    parentProjectId,
    currentContexts,
    currentGovernanceItems,
    sessions,
    panelWorkspaceBySessionId,
    attentionSlotsBySessionId,
    completionMarkers,
    terminalStateBySessionId,
    pendingRemovalKeys,
  } = input;
  const { apiBase, scope, token } = useTerminalRuntime();
  const subtasks = useTerminalSubtasksQuery(enabled).data ?? EMPTY_TERMINAL_TASKS;
  const activeSubtaskCountByParentId = useMemo(
    () => countActiveSubtasksByParentId(subtasks, sessions),
    [subtasks, sessions],
  );

  const contextQueries = useQueries({
    queries: projects.map((project) => ({
      queryKey: terminalQueryKeys.projectContexts(scope, project.projectId),
      queryFn: () =>
        listTerminalProjectContexts(apiBase, token, project.projectId),
      enabled,
      staleTime: 10_000,
      refetchInterval: enabled ? 5_000 : false,
      refetchOnWindowFocus: true,
    })),
  });

  const contextsByParentProjectId = useMemo(() => {
    const map: Record<string, readonly TerminalProjectContextListItem[]> = {};
    projects.forEach((project, index) => {
      const data = contextQueries[index]?.data;
      if (data) {
        map[project.projectId] = data;
      } else if (
        project.projectId === parentProjectId &&
        currentContexts.length > 0
      ) {
        map[project.projectId] = currentContexts;
      }
    });
    return map;
  }, [projects, contextQueries, parentProjectId, currentContexts]);

  const governanceQueries = useQueries({
    queries: projects.map((project) => {
      const hasChildren =
        (contextsByParentProjectId[project.projectId]?.length ?? 0) > 1;
      return {
        queryKey: terminalQueryKeys.worktreeGovernance(scope, project.projectId),
        queryFn: () =>
          getWorktreeGovernance(apiBase, token, project.projectId, false),
        enabled: enabled && hasChildren,
        staleTime: 15_000,
        refetchOnWindowFocus: true,
        retry: false,
      };
    }),
  });

  const governanceByParentProjectId = useMemo(() => {
    const map: Record<string, ReadonlyMap<string, WorktreeGovernanceItem>> = {};
    projects.forEach((project, index) => {
      const items = governanceQueries[index]?.data?.items;
      if (items) {
        map[project.projectId] = new Map(
          items.map((item) => [item.projectId, item]),
        );
      }
    });
    if (parentProjectId && currentGovernanceItems) {
      map[parentProjectId] = new Map(
        currentGovernanceItems.map((item) => [item.projectId, item]),
      );
    }
    return map;
  }, [projects, governanceQueries, parentProjectId, currentGovernanceItems]);

  const statusGroups = useMemo(
    () =>
      selectCrossProjectStatusGroups({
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
      }),
    [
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
    ],
  );

  return { statusGroups, governanceByParentProjectId, activeSubtaskCountByParentId };
}

interface SidebarStatusViewProps {
  statusGroups: readonly CrossProjectStatusGroup[];
  collapsedGroups: Readonly<Record<CrossProjectStatusGroupId, boolean>>;
  activeProjectId: string | null;
  activeSessionId: string | null;
  multiSelectMode: boolean;
  selectedKeySet: ReadonlySet<string>;
  onToggleGroup: (groupId: CrossProjectStatusGroupId) => void;
  onSelectItem: (item: CrossProjectStatusItem) => void;
  onToggleSelect: (selectionKey: string) => void;
  onRangeSelect: (selectionKey: string) => void;
  onEnterMultiSelect: (selectionKey: string) => void;
  onCleanupItem: (item: CrossProjectStatusItem) => void;
}

export function SidebarStatusView({
  statusGroups,
  collapsedGroups,
  activeProjectId,
  activeSessionId,
  multiSelectMode,
  selectedKeySet,
  onToggleGroup,
  onSelectItem,
  onToggleSelect,
  onRangeSelect,
  onEnterMultiSelect,
  onCleanupItem,
}: SidebarStatusViewProps) {
  const totalItems = statusGroups.reduce(
    (sum, group) => sum + group.items.length,
    0,
  );

  return (
    <div
      data-testid="sidebar-status-view"
      className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2 py-2.5"
    >
      {totalItems === 0 ? (
        <div
          data-testid="sidebar-status-empty"
          className="rounded-md border border-slate-800/80 bg-slate-900/40 px-3 py-5 text-center"
        >
          <p className="text-xs font-medium text-slate-300">
            暂无待处理、运行中或可清理项
          </p>
          <p className="mt-1 text-[10px] text-slate-500">
            跨所有已注册项目实时聚合待确认终端、运行中 Agent 与已合并干净
            Worktree。
          </p>
        </div>
      ) : (
        statusGroups.map((group) => {
          if (group.items.length === 0) return null;
          const toneClasses = GROUP_TONE_CLASSES[group.tone];
          const isCollapsed = collapsedGroups[group.id];
          return (
            <section
              key={group.id}
              data-testid={`sidebar-status-group-${group.id}`}
              className="space-y-1"
            >
              <button
                type="button"
                onClick={() => onToggleGroup(group.id)}
                className="flex w-full items-center justify-between px-1 py-0.5 text-left"
              >
                <span
                  className={[
                    "flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider",
                    toneClasses.header,
                  ].join(" ")}
                >
                  <span>{group.label}</span>
                  <span
                    className={[
                      "rounded-full px-1.5 py-px text-[9px] font-semibold",
                      toneClasses.badge,
                    ].join(" ")}
                  >
                    {group.items.length}
                  </span>
                </span>
                {isCollapsed ? (
                  <ChevronRight className="h-3 w-3 text-slate-500" />
                ) : (
                  <ChevronDown className="h-3 w-3 text-slate-500" />
                )}
              </button>
              {!isCollapsed ? (
                <div className="space-y-1">
                  {group.items.map((item) => {
                    const isActive =
                      item.kind === "terminal"
                        ? item.terminalSessionId === activeSessionId
                        : item.contextProjectId === activeProjectId;
                    return (
                      <StatusRailRow
                        key={item.selectionKey}
                        item={item}
                        active={isActive}
                        multiSelectMode={multiSelectMode}
                        selected={selectedKeySet.has(item.selectionKey)}
                        onSelect={onSelectItem}
                        onToggleSelect={onToggleSelect}
                        onRangeSelect={onRangeSelect}
                        onEnterMultiSelect={onEnterMultiSelect}
                        onCleanupItem={onCleanupItem}
                      />
                    );
                  })}
                </div>
              ) : null}
            </section>
          );
        })
      )}
    </div>
  );
}
