import { useMemoizedFn } from "ahooks";
import { useState } from "react";
import { Check, Copy, Send } from "lucide-react";
import { useTaskDispatchReceiptQuery } from "../../../features/terminal/queries/tasks";
import { useSubtaskUiStore } from "../../../features/terminal/state/subtask-ui-store";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";

export function SubtaskReceiptDetailDialog({
  target,
  fallbackGoal,
  canDeliverNow,
  delivering,
  onDeliverNow,
  onClose,
}: {
  target: { taskId: string; dispatchId: string } | null;
  fallbackGoal?: string;
  canDeliverNow: boolean;
  delivering: boolean;
  onDeliverNow: () => void;
  onClose: () => void;
}) {
  const showNotice = useSubtaskUiStore((state) => state.showNotice);
  const [copied, setCopied] = useState(false);

  const detailQuery = useTaskDispatchReceiptQuery(
    target?.taskId ?? null,
    target?.dispatchId ?? null,
    Boolean(target),
  );

  const handleCopyDeliveryText = useMemoizedFn(async () => {
    const text = detailQuery.data?.deliveryText;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2_000);
    } catch {
      showNotice({
        tone: "error",
        title: "复制回执失败",
        message: "无法访问系统剪贴板，请手动选中复制。",
      });
    }
  });

  return (
    <Dialog
      open={Boolean(target)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        data-testid="subtask-receipt-detail-dialog"
        className="max-h-[85vh] max-w-2xl overflow-y-auto border-slate-700 bg-slate-950 text-slate-100"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <span>子任务回执详情</span>
            {target ? (
              <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-xs font-normal text-slate-300">
                {target.taskId} / {target.dispatchId}
              </span>
            ) : null}
          </DialogTitle>
          <DialogDescription className="text-slate-400">
            {detailQuery.data?.goal ?? fallbackGoal ?? ""}
          </DialogDescription>
        </DialogHeader>
        {detailQuery.isPending ? (
          <p className="py-6 text-center text-xs text-slate-400">
            正在读取持久化回执文件…
          </p>
        ) : detailQuery.isError ? (
          <p className="rounded border border-rose-800 bg-rose-950/40 p-3 text-xs text-rose-300">
            读取回执详情失败：{String(detailQuery.error)}
          </p>
        ) : detailQuery.data ? (
          <div className="flex flex-col gap-3 text-xs">
            <div className="rounded-md border border-slate-800 bg-slate-900/60 p-3">
              <div className="mb-1 font-medium text-slate-200">
                1. 工作区 Git 快照
              </div>
              <div className="text-slate-300">
                分支：{detailQuery.data.summary.git.branch ?? "(detached/unknown)"} · HEAD：
                <code className="ml-1 font-mono">
                  {detailQuery.data.summary.git.headCommit ?? "(unborn)"}
                </code>
              </div>
              <div className="mt-0.5 text-slate-400">
                当前共享工作区未提交文件数：
                {detailQuery.data.summary.git.workspaceDirtyFilesCount}（
                {detailQuery.data.gitNote}）
              </div>
            </div>
            <div className="rounded-md border border-slate-800 bg-slate-900/60 p-3">
              <div className="mb-1 font-medium text-slate-200">
                2. 本轮观测动作摘要
              </div>
              <div className="text-slate-300">
                编辑文件：
                {detailQuery.data.summary.actions.editedFiles.length > 0
                  ? detailQuery.data.summary.actions.editedFiles.join("、")
                  : "（无）"}
              </div>
              {detailQuery.data.summary.actions.commands.length > 0 ? (
                <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-slate-300">
                  {detailQuery.data.summary.actions.commands.map((cmd, idx) => (
                    <li key={`${cmd.command}-${idx}`} className="font-mono">
                      {cmd.command} → exitCode=
                      {cmd.exitCode === undefined || cmd.exitCode === null
                        ? "unknown"
                        : String(cmd.exitCode)}
                    </li>
                  ))}
                </ul>
              ) : null}
              {detailQuery.data.actionsDigest ? (
                <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-slate-950 p-2 font-mono text-[11px] text-slate-300">
                  {detailQuery.data.actionsDigest}
                </pre>
              ) : null}
            </div>
            <div className="rounded-md border border-slate-800 bg-slate-900/60 p-3">
              <div className="mb-1 flex items-center justify-between gap-2 font-medium text-slate-200">
                <span>3. 子任务完整末轮回复</span>
                {detailQuery.data.summary.needsDecision ? (
                  <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-200">
                    [NEEDS_DECISION]
                  </span>
                ) : null}
              </div>
              <pre
                data-testid="subtask-receipt-final-reply"
                className="max-h-64 overflow-auto whitespace-pre-wrap rounded bg-slate-950 p-2.5 text-xs leading-relaxed text-slate-200"
              >
                {detailQuery.data.finalReply ??
                  detailQuery.data.summary.finalSummary ??
                  "（无文本结论）"}
              </pre>
            </div>
          </div>
        ) : null}
        <DialogFooter className="gap-2 sm:justify-between">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="subtask-receipt-copy-button"
            disabled={!detailQuery.data?.deliveryText}
            onClick={() => void handleCopyDeliveryText()}
          >
            {copied ? (
              <>
                <Check className="mr-1.5 h-3.5 w-3.5 text-emerald-400" />
                已复制回执正文
              </>
            ) : (
              <>
                <Copy className="mr-1.5 h-3.5 w-3.5" />
                复制回执正文
              </>
            )}
          </Button>
          <div className="flex items-center gap-2">
            {canDeliverNow ? (
              <Button
                type="button"
                size="sm"
                disabled={delivering}
                onClick={onDeliverNow}
              >
                <Send className="mr-1.5 h-3.5 w-3.5" />
                立即送入父终端
              </Button>
            ) : null}
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              关闭
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
