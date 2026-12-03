import { useMemoizedFn } from "ahooks";
import { useEffect, useMemo, useState } from "react";
import { resolveTerminalParentProjectId } from "@runweave/shared/terminal/project-context";
import type {
  TaskSourceDeliveryManualReason,
  TerminalTask,
  TerminalTaskDispatch,
} from "@runweave/shared/terminal/task";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Eye,
  Send,
  X,
} from "lucide-react";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import {
  EMPTY_TERMINAL_TASKS,
  useDeliverTaskDispatchNowMutation,
  useTerminalSubtasksQuery,
} from "../../../features/terminal/queries/tasks";
import {
  EMPTY_TERMINAL_SESSIONS,
  useTerminalSessionsQuery,
} from "../../../features/terminal/queries/workspace";
import {
  buildReceiptDismissKey,
  useSubtaskUiStore,
} from "../../../features/terminal/state/subtask-ui-store";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import { isSubtaskDispatchFailed } from "../../../features/terminal/subtasks/tab-grouping";
import { HttpError } from "../../../services/http";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Button } from "../../ui/button";
import { SubtaskReceiptDetailDialog } from "./receipt-detail-dialog";

interface StripReceiptItem {
  task: TerminalTask;
  dispatch: TerminalTaskDispatch;
  state: "pending" | "manual_only";
  manualReason: TaskSourceDeliveryManualReason | null;
  dismissKey: string | null;
  sortKey: string;
}

const MANUAL_REASON_LABELS: Record<TaskSourceDeliveryManualReason, string> = {
  parent_had_input: "父终端有新输入",
  parent_target_changed: "父会话目标已变化",
  parent_deleted: "父终端已关闭",
  child_human_control: "子终端已人工接管",
  interrupted_or_closed: "子任务已中断或关闭",
  backend_restarted: "后端重启恢复",
  delivery_unknown: "投递状态不确定",
};

function formatManualReason(reason: TaskSourceDeliveryManualReason | null): string {
  if (!reason) return "需手动查看";
  return `需手动查看（${MANUAL_REASON_LABELS[reason] ?? reason}）`;
}

