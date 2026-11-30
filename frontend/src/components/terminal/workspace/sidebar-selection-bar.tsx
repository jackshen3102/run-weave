import { Trash2, X } from "lucide-react";

interface SidebarSelectionBarProps {
  selectedCount: number;
  actionLabel: string;
  disabled?: boolean;
  onCleanup: () => void;
  onExit: () => void;
}

export function SidebarSelectionBar({
  selectedCount,
  actionLabel,
  disabled = false,
  onCleanup,
  onExit,
}: SidebarSelectionBarProps) {
  if (selectedCount <= 0) {
    return null;
  }

  return (
    <div
      data-testid="sidebar-selection-bar"
      className="flex shrink-0 items-center justify-between gap-2 border-t border-sky-500/30 bg-slate-900/95 px-2.5 py-2 shadow-[0_-8px_20px_-12px_rgba(14,165,233,0.45)]"
    >
      <span
        data-testid="sidebar-selection-count"
        className="truncate text-[11px] font-medium text-slate-200"
      >
        已选 {selectedCount} 项
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          data-testid="sidebar-selection-cleanup-button"
          disabled={disabled}
          onClick={onCleanup}
          className="inline-flex h-7 items-center gap-1 rounded-md bg-sky-500 px-2.5 text-[11px] font-medium text-slate-950 transition-colors hover:bg-sky-400 disabled:opacity-50"
        >
          <Trash2 className="h-3 w-3" />
          {actionLabel}
        </button>
        <button
          type="button"
          data-testid="sidebar-selection-exit-button"
          aria-label="退出多选"
          title="退出多选 (Esc)"
          disabled={disabled}
          onClick={onExit}
          className="inline-flex h-7 items-center gap-0.5 rounded-md border border-slate-700 bg-slate-800/90 px-2 text-[11px] text-slate-300 transition-colors hover:bg-slate-800 hover:text-slate-100 disabled:opacity-50"
        >
          <X className="h-3 w-3" />
          Esc
        </button>
      </div>
    </div>
  );
}
