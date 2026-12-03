import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useMemoizedFn } from "ahooks";
import { useShallow } from "zustand/react/shallow";
import type {
  TerminalProjectContextListItem,
  WorktreeGovernanceItem,
} from "@runweave/shared/terminal/project-context";
import { useTerminalProjectContextBranchStatuses } from "../../../features/terminal/queries/branch-status";
import { terminalQueryKeys } from "../../../features/terminal/queries/keys";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import {
  EMPTY_TERMINAL_PROJECTS,
  EMPTY_TERMINAL_PROJECT_CONTEXTS,
  EMPTY_TERMINAL_SESSIONS,
  useTerminalProjectContextsQuery,
  useTerminalProjectsQuery,
  useTerminalSessionsQuery,
} from "../../../features/terminal/queries/workspace";
import {
  EMPTY_COMMITTING_KEYS,
  EMPTY_PENDING_BATCHES,
  collectPendingRemovalKeys,
  makeSidebarSelectionKey,
  parseSidebarSelectionKey,
  useSidebarViewStore,
} from "../../../features/terminal/state/sidebar-view-store";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import { isSessionNeedsAction } from "../../../features/terminal/status/cleanup-safety";
import { useConnectionAttentionSlots } from "../../../features/terminal/status/use-attention-slots";
import {
  evaluateWorktreeCleanupSafety,
  resolveStatusItemCleanupCandidate,
  type CrossProjectStatusGroupId,
  type CrossProjectStatusItem,
  type SidebarCleanupCandidate,
} from "../../../features/terminal/status/cross-project-groups";
import { useTerminalAggregateStatus } from "../../../features/terminal/status/use-aggregate-status";
import { getWorktreeGovernance } from "../../../services/terminal/index";
import { resolvePreferredSessionId } from "./effects";
import { SidebarBatchRiskDialog } from "./sidebar-batch-risk-dialog";
import { SidebarSelectionBar } from "./sidebar-selection-bar";
import {
  SidebarStatusView,
  useCrossProjectStatusGroups,
} from "./sidebar-status-view";
import { useSidebarBatchCleanup } from "./use-sidebar-batch-cleanup";
import {
  MAX_RAIL_WIDTH_PX,
  MIN_RAIL_WIDTH_PX,
  useWorktreeProfilePreferences,
  useWorktreeRailLayout,
  useWorktreeRailShortcuts,
} from "./use-worktree-rail-layout";
import { WorktreeCleanupNotice } from "./worktree-cleanup-notice";
import {
  WorktreeRailDialogs,
  useWorktreeSingleActions,
  type WorktreeCreateTarget,
} from "./worktree-rail-dialogs";
import { WorktreeRailHeader } from "./worktree-rail-header";
import {
  WorktreeRailProjectList,
  partitionProjectRailContexts,
} from "./worktree-rail-project-list";

interface TerminalWorktreeRailProps {
  parentProjectId: string | null;
  onSelectContext: (projectId: string) => void;
}

