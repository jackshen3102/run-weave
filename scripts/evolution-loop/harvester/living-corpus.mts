import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  assertOutsideGitRepo,
  defaultEvolutionLedgerPath,
  loadBackendPackage,
  loadBetterSqlite3,
  openEvolutionLedger,
  resolveEvolutionRepoRoot,
  type EvolutionLedgerStore,
} from "../ledger/store.mts";
import {
  EVOLUTION_SUITES,
  type EvolutionSuiteName,
  type LivingCaseOracleKind,
  type LivingCaseRecord,
  type LivingCorpusStatusReport,
  type LivingCorpusSuiteStatus,
} from "../types.mts";
import {
  redactObject,
  redactSensitiveText,
  resolveEvolutionEvalHome,
  type HarvestedLivingCandidate,
} from "./paths.mts";

export const MAX_ACTIVE_CASES_PER_SUITE = 80;
export const MAX_CORE_ANCHORS_PER_SUITE = 20;
export const MAX_FAILURE_HARVEST_PER_SUITE = 40;
export const MAX_DISTRIBUTION_SAMPLES_PER_SUITE = 20;

const ALL_CORPUS_SUITES: readonly EvolutionSuiteName[] = [...EVOLUTION_SUITES, "terminal-state"];
const DAY_MS = 24 * 60 * 60 * 1000;

interface YamlMod {
  parse(text: string): unknown;
  stringify(value: unknown): string;
}
const getYaml = (repoRoot?: string): YamlMod => loadBackendPackage<YamlMod>("yaml", repoRoot);

export interface LivingEvalCaseDoc {
  id: string;
  suite: EvolutionSuiteName;
  title: string;
  description: string;
  executionKind: "snapshot_replay";
  group: string;
  split: "regression" | "capability";
  origin: "production_harvest" | "prod_distribution_sample";
  oracleKind: LivingCaseOracleKind;
  coreAnchor: boolean;
  capabilityTags: string[];
  rationale: string;
  input: {
    livingHarvest: true;
    snapshotRef: string;
    snapshotPath: string;
    source: string;
    fingerprint: string;
    oracle: Record<string, unknown>;
    extra: Record<string, unknown>;
  };
  expected: {
    verdict: "pass" | "fail";
    expectedOutcome?: string;
    rubricChecks?: string[];
    extra: Record<string, unknown>;
  };
  sourceRef: { kind: "run"; id: string; snapshotPath: string; capturedAt: string };
  updatedAt: string;
}

export interface SyncLivingCorpusOptions {
  evalHome?: string;
  stateRoot?: string;
  repoRoot?: string;
  nowIso?: string;
  maxActivePerSuite?: number;
}

export interface CorpusMetabolismOptions extends SyncLivingCorpusOptions {
  staleDays?: number;
  passThreshold?: number;
}

export function getLivingCasesFilePath(evalHome: string, suite: EvolutionSuiteName): string {
  return suite === "terminal-state"
    ? path.join(evalHome, "terminal-state", "living-cases.json")
    : path.join(evalHome, "suites", suite, "cases", "living-cases.yaml");
}

export function getLivingSnapshotPath(evalHome: string, suite: EvolutionSuiteName, caseId: string): string {
  return suite === "terminal-state"
    ? path.join(evalHome, "terminal-state", "snapshots", `${caseId}.json`)
    : path.join(evalHome, "suites", suite, "snapshots", `${caseId}.json`);
}

function getUserCasesFilePath(evalHome: string, suite: EvolutionSuiteName): string {
  return suite === "terminal-state"
    ? path.join(evalHome, "terminal-state", "user-cases.json")
    : path.join(evalHome, "suites", suite, "cases", "user-cases.yaml");
}

