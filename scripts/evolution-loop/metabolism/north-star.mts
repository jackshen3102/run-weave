import fs from "node:fs";
import path from "node:path";
import { revisionMatches } from "../deployer/anchor.mts";
import { readQualityEvent, type QualityEventBody } from "../harvester/sources/quality-perf.mts";
import {
  discoverProductionSources,
  getTableColumns,
  hasTable,
  openReadonlySqlite,
  resolveEvolutionEvalHome,
  resolveEvolutionStateRoot,
  safeJsonParse,
  type SqliteDatabase,
} from "../harvester/paths.mts";
import { resolveEvolutionRepoRoot, type EvolutionLedgerStore } from "../ledger/store.mts";
import { shipRevertPr, type RevertPrResult } from "../repair/pr-shipper.mts";
import {
  EVOLUTION_SUITES,
  type EvolutionIssueRecord,
  type NorthStarMetricsSnapshot,
} from "../types.mts";

const HOUR_MS = 60 * 60 * 1000;
const CRASH_RATE_REGRESSION_DELTA = 0.05;
const P95_REGRESSION_RATIO = 0.30;

// Log-reader probe IDs identify file offsets. A recurring diagnostic has no
// matching stream of successful runs. Count its signature once per window,
// retaining every occurrence in the harvester for investigation and recurrence.
function monitorSignature(ev: QualityEventBody): string | null {
  if (ev.client !== "backend" || typeof ev.sourceId !== "string" || (typeof ev.status === "number" && ev.status >= 500)) return null;
  const backendProbe = ev.action === "backend_incident" && ev.sourceId.startsWith("backend-logs-") &&
    (ev.failureCode === "BACKEND_EVENT_LOOP_STALLED" || ev.failureCode === "AGENT_MODEL_CATALOG_PROBE_FAILED");
  const desktopProbe = ev.action === "desktop_incident" && ev.sourceId.startsWith("desktop-logs-") &&
    /^RENDERER_SLOW_PROBE(?:_LONGTASK_(?:150|500)MS)?$/.test(ev.failureCode ?? "");
  if (!backendProbe && !desktopProbe) return null;
  return JSON.stringify([ev.sourceId, ev.sourceRevision, ev.buildId, ev.launchId, ev.failureCode]);
}

export interface ComputeNorthStarOptions {
  stateRoot?: string;
  profileDir?: string;
  evalHome?: string;
  windowHours?: number;
  nowIso?: string;
  deployedAt?: string;
  deployedRevision?: string;
}

function nearestRankP95(values: number[]): number | null {
  const clean = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const idx = Math.min(clean.length - 1, Math.max(0, Math.ceil(0.95 * clean.length) - 1));
  return Math.round(clean[idx]! * 100) / 100;
}

function interactionSamples() {
  const values: number[] = [];
  const groups = new Map<string, number[]>();
  return {
    values,
    add(group: string, ms: number) {
      values.push(ms);
      const bucket = groups.get(group);
      if (bucket) bucket.push(ms);
      else groups.set(group, [ms]);
    },
    p95ByGroup: () => Object.fromEntries(Array.from(groups, ([key, bucket]) => [key, nearestRankP95(bucket)!])),
    stats() {
      return { sampleCount: values.length, p95Ms: nearestRankP95(values), p95ByGroup: this.p95ByGroup() };
    },
  };
}

function iterateRows<T>(db: SqliteDatabase, sql: string, ...params: unknown[]): Iterable<T> {
  const stmt = db.prepare(sql);
  if (typeof stmt.iterate === "function") {
    return stmt.iterate(...params) as IterableIterator<T>;
  }
  return stmt.all(...params) as T[];
}

