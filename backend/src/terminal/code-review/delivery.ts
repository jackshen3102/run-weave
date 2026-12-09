import path from "node:path";
import {
  CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS,
  CODE_REVIEW_AUTO_MAX_TOTAL_ATTEMPTS,
  type CodeReviewFinding,
  type CodeReviewKind,
  type CodeReviewReport,
  type CreateCodeReviewRequest,
} from "@runweave/shared/terminal/code-review";
import { isRunweaveSystemUserPrompt } from "@runweave/shared/terminal/task";
import type { TerminalSessionManager } from "../manager/manager";
import { readTerminalConversation, resolveConversationTarget } from "../application/conversation";
import type { TerminalSessionCreationOptions } from "../application/create-session";
import { readCodexContext } from "../runtime/codex-context";
import { INPUT_ADMISSION_RUNTIME_ID, TerminalInputBusyError } from "../runtime/input-admission";
import { getTerminalSessionAgent } from "../state/terminal-state-service";
import {
  bindSourceReply,
  readSourceBinding,
  rebindPersistedSourceReply,
  SourceReplyBindError,
  writeToSourceConversation,
  type BoundSourceReply,
  type PersistedSourceReplyTarget,
} from "../source-reply/index";
import { summarizeCaseReviewBudget } from "./limits";
import { CodeReviewError, type CodeReviewStore, type ReviewRecord, type SourceBinding } from "./store";

export { readSourceBinding };

export interface ResolvedCodeReviewSourceThread {
  panelId: string | null;
  threadId: string | null;
  provider: string | null;
}

/** Resolve the live conversation thread currently active in the target terminal/panel. */
export function resolveCodeReviewSourceThread(
  manager: TerminalSessionManager,
  terminalId: string,
  panelId?: string | null,
): ResolvedCodeReviewSourceThread {
  const session = manager.getSession(terminalId);
  if (!session || session.status !== "running") {
    return { panelId: null, threadId: null, provider: null };
  }
  let panel = undefined as ReturnType<TerminalSessionManager["getPanel"]> | undefined;
  if (session.runtimeKind === "tmux") {
    const requestedPanelId =
      panelId && panelId !== "default"
        ? panelId
        : (manager.getPanelWorkspace(terminalId)?.activePanelId ?? null);
    const candidate = requestedPanelId ? manager.getPanel(requestedPanelId) : undefined;
    if (candidate && candidate.terminalSessionId === terminalId) {
      panel = candidate;
    } else if (!requestedPanelId) {
      const runningPanels = manager
        .listPanels(terminalId)
        .filter((item) => item.status === "running");
      if (runningPanels.length === 1) {
        panel = runningPanels[0];
      }
    }
  }
  const owner = panel ?? session;
  const resolvedPanelId = panel?.id ?? null;
  if (owner.status !== "running" || owner.terminalState?.state === "shell_idle") {
    return { panelId: resolvedPanelId, threadId: null, provider: null };
  }
  const agent = getTerminalSessionAgent(owner) ?? owner.terminalState?.agent ?? null;
  if (!agent) {
    return { panelId: resolvedPanelId, threadId: null, provider: null };
  }
  if (agent === "codex" && panel) {
    const observed = readCodexContext(panel);
    if (observed.managed) {
      const generation = manager.getPanelAgentOperationGeneration(terminalId, panel.id);
      if (
        !observed.context ||
        observed.context.closed ||
        (generation && observed.context.operationId !== generation.operationId)
      ) {
        return { panelId: resolvedPanelId, threadId: null, provider: "codex" };
      }
      return {
        panelId: resolvedPanelId,
        threadId: observed.context.primaryThreadId?.trim() || null,
        provider: "codex",
      };
    }
  }
  try {
    const resolved = resolveConversationTarget(manager, terminalId, panel?.id);
    if (resolved.target?.threadId && resolved.target.provider === agent) {
      return {
        panelId: resolved.target.panelId,
        threadId: resolved.target.threadId,
        provider: resolved.target.provider,
      };
    }
  } catch {
    // Provider mismatch or unavailable conversation resolves to no active thread.
  }
  return { panelId: resolvedPanelId, threadId: null, provider: agent };
}

