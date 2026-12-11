import fs from "node:fs";
import Database from "better-sqlite3";
import type { QualityIssue } from "@runweave/shared/quality-workflow";

export interface RecentQualityFault {
  receiveId: number;
  at: string;
  receivedAt: string;
  action: string;
  stage: string;
  failureCode: string | null;
  projectId: string | null;
  sourceRevision: string | null;
  sourceId: string | null;
  groupKey: string | null;
  status: number | null;
}

export interface ActiveEvolutionIssueRef {
  fingerprint: string;
  failureClass: string;
  rootCauseKey: string;
  title: string;
  lastSeenAt: string;
}

interface ParsedGroupKey {
  raw: string;
  projectId: string | null;
  action: string | null;
  failureCode: string | null;
  sourceRevision: string | null;
  sourceId: string | null;
}

function normalizeToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "unknown" || lower === "unassigned" || lower === "none" || lower === "null") {
    return null;
  }
  return trimmed;
}

function parseGroupKey(groupKey: string): ParsedGroupKey {
  const parts = groupKey.split("|");
  if (parts.length >= 3) {
    return {
      raw: groupKey,
      projectId: normalizeToken(parts[1]),
      action: normalizeToken(parts[2]),
      failureCode: normalizeToken(parts[4]),
      sourceRevision: normalizeToken(parts[5]),
      sourceId: normalizeToken(parts[6]),
    };
  }
  return {
    raw: groupKey,
    projectId: null,
    action: null,
    failureCode: normalizeToken(groupKey),
    sourceRevision: null,
    sourceId: null,
  };
}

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
      sourceId: normalizeToken(ev.sourceId),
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

function hasIssueRecurrence(
  issue: QualityIssue,
  recentFaults: readonly RecentQualityFault[],
  activeEvoIssues: readonly ActiveEvolutionIssueRef[],
): boolean {
  const parsed = parseGroupKey(issue.groupKey);
  const lastAtMs = Date.parse(issue.lastAt) || 0;

  for (const ev of recentFaults) {
    const evMs = Math.max(Date.parse(ev.at) || 0, Date.parse(ev.receivedAt) || 0);
    if (evMs <= lastAtMs) continue;
    if (ev.groupKey && ev.groupKey === issue.groupKey) return true;
    if (parsed.failureCode && ev.failureCode) {
      if (parsed.failureCode.toLowerCase() === ev.failureCode.toLowerCase()) return true;
    } else if (!parsed.failureCode && parsed.action && ev.action === parsed.action) {
      const sameProject = !parsed.projectId || !ev.projectId || parsed.projectId === ev.projectId;
      const sameSource = !parsed.sourceId || ev.sourceId === parsed.sourceId;
      const sameRevision = !parsed.sourceRevision || ev.sourceRevision === parsed.sourceRevision;
      if (
        sameProject &&
        sameSource &&
        sameRevision &&
        (ev.stage === "failed" || ev.stage === "rejected" || ev.stage === "unknown")
      ) {
        return true;
      }
    } else if (parsed.raw && (ev.failureCode === parsed.raw || ev.action === parsed.raw)) {
      return true;
    }
  }

  for (const evo of activeEvoIssues) {
    const evoLastMs = Date.parse(evo.lastSeenAt) || 0;
    if (evoLastMs <= lastAtMs) continue;
    const fcLower = evo.failureClass.toLowerCase();
    const rcLower = evo.rootCauseKey.toLowerCase();
    const titleLower = evo.title.toLowerCase();
    const issueIdLower = issue.issueId.toLowerCase();
    const groupLower = issue.groupKey.toLowerCase();

    const matchedByCode =
      parsed.failureCode !== null &&
      (fcLower === parsed.failureCode.toLowerCase() ||
        rcLower.includes(parsed.failureCode.toLowerCase()) ||
        titleLower.includes(parsed.failureCode.toLowerCase()));
    const matchedByGroupOrId =
      rcLower === groupLower ||
      fcLower === groupLower ||
      rcLower.includes(issueIdLower) ||
      evo.fingerprint.toLowerCase().includes(issueIdLower);
    if (matchedByCode || matchedByGroupOrId) return true;
  }

  return false;
}

export function classifyOverdueObservingBreakdown(params: {
  overdueIssues: readonly QualityIssue[];
  recentFaults: readonly RecentQualityFault[];
  activeEvoIssues: readonly ActiveEvolutionIssueRef[];
}): { closableCount: number; recurringCount: number } {
  let closableCount = 0;
  let recurringCount = 0;
  for (const issue of params.overdueIssues) {
    if (hasIssueRecurrence(issue, params.recentFaults, params.activeEvoIssues)) {
      recurringCount += 1;
    } else {
      closableCount += 1;
    }
  }
  return { closableCount, recurringCount };
}
