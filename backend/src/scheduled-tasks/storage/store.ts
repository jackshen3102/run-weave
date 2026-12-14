import type { ScheduledExecutionResult } from "./execution";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { finishWorkerShutdown } from "../../utils/worker-shutdown";
import type {
  ScheduledExecutionLease,
  ScheduledRun,
  ScheduledRunAttempt,
  ScheduledTask,
  ScheduledTerminalBinding,
} from "@runweave/shared/scheduled-tasks";
import type {
  ScheduledDailyOverviewRunsResult,
  ScheduledOutputChunk,
  ScheduledTaskWorkerRequest,
  ScheduledTaskWorkerResponse,
  ScheduledTaskWorkerResult,
} from "./worker-protocol";

interface PendingRequest {
  resolve: (value: ScheduledTaskWorkerResult) => void;
  reject: (error: Error) => void;
}

const require = createRequire(import.meta.url);

export class ScheduledTaskStore {
  private readonly worker: Worker;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly workerExit: Promise<void>;
  private nextRequestId = 1;
  private closed = false;
  private failure: Error | null = null;
  private disposePromise: Promise<void> | null = null;

  private constructor(readonly databasePath: string, env: NodeJS.ProcessEnv) {
    const entry = resolveWorkerEntry(env);
    this.worker = createWorker(entry, databasePath);
    let resolveExit: (() => void) | undefined;
    this.workerExit = new Promise((resolve) => {
      resolveExit = resolve;
    });
    this.worker.on("message", (response: ScheduledTaskWorkerResponse) => {
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);
      if (response.ok) pending.resolve(response.result);
      else pending.reject(new Error(response.error));
    });
    this.worker.on("error", (error) => this.fail(error));
    this.worker.on("exit", (code) => {
      resolveExit?.();
      this.fail(
        new Error(
          this.closed
            ? "scheduled_tasks_store_closed"
            : `scheduled_tasks_worker_exited:${code}`,
        ),
      );
    });
  }

  static async create(params: {
    databasePath: string;
    env?: NodeJS.ProcessEnv;
  }): Promise<ScheduledTaskStore> {
    const store = new ScheduledTaskStore(
      params.databasePath,
      params.env ?? process.env,
    );
    try {
      if (!(await store.request<boolean>({ op: "integrity" })))
        throw new Error("scheduled_tasks_integrity_check_failed");
      return store;
    } catch (error) {
      store.closed = true;
      await store.worker.terminate();
      throw error;
    }
  }

  createTask(
    task: ScheduledTask,
    idempotencyKey: string,
    requestHash: string,
  ) {
    return this.request<ScheduledTask>({
      op: "create-task",
      task,
      idempotencyKey,
      requestHash,
    });
  }
  replayCreate(requestHash: string, key: string) {
    return this.request<ScheduledTask | null>({ op: "replay-create", requestHash, key });
  }
  getTask(taskId: string) {
    return this.request<ScheduledTask | null>({ op: "get-task", taskId });
  }
  listTasks() {
    return this.request<ScheduledTask[]>({ op: "list-tasks" });
  }
  updateTask(
    task: ScheduledTask,
    expectedRevision: number,
  ) {
    return this.request<ScheduledTask>({
      op: "update-task",
      task,
      expectedRevision,
    });
  }
  listDueTasks(through: string) {
    return this.request<ScheduledTask[]>({ op: "list-due-tasks", through });
  }
  materializeScheduledRun(
    run: ScheduledRun,
    occurrenceKey: string,
    nextRunAt: string | null,
    taskRevision: number,
    expectedNextRunAt: string,
  ) {
    return this.request<ScheduledRun | null>({
      op: "materialize-scheduled-run",
      run,
      occurrenceKey,
      nextRunAt,
      taskRevision,
      expectedNextRunAt,
    });
  }
  createManualRun(
    run: ScheduledRun,
    idempotencyKey: string,
    requestHash: string,
  ) {
    return this.request<ScheduledRun>({
      op: "create-manual-run",
      run,
      idempotencyKey,
      requestHash,
    });
  }
  findQuickInputRun(
    quickInputId: string,
    projectId: string,
    idempotencyKey: string,
    requestHash: string,
  ) {
    return this.request<ScheduledRun | null>({
      op: "find-quick-input-run",
      quickInputId,
      projectId,
      idempotencyKey,
      requestHash,
    });
  }
  createQuickInputRun(
    task: ScheduledTask,
    cwd: string,
    idempotencyKey: string,
    requestHash: string,
  ) {
    return this.request<ScheduledRun>({
      op: "create-quick-input-run",
      task,
      cwd,
      idempotencyKey,
      requestHash,
    });
  }
  createRuntimeStatusTriageRun(
    task: ScheduledTask,
    idempotencyKey: string,
    requestHash: string,
  ) {
    return this.request<ScheduledRun>({
      op: "create-triage-run",
      task,
      idempotencyKey,
      requestHash,
    });
  }
  getRun(runId: string) {
    return this.request<ScheduledRun | null>({ op: "get-run", runId });
  }
  previousFinishedRun(runId: string) {
    return this.request<ScheduledRun | null>({ op: "previous-finished-run", runId });
  }

  listRuns(taskId: string) {
    return this.request<ScheduledRun[]>({ op: "list-runs", taskId });
  }
  listQuickInputRuns(projectId?: string, finishedSince?: string, unfinishedOnly = false) {
    return this.request<ScheduledRun[]>({
      op: "list-quick-input-runs",
      projectId,
      finishedSince,
      unfinishedOnly,
    });
  }
  listRecentlyFinishedRuns(since: string) {
    return this.request<ScheduledRun[]>({
      op: "list-recently-finished-runs",
      since,
    });
  }
  listAttempts(runId: string) {
    return this.request<ScheduledRunAttempt[]>({ op: "list-attempts", runId });
  }
  setRunThread(
    runId: string,
    ownerId: string,
    threadId: string,
    options?: { provider?: ScheduledTask["provider"]; replace?: boolean },
  ) {
    return this.request<ScheduledRun>({
      op: "set-run-thread",
      runId,
      ownerId,
      threadId,
      ...(options?.provider ? { provider: options.provider } : {}),
      ...(options?.replace ? { replace: true } : {}),
    });
  }
  setRunExecutionLease(
    runId: string,
    ownerId: string,
    executionLease: ScheduledExecutionLease | null,
  ) {
    return this.request<ScheduledRun>({
      op: "set-run-execution-lease",
      runId,
      ownerId,
      executionLease,
    });
  }
  adoptRestartableRuns(currentOwnerId: string) {
    return this.request<ScheduledRun[]>({
      op: "adopt-restartable-runs",
      currentOwnerId,
    });
  }
  listUnconfirmedStoppedRuns(currentOwnerId: string, activeRunIds: string[]) {
    return this.request<ScheduledRun[]>({
      op: "list-unconfirmed-stopped-runs",
      currentOwnerId,
      activeRunIds,
    });
  }
  finishExecution(
    runId: string,
    ownerId: string,
    result: ScheduledExecutionResult,
  ) {
    return this.request<ScheduledRun>({
      op: "finish-execution",
      runId,
      ownerId,
      result,
    });
  }
  advanceContinuations(now: string) {
    return this.request<boolean>({ op: "advance-continuations", now });
  }
  continueRun(
    runId: string,
    revision: number,
    key: string,
    now: string,
    reply?: string,
  ) {
    return this.request<ScheduledRun>({
      op: "continue-run",
      reply,
      runId,
      revision,
      key,
      now,
    });
  }

  claimNextRun(
    ownerId: string,
    now: string,
    budget?: ScheduledRun["executionBudget"],
  ) {
    return this.request<ScheduledRun | null>({
      op: "claim-next-run",
      budget,
      ownerId,
      now,
    });
  }
  archiveQuickInputRun(runId: string, now: string) {
    return this.request<ScheduledRun>({
      op: "archive-quick-input-run",
      runId,
      now,
    });
  }
  putRun(run: ScheduledRun) {
    return this.request<ScheduledRun>({ op: "put-run", run });
  }
  setRunOwnerPid(runId: string, ownerId: string, ownerPid: number) {
    return this.request<boolean>({
      op: "set-run-owner-pid",
      runId,
      ownerId,
      ownerPid,
    });
  }
  recoverInterruptedRuns(
    now: string,
    currentOwnerId: string,
    preserveRestartable?: boolean,
    activeRunIds?: string[],
  ) {
    return this.request<ScheduledRun[]>({
      op: "recover-interrupted-runs",
      now,
      currentOwnerId,
      preserveRestartable,
      activeRunIds,
    });
  }
  requestRunStop(runId: string, now: string) {
    return this.request<ScheduledRun>({ op: "request-run-stop", runId, now });
  }
  appendOutput(runId: string, text: string, maxBytes: number) {
    return this.request<boolean>({
      op: "append-output",
      runId,
      text,
      maxBytes,
    });
  }
  readOutput(runId: string, offset: number, maxBytes: number) {
    return this.request<ScheduledOutputChunk>({
      op: "read-output",
      runId,
      offset,
      maxBytes,
    });
  }
  putBinding(runId: string, binding: ScheduledTerminalBinding) {
    return this.request<ScheduledRun>({ op: "put-binding", runId, binding });
  }
  dailyOverviewRuns(windowSince: string, baselineSince: string) {
    return this.request<ScheduledDailyOverviewRunsResult>({
      op: "daily-overview-runs",
      windowSince,
      baselineSince,
    });
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.closeWorker();
    return this.disposePromise;
  }

  private async closeWorker(): Promise<void> {
    if (this.closed) return;
    if (!this.failure)
      void this.request<boolean>({ op: "close" }).catch(() => undefined);
    this.closed = true;
    try {
      await finishWorkerShutdown(
        this.worker,
        this.workerExit,
        "scheduled_tasks_worker_close_timeout",
      );
    } finally {
      this.rejectAll(new Error("scheduled_tasks_store_closed"));
    }
  }

  private request<T extends ScheduledTaskWorkerResult>(
    command: ScheduledTaskWorkerRequest,
  ): Promise<T> {
    if (this.closed || (this.disposePromise && command.op !== "close"))
      return Promise.reject(new Error("scheduled_tasks_store_closed"));
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextRequestId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      try {
        this.worker.postMessage({ ...command, id });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  private fail(error: Error): void {
    this.failure ??= error;
    this.rejectAll(this.failure);
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}

function resolveWorkerEntry(env: NodeJS.ProcessEnv): URL {
  const configured = env.RUNWEAVE_SCHEDULED_TASKS_WORKER_ENTRY?.trim();
  if (configured) return pathToFileURL(path.resolve(configured));
  const current = fileURLToPath(import.meta.url);
  if (current.endsWith(".cjs")) {
    // Older desktop shells already provide the selected runtime's Activity
    // worker path. Use that same resource directory for runtime-only updates.
    const activityEntry = env.RUNWEAVE_ACTIVITY_WORKER_ENTRY?.trim();
    return pathToFileURL(
      path.join(
        path.dirname(activityEntry ? path.resolve(activityEntry) : current),
        "scheduled-tasks-sqlite-worker.cjs",
      ),
    );
  }
  return new URL(
    current.endsWith(".ts") ? "./sqlite-worker.ts" : "./sqlite-worker.js",
    import.meta.url,
  );
}

function createWorker(entry: URL, databasePath: string): Worker {
  if (!entry.pathname.endsWith(".ts"))
    return new Worker(entry, { workerData: { databasePath } });
  const bootstrap = [
    `require(${JSON.stringify(require.resolve("tsx/cjs"))});`,
    `require(${JSON.stringify(fileURLToPath(entry))});`,
  ].join("\n");
  return new Worker(bootstrap, { eval: true, workerData: { databasePath } });
}
