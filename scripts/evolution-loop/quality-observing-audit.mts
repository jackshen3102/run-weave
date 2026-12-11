import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  QualityCapabilities,
  QualityIssue,
  QualityLedger,
  QualityLedgerCommit,
} from "@runweave/shared/quality-workflow";
import {
  discoverProductionSources,
  hasTable,
  loadBackendPackage,
  openReadonlySqlite,
  resolveEvolutionRepoRoot,
  resolveEvolutionStateRoot,
  safeJsonParse,
} from "./harvester/paths.mts";
import {
  defaultEvolutionLedgerPath,
  type EvolutionLedgerStore,
} from "./ledger/store.mts";
import type { EvolutionIssueRecord, EvolutionSuiteName, IssueStatus } from "./types.mts";

const DAY_MS = 24 * 60 * 60 * 1000;
const CONFIRM_CLOSE_BATCH_SIZE = 20;
const MAX_REVISION_CONFLICT_RETRIES = 3;
const DEFAULT_BASE_URL = "http://127.0.0.1:5001";
const METADATA_VERSION_RE = /^[a-zA-Z0-9._+ -]{1,128}$/;

export interface OverdueObservingItem {
  issueId: string;
  groupKey: string;
  summary: string;
  lastAt: string;
  nextReviewAt: string;
  fixVersion: string | null;
  recurrenceReasons: string[];
}

export interface OverdueObservingAuditReport {
  schemaVersion: 1;
  generatedAt: string;
  backendId: string | null;
  revision: number;
  ledgerSource: "http" | "sqlite_fallback";
  liveBackendVersion: string | null;
  evidenceAvailable: boolean;
  evidenceErrors: string[];
  overdueTotal: number;
  noRecurrenceClosableCount: number;
  stillRecurringCount: number;
  noRecurrenceClosable: OverdueObservingItem[];
  stillRecurring: OverdueObservingItem[];
}

export interface QualityApiClient {
  getLedger(): Promise<QualityLedger & { backendId?: string | null }>;
  getCapabilities(): Promise<QualityCapabilities>;
  getHealthVersion?(): Promise<string | null>;
  commitLedger(request: QualityLedgerCommit): Promise<{ revision: number; replayed: boolean }>;
}

export class QualityApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? `${status} ${code}`);
  }
}

interface ParsedGroupKey {
  raw: string;
  projectId: string | null;
  action: string | null;
  subKind: string | null;
  failureCode: string | null;
  sourceRevision: string | null;
  sourceId: string | null;
}

interface RecentEvidenceFault {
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
      subKind: normalizeToken(parts[3]),
      failureCode: normalizeToken(parts[4]),
      sourceRevision: normalizeToken(parts[5]),
      sourceId: normalizeToken(parts[6]),
    };
  }
  return {
    raw: groupKey,
    projectId: null,
    action: null,
    subKind: null,
    failureCode: normalizeToken(groupKey),
    sourceRevision: null,
    sourceId: null,
  };
}

export function sanitizeMetadataVersion(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  if (METADATA_VERSION_RE.test(trimmed)) return trimmed;
  const cleaned = trimmed.replace(/[^a-zA-Z0-9._+ -]+/g, "-").slice(0, 128).trim();
  return cleaned && METADATA_VERSION_RE.test(cleaned) ? cleaned : null;
}

type EvidenceFaultLoadResult =
  | { ok: true; faults: RecentEvidenceFault[] }
  | { ok: false; error: string };

type EvolutionIssueLoadResult =
  | { ok: true; issues: EvolutionIssueRecord[] }
  | { ok: false; error: string };

function loadRecentEvidenceFaults(
  evidenceDbPath: string | null,
  sinceIso: string,
): EvidenceFaultLoadResult {
  if (!evidenceDbPath) {
    return { ok: false, error: "quality evidence.sqlite 路径未发现" };
  }
  const db = openReadonlySqlite(evidenceDbPath);
  if (!db) {
    return { ok: false, error: `无法只读打开 quality evidence.sqlite (${evidenceDbPath})` };
  }
  try {
    if (!hasTable(db, "events")) {
      return { ok: false, error: "quality evidence.sqlite 缺少 events 表" };
    }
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
    const faults: RecentEvidenceFault[] = [];
    for (const row of stmt.iterate(sinceIso) as Iterable<{ receiveId: number; receivedAt: string; body: string }>) {
      const ev = safeJsonParse<Record<string, unknown>>(row.body);
      if (!ev) continue;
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
    return { ok: true, faults };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `读取 quality evidence.sqlite 失败: ${msg}` };
  } finally {
    db.close();
  }
}

