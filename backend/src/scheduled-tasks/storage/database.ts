import {
  ScheduledExecutions,
  type ScheduledExecutionResult,
} from "./execution";
import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type {
  ScheduledExecutionLease,
  ScheduledRun,
  ScheduledTask,
  ScheduledTerminalBinding,
} from "@runweave/shared/scheduled-tasks";
import { logger } from "../../logging/index";
import { createScheduledRunRecord } from "../run-record";
import {
  InvalidScheduledRecord,
  parseTask,
  parseRun,
  type StoredRow,
} from "./validation";
import { migrateScheduledTasks } from "./migrations";
import { appendScheduledOutput, readScheduledOutput } from "./output";
import { archiveQuickInputRun } from "./run-archive";
import { queryDailyOverviewRuns } from "./daily-overview-runs";
import { listQuickInputRuns } from "./quick-input-runs";
import { createRuntimeStatusTriageRunInDb } from "./triage-runs";
import type {
  ScheduledDailyOverviewRunsResult,
  ScheduledOutputChunk,
} from "./worker-protocol";

const UNFINISHED = ["queued", "running", "stopping", "waiting"] as const;

export class ScheduledTaskDatabase {
  private readonly database: Database.Database;
  private readonly databasePath: string;
  private readonly executions: ScheduledExecutions;
  private readonly invalidRecords = new Set<string>();