function atomicWritePrivate(filePath: string, content: string, repoRoot: string): void {
  assertOutsideGitRepo(filePath, repoRoot);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best-effort */ }
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomUUID()}`);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(tmp, 0o600); } catch { /* best-effort */ }
  fs.renameSync(tmp, filePath);
}

function readCaseArray<T>(filePath: string, suite: EvolutionSuiteName, repoRoot?: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return [];
    const parsed = (suite === "terminal-state" ? JSON.parse(raw) : getYaml(repoRoot).parse(raw)) as { cases?: T[] } | T[];
    return Array.isArray(parsed) ? parsed : Array.isArray(parsed?.cases) ? parsed.cases : [];
  } catch {
    return [];
  }
}

export function findLivingCaseDoc(
  evalHome: string,
  suite: EvolutionSuiteName,
  caseId: string,
  repoRoot?: string,
): LivingEvalCaseDoc | null {
  if (!evalHome || !caseId) return null;
  const filePath = getLivingCasesFilePath(evalHome, suite);
  const docs = readCaseArray<LivingEvalCaseDoc>(filePath, suite, repoRoot);
  const found = docs.find((doc) => doc && doc.id === caseId);
  if (found) return found;
  const snapPath = getLivingSnapshotPath(evalHome, suite, caseId);
  if (!fs.existsSync(snapPath)) return null;
  try {
    const snap = JSON.parse(fs.readFileSync(snapPath, "utf8")) as Record<string, unknown>;
    if (!snap || typeof snap !== "object" || snap.caseId !== caseId) return null;
    const oracle =
      snap.oracle && typeof snap.oracle === "object" && !Array.isArray(snap.oracle)
        ? (snap.oracle as Record<string, unknown>)
        : {};
    const originKind =
      snap.originKind === "prod_distribution_sample" || snap.originKind === "seed_anchor"
        ? snap.originKind
        : "failure_harvest";
    const oracleKind: LivingCaseOracleKind =
      snap.oracleKind === "implicit_user_feedback" || snap.oracleKind === "cross_model_consensus"
        ? snap.oracleKind
        : "hard_runtime";
    const occurredAt = typeof snap.occurredAt === "string" ? snap.occurredAt : new Date(0).toISOString();
    const fingerprint = typeof snap.fingerprint === "string" ? snap.fingerprint : caseId;
    const source = typeof snap.source === "string" ? snap.source : "archived_snapshot";
    const expectedHealthy = Boolean(oracle.expectedHealthy);
    return buildLivingCaseDoc(
      {
        caseId,
        suite,
        source,
        originKind,
        oracleKind,
        isCoreAnchor: originKind === "seed_anchor",
        fingerprint,
        title: fingerprint,
        description: fingerprint,
        group: `archived-${suite}`,
        occurredAt,
        expectedHealthy,
        oracle,
        snapshot:
          snap.snapshot && typeof snap.snapshot === "object" && !Array.isArray(snap.snapshot)
            ? (snap.snapshot as Record<string, unknown>)
            : {},
      },
      snapPath,
      occurredAt,
    );
  } catch {
    return null;
  }
}

function writeLivingCasesFile(filePath: string, suite: EvolutionSuiteName, cases: LivingEvalCaseDoc[], repoRoot: string): void {
  // Never emit deletedIds tombstones; archived cases are simply omitted from living-cases.
  const payload = { suite, cases };
  const serialized = suite === "terminal-state" ? `${JSON.stringify(payload, null, 2)}\n` : getYaml(repoRoot).stringify(payload);
  atomicWritePrivate(filePath, serialized, repoRoot);
}

function buildLivingCaseDoc(candidate: HarvestedLivingCandidate, snapshotPath: string, nowIso: string): LivingEvalCaseDoc {
  const isSample = candidate.originKind === "prod_distribution_sample";
  const safeTitle = redactSensitiveText(candidate.title).slice(0, 160);
  const safeDesc = redactSensitiveText(candidate.description || safeTitle).slice(0, 320);
  const explicitExpectedOutcome =
    typeof candidate.oracle.expectedOutcome === "string" && candidate.oracle.expectedOutcome.trim().length > 0
      ? candidate.oracle.expectedOutcome.trim()
      : undefined;
  const expectedOutcome = explicitExpectedOutcome ?? (candidate.expectedHealthy ? "healthy" : undefined);
  return {
    id: candidate.caseId,
    suite: candidate.suite,
    title: safeTitle,
    description: safeDesc,
    executionKind: "snapshot_replay",
    group: candidate.group,
    split: isSample ? "capability" : "regression",
    origin: isSample ? "prod_distribution_sample" : "production_harvest",
    oracleKind: candidate.oracleKind,
    coreAnchor: Boolean(candidate.isCoreAnchor || candidate.originKind === "seed_anchor"),
    capabilityTags: [candidate.suite, candidate.oracleKind, candidate.originKind],
    rationale: safeDesc,
    input: {
      livingHarvest: true,
      snapshotRef: snapshotPath,
      snapshotPath,
      source: candidate.source,
      fingerprint: candidate.fingerprint,
      oracle: redactObject({ kind: candidate.oracleKind, expectedHealthy: candidate.expectedHealthy, ...candidate.oracle }),
      extra: { livingHarvest: true, source: candidate.source, fingerprint: candidate.fingerprint, oracleKind: candidate.oracleKind },
    },
    expected: {
      verdict: candidate.expectedHealthy ? "pass" : "fail",
      ...(expectedOutcome ? { expectedOutcome } : {}),
      ...(candidate.oracleKind === "cross_model_consensus"
        ? { rubricChecks: ["living_semantic_quality"] }
        : {}),
      extra: { oracleKind: candidate.oracleKind, expectedHealthy: candidate.expectedHealthy },
    },
    sourceRef: { kind: "run", id: candidate.fingerprint, snapshotPath, capturedAt: candidate.occurredAt },
    updatedAt: nowIso,
  };
}

const byNewest = (a: LivingCaseRecord, b: LivingCaseRecord) =>
  b.lastSeenProdAt.localeCompare(a.lastSeenProdAt) || a.caseId.localeCompare(b.caseId);

function resolveProtectedCoreAnchors(
  active: LivingCaseRecord[],
  coreCap: number,
): {
  keptCoreAnchorIds: Set<string>;
  demotedAutoAnchors: LivingCaseRecord[];
  overflowSeedAnchors: LivingCaseRecord[];
} {
  const seedAnchors = active.filter((c) => c.originKind === "seed_anchor").sort(byNewest);
  const autoAnchors = active
    .filter((c) => c.isCoreAnchor && c.originKind !== "seed_anchor")
    .sort(byNewest);

  const keptCoreAnchorIds = new Set<string>();
  for (const c of seedAnchors.slice(0, coreCap)) keptCoreAnchorIds.add(c.caseId);
  const overflowSeedAnchors = seedAnchors.slice(coreCap);

  const remainingCoreSlots = Math.max(0, coreCap - keptCoreAnchorIds.size);
  for (const c of autoAnchors.slice(0, remainingCoreSlots)) keptCoreAnchorIds.add(c.caseId);
  const demotedAutoAnchors = autoAnchors.slice(remainingCoreSlots);

  return { keptCoreAnchorIds, demotedAutoAnchors, overflowSeedAnchors };
}

function demoteLedgerCoreAnchors(
  ledgerPath: string,
  caseIds: readonly string[],
  nowIso: string,
  repoRoot: string,
): void {
  if (caseIds.length === 0) return;
  const Driver = loadBetterSqlite3(repoRoot);
  const db = new Driver(ledgerPath, { timeout: 5000 });
  try {
    const stmt = db.prepare(
      "UPDATE living_cases SET is_core_anchor = 0, updated_at = ? WHERE case_id = ? AND origin_kind != 'seed_anchor'",
    );
    db.transaction(() => {
      for (const caseId of caseIds) stmt.run(nowIso, caseId);
    })();
  } finally {
    db.close();
  }
}

function selectQuotaSurvivors(
  active: LivingCaseRecord[],
  maxActive: number,
): {
  keep: Set<string>;
  keptCoreAnchorIds: Set<string>;
  demoteCoreAnchorIds: string[];
  evict: LivingCaseRecord[];
} {
  const safeMaxActive = Math.max(0, maxActive);
  const coreCap = Math.min(MAX_CORE_ANCHORS_PER_SUITE, safeMaxActive);
  const { keptCoreAnchorIds, demotedAutoAnchors, overflowSeedAnchors } =
    resolveProtectedCoreAnchors(active, coreCap);

  const keep = new Set<string>(keptCoreAnchorIds);
  const evict: LivingCaseRecord[] = [...overflowSeedAnchors];
  const demoteCoreAnchorIds = demotedAutoAnchors.map((c) => c.caseId);

  const failures = [
    ...active.filter((c) => !c.isCoreAnchor && c.originKind === "failure_harvest"),
    ...demotedAutoAnchors.filter((c) => c.originKind !== "prod_distribution_sample"),
  ].sort(byNewest);
  const samples = [
    ...active.filter((c) => !c.isCoreAnchor && c.originKind === "prod_distribution_sample"),
    ...demotedAutoAnchors.filter((c) => c.originKind === "prod_distribution_sample"),
  ].sort(byNewest);

  const nonCoreBudget = Math.max(0, safeMaxActive - keep.size);
  const failureCap = safeMaxActive === MAX_ACTIVE_CASES_PER_SUITE
    ? Math.min(MAX_FAILURE_HARVEST_PER_SUITE, nonCoreBudget)
    : Math.ceil((nonCoreBudget * 2) / 3);
  const sampleCap = safeMaxActive === MAX_ACTIVE_CASES_PER_SUITE
    ? Math.min(MAX_DISTRIBUTION_SAMPLES_PER_SUITE, Math.max(0, nonCoreBudget - Math.min(failures.length, failureCap)))
    : Math.max(0, nonCoreBudget - Math.min(failures.length, failureCap));

  for (const c of failures.slice(0, failureCap)) {
    if (keep.size < safeMaxActive) keep.add(c.caseId);
    else evict.push(c);
  }
  for (const c of samples.slice(0, sampleCap)) {
    if (keep.size < safeMaxActive) keep.add(c.caseId);
    else evict.push(c);
  }

  for (const c of [...failures.slice(failureCap), ...samples.slice(sampleCap)].sort(byNewest)) {
    if (keep.size < safeMaxActive) keep.add(c.caseId);
    else evict.push(c);
  }
  return { keep, keptCoreAnchorIds, demoteCoreAnchorIds, evict };
}

export function runCorpusMetabolism(
  ledger: EvolutionLedgerStore,
  options: CorpusMetabolismOptions = {},
): { archivedCaseIds: string[]; activeBySuite: Record<string, number> } {
  const evalHome = resolveEvolutionEvalHome(options.evalHome, options.stateRoot);
  const repoRoot = options.repoRoot ?? resolveEvolutionRepoRoot();
  const nowIso = options.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const staleDays = options.staleDays ?? 30;
  const passThreshold = options.passThreshold ?? 10;
  const maxActive = options.maxActivePerSuite ?? MAX_ACTIVE_CASES_PER_SUITE;
  const coreCap = Math.min(MAX_CORE_ANCHORS_PER_SUITE, Math.max(0, maxActive));

  const archivedCaseIds: string[] = [];
  const activeBySuite: Record<string, number> = {};

  for (const suite of ALL_CORPUS_SUITES) {
    const active = ledger.listLivingCases(suite, "active");
    if (active.length === 0) {
      activeBySuite[suite] = 0;
      // Reconciliation can archive the last case before this pass. Keep untracked docs intact.
      const filePath = getLivingCasesFilePath(evalHome, suite);
      const docs = readCaseArray<LivingEvalCaseDoc>(filePath, suite, repoRoot);
      const kept = docs.filter((doc) => ledger.getLivingCase(doc.id)?.lifecycle !== "archived");
      if (kept.length !== docs.length) writeLivingCasesFile(filePath, suite, kept, repoRoot);
      continue;
    }

    const initialCore = resolveProtectedCoreAnchors(active, coreCap);
    const remaining: LivingCaseRecord[] = [];
    for (const item of active) {
      const ageDays = (nowMs - (Date.parse(item.lastSeenProdAt) || nowMs)) / DAY_MS;
      const isProtectedCore = initialCore.keptCoreAnchorIds.has(item.caseId);
      if (!isProtectedCore && item.consecutivePasses >= passThreshold && ageDays >= staleDays) {
        if (ledger.archiveLivingCase(item.caseId, nowIso)) archivedCaseIds.push(item.caseId);
      } else {
        remaining.push(item);
      }
    }

    const { keep, keptCoreAnchorIds, demoteCoreAnchorIds, evict } = selectQuotaSurvivors(remaining, maxActive);
    const allDemoteIds = Array.from(
      new Set([...initialCore.demotedAutoAnchors.map((c) => c.caseId), ...demoteCoreAnchorIds]),
    ).filter((id) => !keptCoreAnchorIds.has(id));
    demoteLedgerCoreAnchors(ledger.ledgerPath, allDemoteIds, nowIso, repoRoot);
    for (const item of evict) {
      if (ledger.archiveLivingCase(item.caseId, nowIso)) archivedCaseIds.push(item.caseId);
    }

    activeBySuite[suite] = keep.size;
    const filePath = getLivingCasesFilePath(evalHome, suite);
    if (fs.existsSync(filePath)) {
      const filtered = readCaseArray<LivingEvalCaseDoc>(filePath, suite, repoRoot)
        .filter((doc) => keep.has(doc.id))
        .map((doc) => ({ ...doc, coreAnchor: keptCoreAnchorIds.has(doc.id) }));
      writeLivingCasesFile(filePath, suite, filtered, repoRoot);
    }
  }
  ledger.archiveIssuesWithArchivedCases(nowIso);
  return { archivedCaseIds, activeBySuite };
}

export function syncLivingCorpus(
  ledger: EvolutionLedgerStore,
  candidates: readonly HarvestedLivingCandidate[],
  options: SyncLivingCorpusOptions = {},
): { writtenCount: number; archivedCount: number; coveredSuites: string[] } {
  const evalHome = resolveEvolutionEvalHome(options.evalHome, options.stateRoot);
  const repoRoot = options.repoRoot ?? resolveEvolutionRepoRoot();
  const nowIso = options.nowIso ?? new Date().toISOString();
  const maxActive = options.maxActivePerSuite ?? MAX_ACTIVE_CASES_PER_SUITE;

  const bySuite = new Map<EvolutionSuiteName, Map<string, LivingEvalCaseDoc>>();
  let writtenCount = 0;

  for (const candidate of candidates) {
    const snapPath = getLivingSnapshotPath(evalHome, candidate.suite, candidate.caseId);
    const snapPayload = redactObject({
      schemaVersion: 1, caseId: candidate.caseId, suite: candidate.suite, source: candidate.source,
      originKind: candidate.originKind, oracleKind: candidate.oracleKind, fingerprint: candidate.fingerprint,
      occurredAt: candidate.occurredAt, oracle: candidate.oracle, snapshot: candidate.snapshot,
    });
    atomicWritePrivate(snapPath, `${JSON.stringify(snapPayload, null, 2)}\n`, repoRoot);

    ledger.upsertLivingCase({
      caseId: candidate.caseId, suite: candidate.suite, source: candidate.source,
      originKind: candidate.originKind, oracleKind: candidate.oracleKind, lifecycle: "active",
      isCoreAnchor: Boolean(candidate.isCoreAnchor || candidate.originKind === "seed_anchor"),
      consecutivePasses: 0, lastFailedAt: candidate.expectedHealthy ? null : candidate.occurredAt,
      lastSeenProdAt: candidate.occurredAt, snapshotPath: snapPath, updatedAt: nowIso,
    });

    let suiteDocs = bySuite.get(candidate.suite);
    if (!suiteDocs) {
      suiteDocs = new Map<string, LivingEvalCaseDoc>();
      for (const doc of readCaseArray<LivingEvalCaseDoc>(getLivingCasesFilePath(evalHome, candidate.suite), candidate.suite, repoRoot)) {
        if (doc?.id) suiteDocs.set(doc.id, doc);
      }
      bySuite.set(candidate.suite, suiteDocs);
    }
    suiteDocs.set(candidate.caseId, buildLivingCaseDoc(candidate, snapPath, nowIso));
    writtenCount += 1;
  }

  for (const [suite, docMap] of bySuite.entries()) {
    const activeSet = new Set(ledger.listLivingCases(suite, "active").map((r) => r.caseId));
    const ordered = Array.from(docMap.values()).filter((doc) => activeSet.has(doc.id)).sort((a, b) => a.id.localeCompare(b.id));
    writeLivingCasesFile(getLivingCasesFilePath(evalHome, suite), suite, ordered, repoRoot);
  }

  const metabolism = runCorpusMetabolism(ledger, { evalHome, stateRoot: options.stateRoot, repoRoot, nowIso, maxActivePerSuite: maxActive });
  const coveredSuites = Object.entries(metabolism.activeBySuite).filter(([, count]) => count > 0).map(([suite]) => suite).sort();
  return { writtenCount, archivedCount: metabolism.archivedCaseIds.length, coveredSuites };
}

export function getLivingCorpusStatus(options?: {
  evalHome?: string;
  stateRoot?: string;
  ledgerPath?: string;
  repoRoot?: string;
  ledger?: EvolutionLedgerStore;
}): LivingCorpusStatusReport {
  const evalHome = resolveEvolutionEvalHome(options?.evalHome, options?.stateRoot);
  const ledgerPath = options?.ledger?.ledgerPath ?? options?.ledgerPath ?? defaultEvolutionLedgerPath(options?.stateRoot);
  const ownsLedger = !options?.ledger;
  const ledger = options?.ledger ?? openEvolutionLedger(ledgerPath, { repoRoot: options?.repoRoot });
  try {
    const suites: LivingCorpusSuiteStatus[] = [];
    let totalActiveLivingCases = 0;
    let totalArchivedLivingCases = 0;
    let coveredSuites = 0;

    for (const suite of ALL_CORPUS_SUITES) {
      const all = ledger.listLivingCases(suite);
      const active = all.filter((c) => c.lifecycle === "active");
      const archived = all.filter((c) => c.lifecycle === "archived");
      const userCasesCount = readCaseArray(getUserCasesFilePath(evalHome, suite), suite, options?.repoRoot).length;
      totalActiveLivingCases += active.length;
      totalArchivedLivingCases += archived.length;
      if (active.length > 0) coveredSuites += 1;
      suites.push({
        suite,
        activeCount: active.length,
        archivedCount: archived.length,
        coreAnchorCount: active.filter((c) => c.isCoreAnchor || c.originKind === "seed_anchor").length,
        failureHarvestCount: active.filter((c) => c.originKind === "failure_harvest").length,
        distributionSampleCount: active.filter((c) => c.originKind === "prod_distribution_sample").length,
        livingCasesFile: getLivingCasesFilePath(evalHome, suite),
        userCasesCount,
      });
    }

    return {
      schemaVersion: 1,
      evalHome,
      ledgerPath,
      totalSuites: ALL_CORPUS_SUITES.length,
      coveredSuites,
      totalActiveLivingCases,
      totalArchivedLivingCases,
      suites,
    };
  } finally {
    if (ownsLedger) ledger.close();
  }
}