export function resolveCodeReviewListTarget(
  manager: TerminalSessionManager,
  terminalId: string,
  panelId?: string | null,
) {
  try {
    const source = readSourceBinding(manager, terminalId);
    const sourceThread = resolveCodeReviewSourceThread(manager, terminalId, panelId);
    return {
      panelId: sourceThread.panelId,
      expectedTarget: {
        projectId: source.projectId,
        provider: sourceThread.provider,
        threadId: sourceThread.threadId,
      },
    };
  } catch {
    return null;
  }
}

export const DEFAULT_DELIVERY_BUSY_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_DELIVERY_DRAFT_GRACE_MS = 90_000;

export type CrossProcessUserSubmissionCheck =
  | "unchanged"
  | "user_submitted"
  | "unverifiable";

export interface DeliverCodeReviewTimeouts {
  busyTimeoutMs?: number;
  draftGraceMs?: number;
  nowMs?: number;
  /** Optional cross-process restart verifier checking whether a newer ordinary user prompt was submitted. */
  hasCrossProcessUserSubmission?: (
    target: PersistedSourceReplyTarget,
  ) => Promise<boolean | CrossProcessUserSubmissionCheck>;
}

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
export function bindOptionalDeliveryGuard(
  manager: TerminalSessionManager,
  options: TerminalSessionCreationOptions,
  source: SourceBinding,
  panelId: string | null | undefined,
  hasHumanControl: () => boolean,
): BoundSourceReply | undefined {
  const activePanelId =
    panelId && panelId !== "default"
      ? panelId
      : manager.getPanelWorkspace(source.terminalId)?.activePanelId;
  const locator =
    activePanelId && activePanelId !== "default"
      ? { panelId: activePanelId }
      : {};
  try {
    return bindSourceReply(manager, options, source, locator, hasHumanControl, {
      draftCheckMode: "post_bind_when_running",
    });
  } catch {
    return undefined;
  }
}

export const bindOptionalPlanDeliveryGuard = bindOptionalDeliveryGuard;

/** Rebind a persisted non-replyTo deliveryGuard after Backend restart only if the same thread/panel is still active. */
export function rebindPersistedDeliveryGuard(
  manager: TerminalSessionManager,
  options: TerminalSessionCreationOptions,
  source: SourceBinding,
  hasHumanControl: () => boolean,
): BoundSourceReply | undefined {
  const guard = source.deliveryGuard;
  if (!guard?.bound) return undefined;
  return rebindPersistedSourceReply(manager, options, source, guard, hasHumanControl, {
    draftCheckMode: "post_bind_when_running",
  });
}

/**
 * Rebind a persisted CLI (`replyTarget`) or Web (`deliveryGuard`) review reply
 * after Backend restart only if the exact terminal, panel, threadId, and provider still match.
 */
export function rebindPersistedReviewReply(
  manager: TerminalSessionManager,
  options: TerminalSessionCreationOptions,
  source: SourceBinding,
  hasHumanControl: () => boolean,
): BoundSourceReply | undefined {
  if (source.replyTarget) {
    return rebindPersistedSourceReply(manager, options, source, source.replyTarget, hasHumanControl, {
      draftCheckMode: "strict_current",
    });
  }
  return rebindPersistedDeliveryGuard(manager, options, source, hasHumanControl);
}
export type ReviewReply = ReturnType<typeof bindReviewReply>;

export function isBlockingReviewFinding(
  finding: Pick<CodeReviewFinding, "basis" | "severity">,
  reviewKind: CodeReviewKind = "code",
): boolean {
  if (reviewKind === "plan") {
    return finding.severity === "P0" || finding.severity === "P1";
  }
  if (finding.basis === "static") {
    return finding.severity === "P0";
  }
  return finding.basis === "runtime" && (finding.severity === "P0" || finding.severity === "P1");
}

function formatReviewFinding(finding: CodeReviewFinding): string {
  return `${finding.severity} ${finding.path}:${finding.lineStart}-${finding.lineEnd} (${finding.changeKind}/${finding.side}) ${finding.title}\n${finding.impact}`;
}