  constructor(databasePath: string) {
    this.databasePath = databasePath;
    mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
    this.database = new Database(databasePath);
    this.executions = new ScheduledExecutions(
      this.database,
      (id) => this.requireRun(id),
      (run) => this.putRun(run),
      (row) => this.readBackground(row, parseRun),
    );
    this.database.pragma("busy_timeout = 5000");
    this.database.pragma("foreign_keys = ON");
    try {
      migrateScheduledTasks(this.database);
      this.database.pragma("journal_mode = WAL");
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  integrity(): boolean {
    return this.database.pragma("quick_check", { simple: true }) === "ok";
  }

  close(): void {
    this.database.close();
  }

  createTask(
    task: ScheduledTask,
    idempotencyKey: string,
    requestHash: string,
  ): ScheduledTask {
    return this.database.transaction(() => {
      const existing = this.readIdempotency("create-task", idempotencyKey);
      if (existing) {
        if (existing.requestHash !== requestHash)
          throw new Error("idempotency_conflict");
        return this.requireTask(existing.resourceId);
      }
      this.insertTask(task);
      this.insertIdempotency(
        "create-task",
        idempotencyKey,
        requestHash,
        task.id,
        task.createdAt,
      );
      return task;
    })();
  }

  replayCreate(requestHash: string, key: string): ScheduledTask | null {
    const existing = this.readIdempotency("create-task", key);
    if (!existing) return null;
    if (existing.requestHash !== requestHash) throw new Error("idempotency_conflict");
    return this.requireTask(existing.resourceId);
  }

  getTask(taskId: string): ScheduledTask | null {
    const row = this.database
      .prepare("SELECT * FROM scheduled_tasks WHERE id = ?")
      .get(taskId) as StoredRow | undefined;
    return row ? parseTask(row) : null;
  }

  listTasks(): ScheduledTask[] {
    return (
      this.database
        .prepare("SELECT * FROM scheduled_tasks ORDER BY rowid DESC")
        .all() as Array<StoredRow>
    ).map((row) => parseTask(row));
  }

  updateTask(
    task: ScheduledTask,
    expectedRevision: number,
  ): ScheduledTask {
    const result = this.database
      .prepare(
        `UPDATE scheduled_tasks SET revision = ?, name = ?, enabled = ?, next_run_at = ?, deleted_at = ?, payload_json = ? WHERE id = ? AND revision = ?`,
      )
      .run(
        task.revision,
        task.name,
        task.enabled ? 1 : 0,
        task.nextRunAt,
        task.deletedAt,
        JSON.stringify(task),
        task.id,
        expectedRevision,
      );
    if (result.changes !== 1) {
      if (!this.getTask(task.id)) throw new Error("scheduled_task_not_found");
      throw new Error("revision_conflict");
    }
    return task;
  }

  listDueTasks(through: string): ScheduledTask[] {
    return (
      this.database
        .prepare(
          `SELECT * FROM scheduled_tasks WHERE enabled = 1 AND deleted_at IS NULL AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at, id`,
        )
        .all(through) as Array<StoredRow>
    ).flatMap((row) => {
      const task = this.readBackground(row, parseTask);
      return task ? [task] : [];
    });
  }

  materializeScheduledRun(
    run: ScheduledRun,
    occurrenceKey: string,
    nextRunAt: string | null,
    taskRevision: number,
    expectedNextRunAt: string,
  ): ScheduledRun | null {
    return this.database.transaction(() => {
      const existing = this.database
        .prepare("SELECT * FROM scheduled_runs WHERE occurrence_key = ?")
        .get(occurrenceKey) as StoredRow | undefined;
      if (existing) return parseRun(existing);
      const task = this.requireTask(run.taskId);
      if (task.revision !== taskRevision) throw new Error("revision_conflict");
      if (
        !task.enabled ||
        task.deletedAt ||
        task.nextRunAt !== expectedNextRunAt
      )
        return null;
      const busy = this.findUnfinished(run.taskId);
      const stored = busy
        ? {
            ...run,
            status: "skipped" as const,
            finishedAt: run.dispatch?.evaluatedAt ?? new Date().toISOString(),
            error: { code: "busy", message: "An earlier run is still active" },
          }
        : run;
      this.insertRun(stored, occurrenceKey);
      const updated = {
        ...task,
        nextRunAt,
        enabled: task.schedule.kind === "once" ? false : task.enabled,
      };
      this.updateTaskRow(updated);
      return stored;
    })();
  }

  createManualRun(
    run: ScheduledRun,
    idempotencyKey: string,
    requestHash: string,
  ): ScheduledRun {
    return this.database.transaction(() => {
      const scope = `manual-run:${run.taskId}`;
      const existing = this.readIdempotency(scope, idempotencyKey);
      if (existing) {
        if (existing.requestHash !== requestHash)
          throw new Error("idempotency_conflict");
        return this.requireRun(existing.resourceId);
      }
      const busy = this.findUnfinished(run.taskId);
      if (busy) throw new Error(`run_busy:${busy.id}`);
      this.insertRun(run, `manual:${run.id}`);
      this.insertIdempotency(
        scope,
        idempotencyKey,
        requestHash,
        run.id,
        run.scheduledFor,
      );
      return run;
    })();
  }

  findQuickInputRun(
    quickInputId: string,
    projectId: string,
    idempotencyKey: string,
    requestHash: string,
  ): ScheduledRun | null {
    const existing = this.readIdempotency(
      `quick-input-run:${quickInputId}:${projectId}`,
      idempotencyKey,
    );
    if (!existing) return null;
    if (existing.requestHash !== requestHash)
      throw new Error("idempotency_conflict");
    return this.requireRun(existing.resourceId);
  }

  createQuickInputRun(
    candidate: ScheduledTask,
    cwd: string,
    idempotencyKey: string,
    requestHash: string,
  ): ScheduledRun {
    return this.database.transaction(() => {
      const origin = candidate.origin;
      if (origin?.kind !== "quick-input" || !origin.quickInputId)
        throw new Error("invalid_quick_input_task");
      const { quickInputId, projectId } = origin;
      const prior = this.findQuickInputRun(quickInputId, projectId, idempotencyKey, requestHash);
      if (prior) return prior;
      const row = this.database
        .prepare(
          `SELECT * FROM scheduled_tasks WHERE json_extract(payload_json, '$.origin.projectId') = ? AND deleted_at IS NULL
           AND json_valid(payload_json)
           AND json_extract(payload_json, '$.origin.kind') = 'quick-input'
           AND json_extract(payload_json, '$.origin.quickInputId') = ? LIMIT 1`,
        )
        .get(projectId, quickInputId) as StoredRow | undefined;
      const previous = row ? parseTask(row) : null;
      if (previous) {
        const busy = this.findUnfinished(previous.id);
        if (busy) throw new Error(`run_busy:${busy.id}`);
      }
      const task: ScheduledTask = previous
        ? { ...candidate, id: previous.id, revision: previous.revision + 1, createdAt: previous.createdAt }
        : candidate;
      if (previous) this.updateTaskRow(task);
      else this.insertTask(task);
      const run = createScheduledRunRecord(task, "manual", task.updatedAt, () => ({ kind: "project", projectId, cwd }));
      this.insertRun(run, `manual:${run.id}`);
      this.insertIdempotency(`quick-input-run:${quickInputId}:${projectId}`, idempotencyKey, requestHash, run.id, task.updatedAt);
      return run;
    })();
  }

  createRuntimeStatusTriageRun(candidate: ScheduledTask, idempotencyKey: string, requestHash: string): ScheduledRun {
    return createRuntimeStatusTriageRunInDb({
      database: this.database, databasePath: this.databasePath, candidate, idempotencyKey, requestHash,
      parseTask, requireRun: (id) => this.requireRun(id),
      readIdempotency: (scope, key) => this.readIdempotency(scope, key),
      insertIdempotency: (scope, key, hash, resourceId, createdAt) => this.insertIdempotency(scope, key, hash, resourceId, createdAt),
      findUnfinished: (taskId) => this.findUnfinished(taskId),
      insertTask: (task) => this.insertTask(task), updateTaskRow: (task) => this.updateTaskRow(task),
      insertRun: (run, key) => this.insertRun(run, key),
    });
  }

  getRun(runId: string): ScheduledRun | null {
    const row = this.database
      .prepare("SELECT * FROM scheduled_runs WHERE id = ?")
      .get(runId) as StoredRow | undefined;
    return row ? parseRun(row) : null;
  }

  previousFinishedRun(runId: string): ScheduledRun | null {
    const current = this.requireRun(runId);
    const row = this.database.prepare(
      `SELECT * FROM scheduled_runs WHERE task_id = ? AND id != ?
       AND status IN ('completed', 'failed', 'cancelled') AND scheduled_for < ?
       ORDER BY scheduled_for DESC, id DESC LIMIT 1`,
    ).get(current.taskId, current.id, current.scheduledFor) as StoredRow | undefined;
    return row ? this.readBackground(row, parseRun) : null;
  }

  listRuns(taskId: string): ScheduledRun[] {
    return (
      this.database
        .prepare(
          "SELECT * FROM scheduled_runs WHERE task_id = ? ORDER BY scheduled_for DESC, id DESC",
        )
        .all(taskId) as Array<StoredRow>
    ).map((row) => parseRun(row));
  }

  listQuickInputRuns(
    projectId?: string,
    finishedSince?: string,
    unfinishedOnly = false,
  ): ScheduledRun[] {
    return listQuickInputRuns(this.database, projectId, finishedSince, unfinishedOnly, (row) =>
      this.readBackground(row, parseRun),
    );
  }

  listRecentlyFinishedRuns(since: string): ScheduledRun[] {
    return (
      this.database
        .prepare(
          "SELECT * FROM scheduled_runs WHERE status IN ('completed', 'failed') AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.finishedAt') END >= ? ORDER BY id",
        )
        .all(since) as StoredRow[]
    ).flatMap((row) => {
      const run = this.readBackground(row, parseRun);
      return run ? [run] : [];
    });
  }

  dailyOverviewRuns(
    windowSince: string,
    baselineSince: string,
  ): ScheduledDailyOverviewRunsResult {
    return queryDailyOverviewRuns(
      this.database,
      windowSince,
      baselineSince,
      (row) => this.readBackground(row, parseTask),
      (row) => this.readBackground(row, parseRun),
    );
  }

  claimNextRun(
    ownerId: string,
    now: string,
    budget?: ScheduledRun["executionBudget"],
  ): ScheduledRun | null {
    return this.database.transaction(() => {
      this.executions.advance(now);
      const rows = this.database
        .prepare(
          "SELECT * FROM scheduled_runs WHERE status = 'queued' ORDER BY created_at, id",
        )
        .iterate() as IterableIterator<StoredRow>;
      let run: ScheduledRun | null = null;
      for (const row of rows) {
        run = this.readBackground(row, parseRun);
        if (run) break;
      }
      // Close the iterator before writing or committing this transaction.
      if (!run) return null;
      return this.executions.claim(run, ownerId, now, budget);
    })();
  }

  listAttempts(runId: string) {
    this.requireRun(runId);
    return this.executions.attempts(runId);
  }
  setRunThread(runId: string, ownerId: string, threadId: string) { return this.executions.thread(runId, ownerId, threadId); }
  setRunExecutionLease(runId: string, ownerId: string, executionLease: ScheduledExecutionLease | null) { return this.executions.lease(runId, ownerId, executionLease); }
  adoptRestartableRuns(currentOwnerId: string) { return this.executions.adoptRestartable(currentOwnerId); }
  finishExecution(runId: string, ownerId: string, result: ScheduledExecutionResult) { return this.executions.finish(runId, ownerId, result); }
  advanceContinuations(now: string) { this.executions.advance(now); return true; }
  continueRun(runId: string, revision: number, key: string, now: string, reply?: string) {
    return this.executions.continueNow(runId, revision, key, now, reply);
  }

  archiveQuickInputRun(runId: string, now: string): ScheduledRun {
    return archiveQuickInputRun(this.requireRun(runId), now, (run) => this.putRun(run));
  }

  putRun(run: ScheduledRun): ScheduledRun {
    // Execution/attachment writers may hold a snapshot from before archiving.
    const stored = this.requireRun(run.id);
    const archivedAt = stored.archivedAt;
    run = { ...run, revision: (stored.revision ?? 0) + 1 };
    delete run.attempts;
    if (archivedAt) run = { ...run, archivedAt };
    const terminal =
      ["completed", "failed", "cancelled", "skipped"].includes(run.status) ||
      (run.status === "waiting" && Boolean(run.continuation?.nextAt));
    const result = terminal
      ? this.database
          .prepare(
            "UPDATE scheduled_runs SET status = ?, owner_id = NULL, owner_pid = NULL, payload_json = ? WHERE id = ?",
          )
          .run(run.status, JSON.stringify(run), run.id)
      : this.database
          .prepare(
            "UPDATE scheduled_runs SET status = ?, payload_json = ? WHERE id = ?",
          )
          .run(run.status, JSON.stringify(run), run.id);
    if (result.changes !== 1) throw new Error("scheduled_run_not_found");
    return run;
  }

  setRunOwnerPid(runId: string, ownerId: string, ownerPid: number): boolean {
    const result = this.database
      .prepare(
        "UPDATE scheduled_runs SET owner_pid = ? WHERE id = ? AND owner_id = ? AND status IN ('running', 'stopping')",
      )
      .run(ownerPid, runId, ownerId);
    if (result.changes !== 1) throw new Error("scheduled_run_not_owned");
    return true;
  }

  recoverInterruptedRuns(
    now: string,
    ownerId: string,
    preserveRestartable = false,
    activeRunIds?: string[],
  ): ScheduledRun[] {
    return this.executions.recover(now, ownerId, preserveRestartable, activeRunIds);
  }

  requestRunStop(runId: string, now: string): ScheduledRun {
    return this.database.transaction(() => {
      const run = this.requireRun(runId);
      if (
        run.status === "queued" ||
        (run.status === "waiting" && run.continuation?.nextAt)
      ) {
        return this.putRun({
          ...run,
          status: "cancelled",
          ...(run.continuation
            ? {
                continuation: {
                  ...run.continuation,
                  nextAt: null,
                  stopReason: "已停止自动继续。",
                },
              }
            : {}),
          finishedAt: now,
          error: { code: "cancelled", message: "Cancelled before execution" },
        });
      }
      if (run.status === "running") {
        return this.putRun({ ...run, status: "stopping" });
      }
      return run;
    })();
  }

  appendOutput(runId: string, text: string, maxBytes: number): boolean {
    return appendScheduledOutput(this.database, runId, text, maxBytes);
  }

  readOutput(
    runId: string,
    offset: number,
    maxBytes: number,
  ): ScheduledOutputChunk {
    return readScheduledOutput(this.database, runId, offset, maxBytes);
  }

  putBinding(runId: string, binding: ScheduledTerminalBinding): ScheduledRun {
    const run = this.requireRun(runId);
    return this.putRun({ ...run, terminalBinding: binding });
  }

  private readBackground<T>(
    row: StoredRow,
    parse: (row: StoredRow) => T,
  ): T | null {
    try {
      const value = parse(row);
      this.invalidRecords.delete(row.id);
      return value;
    } catch (error) {
      if (!(error instanceof InvalidScheduledRecord)) throw error;
      if (!this.invalidRecords.has(row.id)) {
        logger.warn("scheduled-tasks.storage.record.invalid", {
          component: "scheduled-tasks",
          message: "Invalid persisted record skipped; original data retained",
          recordKind: error.kind,
          recordId: row.id,
          field: error.field,
        });
        this.invalidRecords.add(row.id);
      }
      return null;
    }
  }

  private insertTask(task: ScheduledTask): void {
    this.database
      .prepare(
        `INSERT INTO scheduled_tasks(id, revision, name, enabled, next_run_at, deleted_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        task.revision,
        task.name,
        task.enabled ? 1 : 0,
        task.nextRunAt,
        task.deletedAt,
        JSON.stringify(task),
      );
  }

  private updateTaskRow(task: ScheduledTask): void {
    this.database
      .prepare(
        `UPDATE scheduled_tasks SET revision = ?, name = ?, enabled = ?, next_run_at = ?, deleted_at = ?, payload_json = ? WHERE id = ?`,
      )
      .run(
        task.revision,
        task.name,
        task.enabled ? 1 : 0,
        task.nextRunAt,
        task.deletedAt,
        JSON.stringify(task),
        task.id,
      );
  }

  private insertRun(run: ScheduledRun, occurrenceKey: string): void {
    this.database
      .prepare(
        `INSERT INTO scheduled_runs(id, task_id, status, trigger_kind, scheduled_for, occurrence_key, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.taskId,
        run.status,
        run.trigger,
        run.scheduledFor,
        occurrenceKey,
        run.scheduledFor,
        JSON.stringify(run),
      );
  }

  private findUnfinished(taskId: string): ScheduledRun | null {
    const placeholders = UNFINISHED.map(() => "?").join(",");
    const row = this.database
      .prepare(
        `SELECT * FROM scheduled_runs WHERE task_id = ? AND status IN (${placeholders}) ORDER BY created_at LIMIT 1`,
      )
      .get(taskId, ...UNFINISHED) as StoredRow | undefined;
    return row ? parseRun(row) : null;
  }

  private requireTask(taskId: string): ScheduledTask {
    const task = this.getTask(taskId);
    if (!task) throw new Error("scheduled_task_not_found");
    return task;
  }

  private requireRun(runId: string): ScheduledRun {
    const run = this.getRun(runId);
    if (!run) throw new Error("scheduled_run_not_found");
    return run;
  }

  private readIdempotency(
    scope: string,
    key: string,
  ): { requestHash: string; resourceId: string } | null {
    const row = this.database
      .prepare(
        "SELECT request_hash, resource_id FROM scheduled_idempotency WHERE scope = ? AND idempotency_key = ?",
      )
      .get(scope, key) as
      | { request_hash: string; resource_id: string }
      | undefined;
    return row
      ? { requestHash: row.request_hash, resourceId: row.resource_id }
      : null;
  }

  private insertIdempotency(
    scope: string,
    key: string,
    requestHash: string,
    resourceId: string,
    now: string,
  ): void {
    this.database
      .prepare(
        "INSERT INTO scheduled_idempotency(scope, idempotency_key, request_hash, resource_id, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(scope, key, requestHash, resourceId, now);
  }
}
