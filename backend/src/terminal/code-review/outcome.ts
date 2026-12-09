import { chmod } from "node:fs/promises";
import path from "node:path";
import {
  deriveCodeReviewBlockKind,
  type CodeReviewKind,
  type CodeReviewReport,
  type CodeReviewSnapshot,
} from "@runweave/shared/terminal/code-review";
import type { TerminalSessionCreationOptions } from "../application/create-session";
import { deleteTerminalSession } from "../application/delete-session";
import type { TerminalSessionManager } from "../manager/manager";
import type { TerminalTaskService } from "../tasks/service";
import { isBlockingReviewFinding } from "./delivery";
import { prepareReviewerLaunch } from "./hooks";
import { syncCaseReviewBudgetFields } from "./limits";
import { capturePlanReviewSnapshot, computeCurrentPlanFingerprint } from "./plan-snapshot";
import { readReviewRequirements } from "./requirements";
import { captureReviewSnapshot, reviewDigest } from "./snapshot";
import {
  atomicJson,
  CodeReviewError,
  resetReviewPhaseClock,
  REVIEW_REPORT_FILENAME,
  type CodeReviewStore,
  type ReviewRecord,
  type ReviewRequirements,
} from "./store";

const MAX_REPORT_REPAIR_ATTEMPTS = 1;

/**
 * When a live supervisor-controlled Reviewer writes a structurally invalid report.json (422 report_invalid),
 * allow 1 targeted repair turn on the same Reviewer thread instead of discarding the entire review run.
 */
export async function tryRepairInvalidReport(params: {
  error: unknown;
  store: CodeReviewStore;
  tasks: TerminalTaskService;
  record: ReviewRecord;
  task: { taskId: string; revision: number; control: string };
  now?: () => number;
}): Promise<boolean> {
  const { error, store, tasks, record, task, now } = params;
  if (
    !(error instanceof CodeReviewError) ||
    error.status !== 422 ||
    error.code !== "report_invalid" ||
    task.control !== "supervisor" ||
    (record.repairAttempts ?? 0) >= MAX_REPORT_REPAIR_ATTEMPTS
  ) {
    return false;
  }
  const attempt = (record.repairAttempts ?? 0) + 1;
  const repairDispatchId = `review:${record.run.reviewId}:repair-${attempt}`;
  const reportPath = path.join(store.output(record.run.reviewId), REVIEW_REPORT_FILENAME);
  record.repairAttempts = attempt;
  record.dispatchId = repairDispatchId;
  record.reportSource = "file";
  resetReviewPhaseClock(record, (now ?? Date.now)());
  await store.save();
  const repairPrompt = [
    `[runweave-review-report-repair:${record.run.reviewId}:attempt-${attempt}]`,
    `你刚才提交的 Review 报告未通过结构校验（422 report_invalid）：${error.message}`,
    `请直接修正 JSON 报告文件 ${JSON.stringify(reportPath)}（先写同目录临时文件再原子重命名覆盖正式文件）。`,
    `要求：`,
    `1. 仅修正导致上述校验失败的结构、字段、行号、fingerprint 或 evidenceRefs/artifacts 登记问题，无需重复执行已完成且证据齐全的验证；`,
    `2. 确认所有 finding 的 evidenceRefs 均在 artifacts 登记且被至少一条同版指纹（beforeFingerprint 与 afterFingerprint 均等于本轮快照指纹）的已执行 check 引用；`,
    `3. 修正写入完成后，用简短文字回复“已修正报告并重新提交”。`,
  ].join("\n");
  await tasks.send(task.taskId, {
    expectedRevision: task.revision,
    dispatchId: repairDispatchId,
    delivery: "when_idle",
    text: repairPrompt,
  });
  return true;
}

