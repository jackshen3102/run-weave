import { randomUUID } from "node:crypto";
import { chmod, realpath } from "node:fs/promises";
import path from "node:path";
import {
  CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS,
  CODE_REVIEW_AUTO_MAX_TOTAL_ATTEMPTS,
  type CodeReviewDetail,
  type CodeReviewKind,
  type CodeReviewPage,
  type CodeReviewRun,
  type CreateCodeReviewRequest,
  type PlanReviewCandidatesResponse,
} from "@runweave/shared/terminal/code-review";
import type { AgentProfilesService } from "../../agent-profiles/service";
import type { TerminalSessionManager } from "../manager/manager";
import type { TerminalSessionCreationOptions } from "../application/create-session";
import type { TerminalTaskService } from "../tasks/service";
import { atomicJson, CodeReviewError, CodeReviewStore, readOwnedFile, type ReviewRecord, type SourceBinding } from "./store";
import { captureReviewSnapshot, reviewDigest } from "./snapshot";
import {
  applyStalePlanReviewUpdates,
  capturePlanReviewSnapshot,
  computeCurrentPlanFingerprint,
  findStalePlanReviewRecords,
  listTerminalPlanReviewCandidates,
  validatePlanReviewPaths,
} from "./plan-snapshot";
import { saveReviewReport } from "./report";
import { buildCodeReviewPrompt } from "./prompt";
import { bindOptionalPlanDeliveryGuard, bindReviewReply, deliverCodeReview, isBlockingReviewFinding, readSourceBinding, type ReviewReply } from "./delivery";
import { prepareReviewerLaunch } from "./hooks";
import { readReviewRequirements } from "./requirements";
import { resolveReviewerSelection } from "./selection";
import { summarizeCaseReviewBudget, syncCaseReviewBudgetFields } from "./limits";