function readRecentEvalPassRate(evalHome: string): number | null {
  const runsDir = path.join(evalHome, "runs");
  if (!fs.existsSync(runsDir)) return null;
  try {
    const entries = fs.readdirSync(runsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    for (let i = entries.length - 1; i >= Math.max(0, entries.length - 10); i -= 1) {
      const summaryPath = path.join(runsDir, entries[i]!, "summary.json");
      if (!fs.existsSync(summaryPath)) continue;
      const parsed = safeJsonParse<{
        passRate?: number;
        totals?: { passed?: number; total?: number };
        goal?: { overallPassAt1?: number };
        counts?: { passedTrials?: number; totalTrials?: number };
      }>(fs.readFileSync(summaryPath, "utf8"));
      if (typeof parsed?.passRate === "number" && Number.isFinite(parsed.passRate)) return parsed.passRate;
      if (typeof parsed?.goal?.overallPassAt1 === "number" && Number.isFinite(parsed.goal.overallPassAt1)) {
        return parsed.goal.overallPassAt1;
      }
      if (parsed?.totals && typeof parsed.totals.passed === "number" && typeof parsed.totals.total === "number" && parsed.totals.total > 0) {
        return parsed.totals.passed / parsed.totals.total;
      }
      if (parsed?.counts && typeof parsed.counts.passedTrials === "number" && typeof parsed.counts.totalTrials === "number" && parsed.counts.totalTrials > 0) {
        return parsed.counts.passedTrials / parsed.counts.totalTrials;
      }
    }
  } catch {
    // ignore unreadable eval runs dir
  }
  return null;
}

export function computeNorthStarMetrics(
  ledger: EvolutionLedgerStore,
  options: ComputeNorthStarOptions = {},
): NorthStarMetricsSnapshot {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const windowHours = Math.max(1, options.windowHours ?? 24);
  const sinceIso = new Date(nowMs - windowHours * HOUR_MS).toISOString();
  const stateRoot = resolveEvolutionStateRoot(options.stateRoot);
  const evalHome = resolveEvolutionEvalHome(options.evalHome, stateRoot);
  const sources = discoverProductionSources({ stateRoot, profileDir: options.profileDir });

  let totalRuns = 0;
  let failedRuns = 0;
  let repeatedMonitorSamples = 0;
  let firstPassEligible = 0;
  let firstPassSucceeded = 0;
  const perfSamples = interactionSamples();
  const postDeploySince = options.deployedAt && (options.deployedAt < sinceIso ? sinceIso : options.deployedAt);
  const postDeploySamples = interactionSamples();
  const compatible = interactionSamples();
  const batchValues: number[] = [];
  const batches = new Map<string, { firstEnd: number; index: number }>();
  const addInteraction = (at: string, ms: number, group: string, revision: string | null, recoveryLaunch?: string) => {
    if (at > nowIso || !Number.isFinite(ms) || ms < 0) return;
    perfSamples.add(group, ms);
    if (!postDeploySince || at < postDeploySince) return;
    postDeploySamples.add(group, ms);
    // A different client build still contributes to the observed trend. Only
    // exclude known conflicting revisions from automatic deployment attribution.
    if (
      options.deployedRevision && revision && /^[a-f0-9]{7,40}$/i.test(revision) &&
      !revisionMatches(revision.toLowerCase(), options.deployedRevision.toLowerCase())
    ) return;
    compatible.add(group, ms);
    // One disconnect can reconnect many terminals. Durations arrive in end
    // time order. Require a common overlap at the first completion, so a
    // chain of overlapping retries cannot absorb the next outage.
    if (recoveryLaunch && ms > 0) {
      const end = Date.parse(at);
      const batch = batches.get(recoveryLaunch);
      if (batch && end - ms < batch.firstEnd) {
        batchValues[batch.index] = Math.max(batchValues[batch.index]!, ms);
        return;
      }
      batches.set(recoveryLaunch, { firstEnd: end, index: batchValues.length });
    }
    batchValues.push(ms);
  };

  // 1. Scheduled runs (readonly production DB, full window without truncation)
  const schDb = openReadonlySqlite(sources.scheduledTasksDb);
  if (schDb) {
    try {
      if (hasTable(schDb, "scheduled_runs")) {
        for (const r of iterateRows<{ status: string; created_at: string; payload_json: string }>(
          schDb,
          "SELECT status, created_at, payload_json FROM scheduled_runs WHERE created_at BETWEEN ? AND ?",
          sinceIso, nowIso,
        )) {
          if (r.status !== "completed" && r.status !== "failed") continue;
          const payload = safeJsonParse<{ outcome?: string; finishedAt?: string; continuation?: { count?: number } }>(r.payload_json);
          // A retained row can already contain an outcome that was unknown at the snapshot time.
          if (payload?.finishedAt && payload.finishedAt > nowIso) continue;
          const isFail = r.status === "failed" || payload?.outcome === "failed";
          totalRuns += 1;
          if (isFail) failedRuns += 1;
          firstPassEligible += 1;
          if (!isFail && (payload?.continuation?.count ?? 0) === 0) firstPassSucceeded += 1;
        }
      }
    } finally {
      schDb.close();
    }
  }

  // 2. Task supervision decisions (readonly production DB, full window without truncation)
  const supDb = openReadonlySqlite(sources.supervisionDb);
  if (supDb) {
    try {
      if (hasTable(supDb, "decisions")) {
        for (const r of iterateRows<{ summary: string }>(supDb, "SELECT summary FROM decisions ORDER BY seq DESC")) {
          const s = safeJsonParse<{ outcome?: string; createdAt?: string }>(r.summary);
          if (!s?.createdAt || s.createdAt < sinceIso || s.createdAt > nowIso) continue;
          firstPassEligible += 1;
          if (s.outcome === "completed") firstPassSucceeded += 1;
        }
      }
    } finally {
      supDb.close();
    }
  }

  // 3. Quality evidence & operation durations (readonly production DB, full window without truncation)
  // Evidence and perf queues have independent source IDs. The launch and
  // operation IDs identify the same recovery across both queues.
  const timedRecoveries = new Set<string>();
  const recoveryKey = (client: string, revision: string | null, launchId: string, operationId: string) =>
    JSON.stringify([client, revision, launchId, operationId]);
  const addDuration = (client: string, action: string, ms: number, at: string, revision: string | null, opKey: string | null) => {
    if (action !== "terminal_send" && action !== "connection_recover" && action !== "terminal_output_paint") return;
    let recoveryLaunch: string | undefined;
    if (action === "connection_recover" && opKey && Number.isFinite(ms) && ms >= 0) {
      const [sourceId, launchId, opAction, operationId] = opKey.split("|");
      if (launchId && opAction === action && operationId) {
        timedRecoveries.add(recoveryKey(client, revision, launchId, operationId));
        if (sourceId) recoveryLaunch = JSON.stringify([client, revision, sourceId, launchId]);
      }
    }
    addInteraction(at, ms, `durations:${client}:${action}`, revision, recoveryLaunch);
  };
  const addStage = (client: string, at: string, revision: string | null, body: Record<string, unknown>) => {
    const { recoveryMs, launchId, operationId } = body;
    if (typeof recoveryMs !== "number") return;
    if (typeof launchId === "string" && typeof operationId === "string" &&
      timedRecoveries.has(recoveryKey(client, revision, launchId, operationId))) return;
    addInteraction(at, recoveryMs, `perf:${client}:connection_recover_stages`, revision);
  };
  const evDb = openReadonlySqlite(sources.qualityEvidenceDb);
  if (evDb) {
    try {
      if (hasTable(evDb, "events")) {
        const monitors = new Set<string>();
        for (const r of iterateRows<{ receivedAt: string; body: string }>(
          evDb,
          "SELECT receivedAt, body FROM events WHERE receivedAt BETWEEN ? AND ?",
          sinceIso, nowIso,
        )) {
          const ev = readQualityEvent(r.body);
          if (!ev) continue;
          const signature = monitorSignature(ev);
          if (signature) {
            if (monitors.has(signature)) {
              repeatedMonitorSamples += 1;
              continue;
            }
            monitors.add(signature);
          }
          totalRuns += 1;
          const isFault =
            ev.stage === "failed" || ev.stage === "rejected" ||
            ev.action === "backend_incident" || ev.action === "desktop_incident" ||
            Boolean(ev.failureCode) || (typeof ev.status === "number" && ev.status >= 500);
          if (isFault) failedRuns += 1;
        }
      }
      if (hasTable(evDb, "operation_durations")) {
        const columns = getTableColumns(evDb, "operation_durations");
        const revision = columns.has("sourceRevision") ? "sourceRevision" : "NULL";
        const opKey = columns.has("opKey") ? "opKey" : "NULL";
        for (const d of iterateRows<{ client: string; action: string; elapsedMs: number; at: string; revision: string | null; opKey: string | null }>(
          evDb,
          `SELECT client, action, elapsedMs, at, ${revision} AS revision, ${opKey} AS opKey FROM operation_durations WHERE at BETWEEN ? AND ? ORDER BY at`,
          sinceIso, nowIso,
        )) {
          addDuration(d.client, d.action, d.elapsedMs, d.at, d.revision, d.opKey);
        }
      }
    } finally {
      evDb.close();
    }
  }

  // 4. Performance telemetry DB (readonly production DB, full window without truncation)
  const perfDb = openReadonlySqlite(sources.qualityPerfDb);
  if (perfDb) {
    try {
      if (hasTable(perfDb, "perf_records")) {
        const revision = getTableColumns(perfDb, "perf_records").has("sourceRevision") ? "sourceRevision" : "NULL";
        for (const p of iterateRows<{ client: string; kind: string; at: string; body: string; revision: string | null }>(
          perfDb,
          `SELECT client, kind, at, body, ${revision} AS revision FROM perf_records WHERE at BETWEEN ? AND ?`,
          sinceIso, nowIso,
        )) {
          const body = safeJsonParse<Record<string, unknown>>(p.body);
          if (!body) continue;
          const group = `perf:${p.client}:${p.kind}`;
          if (p.kind === "terminal_output_paint" && typeof body.paintMs === "number") addInteraction(p.at, body.paintMs, group, p.revision);
          else if (p.kind === "connection_recover_stages") addStage(p.client, p.at, p.revision, body);
          else if (p.kind === "terminal_send" && typeof body.writeMs === "number") addInteraction(p.at, body.writeMs, group, p.revision);
        }
      }
    } finally {
      perfDb.close();
    }
  }

  // 5. Supplement from ledger signals (streamed across full window without truncation)
  let negationDeductions = 0;
  const fallbackToLedgerCounts = totalRuns === 0 && !sources.qualityEvidenceDb && !sources.scheduledTasksDb;
  const fallbackToLedgerPerf = perfSamples.values.length === 0;
  const consumeLedgerSignal = (id: string, source: string, isHealthy: boolean, meta: Record<string, unknown>, occurredAt: string, revision: string | null) => {
    if (meta.oracleKind === "implicit_user_feedback") {
      negationDeductions += 1;
    }
    if (
      fallbackToLedgerCounts &&
      (source.startsWith("quality-workflow") || source.startsWith("scheduled-tasks") || source === "logs:backend" || source === "desktop-incidents" || source === "deployer")
    ) {
      totalRuns += 1;
      if (!isHealthy) failedRuns += 1;
    }
    if (!fallbackToLedgerPerf || typeof meta.client !== "string") return;
    if (source === "quality-workflow:durations" && typeof meta.action === "string" && typeof meta.elapsedMs === "number") {
      const opKey = id.startsWith("qw-dur:") ? id.slice("qw-dur:".length) : null;
      addDuration(meta.client, meta.action, meta.elapsedMs, occurredAt, revision, opKey);
    } else if (source === "quality-workflow:perf") {
      if (meta.kind === "terminal_output_paint" && typeof meta.metricMs === "number") {
        addInteraction(occurredAt, meta.metricMs, `perf:${meta.client}:terminal_output_paint`, revision);
      } else if (meta.kind === "connection_recover_stages") {
        addStage(meta.client, occurredAt, revision, meta);
      }
    }
  };
  const ledgerRo = openReadonlySqlite(ledger.ledgerPath);
  if (ledgerRo) {
    try {
      if (hasTable(ledgerRo, "signals")) {
        // Replay durations in completion order before perf stages, just like the source databases.
        const order = fallbackToLedgerPerf ? " ORDER BY source, occurred_at" : "";
        for (const row of iterateRows<{ id: string; source: string; is_healthy: number; metadata_json: string; occurred_at: string; source_revision: string | null }>(
          ledgerRo,
          "SELECT id, source, is_healthy, metadata_json, occurred_at, source_revision FROM signals WHERE occurred_at BETWEEN ? AND ?" + order,
          sinceIso, nowIso,
        )) {
          consumeLedgerSignal(row.id, row.source, Number(row.is_healthy) === 1, safeJsonParse<Record<string, unknown>>(row.metadata_json) ?? {}, row.occurred_at, row.source_revision);
        }
      }
    } finally {
      ledgerRo.close();
    }
  } else {
    const signals = ledger.listRecentSignals(sinceIso, 1_000_000);
    if (fallbackToLedgerPerf) signals.sort((a, b) => a.source.localeCompare(b.source) || a.occurredAt.localeCompare(b.occurredAt));
    for (const sig of signals) {
      if (sig.occurredAt > nowIso) continue;
      consumeLedgerSignal(sig.id, sig.source, sig.isHealthy, sig.metadata ?? {}, sig.occurredAt, sig.sourceRevision);
    }
  }
  if (negationDeductions > 0 && firstPassEligible > 0) {
    firstPassSucceeded = Math.max(0, firstPassSucceeded - negationDeductions);
  }

  // 6. Living Eval coverage & pass rate
  const allCases = ledger.listLivingCases(undefined, "active");
  const coveredSet = new Set<string>();
  let passedCases = 0;
  for (const c of allCases) {
    if ((EVOLUTION_SUITES as readonly string[]).includes(c.suite)) coveredSet.add(c.suite);
    if (c.consecutivePasses > 0) passedCases += 1;
  }
  const livingEvalCoverageRate = EVOLUTION_SUITES.length > 0 ? coveredSet.size / EVOLUTION_SUITES.length : 0;
  const evalRunPassRate = readRecentEvalPassRate(evalHome);
  const livingEvalPassRate = evalRunPassRate ?? (allCases.length > 0 ? passedCases / allCases.length : null);

  // 7. MTTR across verified issues (firstSeenAt -> updatedAt in minutes)
  const verifiedIssues = ledger.listIssues({ status: "verified" })
    .filter((issue) => issue.blockReason !== "reconciled_non_fault_guardrail");
  let mttrMinutes: number | null = null;
  if (verifiedIssues.length > 0) {
    let totalMin = 0;
    let validCount = 0;
    for (const issue of verifiedIssues) {
      const start = Date.parse(issue.firstSeenAt);
      const end = Date.parse(issue.updatedAt);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        totalMin += (end - start) / 60_000;
        validCount += 1;
      }
    }
    if (validCount > 0) mttrMinutes = Math.round((totalMin / validCount) * 100) / 100;
  }

  const crashFailureRate = totalRuns > 0 ? Math.round((failedRuns / totalRuns) * 10_000) / 10_000 : 0;
  const firstPassSuccessRate = firstPassEligible > 0
    ? Math.round((firstPassSucceeded / firstPassEligible) * 10_000) / 10_000
    : 1;

  return {
    computedAt: nowIso,
    date: nowIso.slice(0, 10),
    windowHours,
    crashFailureRate,
    firstPassSuccessRate,
    coreInteractionP95Ms: nearestRankP95(perfSamples.values),
    coreInteractionP95ByGroup: perfSamples.p95ByGroup(),
    ...(postDeploySince && {
      postDeployInteraction: {
        since: postDeploySince,
        ...postDeploySamples.stats(),
        ...(compatible.values.length !== postDeploySamples.values.length && { revisionCompatible: compatible.stats() }),
        ...(batchValues.length < compatible.values.length && {
          byRecoveryBatch: { sampleCount: batchValues.length, p95Ms: nearestRankP95(batchValues) },
        }),
      },
    }),
    livingEvalCoverageRate: Math.round(livingEvalCoverageRate * 10_000) / 10_000,
    livingEvalPassRate: livingEvalPassRate === null ? null : Math.round(livingEvalPassRate * 10_000) / 10_000,
    mttrMinutes,
    sampleCounts: {
      totalRuns,
      failedRuns,
      repeatedMonitorSamples,
      firstPassEligible,
      firstPassSucceeded,
      perfSamples: perfSamples.values.length,
      coveredSuites: coveredSet.size,
      totalSuites: EVOLUTION_SUITES.length,
      verifiedIssues: verifiedIssues.length,
    },
  };
}

