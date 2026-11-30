import { ChevronDown, ChevronRight } from "lucide-react";
import type { TerminalBrowserProfilePreferences } from "@runweave/shared/terminal-browser-profile";
import type {
  TerminalProjectContextBranchStatus,
  TerminalProjectContextListItem,
  WorktreeGovernanceItem,
} from "@runweave/shared/terminal/project-context";
import { makeSidebarSelectionKey } from "../../../features/terminal/state/sidebar-view-store";
import { WorktreeRailRow } from "./worktree-rail-row";

const FOLDABLE_BUCKETS = new Set([
  "idle_hot_slot",
  "cleanable_merged",
  "cleanable_stale",
]);

export function partitionProjectRailContexts(
  contexts: readonly TerminalProjectContextListItem[],
  governanceById: ReadonlyMap<string, WorktreeGovernanceItem>,
  activeProjectId: string | null,
  pendingRemovalKeys: ReadonlySet<string>,
) {
  const visibleContexts: TerminalProjectContextListItem[] = [];
  const foldedCleanableContexts: TerminalProjectContextListItem[] = [];
  for (const context of contexts) {
    if (
      pendingRemovalKeys.has(
        makeSidebarSelectionKey("worktree", context.projectId),
      )
    ) {
      continue;
    }
    const gov = governanceById.get(context.projectId);
    const shouldFold =
      !context.isPrimary &&
      !context.pinned &&
      context.projectId !== activeProjectId &&
      gov !== undefined &&
      FOLDABLE_BUCKETS.has(gov.bucket);
    if (shouldFold) foldedCleanableContexts.push(context);
    else visibleContexts.push(context);
  }
  return { visibleContexts, foldedCleanableContexts };
}

interface WorktreeRailProjectListProps {
  visibleContexts: readonly TerminalProjectContextListItem[];
  foldedCleanableContexts: readonly TerminalProjectContextListItem[];
  cleanableExpanded: boolean;
  activeProjectId: string | null;
  statusByContextProjectId: Readonly<Record<string, number>>;
  governanceById: ReadonlyMap<string, WorktreeGovernanceItem>;
  branchStatuses?: readonly TerminalProjectContextBranchStatus[];
  branchStatusFailed: boolean;
  profilePreferences: TerminalBrowserProfilePreferences | null;
  pendingProjectId: string | null;
  multiSelectMode: boolean;
  selectedKeySet: ReadonlySet<string>;
  onToggleCleanableExpanded: () => void;
  onSelect: (projectId: string) => void;
  onToggleSelect: (projectId: string) => void;
  onRangeSelect: (projectId: string) => void;
  onEnterMultiSelect: (projectId: string) => void;
  onTogglePinned: (projectId: string, pinned: boolean) => void;
  onRecycle: (projectId: string) => void;
  onDelete: (context: TerminalProjectContextListItem) => void;
}

export function WorktreeRailProjectList({
  visibleContexts,
  foldedCleanableContexts,
  cleanableExpanded,
  activeProjectId,
  statusByContextProjectId,
  governanceById,
  branchStatuses,
  branchStatusFailed,
  profilePreferences,
  pendingProjectId,
  multiSelectMode,
  selectedKeySet,
  onToggleCleanableExpanded,
  onSelect,
  onToggleSelect,
  onRangeSelect,
  onEnterMultiSelect,
  onTogglePinned,
  onRecycle,
  onDelete,
}: WorktreeRailProjectListProps) {
  const renderContextRow = (context: TerminalProjectContextListItem) => {
    const selectionKey = makeSidebarSelectionKey("worktree", context.projectId);
    return (
      <WorktreeRailRow
        key={context.projectId}
        context={context}
        active={context.projectId === activeProjectId}
        status={statusByContextProjectId[context.projectId] ?? 0}
        governance={governanceById.get(context.projectId)}
        branchStatus={branchStatuses?.find(
          (entry) =>
            entry.projectId === context.projectId &&
            entry.path === context.path &&
            entry.head === context.head,
        )}
        branchStatusFailed={branchStatusFailed}
        profilePreferences={profilePreferences}
        pinPending={pendingProjectId === context.projectId}
        multiSelectMode={multiSelectMode}
        selected={selectedKeySet.has(selectionKey)}
        onSelect={onSelect}
        onToggleSelect={onToggleSelect}
        onRangeSelect={onRangeSelect}
        onEnterMultiSelect={onEnterMultiSelect}
        onTogglePinned={onTogglePinned}
        onRecycle={onRecycle}
        onDelete={onDelete}
      />
    );
  };

  return (
    <div className="min-h-0 flex-1 space-y-1 overflow-y-auto px-2 py-2.5">
      {visibleContexts.map(renderContextRow)}
      {foldedCleanableContexts.length > 0 ? (
        <div className="pt-2">
          <button
            type="button"
            data-testid="terminal-worktree-cleanable-fold"
            className="flex w-full items-center justify-between rounded-md border border-slate-800 bg-slate-900/50 px-2 py-1 text-[11px] text-slate-400 hover:bg-slate-900 hover:text-slate-200"
            onClick={onToggleCleanableExpanded}
          >
            <span>可清理 / 空闲槽位 ({foldedCleanableContexts.length})</span>
            {cleanableExpanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </button>
          {cleanableExpanded ? (
            <div className="mt-1 space-y-1">
              {foldedCleanableContexts.map(renderContextRow)}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