export async function launchOrReuseReviewer(params: {
  store: CodeReviewStore;
  manager: TerminalSessionManager;
  tasks: TerminalTaskService;
  record: ReviewRecord;
  kind: CodeReviewKind;
  touch: (record: ReviewRecord) => Promise<void>;
  now?: () => number;
}): Promise<void> {
  const { store, manager, tasks, record, kind, touch, now } = params;
  const { run } = record;
  const id = run.reviewId;
  const previous = record.reuseFromReviewId ? store.records.get(record.reuseFromReviewId) : undefined;
  if (previous) {
    const candidate = await tasks.observe(previous.reviewerTaskId).catch(() => null);
    if (
      candidate?.availability === "available" &&
      candidate.task.phase === "ready" &&
      candidate.task.control === "supervisor" &&
      candidate.task.provider === (run.reviewerProvider ?? "codex") &&
      (candidate.task.profileId ?? null) === (run.reviewerProfileId ?? null) &&
      (candidate.task.model ?? null) === (record.reviewerModel ?? null) &&
      (candidate.task.reasoningEffort ?? null) === (record.reviewerReasoningEffort ?? null) &&
      candidate.task.threadId === previous.reviewerThreadId &&
      candidate.task.terminalSessionId === previous.run.reviewerTerminalId &&
      candidate.terminalState?.state === "agent_idle"
    ) {
      record.reviewerTaskId = previous.reviewerTaskId;
      record.reviewerThreadId = previous.reviewerThreadId;
      run.reviewerTerminalId = previous.run.reviewerTerminalId;
      run.reviewerPanelId = previous.run.reviewerPanelId;
    }
    delete record.reuseFromReviewId;
  }
  if (record.reviewerThreadId) {
    run.phase = "starting";
    resetReviewPhaseClock(record, (now ?? Date.now)());
    await touch(record);
    return;
  }
  if (record.recovered) {
    throw new CodeReviewError(409, "restart_requires_human", "已有终端仅恢复观察，不自动重启 Reviewer");
  }
  const reviewerProvider = run.reviewerProvider ?? "codex";
  const launch = await prepareReviewerLaunch({
    cwd: record.source.rootPath,
    provider: reviewerProvider,
    model: record.reviewerModel ?? null,
    reasoningEffort: record.reviewerReasoningEffort ?? null,
  });
  const usePty = process.platform === "win32";
  const task = await tasks.create(
    {
      taskId: record.reviewerTaskId,
      projectId: record.source.projectId,
      cwd: record.source.rootPath,
      goal: kind === "plan" ? `Independent plan review ${id}` : `Independent code review ${id}`,
      sourceTerminalSessionId: record.source.terminalId,
      provider: reviewerProvider,
      ...(run.reviewerProfileId ? { profileId: run.reviewerProfileId } : {}),
      ...(record.reviewerModel ? { model: record.reviewerModel } : {}),
      ...(record.reviewerReasoningEffort ? { reasoningEffort: record.reviewerReasoningEffort } : {}),
    },
    usePty ? launch : undefined,
    {
      type: "terminal",
      terminalSessionId: record.source.terminalId,
      relation: "code-review",
    },
    record.trajectoryId || record.parentSpanId
      ? {
          trajectoryId: record.trajectoryId ?? record.run.trajectoryId,
          parentSpanId: record.parentSpanId ?? record.run.parentSpanId,
        }
      : undefined,
  );
  run.reviewerTerminalId = task.terminalSessionId;
  run.reviewerPanelId = task.panelId;
  run.phase = "starting";
  resetReviewPhaseClock(record, (now ?? Date.now)());
  await touch(record);
  if (task.terminalSessionId) {
    await manager.updateSessionAlias(
      task.terminalSessionId,
      kind === "plan" ? `Plan Review · ${id.slice(0, 8)}` : `Review · ${id.slice(0, 8)}`,
    );
  }
  if (task.phase === "unavailable") {
    throw new CodeReviewError(503, "reviewer_unavailable", "无法创建可用的 Reviewer 终端");
  }
  if (task.phase !== (usePty ? "starting" : "created") || task.control !== "supervisor") {
    throw new CodeReviewError(409, "restart_requires_human", "已有终端仅恢复观察，不自动重启 Reviewer");
  }
  if (!usePty) {
    await tasks.start(record.reviewerTaskId, { expectedRevision: task.revision }, launch);
  }
}

