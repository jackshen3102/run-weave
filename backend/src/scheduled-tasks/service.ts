import { taskWorkspace, validateExecutionContext } from "./execution-context";
import type { ScheduledTaskMigration } from "./migration";
import { paginate, decodeOffset } from "./pagination";
import {
  normalizeConfig,
  validationResult,
  isDirectory,
  scheduleError,
} from "./task-config";
import {
  normalizeFallbackPolicy,
  requireScheduledModelAndFallback,
  resolveScheduledFallbackTarget,
} from "./fallback";
import { createHash, randomUUID } from "node:crypto";
import type { CreateScheduledTaskRequest, OpenScheduledRunResponse, QuickInputRunFilter, ScheduledQuickInputBackgroundRuntime, ScheduledRun, ScheduledRunOutput, ScheduledTask, ScheduledTaskCapabilities, ScheduledTaskFilter, ScheduledTaskPage, ScheduledTaskValidation, SchedulePreviewResponse, TaskSchedule, UpdateScheduledTaskRequest } from "@runweave/shared/scheduled-tasks";
import type { TerminalQuickInputService } from "../terminal/quick-input/service";
import type { TerminalSessionManager } from "../terminal/manager/manager";
import { ScheduledTaskError, scheduledTaskErrorFromStorage } from "./errors";
import { startQuickInputRun } from "./quick-input-run";
import {
  startRuntimeStatusTriageRun,
  type StartRuntimeStatusTriageRunInput,
} from "./triage-run";
import type { ScheduledTaskRuntime } from "./runtime";
import type { ScheduledTerminalAttachment } from "./terminal-attachment";
import {
  nextOccurrences,
  ScheduleValidationError,
  validateSchedule,
} from "./schedule";
import type { ScheduledTaskStore } from "./storage/store";
import { createScheduledRunRecord } from "./run-record";

const OUTPUT_PAGE_BYTES = 64 * 1_024;

export class ScheduledTaskService {
  constructor(
    private readonly store: ScheduledTaskStore | null,
    private readonly terminalSessionManager: TerminalSessionManager,
    private readonly capabilitiesValue: ScheduledTaskCapabilities,
    private readonly unavailableReason: string | null = null,
  ) {}

  migration: ScheduledTaskMigration | null = null;

  private runtime: ScheduledTaskRuntime | null = null;
  private attachment: ScheduledTerminalAttachment | null = null;

  attachRuntime(runtime: ScheduledTaskRuntime): void {
    this.runtime = runtime;
  }

  attachTerminalAttachment(attachment: ScheduledTerminalAttachment): void {
    this.attachment = attachment;
  }

  capabilities(): ScheduledTaskCapabilities {
    return { ...this.capabilitiesValue, taskContextVersion: 2, ...(this.unavailableReason ? { enabled: false, reason: this.unavailableReason } : {}) };
  }

  async dailyOverviewRuns(windowSince: string, baselineSince: string) {
    if (!this.store || this.unavailableReason) return { totalEnabledTaskCount: 0, succeededTaskCount: 0, abnormalTasks: [], baselineRuns: [] };
    return this.store.dailyOverviewRuns(windowSince, baselineSince).catch((error) => { throw scheduledTaskErrorFromStorage(error); });
  }

  preview(schedule: TaskSchedule, now = new Date()): SchedulePreviewResponse {
    try {
      const occurrences = nextOccurrences(schedule, now, 3);
      if (schedule.kind === "once" && occurrences.length === 0) {
        throw new ScheduleValidationError(
          "once schedule must be in the future",
        );
      }
      return { now: now.toISOString(), occurrences };
    } catch (error) {
      throw scheduleError(error);
    }
  }

  async replayCreate(input: unknown, key: string): Promise<ScheduledTask | null> {
    try { return await this.requireStore().replayCreate(hash(input), key); }
    catch (error) { throw scheduledTaskErrorFromStorage(error); }
  }

  async create(
    input: CreateScheduledTaskRequest,
    idempotencyKey: string,
  ): Promise<ScheduledTask> {
    const { store, nextRunAt, now } = this.prepareCreate(input);
    const task: ScheduledTask = {
      ...normalizeConfig(input),
      id: randomUUID(),
      revision: 1,
      enabled: input.enabled,
      nextRunAt,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      deletedAt: null,
    };
    try {
      return await store.createTask(
        task,
        idempotencyKey,
        hash(input),
      );
    } catch (error) {
      throw scheduledTaskErrorFromStorage(error);
    }
  }

  validateCreate(input: CreateScheduledTaskRequest): ScheduledTaskValidation {
    const { nextRunAt, now } = this.prepareCreate(input);
    return validationResult(input, nextRunAt, now, null);
  }

