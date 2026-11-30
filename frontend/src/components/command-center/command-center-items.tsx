import { Command } from "cmdk";
import {
  ArrowLeftRight,
  CalendarClock,
  Copy,
  FileCode2,
  FileDiff,
  FileSearch,
  GitBranch,
  Keyboard,
  Monitor,
  NotebookPen,
  PanelLeft,
  Settings,
  Sparkles,
  Terminal,
} from "lucide-react";
import type {
  CommandCenterActionIcon,
  CommandCenterActionItem,
  CommandCenterFileItem,
  CommandCenterStatusTone,
  CommandCenterWorkspaceItem,
} from "../../features/command-center/types";

function renderActionIcon(icon: CommandCenterActionIcon) {
  const className = "h-4 w-4 shrink-0 text-slate-400";
  switch (icon) {
    case "sparkles":
      return <Sparkles className={className} />;
    case "git-branch":
      return <GitBranch className={className} />;
    case "arrow-left-right":
      return <ArrowLeftRight className={className} />;
    case "file-diff":
      return <FileDiff className={className} />;
    case "file-search":
      return <FileSearch className={className} />;
    case "panel-left":
      return <PanelLeft className={className} />;
    case "terminal":
      return <Terminal className={className} />;
    case "copy":
      return <Copy className={className} />;
    case "monitor":
      return <Monitor className={className} />;
    case "settings":
      return <Settings className={className} />;
    case "keyboard":
      return <Keyboard className={className} />;
    case "notebook":
      return <NotebookPen className={className} />;
    case "calendar":
      return <CalendarClock className={className} />;
  }
}

function statusDotClass(tone: CommandCenterStatusTone): string {
  switch (tone) {
    case "attention":
      return "bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.55)]";
    case "working":
      return "bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.55)]";
    case "completed":
      return "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.55)]";
    default:
      return "bg-slate-500";
  }
}

function gitStatusBadge(status: CommandCenterFileItem["gitStatus"]): {
  letter: string;
  className: string;
} | null {
  if (!status) return null;
  switch (status) {
    case "modified":
      return {
        letter: "M",
        className: "border-amber-500/40 bg-amber-500/15 text-amber-300",
      };
    case "added":
    case "untracked":
      return {
        letter: "A",
        className: "border-emerald-500/40 bg-emerald-500/15 text-emerald-300",
      };
    case "deleted":
      return {
        letter: "D",
        className: "border-rose-500/40 bg-rose-500/15 text-rose-300",
      };
    case "renamed":
      return {
        letter: "R",
        className: "border-sky-500/40 bg-sky-500/15 text-sky-300",
      };
    default:
      return {
        letter: status.slice(0, 1).toUpperCase(),
        className: "border-slate-700 bg-slate-800 text-slate-300",
      };
  }
}

export function CommandCenterWorkspaceRow({
  item,
  onSelect,
}: {
  item: CommandCenterWorkspaceItem;
  onSelect: (item: CommandCenterWorkspaceItem) => void;
}) {
  return (
    <Command.Item
      value={item.id}
      data-testid={`command-center-item-${item.id}`}
      onSelect={() => onSelect(item)}
      className="flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2 text-sm text-slate-200 outline-none data-[selected=true]:bg-slate-800/90"
    >
      <span
        className={[
          "h-2.5 w-2.5 shrink-0 rounded-full",
          statusDotClass(item.statusTone),
        ].join(" ")}
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-slate-100">
          {item.title}
        </span>
        <span className="block truncate text-xs text-slate-400">
          {item.subtitle}
        </span>
      </span>
      {item.isActive ? (
        <span className="shrink-0 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
          当前
        </span>
      ) : item.statusLabel ? (
        <span
          className={[
            "shrink-0 rounded-md border px-2 py-0.5 text-[11px] font-medium",
            item.statusTone === "attention"
              ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
              : item.statusTone === "working"
                ? "border-sky-500/40 bg-sky-500/15 text-sky-300"
                : "border-emerald-500/40 bg-emerald-500/15 text-emerald-300",
          ].join(" ")}
        >
          {item.statusLabel}
        </span>
      ) : null}
    </Command.Item>
  );
}

export function CommandCenterActionRow({
  item,
  onSelect,
}: {
  item: CommandCenterActionItem;
  onSelect: (item: CommandCenterActionItem) => void;
}) {
  return (
    <Command.Item
      value={item.id}
      disabled={item.disabled}
      data-testid={`command-center-item-${item.id}`}
      onSelect={() => onSelect(item)}
      className="flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2 text-sm text-slate-200 outline-none data-[disabled=true]:cursor-not-allowed data-[disabled=true]:opacity-45 data-[selected=true]:bg-slate-800/90"
    >
      {renderActionIcon(item.icon)}
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-slate-100">
          {item.title}
        </span>
        <span className="block truncate text-xs text-slate-400">
          {item.subtitle}
        </span>
      </span>
      {item.shortcutHint ? (
        <kbd className="shrink-0 rounded-md border border-slate-700 bg-slate-900 px-1.5 py-0.5 font-mono text-[11px] text-slate-300">
          {item.shortcutHint}
        </kbd>
      ) : null}
    </Command.Item>
  );
}

export function CommandCenterFileRow({
  item,
  onSelect,
}: {
  item: CommandCenterFileItem;
  onSelect: (item: CommandCenterFileItem) => void;
}) {
  const badge = gitStatusBadge(item.gitStatus);
  return (
    <Command.Item
      value={item.id}
      data-testid={`command-center-item-file-${item.path}`}
      onSelect={() => onSelect(item)}
      className="flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2 text-sm text-slate-200 outline-none data-[selected=true]:bg-slate-800/90"
    >
      <FileCode2 className="h-4 w-4 shrink-0 text-slate-400" />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-slate-100">
          {item.basename}
        </span>
        {item.dirname ? (
          <span className="block truncate text-xs text-slate-400">
            {item.dirname}
          </span>
        ) : null}
      </span>
      {badge ? (
        <span
          className={[
            "shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold",
            badge.className,
          ].join(" ")}
        >
          {badge.letter}
        </span>
      ) : null}
    </Command.Item>
  );
}
