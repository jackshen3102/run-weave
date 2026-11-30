import { Fragment, type MouseEvent } from "react";
import type { TerminalBrowserProfilePreferences } from "@runweave/shared/terminal-browser-profile";
import type {
  TerminalProjectContextBranchStatus,
  TerminalProjectContextListItem,
  WorktreeGovernanceItem,
} from "@runweave/shared/terminal/project-context";
import { Check, CheckSquare, Pin, RotateCcw, Trash2 } from "lucide-react";
import type { CrossProjectStatusItem } from "../../../features/terminal/status/cross-project-groups";
import {
  TERMINAL_AGGREGATE_HAS_BELL,
  TERMINAL_AGGREGATE_HAS_COMPLETION,
  TERMINAL_AGGREGATE_IS_WORKING,
} from "../../../features/terminal/state/workspace-store";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "../../ui/context-menu";
import { TerminalAggregateStatus } from "./aggregate-status";
import { WorktreeBranchStatus } from "./worktree-branch-status";

export type SidebarRowDotTone = "amber" | "sky" | "emerald" | "slate";

function resolveWorktreeDotTone(
  status: number,
  governance?: WorktreeGovernanceItem,
): SidebarRowDotTone {
  if (status & TERMINAL_AGGREGATE_HAS_BELL) return "amber";
  if (status & TERMINAL_AGGREGATE_IS_WORKING) return "sky";
  if (status & TERMINAL_AGGREGATE_HAS_COMPLETION || governance?.canSafeDelete) {
    return "emerald";
  }
  return "slate";
}

function getContextDetail(context: TerminalProjectContextListItem): string {
  const branch = context.branch ?? "detached";
  if (context.availability === "missing") {
    return `${branch} · missing`;
  }
  if (context.availability === "path_unavailable") {
    return `${branch} · unavailable`;
  }
  return branch;
}

function SidebarRowLeadingSlot({
  multiSelectMode,
  selectable,
  selected,
  dotTone,
  active,
}: {
  multiSelectMode: boolean;
  selectable: boolean;
  selected: boolean;
  dotTone: SidebarRowDotTone;
  active: boolean;
}) {
  return (
    <span
      data-testid="sidebar-row-leading-slot"
      className="flex h-4 w-4 shrink-0 items-center justify-center"
    >
      {multiSelectMode ? (
        selectable ? (
          <span
            aria-hidden="true"
            data-testid="sidebar-row-checkbox"
            data-checked={selected ? "true" : "false"}
            className={[
              "flex h-4 w-4 items-center justify-center rounded-[4px] border transition-colors",
              selected
                ? "border-sky-400 bg-sky-500 text-slate-950"
                : "border-slate-600 bg-slate-900/80 text-transparent",
            ].join(" ")}
          >
            {selected ? <Check className="h-3 w-3 stroke-[3]" /> : null}
          </span>
        ) : (
          <span
            aria-hidden="true"
            data-testid="sidebar-row-checkbox"
            data-disabled="true"
            title="主目录不可多选删除"
            className="flex h-4 w-4 items-center justify-center rounded-[4px] border border-slate-800 bg-slate-900/50 opacity-40"
          />
        )
      ) : dotTone === "amber" ? (
        <span
          aria-hidden="true"
          data-testid="sidebar-row-status-dot"
          data-tone="amber"
          className="h-2 w-2 rounded-full bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.75)]"
        />
      ) : dotTone === "sky" ? (
        <span
          aria-hidden="true"
          data-testid="sidebar-row-status-dot"
          data-tone="sky"
          className="relative flex h-2.5 w-2.5 items-center justify-center"
        >
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-sky-400/50" />
          <span className="relative h-2 w-2 rounded-full bg-sky-400" />
        </span>
      ) : dotTone === "emerald" ? (
        <span
          aria-hidden="true"
          data-testid="sidebar-row-status-dot"
          data-tone="emerald"
          className="h-2 w-2 rounded-full bg-emerald-400"
        />
      ) : (
        <span
          aria-hidden="true"
          data-testid="sidebar-row-status-dot"
          data-tone="slate"
          className={[
            "h-1.5 w-1.5 rounded-full",
            active ? "bg-sky-400/80" : "bg-slate-600/70",
          ].join(" ")}
        />
      )}
    </span>
  );
}