export function TerminalWorktreeRail({
  parentProjectId,
  onSelectContext,
}: TerminalWorktreeRailProps) {
  const { activeConnectionId, apiBase, scope, token } = useTerminalRuntime();
  const projects = useTerminalProjectsQuery().data ?? EMPTY_TERMINAL_PROJECTS;
  const contexts =
    useTerminalProjectContextsQuery(parentProjectId).data ??
    EMPTY_TERMINAL_PROJECT_CONTEXTS;
  const sessions = useTerminalSessionsQuery().data ?? EMPTY_TERMINAL_SESSIONS;
  const attentionSlotsBySessionId = useConnectionAttentionSlots(activeConnectionId);
  const {
    activeProjectId,
    activeSessionId,
    panelWorkspaceBySessionId,
    completionMarkers,
    terminalStateBySessionId,
    selectProjectContext,
  } = useTerminalWorkspaceStore(
    useShallow((state) => ({
      activeProjectId: state.activeProjectId,
      activeSessionId: state.activeSessionId,
      panelWorkspaceBySessionId: state.panelWorkspaceBySessionId,
      completionMarkers: state.completionMarkers,
      terminalStateBySessionId: state.terminalStateBySessionId,
      selectProjectContext: state.selectProjectContext,
    })),
  );
  const {
    groupMode,
    selectedIds,
    pendingBatches,
    committingKeys,
    setGroupMode,
    syncScope,
    setLastFocusedId,
    enterMultiSelect,
    toggleSelection,
    selectRange,
    clearSelection,
    pruneSelection,
  } = useSidebarViewStore(
    useShallow((state) => ({
      groupMode: state.groupMode,
      selectedIds: state.selectedIds,
      pendingBatches: state.pendingBatchesByScope[scope] ?? EMPTY_PENDING_BATCHES,
      committingKeys: state.committingKeysByScope[scope] ?? EMPTY_COMMITTING_KEYS,
      setGroupMode: state.setGroupMode,
      syncScope: state.syncScope,
      setLastFocusedId: state.setLastFocusedId,
      enterMultiSelect: state.enterMultiSelect,
      toggleSelection: state.toggleSelection,
      selectRange: state.selectRange,
      clearSelection: state.clearSelection,
      pruneSelection: state.pruneSelection,
    })),
  );
  const { byContextProjectId } = useTerminalAggregateStatus();
  const {
    collapsed,
    setCollapsed,
    width,
    resizing,
    startResize,
    resizeWithKeyboard,
    toggleCollapsed,
  } = useWorktreeRailLayout(scope);
  const branchStatuses = useTerminalProjectContextBranchStatuses(
    parentProjectId,
    contexts,
    !collapsed && groupMode === "project" && contexts.length > 0,
  );
  const profilePreferences = useWorktreeProfilePreferences();
  const [createTarget, setCreateTarget] = useState<WorktreeCreateTarget | null>(
    null,
  );
  const [governanceOpen, setGovernanceOpen] = useState(false);
  const [cleanableExpanded, setCleanableExpanded] = useState(false);
  const [collapsedStatusGroups, setCollapsedStatusGroups] = useState<
    Record<CrossProjectStatusGroupId, boolean>
  >({ needs_action: false, running: false, done_cleanable: false });

  const singleActions = useWorktreeSingleActions({
    parentProjectId,
    activeProjectId,
    sessions,
    setCollapsed,
  });

  const governanceQuery = useQuery({
    queryKey: parentProjectId
      ? terminalQueryKeys.worktreeGovernance(scope, parentProjectId)
      : ["disabled-worktree-governance"],
    queryFn: () =>
      getWorktreeGovernance(apiBase, token, parentProjectId!, false),
    enabled: Boolean(
      parentProjectId &&
        !collapsed &&
        groupMode === "project" &&
        contexts.length > 1,
    ),
    staleTime: 15_000,
    refetchOnWindowFocus: true,
    retry: false,
  });

  const governanceById = useMemo(
    () =>
      new Map<string, WorktreeGovernanceItem>(
        (governanceQuery.data?.items ?? []).map((item) => [
          item.projectId,
          item,
        ]),
      ),
    [governanceQuery.data],
  );
  const pendingRemovalKeys = useMemo(
    () => collectPendingRemovalKeys(pendingBatches, committingKeys),
    [pendingBatches, committingKeys],
  );
  const selectedKeySet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const multiSelectMode = selectedIds.length > 0;

  const { statusGroups, governanceByParentProjectId, activeSubtaskCountByParentId } =
    useCrossProjectStatusGroups({
      enabled: !collapsed && groupMode === "status",
      projects,
      parentProjectId,
      currentContexts: contexts,
      currentGovernanceItems: governanceQuery.data?.items,
      sessions,
      panelWorkspaceBySessionId,
      attentionSlotsBySessionId,
      completionMarkers,
      terminalStateBySessionId,
      pendingRemovalKeys,
    });

  const batchCleanup = useSidebarBatchCleanup({
    parentProjectId,
    activeProjectId,
    sessions,
    multiSelectMode,
  });

  useEffect(() => {
    syncScope(scope);
  }, [scope, syncScope]);

  const { setCleanupNotice } = singleActions;
  useEffect(() => {
    setCleanupNotice(null);
    setGovernanceOpen(false);
    setCleanableExpanded(false);
  }, [scope, parentProjectId, setCleanupNotice]);

  const currentProjectName = useMemo(
    () =>
      projects.find((project) => project.projectId === parentProjectId)?.name,
    [projects, parentProjectId],
  );

  const { visibleContexts, foldedCleanableContexts } = useMemo(
    () =>
      partitionProjectRailContexts(
        contexts,
        governanceById,
        activeProjectId,
        pendingRemovalKeys,
      ),
    [contexts, governanceById, activeProjectId, pendingRemovalKeys],
  );

  const statusItemByKey = useMemo(() => {
    const map = new Map<string, CrossProjectStatusItem>();
    for (const group of statusGroups) {
      for (const item of group.items) map.set(item.selectionKey, item);
    }
    return map;
  }, [statusGroups]);

  const needsActionCount = useMemo(
    () =>
      sessions.filter(
        (session) =>
          !pendingRemovalKeys.has(
            makeSidebarSelectionKey("terminal", session.terminalSessionId),
          ) &&
          isSessionNeedsAction(
            session,
            panelWorkspaceBySessionId,
            attentionSlotsBySessionId,
          ),
      ).length,
    [sessions, panelWorkspaceBySessionId, attentionSlotsBySessionId, pendingRemovalKeys],
  );

  const visibleSelectableKeys = useMemo(() => {
    if (groupMode === "project") {
      const list = cleanableExpanded
        ? [...visibleContexts, ...foldedCleanableContexts]
        : visibleContexts;
      return list
        .filter((context) => !context.isPrimary)
        .map((context) => makeSidebarSelectionKey("worktree", context.projectId));
    }
    return statusGroups.flatMap((group) =>
      collapsedStatusGroups[group.id]
        ? []
        : group.items.map((item) => item.selectionKey),
    );
  }, [
    groupMode,
    visibleContexts,
    foldedCleanableContexts,
    cleanableExpanded,
    statusGroups,
    collapsedStatusGroups,
  ]);

  const validSelectableKeySet = useMemo(() => {
    if (groupMode === "project") {
      return new Set(
        [...visibleContexts, ...foldedCleanableContexts]
          .filter((context) => !context.isPrimary)
          .map((context) =>
            makeSidebarSelectionKey("worktree", context.projectId),
          ),
      );
    }
    return new Set<string>(statusItemByKey.keys());
  }, [groupMode, visibleContexts, foldedCleanableContexts, statusItemByKey]);

  useEffect(() => {
    pruneSelection(validSelectableKeySet);
  }, [validSelectableKeySet, pruneSelection]);

  const requestDeletion = useMemoizedFn(
    (context: TerminalProjectContextListItem): void => {
      const candidate = evaluateWorktreeCleanupSafety({
        context,
        governance: governanceById.get(context.projectId),
        sessions,
        panelWorkspaceBySessionId,
        attentionSlotsBySessionId,
        terminalStateBySessionId,
        projectName: currentProjectName,
      });
      if (candidate.safe) {
        batchCleanup.dispatchCleanupCandidates([candidate]);
        return;
      }
      singleActions.openSingleDeleteDialog(context);
    },
  );

  const buildCandidateForStatusItem = useMemoizedFn(
    (item: CrossProjectStatusItem): SidebarCleanupCandidate =>
      resolveStatusItemCleanupCandidate({
        item,
        governanceByParentProjectId,
        sessions,
        panelWorkspaceBySessionId,
        attentionSlotsBySessionId,
        terminalStateBySessionId,
        activeSubtaskCountByParentId,
      }),
  );

  const handleBatchCleanupClick = useMemoizedFn(() => {
    const candidates: SidebarCleanupCandidate[] = [];
    for (const key of selectedIds) {
      if (groupMode === "project") {
        const parsed = parseSidebarSelectionKey(key);
        if (!parsed || parsed.kind !== "worktree") continue;
        const context = contexts.find((entry) => entry.projectId === parsed.id);
        if (!context) continue;
        candidates.push(
          evaluateWorktreeCleanupSafety({
            context,
            governance: governanceById.get(context.projectId),
            sessions,
            panelWorkspaceBySessionId,
            attentionSlotsBySessionId,
            terminalStateBySessionId,
            projectName: currentProjectName,
          }),
        );
      } else {
        const item = statusItemByKey.get(key);
        if (item) candidates.push(buildCandidateForStatusItem(item));
      }
    }
    batchCleanup.dispatchCleanupCandidates(candidates);
  });

  const handleSelectProjectRow = useMemoizedFn((projectId: string) => {
    const context = contexts.find((entry) => entry.projectId === projectId);
    if (context && !context.isPrimary) {
      setLastFocusedId(makeSidebarSelectionKey("worktree", projectId));
    }
    onSelectContext(projectId);
  });

  const handleSelectStatusRow = useMemoizedFn((item: CrossProjectStatusItem) => {
    setLastFocusedId(item.selectionKey);
    if (item.kind === "terminal" && item.terminalSessionId) {
      selectProjectContext(
        item.parentProjectId,
        item.contextProjectId,
        item.terminalSessionId,
      );
      return;
    }
    const contextSessions = sessions.filter(
      (session) => session.projectId === item.contextProjectId,
    );
    const preferredSessionId = resolvePreferredSessionId(
      scope,
      item.contextProjectId,
      contextSessions,
    );
    selectProjectContext(
      item.parentProjectId,
      item.contextProjectId,
      preferredSessionId,
    );
  });

  const handleStatusItemCleanup = useMemoizedFn(
    (item: CrossProjectStatusItem) => {
      batchCleanup.dispatchCleanupCandidates([buildCandidateForStatusItem(item)]);
    },
  );

  const governanceBadgeCount =
    (governanceQuery.data?.items.filter((item) => item.canSafeDelete).length ??
      0) + (governanceQuery.data?.prunable.length ?? 0);

  const openRecycleDialog = useMemoizedFn((projectId: string) => {
    if (!parentProjectId) return;
    setCreateTarget({
      key: JSON.stringify([scope, parentProjectId]),
      recycleSlotId: projectId,
    });
  });
  const openCreateWorktreeDialog = useMemoizedFn(() => {
    if (!parentProjectId) return;
    setCreateTarget({ key: JSON.stringify([scope, parentProjectId]) });
  });
  useWorktreeRailShortcuts({
    parentProjectId,
    collapsed,
    onCreateWorktree: openCreateWorktreeDialog,
    onToggleCollapsed: toggleCollapsed,
  });

  const selectionActionLabel =
    selectedIds.length > 0 &&
    selectedIds.every((key) => key.startsWith("terminal:"))
      ? "批量关闭"
      : "批量清理";

  return (
    <>
      <aside
        data-testid="terminal-worktree-rail"
        data-collapsed={collapsed ? "true" : "false"}
        data-resizing={resizing ? "true" : "false"}
        data-group-mode={groupMode}
        data-multi-select={multiSelectMode ? "true" : "false"}
        className={[
          "relative flex min-h-0 shrink-0 flex-col border-r border-slate-800 bg-slate-950",
          resizing ? "" : "transition-[width] duration-150",
        ].join(" ")}
        style={{ width: collapsed ? 36 : width }}
      >
        <WorktreeRailHeader
          collapsed={collapsed}
          groupMode={groupMode}
          needsActionCount={needsActionCount}
          showGovernanceTrigger={
            groupMode === "project" &&
            Boolean(parentProjectId) &&
            contexts.length > 1
          }
          governanceBadgeCount={governanceBadgeCount}
          onChangeGroupMode={setGroupMode}
          onOpenGovernance={() => setGovernanceOpen(true)}
          onToggleCollapsed={toggleCollapsed}
        />
        {singleActions.cleanupNotice && !collapsed ? (
          <WorktreeCleanupNotice
            message={singleActions.cleanupNotice}
            onDismiss={() => singleActions.setCleanupNotice(null)}
          />
        ) : null}
        {!collapsed ? (
          groupMode === "project" ? (
            <WorktreeRailProjectList
              visibleContexts={visibleContexts}
              foldedCleanableContexts={foldedCleanableContexts}
              cleanableExpanded={cleanableExpanded}
              activeProjectId={activeProjectId}
              statusByContextProjectId={byContextProjectId}
              governanceById={governanceById}
              branchStatuses={branchStatuses.data}
              branchStatusFailed={branchStatuses.isError}
              profilePreferences={profilePreferences}
              pendingProjectId={singleActions.pendingProjectId}
              multiSelectMode={multiSelectMode}
              selectedKeySet={selectedKeySet}
              onToggleCleanableExpanded={() =>
                setCleanableExpanded((prev) => !prev)
              }
              onSelect={handleSelectProjectRow}
              onToggleSelect={(projectId) =>
                toggleSelection(makeSidebarSelectionKey("worktree", projectId))
              }
              onRangeSelect={(projectId) =>
                selectRange(
                  visibleSelectableKeys,
                  makeSidebarSelectionKey("worktree", projectId),
                )
              }
              onEnterMultiSelect={(projectId) =>
                enterMultiSelect(makeSidebarSelectionKey("worktree", projectId))
              }
              onTogglePinned={(projectId, pinned) => {
                void singleActions.togglePinned(projectId, pinned);
              }}
              onRecycle={openRecycleDialog}
              onDelete={requestDeletion}
            />
          ) : (
            <SidebarStatusView
              statusGroups={statusGroups}
              collapsedGroups={collapsedStatusGroups}
              activeProjectId={activeProjectId}
              activeSessionId={activeSessionId}
              multiSelectMode={multiSelectMode}
              selectedKeySet={selectedKeySet}
              onToggleGroup={(groupId) =>
                setCollapsedStatusGroups((prev) => ({
                  ...prev,
                  [groupId]: !prev[groupId],
                }))
              }
              onSelectItem={handleSelectStatusRow}
              onToggleSelect={toggleSelection}
              onRangeSelect={(selectionKey) =>
                selectRange(visibleSelectableKeys, selectionKey)
              }
              onEnterMultiSelect={enterMultiSelect}
              onCleanupItem={handleStatusItemCleanup}
            />
          )
        ) : null}
        {!collapsed && multiSelectMode ? (
          <SidebarSelectionBar
            selectedCount={selectedIds.length}
            actionLabel={selectionActionLabel}
            disabled={batchCleanup.riskDialogSubmitting}
            onCleanup={handleBatchCleanupClick}
            onExit={clearSelection}
          />
        ) : parentProjectId ? (
          <button
            type="button"
            aria-label="新建 Worktree"
            title="新建或复用 Worktree"
            className="border-t border-slate-800 p-2 text-xs text-sky-400 hover:bg-slate-900"
            onClick={() =>
              setCreateTarget({
                key: JSON.stringify([scope, parentProjectId]),
              })
            }
          >
            {collapsed ? "＋" : "＋ 新建 Worktree"}
          </button>
        ) : null}
        {!collapsed ? (
          <div
            role="separator"
            tabIndex={0}
            aria-label="Resize Worktrees panel"
            aria-orientation="vertical"
            aria-valuemin={MIN_RAIL_WIDTH_PX}
            aria-valuemax={MAX_RAIL_WIDTH_PX}
            aria-valuenow={width}
            className="absolute right-0 top-0 z-20 h-full w-2 translate-x-1/2 touch-none cursor-col-resize before:absolute before:inset-y-0 before:left-1/2 before:w-px before:-translate-x-1/2 before:bg-transparent before:transition-colors hover:before:bg-sky-400/60 focus-visible:before:bg-sky-400/60 data-[resizing=true]:before:w-0.5 data-[resizing=true]:before:bg-sky-400"
            data-resizing={resizing ? "true" : "false"}
            onPointerDown={startResize}
            onKeyDown={resizeWithKeyboard}
          />
        ) : null}
      </aside>
      <WorktreeRailDialogs
        parentProjectId={parentProjectId}
        activeProjectId={activeProjectId}
        sessions={sessions}
        createTarget={createTarget}
        governanceOpen={governanceOpen}
        pendingDeletion={singleActions.pendingDeletion}
        deleting={singleActions.deleting}
        deleteError={singleActions.deleteError}
        setCollapsed={setCollapsed}
        setCreateTarget={setCreateTarget}
        setGovernanceOpen={setGovernanceOpen}
        onDismissDelete={singleActions.dismissSingleDeleteDialog}
        onConfirmDelete={singleActions.confirmSingleDeletion}
      />
      <SidebarBatchRiskDialog
        open={batchCleanup.riskDialogCandidates !== null}
        candidates={batchCleanup.riskDialogCandidates ?? []}
        submitting={batchCleanup.riskDialogSubmitting}
        error={batchCleanup.riskDialogError}
        onCancel={batchCleanup.dismissRiskDialog}
        onConfirm={batchCleanup.confirmRiskDialog}
      />
    </>
  );
}
