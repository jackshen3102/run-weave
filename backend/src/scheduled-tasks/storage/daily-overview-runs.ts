import type Database from "better-sqlite3";
import type { DailyAbnormalTaskItem } from "@runweave/shared/daily-overview";
import type { ScheduledRun, ScheduledTask } from "@runweave/shared/scheduled-tasks";
import type { StoredRow } from "./validation";
import type {
  ScheduledDailyBaselineRun,
  ScheduledDailyOverviewRunsResult,
} from "./worker-protocol";

const SUMMARY_EXCERPT_MAX_CHARS = 2_000;

function computeDurationMs(
  startedAt: string | null,
  finishedAt: string | null,
): number | null {
  if (!startedAt || !finishedAt) return null;
  const start = Date.parse(startedAt);
  const finish = Date.parse(finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(finish) || finish < start) {
    return null;
  }
  return finish - start;
}

function isRunAbnormal(run: ScheduledRun): boolean {
  if (
    run.status === "failed" ||
    run.status === "waiting" ||
    run.status === "skipped"
  ) {
    return true;
  }
  return run.outcome === "blocked" || run.outcome === "failed";
}

function isRunNormalSuccess(run: ScheduledRun): boolean {
  return (
    run.status === "completed" &&
    (run.outcome === "succeeded" || run.outcome === undefined)
  );
}

function runEffectiveTime(run: ScheduledRun): string {
  return run.finishedAt ?? run.startedAt ?? run.scheduledFor;
}

export function queryDailyOverviewRuns(
  database: Database.Database,
  windowSince: string,
  baselineSince: string,
  parseTaskRow: (row: StoredRow) => ScheduledTask | null,
  parseRunRow: (row: StoredRow) => ScheduledRun | null,
): ScheduledDailyOverviewRunsResult {
  const taskRows = database
    .prepare(
      `SELECT * FROM scheduled_tasks
       WHERE deleted_at IS NULL
         AND enabled = 1
         AND json_valid(payload_json)
         AND COALESCE(json_extract(payload_json, '$.origin.kind'), '') != 'quick-input'`,
    )
    .all() as StoredRow[];

  const enabledTasks = new Map<string, ScheduledTask>();
  for (const row of taskRows) {
    const task = parseTaskRow(row);
    if (task && task.enabled && !task.deletedAt && !task.origin) {
      enabledTasks.set(task.id, task);
    }
  }

  let succeededTaskCount = 0;
  const abnormalTasks: DailyAbnormalTaskItem[] = [];

  if (enabledTasks.size > 0) {
    const latestRunRows = database
      .prepare(
        `WITH ranked AS (
           SELECT r.*,
                  ROW_NUMBER() OVER (PARTITION BY r.task_id ORDER BY r.scheduled_for DESC, r.id DESC) AS rn
           FROM scheduled_runs r
           JOIN scheduled_tasks t ON t.id = r.task_id
           WHERE t.deleted_at IS NULL
             AND t.enabled = 1
             AND json_valid(t.payload_json)
             AND COALESCE(json_extract(t.payload_json, '$.origin.kind'), '') != 'quick-input'
         )
         SELECT id, task_id, status, trigger_kind, scheduled_for, occurrence_key, created_at, owner_id, owner_pid, payload_json
         FROM ranked
         WHERE rn = 1`,
      )
      .all() as StoredRow[];

    for (const row of latestRunRows) {
      const run = parseRunRow(row);
      if (!run) continue;
      const task = enabledTasks.get(run.taskId);
      if (!task) continue;
      const effectiveAt = runEffectiveTime(run);
      const inWindow = effectiveAt >= windowSince || run.status === "waiting";
      if (isRunAbnormal(run) && inWindow) {
        abnormalTasks.push({
          taskId: task.id,
          name: task.name,
          provider: task.provider,
          schedule: task.schedule,
          run: {
            runId: run.id,
            status: run.status,
            outcome: run.outcome ?? null,
            scheduledFor: run.scheduledFor,
            startedAt: run.startedAt,
            finishedAt: run.finishedAt,
            durationMs: computeDurationMs(run.startedAt, run.finishedAt),
            latenessMs: run.dispatch?.latenessMs ?? null,
            summary: run.summary
              ? run.summary.slice(0, SUMMARY_EXCERPT_MAX_CHARS)
              : null,
            errorMessage: run.error?.message ?? null,
            recoverable: run.recoverable,
          },
        });
      } else if (isRunNormalSuccess(run) && effectiveAt >= windowSince) {
        succeededTaskCount += 1;
      }
    }
  }

  abnormalTasks.sort((a, b) =>
    b.run.scheduledFor.localeCompare(a.run.scheduledFor),
  );

  const baselineRows = database
    .prepare(
      `SELECT r.*
       FROM scheduled_runs r
       JOIN scheduled_tasks t ON t.id = r.task_id
       WHERE t.deleted_at IS NULL
         AND t.enabled = 1
         AND json_valid(t.payload_json)
         AND COALESCE(json_extract(t.payload_json, '$.origin.kind'), '') != 'quick-input'
         AND r.scheduled_for >= ?
       ORDER BY r.scheduled_for DESC, r.id DESC
       LIMIT 200`,
    )
    .all(baselineSince) as StoredRow[];

  const baselineRuns: ScheduledDailyBaselineRun[] = [];
  for (const row of baselineRows) {
    const run = parseRunRow(row);
    if (!run) continue;
    const task = enabledTasks.get(run.taskId);
    if (!task) continue;
    baselineRuns.push({
      taskId: task.id,
      taskName: task.name,
      provider: task.provider,
      runId: run.id,
      scheduledFor: run.scheduledFor,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      durationMs: computeDurationMs(run.startedAt, run.finishedAt),
      latenessMs: run.dispatch?.latenessMs ?? null,
      status: run.status,
      outcome: run.outcome ?? null,
      summaryExcerpt: run.summary
        ? run.summary.slice(0, SUMMARY_EXCERPT_MAX_CHARS)
        : null,
      errorCode: run.error?.code ?? null,
      errorMessage: run.error?.message
        ? run.error.message.slice(0, SUMMARY_EXCERPT_MAX_CHARS)
        : null,
    });
  }

  return {
    totalEnabledTaskCount: enabledTasks.size,
    succeededTaskCount,
    abnormalTasks,
    baselineRuns,
  };
}