  private prepareCreate(input: CreateScheduledTaskRequest) {
    this.requireEnabled();
    this.requireProvider(input.provider);
    requireScheduledModelAndFallback({ primaryProvider: input.provider, primaryModel: input.model, fallback: normalizeFallbackPolicy(input.fallback), capabilities: this.capabilitiesValue });
    this.requireContinuation(input.provider, input.continuationPolicy);
    try {
      validateSchedule(input.schedule);
      if (
        input.schedule.kind === "once" &&
        nextOccurrences(input.schedule, new Date(), 1).length === 0
      ) {
        throw new ScheduleValidationError(
          "once schedule must be in the future",
        );
      }
    } catch (error) {
      throw scheduleError(error);
    }
    const store = this.requireStore();
    const now = new Date();
    const nextRunAt = input.enabled
      ? this.requireNextOccurrence(input.schedule, now)
      : null;
    return { store, nextRunAt, now };
  }

  async getTask(taskId: string): Promise<ScheduledTask> {
    const task = await this.requireStore().getTask(taskId);
    if (!task)
      throw new ScheduledTaskError(
        "scheduled_task_not_found",
        404,
        "Scheduled task not found",
      );
    return task;
  }

  async list(
    filter: ScheduledTaskFilter,
  ): Promise<ScheduledTaskPage<ScheduledTask>> {
    const all = await this.requireStore().listTasks();
    const query = filter.q?.trim().toLocaleLowerCase();
    const filtered = all.filter((task) => {
      if (
        task.origin?.kind === "quick-input" ||
        task.origin?.kind === "runtime-status-triage"
      )
        return false;
      if (Boolean(task.deletedAt) !== Boolean(filter.archived)) return false;
      if (
        query &&
        !`${task.name}\n${task.prompt}`.toLocaleLowerCase().includes(query)
      )
        return false;
      return true;
    });
    return paginate(filtered, filter.cursor, filter.limit);
  }

  async update(
    taskId: string,
    input: UpdateScheduledTaskRequest,
  ): Promise<ScheduledTask> {
    const { task } = await this.prepareUpdate(taskId, input);
    try {
      return await this.requireStore().updateTask(
        task,
        input.expectedRevision,
      );
    } catch (error) {
      throw scheduledTaskErrorFromStorage(error);
    }
  }

  async validateUpdate(
    taskId: string,
    input: UpdateScheduledTaskRequest,
  ): Promise<ScheduledTaskValidation> {
    const { task, now } = await this.prepareUpdate(taskId, input);
    return validationResult(
      task,
      task.nextRunAt,
      now,
      input.expectedRevision,
    );
  }

  private async prepareUpdate(
    taskId: string,
    input: UpdateScheduledTaskRequest,
  ) {
    this.requireEnabled();
    const current = await this.getTask(taskId);
    this.requirePublicTask(current);
    if (current.deletedAt)
      throw new ScheduledTaskError(
        "invalid_input",
        400,
        "Deleted tasks are read-only",
      );
    if (current.revision !== input.expectedRevision)
      throw new ScheduledTaskError(
        "revision_conflict",
        409,
        "The task changed; refresh before saving",
      );
    const now = new Date();
    const enabled = input.enabled ?? current.enabled;
    const schedule = input.schedule ?? current.schedule;
    const nextProvider = input.provider ?? current.provider;
    const nextModel = input.model === undefined ? current.model : input.model === null ? undefined : input.model.trim();
    const nextFallback = input.fallback === undefined ? current.fallback : input.fallback === null ? undefined : normalizeFallbackPolicy(input.fallback);
    if (enabled || input.provider !== undefined) this.requireProvider(nextProvider);
    const prevFbProvider = current.fallback?.mode === "custom" ? current.fallback.provider : undefined;
    const nextFbProvider = nextFallback?.mode === "custom" ? nextFallback.provider : undefined;
    requireScheduledModelAndFallback({
      primaryProvider: nextProvider, primaryModel: nextModel, fallback: nextFallback, capabilities: this.capabilitiesValue,
      requirePrimaryModel: enabled || input.provider !== undefined || input.model !== undefined,
      requireFallbackAvailable: enabled || (input.fallback !== undefined && nextFbProvider !== prevFbProvider),
    });
    try {
      validateSchedule(schedule);
      if (
        schedule.kind === "once" &&
        nextOccurrences(schedule, now, 1).length === 0
      ) {
        throw new ScheduleValidationError(
          "once schedule must be in the future",
        );
      }
    } catch (error) {
      throw scheduleError(error);
    }
    if (enabled || input.provider !== undefined || input.continuationPolicy !== undefined) {
      this.requireContinuation(nextProvider, input.continuationPolicy ?? current.continuationPolicy);
    }
    const nextRunAt = enabled
      ? this.requireNextOccurrence(schedule, now)
      : null;
    const task: ScheduledTask = {
      ...current,
      ...input,
      provider: nextProvider,
      name: input.name?.trim() ?? current.name,
      prompt: input.prompt?.trim() ?? current.prompt,
      model: nextModel,
      effort:
        input.effort === undefined
          ? current.effort
          : input.effort === null
            ? undefined
            : input.effort.trim(),
      fallback: nextFallback,
      schedule,
      executionPolicy: "full-access",
      misfirePolicy: input.misfirePolicy ?? current.misfirePolicy,
      enabled,
      nextRunAt,
      revision: current.revision + 1,
      updatedAt: now.toISOString(),
    };
    delete (task as ScheduledTask & { expectedRevision?: number })
      .expectedRevision;
    if (task.fallback === undefined) {
      delete task.fallback;
    }
    return { task, now };
  }