function mapReadonlyEvolutionIssue(r: Record<string, unknown>): EvolutionIssueRecord {
  return {
    fingerprint: String(r.fingerprint),
    suite: String(r.suite) as EvolutionSuiteName,
    failureClass: String(r.failure_class),
    rootCauseKey: String(r.root_cause_key),
    title: String(r.title),
    priorityScore: Number(r.priority_score),
    occurrences: Number(r.occurrences),
    firstSeenAt: String(r.first_seen_at),
    lastSeenAt: String(r.last_seen_at),
    status: String(r.status) as IssueStatus,
    livingCaseId: (r.living_case_id as string | null) ?? null,
    attemptCount: Number(r.attempt_count),
    prRetryCount: Number(r.pr_retry_count),
    blockReason: (r.block_reason as string | null) ?? null,
    strategyEscalation: (r.strategy_escalation as string | null) ?? null,
    cooldownUntil: (r.cooldown_until as string | null) ?? null,
    branchName: (r.branch_name as string | null) ?? null,
    prNumber: r.pr_number == null ? null : Number(r.pr_number),
    prUrl: (r.pr_url as string | null) ?? null,
    mergeCommitSha: (r.merge_commit_sha as string | null) ?? null,
    deploymentId: (r.deployment_id as string | null) ?? null,
    deployedRevision: (r.deployed_revision as string | null) ?? null,
    deployedAt: (r.deployed_at as string | null) ?? null,
    updatedAt: String(r.updated_at),
  };
}

function loadActiveEvolutionIssues(
  ledger: EvolutionLedgerStore | undefined,
  stateRoot: string,
  sinceIso: string,
): EvolutionIssueLoadResult {
  if (ledger) {
    try {
      return {
        ok: true,
        issues: ledger
          .listIssues({ limit: 5000 })
          .filter((item) => item.status !== "verified" && item.lastSeenAt >= sinceIso),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `读取 evolution-loop 账本失败: ${msg}` };
    }
  }
  const ledgerPath = defaultEvolutionLedgerPath(stateRoot);
  if (!fs.existsSync(ledgerPath)) return { ok: true, issues: [] };
  const db = openReadonlySqlite(ledgerPath);
  if (!db) {
    return { ok: false, error: `无法只读打开 evolution-loop 账本 (${ledgerPath})` };
  }
  try {
    if (!hasTable(db, "issues")) {
      return { ok: false, error: `evolution-loop 账本 (${ledgerPath}) 缺少 issues 表` };
    }
    const rows = db
      .prepare(
        `SELECT fingerprint, suite, failure_class, root_cause_key, title, priority_score, occurrences,
                first_seen_at, last_seen_at, status, living_case_id, attempt_count, pr_retry_count,
                block_reason, strategy_escalation, cooldown_until, branch_name, pr_number, pr_url,
                merge_commit_sha, deployment_id, deployed_revision, deployed_at, updated_at
         FROM issues
         WHERE status != 'verified' AND last_seen_at >= ?
         ORDER BY last_seen_at DESC`,
      )
      .all(sinceIso) as Array<Record<string, unknown>>;
    return { ok: true, issues: rows.map(mapReadonlyEvolutionIssue) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `读取 evolution-loop 账本 (${ledgerPath}) 失败: ${msg}` };
  } finally {
    db.close();
  }
}

