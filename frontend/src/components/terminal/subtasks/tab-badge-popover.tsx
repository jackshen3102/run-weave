import { useMemoizedFn } from "ahooks";
import { useState } from "react";
import type { TerminalState } from "@runweave/shared/terminal/state";
import type { TerminalTask } from "@runweave/shared/terminal/task";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  GitBranch,
  Hand,
  Loader2,
  Send,
  XCircle,
} from "lucide-react";
import {
  getLatestSubtaskDispatch,
  isSubtaskDispatchFailed,
  isSubtaskEntryRunning,
  type ParentSubtaskBadgeSummary,
  type SubtaskChildEntry,
} from "../../../features/terminal/subtasks/tab-grouping";
import { useSubtaskUiStore } from "../../../features/terminal/state/subtask-ui-store";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import { Button } from "../../ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover";

function formatIdleRecycleRemaining(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return null;
  const remainingMs = targetMs - Date.now();
  if (remainingMs <= 0) return "即将回收";
  const minutes = Math.ceil(remainingMs / 60_000);
  return `约 ${minutes} 分钟后回收`;
}

function describeChildStatus(
  entry: SubtaskChildEntry,
  terminalStateBySessionId: Readonly<Record<string, TerminalState>>,
): { label: string; toneClass: string; icon: "running" | "decision" | "error" | "manual" | "pending" | "delivered" | "human" } {
  const { task } = entry;
  const latest = getLatestSubtaskDispatch(task);
  const delivery = latest?.sourceDelivery;
  const receipt = delivery?.receipt;

  if (task.phase === "unavailable" || isSubtaskDispatchFailed(latest)) {
    return { label: "执行失败", toneClass: "text-rose-300", icon: "error" };
  }
  if (receipt?.needsDecision) {
    return { label: "待决策", toneClass: "text-amber-300", icon: "decision" };
  }
  if (task.control === "human") {
    return { label: "人工接管", toneClass: "text-amber-300", icon: "human" };
  }
  if (delivery?.state === "pending" || delivery?.state === "writing") {
    return { label: "待送入", toneClass: "text-sky-300", icon: "pending" };
  }
  if (delivery?.state === "manual_only") {
    return { label: "需手动查看", toneClass: "text-amber-200", icon: "manual" };
  }
  if (isSubtaskEntryRunning(entry, terminalStateBySessionId)) {
    return {
      label: task.phase === "starting" || task.phase === "created" ? "启动中" : "运行中",
      toneClass: "text-sky-300",
      icon: "running",
    };
  }
  if (delivery?.state === "delivered") {
    return { label: "已送达", toneClass: "text-emerald-300", icon: "delivered" };
  }
  return { label: "空闲", toneClass: "text-slate-400", icon: "delivered" };
}

function StatusIcon({
  icon,
}: {
  icon: ReturnType<typeof describeChildStatus>["icon"];
}) {
  switch (icon) {
    case "running":
      return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />;
    case "decision":
      return <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />;
    case "error":
      return <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />;
    case "human":
      return <Hand className="h-3.5 w-3.5 shrink-0 text-amber-400" />;
    case "pending":
      return <Send className="h-3.5 w-3.5 shrink-0 text-sky-400" />;
    case "manual":
      return <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-300" />;
    case "delivered":
      return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />;
  }
}

function badgeToneClass(tone: ParentSubtaskBadgeSummary["tone"]): string {
  switch (tone) {
    case "rose":
      return "border-rose-500/40 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25";
    case "amber":
      return "border-amber-500/40 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25";
    case "sky":
      return "border-sky-500/40 bg-sky-500/15 text-sky-200 hover:bg-sky-500/25";
    case "emerald":
      return "border-emerald-500/35 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25";
    default:
      return "border-slate-700 bg-slate-800/80 text-slate-300 hover:bg-slate-800";
  }
}