function formatPlanRereviewCommand(planFilePaths: readonly string[]): string {
  const planFlags = planFilePaths.map((filePath) => `--plan ${JSON.stringify(filePath)}`).join(" ");
  return `"\${RUNWEAVE_CLI_BIN:-rw}" terminal review start ${planFlags} --request-id <新UUID> --json`;
}

function formatCodeRereviewCommand(): string {
  return `"\${RUNWEAVE_CLI_BIN:-rw}" terminal review start --request-id <新UUID> --json`;
}

export async function checkCrossProcessUserSubmission(
  manager: TerminalSessionManager,
  options: TerminalSessionCreationOptions,
  terminalId: string,
  target: PersistedSourceReplyTarget,
): Promise<CrossProcessUserSubmissionCheck> {
  const baseline = target.baseline;
  if (!baseline?.lastUserMessageId && baseline?.userMessageCount == null) {
    return "unverifiable";
  }
  let conv;
  try {
    conv = await readTerminalConversation(
      manager,
      terminalId,
      {
        panelId: target.panelId && target.panelId !== "default" ? target.panelId : undefined,
        expectedThreadId: target.threadId,
      },
      AbortSignal.timeout(8_000),
      options.tmuxService,
    );
  } catch {
    return "unverifiable";
  }
  if (conv.availability !== "available") return "unverifiable";
  const ordinaryUsers = conv.turns
    .flatMap((turn) => turn.messages)
    .filter(
      (m) =>
        m.role === "user" &&
        !isRunweaveSystemUserPrompt(m.text) &&
        !m.text.startsWith("<hook_prompt") &&
        !m.text.startsWith("初始化任务终端。只回复 RW_TASK_READY_"),
    );
  if (baseline.lastUserMessageId) {
    const idx = ordinaryUsers.findIndex((m) => m.id === baseline.lastUserMessageId);
    if (idx >= 0) {
      return idx < ordinaryUsers.length - 1 ? "user_submitted" : "unchanged";
    }
    return ordinaryUsers.length > 0 ? "user_submitted" : "unverifiable";
  }
  if (baseline.userMessageCount != null) {
    if (conv.partial) return "unverifiable";
    return ordinaryUsers.length > baseline.userMessageCount ? "user_submitted" : "unchanged";
  }
  return "unverifiable";
}