  async remove(
    taskId: string,
    expectedRevision: number,
  ): Promise<ScheduledTask> {
    this.requireEnabled();
    const current = await this.getTask(taskId);
    this.requirePublicTask(current);
    if (current.deletedAt) return current;
    if (current.revision !== expectedRevision)
      throw new ScheduledTaskError(
        "revision_conflict",
        409,
        "The task changed; refresh before deleting",
      );
    const now = new Date().toISOString();
    const task: ScheduledTask = {
      ...current,
      revision: current.revision + 1,
      enabled: false,
      nextRunAt: null,
      updatedAt: now,
      deletedAt: now,
    };
    try {
      return await this.requireStore().updateTask(
        task,
        expectedRevision,
      );
    } catch (error) {
      throw scheduledTaskErrorFromStorage(error);
    }
  }

  async start(taskId: string, idempotencyKey: string): Promise<ScheduledRun> {
    this.requireEnabled();
    const task = await this.getTask(taskId);
    this.requirePublicTask(task);
    if (task.deletedAt)
      throw new ScheduledTaskError(
        "invalid_input",
        400,
        "Deleted tasks cannot run",
      );
    this.requireProviderOrFallback(task);
    if (this.isProviderAvailable(task.provider)) {
      this.requireContinuation(task.provider, task.continuationPolicy);
    }
    const now = new Date().toISOString();
    const run = createScheduledRunRecord(task, "manual", now, (id) => taskWorkspace(this.requireStore().databasePath, id));
    try {
      const created = await this.requireStore().createManualRun(
        run,
        idempotencyKey,
        hash({ taskId }),
      );
      this.runtime?.wake();
      return created;
    } catch (error) {
      throw scheduledTaskErrorFromStorage(error);
    }
  }

  async startQuickInput(
    quickInputId: string,
    projectId: string,
    expectedInputUpdatedAt: string,
    idempotencyKey: string,
    quickInputs: TerminalQuickInputService,
    backgroundRuntime?: ScheduledQuickInputBackgroundRuntime,
  ): Promise<ScheduledRun> {
    this.requireEnabled();
    return startQuickInputRun({
      quickInputId,
      projectId,
      expectedInputUpdatedAt,
      backgroundRuntime,
      idempotencyKey,
      quickInputs,
      store: this.requireStore(),
      manager: this.terminalSessionManager,
      requireProject: (id) => this.requireProject(id),
      requireProvider: (provider) => this.requireProvider(provider),
      isProviderAvailable: (provider) => this.isProviderAvailable(provider),
      requireContinuation: (provider, policy) =>
        this.requireContinuation(provider, policy),
      wake: () => this.runtime?.wake(),
    });
  }

  async listRuns(
    taskId: string,
    cursor?: string,
    limit?: number,
  ): Promise<ScheduledTaskPage<ScheduledRun>> {
    await this.getTask(taskId);
    return paginate(await this.requireStore().listRuns(taskId), cursor, limit);
  }

  async listQuickInputRuns(
    filter: QuickInputRunFilter,
  ): Promise<ScheduledTaskPage<ScheduledRun>> {
    const runs = await this.requireStore().listQuickInputRuns(
      filter.projectId,
      filter.finishedSince,
      filter.view === "unfinished",
    );
    return paginate(runs, filter.cursor, filter.limit);
  }

  async getRun(runId: string): Promise<ScheduledRun> {
    const run = await this.requireStore().getRun(runId);
    if (!run)
      throw new ScheduledTaskError(
        "scheduled_run_not_found",
        404,
        "Scheduled run not found",
      );
    return { ...run, attempts: await this.requireStore().listAttempts(runId) };
  }

  async output(runId: string, cursor?: string): Promise<ScheduledRunOutput> {
    const offset = decodeOffset(cursor);
    try {
      const chunk = await this.requireStore().readOutput(
        runId,
        offset,
        OUTPUT_PAGE_BYTES,
      );
      return {
        text: chunk.text,
        nextCursor: String(chunk.nextOffset),
        hasMore: chunk.nextOffset < chunk.totalBytes,
      };
    } catch (error) {
      throw scheduledTaskErrorFromStorage(error);
    }
  }