function findRecurrenceReasons(
  issue: QualityIssue,
  recentFaults: readonly RecentEvidenceFault[],
  activeEvoIssues: readonly EvolutionIssueRecord[],
): string[] {
  const reasons: string[] = [];
  const parsed = parseGroupKey(issue.groupKey);
  const lastAtMs = Date.parse(issue.lastAt) || 0;

  let matchedEventCount = 0;
  let latestEventAt = "";
  for (const ev of recentFaults) {
    const evMs = Math.max(Date.parse(ev.at) || 0, Date.parse(ev.receivedAt) || 0);
    if (evMs <= lastAtMs) continue;

    let matched = false;
    if (ev.groupKey && ev.groupKey === issue.groupKey) {
      matched = true;
    } else if (parsed.failureCode && ev.failureCode) {
      matched = parsed.failureCode.toLowerCase() === ev.failureCode.toLowerCase();
    } else if (!parsed.failureCode && parsed.action && ev.action === parsed.action) {
      const sameProject = !parsed.projectId || !ev.projectId || parsed.projectId === ev.projectId;
      const sameSource = !parsed.sourceId || ev.sourceId === parsed.sourceId;
      const sameRevision = !parsed.sourceRevision || ev.sourceRevision === parsed.sourceRevision;
      matched =
        sameProject &&
        sameSource &&
        sameRevision &&
        (ev.stage === "failed" || ev.stage === "rejected" || ev.stage === "unknown");
    } else if (parsed.raw && (ev.failureCode === parsed.raw || ev.action === parsed.raw)) {
      matched = true;
    }

    if (matched) {
      matchedEventCount += 1;
      if (ev.receivedAt > latestEventAt) latestEventAt = ev.receivedAt;
    }
  }
  if (matchedEventCount > 0) {
    reasons.push(`evidence.sqlite 7日内匹配 ${matchedEventCount} 条新故障事件（最新 ${latestEventAt}）`);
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

    if (matchedByCode || matchedByGroupOrId) {
      reasons.push(`evolution-loop 活跃问题 ${evo.fingerprint}（status=${evo.status}, lastSeen=${evo.lastSeenAt}）`);
      break;
    }
  }

  return reasons;
}

export function classifyOverdueObservingIssues(params: {
  ledger: QualityLedger;
  backendId: string | null;
  ledgerSource: "http" | "sqlite_fallback";
  liveBackendVersion: string | null;
  recentFaults: readonly RecentEvidenceFault[];
  activeEvoIssues: readonly EvolutionIssueRecord[];
  evidenceErrors?: readonly string[];
  nowIso?: string;
}): OverdueObservingAuditReport {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const evidenceErrors = [...(params.evidenceErrors ?? [])];
  const evidenceAvailable = evidenceErrors.length === 0;

  const overdue = params.ledger.issues.filter((issue) => {
    if (issue.status !== "observing" || !issue.nextReviewAt) return false;
    const reviewMs = Date.parse(issue.nextReviewAt);
    return Number.isFinite(reviewMs) && reviewMs < nowMs;
  });

  const noRecurrenceClosable: OverdueObservingItem[] = [];
  const stillRecurring: OverdueObservingItem[] = [];

  for (const issue of overdue) {
    const recurrenceReasons = findRecurrenceReasons(issue, params.recentFaults, params.activeEvoIssues);
    if (!evidenceAvailable) {
      recurrenceReasons.push(`复发证据源缺失或不可读（${evidenceErrors.join("；")}），拒绝自动判定无复发`);
    }
    const entry: OverdueObservingItem = {
      issueId: issue.issueId,
      groupKey: issue.groupKey,
      summary: issue.summary,
      lastAt: issue.lastAt,
      nextReviewAt: issue.nextReviewAt!,
      fixVersion: issue.fixVersion,
      recurrenceReasons,
    };
    if (recurrenceReasons.length > 0) stillRecurring.push(entry);
    else noRecurrenceClosable.push(entry);
  }

  return {
    schemaVersion: 1,
    generatedAt: nowIso,
    backendId: params.backendId,
    revision: params.ledger.revision,
    ledgerSource: params.ledgerSource,
    liveBackendVersion: sanitizeMetadataVersion(params.liveBackendVersion),
    evidenceAvailable,
    evidenceErrors,
    overdueTotal: overdue.length,
    noRecurrenceClosableCount: noRecurrenceClosable.length,
    stillRecurringCount: stillRecurring.length,
    noRecurrenceClosable,
    stillRecurring,
  };
}