const active = (run: CodeReviewRun) => ["preparing", "starting", "reviewing"].includes(run.phase);
function sameReviewLane(
  record: ReviewRecord,
  kind: CodeReviewKind,
  planFilePaths?: readonly string[],
): boolean {
  if ((record.run.kind ?? "code") !== kind) return false;
  if (kind !== "plan") return true;
  return JSON.stringify(record.run.planFilePaths ?? []) === JSON.stringify(planFilePaths ?? []);
}
/** One Backend owner, serial ticks and request mutations. UI has no scheduling role. */
export class CodeReviewService {
  private readonly replies = new WeakMap<ReviewRecord, ReviewReply>();
  private tail: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unlisten: (() => void) | undefined;
  private closing = false;
  private started = false;
  private queued = false;
  constructor(private readonly store: CodeReviewStore, private readonly manager: TerminalSessionManager,
    private readonly tasks: TerminalTaskService, private readonly options: TerminalSessionCreationOptions,
    private readonly agentProfiles?: AgentProfilesService) {}
  async initialize() {
    await this.store.initialize();
    // A null attempt proves no PTY write was started. Requeue saved reports
    // rejected by the old source-binding checks, without replaying uncertain I/O.
    for (const record of this.store.records.values()) {
      if (!record.source.replyTarget && !record.source.deliveryGuard && record.run.caseStatus !== "closed" && ["completed", "blocked"].includes(record.run.phase) && record.run.reportId && !record.delivery.attemptedAt &&
          ["unavailable", "target_changed"].includes(record.run.delivery)) {
        record.run.delivery = "pending"; record.run.deliveryError = null;
      }
    }
    await this.store.save();
  }
  start() {
    if (this.started || this.closing) return;
    this.started = true;
    this.unlisten = this.options.terminalEventService?.subscribe(() => this.wake());
    this.schedule(); this.wake();
  }
  private exclusive<T>(action: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new CodeReviewError(503, "service_closed", "Review 服务正在关闭"));
    const work = this.tail.catch(() => undefined).then(action);
    this.tail = work;
    return work;
  }
  private schedule() {
    if (this.closing) return;
    this.timer = setTimeout(() => { this.wake(); this.schedule(); }, 5000);
    this.timer.unref();
  }
  private wake() {
    if (this.closing || this.queued) return;
    this.queued = true;
    void this.exclusive(async () => {
      try {
        for (const record of this.store.records.values()) {
          if (this.closing) break;
          if (record.run.caseStatus === "closed") continue;
          if (!active(record.run) && record.run.delivery !== "pending") continue;
          const wasActive = active(record.run);
          try {
            if (wasActive) await this.advance(record);
            else await this.deliver(record);
          }
          catch (error) {
            if (!wasActive) {
              record.run.delivery = record.delivery.attemptedAt ? "unknown" : "unavailable";
              record.run.deliveryError = "无法确认结果已回传，请查看 Review 记录";
              await this.touch(record);
              continue;
            }
            record.run.phase = "blocked";
            record.run.error = { code: error instanceof CodeReviewError ? error.code : "review_unavailable",
              message: error instanceof CodeReviewError ? error.message : "Review 自动推进失败，请查看评审终端" };
            if (record.source.replyTarget) record.run.delivery = "pending";
            syncCaseReviewBudgetFields(this.store.records.values(), record.run.caseId);
            await this.touch(record);
          }
        }
      } finally { this.queued = false; }
    }).catch(() => { this.queued = false; });
  }
  private async touch(record: ReviewRecord) {
    record.run.updatedAt = new Date().toISOString(); await this.store.save();
  }
  private get(id: string) {
    const record = this.store.records.get(id);
    if (!record) throw new CodeReviewError(404, "review_not_found", "Review 不存在");
    return record;
  }
  create(terminalId: string, request: CreateCodeReviewRequest): Promise<CodeReviewRun> {
    return this.exclusive(async () => {
      this.store.assertWritable();
      // A: Mutually exclusive parameter check
      if (request.heterogeneous === true && (request.profileId || request.provider)) {
        throw new CodeReviewError(
          400,
          "invalid_request",
          "heterogeneous=true 不能与 profileId 或 provider 同时指定",
        );
      }
      const kind: CodeReviewKind = request.kind ?? "code";
      if (kind === "code" && request.planFilePaths?.length) {
        throw new CodeReviewError(
          400,
          "invalid_request",
          "代码 Review 不支持指定 planFilePaths，请改用计划 Review",
        );
      }
      if (kind === "plan" && !request.planFilePaths?.length) {
        throw new CodeReviewError(
          400,
          "invalid_plan_files",
          "发起计划 Review 必须至少指定一份 Markdown 文件",
        );
      }
      const old = [...this.store.records.values()].find((record) => record.requests.some((item) => item.terminalId === terminalId && item.request.requestId === request.requestId));
      if (old) {
        const entry = old.requests.find((item) => item.terminalId === terminalId && item.request.requestId === request.requestId)!;
        if (reviewDigest(entry.request) !== reviewDigest(request)) throw new CodeReviewError(409, "request_conflict", "同一请求编号的参数已变化");
        return structuredClone(old.run);
      }
      const initiatingSession = this.manager.getSession(terminalId);
      const isCodeReviewTerminal =
        initiatingSession?.source?.type === "terminal" &&
        initiatingSession.source.relation === "code-review";
      if (
        this.tasks.isDeliverToSourceChildTerminal(terminalId) ||
        isCodeReviewTerminal
      ) {
        throw new CodeReviewError(
          403,
          "review_from_subtask_forbidden",
          "受控子任务终端或 Reviewer 终端内禁止直接发起独立 Review",
        );
      }
      let source: SourceBinding;
      try { source = readSourceBinding(this.manager, terminalId); }
      catch (error) { throw new CodeReviewError(409, "target_changed", String(error)); }
      try { source.rootPath = await realpath(source.rootPath); }
      catch { throw new CodeReviewError(400, "workspace_unavailable", "工作区路径无效"); }
      let canonicalPlanPaths: string[] | undefined;
      if (kind === "plan") {
        const validated = await validatePlanReviewPaths(source.rootPath, request.planFilePaths ?? []);
        source.rootPath = validated.rootReal;
        canonicalPlanPaths = validated.relativePaths;
      }
      const reply = request.replyTo ? bindReviewReply(this.manager, this.options, source, request.replyTo,
        () => this.tasks.hasHumanControlHandoff(terminalId)) : undefined;
      if (reply) source.replyTarget = reply.target;
      const planGuardReply = !reply && kind === "plan"
        ? bindOptionalPlanDeliveryGuard(this.manager, this.options, source, request.panelId, () => this.tasks.hasHumanControlHandoff(terminalId))
        : undefined;
      if (!reply && kind === "plan") {
        source.deliveryGuard = planGuardReply ? { bound: true, ...planGuardReply.target } : { bound: false };
      }
      const previous = [...this.store.records.values()]
        .reverse()
        .find((record) =>
          record.source.terminalId === terminalId &&
          sameReviewLane(record, kind, canonicalPlanPaths),
        );
      const continuing = previous?.run.caseStatus === "open" && previous.source.projectId === source.projectId && previous.source.rootPath === source.rootPath;
      const previousActive = Boolean(previous && active(previous.run));
      const hasExplicitOverride = Boolean(
        request.profileId || request.provider || request.heterogeneous !== undefined,
      );
      // B: Active round deduplication precedes reviewer selection
      if (continuing && previousActive) {
        if (
          reply &&
          (reviewDigest(previous.source.replyTarget ?? null) !== reviewDigest(reply.target) ||
            !this.replies.has(previous))
        ) {
          throw new CodeReviewError(409, "review_in_progress", "此终端已有一轮 Review，请在 Review 记录中查看");
        }
        if (!hasExplicitOverride) {
          previous.requests.push({ terminalId, request }); await this.touch(previous); return structuredClone(previous.run);
        }
        const expected = await resolveReviewerSelection({
          manager: this.manager,
          agentProfiles: this.agentProfiles,
          terminalId,
          request,
          reply,
          previous,
          continuing,
          previousActive,
        });
        if (
          (previous.run.reviewerProvider ?? "codex") !== expected.provider ||
          (previous.run.reviewerProfileId ?? null) !== expected.profileId
        ) {
          throw new CodeReviewError(409, "review_in_progress", "此终端已有一轮 Review，请在 Review 记录中查看");
        }
        previous.requests.push({ terminalId, request }); await this.touch(previous); return structuredClone(previous.run);
      }
      if ((continuing || previous?.source.replyTarget) && ["pending", "writing"].includes(previous.run.delivery))
        throw new CodeReviewError(409, "delivery_pending", "本轮结果尚在回传，请等待回传结束后复审");
      if (continuing && reply && previous) {
        const budget = summarizeCaseReviewBudget(this.store.records.values(), previous.run.caseId);
        if (budget.reportedLimitReached) {
          throw new CodeReviewError(
            409,
            "review_round_limit_reached",
            `当前审查事项已完成 ${budget.reportedRounds} 轮有效 Review，达到自动闭环上限（${CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS} 轮）。请停止自动复审并直接向用户汇报；如需继续可由用户在桌面或手机端手动重新发起，或关闭当前事项后重新开始。`,
          );
        }
        if (budget.attemptLimitReached) {
          throw new CodeReviewError(
            409,
            "review_round_limit_reached",
            `当前审查事项已累计尝试 ${budget.totalAttempts} 次 Review（含未产出报告的失败或超时轮次），达到自动闭环尝试上限（${CODE_REVIEW_AUTO_MAX_TOTAL_ATTEMPTS} 次）。请停止自动重试并向用户汇报当前阻塞原因。`,
          );
        }
      }
      if (this.tasks.hasActiveDeliverToSourceChildTasks(terminalId)) {
        throw new CodeReviewError(
          409,
          "active_child_tasks",
          "当前终端存在运行中或待收口的自动回传子任务，请等待子任务完成后再发起 Review",
        );
      }
      const selection = await resolveReviewerSelection({
        manager: this.manager,
        agentProfiles: this.agentProfiles,
        terminalId,
        request,
        reply,
        previous,
        continuing,
        previousActive,
      });
      const sameReviewerConfig =
        continuing &&
        (previous.run.reviewerProvider ?? "codex") === selection.provider &&
        (previous.run.reviewerProfileId ?? null) === selection.profileId &&
        (previous.reviewerModel ?? null) === selection.model &&
        (previous.reviewerReasoningEffort ?? null) === selection.reasoningEffort;
      const id = randomUUID(); const now = new Date().toISOString();
      let frozenPlanSnapshotId: string | null = null;
      let frozenPlanFingerprint: string | null = null;
      if (kind === "plan" && canonicalPlanPaths) {
        // Freeze the selected Markdown content immediately before returning 202 so
        // in-place edits made right after submission never leak into the reviewed snapshot.
        const planSnapshot = await capturePlanReviewSnapshot(source.rootPath, canonicalPlanPaths);
        await this.store.prepare(id);
        await atomicJson(path.join(this.store.input(id), "snapshot.json"), planSnapshot);
        await chmod(path.join(this.store.input(id), "snapshot.json"), 0o400);
        frozenPlanSnapshotId = planSnapshot.snapshotId;
        frozenPlanFingerprint = planSnapshot.fingerprint;
      }
      const record: ReviewRecord = { source, requests: [{ terminalId, request }],
        snapshotId: frozenPlanSnapshotId,
        snapshotFingerprint: frozenPlanFingerprint,
        reviewerTaskId: `code-review:${id}`, reviewerThreadId: null,
        reviewerModel: selection.model,
        reviewerReasoningEffort: selection.reasoningEffort,
        ...(sameReviewerConfig && previous.reviewerThreadId && previous.run.reviewerTerminalId ? { reuseFromReviewId: previous.run.reviewId } : {}),
        startedAt: Date.now(), dispatchId: `review:${id}`, recovered: false,
        delivery: { deliveryId: `code-review-result:${id}`, reportHash: null, attemptedAt: null },
        run: {
          kind,
          ...(canonicalPlanPaths ? { planFilePaths: canonicalPlanPaths } : {}),
          reviewId: id, caseId: continuing ? previous.run.caseId : id, caseStatus: "open", round: continuing ? previous.run.round + 1 : 1,
          ...(reply ? { resultDelivery: "source_conversation" as const } : {}),
          requestId: request.requestId, projectId: source.projectId, phase: "preparing", createdAt: now, updatedAt: now,
          reviewerTerminalId: null, reviewerPanelId: null,
          reviewerProvider: selection.provider, reviewerProfileId: selection.profileId,
          reviewerSelectionNote: selection.selectionNote,
          reportId: null, stale: false, delivery: "not_ready", error: null,
          deliveryError: null, summary: null, findingCount: null } };
      if (reply) this.replies.set(record, reply);
      else if (planGuardReply) this.replies.set(record, planGuardReply);
      this.store.records.set(id, record);
      syncCaseReviewBudgetFields(this.store.records.values(), record.run.caseId);
      await this.touch(record); // durable creation intent precedes snapshot or terminal creation
      this.wake();
      return structuredClone(record.run);
    });
  }
  close(id: string): Promise<CodeReviewRun> {
    return this.exclusive(async () => {
      this.store.assertWritable();
      const record = this.get(id);
      const latest = [...this.store.records.values()].reverse().find((item) => item.run.caseId === record.run.caseId)!;
      if (latest.run.caseStatus !== "open") return structuredClone(latest.run);
      if (latest !== record) throw new CodeReviewError(409, "review_changed", "已有更新的复审，请刷新后结束事项");
      if (active(record.run) || ["pending", "writing"].includes(record.run.delivery))
        throw new CodeReviewError(409, "review_busy", "请等待本轮审查和回传结束后关闭事项");
      for (const item of this.store.records.values()) {
        if (item.run.caseId === record.run.caseId) item.run.caseStatus = "closed";
      }
      await this.touch(record);
      return structuredClone(record.run);
    });
  }
  planCandidates(terminalId: string): Promise<PlanReviewCandidatesResponse> {
    return listTerminalPlanReviewCandidates(this.manager, this.options, terminalId);
  }
  private async refreshPlanStaleness(records: readonly ReviewRecord[]): Promise<void> {
    const staleTargets = await findStalePlanReviewRecords(this.store, records);
    if (!staleTargets.length || this.closing) return;
    await this.exclusive(async () => {
      if (applyStalePlanReviewUpdates(this.store.records.values(), staleTargets)) {
        await this.store.save();
      }
    }).catch(() => undefined);
  }
  async list(terminalId: string, before?: string, kind?: CodeReviewKind): Promise<CodeReviewPage> {
    const records = [...this.store.records.values()]
      .filter((record) => record.source.terminalId === terminalId && (!kind || (record.run.kind ?? "code") === kind))
      .reverse();
    const start = before ? records.findIndex((record) => record.run.reviewId === before) + 1 : 0;
    if (before && start === 0) throw new CodeReviewError(400, "cursor_invalid", "Review 游标无效");
    const page = records.slice(start, start + 20);
    await this.refreshPlanStaleness(page);
    let target: CodeReviewPage["target"] = null;
    try {
      const source = readSourceBinding(this.manager, terminalId);
      // Compatibility for older clients. New clients address only the terminal URL.
      target = { panelId: null, expectedTarget: { projectId: source.projectId, provider: null, threadId: null } };
    } catch { /* Saved records remain readable after the source is closed. */ }
    return { target, runs: structuredClone(page.map((record) => record.run)), before: records.length > start + 20 ? page.at(-1)!.run.reviewId : null };
  }
  async detail(id: string): Promise<CodeReviewDetail> {
    const record = this.get(id);
    await this.refreshPlanStaleness([record]);
    const snapshot = record.snapshotId ? await this.store.snapshot(id) : null;
    return { run: structuredClone(record.run), snapshot: snapshot ? { ...snapshot,
      entries: snapshot.entries.map((entry) => ({ path: entry.path, oldPath: entry.oldPath, status: entry.status, changeKind: entry.changeKind, omission: entry.omission })) } : null,
      report: record.run.reportId ? await this.store.report(id) : null };
  }
  async artifact(id: string, artifactId: string) {
    const record = this.get(id);
    if (!record.run.reportId) throw new CodeReviewError(404, "artifact_not_found", "报告未保存");
    const report = await this.store.report(id);
    const artifact = report.artifacts.find((item) => item.artifactId === artifactId);
    if (!artifact) throw new CodeReviewError(404, "artifact_not_found", "产物不存在");
    return { bytes: await readOwnedFile(path.join(this.store.saved(id), "artifacts"), artifact.artifactId, 20 * 1024 * 1024), mimeType: artifact.mimeType };
  }
  private async deliver(record: ReviewRecord) {
    if (record.delivery.attemptedAt) {
      record.run.delivery = "unknown"; record.run.deliveryError = "回传结果不确定，请查看 Review 记录";
      await this.touch(record); return;
    }
    const reply = this.replies.get(record);
    if (reply?.status() === "busy") return;
    if ((record.run.kind ?? "code") === "plan") {
      const staleTargets = await findStalePlanReviewRecords(this.store, [record]);
      if (staleTargets.length && applyStalePlanReviewUpdates(this.store.records.values(), staleTargets)) await this.store.save();
    }
    await deliverCodeReview(this.store, record, record.run.reportId ? await this.store.report(record.run.reviewId) : null,
      this.manager, this.options, reply);
    if (record.run.delivery !== "pending") this.replies.delete(record);
  }
  private async advance(record: ReviewRecord) {
    const { run } = record; const id = run.reviewId;
    const kind: CodeReviewKind = run.kind ?? "code";
    if (run.phase === "preparing") {
      if (!record.snapshotId && this.tasks.hasActiveDeliverToSourceChildTasks(record.source.terminalId)) {
        throw new CodeReviewError(
          409,
          "active_child_tasks",
          "当前终端存在运行中或待收口的自动回传子任务，请等待子任务完成后再发起 Review",
        );
      }
      await this.store.prepare(id);
      const snapshot = record.snapshotId
        ? await this.store.snapshot(id)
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
        const requirements = await readReviewRequirements(this.manager, this.options, record.source.terminalId, record.source.rootPath, record.source.replyTarget);
        await atomicJson(path.join(this.store.input(id), "requirements.json"), requirements);
        await chmod(path.join(this.store.input(id), "requirements.json"), 0o400);
        await atomicJson(path.join(this.store.input(id), "snapshot.json"), snapshot);
        await chmod(path.join(this.store.input(id), "snapshot.json"), 0o400);
        record.snapshotId = snapshot.snapshotId;
        record.snapshotFingerprint = snapshot.fingerprint;
        await this.touch(record);
      } else if (kind === "plan" && !(await this.store.requirements(id))) {
        const frozenPlans = new Map(snapshot.entries.flatMap((entry) => entry.changeKind === "plan" && entry.new.content !== null ? [[entry.path, entry.new.content] as const] : []));
        const reqTarget = record.source.replyTarget ?? (record.source.deliveryGuard?.bound ? record.source.deliveryGuard : undefined);
        const requirements = await readReviewRequirements(this.manager, this.options, record.source.terminalId, record.source.rootPath, reqTarget, frozenPlans);
        await atomicJson(path.join(this.store.input(id), "requirements.json"), requirements);
        await chmod(path.join(this.store.input(id), "requirements.json"), 0o400);
        record.snapshotFingerprint ??= snapshot.fingerprint;
      }
      // A persisted snapshotId does not prove sealing or validation completed before interruption.
      await chmod(this.store.input(id), 0o500);
      if (snapshot.entries.every((entry) => entry.omission)) throw new CodeReviewError(422, "no_reviewable_changes", "全部变更均不可读取，覆盖缺口已保存");
      if (record.recovered && !this.tasks.list().some((task) => task.taskId === record.reviewerTaskId) && !run.reviewerTerminalId) {
        // The durable task ledger proves that no terminal/start intent existed.
        record.recovered = false;
      }
      const previous = record.reuseFromReviewId ? this.store.records.get(record.reuseFromReviewId) : undefined;
      if (previous) {
        // Reuse only an idle Reviewer that still belongs to the observed conversation and matches the requested provider/profile.
        const candidate = await this.tasks.observe(previous.reviewerTaskId).catch(() => null);
        if (candidate?.availability === "available" && candidate.task.phase === "ready" && candidate.task.control === "supervisor" &&
            candidate.task.provider === (run.reviewerProvider ?? "codex") &&
            (candidate.task.profileId ?? null) === (run.reviewerProfileId ?? null) &&
            (candidate.task.model ?? null) === (record.reviewerModel ?? null) &&
            (candidate.task.reasoningEffort ?? null) === (record.reviewerReasoningEffort ?? null) &&
            candidate.task.threadId === previous.reviewerThreadId && candidate.task.terminalSessionId === previous.run.reviewerTerminalId &&
            candidate.terminalState?.state === "agent_idle") {
          record.reviewerTaskId = previous.reviewerTaskId;
          record.reviewerThreadId = previous.reviewerThreadId;
          run.reviewerTerminalId = previous.run.reviewerTerminalId;
          run.reviewerPanelId = previous.run.reviewerPanelId;
        }
        delete record.reuseFromReviewId;
      }
      if (record.reviewerThreadId) {
        // Explicit re-review: retain the case's executor, freeze a new snapshot and
        // dispatch a new turn. Never restart/resume an executor or overwrite a report.
        run.phase = "starting"; record.startedAt = Date.now(); await this.touch(record);
      } else {
        if (record.recovered)
          throw new CodeReviewError(409, "restart_requires_human", "已有终端仅恢复观察，不自动重启 Reviewer");
        const reviewerProvider = run.reviewerProvider ?? "codex";
        const launch = await prepareReviewerLaunch({
          cwd: record.source.rootPath,
          provider: reviewerProvider,
          model: record.reviewerModel ?? null,
          reasoningEffort: record.reviewerReasoningEffort ?? null,
        });
        const usePty = process.platform === "win32";
        const task = await this.tasks.create(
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
        );
        run.reviewerTerminalId = task.terminalSessionId; run.reviewerPanelId = task.panelId;
        run.phase = "starting"; record.startedAt = Date.now(); await this.touch(record);
        if (task.terminalSessionId) {
          await this.manager.updateSessionAlias(
            task.terminalSessionId,
            kind === "plan" ? `Plan Review · ${id.slice(0, 8)}` : `Review · ${id.slice(0, 8)}`,
          );
        }
        if (task.phase === "unavailable")
          throw new CodeReviewError(503, "reviewer_unavailable", "无法创建可用的 Reviewer 终端");
        if (task.phase !== (usePty ? "starting" : "created") || task.control !== "supervisor")
          throw new CodeReviewError(409, "restart_requires_human", "已有终端仅恢复观察，不自动重启 Reviewer");
        if (!usePty) await this.tasks.start(record.reviewerTaskId, { expectedRevision: task.revision }, launch);
      }
    }
    const observation = await this.tasks.observe(record.reviewerTaskId);
    const task = observation.task;
    if (run.phase === "starting" && task.phase === "starting" && task.error && !task.launchOperationId)
      throw new CodeReviewError(503, "reviewer_launch_failed", task.error);
    if (Date.now() - record.startedAt > (run.phase === "starting" ? 120_000 : 60 * 60_000))
      throw new CodeReviewError(409, "review_timeout", "自动推进已超时，Reviewer 未被强制停止，请查看评审终端");
    if (["target_changed", "terminal_unavailable"].includes(observation.availability))
      throw new CodeReviewError(409, observation.availability, "Reviewer 身份已变化或终端不可用");
    if (task.phase === "unavailable") throw new CodeReviewError(503, "reviewer_unavailable", "Reviewer 启动服务不可用");
    if (run.phase === "starting" && task.phase === "ready" && observation.availability === "available") {
      if (record.reviewerThreadId && record.reviewerThreadId !== task.threadId)
        throw new CodeReviewError(409, "target_changed", "复审 Reviewer 的原会话已变化");
      const marker = `RW_TASK_READY_${reviewDigest(task.taskId).slice(0, 20)}`;
      const bootstrap = observation.turns.find((turn) => turn.messages.some((message) => message.role === "user" && message.text.includes(marker)));
      if (!bootstrap || bootstrap.status !== "completed" || bootstrap.itemsView !== "full" || observation.terminalState?.state !== "agent_idle" ||
          !bootstrap.messages.some((message) => message.role === "assistant" && message.phase === "final" && message.text.trim())) return;
      if (record.recovered || task.control !== "supervisor") throw new CodeReviewError(409, "human_control", "Reviewer 已由人工接管，不自动派发");
      const snapshot = await this.store.snapshot(id);
      const budget = summarizeCaseReviewBudget(this.store.records.values(), run.caseId);
      record.reviewerThreadId = task.threadId;
      record.reportSource = "file";
      run.phase = "reviewing"; record.startedAt = Date.now(); await this.touch(record);
      await this.tasks.send(task.taskId, { expectedRevision: task.revision, dispatchId: record.dispatchId, delivery: "when_idle",
        text: buildCodeReviewPrompt({ reviewId: id, round: run.round, previousReportedRounds: budget.reportedRounds, maxAutoRounds: CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS, snapshot, inputPath: path.join(this.store.input(id), "snapshot.json"), outputPath: this.store.output(id), requirements: await this.store.requirements(id) }) });
      return;
    }
    if (run.phase !== "reviewing" || observation.availability !== "available") return;
    if (task.threadId !== record.reviewerThreadId) throw new CodeReviewError(409, "target_changed", "Reviewer thread 已变化");
    const dispatch = task.dispatches.find((item) => item.dispatchId === record.dispatchId);
    if (!dispatch) throw new CodeReviewError(409, "dispatch_unknown", "派发阶段不确定，不自动重放");
    if (dispatch.status === "delivery_unknown" && record.recovered)
      throw new CodeReviewError(409, "dispatch_unknown", "重启前派发结果不确定，不自动重放");
    const turn = observation.turns.find((item) => item.id === dispatch.turnId);
    // Codex thread/read can temporarily label an unfinished live turn interrupted.
    // The Stop Hook can report idle before the native history has flushed its end.
    if (!turn || !turn.completedAt || turn.itemsView !== "full" || observation.partial || observation.terminalState?.state !== "agent_idle" || turn.status === "inProgress") return;
    if (turn.status !== "completed") {
      run.phase = turn.status === "interrupted" ? "cancelled" : "failed";
      run.error = { code: `reviewer_${turn.status}`, message: "Reviewer 未正常完成，部分证据保留在评审终端" };
      if (record.source.replyTarget) run.delivery = "pending";
      await this.touch(record); return;
    }
    const finals = turn.messages.filter((message) => message.role === "assistant" && message.phase === "final" && message.text.trim());
    if (finals.length !== 1) throw new CodeReviewError(422, "final_unavailable", "缺少完整且唯一的原生 final");
    const snapshot = await this.store.snapshot(id);
    const requirements = await this.store.requirements(id);
    const submission = record.reportSource === "file" ? await this.store.submittedReport(id) : finals[0]!.text;
    const report = await saveReviewReport(this.store, id, snapshot, submission, requirements);
    if (kind === "plan") {
      const currentFingerprint = await computeCurrentPlanFingerprint(
        record.source.rootPath,
        run.planFilePaths ?? snapshot.entries.map((entry) => entry.path),
      );
      run.stale = currentFingerprint !== snapshot.fingerprint;
    } else {
      try { run.stale = (await captureReviewSnapshot(record.source.projectId, record.source.rootPath)).fingerprint !== snapshot.fingerprint; }
      catch { run.stale = true; }
    }
    if (requirements && (report.scope === "code_and_goals" || report.scope === "plan_and_goals")) {
      const current = await readReviewRequirements(this.manager, this.options, record.source.terminalId, record.source.rootPath, record.source.replyTarget);
      run.stale ||= current.digest !== requirements.digest;
    }
    run.reportId = id; run.scope = report.scope; run.summary = report.summary; run.findingCount = report.findings.length;
    const hasBlockingFindings = report.findings.some((finding) => isBlockingReviewFinding(finding, kind));
    const unverified = !hasBlockingFindings && !report.coverageComplete;
    const staleCannotPass = kind === "plan" && run.stale && !hasBlockingFindings && !unverified;
    run.phase = unverified ? "blocked" : "completed";
    run.delivery = record.source.replyTarget || hasBlockingFindings ? "pending" : "skipped";
    const goalFailed = report.checks.some((check) => check.description.startsWith("目标核验：") && check.status === "failed");
    run.error = unverified ? goalFailed
      ? { code: "review_goal_failed", message: "目标核验发现未达成项，请查看报告中的实际结果与证据" }
      : { code: "review_incomplete", message: "验收阻塞：存在覆盖或复现缺口" }
      : staleCannotPass
        ? { code: "review_stale", message: "计划在审查期间已修改，旧报告仅对应发审时版本，不能作为当前版本通过" }
        : null;
    for (const item of this.store.records.values()) {
      if (item.run.caseId === run.caseId) {
        item.run.caseStatus = !hasBlockingFindings && !unverified && !run.stale ? "passed" : "open";
      }
    }
    syncCaseReviewBudgetFields(this.store.records.values(), run.caseId);
    record.delivery.reportHash = reviewDigest(report);
    await this.touch(record);
    // Deliver on a following serial tick, after the result has been persisted.
  }
  async dispose() {
    this.closing = true; if (this.timer) clearTimeout(this.timer); this.unlisten?.();
    await this.tail.catch(() => undefined); await this.store.close();
  }
}