export interface WorktreeRailRowProps {
  context: TerminalProjectContextListItem;
  active: boolean;
  status: number;
  governance?: WorktreeGovernanceItem;
  branchStatus?: TerminalProjectContextBranchStatus;
  branchStatusFailed: boolean;
  profilePreferences: TerminalBrowserProfilePreferences | null;
  pinPending: boolean;
  multiSelectMode: boolean;
  selected: boolean;
  onSelect: (projectId: string) => void;
  onToggleSelect: (projectId: string) => void;
  onRangeSelect: (projectId: string) => void;
  onEnterMultiSelect: (projectId: string) => void;
  onTogglePinned: (projectId: string, pinned: boolean) => void;
  onRecycle: (projectId: string) => void;
  onDelete: (context: TerminalProjectContextListItem) => void;
}

export function WorktreeRailRow({
  context,
  active,
  status,
  governance,
  branchStatus,
  branchStatusFailed,
  profilePreferences,
  pinPending,
  multiSelectMode,
  selected,
  onSelect,
  onToggleSelect,
  onRangeSelect,
  onEnterMultiSelect,
  onTogglePinned,
  onRecycle,
  onDelete,
}: WorktreeRailRowProps) {
  const unavailable = context.availability !== "available";
  const selectable = !context.isPrimary;
  const dotTone = resolveWorktreeDotTone(status, governance);
  const browserPreference = profilePreferences?.worktrees[context.projectId];
  const browserProfileId =
    browserPreference?.preferredProfileId ??
    profilePreferences?.defaultProfileId;
  const browserSummary = browserProfileId
    ? `${browserProfileId.replace("profile-", "P")} · ${
        browserPreference?.preferredProfileId ? "bound" : "global"
      }`
    : null;

  const handleRowMouseDown = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.shiftKey) {
      event.preventDefault();
    }
  };

  const handleRowClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.shiftKey) {
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      if (selectable) {
        onRangeSelect(context.projectId);
      }
      return;
    }
    if (event.metaKey || event.ctrlKey) {
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      if (selectable) {
        onToggleSelect(context.projectId);
      }
      return;
    }
    if (multiSelectMode) {
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      if (selectable) {
        onToggleSelect(context.projectId);
      }
      return;
    }
    onSelect(context.projectId);
  };

  const row = (
    <div
      data-testid="terminal-worktree-row"
      data-project-id={context.projectId}
      data-active={active ? "true" : "false"}
      data-selected={selected ? "true" : "false"}
      data-selectable={selectable ? "true" : "false"}
      data-bucket={
        governance?.bucket ?? (context.isPrimary ? "primary" : "unknown")
      }
      title={multiSelectMode && !selectable ? "主目录不可多选删除" : undefined}
      className={[
        "group flex min-h-12 items-center gap-2 rounded-md border px-2 py-1.5 transition-colors",
        selected
          ? "border-sky-500/70 bg-sky-500/15 text-slate-50"
          : multiSelectMode && !selectable
            ? "border-transparent text-slate-500 opacity-55"
            : active
              ? "border-sky-900/70 bg-slate-900 text-slate-50"
              : "border-transparent text-slate-300 hover:bg-slate-900/70",
      ].join(" ")}
    >
      <button
        type="button"
        aria-label={`${context.name}, ${context.branch ?? "detached"}`}
        aria-pressed={multiSelectMode && selectable ? selected : undefined}
        className={[
          "flex min-w-0 flex-1 items-center gap-2 text-left",
          multiSelectMode && !selectable ? "cursor-not-allowed" : "",
        ].join(" ")}
        onMouseDown={handleRowMouseDown}
        onClick={handleRowClick}
      >
        <SidebarRowLeadingSlot
          multiSelectMode={multiSelectMode}
          selectable={selectable}
          selected={selected}
          dotTone={dotTone}
          active={active}
        />
        <span className="min-w-0 flex-1">
          <span data-testid="sidebar-row-title" className="block min-w-0">
            <TerminalAggregateStatus
              label={context.name}
              status={status}
              className="flex w-full"
              labelClassName="min-w-0 flex-1 truncate text-xs font-semibold"
            />
          </span>
          <span className="flex items-center justify-between gap-2">
            <span
              title={getContextDetail(context)}
              className={[
                "min-w-0 truncate text-[10px]",
                unavailable ? "text-amber-400" : "text-slate-500",
              ].join(" ")}
            >
              {getContextDetail(context)}
            </span>
            {!unavailable ? (
              <WorktreeBranchStatus
                status={branchStatus}
                failed={branchStatusFailed}
              />
            ) : null}
          </span>
          {governance?.bucket === "idle_hot_slot" ? (
            <span className="block truncate text-[9px] text-emerald-400">
              空闲槽位 · 可秒复用
            </span>
          ) : null}
          {browserSummary ? (
            <span
              data-testid="terminal-worktree-browser-profile"
              className="block truncate text-[9px] text-slate-600"
            >
              {browserSummary}
            </span>
          ) : null}
        </span>
      </button>
      {context.isPrimary ? (
        <span
          aria-label="Permanently pinned"
          title="主目录：永久置顶保护"
          className={[
            "flex h-6 w-6 shrink-0 items-center justify-center text-sky-400",
            multiSelectMode ? "opacity-30" : "",
          ].join(" ")}
        >
          <Pin className="h-3.5 w-3.5 fill-current" />
        </span>
      ) : (
        <button
          type="button"
          aria-label={context.pinned ? "Unpin Worktree" : "Pin Worktree"}
          title={
            context.pinned
              ? "已置顶保护（不折叠、不自动删除，空闲干净时可复用）"
              : "Pin Worktree"
          }
          disabled={pinPending || multiSelectMode}
          tabIndex={multiSelectMode ? -1 : undefined}
          className={[
            "flex h-6 w-6 shrink-0 items-center justify-center rounded hover:bg-slate-800 hover:text-slate-100 disabled:opacity-30",
            multiSelectMode ? "pointer-events-none" : "",
            context.pinned ? "text-sky-400" : "text-slate-600",
          ].join(" ")}
          onClick={() => onTogglePinned(context.projectId, !context.pinned)}
        >
          <Pin
            className={[
              "h-3.5 w-3.5",
              context.pinned ? "fill-current" : "",
            ].join(" ")}
          />
        </button>
      )}
    </div>
  );

  if (context.isPrimary) {
    return <Fragment>{row}</Fragment>;
  }
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent className="w-48">
        <ContextMenuItem
          data-testid="terminal-worktree-multiselect-menu-item"
          className="gap-2"
          onSelect={() => onEnterMultiSelect(context.projectId)}
        >
          <CheckSquare className="h-4 w-4" />
          多选
        </ContextMenuItem>
        {!unavailable ? (
          <ContextMenuItem
            data-testid="terminal-worktree-recycle-menu-item"
            disabled={governance?.canRecycle !== true}
            className="gap-2 text-sky-400 focus:text-sky-300"
            onSelect={() => onRecycle(context.projectId)}
          >
            <RotateCcw className="h-4 w-4" />
            {governance?.canRecycle
              ? "原地重置复用"
              : "原地重置复用（需干净已合入）"}
          </ContextMenuItem>
        ) : null}
        <ContextMenuItem
          data-testid="terminal-worktree-delete-menu-item"
          disabled={context.pinned}
          className="gap-2 text-rose-400 focus:text-rose-400"
          onSelect={() => onDelete(context)}
        >
          <Trash2 className="h-4 w-4" />
          {context.pinned
            ? "已置顶保护（不可删除）"
            : governance?.canSafeDelete
              ? "清理已合并 Worktree"
              : "删除"}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