export function auditOverdueObservingFromSqlite(options: {
  stateRoot?: string;
  profileDir?: string;
  repoRoot?: string;
  ledger?: EvolutionLedgerStore;
  nowIso?: string;
} = {}): OverdueObservingAuditReport | null {
  const stateRoot = resolveEvolutionStateRoot(options.stateRoot);
  const sources = discoverProductionSources({ stateRoot, profileDir: options.profileDir });
  const db = openReadonlySqlite(sources.qualityEvidenceDb);
  if (!db) return null;

  let backendId: string | null = null;
  let qualityLedger: QualityLedger | null = null;
  try {
    if (!hasTable(db, "state")) return null;
    const row = db.prepare("SELECT body FROM state WHERE id = 1").get() as { body?: string } | undefined;
    const parsed = safeJsonParse<{ backendId?: string; ledger?: QualityLedger }>(row?.body);
    if (!parsed?.ledger) return null;
    backendId = typeof parsed.backendId === "string" ? parsed.backendId : null;
    qualityLedger = parsed.ledger;
  } finally {
    db.close();
  }

  const nowIso = options.nowIso ?? new Date().toISOString();
  const sinceIso = new Date(Date.parse(nowIso) - 7 * DAY_MS).toISOString();
  const faultLoad = loadRecentEvidenceFaults(sources.qualityEvidenceDb, sinceIso);
  const evoLoad = loadActiveEvolutionIssues(options.ledger, stateRoot, sinceIso);
  const evidenceErrors: string[] = [];
  if (!faultLoad.ok) evidenceErrors.push(faultLoad.error);
  if (!evoLoad.ok) evidenceErrors.push(evoLoad.error);

  return classifyOverdueObservingIssues({
    ledger: qualityLedger,
    backendId,
    ledgerSource: "sqlite_fallback",
    liveBackendVersion: null,
    recentFaults: faultLoad.ok ? faultLoad.faults : [],
    activeEvoIssues: evoLoad.ok ? evoLoad.issues : [],
    evidenceErrors,
    nowIso,
  });
}

interface StoredCliProfile {
  baseUrl?: string;
  accessToken?: string;
  refreshToken?: string;
}

function readCliProfileFromSettings(stateRoot: string, profileName?: string, repoRoot?: string): StoredCliProfile | null {
  const settingsPath = path.join(stateRoot, "settings.yaml");
  if (!fs.existsSync(settingsPath)) return null;
  try {
    const yaml = loadBackendPackage<{ parse(s: string): unknown }>("yaml", repoRoot ?? resolveEvolutionRepoRoot());
    const doc = yaml.parse(fs.readFileSync(settingsPath, "utf8")) as {
      cli?: { activeProfile?: string; profiles?: Record<string, StoredCliProfile> };
    };
    const profiles = doc?.cli?.profiles;
    if (!profiles || typeof profiles !== "object") return null;
    const targetName = profileName ?? doc?.cli?.activeProfile ?? "local";
    return profiles[targetName] ?? profiles.local ?? Object.values(profiles)[0] ?? null;
  } catch {
    return null;
  }
}