export async function handleReviewerTimeout(
  record: ReviewRecord,
  task: { control: string; terminalSessionId?: string | null },
  manager: TerminalSessionManager,
  options: TerminalSessionCreationOptions,
  timeoutKind: "active_budget" | "max_wall_clock" = "active_budget",
): Promise<never> {
  const detail =
    timeoutKind === "max_wall_clock"
      ? "达到 24 小时绝对墙钟上限"
      : "活跃评审耗时超出预算";
  if (task.control === "human") {
    throw new CodeReviewError(
      409,
      "review_timeout",
      `自动推进已超时（${detail}），Reviewer 已由人工接管，保留评审终端`,
    );
  }
  if (task.terminalSessionId) {
    try {
      await deleteTerminalSession(task.terminalSessionId, {
        terminalSessionManager: manager,
        runtimeRegistry: options.runtimeRegistry,
        tmuxOutputWatcher: options.tmuxOutputWatcher,
        tmuxService: options.tmuxService,
      });
    } catch {
      // Best-effort cleanup; still mark timeout blocked and prevent stale reuse.
    }
  }
  record.reviewerThreadId = null;
  throw new CodeReviewError(
    409,
    "review_timeout",
    `自动推进已超时（${detail}），已自动停止超时 Reviewer 终端并保留已有证据`,
  );
}

export async function finalizeReviewOutcome(params: {
  store: CodeReviewStore;
  manager: TerminalSessionManager;
  options: TerminalSessionCreationOptions;
  record: ReviewRecord;
  kind: CodeReviewKind;
  snapshot: CodeReviewSnapshot;
  requirements: ReviewRequirements | null;
  report: CodeReviewReport;
}): Promise<void> {
  const { store, manager, options, record, kind, snapshot, requirements, report } = params;
  const { run } = record;
  const id = run.reviewId;

  if (kind === "plan") {
    const currentFingerprint = await computeCurrentPlanFingerprint(
      record.source.rootPath,
      run.planFilePaths ?? snapshot.entries.map((entry) => entry.path),
    );
    run.stale = currentFingerprint !== snapshot.fingerprint;
  } else {
    try {
      run.stale =
        (await captureReviewSnapshot(record.source.projectId, record.source.rootPath))
          .fingerprint !== snapshot.fingerprint;
    } catch {
      run.stale = true;
    }
  }
  if (requirements && (report.scope === "code_and_goals" || report.scope === "plan_and_goals")) {
    const reqTarget =
      record.source.replyTarget ??
      (record.source.deliveryGuard?.bound ? record.source.deliveryGuard : undefined);
    const current = await readReviewRequirements(
      manager,
      options,
      record.source.terminalId,
      record.source.rootPath,
      reqTarget,
    );
    run.stale ||= current.digest !== requirements.digest;
  }

  run.reportId = id;
  run.scope = report.scope;
  run.summary = report.summary;
  run.findingCount = report.findings.length;

  const hasBlockingFindings = report.findings.some((finding) =>
    isBlockingReviewFinding(finding, kind),
  );
  const unverified = !hasBlockingFindings && !report.coverageComplete;
  const staleCannotPass = kind === "plan" && run.stale && !hasBlockingFindings && !unverified;
  run.phase = unverified ? "blocked" : "completed";
  run.delivery = record.source.replyTarget || hasBlockingFindings ? "pending" : "skipped";

  const goalFailed = report.checks.some(
    (check) => check.description.startsWith("目标核验：") && check.status === "failed",
  );
  run.error = unverified
    ? goalFailed
      ? { code: "review_goal_failed", message: "目标核验发现未达成项，请查看报告中的实际结果与证据" }
      : { code: "review_incomplete", message: "验收阻塞：存在覆盖或复现缺口" }
    : staleCannotPass
      ? {
          code: "review_stale",
          message: "计划在审查期间已修改，旧报告仅对应发审时版本，不能作为当前版本通过",
        }
      : null;

  const blockKind = deriveCodeReviewBlockKind(run);
  if (blockKind) run.blockKind = blockKind;
  else delete run.blockKind;

  for (const item of store.records.values()) {
    if (item.run.caseId === run.caseId) {
      item.run.caseStatus =
        !hasBlockingFindings && !unverified && !run.stale ? "passed" : "open";
    }
  }
  syncCaseReviewBudgetFields(store.records.values(), run.caseId);
  record.delivery.reportHash = reviewDigest(report);
}