export interface EvaluatePostDeployNorthStarOptions extends ComputeNorthStarOptions {
  repoRoot?: string;
  autoRevertOnRegression?: boolean;
  enforceWindow24h?: boolean;
  revertShipper?: (badCommits: string[], reason: string) => Promise<RevertPrResult>;
}

export interface PostDeployNorthStarEvaluation {
  deploymentId: string;
  targetCommitSha: string;
  preMetrics: NorthStarMetricsSnapshot | null;
  postMetrics: NorthStarMetricsSnapshot;
  regressed: boolean;
  reasons: string[];
  regressionIssue: EvolutionIssueRecord | null;
  reopenedIssues: string[];
  revertResult: RevertPrResult | null;
}

function baselineInteractionGroups(
  ledger: EvolutionLedgerStore,
  pre: NorthStarMetricsSnapshot,
  options: ComputeNorthStarOptions,
) {
  if (pre.coreInteractionP95ByGroup) return pre.coreInteractionP95ByGroup;
  // Only trust a legacy window replay if it reproduces the stored aggregate.
  if (!Number.isFinite(Date.parse(pre.computedAt)) || !pre.sampleCounts?.perfSamples) return;
  const replay = computeNorthStarMetrics(ledger, {
    ...options, deployedAt: undefined, nowIso: pre.computedAt, windowHours: pre.windowHours,
  });
  if (replay.sampleCounts.perfSamples === pre.sampleCounts.perfSamples && replay.coreInteractionP95Ms === pre.coreInteractionP95Ms) {
    return replay.coreInteractionP95ByGroup;
  }
}

