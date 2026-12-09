import {
  deriveCodeReviewBlockKind,
  type CodeReviewBlockKind,
  type CodeReviewKind,
  type CodeReviewRun,
} from "@runweave/shared/terminal/code-review";
import { resolveTerminalParentProjectId } from "@runweave/shared/terminal/project-context";
import { useMemoizedFn } from "ahooks";
import { codeReviewError, selectCodeReviewsForCurrentThread, useCloseCodeReview, useCodeReviewActionState, useCodeReviews } from "../../../features/terminal/queries/code-review";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { EMPTY_TERMINAL_SESSIONS, useTerminalSessionsQuery } from "../../../features/terminal/queries/workspace";
import { useTerminalPreviewStore } from "../../../features/terminal/preview/store";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import { Button } from "../../ui/button";

function formatPlanTag(run: CodeReviewRun): string {
  const files = run.planFilePaths ?? [];
  if (!files.length) return "计划 Review";
  const firstName = files[0]!.split("/").at(-1) ?? files[0]!;
  return files.length > 1 ? `计划 Review · ${firstName} 等 ${files.length} 份` : `计划 Review · ${firstName}`;
}

function formatBlockKindPrefix(blockKind: CodeReviewBlockKind | undefined): string {
  if (blockKind === "quality_gate") return "质检拦截";
  if (blockKind === "human_handoff") return "需人工接管";
  if (blockKind === "runtime_fault") return "运行故障";
  return "";
}

export function codeReviewStatus(run: CodeReviewRun): string {
  const isPlan = run.kind === "plan";
  const blockKind = run.blockKind ?? deriveCodeReviewBlockKind(run);
  if (run.caseStatus === "closed") return isPlan ? "计划审查已结束 · 用户结束" : "审查已结束 · 用户结束";
  if (run.caseStatus === "passed" && (run.findingCount ?? 0) > 0) {
    return `${isPlan ? "计划审查事项已完成" : "审查事项已完成"} · 本轮发现 ${run.findingCount} 个问题`;
  }
  const limitSuffix =
    run.caseStatus === "open" &&
    run.autoRoundLimitReached &&
    !["preparing", "starting", "reviewing"].includes(run.phase)
      ? " · 已达自动复审上限"
      : "";
  if (run.error) {
    const message =
      run.error.code === "review_incomplete"
        ? "验收阻塞：存在覆盖或复现缺口"
        : run.error.code === "review_stale"
          ? "计划已修改，旧报告仅对应发审版本，不能作为当前版本通过"
          : run.error.message;
    const prefix = formatBlockKindPrefix(blockKind);
    const tagged = prefix && !message.startsWith(prefix) ? `${prefix} · ${message}` : message;
    return `${tagged}${limitSuffix}`;
  }
  if (run.phase === "completed") {
    const delivery = { not_ready: "", skipped: "无需回传", pending: "等待回传", writing: "正在回传", written: "已回传", target_changed: "来源已变化", unavailable: "仅展示报告", unknown: "回传未确认" }[run.delivery];
    const headline = run.findingCount === 0
      ? isPlan
        ? run.scope === "plan"
          ? "计划审查完成 · 未发现问题 · 目标未核验"
          : "计划审查完成 · 未发现问题"
        : run.scope === "code"
          ? "代码审查完成 · 未发现 Bug · 目标未核验"
          : "审查完成 · 未发现 Bug"
      : `${isPlan ? "计划审查完成" : "审查完成"} · 发现 ${run.findingCount ?? 0} 个问题`;
    const staleSuffix = run.stale
      ? isPlan
        ? " · 计划已变化，旧报告不能算通过"
        : " · 代码或需求已变化"
      : "";
    return `${headline} · ${delivery}${staleSuffix}${limitSuffix}`;
  }
  if (run.phase === "blocked" || run.phase === "failed") {
    const prefix = formatBlockKindPrefix(blockKind);
    const base = run.phase === "failed"
      ? (isPlan ? "计划审查失败" : "审查失败")
      : (isPlan ? "计划审查已阻塞" : "审查已阻塞");
    return `${prefix ? `${prefix} · ${base}` : base}${limitSuffix}`;
  }
  return `${{
    preparing: isPlan ? "准备计划审查" : "准备审查",
    starting: isPlan ? "启动计划审查终端" : "启动审查终端",
    reviewing: isPlan ? "正在审查计划" : "正在审查",
    cancelled: isPlan ? "计划审查已中断" : "审查已中断",
  }[run.phase]}${limitSuffix}`;
}

