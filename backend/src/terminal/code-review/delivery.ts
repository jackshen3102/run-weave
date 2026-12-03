import path from "node:path";
import {
  CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS,
  CODE_REVIEW_AUTO_MAX_TOTAL_ATTEMPTS,
  type CodeReviewFinding,
  type CodeReviewReport,
  type CreateCodeReviewRequest,
} from "@runweave/shared/terminal/code-review";
import type { TerminalSessionManager } from "../manager/manager";
import type { TerminalSessionCreationOptions } from "../application/create-session";
import { TerminalInputBusyError } from "../runtime/input-admission";
import {
  bindSourceReply,
  readSourceBinding,
  SourceReplyBindError,
  writeToSourceConversation,
  type BoundSourceReply,
} from "../source-reply/index";
import { summarizeCaseReviewBudget } from "./limits";
import { CodeReviewError, type CodeReviewStore, type ReviewRecord, type SourceBinding } from "./store";

export { readSourceBinding };

export function bindReviewReply(
  manager: TerminalSessionManager,
  options: TerminalSessionCreationOptions,
  source: SourceBinding,
  locator: NonNullable<CreateCodeReviewRequest["replyTo"]>,
  hasHumanControl: () => boolean,
): BoundSourceReply {
  try {
    return bindSourceReply(manager, options, source, locator, hasHumanControl, {
      draftCheckMode: "strict_current",
    });
  } catch (error) {
    if (error instanceof SourceReplyBindError) {
      const message =
        error.code === "source_subthread_unsupported"
          ? "请从 Codex 原主会话发起 Review"
          : error.message;
      throw new CodeReviewError(error.status, "review_source_unavailable", message);
    }
    throw error;
  }
}
export type ReviewReply = ReturnType<typeof bindReviewReply>;

export function isBlockingReviewFinding(finding: Pick<CodeReviewFinding, "basis" | "severity">): boolean {
  return finding.basis === "runtime" && (finding.severity === "P0" || finding.severity === "P1");
}

function formatReviewFinding(finding: CodeReviewFinding): string {
  return `${finding.severity} ${finding.path}:${finding.lineStart}-${finding.lineEnd} (${finding.changeKind}/${finding.side}) ${finding.title}\n${finding.impact}`;
}

