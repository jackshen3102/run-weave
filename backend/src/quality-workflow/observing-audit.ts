import fs from "node:fs";
import Database from "better-sqlite3";
import type { QualityIssue } from "@runweave/shared/quality-workflow";
import { classifyObservation, normalizeToken, type RecentQualityFault, type ActiveEvolutionIssueRef } from "./observing-recurrence";
export type { RecentQualityFault, ActiveEvolutionIssueRef } from "./observing-recurrence";
import type { DailyObservationGroup } from "@runweave/shared/daily-overview";

export function queryRecentQualityFaults(
  db: Database.Database,
  sinceIso: string,
): RecentQualityFault[] {
  const stmt = db.prepare(`
    SELECT receiveId, receivedAt, body
    FROM events
    WHERE receivedAt >= ?
      AND (
        CASE
          WHEN json_valid(body) THEN (
            json_extract(body, '$.stage') IN ('failed', 'rejected', 'unknown')
            OR json_extract(body, '$.action') IN ('backend_incident', 'desktop_incident')
            OR (
              typeof(json_extract(body, '$.status')) IN ('integer', 'real')
              AND json_extract(body, '$.status') >= 500
            )
          )
          ELSE 0
        END
      ) = 1
    ORDER BY receiveId DESC
  `);
  const faults: RecentQualityFault[] = [];
  for (const row of stmt.iterate(sinceIso) as Iterable<{ receiveId: number; receivedAt: string; body: string }>) {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(row.body) as Record<string, unknown>;
    } catch {
      continue;
    }
    const action = typeof ev.action === "string" ? ev.action : "";
    const stage = typeof ev.stage === "string" ? ev.stage : "";
    const status = typeof ev.status === "number" ? ev.status : null;
    const isFault =
      stage === "failed" ||
      stage === "rejected" ||
      stage === "unknown" ||
      action === "backend_incident" ||
      action === "desktop_incident" ||
      (status !== null && status >= 500);
    if (!isFault) continue;
    faults.push({
      receiveId: row.receiveId,
      at: typeof ev.at === "string" ? ev.at : row.receivedAt,
      receivedAt: row.receivedAt,
      action,
      stage,
      failureCode: normalizeToken(ev.failureCode),
      projectId: normalizeToken(ev.projectId),
      sourceRevision: normalizeToken(ev.sourceRevision),
      buildId: normalizeToken(ev.buildId),
      groupKey: typeof ev.groupKey === "string" ? ev.groupKey : null,
      status,
    });
  }
  return faults;
}

export function readActiveEvolutionIssueRefs(
  ledgerPath: string,
  sinceIso: string,
): { ok: true; issues: ActiveEvolutionIssueRef[] } | { ok: false } {
  if (!fs.existsSync(ledgerPath)) return { ok: true, issues: [] };
  let db: Database.Database | null = null;
  try {
    db = new Database(ledgerPath, { readonly: true, fileMustExist: true, timeout: 2000 });
    const hasIssues = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='issues' LIMIT 1")
      .get();
    if (!hasIssues) return { ok: false };
    const rows = db
      .prepare(
        `SELECT fingerprint, failure_class, root_cause_key, title, last_seen_at
         FROM issues
         WHERE status != 'verified' AND last_seen_at >= ?`,
      )
      .all(sinceIso) as Array<{
      fingerprint: string;
      failure_class: string;
      root_cause_key: string;
      title: string;
      last_seen_at: string;
    }>;
    return {
      ok: true,
      issues: rows.map((r) => ({
        fingerprint: String(r.fingerprint),
        failureClass: String(r.failure_class),
        rootCauseKey: String(r.root_cause_key),
        title: String(r.title),
        lastSeenAt: String(r.last_seen_at),
      })),
    };
  } catch {
    return { ok: false };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

export function classifyOverdueObservingBreakdown(params: {
  overdueIssues: readonly QualityIssue[];
  recentFaults: readonly RecentQualityFault[];
  activeEvoIssues: readonly ActiveEvolutionIssueRef[];
}) {
  const grouped = new Map<string, DailyObservationGroup>();
  let closableCount = 0;
  let recurringCount = 0;
  for (const issue of params.overdueIssues) {
    const { status, label } = classifyObservation(issue, params.recentFaults, params.activeEvoIssues);
    if (status === "closable") {
      closableCount++;
      continue;
    }
    const group = grouped.get(label) ?? { label, recurring: 0, review: 0 };
    group[status]++;
    if (status === "recurring") recurringCount++;
    grouped.set(label, group);
  }
  const groups = [...grouped.values()].sort((a, b) => b.recurring - a.recurring || b.review - a.review);
  return { closableCount, recurringCount, groups };
}