  async archiveQuickInputRun(runId: string): Promise<ScheduledRun> {
    try {
      return await this.requireStore().archiveQuickInputRun(
        runId,
        new Date().toISOString(),
      );
    } catch (error) {
      throw scheduledTaskErrorFromStorage(error);
    }
  }

  async stop(runId: string): Promise<ScheduledRun> {
    const run = await this.getRun(runId);
    if (
      !["queued", "running", "stopping"].includes(run.status) &&
      !run.continuation?.nextAt
    )
      return run;
    return this.runtime?.stop(runId) ?? run;
  }

  async continueRun(
    runId: string,
    revision: number,
    key: string,
    reply?: string,
  ): Promise<ScheduledRun> {
    this.requireEnabled();
    const run = await this.getRun(runId);
    const activeProvider = run.threadRef?.provider ?? run.snapshot.provider;
    this.requireProvider(activeProvider);
    this.requireContinuation(
      activeProvider,
      reply ? { mode: "bounded" } : run.snapshot.continuationPolicy,
    );
    await validateExecutionContext(run, this.terminalSessionManager);
    try {
      const updated = await this.requireStore().continueRun(
        runId,
        revision,
        key,
        new Date().toISOString(),
        reply,
      );
      this.runtime?.wake();
      return updated;
    } catch (error) {
      throw scheduledTaskErrorFromStorage(error);
    }
  }

  async openTerminal(
    runId: string,
    replaceRepurposedBinding = false,
  ): Promise<OpenScheduledRunResponse> {
    if (!this.attachment)
      throw new ScheduledTaskError(
        "scheduler_unavailable",
        503,
        "Terminal attachment is unavailable",
      );
    return this.attachment.open(
      await this.getRun(runId),
      replaceRepurposedBinding,
    );
  }

  private requireStore(): ScheduledTaskStore {
    if (!this.store)
      throw new ScheduledTaskError(
        "scheduler_unavailable",
        503,
        this.unavailableReason ?? "Scheduled task storage is unavailable",
      );
    return this.store;
  }

  private requirePublicTask(task: ScheduledTask): void {
    if (task.origin?.kind === "quick-input" || task.origin?.kind === "runtime-status-triage") {
      throw new ScheduledTaskError("invalid_input", 400, "Internal background runs cannot be edited or started as schedules");
    }
  }

  async startRuntimeStatusTriageRun(input: StartRuntimeStatusTriageRunInput): Promise<ScheduledRun> {
    this.requireEnabled();
    return startRuntimeStatusTriageRun({
      input, store: this.requireStore(),
      requireProvider: (provider) => this.requireProvider(provider),
      wake: () => this.runtime?.wake(),
    });
  }

  private requireEnabled(): void {
    this.capabilities();
    if (!this.capabilitiesValue.enabled)
      throw new ScheduledTaskError(
        "scheduler_unavailable",
        503,
        this.capabilitiesValue.reason ?? "Scheduled tasks are disabled",
      );
  }

  private isProviderAvailable(provider: string): boolean {
    return Boolean(this.capabilitiesValue.providers.find((item) => item.provider === provider)?.available);
  }

  private requireProviderOrFallback(task: ScheduledTask): void {
    if (this.isProviderAvailable(task.provider)) return;
    const fallbackTarget = resolveScheduledFallbackTarget(task);
    if (fallbackTarget && this.isProviderAvailable(fallbackTarget.provider)) return;
    this.requireProvider(task.provider);
  }

  private requireProvider(provider: string): void {
    const capability = this.capabilitiesValue.providers.find((item) => item.provider === provider);
    if (!capability?.available)
      throw new ScheduledTaskError("provider_unavailable", 503, capability?.reason ?? "Provider unavailable");
  }

  private requireContinuation(
    provider: string,
    policy?: ScheduledTask["continuationPolicy"],
  ): void {
    if (
      policy?.mode === "bounded" &&
      !this.capabilitiesValue.providers.find(
        (item) => item.provider === provider,
      )?.continuation
    )
      throw new ScheduledTaskError(
        "continuation_unavailable",
        409,
        "当前 Agent 不支持后台原对话续接，请更新 Codex 或关闭自动继续。",
      );
  }

  private requireProject(projectId: string) {
    const project = this.terminalSessionManager.getProject(projectId);
    if (!project?.path || !isDirectory(project.path))
      throw new ScheduledTaskError(
        "context_unavailable",
        409,
        "The selected project directory is unavailable",
      );
    return project;
  }

  private requireNextOccurrence(schedule: TaskSchedule, now: Date): string {
    try {
      const next = nextOccurrences(schedule, now, 1)[0];
      if (!next)
        throw new ScheduleValidationError("schedule has no future occurrence");
      return next;
    } catch (error) {
      throw scheduleError(error);
    }
  }
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