function ReviewStatusRow({
  kind,
  run,
  action,
  queryError,
  closePending,
  closeError,
  onOpenReport,
  onOpenTerminal,
  onClose,
}: {
  kind: CodeReviewKind;
  run?: CodeReviewRun;
  action?: { pending: boolean; error: string | null };
  queryError: boolean;
  closePending: boolean;
  closeError: string | null;
  onOpenReport: (reviewId: string) => void;
  onOpenTerminal: (terminalId: string) => void;
  onClose: (reviewId: string) => void;
}) {
  const ended = run?.caseStatus === "closed" || run?.caseStatus === "passed";
  if ((!run || ended) && !action?.pending && !action?.error && !closeError) return null;
  const reviewerBadge = run?.reviewerProfileId
    ? `${run.reviewerProfileId} (${run.reviewerProvider ?? "codex"})`
    : run?.reviewerProvider === "agy"
      ? "agy"
      : null;
  const lanePrefix = kind === "plan" ? (run ? formatPlanTag(run) : "计划 Review") : null;
  const baseLabel = action?.pending
    ? kind === "plan"
      ? "准备计划审查"
      : "准备审查"
    : action?.error ?? closeError ?? (run ? codeReviewStatus(run) : "");
  const badges = [lanePrefix, reviewerBadge].filter(Boolean).join(" · ");
  const label = badges && baseLabel ? `[${badges}] ${baseLabel}` : baseLabel;
  const canClose = Boolean(
    run &&
      !ended &&
      !["preparing", "starting", "reviewing"].includes(run.phase) &&
      !["pending", "writing"].includes(run.delivery),
  );
  const blockKind = run ? (run.blockKind ?? deriveCodeReviewBlockKind(run)) : undefined;
  return (
    <div
      role="status"
      data-testid={kind === "plan" ? "plan-review-status" : "code-review-status"}
      data-block-kind={blockKind}
      className="flex shrink-0 items-center gap-2 border-b border-border bg-muted px-3 py-1 text-xs text-foreground"
    >
      <span className="min-w-0 flex-1 truncate" title={label}>
        {label}
        {queryError && run ? " · 状态更新失败" : ""}
      </span>
      {run?.reviewerSelectionNote ? (
        <span
          data-testid={kind === "plan" ? "plan-review-selection-note" : "code-review-selection-note"}
          className="max-w-72 truncate text-amber-600 dark:text-amber-300"
          title={run.reviewerSelectionNote}
        >
          {run.reviewerSelectionNote}
        </span>
      ) : null}
      {run?.deliveryError ? (
        <span className="max-w-40 truncate text-muted-foreground" title={run.deliveryError}>
          {run.deliveryError}
        </span>
      ) : null}
      {run ? (
        <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => onOpenReport(run.reviewId)}>
          查看报告
        </Button>
      ) : null}
      {run?.reviewerTerminalId ? (
        <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => onOpenTerminal(run.reviewerTerminalId!)}>
          评审终端
        </Button>
      ) : null}
      {canClose && run ? (
        <Button
          variant="ghost"
          size="sm"
          className="h-7 text-xs"
          aria-label={kind === "plan" ? "结束计划审查事项" : "结束审查事项"}
          title="结束审查事项，保留历史报告"
          disabled={closePending}
          onClick={() => onClose(run.reviewId)}
        >
          ×
        </Button>
      ) : null}
    </div>
  );
}

export function CodeReviewStatus({ sessionId }: { sessionId: string | null }) {
  const query = useCodeReviews(sessionId);
  const rawCodeAction = useCodeReviewActionState(sessionId, "code");
  const rawPlanAction = useCodeReviewActionState(sessionId, "plan");
  const close = useCloseCodeReview(sessionId);
  const { scope } = useTerminalRuntime();
  const sessions = useTerminalSessionsQuery().data ?? EMPTY_TERMINAL_SESSIONS;
  const { threadRuns, currentThreadId, hasTarget } = selectCodeReviewsForCurrentThread(query.data);
  const codeRun = threadRuns.find((item) => (item.kind ?? "code") === "code");
  const planRun = threadRuns.find((item) => item.kind === "plan");
  const codeAction =
    rawCodeAction &&
    (rawCodeAction.pending ||
      !hasTarget ||
      rawCodeAction.sourceThreadId === undefined ||
      rawCodeAction.sourceThreadId === currentThreadId)
      ? rawCodeAction
      : undefined;
  const planAction =
    rawPlanAction &&
    (rawPlanAction.pending ||
      !hasTarget ||
      rawPlanAction.sourceThreadId === undefined ||
      rawPlanAction.sourceThreadId === currentThreadId)
      ? rawPlanAction
      : undefined;
  const openReport = useMemoizedFn((reviewId: string) => {
    useTerminalPreviewStore.getState().openCodeReview({ scope, reviewId });
  });
  const openTerminal = useMemoizedFn((reviewerTerminalId: string) => {
    const target = sessions.find((item) => item.terminalSessionId === reviewerTerminalId);
    const store = useTerminalWorkspaceStore.getState();
    if (target) {
      store.selectProjectContext(
        resolveTerminalParentProjectId(target.projectId),
        target.projectId,
        target.terminalSessionId,
      );
      return;
    }
    store.setActiveSessionId(reviewerTerminalId);
  });
  const handleClose = useMemoizedFn((reviewId: string) => {
    close.mutate(reviewId);
  });
  const codeCloseError = close.isError && close.variables === codeRun?.reviewId ? codeReviewError(close.error) : null;
  const planCloseError = close.isError && close.variables === planRun?.reviewId ? codeReviewError(close.error) : null;
  return (
    <>
      <ReviewStatusRow
        kind="plan"
        run={planRun}
        action={planAction}
        queryError={query.isError}
        closePending={close.isPending}
        closeError={planCloseError}
        onOpenReport={openReport}
        onOpenTerminal={openTerminal}
        onClose={handleClose}
      />
      <ReviewStatusRow
        kind="code"
        run={codeRun}
        action={codeAction}
        queryError={query.isError}
        closePending={close.isPending}
        closeError={codeCloseError}
        onOpenReport={openReport}
        onOpenTerminal={openTerminal}
        onClose={handleClose}
      />
    </>
  );
}
