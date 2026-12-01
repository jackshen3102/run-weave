import type Database from "better-sqlite3";
import type {
  ScheduledRun,
  ScheduledTask,
} from "@runweave/shared/scheduled-tasks";
import { taskWorkspace } from "../execution-context";
import { createScheduledRunRecord } from "../run-record";
import type { StoredRow } from "./validation";

export function createRuntimeStatusTriageRunInDb(args: {
  database: Database.Database;
  databasePath: string;
  candidate: ScheduledTask;
  idempotencyKey: string;
  requestHash: string;
  parseTask: (row: StoredRow) => ScheduledTask;
  requireRun: (runId: string) => ScheduledRun;
  readIdempotency: (
    scope: string,
    key: string,
  ) => { requestHash: string; resourceId: string } | null;
  insertIdempotency: (
    scope: string,
    key: string,
    requestHash: string,
    resourceId: string,
    createdAt: string,
  ) => void;
  findUnfinished: (taskId: string) => ScheduledRun | null;
  insertTask: (task: ScheduledTask) => void;
  updateTaskRow: (task: ScheduledTask) => void;
  insertRun: (run: ScheduledRun, occurrenceKey: string) => void;
}): ScheduledRun {
  const { database, databasePath, candidate, idempotencyKey, requestHash } =
    args;
  return database.transaction(() => {
    if (candidate.origin?.kind !== "runtime-status-triage") {
      throw new Error("invalid_triage_task");
    }
    const { incidentId } = candidate.origin;
    const scope = `runtime-status-triage:${incidentId}`;
    const prior = args.readIdempotency(scope, idempotencyKey);
    if (prior) {
      if (prior.requestHash !== requestHash) {
        throw new Error("idempotency_conflict");
      }
      return args.requireRun(prior.resourceId);
    }

    const row = database
      .prepare(
        `SELECT * FROM scheduled_tasks WHERE deleted_at IS NULL
         AND json_valid(payload_json)
         AND json_extract(payload_json, '$.origin.kind') = 'runtime-status-triage'
         AND json_extract(payload_json, '$.origin.incidentId') = ? LIMIT 1`,
      )
      .get(incidentId) as StoredRow | undefined;
    const previous = row ? args.parseTask(row) : null;
    if (previous) {
      const busy = args.findUnfinished(previous.id);
      if (busy) throw new Error(`run_busy:${busy.id}`);
    }
    const task: ScheduledTask = previous
      ? {
          ...candidate,
          id: previous.id,
          revision: previous.revision + 1,
          createdAt: previous.createdAt,
        }
      : candidate;
    if (previous) args.updateTaskRow(task);
    else args.insertTask(task);

    const run = createScheduledRunRecord(task, "manual", task.updatedAt, (id) =>
      taskWorkspace(databasePath, id),
    );
    args.insertRun(run, `manual:${run.id}`);
    args.insertIdempotency(
      scope,
      idempotencyKey,
      requestHash,
      run.id,
      task.updatedAt,
    );
    return run;
  })();
}
