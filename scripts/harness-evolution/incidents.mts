import { harnessReviewUrl } from "../../backend/src/daily-overview/harness-facts-reader.ts";
import { deriveCodeReviewBlockKind, type CodeReviewPhase } from "../../packages/shared/src/terminal/code-review.ts";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { EVAL_SUITES, openIncidentDb, stateHome } from "./private-store.mts";

const edges = {
  detected: ["case_synthesized", "verified_non_recurring", "unverifiable_dormant"],
  case_synthesized: ["reproduced", "unverifiable_dormant"],
  reproduced: ["fix_in_progress"],
  fix_in_progress: ["pr_open", "circuit_broken"],
  pr_open: ["merged", "dismissed"],
  merged: ["deployed_verified", "active_regression"],
  active_regression: ["fix_in_progress"],
  deployed_verified: [],
  circuit_broken: [],
  dismissed: [],
  verified_non_recurring: ["detected"],
  unverifiable_dormant: ["detected"],
} as const;
export type IncidentStatus = keyof typeof edges;
export function incidentSummary(row: Record<string, unknown>) {
  if (
    typeof row.failureFingerprint !== "string" ||
    !/^[0-9a-f]{64}$/.test(row.failureFingerprint) ||
    typeof row.status !== "string" ||
    !Object.hasOwn(edges, row.status) ||
    typeof row.updatedAt !== "string" ||
    !Number.isFinite(Date.parse(row.updatedAt))
  )
    throw new Error("Invalid incident metadata");
  return {
    suite:
      typeof row.suite === "string" && [...EVAL_SUITES, "all", "terminal-state"].includes(row.suite)
        ? row.suite
        : null,
    status: row.status,
    prUrl: harnessReviewUrl(row.prUrl),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}
export interface EvolutionIncident {
  failureFingerprint: string;
  suite: string;
  failureClass: string;
  codeOrRule: string;
  targetKey: string;
  status: IncidentStatus;
  occurrences: number;
  firstSeenAt: string;
  lastSeenAt: string;
  updatedAt: string;
  caseId: string | null;
  beforeRunId: string | null;
  prUrl: string | null;
}
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export function failureFingerprint(
  suite: string,
  failureClass: string,
  codeOrRule: string,
  targetKey: string,
) {
  return digest(JSON.stringify([suite, failureClass, codeOrRule, targetKey]));
}
export function readIncident(db: DatabaseSync, fingerprint: string): EvolutionIncident {
  const row = db.prepare("SELECT * FROM incidents WHERE failureFingerprint=?").get(fingerprint);
  if (!row) throw new Error("Unknown incident");
  return row as unknown as EvolutionIncident;
}
export function transitionIncident(
  db: DatabaseSync,
  fingerprint: string,
  from: IncidentStatus,
  to: IncidentStatus,
  evidence: { caseId?: string; beforeRunId?: string; prUrl?: string } = {},
  at = new Date().toISOString(),
) {
  if (!(edges[from] as readonly IncidentStatus[]).includes(to))
    throw new Error(`Illegal transition ${from} -> ${to}`);
  if ((to === "case_synthesized" && !evidence.caseId) || (to === "reproduced" && !evidence.beforeRunId))
    throw new Error("Missing case or baseline evidence");
  if (evidence.prUrl !== undefined && !harnessReviewUrl(evidence.prUrl)) throw new Error("Invalid PR URL");
  const result = db
    .prepare(
      `UPDATE incidents SET status=?,updatedAt=?,caseId=coalesce(?,caseId),
    beforeRunId=coalesce(?,beforeRunId),prUrl=coalesce(?,prUrl) WHERE failureFingerprint=? AND status=?`,
    )
    .run(
      to,
      at,
      evidence.caseId ?? null,
      evidence.beforeRunId ?? null,
      evidence.prUrl ?? null,
      fingerprint,
      from,
    );
  if (!result.changes) throw new Error("Incident status changed");
}

function safeCode(value: unknown) {
  if (typeof value !== "string" || !value) return "unspecified";
  return /^[a-z][a-z0-9_-]{0,63}$/i.test(value) &&
    !/gh[pousr]_|github_pat_|glpat-|sk-|token|secret/i.test(value)
    ? value
    : digest(value);
}

export function classify(source: string, body: Record<string, unknown>) {
  if (source === "scheduled") {
    if (typeof body.taskId !== "string" || !body.taskId) return;
    const failed = body.status === "failed" || body.outcome === "failed" || body.outcome === "blocked";
    const healthy = body.status === "completed" && (body.outcome == null || body.outcome === "succeeded");
    if (!failed && !healthy) return;
    return {
      suite: "task-supervision",
      failureClass: "scheduled",
      targetKey: digest("task:" + body.taskId),
      code: failed ? safeCode(body.errorCode ?? body.outcome ?? body.status) : null,
      healthy,
      time: body.finishedAt ?? body.scheduledFor,
    };
  }
  if ((source === "supervision" || source === "supervision_success") && typeof body.watchId === "string")
    return {
      suite: "task-supervision",
      failureClass: "supervision",
      targetKey: digest(
        JSON.stringify(["supervision", body.watchId, body.decisionId == null ? "watch" : "decision"]),
      ),
      code: source === "supervision_success" ? null : safeCode(body.code),
      healthy: source === "supervision_success",
      time: body.at,
    };
  if (source === "code_review") {
    const phase = typeof body.phase === "string" ? (body.phase as CodeReviewPhase) : undefined;
    if (!phase) return;
    const errorCode = typeof body.errorCode === "string" ? body.errorCode : null;
    const blockKind =
      typeof body.blockKind === "string"
        ? body.blockKind
        : deriveCodeReviewBlockKind({ phase, error: errorCode ? { code: errorCode, message: "" } : null });
    const isFault = blockKind === "runtime_fault";
    const isHealthy = phase === "completed" && !blockKind && body.stale !== true;
    if (!isFault && !isHealthy) return;
    const kind = body.kind === "plan" ? "plan" : "code";
    const provider = typeof body.reviewerProvider === "string" ? safeCode(body.reviewerProvider) : "codex";
    return {
      suite: "code-review-loop",
      failureClass: "code_review",
      targetKey: digest(JSON.stringify(["code_review", kind, provider])),
      code: isFault ? safeCode(errorCode ?? phase) : null,
      healthy: isHealthy,
      time: body.updatedAt ?? body.createdAt,
    };
  }
  if (source !== "eval" || body.status === "running") return;
  const suite =
    typeof body.suite === "string" && [...EVAL_SUITES, "all", "terminal-state"].includes(body.suite)
      ? body.suite
      : "unknown";
  const code =
    body.status === "abandoned_incomplete" || body.status === "integrity_failed"
      ? body.status
      : body.overallPassed === false
        ? typeof body.failureRuleKey === "string" && /^[0-9a-f]{64}$/.test(body.failureRuleKey)
          ? body.failureRuleKey
          : body.vetoTriggered === true
            ? "veto"
            : "eval_failed"
        : null;
  if (
    !code &&
    !(
      body.status === "completed" &&
      body.overallPassed === true &&
      body.liveExecutionObserved === true &&
      body.skipJudge !== true
    )
  )
    return;
  return {
    suite,
    failureClass: "eval",
    targetKey: digest(JSON.stringify(["eval", suite, safeCode(body.mode), body.evalTargetKey ?? null])),
    code,
    healthy: !code && body.liveExecutionObserved === true && body.skipJudge !== true,
    time: body.createdAt,
  };
}

export function harvestIncidents(
  options: { stateRoot?: string; indexPath?: string; minOccurrences?: number; now?: Date } = {},
) {
  const root = options.stateRoot ?? stateHome();
  const min = options.minOccurrences ?? 2;
  if (!Number.isSafeInteger(min) || min < 1) throw new Error("Invalid minOccurrences");
  const now = (options.now ?? new Date()).toISOString();
  const index = new DatabaseSync(options.indexPath ?? path.join(root, "harness-facts", "index.sqlite"), {
    readOnly: true,
  });
  try {
    if (index.prepare("PRAGMA user_version").get()?.user_version !== 1)
      throw new Error("Unsupported facts schema");
    const db = openIncidentDb(root);
    try {
      db.exec("BEGIN IMMEDIATE");
      const upsert =
        db.prepare(`INSERT INTO observations VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        targetKey=excluded.targetKey,suite=excluded.suite,codeOrRule=excluded.codeOrRule,fingerprint=excluded.fingerprint,at=excluded.at,healthy=excluded.healthy
        WHERE targetKey<>excluded.targetKey OR fingerprint IS NOT excluded.fingerprint OR healthy<>excluded.healthy OR at<>excluded.at`);
      const retract = db.prepare(
        "DELETE FROM observations WHERE id=? AND failureClass='eval' AND codeOrRule='abandoned_incomplete'",
      );
      for (const row of index
        .prepare(
          "SELECT source,id,body FROM facts WHERE source IN ('scheduled','supervision','supervision_success','eval','code_review')",
        )
        .iterate()) {
        const signal = classify(String(row.source), JSON.parse(String(row.body)));
        const id = digest(JSON.stringify([row.source, row.id]));
        if (row.source === "eval" && signal?.code !== "abandoned_incomplete") retract.run(id);
        if (!signal || typeof signal.time !== "string" || !Number.isFinite(Date.parse(signal.time))) continue;
        const { suite, failureClass, code, targetKey, healthy } = signal;
        const at = new Date(signal.time).toISOString();
        if (at > now) continue;
        upsert.run(
          id,
          targetKey,
          suite,
          failureClass,
          code,
          code ? failureFingerprint(suite, failureClass, code, targetKey) : null,
          at,
          Number(healthy),
        );
      }
      // Reconcile historical ghosts even if an older collector already replaced their observations.
      db.exec(`CREATE TEMP TABLE incomplete_counts AS SELECT i.failureFingerprint, count(o.id) AS n, min(o.at) AS firstAt, max(o.at) AS lastAt
        FROM incidents i LEFT JOIN observations o ON o.fingerprint=i.failureFingerprint
        WHERE i.failureClass='eval' AND i.codeOrRule='abandoned_incomplete' GROUP BY i.failureFingerprint`);
      db.prepare(
        `DELETE FROM incidents WHERE status='detected' AND failureFingerprint IN
        (SELECT failureFingerprint FROM incomplete_counts WHERE n < ?)`,
      ).run(min);
      db.prepare(
        `UPDATE incidents SET occurrences=c.n,firstSeenAt=coalesce(c.firstAt,firstSeenAt),
        lastSeenAt=coalesce(c.lastAt,lastSeenAt) FROM incomplete_counts c
        WHERE incidents.failureFingerprint=c.failureFingerprint AND c.n < ? AND incidents.occurrences<>c.n`,
      ).run(min);
      const reopened = `incidents.status IN ('verified_non_recurring','unverifiable_dormant') AND
        (excluded.lastSeenAt>incidents.lastSeenAt OR excluded.occurrences>incidents.occurrences)`;
      db.prepare(
        `INSERT INTO incidents(failureFingerprint,suite,failureClass,codeOrRule,targetKey,status,occurrences,firstSeenAt,lastSeenAt,updatedAt)
        SELECT fingerprint,suite,failureClass,codeOrRule,targetKey,'detected',count(*),min(at),max(at),?
        FROM observations WHERE fingerprint IS NOT NULL GROUP BY fingerprint HAVING count(*)>=?
        ON CONFLICT(failureFingerprint) DO UPDATE SET occurrences=excluded.occurrences,
          firstSeenAt=excluded.firstSeenAt,lastSeenAt=excluded.lastSeenAt,
          status=CASE WHEN ${reopened} THEN 'detected' ELSE incidents.status END,
          updatedAt=CASE WHEN ${reopened} THEN excluded.updatedAt ELSE incidents.updatedAt END
        WHERE occurrences<>excluded.occurrences OR lastSeenAt<>excluded.lastSeenAt OR firstSeenAt<>excluded.firstSeenAt`,
      ).run(now, min);
      const successes =
        db.prepare(`SELECT count(*) n FROM observations WHERE targetKey=? AND healthy=1 AND at>
        coalesce((SELECT max(at) FROM observations WHERE targetKey=? AND healthy=0 AND at>=?),?)`);
      const subsequent = db.prepare("SELECT count(*) n FROM observations WHERE targetKey=? AND at>?");
      for (const row of db.prepare("SELECT * FROM incidents WHERE status='detected'").all()) {
        const good = Number(
          successes.get(row.targetKey!, row.targetKey!, row.lastSeenAt!, row.lastSeenAt!)?.n,
        );
        const quietDays = (Date.parse(now) - Date.parse(String(row.lastSeenAt))) / 86400000;
        const state =
          good >= 5
            ? "verified_non_recurring"
            : quietDays >= 14 && Number(subsequent.get(row.targetKey!, row.lastSeenAt!)?.n) < 5
              ? "unverifiable_dormant"
              : null;
        if (state) transitionIncident(db, String(row.failureFingerprint), "detected", state, {}, now);
      }
      const incidents = db
        .prepare("SELECT * FROM incidents ORDER BY failureFingerprint")
        .all() as unknown as EvolutionIncident[];
      db.exec("COMMIT");
      return incidents;
    } finally {
      db.close();
    }
  } finally {
    index.close();
  }
}