export async function prepareReviewInputs(params: {
  store: CodeReviewStore;
  manager: TerminalSessionManager;
  tasks: TerminalTaskService;
  options: TerminalSessionCreationOptions;
  record: ReviewRecord;
  kind: CodeReviewKind;
  touch: (record: ReviewRecord) => Promise<void>;
}): Promise<void> {
  const { store, manager, tasks, options, record, kind, touch } = params;
  const { run } = record;
  const id = run.reviewId;
  if (!record.snapshotId && tasks.hasActiveDeliverToSourceChildTasks(record.source.terminalId)) {
    throw new CodeReviewError(
      409,
      "active_child_tasks",
      "当前终端存在运行中或待收口的自动回传子任务，请等待子任务完成后再发起 Review",
    );
  }
  await store.prepare(id);
  const snapshot = record.snapshotId
    ? await store.snapshot(id)
    : kind === "plan"
      ? await capturePlanReviewSnapshot(record.source.rootPath, run.planFilePaths ?? [])
      : await captureReviewSnapshot(record.source.projectId, record.source.rootPath);
  if (!record.snapshotId) {
    if (!snapshot.entries.length) {
      throw new CodeReviewError(
        409,
        "no_changes",
        kind === "plan" ? "未选中可审查的计划文件" : "当前工作区没有待审查的改动",
      );
    }
    const reqTarget = record.source.replyTarget ?? (record.source.deliveryGuard?.bound ? record.source.deliveryGuard : undefined);
    const requirements = await readReviewRequirements(manager, options, record.source.terminalId, record.source.rootPath, reqTarget, undefined, store.input(id));
    if (requirements.availability === "available" && requirements.messages.length > 0 && reqTarget?.baseline) {
      reqTarget.baseline.lastUserMessageId = requirements.messages.at(-1)!.id;
      reqTarget.baseline.userMessageCount = requirements.totalUserMessages ?? requirements.messages.length;
    }
    await atomicJson(path.join(store.input(id), "requirements.json"), requirements);
    await chmod(path.join(store.input(id), "requirements.json"), 0o400);
    await atomicJson(path.join(store.input(id), "snapshot.json"), snapshot);
    await chmod(path.join(store.input(id), "snapshot.json"), 0o400);
    record.snapshotId = snapshot.snapshotId;
    record.snapshotFingerprint = snapshot.fingerprint;
    await touch(record);
  } else if (kind === "plan" && !(await store.requirements(id))) {
    const frozenPlans = new Map(snapshot.entries.flatMap((entry) => entry.changeKind === "plan" && entry.new.content !== null ? [[entry.path, entry.new.content] as const] : []));
    const reqTarget = record.source.replyTarget ?? (record.source.deliveryGuard?.bound ? record.source.deliveryGuard : undefined);
    const requirements = await readReviewRequirements(manager, options, record.source.terminalId, record.source.rootPath, reqTarget, frozenPlans, store.input(id));
    if (requirements.availability === "available" && requirements.messages.length > 0 && reqTarget?.baseline) {
      reqTarget.baseline.lastUserMessageId = requirements.messages.at(-1)!.id;
      reqTarget.baseline.userMessageCount = requirements.totalUserMessages ?? requirements.messages.length;
    }
    await atomicJson(path.join(store.input(id), "requirements.json"), requirements);
    await chmod(path.join(store.input(id), "requirements.json"), 0o400);
    record.snapshotFingerprint ??= snapshot.fingerprint;
    await touch(record);
  }
  await chmod(store.input(id), 0o500);
  if (snapshot.entries.every((entry) => entry.omission)) {
    throw new CodeReviewError(422, "no_reviewable_changes", "全部变更均不可读取，覆盖缺口已保存");
  }
  if (record.recovered && !tasks.list().some((task) => task.taskId === record.reviewerTaskId) && !run.reviewerTerminalId) {
    record.recovered = false;
  }
}
