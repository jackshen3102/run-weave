import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type Database from "better-sqlite3";
import type { SupervisionDecisionSummary, TaskWatch } from "@runweave/shared/task-supervision";

export const failureHistoryDirectory = "failure-summaries";
export function historyFilename(watchId: string) {
  return createHash("sha256").update(watchId).digest("hex") + ".jsonl";
}
export interface SupervisionFailure {
  watchId: string;
  decisionId: string | null;
  at: string;
  code: string;
  durationMs: number | null;
}

type Decision = Pick<
  SupervisionDecisionSummary,
  "decisionId" | "createdAt" | "durationMs" | "outcome" | "delivery" | "deliveryBlock"
> & {
  verdict?: Pick<NonNullable<SupervisionDecisionSummary["verdict"]>, "exitReason">;
  assessment?: Pick<NonNullable<SupervisionDecisionSummary["assessment"]>, "holdReason">;
};

function decisionFailureCode(decision: Decision) {
  if (decision.deliveryBlock === "not_sent" || decision.deliveryBlock === "draft_unconfirmed")
    return decision.deliveryBlock;
  if (decision.delivery === "unknown") return "delivery_unknown";
  const exit = decision.verdict?.exitReason;
  if (
    exit &&
    [
      "runtime_error",
      "forbidden_violation",
      "no_progress",
      "external_blocker",
      "approval_required",
      "clarification_needed",
      "evidence_insufficient",
    ].includes(exit)
  )
    return exit;
  const hold = decision.assessment?.holdReason;
  if (hold && ["no_progress", "evidence_gap", "ambiguous_scores"].includes(hold)) return hold;
  return decision.outcome === "blocked" ? "blocked" : null;
}
function decisionFailure(watchId: string, decision: Decision): SupervisionFailure | undefined {
  const code = decisionFailureCode(decision);
  if (code)
    return {
      watchId,
      decisionId: decision.decisionId,
      at: decision.createdAt,
      code,
      durationMs: decision.durationMs,
    };
}

type PendingChange = { watchId: string; decision?: Decision };
type WatchState = Pick<TaskWatch, "status" | "pauseReason" | "updatedAt">;
export async function* supervisionFailures(
  db: Database.Database,
  watchId: string,
  pending: PendingChange[] = [],
): AsyncGenerator<SupervisionFailure> {
  const updates = new Map<string, Decision>();
  for (const change of pending) {
    if (change.watchId === watchId && change.decision)
      updates.set(change.decision.decisionId, change.decision);
  }
  const watch = db
    .prepare(
      `SELECT json_extract(body, '$.status') status,
    json_extract(body, '$.pauseReason') pauseReason, json_extract(body, '$.updatedAt') updatedAt
    FROM watches WHERE id=?`,
    )
    .get(watchId) as WatchState | undefined;
  const reason = watch?.pauseReason;
  const code =
    reason && ["interrupted", "continuation_limit", "delivery_unknown", "target_changed"].includes(reason)
      ? reason
      : watch?.status === "error"
        ? "watch_error"
        : null;
  if (code && watch) yield { watchId, decisionId: null, at: watch.updatedAt, code, durationMs: null };

  // Bound each synchronous SQLite read. Never select the input, raw verdict or watch body.
  const page = db.prepare(`SELECT seq, id AS decisionId,
    json_extract(summary,'$.createdAt') createdAt, json_extract(summary,'$.durationMs') durationMs,
    json_extract(summary,'$.outcome') outcome, json_extract(summary,'$.delivery') delivery,
    json_extract(summary,'$.deliveryBlock') deliveryBlock, json_extract(summary,'$.verdict.exitReason') exitReason,
    json_extract(summary,'$.assessment.holdReason') holdReason
    FROM decisions WHERE watch_id=? AND seq>? ORDER BY seq LIMIT 64`);
  let after = 0;
  for (;;) {
    const rows = page.all(watchId, after) as Array<
      Decision & {
        seq: number;
        exitReason: NonNullable<Decision["verdict"]>["exitReason"];
        holdReason: NonNullable<Decision["assessment"]>["holdReason"];
      }
    >;
    for (const row of rows) {
      after = row.seq;
      const decision = updates.get(row.decisionId) ?? {
        ...row,
        verdict: { exitReason: row.exitReason },
        assessment: { holdReason: row.holdReason },
      };
      updates.delete(row.decisionId);
      const failure = decisionFailure(watchId, decision);
      if (failure) yield failure;
    }
    if (rows.length < 64) break;
    await setImmediate();
  }
  for (const decision of updates.values()) {
    const failure = decisionFailure(watchId, decision);
    if (failure) yield failure;
  }
}

// Publish the compact source before the deleting transaction. On failure or restart,
// an existing watch takes precedence over a prepared archive; retry replaces it atomically.
export async function archiveSupervisionFailures(
  db: Database.Database,
  directory: string,
  watchId: string,
  pending: PendingChange[],
) {
  if (
    !db.prepare("SELECT 1 FROM watches WHERE id=?").get(watchId) &&
    !pending.some((c) => c.decision && c.watchId === watchId)
  )
    return;
  const dir = path.join(directory, failureHistoryDirectory);
  const destination = path.join(dir, historyFilename(watchId));
  const temp = destination + "." + randomUUID() + ".tmp";
  let file;
  try {
    for await (const fact of supervisionFailures(db, watchId, pending)) {
      if (!file) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        file = await open(temp, "wx", 0o600);
      }
      await file.writeFile(JSON.stringify(fact) + "\n");
    }
    if (!file) {
      await rm(destination, { force: true });
      return;
    }
    await file.sync();
    await file.close();
    await rename(temp, destination);
    if (process.platform !== "win32") {
      const parent = await open(dir, "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    }
  } finally {
    await file?.close();
    if (file) await rm(temp, { force: true });
  }
}