export function SubtaskTabBadgePopover({
  summary,
  onSelectSession,
}: {
  summary: ParentSubtaskBadgeSummary;
  onSelectSession: (terminalSessionId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const activeSessionId = useTerminalWorkspaceStore((state) => state.activeSessionId);
  const terminalStateBySessionId = useTerminalWorkspaceStore(
    (state) => state.terminalStateBySessionId,
  );
  const expanded = useSubtaskUiStore(
    (state) => Boolean(state.expandedParentIds[summary.parentSessionId]),
  );
  const toggleParentExpanded = useSubtaskUiStore(
    (state) => state.toggleParentExpanded,
  );

  const handleSelectChild = useMemoizedFn((sessionId: string) => {
    setOpen(false);
    onSelectSession(sessionId);
  });

  const handleToggleExpand = useMemoizedFn(() => {
    toggleParentExpanded(summary.parentSessionId);
  });

  const badgeText =
    summary.activeCount > 0
      ? `子 ${summary.activeCount}/${summary.totalCount}`
      : `子 ${summary.totalCount}`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid={`subtask-tab-badge-${summary.parentSessionId}`}
          aria-label={`查看 ${summary.totalCount} 个子任务终端`}
          onPointerDown={(event) => {
            event.stopPropagation();
          }}
          onMouseDown={(event) => {
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.stopPropagation();
          }}
          className={[
            "inline-flex h-[18px] shrink-0 items-center gap-0.5 rounded border px-1.5 text-[10px] font-medium leading-none transition-colors",
            badgeToneClass(summary.tone),
          ].join(" ")}
        >
          <span>{badgeText}</span>
          {expanded ? (
            <ChevronDown className="h-2.5 w-2.5" />
          ) : (
            <ChevronRight className="h-2.5 w-2.5" />
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="bottom"
        sideOffset={6}
        data-testid={`subtask-tab-popover-${summary.parentSessionId}`}
        className="w-80 max-w-[calc(100vw-2rem)] border-slate-700 bg-slate-950 p-2 text-slate-100 shadow-2xl"
        onClick={(event) => {
          event.stopPropagation();
        }}
      >
        <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
          <div className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
            <GitBranch className="h-3.5 w-3.5 text-sky-400" />
            <span>同工作区子任务（{summary.totalCount}）</span>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid={`subtask-tab-expand-toggle-${summary.parentSessionId}`}
            className="h-6 px-2 text-[11px] text-slate-300 hover:bg-slate-800 hover:text-slate-100"
            onClick={handleToggleExpand}
          >
            {expanded ? "收起子 Tab" : "展开全部到 Tab 栏"}
          </Button>
        </div>
        <div className="flex max-h-72 flex-col gap-1 overflow-y-auto">
          {summary.children.map((entry) => {
            const { task, session } = entry;
            const status = describeChildStatus(entry, terminalStateBySessionId);
            const latest = getLatestSubtaskDispatch(task);
            const receipt = latest?.sourceDelivery?.receipt;
            const recycleText =
              task.control === "supervisor"
                ? formatIdleRecycleRemaining(task.idleRecycleAt)
                : null;
            const isChildActive = activeSessionId === session.terminalSessionId;
            return (
              <button
                key={task.taskId}
                type="button"
                data-testid={`subtask-popover-item-${session.terminalSessionId}`}
                onClick={() => handleSelectChild(session.terminalSessionId)}
                className={[
                  "flex w-full flex-col gap-1 rounded-md border px-2.5 py-2 text-left transition-colors",
                  isChildActive
                    ? "border-sky-500/60 bg-sky-500/15"
                    : "border-slate-800 bg-slate-900/70 hover:border-slate-700 hover:bg-slate-900",
                ].join(" ")}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <StatusIcon icon={status.icon} />
                    <span className="truncate text-xs font-medium text-slate-100">
                      {task.goal}
                    </span>
                  </div>
                  <span className={`shrink-0 text-[11px] ${status.toneClass}`}>
                    {status.label}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-400">
                  <span className="rounded bg-slate-800 px-1 py-0.5 font-mono text-[10px] text-slate-300">
                    {formatTaskProviderLabel(task)}
                  </span>
                  {recycleText ? (
                    <span className="inline-flex items-center gap-1 text-slate-400">
                      <Clock className="h-3 w-3" />
                      {recycleText}
                    </span>
                  ) : null}
                </div>
                {receipt?.finalSummary ? (
                  <p className="line-clamp-2 text-[11px] text-slate-400">
                    {receipt.finalSummary}
                  </p>
                ) : null}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function formatTaskProviderLabel(task: TerminalTask): string {
  if (task.profileId) return `${task.profileId} (${task.provider})`;
  if (task.model) return `${task.provider} · ${task.model}`;
  return task.provider;
}