export async function deliverCodeReview(store: CodeReviewStore, record: ReviewRecord, report: CodeReviewReport | null,
  manager: TerminalSessionManager, options: TerminalSessionCreationOptions, reply?: ReviewReply,
  timeouts?: DeliverCodeReviewTimeouts): Promise<void> {
  const { source, run } = record;
  const reviewKind: CodeReviewKind = run.kind ?? "code";
  const isPlan = reviewKind === "plan";
  // Older saved code reports may contain non-P0 static findings; deliver runtime findings + deterministic static P0 only.
  const findings = isPlan
    ? (report?.findings ?? [])
    : (report?.findings.filter((finding) => finding.basis === "runtime" || (finding.basis === "static" && finding.severity === "P0")) ?? []);
  const blockingFindings = findings.filter((finding) => isBlockingReviewFinding(finding, reviewKind));
  const advisoryFindings = findings.filter((finding) => !isBlockingReviewFinding(finding, reviewKind));
  if (!source.replyTarget && !blockingFindings.length) {
    run.delivery = "skipped"; run.deliveryError = null;
    await store.save(); return;
  }
  const session = manager.getSession(source.terminalId);
  if (!session) {
    run.delivery = "unavailable"; run.deliveryError = "原终端不存在，报告已保留";
    await store.save(); return;
  }
  let effectiveReply = reply;
  if (!effectiveReply && (source.replyTarget || source.deliveryGuard?.bound)) {
    effectiveReply = rebindPersistedReviewReply(manager, options, source, () => false);
  }
  const nowMs = timeouts?.nowMs ?? Date.now();
  const busyTimeoutMs = timeouts?.busyTimeoutMs ?? DEFAULT_DELIVERY_BUSY_TIMEOUT_MS;
  const draftGraceMs = timeouts?.draftGraceMs ?? DEFAULT_DELIVERY_DRAFT_GRACE_MS;

  const handleDeferral = async (kind: "busy" | "draft_active"): Promise<void> => {
    if (kind === "busy") {
      record.delivery.firstDraftDeferredAt = null;
      if (!record.delivery.firstDeferredAt) {
        record.delivery.firstDeferredAt = new Date(nowMs).toISOString();
        await store.save();
        return;
      }
      const elapsed = nowMs - Date.parse(record.delivery.firstDeferredAt);
      if (Number.isFinite(elapsed) && elapsed >= busyTimeoutMs) {
        run.delivery = "unavailable";
        run.deliveryError = "来源会话长时间忙碌超过自动回传等待上限，结果已保存在 Review 记录中";
        await store.save();
      }
      return;
    }
    if (!record.delivery.firstDraftDeferredAt) {
      record.delivery.firstDraftDeferredAt = new Date(nowMs).toISOString();
      await store.save();
      return;
    }
    const elapsed = nowMs - Date.parse(record.delivery.firstDraftDeferredAt);
    if (Number.isFinite(elapsed) && elapsed >= draftGraceMs) {
      run.delivery = "target_changed";
      run.deliveryError = "来源终端存在未提交人工输入且已超过等待窗口，结果可在 Review 记录中查看";
      await store.save();
    }
  };

  const status = effectiveReply?.status();
  if (source.replyTarget && status !== "ready") {
    if (status === "busy" || status === "draft_active") {
      await handleDeferral(status);
      return;
    }
    run.delivery = !effectiveReply ? "unavailable" : "target_changed";
    run.deliveryError = status === "human" ? "来源终端输入或控制权已变化，结果可在 Review 记录中查看"
      : "无法确认原 Agent 会话仍可安全回传，结果可在 Review 记录中查看";
    await store.save(); return;
  }
  if (!source.replyTarget && blockingFindings.length > 0) {
    const kindLabel = isPlan ? "计划" : "代码";
    if (!source.deliveryGuard?.bound) {
      run.delivery = "unavailable";
      run.deliveryError = `发起${kindLabel} Review 时来源终端无运行中的 Agent 会话，问题保留在 Review 报告中`;
      await store.save(); return;
    }
    if (status !== "ready") {
      if (status === "busy" || status === "draft_active") {
        await handleDeferral(status);
        return;
      }
      run.delivery = !effectiveReply ? "unavailable" : "target_changed";
      run.deliveryError = status === "human"
        ? "来源终端输入或控制权已变化，结果可在 Review 记录中查看"
        : `来源会话已变化，未向新会话写入${kindLabel}修复反馈，结果可在 Review 记录中查看`;
      await store.save(); return;
    }
  }
  const persistedTarget: PersistedSourceReplyTarget | undefined =
    source.replyTarget ?? (source.deliveryGuard?.bound ? source.deliveryGuard : undefined);
  const crossProcessBaseline = persistedTarget?.baseline;
  if (
    persistedTarget &&
    crossProcessBaseline &&
    crossProcessBaseline.runtimeId !== INPUT_ADMISSION_RUNTIME_ID
  ) {
    if (!crossProcessBaseline.lastUserMessageId && crossProcessBaseline.userMessageCount == null) {
      run.delivery = "unavailable";
      run.deliveryError = "Backend 重启前未记录来源消息基线，无法确认是否已有新用户输入，结果可在 Review 记录中查看";
      await store.save();
      return;
    }
    const checker =
      timeouts?.hasCrossProcessUserSubmission ??
      ((target: PersistedSourceReplyTarget) =>
        checkCrossProcessUserSubmission(manager, options, source.terminalId, target));
    let verdict: CrossProcessUserSubmissionCheck;
    try {
      const raw = await checker(persistedTarget);
      verdict =
        raw === true
          ? "user_submitted"
          : raw === false
            ? "unchanged"
            : raw;
    } catch {
      verdict = "unverifiable";
    }
    if (verdict === "user_submitted") {
      run.delivery = "target_changed";
      run.deliveryError = "来源终端输入或控制权已变化，结果可在 Review 记录中查看";
      await store.save();
      return;
    }
    if (verdict === "unverifiable") {
      run.deliveryError = "Backend 重启后暂无法核验来源会话历史，未自动写入反馈，结果可在 Review 记录中查看";
      await handleDeferral("busy");
      return;
    }
  }
  record.delivery.firstDeferredAt = null;
  record.delivery.firstDraftDeferredAt = null;
  let release: (() => Promise<void>) | undefined;
  try { release = effectiveReply?.acquire(); }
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
      const planFilePaths = run.planFilePaths ?? [];
      const planCommand = formatPlanRereviewCommand(planFilePaths);
      const codeCommand = formatCodeRereviewCommand();
      const remainingAutoRounds = Math.max(0, CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS - budget.reportedRounds);
      const header = isPlan
        ? `[runweave-code-review-feedback:${run.reviewId}]\n计划 Review 反馈 · ${run.reviewId} · 第${run.round}轮${roundBudgetTag}${run.stale ? "（计划文件已变化，仅对应原冻结版本，旧报告不能作为当前版本通过）" : ""}${planFilePaths.length ? `\n受审计划：${planFilePaths.join(", ")}` : ""}`
        : `[runweave-code-review-feedback:${run.reviewId}]\nReview 反馈 · ${run.reviewId} · 第${run.round}轮${roundBudgetTag}${run.stale ? "（代码或需求已变化，仅对应原冻结输入）" : ""}`;
      const reportPath = path.join(store.saved(run.reviewId), "report.json");
      const entry = report ? `完整报告与证据引用：${JSON.stringify(reportPath)}` : `运行记录：rw terminal review show ${run.reviewId} --json`;
      let text: string;
      if (blockingFindings.length) {
        const advisoryNote = advisoryFindings.length
          ? `（另有 ${advisoryFindings.length} 项 P2/P3 非阻断建议保留在完整报告中，不阻断，无需自动修复或复审。）`
          : "";
        const actionGuidance = budget.autoLimitReached
          ? isPlan
            ? `本计划审查事项已达自动 Review 上限（有效审查 ${budget.reportedRounds}/${CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS} 轮，累计尝试 ${budget.totalAttempts}/${CODE_REVIEW_AUTO_MAX_TOTAL_ATTEMPTS} 次），Backend 将拒绝继续自动复审。请勿再次调用 rw terminal review start，也不要在未获用户确认的情况下继续循环修改；请直接向用户简要汇总已完成的计划修订及上述未决 P0/P1 问题，由用户决定是否继续修改或手动重新发起计划 Review。`
            : `本审查事项已达自动 Review 上限（有效审查 ${budget.reportedRounds}/${CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS} 轮，累计尝试 ${budget.totalAttempts}/${CODE_REVIEW_AUTO_MAX_TOTAL_ATTEMPTS} 次），Backend 将拒绝继续自动复审。请勿再次调用 rw terminal review start，也不要在未获用户确认的情况下继续循环改动；请直接向用户简要汇总已完成的修复、验证结果及上述未决 P0/P1 问题，由用户决定是否继续修改或在桌面/手机端手动重新发起 Review。`
          : isPlan
            ? `请按当前任务已有授权对照上述 P0/P1 计划审查问题，定位计划文档与仓库真实实现中的矛盾或遗漏并直接修复计划文件，不要仅确认收到，也无需再次索取修复授权；P2/P3 建议无需自动修改或触发复审。修复计划后请执行 \`${planCommand}\` 发起下一轮计划复审完成闭环，拿到 \`resultDelivery: "source_conversation"\` 后立即结束当前轮等待自动回传（禁止调用 \`wait\` 或轮询 \`show\`）；本事项剩余自动复审机会：${remainingAutoRounds} 次（自动闭环最多 ${CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS} 轮有效审查）。用户最新的只读、等待确认、停止或人工接管限制优先。`
            : `请按当前任务已有授权核对、修复并验证上述 P0/P1 阻断 Bug，不要仅确认收到，也无需再次索取修复授权；P2/P3 建议无需自动修复或触发复审。修复并完成验证后（提交 commit 之前），请执行 \`${codeCommand}\` 发起下一轮代码复审完成闭环，拿到 \`resultDelivery: "source_conversation"\` 后立即结束当前轮等待自动回传（禁止调用 \`wait\` 或轮询 \`show\`）；本事项剩余自动复审机会：${remainingAutoRounds} 次（自动闭环最多 ${CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS} 轮有效审查）。用户最新的只读、等待确认、停止或人工接管限制优先。`;
        const footer = `${entry}${advisoryNote ? `\n${advisoryNote}` : ""}\n${actionGuidance}`;
        text = [header, ...blockingFindings.map(formatReviewFinding), footer].join("\n\n");
        if (Buffer.byteLength(text) > 48_000) {
          text = `${header}\n发现 P0/P1 阻断${isPlan ? "计划问题" : "Bug"} ${blockingFindings.length} 项，问题内容超过输入预算，请读取完整报告中的 findings 及其证据。\n${footer}`;
        }
      } else if (isPlan && run.stale) {
        const outcome = `计划文件在发审后已修改，原冻结版本未发现 P0/P1 阻断问题，但旧报告不能作为当前新版本的通过结论。`;
        const advisoryPart = advisoryFindings.length ? `\n（原冻结版本附有 ${advisoryFindings.length} 项 P2/P3 非阻断建议，详见报告。）` : "";
        const rereadHint = budget.autoLimitReached
          ? `本事项已达自动复审上限，请向用户说明当前状态并由用户决定是否手动重新发起计划 Review。`
          : `如需对当前新版本计划重新审查，可执行 \`${planCommand}\`，或先向用户说明当前状态。`;
        text = `${header}\n${outcome}${advisoryPart}\n${entry}\n${rereadHint}`;
      } else if (advisoryFindings.length) {
        const outcome = run.phase === "completed"
          ? isPlan
            ? `本轮计划审查通过，未发现 P0/P1 阻断问题（仅发现 ${advisoryFindings.length} 项 P2/P3 非阻断建议）。${run.scope === "plan" ? "本轮范围仅限计划文档。" : ""}`
            : `本轮审查通过，未发现 P0/P1 阻断 Bug（仅发现 ${advisoryFindings.length} 项 P2/P3 非阻断建议）。${run.scope === "code" ? "本轮范围仅限代码。" : ""}`
          : `${run.phase === "cancelled" ? "审查已中断" : report ? "验收阻塞" : "审查运行失败"}。${run.error?.message ?? "请查看本轮记录。"}（未发现 P0/P1 阻断问题，仅附 ${advisoryFindings.length} 项 P2/P3 建议。）`;
        const footer = `${entry}\n请向用户简要报告本轮结果与上述 P2/P3 建议；除非用户明确要求，不要自动修改${isPlan ? "计划" : "代码"}，也不要再次发起 Review。`;
        text = [header, outcome, ...advisoryFindings.map(formatReviewFinding), footer].join("\n\n");
        if (Buffer.byteLength(text) > 48_000) text = `${header}\n${outcome}\n建议内容超过输入预算，请按需查阅完整报告中的 P2/P3 findings。\n${footer}`;
      } else {
        const outcome = run.phase === "completed"
          ? isPlan
            ? `本轮计划审查通过，未发现 P0/P1 阻断问题。${run.scope === "plan" ? "本轮范围仅限计划文档。" : ""}`
            : `本轮审查通过，未发现已复现 Bug。${run.scope === "code" ? "本轮范围仅限代码。" : ""}`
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
        reply: effectiveReply,
      });
      if (result.outcome === "aborted_before_write") {
        if (result.reason === "busy" || result.reason === "draft_active") {
          record.delivery.attemptedAt = null;
          run.delivery = "pending";
          run.deliveryError = null;
        } else {
          run.delivery = "target_changed"; run.deliveryError = "回传前原会话状态已变化，结果可在 Review 记录中查看";
        }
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