export async function evaluatePostDeployNorthStar(
  ledger: EvolutionLedgerStore,
  deploymentId: string,
  options: EvaluatePostDeployNorthStarOptions = {},
): Promise<PostDeployNorthStarEvaluation> {
  const deployment = ledger.getDeployment(deploymentId);
  if (!deployment) throw new Error(`Deployment not found: ${deploymentId}`);

  const nowIso = options.nowIso ?? new Date().toISOString();
  const deployedAt = deployment.finishedAt ?? deployment.startedAt;
  const postMetrics = computeNorthStarMetrics(ledger, { ...options, nowIso, deployedAt, deployedRevision: deployment.targetCommitSha });
  ledger.updateDeployment(deploymentId, { postMetrics });

  const preRaw = deployment.preMetrics as Partial<NorthStarMetricsSnapshot> | null;
  const preMetrics = preRaw && typeof preRaw.crashFailureRate === "number"
    ? (preRaw as NorthStarMetricsSnapshot)
    : null;

  const reasons: string[] = [];
  const deployedAtMs = Date.parse(deployedAt);
  const nowMs = Date.parse(nowIso);
  const within24h = options.enforceWindow24h === false || !Number.isFinite(deployedAtMs) || nowMs - deployedAtMs <= 24 * HOUR_MS;

  if (preMetrics && within24h) {
    const crashDelta = postMetrics.crashFailureRate - preMetrics.crashFailureRate;
    if (crashDelta >= CRASH_RATE_REGRESSION_DELTA) {
      reasons.push(
        `crashFailureRate rose by ${(crashDelta * 100).toFixed(2)}pp (${(preMetrics.crashFailureRate * 100).toFixed(2)}% -> ${(postMetrics.crashFailureRate * 100).toFixed(2)}%)`,
      );
    }
    // Fast samples aging out can raise the rolling P95 without any new slow interaction.
    const observed = postMetrics.postDeployInteraction;
    const fresh = observed?.revisionCompatible ?? observed;
    const pooled = preMetrics.coreInteractionP95Ms;
    if (
      typeof pooled === "number" && pooled > 0 &&
      typeof postMetrics.coreInteractionP95Ms === "number" &&
      typeof observed?.p95Ms === "number" && typeof fresh?.p95Ms === "number"
    ) {
      const ratio = (postMetrics.coreInteractionP95Ms - pooled) / pooled;
      const batchP95 = observed.byRecoveryBatch?.p95Ms ?? fresh.p95Ms;
      const freshRatio = (Math.min(observed.p95Ms, fresh.p95Ms, batchP95) - pooled) / pooled;
      if (ratio >= P95_REGRESSION_RATIO && freshRatio >= P95_REGRESSION_RATIO) {
        // More recoveries relative to paints can raise both pooled P95s with no slowdown.
        const baseline = baselineInteractionGroups(ledger, preMetrics, options);
        const groupRegressed = !baseline || !fresh.p95ByGroup || Object.entries(fresh.p95ByGroup).some(([group, ms]) => {
          const before = baseline[group] ?? pooled;
          return ms > before && ms - before >= P95_REGRESSION_RATIO * before;
        });
        if (groupRegressed) {
          reasons.push(
            `coreInteractionP95Ms regressed by ${(ratio * 100).toFixed(1)}% (${pooled}ms -> ${postMetrics.coreInteractionP95Ms}ms)`,
          );
        }
      }
    }
  }

  const regressed = reasons.length > 0;
  let regressionIssue: EvolutionIssueRecord | null = null;
  const reopenedIssues: string[] = [];
  let revertResult: RevertPrResult | null = null;

  if (regressed) {
    const shortSha = deployment.targetCommitSha.slice(0, 12);
    const reasonText = `Post-deploy North Star regression on ${shortSha}: ${reasons.join("; ")}`;
    const fp = `north_star_regression:${shortSha}`;
    const signal = {
      id: `north-star:${deploymentId}:${nowIso}`,
      source: "north-star",
      suite: "runtime-quality" as const,
      fingerprint: fp,
      severity: "p0" as const,
      isHealthy: false,
      sourceRevision: deployment.targetCommitSha,
      occurredAt: nowIso,
      payloadRef: `deployments#${deploymentId}`,
      metadata: { deploymentId, reasons, preMetrics, postMetrics },
    };
    ledger.upsertSignals([signal]);
    regressionIssue = ledger.upsertIssueFromSignal({
      signal,
      failureClass: "north_star_regression",
      rootCauseKey: `north-star:${shortSha}`,
      title: reasonText.slice(0, 140),
      impactScore: 150,
      now: nowIso,
    });

    for (const issue of ledger.listIssues({ status: "deployed_observing", deploymentId })) {
      ledger.transitionIssue(issue.fingerprint, "reopened_regression", {
        priorityScore: issue.priorityScore + 200,
        branchName: null, prNumber: null, prUrl: null, mergeCommitSha: null, deploymentId: null,
        blockReason: reasonText.slice(0, 240), updatedAt: nowIso,
      });
      reopenedIssues.push(issue.fingerprint);
    }

    if (options.autoRevertOnRegression) {
      revertResult = options.revertShipper
        ? await options.revertShipper([deployment.targetCommitSha], reasonText)
        : await shipRevertPr(ledger, [deployment.targetCommitSha], reasonText, {
            repoRoot: options.repoRoot ?? resolveEvolutionRepoRoot(),
          });
      if (revertResult.prUrl) {
        ledger.updateDeployment(deploymentId, { revertPrUrl: revertResult.prUrl });
      }
    }
  }

  return {
    deploymentId,
    targetCommitSha: deployment.targetCommitSha,
    preMetrics,
    postMetrics,
    regressed,
    reasons,
    regressionIssue,
    reopenedIssues,
    revertResult,
  };
}