export function SubtaskReceiptStatusStrip({
  sessionId,
}: {
  sessionId: string | null;
}) {
  const { scope } = useTerminalRuntime();
  const tasks =
    useTerminalSubtasksQuery(Boolean(sessionId)).data ?? EMPTY_TERMINAL_TASKS;
  const sessions = useTerminalSessionsQuery().data ?? EMPTY_TERMINAL_SESSIONS;
  const dismissedReceiptKeys = useSubtaskUiStore(
    (state) => state.dismissedReceiptKeys,
  );
  const dismissReceipt = useSubtaskUiStore((state) => state.dismissReceipt);
  const showNotice = useSubtaskUiStore((state) => state.showNotice);
  const deliverMutation = useDeliverTaskDispatchNowMutation();

  const [selectedIndex, setSelectedIndex] = useState(0);
  const [detailTarget, setDetailTarget] = useState<{
    taskId: string;
    dispatchId: string;
  } | null>(null);
  const [duplicateConfirmTarget, setDuplicateConfirmTarget] =
    useState<StripReceiptItem | null>(null);

  const items = useMemo<StripReceiptItem[]>(() => {
    if (!sessionId) return [];
    const list: StripReceiptItem[] = [];
    for (const task of tasks) {
      if (
        task.deliverToSource !== true ||
        task.sourceTerminalSessionId !== sessionId
      ) {
        continue;
      }
      for (const dispatch of task.dispatches) {
        const delivery = dispatch.sourceDelivery;
        if (!delivery) continue;
        if (delivery.state === "pending") {
          list.push({
            task,
            dispatch,
            state: "pending",
            manualReason: null,
            dismissKey: null,
            sortKey:
              delivery.receipt?.completedAt ??
              dispatch.sentAt ??
              dispatch.createdAt ??
              task.updatedAt,
          });
        } else if (delivery.state === "manual_only" && delivery.receipt) {
          const dismissKey = buildReceiptDismissKey(
            scope,
            task.taskId,
            dispatch.dispatchId,
            delivery.receipt.completedAt,
          );
          if (dismissedReceiptKeys[dismissKey]) continue;
          list.push({
            task,
            dispatch,
            state: "manual_only",
            manualReason: delivery.manualReason ?? null,
            dismissKey,
            sortKey: delivery.receipt.completedAt,
          });
        }
      }
    }
    list.sort((a, b) => b.sortKey.localeCompare(a.sortKey));
    return list;
  }, [dismissedReceiptKeys, scope, sessionId, tasks]);

  useEffect(() => {
    if (selectedIndex >= items.length && items.length > 0) {
      setSelectedIndex(0);
    }
  }, [items.length, selectedIndex]);

  const currentItem = items[selectedIndex] ?? items[0] ?? null;

  const detailItem = useMemo(() => {
    if (!detailTarget) return null;
    return (
      items.find(
        (item) =>
          item.task.taskId === detailTarget.taskId &&
          item.dispatch.dispatchId === detailTarget.dispatchId,
      ) ?? null
    );
  }, [detailTarget, items]);

  const executeDeliverNow = useMemoizedFn(
    async (item: StripReceiptItem, confirmPotentialDuplicate: boolean) => {
      try {
        await deliverMutation.mutateAsync({
          taskId: item.task.taskId,
          dispatchId: item.dispatch.dispatchId,
          payload: confirmPotentialDuplicate
            ? { confirmPotentialDuplicate: true }
            : {},
        });
        setDuplicateConfirmTarget(null);
        if (
          detailTarget?.taskId === item.task.taskId &&
          detailTarget?.dispatchId === item.dispatch.dispatchId
        ) {
          setDetailTarget(null);
        }
        showNotice({
          tone: "success",
          title: "子任务回执已送入父终端",
          message: item.task.goal,
        });
      } catch (error) {
        if (error instanceof HttpError) {
          if (error.code === "duplicate_delivery_confirmation_required") {
            setDuplicateConfirmTarget(item);
            return;
          }
          if (error.code === "parent_busy") {
            showNotice({
              tone: "warning",
              title: "父终端正在运行中",
              message: "请等待父终端空闲后再点击「立即送入」。",
            });
            return;
          }
          showNotice({
            tone: "error",
            title: "立即送入失败",
            message: error.message,
          });
          return;
        }
        showNotice({
          tone: "error",
          title: "立即送入失败",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );

  const handleDeliverClick = useMemoizedFn((item: StripReceiptItem) => {
    if (
      item.state === "manual_only" &&
      item.manualReason === "delivery_unknown"
    ) {
      setDuplicateConfirmTarget(item);
      return;
    }
    void executeDeliverNow(item, false);
  });

  const handleJumpChild = useMemoizedFn((item: StripReceiptItem) => {
    const childId = item.task.terminalSessionId;
    if (!childId) return;
    const target = sessions.find((s) => s.terminalSessionId === childId);
    if (!target) return;
    const store = useTerminalWorkspaceStore.getState();
    store.selectProjectContext(
      resolveTerminalParentProjectId(target.projectId),
      target.projectId,
      target.terminalSessionId,
    );
  });

  if (!currentItem) {
    return null;
  }

  const receipt = currentItem.dispatch.sourceDelivery?.receipt ?? null;
  const failed = isSubtaskDispatchFailed(currentItem.dispatch);
  const needsDecision = Boolean(receipt?.needsDecision);
  const childAlive = Boolean(
    currentItem.task.terminalSessionId &&
      sessions.some(
        (s) => s.terminalSessionId === currentItem.task.terminalSessionId,
      ),
  );
  const statusLabel =
    currentItem.state === "pending"
      ? "待送入"
      : formatManualReason(currentItem.manualReason);

  return (
    <>
      <div
        role="status"
        data-testid="subtask-receipt-status-strip"
        data-receipt-state={currentItem.state}
        data-task-id={currentItem.task.taskId}
        data-dispatch-id={currentItem.dispatch.dispatchId}
        className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 overflow-hidden border-b border-slate-800 bg-slate-900/90 px-3 py-1 text-xs text-slate-100"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          {items.length > 1 ? (
            <div className="flex shrink-0 items-center gap-0.5 text-[11px] text-slate-400">
              <button
                type="button"
                aria-label="上一条子任务回执"
                className="rounded p-0.5 hover:bg-slate-800 hover:text-slate-100"
                onClick={() =>
                  setSelectedIndex(
                    (idx) => (idx - 1 + items.length) % items.length,
                  )
                }
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <span className="tabular-nums">
                {selectedIndex + 1}/{items.length}
              </span>
              <button
                type="button"
                aria-label="下一条子任务回执"
                className="rounded p-0.5 hover:bg-slate-800 hover:text-slate-100"
                onClick={() =>
                  setSelectedIndex((idx) => (idx + 1) % items.length)
                }
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : null}
          <span
            title={statusLabel}
            className={[
              "max-w-[180px] shrink-0 truncate rounded px-1.5 py-0.5 text-[11px] font-medium",
              currentItem.state === "pending"
                ? "bg-sky-500/20 text-sky-300"
                : "bg-amber-500/20 text-amber-200",
            ].join(" ")}
          >
            {statusLabel}
          </span>
          {needsDecision ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-500/25 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
              <AlertTriangle className="h-3 w-3" />
              待决策
            </span>
          ) : null}
          {failed ? (
            <span className="shrink-0 rounded bg-rose-500/25 px-1.5 py-0.5 text-[10px] font-medium text-rose-200">
              {receipt?.outcome ?? "执行失败"}
            </span>
          ) : null}
          <span
            className="min-w-0 flex-1 truncate text-slate-200"
            title={`${currentItem.task.goal}${receipt?.finalSummary ? ` — ${receipt.finalSummary}` : ""}`}
          >
            <span className="font-medium text-slate-100">
              {currentItem.task.goal}
            </span>
            {receipt?.finalSummary ? (
              <span className="ml-2 text-slate-400">{receipt.finalSummary}</span>
            ) : null}
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="subtask-receipt-view-button"
            className="h-6 shrink-0 gap-1 px-2 text-xs text-slate-200 hover:bg-slate-800"
            onClick={() =>
              setDetailTarget({
                taskId: currentItem.task.taskId,
                dispatchId: currentItem.dispatch.dispatchId,
              })
            }
          >
            <Eye className="h-3.5 w-3.5" />
            查看回执
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="subtask-receipt-jump-button"
            disabled={!childAlive}
            title={childAlive ? "切换到该子任务终端" : "子终端已回收"}
            className="h-6 shrink-0 gap-1 px-2 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-45"
            onClick={() => handleJumpChild(currentItem)}
          >
            <ExternalLink className="h-3.5 w-3.5" />
            跳子终端
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="subtask-receipt-deliver-button"
            disabled={deliverMutation.isPending || !receipt}
            className="h-6 shrink-0 gap-1 px-2 text-xs"
            onClick={() => handleDeliverClick(currentItem)}
          >
            <Send className="h-3 w-3" />
            {deliverMutation.isPending ? "送入中…" : "立即送入"}
          </Button>
          {currentItem.state === "manual_only" && currentItem.dismissKey ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="subtask-receipt-dismiss-button"
              aria-label="忽略该回执提醒"
              title="仅在本地隐藏此条提醒，仍可在父 Tab 子任务列表中查看"
              className="h-6 shrink-0 gap-1 px-1.5 text-xs text-slate-400 hover:bg-slate-800 hover:text-slate-100"
              onClick={() => dismissReceipt(currentItem.dismissKey!)}
            >
              <X className="h-3.5 w-3.5" />
              忽略
            </Button>
          ) : null}
        </div>
      </div>

      <SubtaskReceiptDetailDialog
        target={detailTarget}
        fallbackGoal={detailItem?.task.goal}
        canDeliverNow={Boolean(detailItem)}
        delivering={deliverMutation.isPending}
        onDeliverNow={() => {
          if (detailItem) handleDeliverClick(detailItem);
        }}
        onClose={() => setDetailTarget(null)}
      />

      <AlertDialog
        open={Boolean(duplicateConfirmTarget)}
        onOpenChange={(open) => {
          if (!open && !deliverMutation.isPending) {
            setDuplicateConfirmTarget(null);
          }
        }}
      >
        <AlertDialogContent data-testid="subtask-deliver-duplicate-confirm-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>确认重新送入可能重复的回执？</AlertDialogTitle>
            <AlertDialogDescription>
              上一次向父终端写入该子任务回执（
              {duplicateConfirmTarget?.task.goal}）的结果不确定（
              <code>delivery_unknown</code>
              ）。如果父终端其实已收到，再次送入会导致重复注入。请确认父终端尚未收到后再继续。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deliverMutation.isPending}>
              取消
            </AlertDialogCancel>
            <AlertDialogAction
              data-testid="subtask-deliver-duplicate-confirm-button"
              disabled={deliverMutation.isPending}
              onClick={(event) => {
                event.preventDefault();
                if (duplicateConfirmTarget) {
                  void executeDeliverNow(duplicateConfirmTarget, true);
                }
              }}
            >
              {deliverMutation.isPending ? "送入中…" : "确认再次送入"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