export async function deliverCodeReview(store: CodeReviewStore, record: ReviewRecord, report: CodeReviewReport | null,
  manager: TerminalSessionManager, options: TerminalSessionCreationOptions, reply?: ReviewReply): Promise<void> {
  const { source, run } = record;
  // Older saved reports may contain static findings; never deliver those as bugs.
  const findings = report?.findings.filter((finding) => finding.basis === "runtime") ?? [];
  const blockingFindings = findings.filter(isBlockingReviewFinding);
  const advisoryFindings = findings.filter((finding) => !isBlockingReviewFinding(finding));
  if (!source.replyTarget && !blockingFindings.length) {
    run.delivery = "skipped"; run.deliveryError = null;
    await store.save(); return;
  }
  const session = manager.getSession(source.terminalId);
  if (!session) {
    run.delivery = "unavailable"; run.deliveryError = "原终端不存在，报告已保留";
    await store.save(); return;
  }
  const status = reply?.status();
  if (source.replyTarget && status !== "ready") {
    if (status === "busy") return;
    run.delivery = !reply ? "unavailable" : "target_changed";
    run.deliveryError = status === "human" ? "来源终端输入或控制权已变化，结果可在 Review 记录中查看"
      : "无法确认原 Agent 会话仍可安全回传，结果可在 Review 记录中查看";
    await store.save(); return;
  }
  let release: (() => Promise<void>) | undefined;
  try { release = reply?.acquire(); }
  catch (error) { if (error instanceof TerminalInputBusyError) return; throw error; }
  try {
    store.assertWritable();
    record.delivery.attemptedAt = new Date().toISOString();
    run.delivery = "writing";
    await store.save();
    try {
      const budget = summarizeCaseReviewBudget(store.records.values(), run.caseId);
      const roundBudgetTag = report
        ? `（有效审查 ${budget.reportedRounds}/${CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS}）`
        : `（累计尝试 ${budget.totalAttempts}/${CODE_REVIEW_AUTO_MAX_TOTAL_ATTEMPTS}）`;
      const header = `[runweave-code-review-feedback:${run.reviewId}]\nReview 反馈 · ${run.reviewId} · 第${run.round}轮${roundBudgetTag}${run.stale ? "（代码或需求已变化，仅对应原冻结输入）" : ""}`;
      const reportPath = path.join(store.saved(run.reviewId), "report.json");
      const entry = report ? `完整报告与证据引用：${JSON.stringify(reportPath)}` : `运行记录：rw terminal review show ${run.reviewId} --json`;
      let text: string;
      if (blockingFindings.length) {
        const advisoryNote = advisoryFindings.length
          ? `（另有 ${advisoryFindings.length} 项 P2/P3 非阻断建议保留在完整报告中，不阻断，无需自动修复或复审。）`
          : "";
        const actionGuidance = budget.autoLimitReached
          ? `本审查事项已达自动 Review 上限（有效审查 ${budget.reportedRounds}/${CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS} 轮，累计尝试 ${budget.totalAttempts}/${CODE_REVIEW_AUTO_MAX_TOTAL_ATTEMPTS} 次），Backend 将拒绝继续自动复审。请勿再次调用 rw terminal review start，也不要在未获用户确认的情况下继续循环改动；请直接向用户简要汇总已完成的修复、验证结果及上述未决 P0/P1 问题，由用户决定是否继续修改或在桌面/手机端手动重新发起 Review。`
          : `请按当前任务已有授权核对、修复并验证上述 P0/P1 阻断 Bug，不要仅确认收到，也无需再次索取修复授权；P2/P3 建议无需自动修复或触发复审。本事项剩余自动复审机会：${Math.max(0, CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS - budget.reportedRounds)} 次（自动闭环最多 ${CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS} 轮有效审查）。用户最新的只读、等待确认、停止或人工接管限制优先。`;
        const footer = `${entry}${advisoryNote ? `\n${advisoryNote}` : ""}\n${actionGuidance}`;
        text = [header, ...blockingFindings.map(formatReviewFinding), footer].join("\n\n");
        if (Buffer.byteLength(text) > 48_000) text = `${header}\n已复现 P0/P1 阻断 Bug ${blockingFindings.length} 项，问题内容超过输入预算，请读取完整报告中的 findings 及其证据。\n${footer}`;
      } else if (advisoryFindings.length) {
        const outcome = run.phase === "completed"
          ? `本轮审查通过，未发现 P0/P1 阻断 Bug（仅发现 ${advisoryFindings.length} 项 P2/P3 非阻断建议）。${run.scope === "code" ? "本轮范围仅限代码。" : ""}`
          : `${run.phase === "cancelled" ? "审查已中断" : report ? "验收阻塞" : "审查运行失败"}。${run.error?.message ?? "请查看本轮记录。"}（未发现 P0/P1 阻断 Bug，仅附 ${advisoryFindings.length} 项 P2/P3 建议。）`;
        const footer = `${entry}\n请向用户简要报告本轮结果与上述 P2/P3 建议；除非用户明确要求，不要自动修改代码，也不要再次发起 Review。`;
        text = [header, outcome, ...advisoryFindings.map(formatReviewFinding), footer].join("\n\n");
        if (Buffer.byteLength(text) > 48_000) text = `${header}\n${outcome}\n建议内容超过输入预算，请按需查阅完整报告中的 P2/P3 findings。\n${footer}`;
      } else {
        const outcome = run.phase === "completed" ? `本轮审查通过，未发现已复现 Bug。${run.scope === "code" ? "本轮范围仅限代码。" : ""}`
          : `${run.phase === "cancelled" ? "审查已中断" : report ? "验收阻塞" : "审查运行失败"}。${run.error?.message ?? "请查看本轮记录。"}`;
        const retryLimitNote = !report && budget.attemptLimitReached
          ? `\n本审查事项已达自动尝试上限（${budget.totalAttempts}/${CODE_REVIEW_AUTO_MAX_TOTAL_ATTEMPTS} 次），请勿继续自动调用 rw terminal review start。`
          : "";
        text = `${header}\n${outcome}\n${entry}${retryLimitNote}\n请向用户简要报告本轮结果。`;
      }
      const result = await writeToSourceConversation({
        manager,
        options,
        session,
        text,
        deliveryId: record.delivery.deliveryId,
        reply,
      });
      if (result.outcome === "aborted_before_write") {
        run.delivery = "target_changed"; run.deliveryError = "回传前原会话状态已变化，结果可在 Review 记录中查看";
      } else {
        run.delivery = "written"; run.deliveryError = null;
      }
    } catch {
      run.delivery = "unknown";
      run.deliveryError = "回传结果不确定，不自动重复注入；请查看报告";
    }
    await store.save();
  } finally { await release?.(); }
}
