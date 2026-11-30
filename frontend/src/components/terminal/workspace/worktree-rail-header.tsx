import { ChevronLeft, ChevronRight, SlidersHorizontal } from "lucide-react";
import type { SidebarGroupMode } from "../../../features/terminal/state/sidebar-view-store";

interface WorktreeRailHeaderProps {
  collapsed: boolean;
  groupMode: SidebarGroupMode;
  needsActionCount: number;
  showGovernanceTrigger: boolean;
  governanceBadgeCount: number;
  onChangeGroupMode: (mode: SidebarGroupMode) => void;
  onOpenGovernance: () => void;
  onToggleCollapsed: () => void;
}

export function WorktreeRailHeader({
  collapsed,
  groupMode,
  needsActionCount,
  showGovernanceTrigger,
  governanceBadgeCount,
  onChangeGroupMode,
  onOpenGovernance,
  onToggleCollapsed,
}: WorktreeRailHeaderProps) {
  return (
    <div
      className={[
        "flex h-9 shrink-0 items-center border-b border-slate-800",
        collapsed ? "justify-center" : "justify-between gap-1 px-1.5",
      ].join(" ")}
    >
      {!collapsed ? (
        <div
          role="tablist"
          aria-label="侧栏分组视图"
          data-testid="sidebar-group-mode-switcher"
          className="inline-flex min-w-0 items-center rounded-md border border-slate-800 bg-slate-900/90 p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={groupMode === "project"}
            data-testid="sidebar-group-mode-project"
            onClick={() => onChangeGroupMode("project")}
            className={[
              "whitespace-nowrap rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
              groupMode === "project"
                ? "bg-slate-800 text-slate-100 shadow-sm ring-1 ring-sky-500/40"
                : "text-slate-400 hover:text-slate-200",
            ].join(" ")}
          >
            按项目
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={groupMode === "status"}
            data-testid="sidebar-group-mode-status"
            onClick={() => onChangeGroupMode("status")}
            className={[
              "inline-flex items-center gap-1 whitespace-nowrap rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
              groupMode === "status"
                ? "bg-slate-800 text-slate-100 shadow-sm ring-1 ring-sky-500/40"
                : "text-slate-400 hover:text-slate-200",
            ].join(" ")}
          >
            <span>按状态</span>
            {needsActionCount > 0 ? (
              <span
                data-testid="sidebar-status-attention-badge"
                className="inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-amber-500/25 px-1 text-[9px] font-semibold text-amber-300"
              >
                {needsActionCount}
              </span>
            ) : null}
          </button>
        </div>
      ) : null}
      <div className="flex shrink-0 items-center gap-0.5">
        {!collapsed && showGovernanceTrigger ? (
          <button
            type="button"
            data-testid="terminal-worktree-governance-trigger"
            aria-label="整理 Worktree"
            title="整理 Worktree（批量清理与复用）"
            className="flex h-6 items-center gap-1 rounded px-1.5 text-[10px] text-slate-400 hover:bg-slate-900 hover:text-slate-100"
            onClick={onOpenGovernance}
          >
            <SlidersHorizontal className="h-3 w-3" />
            <span className="hidden min-[210px]:inline">整理</span>
            {governanceBadgeCount > 0 ? (
              <span className="rounded-full bg-emerald-500/20 px-1 text-[9px] text-emerald-300">
                {governanceBadgeCount}
              </span>
            ) : null}
          </button>
        ) : null}
        <button
          type="button"
          aria-label={collapsed ? "Expand Worktrees" : "Collapse Worktrees"}
          title={collapsed ? "Expand Worktrees" : "Collapse Worktrees"}
          className="flex h-6 w-6 items-center justify-center rounded text-slate-500 hover:bg-slate-900 hover:text-slate-200"
          onClick={onToggleCollapsed}
        >
          {collapsed ? (
            <ChevronRight className="h-3.5 w-3.5" />
          ) : (
            <ChevronLeft className="h-3.5 w-3.5" />
          )}
        </button>
      </div>
    </div>
  );
}
