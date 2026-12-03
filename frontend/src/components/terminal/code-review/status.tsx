import type { CodeReviewRun } from "@runweave/shared/terminal/code-review";
import { resolveTerminalParentProjectId } from "@runweave/shared/terminal/project-context";
import { useMemoizedFn } from "ahooks";
import { codeReviewError, useCloseCodeReview, useCodeReviewActionState, useCodeReviews } from "../../../features/terminal/queries/code-review";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { EMPTY_TERMINAL_SESSIONS, useTerminalSessionsQuery } from "../../../features/terminal/queries/workspace";
import { useTerminalPreviewStore } from "../../../features/terminal/preview/store";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import { Button } from "../../ui/button";
export function codeReviewStatus(run: CodeReviewRun): string {
  if (run.caseStatus === "closed") return "审查已结束 · 用户结束";
  if (run.caseStatus === "passed" && (run.findingCount ?? 0) > 0) return `审查事项已完成 · 本轮发现 ${run.findingCount} 个问题`;
  const limitSuffix =
    run.caseStatus === "open" &&
    run.autoRoundLimitReached &&
    !["preparing", "starting", "reviewing"].includes(run.phase)
      ? " · 已达自动复审上限"
      : "";
  if (run.error) return `${run.error.code === "review_incomplete" ? "验收阻塞：存在覆盖或复现缺口" : run.error.message}${limitSuffix}`;
  if (run.phase === "completed") {
    const delivery = { not_ready: "", skipped: "无需回传", pending: "等待回传", writing: "正在回传", written: "已回传", target_changed: "来源已变化", unavailable: "仅展示报告", unknown: "回传未确认" }[run.delivery];
    return `${run.findingCount === 0 ? (run.scope === "code" ? "代码审查完成 · 未发现 Bug · 目标未核验" : "审查完成 · 未发现 Bug") : `审查完成 · 发现 ${run.findingCount ?? 0} 个问题`} · ${delivery}${run.stale ? " · 代码或需求已变化" : ""}${limitSuffix}`;
  }
  return `${{ preparing: "准备审查", starting: "启动审查终端", reviewing: "正在审查", blocked: "审查已阻塞", failed: "审查失败", cancelled: "审查已中断" }[run.phase]}${limitSuffix}`;
}
export function CodeReviewStatus({ sessionId }: { sessionId: string | null }) {
  const query = useCodeReviews(sessionId);
  const action = useCodeReviewActionState(sessionId);
  const close = useCloseCodeReview(sessionId);
  const { scope } = useTerminalRuntime();
  const sessions = useTerminalSessionsQuery().data ?? EMPTY_TERMINAL_SESSIONS;
  const run = query.data?.runs[0];
  const openReport = useMemoizedFn(() => { if (run) useTerminalPreviewStore.getState().openCodeReview({ scope, reviewId: run.reviewId }); });
  const openTerminal = useMemoizedFn(() => {
    if (!run?.reviewerTerminalId) return;
    const target = sessions.find((item) => item.terminalSessionId === run.reviewerTerminalId);
    const store = useTerminalWorkspaceStore.getState();
    if (target) {
      store.selectProjectContext(
        resolveTerminalParentProjectId(target.projectId),
        target.projectId,
        target.terminalSessionId,
      );
      return;
    }
    store.setActiveSessionId(run.reviewerTerminalId);
  });
  const closeError = close.isError && close.variables === run?.reviewId ? codeReviewError(close.error) : null;
  const ended = run?.caseStatus === "closed" || run?.caseStatus === "passed";
  if ((!run || ended) && !action?.pending && !action?.error && !closeError) return null;
  const reviewerBadge = run?.reviewerProfileId
    ? `${run.reviewerProfileId} (${run.reviewerProvider ?? "codex"})`
    : run?.reviewerProvider === "agy"
      ? "agy"
      : null;
  const baseLabel = action?.pending ? "准备审查" : action?.error ?? closeError ?? (run ? codeReviewStatus(run) : "");
  const label = reviewerBadge && baseLabel ? `[${reviewerBadge}] ${baseLabel}` : baseLabel;
  const canClose = run && !ended && !["preparing", "starting", "reviewing"].includes(run.phase) && !["pending", "writing"].includes(run.delivery);
  return <div role="status" data-testid="code-review-status" className="flex shrink-0 items-center gap-2 border-b border-border bg-muted px-3 py-1 text-xs text-foreground">
    <span className="min-w-0 flex-1 truncate" title={label}>{label}{query.isError && run ? " · 状态更新失败" : ""}</span>
    {run?.reviewerSelectionNote ? (
      <span
        data-testid="code-review-selection-note"
        className="max-w-72 truncate text-amber-600 dark:text-amber-300"
        title={run.reviewerSelectionNote}
      >
        {run.reviewerSelectionNote}
      </span>
    ) : null}
    {run?.deliveryError ? <span className="max-w-40 truncate text-muted-foreground" title={run.deliveryError}>{run.deliveryError}</span> : null}
    {run ? <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={openReport}>查看报告</Button> : null}
    {run?.reviewerTerminalId ? <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={openTerminal}>评审终端</Button> : null}
    {canClose ? <Button variant="ghost" size="sm" className="h-7 text-xs" aria-label="结束审查事项" title="结束审查事项，保留历史报告" disabled={close.isPending}
      onClick={() => close.mutate(run.reviewId)}>×</Button> : null}
  </div>;
}