export interface StatusRailRowProps {
  item: CrossProjectStatusItem;
  active: boolean;
  multiSelectMode: boolean;
  selected: boolean;
  onSelect: (item: CrossProjectStatusItem) => void;
  onToggleSelect: (selectionKey: string) => void;
  onRangeSelect: (selectionKey: string) => void;
  onEnterMultiSelect: (selectionKey: string) => void;
  onCleanupItem: (item: CrossProjectStatusItem) => void;
}

export function StatusRailRow({
  item,
  active,
  multiSelectMode,
  selected,
  onSelect,
  onToggleSelect,
  onRangeSelect,
  onEnterMultiSelect,
  onCleanupItem,
}: StatusRailRowProps) {
  const dotTone: SidebarRowDotTone =
    item.group === "needs_action"
      ? "amber"
      : item.group === "running"
        ? "sky"
        : "emerald";

  const handleRowMouseDown = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.shiftKey) {
      event.preventDefault();
    }
  };

  const handleRowClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.shiftKey) {
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      onRangeSelect(item.selectionKey);
      return;
    }
    if (event.metaKey || event.ctrlKey) {
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      onToggleSelect(item.selectionKey);
      return;
    }
    if (multiSelectMode) {
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      onToggleSelect(item.selectionKey);
      return;
    }
    onSelect(item);
  };

  const row = (
    <div
      data-testid="sidebar-status-row"
      data-selection-key={item.selectionKey}
      data-item-kind={item.kind}
      data-item-id={item.id}
      data-parent-project-id={item.parentProjectId}
      data-status-group={item.group}
      data-active={active ? "true" : "false"}
      data-selected={selected ? "true" : "false"}
      className={[
        "group flex min-h-12 items-center gap-2 rounded-md border px-2 py-1.5 transition-colors",
        selected
          ? "border-sky-500/70 bg-sky-500/15 text-slate-50"
          : active
            ? "border-sky-900/70 bg-slate-900 text-slate-50"
            : "border-transparent text-slate-300 hover:bg-slate-900/70",
      ].join(" ")}
    >
      <button
        type="button"
        aria-label={`${item.title}, ${item.subtitle}, ${item.projectName}`}
        aria-pressed={multiSelectMode ? selected : undefined}
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
        onMouseDown={handleRowMouseDown}
        onClick={handleRowClick}
      >
        <SidebarRowLeadingSlot
          multiSelectMode={multiSelectMode}
          selectable
          selected={selected}
          dotTone={dotTone}
          active={active}
        />
        <span className="min-w-0 flex-1">
          <span
            data-testid="sidebar-row-title"
            className="block truncate text-xs font-semibold"
          >
            {item.title}
          </span>
          <span className="mt-0.5 flex items-center gap-1.5 text-[10px] text-slate-400">
            <span className="min-w-0 flex-1 truncate">{item.subtitle}</span>
            <span
              data-testid="sidebar-status-project-tag"
              className="max-w-[84px] shrink-0 truncate rounded border border-slate-800 bg-slate-900/90 px-1 py-px text-[9px] text-slate-400"
            >
              {item.projectName}
            </span>
          </span>
        </span>
      </button>
    </div>
  );

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent className="w-48">
        <ContextMenuItem
          data-testid="sidebar-status-multiselect-menu-item"
          className="gap-2"
          onSelect={() => onEnterMultiSelect(item.selectionKey)}
        >
          <CheckSquare className="h-4 w-4" />
          多选
        </ContextMenuItem>
        <ContextMenuItem
          data-testid="sidebar-status-cleanup-menu-item"
          className="gap-2 text-rose-400 focus:text-rose-400"
          onSelect={() => onCleanupItem(item)}
        >
          <Trash2 className="h-4 w-4" />
          {item.kind === "worktree" ? "清理已合并 Worktree" : "关闭终端"}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
