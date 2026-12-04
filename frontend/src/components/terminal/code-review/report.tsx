import { useState } from "react";
import { useMemoizedFn } from "ahooks";
import { useCodeReviewDetail, useCodeReviews, codeReviewError } from "../../../features/terminal/queries/code-review";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { useTerminalPreviewStore } from "../../../features/terminal/preview/store";
import { getCodeReviewArtifact } from "../../../services/terminal/code-review";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import { Button } from "../../ui/button";
import { codeReviewStatus } from "./status";

function scopeDescription(scope?: string): string {
  if (scope === "plan") return "本轮范围：仅计划文档，未核验用户目标。";
  if (scope === "plan_and_goals") return "本轮范围：计划文档及用户目标。";
  if (scope === "code") return "本轮范围：仅代码，未核验用户目标。";
  if (scope === "code_and_goals") return "本轮范围：代码及用户目标。";
  return "旧报告未单独声明目标核验范围。";
}

export function CodeReviewReportView() {
  const { scope, apiBase, token } = useTerminalRuntime();
  const sessionId = useTerminalWorkspaceStore((state) => state.activeSessionId);
  const history = useCodeReviews(sessionId, false);
  const target = useTerminalPreviewStore((state) => state.codeReviewTarget);
  const query = useCodeReviewDetail(target?.scope === scope ? target.reviewId : null);
  const [artifactError, setArtifactError] = useState<string | null>(null);
  const download = useMemoizedFn(async (artifactId: string) => {
    if (!query.data?.report) return;
    try {
      const artifact = query.data.report.artifacts.find((item) => item.artifactId === artifactId)!;
      const blob = await getCodeReviewArtifact(apiBase, token, query.data.run.reviewId, artifactId);
      const url = URL.createObjectURL(blob); const link = document.createElement("a");
      link.href = url; link.download = artifact.path.split("/").at(-1) ?? artifactId; link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000); setArtifactError(null);
    } catch (error) { setArtifactError(codeReviewError(error)); }
  });
  const value = query.data;
  const report = value?.report;
  const isPlan = value?.run.kind === "plan";
  return <div className="h-full flex flex-col gap-4 overflow-y-auto p-4 text-sm text-foreground" data-testid="code-review-report">
    <h2 className="font-semibold">{isPlan ? "独立计划 Review" : "独立代码 Review"}</h2>
    {(history.data?.runs.length ?? 0) > 1 ? <details><summary>本终端最近的报告</summary>
      <div className="flex flex-col gap-1">{history.data!.runs.map((run) => <Button key={run.reviewId} variant="ghost" size="sm"
        onClick={() => useTerminalPreviewStore.getState().openCodeReview({ scope, reviewId: run.reviewId })}>
        {run.kind === "plan" ? "[计划]" : "[代码]"} {new Date(run.createdAt).toLocaleString()} · {codeReviewStatus(run)}
      </Button>)}</div>
    </details> : null}
    {query.error ? <p role="alert">{codeReviewError(query.error)}</p> : null}
    {!value ? <p>{query.isFetching ? "读取报告…" : "从来源终端选择一份报告"}</p> : <>
      <p>{codeReviewStatus(value.run)}</p>
      {isPlan && value.run.planFilePaths?.length ? (
        <p className="break-all font-mono text-xs text-muted-foreground">
          受审计划：{value.run.planFilePaths.join(", ")}
        </p>
      ) : null}
      <p>第 {value.run.round ?? 1} 轮审查{value.run.caseReportedRounds !== undefined ? `（本事项有效报告 ${value.run.caseReportedRounds} 轮）` : ""} · Reviewer：{value.run.reviewerProfileId ? `${value.run.reviewerProfileId} (${value.run.reviewerProvider ?? "codex"})` : (value.run.reviewerProvider ?? "codex")}</p>
      {value.run.caseStatus === "open" && value.run.autoRoundLimitReached ? (
        <p className="text-amber-600 dark:text-amber-300">
          本事项已达自动复审上限（最多 3 轮有效审查 / 5 次自动尝试）；如需继续可手动重新发起 Review 或关闭当前事项。
        </p>
      ) : null}
      {value.run.deliveryError ? <p className="text-muted-foreground">{value.run.deliveryError}</p> : null}
      <p className="break-all text-xs text-muted-foreground">{value.run.createdAt} · {value.snapshot?.fingerprint}</p>
      {value.run.stale ? (
        <p data-testid="review-stale-banner" className="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-200">
          {isPlan
            ? "计划文件在发审后已修改，旧报告仅对应发审时的冻结版本，不能作为当前新版本的通过结论。"
            : "审查期间代码或需求已变化，结论仅对应原冻结输入。"}
        </p>
      ) : null}
      {report ? <>
        <p>{scopeDescription(report.scope)}</p>
        <p className="whitespace-pre-wrap">{report.summary}</p>
        <p>{report.coverageComplete ? "已声明覆盖完整，仍需核对证据" : "覆盖存在缺口"} · {report.findings.length} 个问题</p>
        {report.findings.map((finding, index) => <article key={index} className="flex flex-col gap-1 rounded border border-border p-3">
          <h3>{finding.severity} · {finding.title}</h3>
          <p className="break-all text-xs text-muted-foreground">{finding.path}:{finding.lineStart}–{finding.lineEnd} · {finding.changeKind}/{finding.side} · {finding.basis}</p>
          <p className="whitespace-pre-wrap">{finding.impact}</p>
          {finding.evidenceRefs.map((id) => <Button key={id} variant="link" size="sm" onClick={() => void download(id)}>{id}</Button>)}
        </article>)}
        <h3>验证与目标核验</h3>
        {report.checks.map((check, index) => <div key={index} className="rounded border border-border p-2">
          <p>{check.description} · {check.status}</p><p className="text-xs text-muted-foreground">{check.environment}</p><p className="whitespace-pre-wrap">{check.observedResult}</p>
          {check.evidenceRefs.map((id) => <Button key={id} variant="link" size="sm" onClick={() => void download(id)}>{id}</Button>)}
        </div>)}
        {report.limitations.map((item, index) => <p key={index} className="whitespace-pre-wrap text-muted-foreground">{item}</p>)}
        <p>资源清理：{report.cleanup}</p>
        <details><summary>{isPlan ? "受审计划文件" : "受审文件"}（{report.reviewedChanges.length}）</summary>{report.reviewedChanges.map((entry) => <p key={`${entry.changeKind}:${entry.path}`} className="break-all">{entry.changeKind} · {entry.path}</p>)}</details>
      </> : <p>报告尚未完成。{value.snapshot?.omissions.join("；")}</p>}
      <p className="text-xs text-muted-foreground">
        {isPlan
          ? "计划 Review 将 P0/P1 阻断问题回传主 Agent，由主 Agent 定位并修复计划文档后发起复审闭环；未验证项保留在报告中。"
          : "Review 将已复现问题回传主 Agent，由主 Agent 按当前任务已有授权修复并验证；未验证项保留在报告中。"}
      </p>
    </>}
    {artifactError ? <p role="alert">{artifactError}</p> : null}
  </div>;
}