export function createHttpQualityApiClient(options: {
  baseUrl?: string;
  accessToken?: string;
  refreshToken?: string;
  stateRoot?: string;
  profileName?: string;
  repoRoot?: string;
} = {}): QualityApiClient {
  const stateRoot = resolveEvolutionStateRoot(options.stateRoot);
  const stored = readCliProfileFromSettings(stateRoot, options.profileName, options.repoRoot);
  const baseUrl = (options.baseUrl ?? process.env.RUNWEAVE_BASE_URL ?? stored?.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  let accessToken = options.accessToken ?? process.env.RUNWEAVE_ACCESS_TOKEN ?? stored?.accessToken ?? "";
  const refreshToken = options.refreshToken ?? stored?.refreshToken ?? "";

  async function tryRefreshToken(): Promise<boolean> {
    if (!refreshToken) return false;
    try {
      const resp = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!resp.ok) return false;
      const body = (await resp.json()) as { accessToken?: string };
      if (typeof body?.accessToken === "string" && body.accessToken.trim()) {
        accessToken = body.accessToken.trim();
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async function requestJson<T>(apiPath: string, init?: RequestInit): Promise<T> {
    const execute = async (): Promise<Response> => {
      const headers: Record<string, string> = {
        ...(init?.headers as Record<string, string> | undefined),
      };
      if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
      return fetch(`${baseUrl}${apiPath}`, {
        ...init,
        headers,
        signal: AbortSignal.timeout(15_000),
      });
    };

    let resp = await execute();
    if (resp.status === 401 && (await tryRefreshToken())) {
      resp = await execute();
    }
    const text = await resp.text();
    const parsed = safeJsonParse<Record<string, unknown>>(text);
    if (!resp.ok) {
      const code =
        (typeof parsed?.code === "string" && parsed.code) ||
        (typeof parsed?.message === "string" && parsed.message) ||
        `http_${resp.status}`;
      throw new QualityApiError(resp.status, code, `${apiPath} failed (${resp.status} ${code})`);
    }
    return (parsed ?? {}) as T;
  }

  return {
    getLedger: () => requestJson<QualityLedger & { backendId?: string | null }>("/api/quality-workflow/ledger"),
    getCapabilities: () => requestJson<QualityCapabilities>("/api/quality-workflow/capabilities"),
    getHealthVersion: async () => {
      try {
        const resp = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(3_000) });
        if (!resp.ok) return null;
        const body = (await resp.json()) as { version?: string; appVersion?: string; sourceRevision?: string };
        const raw = body.version ?? body.appVersion ?? (body.sourceRevision ? `rev-${body.sourceRevision.slice(0, 12)}` : null);
        return raw ? sanitizeMetadataVersion(raw) : null;
      } catch {
        return null;
      }
    },
    commitLedger: (request) =>
      requestJson<{ revision: number; replayed: boolean }>("/api/quality-workflow/ledger/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      }),
  };
}

export interface AuditObservingOptions {
  stateRoot?: string;
  profileDir?: string;
  repoRoot?: string;
  baseUrl?: string;
  accessToken?: string;
  profileName?: string;
  offline?: boolean;
  apiClient?: QualityApiClient;
  ledger?: EvolutionLedgerStore;
  nowIso?: string;
}

export async function auditOverdueObservingIssues(
  options: AuditObservingOptions = {},
): Promise<OverdueObservingAuditReport> {
  const stateRoot = resolveEvolutionStateRoot(options.stateRoot);
  const sources = discoverProductionSources({ stateRoot, profileDir: options.profileDir });
  const nowIso = options.nowIso ?? new Date().toISOString();
  const sinceIso = new Date(Date.parse(nowIso) - 7 * DAY_MS).toISOString();
  const faultLoad = loadRecentEvidenceFaults(sources.qualityEvidenceDb, sinceIso);
  const evoLoad = loadActiveEvolutionIssues(options.ledger, stateRoot, sinceIso);
  const evidenceErrors: string[] = [];
  if (!faultLoad.ok) evidenceErrors.push(faultLoad.error);
  if (!evoLoad.ok) evidenceErrors.push(evoLoad.error);

  if (!options.offline) {
    const client =
      options.apiClient ??
      createHttpQualityApiClient({
        baseUrl: options.baseUrl,
        accessToken: options.accessToken,
        stateRoot,
        profileName: options.profileName,
        repoRoot: options.repoRoot,
      });
    try {
      const ledgerResp = await client.getLedger();
      let backendId = typeof ledgerResp.backendId === "string" && ledgerResp.backendId ? ledgerResp.backendId : null;
      if (!backendId) {
        const cap = await client.getCapabilities();
        backendId = cap.backendId;
      }
      const healthVer = (await client.getHealthVersion?.()) ?? null;
      return classifyOverdueObservingIssues({
        ledger: ledgerResp,
        backendId,
        ledgerSource: "http",
        liveBackendVersion: healthVer,
        recentFaults: faultLoad.ok ? faultLoad.faults : [],
        activeEvoIssues: evoLoad.ok ? evoLoad.issues : [],
        evidenceErrors,
        nowIso,
      });
    } catch (err) {
      if (options.apiClient) throw err;
      // Fall back to read-only SQLite in dry-run/offline environments when backend HTTP is unreachable.
    }
  }

  const fallback = auditOverdueObservingFromSqlite({
    stateRoot,
    profileDir: options.profileDir,
    repoRoot: options.repoRoot,
    ledger: options.ledger,
    nowIso,
  });
  if (!fallback) {
    return {
      schemaVersion: 1,
      generatedAt: nowIso,
      backendId: null,
      revision: 0,
      ledgerSource: "sqlite_fallback",
      liveBackendVersion: null,
      evidenceAvailable: false,
      evidenceErrors: evidenceErrors.length > 0 ? evidenceErrors : ["quality evidence.sqlite 不可用"],
      overdueTotal: 0,
      noRecurrenceClosableCount: 0,
      stillRecurringCount: 0,
      noRecurrenceClosable: [],
      stillRecurring: [],
    };
  }
  return fallback;
}

export interface ApplyOverdueCloseOptions extends AuditObservingOptions {
  confirm: boolean;
  version?: string;
  runKey?: string;
}

export interface ApplyOverdueCloseResult {
  schemaVersion: 1;
  appliedAt: string;
  backendId: string;
  runKey: string;
  initialRevision: number;
  finalRevision: number;
  totalClosableCandidates: number;
  closedCount: number;
  closedIssueIds: string[];
  stillRecurringCount: number;
  batches: Array<{
    batchIndex: number;
    commitKey: string;
    issueIds: string[];
    revision: number;
    replayed: boolean;
    retries: number;
  }>;
}

export async function applyOverdueObservingClose(
  options: ApplyOverdueCloseOptions,
): Promise<ApplyOverdueCloseResult> {
  if (!options.confirm) {
    throw new Error("Refusing to close observing issues without explicit --confirm flag.");
  }
  const stateRoot = resolveEvolutionStateRoot(options.stateRoot);
  const client =
    options.apiClient ??
    createHttpQualityApiClient({
      baseUrl: options.baseUrl,
      accessToken: options.accessToken,
      stateRoot,
      profileName: options.profileName,
      repoRoot: options.repoRoot,
    });

  const audit = await auditOverdueObservingIssues({
    ...options,
    offline: false,
    apiClient: client,
  });
  if (!audit.backendId) {
    throw new Error("Unable to resolve backendId from /api/quality-workflow/ledger or /capabilities.");
  }
  if (!audit.evidenceAvailable) {
    throw new Error(
      `Refusing to close observing issues because recurrence evidence is unavailable: ${audit.evidenceErrors.join("; ")}`,
    );
  }

  const runKey = (options.runKey ?? `obs-audit-${crypto.randomUUID().slice(0, 12)}`).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 100);
  const liveVersion = sanitizeMetadataVersion(options.version ?? audit.liveBackendVersion);
  if (!liveVersion) {
    throw new Error(
      "Unable to verify live backend version from /health (and no explicit --version provided); refusing to fabricate 0.0.0.",
    );
  }
  const initialClosableCount = audit.noRecurrenceClosable.length;
  let pendingIds = audit.noRecurrenceClosable.map((item) => item.issueId);
  const initialRevision = audit.revision;
  let expectedRevision = initialRevision;
  let latestStillRecurringCount = audit.stillRecurringCount;
  const closedIssueIds: string[] = [];
  const batches: ApplyOverdueCloseResult["batches"] = [];

  for (let batchIndex = 1; pendingIds.length > 0; batchIndex += 1) {
    let remainingIds = pendingIds.slice(0, CONFIRM_CLOSE_BATCH_SIZE);
    pendingIds = pendingIds.slice(CONFIRM_CLOSE_BATCH_SIZE);
    let retries = 0;

    while (remainingIds.length > 0) {
      const commitKey = retries === 0 ? `${runKey}-batch-${batchIndex}` : `${runKey}-batch-${batchIndex}-r${retries}`;
      const payload: QualityLedgerCommit = {
        schemaVersion: 1,
        backendId: audit.backendId,
        runKey,
        commitKey,
        expectedRevision,
        phase: "confirm_close",
        confirmedIssueIds: remainingIds,
        notReproduced: {
          version: liveVersion,
          result: "近 7 日证据库无新复发，经人工确认批量关闭。",
        },
        summary: `批量核销超期 observing 无复发问题（第 ${batchIndex} 批，共 ${remainingIds.length} 条）`,
      };

      try {
        const resp = await client.commitLedger(payload);
        expectedRevision = resp.revision;
        closedIssueIds.push(...remainingIds);
        batches.push({
          batchIndex,
          commitKey,
          issueIds: [...remainingIds],
          revision: resp.revision,
          replayed: resp.replayed,
          retries,
        });
        break;
      } catch (err) {
        const isRevisionConflict = err instanceof QualityApiError && err.status === 409 && err.code === "revision_conflict";
        if (!isRevisionConflict || retries >= MAX_REVISION_CONFLICT_RETRIES) {
          throw err;
        }
        retries += 1;
        const freshAudit = await auditOverdueObservingIssues({
          ...options,
          offline: false,
          apiClient: client,
          nowIso: new Date().toISOString(),
        });
        if (!freshAudit.evidenceAvailable) {
          throw new Error(
            `Refusing to retry confirm_close after revision_conflict because recurrence evidence is unavailable: ${freshAudit.evidenceErrors.join("; ")}`,
          );
        }
        expectedRevision = freshAudit.revision;
        latestStillRecurringCount = freshAudit.stillRecurringCount;
        const stillClosable = new Set(freshAudit.noRecurrenceClosable.map((item) => item.issueId));
        remainingIds = remainingIds.filter((id) => stillClosable.has(id));
        pendingIds = pendingIds.filter((id) => stillClosable.has(id));
      }
    }
  }

  return {
    schemaVersion: 1,
    appliedAt: new Date().toISOString(),
    backendId: audit.backendId,
    runKey,
    initialRevision,
    finalRevision: expectedRevision,
    totalClosableCandidates: initialClosableCount,
    closedCount: closedIssueIds.length,
    closedIssueIds,
    stillRecurringCount: latestStillRecurringCount,
    batches,
  };
}

interface AuditCliArgs {
  dryRun: boolean;
  applyClose: boolean;
  confirm: boolean;
  json: boolean;
  offline: boolean;
  stateRoot?: string;
  profileDir?: string;
  baseUrl?: string;
  token?: string;
  profile?: string;
  version?: string;
}

function parseCliArgs(argv: string[]): AuditCliArgs {
  const args: AuditCliArgs = {
    dryRun: false,
    applyClose: false,
    confirm: false,
    json: false,
    offline: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--apply-close") args.applyClose = true;
    else if (arg === "--confirm") args.confirm = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--offline") args.offline = true;
    else if (arg === "--state-root" && argv[i + 1]) args.stateRoot = argv[++i];
    else if (arg === "--profile-dir" && argv[i + 1]) args.profileDir = argv[++i];
    else if (arg === "--base-url" && argv[i + 1]) args.baseUrl = argv[++i];
    else if (arg === "--token" && argv[i + 1]) args.token = argv[++i];
    else if (arg === "--profile" && argv[i + 1]) args.profile = argv[++i];
    else if (arg === "--version" && argv[i + 1]) args.version = argv[++i];
  }
  if (!args.applyClose) args.dryRun = true;
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(0);
    throw err;
  });
  const args = parseCliArgs(process.argv.slice(2));
  const run = async () => {
    if (args.applyClose) {
      return applyOverdueObservingClose({
        confirm: args.confirm,
        stateRoot: args.stateRoot,
        profileDir: args.profileDir,
        baseUrl: args.baseUrl,
        accessToken: args.token,
        profileName: args.profile,
        version: args.version,
      });
    }
    return auditOverdueObservingIssues({
      stateRoot: args.stateRoot,
      profileDir: args.profileDir,
      baseUrl: args.baseUrl,
      accessToken: args.token,
      profileName: args.profile,
      offline: args.offline,
    });
  };
  run()
    .then((result) => {
      if (args.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if ("closedCount" in result) {
        console.log(
          `[quality-observing-audit] closed=${result.closedCount}/${result.totalClosableCandidates} batches=${result.batches.length} revision=${result.initialRevision}->${result.finalRevision} stillRecurring=${result.stillRecurringCount}`,
        );
      } else {
        console.log(
          `[quality-observing-audit] source=${result.ledgerSource} overdueTotal=${result.overdueTotal} noRecurrenceClosable=${result.noRecurrenceClosableCount} stillRecurring=${result.stillRecurringCount} revision=${result.revision}`,
        );
      }
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (args.json) {
        process.stdout.write(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
      } else {
        console.error(`[quality-observing-audit] error: ${msg}`);
      }
      process.exitCode = 1;
    });
}
