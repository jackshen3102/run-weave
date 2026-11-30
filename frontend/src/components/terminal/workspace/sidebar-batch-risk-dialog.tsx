import { useEffect, useMemo, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { AlertTriangle, CheckCircle2, Trash2 } from "lucide-react";
import type { SidebarCleanupCandidate } from "../../../features/terminal/status/cross-project-groups";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from "../../ui/dialog";

export interface SidebarBatchRiskDialogConfirmPayload {
  confirmedCandidates: SidebarCleanupCandidate[];
  forceConfirmedWorktreeIds: string[];
}

interface SidebarBatchRiskDialogProps {
  open: boolean;
  candidates: SidebarCleanupCandidate[];
  submitting: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (payload: SidebarBatchRiskDialogConfirmPayload) => Promise<void>;
}

export function SidebarBatchRiskDialog({
  open,
  candidates,
  submitting,
  error,
  onCancel,
  onConfirm,
}: SidebarBatchRiskDialogProps) {
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(() => new Set());
  const [expandedDirtyKeys, setExpandedDirtyKeys] = useState<Set<string>>(
    () => new Set(),
  );

  const candidateSignature = useMemo(
    () => candidates.map((item) => item.selectionKey).join("|"),
    [candidates],
  );

  useEffect(() => {
    if (!open) {
      return;
    }
    // Safe items start checked; unsafe items must be explicitly opted in by the user.
    const initialChecked = new Set<string>();
    for (const candidate of candidates) {
      if (candidate.safe) {
        initialChecked.add(candidate.selectionKey);
      }
    }
    setCheckedKeys(initialChecked);
    setExpandedDirtyKeys(new Set());
  }, [open, candidateSignature, candidates]);

  const toggleChecked = useMemoizedFn((candidate: SidebarCleanupCandidate) => {
    if (!candidate.safe && !candidate.canForceConfirm) {
      return;
    }
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(candidate.selectionKey)) {
        next.delete(candidate.selectionKey);
      } else {
        next.add(candidate.selectionKey);
      }
      return next;
    });
  });

  const toggleDirtyPreview = useMemoizedFn((selectionKey: string) => {
    setExpandedDirtyKeys((prev) => {
      const next = new Set(prev);
      if (next.has(selectionKey)) next.delete(selectionKey);
      else next.add(selectionKey);
      return next;
    });
  });

  const unsafeCandidates = useMemo(
    () => candidates.filter((item) => !item.safe),
    [candidates],
  );
  const safeCandidates = useMemo(
    () => candidates.filter((item) => item.safe),
    [candidates],
  );

  const confirmedCandidates = useMemo(
    () => candidates.filter((item) => checkedKeys.has(item.selectionKey)),
    [candidates, checkedKeys],
  );

  const handleConfirm = useMemoizedFn(async () => {
    if (submitting || confirmedCandidates.length === 0) {
      return;
    }
    const forceConfirmedWorktreeIds = confirmedCandidates
      .filter((item) => item.kind === "worktree" && !item.safe)
      .map((item) => item.id);
    await onConfirm({
      confirmedCandidates,
      forceConfirmedWorktreeIds,
    });
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          onCancel();
        }
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        data-testid="sidebar-batch-risk-dialog"
        className="max-h-[85vh] max-w-xl overflow-auto"
      >
        <div className="flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
          <DialogTitle>批量清理风险确认</DialogTitle>
        </div>

        <p className="text-xs leading-relaxed text-slate-300">
          所选条目中包含{" "}
          <strong className="text-amber-300">
            {unsafeCandidates.length} 项存在风险
          </strong>
          ，不会进入静默撤销队列。不安全项默认未勾选，请逐项核对原因后再决定是否强制清理，或取消勾选仅保留安全项。
        </p>

        <div className="grid gap-3 text-xs">
          {unsafeCandidates.length > 0 ? (
            <div className="grid gap-1.5">
              <div className="text-[11px] font-semibold text-amber-300">
                存在风险的条目（{unsafeCandidates.length}）
              </div>
              {unsafeCandidates.map((item) => {
                const checked = checkedKeys.has(item.selectionKey);
                const disabled = submitting || !item.canForceConfirm;
                const dirtyFiles = item.dirtyPreviewFiles ?? [];
                const dirtyExpanded = expandedDirtyKeys.has(item.selectionKey);
                return (
                  <div
                    key={item.selectionKey}
                    data-testid="sidebar-risk-item"
                    data-item-id={item.id}
                    data-safe="false"
                    className="rounded-md border border-amber-500/35 bg-amber-500/5 p-2.5"
                  >
                    <label className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        data-testid="sidebar-risk-item-checkbox"
                        className="mt-0.5 shrink-0"
                        checked={checked}
                        disabled={disabled}
                        onChange={() => toggleChecked(item)}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <strong className="truncate text-slate-100">
                            {item.label}
                          </strong>
                          <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-200">
                            {item.kind === "worktree" ? "Worktree" : "终端"}
                          </span>
                          {item.projectName ? (
                            <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-400">
                              {item.projectName}
                            </span>
                          ) : null}
                          {item.branch ? (
                            <span className="truncate text-[10px] text-slate-400">
                              {item.branch}
                            </span>
                          ) : null}
                        </span>
                        <span className="mt-1 block text-[11px] text-amber-200/90">
                          {item.unsafeReason}
                        </span>
                        {!item.canForceConfirm ? (
                          <span className="mt-0.5 block text-[10px] text-slate-500">
                            此条目受强保护，无法在此直接强制删除。
                          </span>
                        ) : (
                          <span className="mt-0.5 block text-[10px] text-slate-400">
                            勾选即确认强制{item.kind === "worktree" ? "丢弃风险并移除目录" : "关闭该终端"}。
                          </span>
                        )}
                      </span>
                    </label>
                    {dirtyFiles.length > 0 ? (
                      <div className="mt-1.5 pl-6">
                        <button
                          type="button"
                          className="text-[11px] text-sky-400 hover:underline"
                          onClick={() => toggleDirtyPreview(item.selectionKey)}
                        >
                          {dirtyExpanded
                            ? "收起改动文件清单"
                            : `查看改动文件清单（${dirtyFiles.length}）`}
                        </button>
                        {dirtyExpanded ? (
                          <ul className="mt-1 max-h-24 overflow-auto font-mono text-[10px] text-slate-300">
                            {dirtyFiles.map((file) => (
                              <li key={file}>{file}</li>
                            ))}
                          </ul>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}

          {safeCandidates.length > 0 ? (
            <div className="grid gap-1.5">
              <div className="flex items-center gap-1 text-[11px] font-semibold text-emerald-300">
                <CheckCircle2 className="h-3.5 w-3.5" />
                安全可清理条目（{safeCandidates.length}）
              </div>
              {safeCandidates.map((item) => {
                const checked = checkedKeys.has(item.selectionKey);
                return (
                  <label
                    key={item.selectionKey}
                    data-testid="sidebar-risk-item"
                    data-item-id={item.id}
                    data-safe="true"
                    className="flex items-start gap-2 rounded-md border border-slate-800 bg-slate-950/70 p-2"
                  >
                    <input
                      type="checkbox"
                      data-testid="sidebar-risk-item-checkbox"
                      className="mt-0.5 shrink-0"
                      checked={checked}
                      disabled={submitting}
                      onChange={() => toggleChecked(item)}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <strong className="truncate text-slate-100">
                          {item.label}
                        </strong>
                        <span className="rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-300">
                          {item.kind === "worktree"
                            ? "已合并 · 干净"
                            : "空闲终端"}
                        </span>
                        {item.projectName ? (
                          <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-400">
                            {item.projectName}
                          </span>
                        ) : null}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          ) : null}

          {error ? (
            <p
              role="alert"
              data-testid="sidebar-batch-risk-error"
              className="rounded-md border border-rose-900/70 bg-rose-950/40 px-3 py-2 text-xs text-rose-300"
            >
              {error}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            disabled={submitting}
            onClick={onCancel}
          >
            取消
          </Button>
          <Button
            type="button"
            variant="destructive"
            data-testid="sidebar-batch-risk-confirm"
            disabled={submitting || confirmedCandidates.length === 0}
            onClick={() => void handleConfirm()}
            className="gap-1.5"
          >
            <Trash2 className="h-3.5 w-3.5" />
            {submitting
              ? "清理中…"
              : `确认清理已勾选（${confirmedCandidates.length}）`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
