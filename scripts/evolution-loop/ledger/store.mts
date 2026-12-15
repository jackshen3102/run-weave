import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertOutsideGitRepo,
  loadBackendPackage,
  loadBetterSqlite3,
  resolveEvolutionRepoRoot,
  type SqliteDatabase,
} from "../harvester/paths.mts";
import {
  EVOLUTION_LEDGER_SCHEMA_VERSION,
  ISSUE_ALLOWED_TRANSITIONS,
  type AblationRunRecord,
  type DeployControlRecord,
  type DeploymentStatus,
  type EvolutionDeploymentRecord,
  type EvolutionIssueRecord,
  type EvolutionSignalRecord,
  type EvolutionSuiteName,
  type IssueStatus,
  type LeaseRecord,
  type LivingCaseLifecycle,
  type LivingCaseOracleKind,
  type LivingCaseOriginKind,
  type LivingCaseRecord,
  type SignalSeverity,
  type SourceWatermarkRecord,
} from "../types.mts";

export { assertOutsideGitRepo, loadBackendPackage, loadBetterSqlite3, resolveEvolutionRepoRoot };

const SEVERITY_BASE_WEIGHT: Record<SignalSeverity, number> = { p0: 500, p1: 200, p2: 80, info: 20 };

const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS source_watermarks (source TEXT PRIMARY KEY, cursor TEXT NOT NULL, epoch TEXT, updated_at TEXT NOT NULL);`,
  `CREATE TABLE IF NOT EXISTS signals (id TEXT PRIMARY KEY, source TEXT NOT NULL, suite TEXT NOT NULL, fingerprint TEXT NOT NULL, severity TEXT NOT NULL, is_healthy INTEGER NOT NULL, source_revision TEXT, occurred_at TEXT NOT NULL, payload_ref TEXT, metadata_json TEXT NOT NULL);`,
  `CREATE INDEX IF NOT EXISTS signals_fp_occurred_idx ON signals(fingerprint, occurred_at);`,
  `CREATE INDEX IF NOT EXISTS signals_source_occurred_idx ON signals(source, occurred_at);`,
  `CREATE TABLE IF NOT EXISTS issues (fingerprint TEXT PRIMARY KEY, suite TEXT NOT NULL, failure_class TEXT NOT NULL, root_cause_key TEXT NOT NULL, title TEXT NOT NULL, priority_score REAL NOT NULL, occurrences INTEGER NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, status TEXT NOT NULL, living_case_id TEXT, attempt_count INTEGER NOT NULL DEFAULT 0, pr_retry_count INTEGER NOT NULL DEFAULT 0, block_reason TEXT, strategy_escalation TEXT, cooldown_until TEXT, branch_name TEXT, pr_number INTEGER, pr_url TEXT, merge_commit_sha TEXT, deployment_id TEXT, deployed_revision TEXT, deployed_at TEXT, updated_at TEXT NOT NULL);`,
  `CREATE TABLE IF NOT EXISTS living_cases (case_id TEXT PRIMARY KEY, suite TEXT NOT NULL, source TEXT NOT NULL, origin_kind TEXT NOT NULL, oracle_kind TEXT NOT NULL, lifecycle TEXT NOT NULL, is_core_anchor INTEGER NOT NULL DEFAULT 0, consecutive_passes INTEGER NOT NULL DEFAULT 0, last_failed_at TEXT, last_seen_prod_at TEXT NOT NULL, snapshot_path TEXT, updated_at TEXT NOT NULL);`,
  `CREATE TABLE IF NOT EXISTS deployments (id TEXT PRIMARY KEY, target_commit_sha TEXT NOT NULL, update_mode TEXT NOT NULL, pr_numbers_json TEXT NOT NULL, issue_fingerprints_json TEXT NOT NULL, rollback_anchor_json TEXT NOT NULL, status TEXT NOT NULL, health_revision TEXT, rollback_reason TEXT, revert_pr_url TEXT, pre_metrics_json TEXT, post_metrics_json TEXT, started_at TEXT NOT NULL, finished_at TEXT);`,
  `CREATE TABLE IF NOT EXISTS deploy_control (id INTEGER PRIMARY KEY CHECK (id = 1), frozen_bad_commit TEXT, freeze_reason TEXT, revert_pr_url TEXT, updated_at TEXT NOT NULL);`,
  `CREATE TABLE IF NOT EXISTS ablation_runs (id TEXT PRIMARY KEY, target_path TEXT NOT NULL, hypothesis TEXT NOT NULL, baseline_pass_rate REAL NOT NULL, ablated_pass_rate REAL NOT NULL, latency_delta_ms REAL, decision TEXT NOT NULL, pr_url TEXT, ran_at TEXT NOT NULL);`,
  `CREATE TABLE IF NOT EXISTS leases (lease_key TEXT PRIMARY KEY, owner_pid INTEGER NOT NULL, owner_token TEXT NOT NULL, acquired_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, expires_at TEXT NOT NULL);`,
].join("\n");

export interface UpsertIssueFromSignalInput {
  signal: EvolutionSignalRecord;
  failureClass: string;
  rootCauseKey: string;
  title: string;
  impactScore?: number;
  livingCaseId?: string | null;
  now?: string;
}

export type IssueTransitionPatch = Partial<
  Pick<
    EvolutionIssueRecord,
    | "priorityScore" | "livingCaseId" | "attemptCount" | "prRetryCount" | "blockReason"
    | "strategyEscalation" | "cooldownUntil" | "branchName" | "prNumber" | "prUrl"
    | "mergeCommitSha" | "deploymentId" | "deployedRevision" | "deployedAt" | "updatedAt"
  >
>;

export interface IssueListFilter {
  status?: IssueStatus | readonly IssueStatus[];
  suite?: EvolutionSuiteName;
  deploymentId?: string;
  limit?: number;
}

export type LeaseAcquireResult =
  | { acquired: true; ownerToken: string; lease: LeaseRecord }
  | { acquired: false; holder: LeaseRecord };

type SqlRow = Record<string, unknown>;

export function defaultEvolutionLedgerPath(stateRoot?: string): string {
  const root = stateRoot?.trim() || process.env.RUNWEAVE_STATE_ROOT?.trim() || path.join(os.homedir(), ".runweave");
  return path.join(root, "evolution-loop", "ledger.sqlite");
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
}

const addSecondsIso = (iso: string, seconds: number) => new Date(Date.parse(iso) + seconds * 1000).toISOString();
const computePriorityScore = (severity: SignalSeverity, occurrences: number, impactScore = 0) =>
  (SEVERITY_BASE_WEIGHT[severity] ?? 80) +
  Math.min(200, Math.round(Math.log2(Math.max(1, occurrences) + 1) * 40)) +
  Math.max(0, Math.min(150, Math.round(impactScore)));
const nextEscalation = (cur: string | null) =>
  !cur ? "switch_heterogeneous_model" : cur === "switch_heterogeneous_model" ? "deep_root_cause_audit" : "decomposed_fix_strategy";
function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

const mapWatermark = (r: SqlRow): SourceWatermarkRecord => ({
  source: String(r.source), cursor: String(r.cursor), epoch: (r.epoch as string | null) ?? null, updatedAt: String(r.updated_at),
});
const mapSignal = (r: SqlRow): EvolutionSignalRecord => ({
  id: String(r.id), source: String(r.source), suite: String(r.suite) as EvolutionSuiteName, fingerprint: String(r.fingerprint),
  severity: String(r.severity) as SignalSeverity, isHealthy: Number(r.is_healthy) === 1,
  sourceRevision: (r.source_revision as string | null) ?? null, occurredAt: String(r.occurred_at),
  payloadRef: (r.payload_ref as string | null) ?? null, metadata: parseJson<Record<string, unknown>>(r.metadata_json, {}),
});
const mapIssue = (r: SqlRow): EvolutionIssueRecord => ({
  fingerprint: String(r.fingerprint), suite: String(r.suite) as EvolutionSuiteName,
  failureClass: String(r.failure_class), rootCauseKey: String(r.root_cause_key), title: String(r.title),
  priorityScore: Number(r.priority_score), occurrences: Number(r.occurrences),
  firstSeenAt: String(r.first_seen_at), lastSeenAt: String(r.last_seen_at), status: String(r.status) as IssueStatus,
  livingCaseId: (r.living_case_id as string | null) ?? null, attemptCount: Number(r.attempt_count),
  prRetryCount: Number(r.pr_retry_count), blockReason: (r.block_reason as string | null) ?? null,
  strategyEscalation: (r.strategy_escalation as string | null) ?? null, cooldownUntil: (r.cooldown_until as string | null) ?? null,
  branchName: (r.branch_name as string | null) ?? null, prNumber: r.pr_number == null ? null : Number(r.pr_number),
  prUrl: (r.pr_url as string | null) ?? null, mergeCommitSha: (r.merge_commit_sha as string | null) ?? null,
  deploymentId: (r.deployment_id as string | null) ?? null, deployedRevision: (r.deployed_revision as string | null) ?? null,
  deployedAt: (r.deployed_at as string | null) ?? null, updatedAt: String(r.updated_at),
});
const mapLivingCase = (r: SqlRow): LivingCaseRecord => ({
  caseId: String(r.case_id), suite: String(r.suite) as EvolutionSuiteName, source: String(r.source),
  originKind: String(r.origin_kind) as LivingCaseOriginKind, oracleKind: String(r.oracle_kind) as LivingCaseOracleKind,
  lifecycle: String(r.lifecycle) as LivingCaseLifecycle, isCoreAnchor: Number(r.is_core_anchor) === 1,
  consecutivePasses: Number(r.consecutive_passes), lastFailedAt: (r.last_failed_at as string | null) ?? null,
  lastSeenProdAt: String(r.last_seen_prod_at), snapshotPath: (r.snapshot_path as string | null) ?? null, updatedAt: String(r.updated_at),
});
const mapDeployment = (r: SqlRow): EvolutionDeploymentRecord => ({
  id: String(r.id), targetCommitSha: String(r.target_commit_sha), updateMode: String(r.update_mode),
  prNumbers: parseJson<number[]>(r.pr_numbers_json, []), issueFingerprints: parseJson<string[]>(r.issue_fingerprints_json, []),
  rollbackAnchor: parseJson<Record<string, unknown>>(r.rollback_anchor_json, {}), status: String(r.status) as DeploymentStatus,
  healthRevision: (r.health_revision as string | null) ?? null, rollbackReason: (r.rollback_reason as string | null) ?? null,
  revertPrUrl: (r.revert_pr_url as string | null) ?? null, preMetrics: parseJson<Record<string, unknown> | null>(r.pre_metrics_json, null),
  postMetrics: parseJson<Record<string, unknown> | null>(r.post_metrics_json, null),
  startedAt: String(r.started_at), finishedAt: (r.finished_at as string | null) ?? null,
});
const mapDeployControl = (r: SqlRow): DeployControlRecord => ({
  id: 1, frozenBadCommit: (r.frozen_bad_commit as string | null) ?? null,
  freezeReason: (r.freeze_reason as string | null) ?? null, revertPrUrl: (r.revert_pr_url as string | null) ?? null,
  updatedAt: String(r.updated_at),
});
const mapAblation = (r: SqlRow): AblationRunRecord => ({
  id: String(r.id), targetPath: String(r.target_path), hypothesis: String(r.hypothesis),
  baselinePassRate: Number(r.baseline_pass_rate), ablatedPassRate: Number(r.ablated_pass_rate),
  latencyDeltaMs: r.latency_delta_ms == null ? null : Number(r.latency_delta_ms),
  decision: String(r.decision) as AblationRunRecord["decision"], prUrl: (r.pr_url as string | null) ?? null, ranAt: String(r.ran_at),
});
const mapLease = (r: SqlRow): LeaseRecord => ({
  leaseKey: String(r.lease_key), ownerPid: Number(r.owner_pid), ownerToken: String(r.owner_token),
  acquiredAt: String(r.acquired_at), heartbeatAt: String(r.heartbeat_at), expiresAt: String(r.expires_at),
});

export class EvolutionLedgerStore {
  readonly ledgerPath: string;
  private readonly db: SqliteDatabase;

  constructor(ledgerPath = defaultEvolutionLedgerPath(), options?: { repoRoot?: string }) {
    this.ledgerPath = path.resolve(ledgerPath);
    assertOutsideGitRepo(this.ledgerPath, options?.repoRoot);
    const dir = path.dirname(this.ledgerPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch { /* best-effort */ }
    const Driver = loadBetterSqlite3(options?.repoRoot);
    this.db = new Driver(this.ledgerPath, { timeout: 5000 });
    try {
      try { fs.chmodSync(this.ledgerPath, 0o600); } catch { /* best-effort */ }
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("busy_timeout = 5000");
      this.db.pragma("foreign_keys = ON");
      const version = Number(this.db.pragma("user_version", { simple: true }) ?? 0);
      if (version === 0) {
        this.db.exec(SCHEMA_SQL);
        this.db.pragma(`user_version = ${EVOLUTION_LEDGER_SCHEMA_VERSION}`);
      } else if (version !== EVOLUTION_LEDGER_SCHEMA_VERSION) {
        throw new Error(`Unsupported evolution ledger schema version: ${version}`);
      }
      this.db.prepare("INSERT OR IGNORE INTO deploy_control VALUES (1, NULL, NULL, NULL, ?)").run(new Date().toISOString());
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  getWatermark(source: string): SourceWatermarkRecord | null {
    const row = this.db.prepare("SELECT * FROM source_watermarks WHERE source = ?").get(source) as SqlRow | undefined;
    return row ? mapWatermark(row) : null;
  }
  setWatermark(source: string, cursor: string, epoch: string | null = null, updatedAt = new Date().toISOString()): void {
    this.db.prepare("INSERT INTO source_watermarks VALUES (?, ?, ?, ?) ON CONFLICT(source) DO UPDATE SET cursor = excluded.cursor, epoch = excluded.epoch, updated_at = excluded.updated_at")
      .run(source, cursor, epoch, updatedAt);
  }

  upsertSignals(signals: readonly EvolutionSignalRecord[]): number {
    if (signals.length === 0) return 0;
    const stmt = this.db.prepare("INSERT OR IGNORE INTO signals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    let inserted = 0;
    this.db.transaction(() => {
      for (const s of signals) {
        inserted += stmt.run(s.id, s.source, s.suite, s.fingerprint, s.severity, s.isHealthy ? 1 : 0, s.sourceRevision ?? null, s.occurredAt, s.payloadRef ?? null, JSON.stringify(s.metadata ?? {})).changes;
      }
    })();
    return inserted;
  }
  listSignalsForFingerprint(fingerprint: string, sinceIso?: string, limit = 200): EvolutionSignalRecord[] {
    const rows = (sinceIso
      ? this.db.prepare("SELECT * FROM signals WHERE fingerprint = ? AND occurred_at >= ? ORDER BY occurred_at DESC LIMIT ?").all(fingerprint, sinceIso, limit)
      : this.db.prepare("SELECT * FROM signals WHERE fingerprint = ? ORDER BY occurred_at DESC LIMIT ?").all(fingerprint, limit)) as SqlRow[];
    return rows.map(mapSignal);
  }
  listRecentSignals(sinceIso: string, limit = 2000): EvolutionSignalRecord[] {
    return (this.db.prepare("SELECT * FROM signals WHERE occurred_at >= ? ORDER BY occurred_at DESC LIMIT ?").all(sinceIso, limit) as SqlRow[]).map(mapSignal);
  }
  countHealthySignalsSince(fingerprint: string, sinceIso: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS cnt FROM signals WHERE fingerprint = ? AND is_healthy = 1 AND occurred_at >= ?").get(fingerprint, sinceIso) as { cnt: number }).cnt;
  }

  upsertIssueFromSignal(input: UpsertIssueFromSignalInput): EvolutionIssueRecord {
    const { signal, failureClass, rootCauseKey, title, impactScore = 0, livingCaseId = null } = input;
    const now = input.now ?? new Date().toISOString();
    return this.db.transaction(() => {
      const existing = this.getIssue(signal.fingerprint);
      if (!existing) {
        this.db.prepare("INSERT INTO issues(fingerprint, suite, failure_class, root_cause_key, title, priority_score, occurrences, first_seen_at, last_seen_at, status, living_case_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 'detected', ?, ?)")
          .run(signal.fingerprint, signal.suite, failureClass, rootCauseKey, title, computePriorityScore(signal.severity, 1, impactScore), signal.occurredAt, signal.occurredAt, livingCaseId, now);
        return this.getIssue(signal.fingerprint)!;
      }
      if (signal.isHealthy) return existing;
      const occurrences = existing.occurrences + 1;
      const lastSeenAt = signal.occurredAt > existing.lastSeenAt ? signal.occurredAt : existing.lastSeenAt;
      const caseId = livingCaseId ?? existing.livingCaseId;
      const shouldReopen = (existing.status === "verified" || existing.status === "deployed_observing") && (!existing.deployedAt || signal.occurredAt > existing.deployedAt);
      if (shouldReopen) {
        this.db.prepare("UPDATE issues SET title = ?, priority_score = ?, occurrences = ?, last_seen_at = ?, status = 'reopened_regression', living_case_id = ?, branch_name = NULL, pr_number = NULL, pr_url = NULL, merge_commit_sha = NULL, deployment_id = NULL, block_reason = NULL, updated_at = ? WHERE fingerprint = ?")
          .run(title || existing.title, existing.priorityScore + 200, occurrences, lastSeenAt, caseId, now, signal.fingerprint);
      } else if (existing.status === "archived" && signal.occurredAt >= existing.lastSeenAt) {
        const priority = Math.max(existing.priorityScore, computePriorityScore(signal.severity, occurrences, impactScore));
        this.db.prepare("UPDATE issues SET title = ?, priority_score = ?, occurrences = ?, last_seen_at = ?, status = 'detected', living_case_id = ?, attempt_count = 0, pr_retry_count = 0, block_reason = NULL, cooldown_until = NULL, branch_name = NULL, updated_at = ? WHERE fingerprint = ?")
          .run(title || existing.title, priority, occurrences, lastSeenAt, caseId, now, signal.fingerprint);
      } else {
        const priority = Math.max(existing.priorityScore, computePriorityScore(signal.severity, occurrences, impactScore));
        this.db.prepare("UPDATE issues SET title = ?, priority_score = ?, occurrences = ?, last_seen_at = ?, living_case_id = ?, updated_at = ? WHERE fingerprint = ?")
          .run(title || existing.title, priority, occurrences, lastSeenAt, caseId, now, signal.fingerprint);
      }
      return this.getIssue(signal.fingerprint)!;
    })();
  }

  transitionIssue(fingerprint: string, nextStatus: IssueStatus, patch: IssueTransitionPatch = {}): EvolutionIssueRecord {
    return this.db.transaction(() => {
      const cur = this.getIssue(fingerprint);
      if (!cur) throw new Error(`Issue not found: ${fingerprint}`);
      if (!ISSUE_ALLOWED_TRANSITIONS[cur.status].includes(nextStatus) ||
          (cur.status === "verified" && nextStatus === "archived" && cur.blockReason !== "reconciled_non_fault_guardrail")) {
        throw new Error(`Illegal issue transition for ${fingerprint}: ${cur.status} -> ${nextStatus}`);
      }
      const pick = <K extends keyof IssueTransitionPatch>(k: K, fb: EvolutionIssueRecord[K]) => (patch[k] !== undefined ? patch[k] : fb);
      this.db.prepare("UPDATE issues SET status = ?, priority_score = ?, living_case_id = ?, attempt_count = ?, pr_retry_count = ?, block_reason = ?, strategy_escalation = ?, cooldown_until = ?, branch_name = ?, pr_number = ?, pr_url = ?, merge_commit_sha = ?, deployment_id = ?, deployed_revision = ?, deployed_at = ?, updated_at = ? WHERE fingerprint = ?").run(
        nextStatus, pick("priorityScore", cur.priorityScore), pick("livingCaseId", cur.livingCaseId), pick("attemptCount", cur.attemptCount),
        pick("prRetryCount", cur.prRetryCount), pick("blockReason", cur.blockReason), pick("strategyEscalation", cur.strategyEscalation),
        pick("cooldownUntil", cur.cooldownUntil), pick("branchName", cur.branchName), pick("prNumber", cur.prNumber), pick("prUrl", cur.prUrl),
        pick("mergeCommitSha", cur.mergeCommitSha), pick("deploymentId", cur.deploymentId), pick("deployedRevision", cur.deployedRevision),
        pick("deployedAt", cur.deployedAt), patch.updatedAt ?? new Date().toISOString(), fingerprint,
      );
      return this.getIssue(fingerprint)!;
    })();
  }

  wakeExpiredCooldowns(now = new Date().toISOString()): EvolutionIssueRecord[] {
    return this.db.transaction(() => {
      const rows = this.db.prepare("SELECT * FROM issues WHERE status = 'cooled_down' AND cooldown_until IS NOT NULL AND cooldown_until <= ?").all(now) as SqlRow[];
      const woken: EvolutionIssueRecord[] = [];
      for (const r of rows) {
        const cur = mapIssue(r);
        if (cur.prNumber === null && cur.livingCaseId) {
          const lc = this.getLivingCase(cur.livingCaseId);
          if (lc?.lifecycle === "archived" && cur.lastSeenAt <= lc.lastSeenProdAt) {
            this.transitionIssue(cur.fingerprint, "archived", {
              cooldownUntil: null,
              branchName: null,
              blockReason: "living_case_archived",
              updatedAt: now,
            });
            continue;
          }
        }
        woken.push(
          this.transitionIssue(cur.fingerprint, "detected", {
            attemptCount: 0, prRetryCount: 0, cooldownUntil: null, blockReason: null,
            strategyEscalation: nextEscalation(cur.strategyEscalation), updatedAt: now,
          }),
        );
      }
      return woken;
    })();
  }

  archiveIssuesWithArchivedCases(now = new Date().toISOString()): EvolutionIssueRecord[] {
    return this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT i.* FROM issues i
           INNER JOIN living_cases lc ON lc.case_id = i.living_case_id
           WHERE lc.lifecycle = 'archived'
             AND i.last_seen_at <= lc.last_seen_prod_at
             AND (i.status IN ('detected', 'case_ready') OR (i.status = 'cooled_down' AND i.pr_number IS NULL))`,
        )
        .all() as SqlRow[];
      return rows.map((r) =>
        this.transitionIssue(String(r.fingerprint), "archived", {
          cooldownUntil: null,
          branchName: null,
          blockReason: "living_case_archived",
          updatedAt: now,
        }),
      );
    })();
  }

  markBatchRollback(deploymentId: string, reason: string, badCommitSha: string, crashLogPath?: string, now = new Date().toISOString()): { rolledBackIssues: EvolutionIssueRecord[]; bootCrashIssue: EvolutionIssueRecord } {
    return this.db.transaction(() => {
      const deploying = this.db.prepare("SELECT * FROM issues WHERE deployment_id = ? AND status = 'deploying'").all(deploymentId) as SqlRow[];
      const rolledBackIssues = deploying.map((r) => this.transitionIssue(String(r.fingerprint), "rollback_triggered", { blockReason: reason, updatedAt: now }));
      this.setDeployFreeze(badCommitSha, reason, null, now);
      const shortSha = badCommitSha.slice(0, 12);
      const fp = `deploy_boot_crash:${shortSha}`;
      this.upsertSignals([{
        id: `deploy_boot_crash:${deploymentId}:${shortSha}`, source: "deployer", suite: "runtime-quality", fingerprint: fp,
        severity: "p0", isHealthy: false, sourceRevision: badCommitSha, occurredAt: now, payloadRef: crashLogPath ?? null,
        metadata: { deploymentId, reason, badCommitSha, crashLogPath: crashLogPath ?? null },
      }]);
      const title = `Deploy boot crash on ${shortSha}: ${reason.slice(0, 120)}`;
      if (!this.getIssue(fp)) {
        this.db.prepare("INSERT INTO issues(fingerprint, suite, failure_class, root_cause_key, title, priority_score, occurrences, first_seen_at, last_seen_at, status, block_reason, deployment_id, deployed_revision, updated_at) VALUES (?, 'runtime-quality', 'deploy_boot_crash', ?, ?, 1000, 1, ?, ?, 'detected', ?, ?, ?, ?)")
          .run(fp, fp, title, now, now, crashLogPath ?? reason, deploymentId, badCommitSha, now);
      } else {
        this.db.prepare("UPDATE issues SET priority_score = 1000, occurrences = occurrences + 1, last_seen_at = ?, block_reason = ?, updated_at = ? WHERE fingerprint = ?")
          .run(now, crashLogPath ?? reason, now, fp);
      }
      return { rolledBackIssues, bootCrashIssue: this.getIssue(fp)! };
    })();
  }

  recoverBatchAfterRevert(badCommitSha: string, now = new Date().toISOString()): EvolutionIssueRecord[] {
    return this.db.transaction(() => {
      this.clearDeployFreeze(now);
      const depIds = new Set((this.db.prepare("SELECT id FROM deployments WHERE target_commit_sha = ?").all(badCommitSha) as Array<{ id: string }>).map((d) => d.id));
      const recovered: EvolutionIssueRecord[] = [];
      for (const row of this.db.prepare("SELECT * FROM issues WHERE status = 'rollback_triggered'").all() as SqlRow[]) {
        const issue = mapIssue(row);
        if ((issue.deploymentId && depIds.has(issue.deploymentId)) || issue.deployedRevision === badCommitSha || depIds.size === 0) {
          recovered.push(this.transitionIssue(issue.fingerprint, "detected", {
            attemptCount: issue.attemptCount + 1, deploymentId: null, branchName: null,
            prNumber: null, prUrl: null, mergeCommitSha: null, blockReason: null, updatedAt: now,
          }));
        }
      }
      return recovered;
    })();
  }

  listIssues(filter: IssueListFilter = {}): EvolutionIssueRecord[] {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (filter.status) {
      const list = Array.isArray(filter.status) ? filter.status : [filter.status];
      clauses.push(`status IN (${list.map(() => "?").join(",")})`);
      args.push(...list);
    }
    if (filter.suite) { clauses.push("suite = ?"); args.push(filter.suite); }
    if (filter.deploymentId) { clauses.push("deployment_id = ?"); args.push(filter.deploymentId); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filter.limit ? `LIMIT ${Math.max(1, Math.floor(filter.limit))}` : "";
    return (this.db.prepare(`SELECT * FROM issues ${where} ORDER BY priority_score DESC, last_seen_at DESC ${limit}`).all(...args) as SqlRow[]).map(mapIssue);
  }
  getIssue(fingerprint: string): EvolutionIssueRecord | null {
    const row = this.db.prepare("SELECT * FROM issues WHERE fingerprint = ?").get(fingerprint) as SqlRow | undefined;
    return row ? mapIssue(row) : null;
  }
  countOpenPrIssues(): number {
    return (this.db.prepare("SELECT COUNT(*) AS cnt FROM issues WHERE status = 'pr_open'").get() as { cnt: number }).cnt;
  }

  upsertLivingCase(r: LivingCaseRecord): void {
    this.db.prepare("INSERT INTO living_cases VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(case_id) DO UPDATE SET source = excluded.source, origin_kind = excluded.origin_kind, oracle_kind = excluded.oracle_kind, lifecycle = excluded.lifecycle, is_core_anchor = MAX(living_cases.is_core_anchor, excluded.is_core_anchor), last_seen_prod_at = MAX(living_cases.last_seen_prod_at, excluded.last_seen_prod_at), snapshot_path = COALESCE(excluded.snapshot_path, living_cases.snapshot_path), updated_at = excluded.updated_at")
      .run(r.caseId, r.suite, r.source, r.originKind, r.oracleKind, r.lifecycle, r.isCoreAnchor ? 1 : 0, r.consecutivePasses, r.lastFailedAt ?? null, r.lastSeenProdAt, r.snapshotPath ?? null, r.updatedAt);
  }
  getLivingCase(caseId: string): LivingCaseRecord | null {
    const row = this.db.prepare("SELECT * FROM living_cases WHERE case_id = ?").get(caseId) as SqlRow | undefined;
    return row ? mapLivingCase(row) : null;
  }
  listLivingCases(suite?: EvolutionSuiteName, lifecycle?: LivingCaseLifecycle): LivingCaseRecord[] {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (suite) { clauses.push("suite = ?"); args.push(suite); }
    if (lifecycle) { clauses.push("lifecycle = ?"); args.push(lifecycle); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return (this.db.prepare(`SELECT * FROM living_cases ${where} ORDER BY is_core_anchor DESC, last_seen_prod_at DESC, case_id ASC`).all(...args) as SqlRow[]).map(mapLivingCase);
  }
  archiveLivingCase(caseId: string, nowIso = new Date().toISOString()): boolean {
    return this.db.prepare("UPDATE living_cases SET lifecycle = 'archived', updated_at = ? WHERE case_id = ? AND lifecycle != 'archived'").run(nowIso, caseId).changes > 0;
  }
  recordCaseEvalOutcome(caseId: string, passed: boolean, nowIso = new Date().toISOString()): LivingCaseRecord | null {
    if (passed) this.db.prepare("UPDATE living_cases SET consecutive_passes = consecutive_passes + 1, updated_at = ? WHERE case_id = ?").run(nowIso, caseId);
    else this.db.prepare("UPDATE living_cases SET consecutive_passes = 0, last_failed_at = ?, updated_at = ? WHERE case_id = ?").run(nowIso, nowIso, caseId);
    return this.getLivingCase(caseId);
  }

  createDeployment(r: EvolutionDeploymentRecord): void {
    this.db.prepare("INSERT INTO deployments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(r.id, r.targetCommitSha, r.updateMode, JSON.stringify(r.prNumbers), JSON.stringify(r.issueFingerprints), JSON.stringify(r.rollbackAnchor), r.status, r.healthRevision ?? null, r.rollbackReason ?? null, r.revertPrUrl ?? null, r.preMetrics ? JSON.stringify(r.preMetrics) : null, r.postMetrics ? JSON.stringify(r.postMetrics) : null, r.startedAt, r.finishedAt ?? null);
  }
  updateDeployment(id: string, patch: Partial<Pick<EvolutionDeploymentRecord, "status" | "healthRevision" | "rollbackReason" | "revertPrUrl" | "preMetrics" | "postMetrics" | "finishedAt" | "issueFingerprints" | "prNumbers">>): EvolutionDeploymentRecord | null {
    const cur = this.getDeployment(id);
    if (!cur) return null;
    const n: EvolutionDeploymentRecord = { ...cur, ...patch };
    this.db.prepare("UPDATE deployments SET pr_numbers_json = ?, issue_fingerprints_json = ?, status = ?, health_revision = ?, rollback_reason = ?, revert_pr_url = ?, pre_metrics_json = ?, post_metrics_json = ?, finished_at = ? WHERE id = ?")
      .run(JSON.stringify(n.prNumbers), JSON.stringify(n.issueFingerprints), n.status, n.healthRevision ?? null, n.rollbackReason ?? null, n.revertPrUrl ?? null, n.preMetrics ? JSON.stringify(n.preMetrics) : null, n.postMetrics ? JSON.stringify(n.postMetrics) : null, n.finishedAt ?? null, id);
    return this.getDeployment(id);
  }
  getDeployment(id: string): EvolutionDeploymentRecord | null {
    const row = this.db.prepare("SELECT * FROM deployments WHERE id = ?").get(id) as SqlRow | undefined;
    return row ? mapDeployment(row) : null;
  }
  listDeployments(limit = 50): EvolutionDeploymentRecord[] {
    return (this.db.prepare("SELECT * FROM deployments ORDER BY started_at DESC LIMIT ?").all(limit) as SqlRow[]).map(mapDeployment);
  }
  getLatestDeployment(): EvolutionDeploymentRecord | null {
    const row = this.db.prepare("SELECT * FROM deployments ORDER BY started_at DESC LIMIT 1").get() as SqlRow | undefined;
    return row ? mapDeployment(row) : null;
  }
  getDeployControl(): DeployControlRecord {
    const row = this.db.prepare("SELECT * FROM deploy_control WHERE id = 1").get() as SqlRow | undefined;
    if (row) return mapDeployControl(row);
    const now = new Date().toISOString();
    this.db.prepare("INSERT OR IGNORE INTO deploy_control VALUES (1, NULL, NULL, NULL, ?)").run(now);
    return { id: 1, frozenBadCommit: null, freezeReason: null, revertPrUrl: null, updatedAt: now };
  }
  setDeployFreeze(sha: string, reason: string, revertPrUrl: string | null = null, now = new Date().toISOString()): DeployControlRecord {
    this.db.prepare("INSERT INTO deploy_control VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET frozen_bad_commit = excluded.frozen_bad_commit, freeze_reason = excluded.freeze_reason, revert_pr_url = COALESCE(excluded.revert_pr_url, deploy_control.revert_pr_url), updated_at = excluded.updated_at")
      .run(sha, reason, revertPrUrl, now);
    return this.getDeployControl();
  }
  clearDeployFreeze(now = new Date().toISOString()): DeployControlRecord {
    this.db.prepare("UPDATE deploy_control SET frozen_bad_commit = NULL, freeze_reason = NULL, revert_pr_url = NULL, updated_at = ? WHERE id = 1").run(now);
    return this.getDeployControl();
  }

  insertAblationRun(r: AblationRunRecord): void {
    this.db.prepare("INSERT OR REPLACE INTO ablation_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(r.id, r.targetPath, r.hypothesis, r.baselinePassRate, r.ablatedPassRate, r.latencyDeltaMs ?? null, r.decision, r.prUrl ?? null, r.ranAt);
  }
  listAblationRuns(limit = 50): AblationRunRecord[] {
    return (this.db.prepare("SELECT * FROM ablation_runs ORDER BY ran_at DESC LIMIT ?").all(limit) as SqlRow[]).map(mapAblation);
  }

  acquireLease(
    leaseKey: string,
    ttlSeconds = 180,
    now = new Date().toISOString(),
    ownerTokenPrefix?: string,
  ): LeaseAcquireResult {
    return this.db.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM leases WHERE lease_key = ?").get(leaseKey) as SqlRow | undefined;
      if (existing) {
        const holder = mapLease(existing);
        if (holder.expiresAt > now && isPidAlive(holder.ownerPid)) return { acquired: false as const, holder };
      }
      const cleanPrefix = ownerTokenPrefix?.trim().replace(/[^a-zA-Z0-9_-]/g, "");
      const ownerToken = cleanPrefix
        ? `${cleanPrefix}:${process.pid}:${crypto.randomUUID()}`
        : crypto.randomUUID();
      const expiresAt = addSecondsIso(now, ttlSeconds);
      this.db.prepare("INSERT OR REPLACE INTO leases VALUES (?, ?, ?, ?, ?, ?)").run(leaseKey, process.pid, ownerToken, now, now, expiresAt);
      return { acquired: true as const, ownerToken, lease: { leaseKey, ownerPid: process.pid, ownerToken, acquiredAt: now, heartbeatAt: now, expiresAt } };
    }).immediate();
  }
  heartbeatLease(leaseKey: string, ownerToken: string, ttlSeconds = 180, now = new Date().toISOString()): boolean {
    return this.db.prepare("UPDATE leases SET heartbeat_at = ?, expires_at = ? WHERE lease_key = ? AND owner_token = ?").run(now, addSecondsIso(now, ttlSeconds), leaseKey, ownerToken).changes > 0;
  }
  releaseLease(leaseKey: string, ownerToken: string): boolean {
    return this.db.prepare("DELETE FROM leases WHERE lease_key = ? AND owner_token = ?").run(leaseKey, ownerToken).changes > 0;
  }
  getLease(leaseKey: string): LeaseRecord | null {
    const row = this.db.prepare("SELECT * FROM leases WHERE lease_key = ?").get(leaseKey) as SqlRow | undefined;
    return row ? mapLease(row) : null;
  }
  close(): void {
    if (this.db.open) this.db.close();
  }
}

export function openEvolutionLedger(ledgerPath?: string, options?: { repoRoot?: string }): EvolutionLedgerStore {
  return new EvolutionLedgerStore(ledgerPath, options);
}
