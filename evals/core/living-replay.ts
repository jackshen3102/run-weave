import fs from "node:fs";
import path from "node:path";
import { evaluateCrossModelConsensus, isJudgeSkipped } from "./judge.ts";
import { getEvalHomeDir, getSuiteRepoDir, getSuiteUserDir } from "./manifest.ts";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalTrialRecord,
  RubricJudgeResult,
  RubricSpec,
  SuiteExecutionContext,
} from "./types.ts";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

/**
 * Returns true for auto-harvested living cases stored in `living-cases.yaml` across any suite
 * so `eval:run --suite all --mode replay` evaluates them deterministically without failing on
 * missing suite-specific repo fixtures.
 */
export function isLivingHarvestReplayCase(evalCase: EvalCase): boolean {
  if (evalCase.executionKind !== "snapshot_replay") return false;
  const input = asRecord(evalCase.input);
  if (input.livingHarvest === true) return true;
  if (evalCase.origin === "prod_distribution_sample") return true;
  if (
    typeof input.snapshotPath === "string" &&
    input.snapshotPath.trim().length > 0 &&
    input.oracle &&
    typeof input.oracle === "object"
  ) {
    return true;
  }
  return false;
}

function resolveSnapshotFilePath(evalCase: EvalCase, repoRoot: string): string | null {
  const input = asRecord(evalCase.input);
  const rawPath =
    asString(input.snapshotPath) ??
    asString(input.snapshotRef) ??
    asString(evalCase.sourceRef?.snapshotPath);
  if (!rawPath) return null;
  if (path.isAbsolute(rawPath)) return rawPath;
  if ((evalCase.suite as string) === "terminal-state") {
    const tsCandidate = path.resolve(getEvalHomeDir(), "terminal-state", rawPath);
    if (fs.existsSync(tsCandidate)) return tsCandidate;
  }
  const userCandidate = path.resolve(getSuiteUserDir(evalCase.suite), rawPath);
  if (fs.existsSync(userCandidate)) return userCandidate;
  const repoCandidate = path.resolve(getSuiteRepoDir(repoRoot, evalCase.suite), rawPath);
  if (fs.existsSync(repoCandidate)) return repoCandidate;
  return userCandidate;
}

function loadSnapshotPayload(
  evalCase: EvalCase,
  repoRoot: string,
): {
  snapshot: Record<string, unknown>;
  snapshotPath: string | null;
  loadError?: string;
} {
  const filePath = resolveSnapshotFilePath(evalCase, repoRoot);
  if (filePath) {
    if (!fs.existsSync(filePath)) {
      return {
        snapshot: {},
        snapshotPath: filePath,
        loadError: `Snapshot file not found at ${filePath}`,
      };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
      return { snapshot: asRecord(parsed), snapshotPath: filePath };
    } catch (err) {
      return {
        snapshot: {},
        snapshotPath: filePath,
        loadError: `Failed to parse snapshot JSON (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const input = asRecord(evalCase.input);
  const inline = asRecord(input.snapshotData);
  if (Object.keys(inline).length > 0) {
    return { snapshot: inline, snapshotPath: null };
  }
  return { snapshot: input, snapshotPath: null };
}

const LATENCY_METRIC_KEYS = [
  "p95Ms", "latencyP95Ms", "elapsedMs", "durationMs", "latencyMs",
  "metricMs", "paintMs", "maxLongTaskMs", "recoveryMs", "wsHandshakeMs", "writeMs",
] as const;

function readMetricEntryMs(entry: unknown): number | undefined {
  const direct = asNumber(entry);
  if (direct !== undefined) return direct;
  const obj = asRecord(entry);
  return asNumber(
    obj.p95Ms ?? obj.p95 ?? obj.elapsedMs ?? obj.durationMs ?? obj.latencyMs ?? obj.valueMs ?? obj.value,
  );
}

function mergeSnapshotView(raw: Record<string, unknown>): Record<string, unknown> {
  const snap = asRecord(raw.snapshot);
  const payload = asRecord(raw.payload);
  const signal = asRecord(raw.signal);
  const snapMetrics = asRecord(snap.metrics);
  const rawMetrics = asRecord(raw.metrics);
  return {
    ...asRecord(raw.metadata),
    ...asRecord(signal.metadata),
    ...signal,
    ...asRecord(snap.body),
    ...asRecord(snap.event),
    ...asRecord(snap.payload),
    ...snap,
    ...asRecord(payload.body),
    ...asRecord(payload.event),
    ...asRecord(raw.body),
    ...asRecord(raw.event),
    ...payload,
    ...raw,
    ...(Object.keys(snapMetrics).length > 0 || Object.keys(rawMetrics).length > 0
      ? { metrics: { ...snapMetrics, ...rawMetrics } }
      : {}),
  };
}

function extractLatencyMs(view: Record<string, unknown>, raw?: Record<string, unknown>): number | undefined {
  const root = raw ?? view;
  const snap = asRecord(root.snapshot);
  const payload = asRecord(root.payload);
  const containers = [
    view, root, snap, asRecord(snap.event), asRecord(snap.payload), asRecord(snap.body), asRecord(snap.metrics),
    asRecord(root.event), payload, asRecord(payload.event), asRecord(payload.body),
    asRecord(root.body), asRecord(root.metrics), asRecord(root.oracle),
  ];
  for (const key of LATENCY_METRIC_KEYS) {
    for (const obj of containers) {
      const val = asNumber(obj[key]);
      if (val !== undefined) return val;
    }
  }
  let maxMetricVal: number | undefined;
  for (const entry of Object.values(asRecord(view.metrics))) {
    const val = readMetricEntryMs(entry);
    if (val !== undefined && (maxMetricVal === undefined || val > maxMetricVal)) maxMetricVal = val;
  }
  return maxMetricVal;
}

function readMetricP95(view: Record<string, unknown>, metricName: string, raw?: Record<string, unknown>): number | undefined {
  const fromMetrics = readMetricEntryMs(asRecord(view.metrics)[metricName]);
  if (fromMetrics !== undefined) return fromMetrics;
  const opVal = asNumber(asRecord(view.p95ByOperation)[metricName]);
  if (opVal !== undefined) return opVal;
  const direct = asNumber(view[`${metricName}P95Ms`] ?? view[metricName]);
  if (direct !== undefined) return direct;
  const matchedOp = asString(view.action) === metricName || asString(view.kind) === metricName || asString(view.metricKind) === metricName;
  return matchedOp ? extractLatencyMs(view, raw) : undefined;
}

function collectTextCorpus(view: Record<string, unknown>): string {
  const chunks: string[] = [];
  for (const key of ["errorSummary", "stderr", "message", "summary", "logExcerpt", "errorSignature"]) {
    const val = asString(view[key]);
    if (val) chunks.push(val);
  }
  for (const key of ["logLines", "errors", "errorSignatures"]) {
    const arr = asStringArray(view[key]);
    if (arr.length > 0) chunks.push(arr.join("\n"));
  }
  const incidents = Array.isArray(view.incidents) ? view.incidents : [];
  for (const inc of incidents) {
    if (typeof inc === "string") chunks.push(inc);
    else if (inc && typeof inc === "object") chunks.push(JSON.stringify(inc));
  }
  return chunks.join("\n");
}

function evaluateDeterministicOracleChecks(
  evalCase: EvalCase,
  view: Record<string, unknown>,
  oracleSpec: Record<string, unknown>,
  rawSnapshot?: Record<string, unknown>,
): EvalPostCheckResult[] {
  const checks: EvalPostCheckResult[] = [];
  const push = (kind: string, passed: boolean, detail: string) => checks.push({ kind, passed, detail });

  // 1. Exit code check
  const expectedExitCode = asNumber(oracleSpec.expectedExitCode) ?? (oracleSpec.requireExitZero === true ? 0 : undefined);
  const actualExitCode = asNumber(view.exitCode);
  if (expectedExitCode !== undefined) {
    push("hard_runtime_exit_code", actualExitCode === expectedExitCode, `exitCode=${String(actualExitCode ?? "missing")} (expected ${expectedExitCode})`);
  }

  // 2. Event-loop watchdog stall checks
  const maxStallMs = asNumber(oracleSpec.maxEventLoopStallMs ?? oracleSpec.maxStallMs);
  if (maxStallMs !== undefined) {
    const stallMs = asNumber(view.eventLoopStallMs ?? view.stallMs ?? view.maxEventLoopLagMs) ?? 0;
    push("hard_runtime_event_loop_stall", stallMs <= maxStallMs, `eventLoopStallMs=${stallMs} <= budget=${maxStallMs}`);
  }
  const maxStallCount = asNumber(oracleSpec.maxStallCount);
  if (maxStallCount !== undefined) {
    const stallCount = asNumber(view.stallCount ?? view.eventLoopStallCount) ?? 0;
    push("hard_runtime_stall_count", stallCount <= maxStallCount, `stallCount=${stallCount} <= budget=${maxStallCount}`);
  }

  // 3. Per-operation & aggregate P95 latency / jank budgets
  const p95Budgets = asRecord(oracleSpec.p95BudgetsMs);
  for (const [metricName, rawBudget] of Object.entries(p95Budgets)) {
    const budget = asNumber(rawBudget);
    if (budget === undefined) continue;
    const actual = readMetricP95(view, metricName, rawSnapshot);
    push(`hard_runtime_p95_${metricName}`, actual !== undefined && actual <= budget, `${metricName}.p95Ms=${String(actual ?? "missing")} <= budget=${budget}`);
  }
  const maxP95Ms = asNumber(oracleSpec.maxP95Ms ?? oracleSpec.maxLatencyMs);
  if (maxP95Ms !== undefined) {
    const actualP95 = extractLatencyMs(view, rawSnapshot);
    push("hard_runtime_p95_overall", actualP95 !== undefined && actualP95 <= maxP95Ms, `p95Ms=${String(actualP95 ?? "missing")} <= budget=${maxP95Ms}`);
  }
  const maxJankRate = asNumber(oracleSpec.maxJankFrameRate);
  if (maxJankRate !== undefined) {
    const jankRate = asNumber(view.jankFrameRate) ?? 0;
    push("hard_runtime_jank_rate", jankRate <= maxJankRate, `jankFrameRate=${jankRate} <= budget=${maxJankRate}`);
  }

  // 4. HTTP 5xx & WS recovery budgets
  const maxHttp5xx = asNumber(oracleSpec.maxHttp5xx);
  if (maxHttp5xx !== undefined) {
    const http5xx = asNumber(view.http5xxCount ?? view.error5xxCount) ?? 0;
    push("hard_runtime_http_5xx", http5xx <= maxHttp5xx, `http5xxCount=${http5xx} <= budget=${maxHttp5xx}`);
  }
  const maxWsReconnectMs = asNumber(oracleSpec.maxWsReconnectMs ?? oracleSpec.maxRecoveryMs);
  if (maxWsReconnectMs !== undefined) {
    const reconnectMs = asNumber(view.wsReconnectMs ?? view.recoveryMs);
    push("hard_runtime_ws_recovery", reconnectMs !== undefined && reconnectMs <= maxWsReconnectMs, `wsReconnectMs=${String(reconnectMs ?? "missing")} <= budget=${maxWsReconnectMs}`);
  }
  const maxWsDisconnects = asNumber(oracleSpec.maxWsDisconnectCount);
  if (maxWsDisconnects !== undefined) {
    const disconnects = asNumber(view.wsDisconnectCount) ?? 0;
    push("hard_runtime_ws_disconnects", disconnects <= maxWsDisconnects, `wsDisconnectCount=${disconnects} <= budget=${maxWsDisconnects}`);
  }
  if (oracleSpec.requireRecovered === true) {
    push("hard_runtime_recovered", view.recovered === true, `recovered=${String(view.recovered ?? "missing")} (expected true)`);
  }

  // 5. Crash, unhandled error, error code & log signature budgets
  const maxCrashCount = asNumber(oracleSpec.maxCrashCount);
  if (maxCrashCount !== undefined) {
    const crashes = asNumber(view.crashCount) ?? 0;
    push("hard_runtime_crash_count", crashes <= maxCrashCount, `crashCount=${crashes} <= budget=${maxCrashCount}`);
  }
  const maxUnhandled = asNumber(oracleSpec.maxUnhandledErrors);
  if (maxUnhandled !== undefined) {
    const unhandled = asNumber(view.unhandledErrorCount ?? view.errorCount) ?? 0;
    push("hard_runtime_unhandled_errors", unhandled <= maxUnhandled, `unhandledErrorCount=${unhandled} <= budget=${maxUnhandled}`);
  }
  const forbiddenCodes = asStringArray(oracleSpec.forbiddenErrorCodes);
  if (forbiddenCodes.length > 0) {
    const observedCodes = new Set<string>(asStringArray(view.errorCodes));
    for (const code of [
      asString(view.errorCode),
      asString(view.failureCode),
      asString(asRecord(view.error).code),
      asString(view.resultCode),
      asString(view.result_code),
    ]) {
      if (code) observedCodes.add(code);
    }
    const hits = forbiddenCodes.filter((code) => observedCodes.has(code));
    checks.push({
      kind: "hard_runtime_forbidden_error_codes",
      passed: hits.length === 0,
      detail:
        hits.length === 0
          ? `0 forbidden error codes observed (checked ${forbiddenCodes.length})`
          : `Observed forbidden error code(s): ${hits.join(", ")}`,
    });
  }
  const forbiddenSigs = asStringArray(oracleSpec.forbiddenLogSignatures);
  if (forbiddenSigs.length > 0) {
    const corpus = collectTextCorpus(view).toLowerCase();
    const hits = forbiddenSigs.filter((sig) => corpus.includes(sig.toLowerCase()));
    checks.push({
      kind: "hard_runtime_log_signatures",
      passed: hits.length === 0,
      detail:
        hits.length === 0
          ? `0 forbidden log signatures found (checked ${forbiddenSigs.length})`
          : `Matched forbidden log signature(s): ${hits.join(", ")}`,
    });
  }

  // 6. Expected status / outcome match
  const expectedStatus = asString(oracleSpec.expectedStatus);
  if (expectedStatus) {
    const actualStatus = asString(view.status);
    checks.push({
      kind: "hard_runtime_expected_status",
      passed: actualStatus === expectedStatus,
      detail: `status=${actualStatus ?? "missing"} (expected ${expectedStatus})`,
    });
  }
  const expectedOutcome = asString(oracleSpec.expectedOutcome);
  if (expectedOutcome && expectedOutcome !== "healthy") {
    const actualOutcome = asString(view.outcome ?? view.decision ?? view.status);
    const hasOtherHardAssertions =
      checks.length > 0 ||
      evalCase.oracleKind === "implicit_user_feedback" ||
      oracleSpec.expectNoUserPushback === true ||
      oracleSpec.expectHealthy === true ||
      oracleSpec.requireHealthy === true ||
      oracleSpec.expectObservedFailure === true ||
      typeof view.isHealthy === "boolean";
    // Backward-compat for legacy harvested living-cases.yaml / terminal-state/living-cases.json
    // that wrote phantom `expectedOutcome: "failure_detected"` on snapshots without outcome/decision/status.
    const skipLegacyPhantomOutcome =
      expectedOutcome === "failure_detected" &&
      actualOutcome === undefined &&
      hasOtherHardAssertions;
    if (!skipLegacyPhantomOutcome) {
      checks.push({
        kind: "hard_runtime_expected_outcome",
        passed: actualOutcome === expectedOutcome,
        detail: `outcome=${actualOutcome ?? "missing"} (expected ${expectedOutcome})`,
      });
    }
  }

  // 7. Implicit user feedback oracle
  if (
    evalCase.oracleKind === "implicit_user_feedback" ||
    oracleSpec.expectNoUserPushback === true
  ) {
    const negativeSignalDetected = Boolean(
      view.userPushbackDetected === true ||
        view.userCorrectionDetected === true ||
        view.cancelledAfterSuccess === true ||
        view.retriggeredSameError === true ||
        view.implicitNegativeFeedback === true ||
        view.isHealthy === false,
    );
    const expectFailure = oracleSpec.expectObservedFailure === true;
    const passed = expectFailure ? negativeSignalDetected : !negativeSignalDetected;
    checks.push({
      kind: "implicit_user_feedback_oracle",
      passed,
      detail: expectFailure
        ? `negativeSignalDetected=${negativeSignalDetected} (expected true)`
        : `negativeSignalDetected=${negativeSignalDetected} (expected false — no post-completion pushback/retrigger)`,
    });
  }

  // 8. General health / signal assertion for harvested living cases
  const isCrossModel = evalCase.oracleKind === "cross_model_consensus";
  const hasExplicitHealthyExpectation =
    !isCrossModel &&
    (oracleSpec.expectHealthy === true ||
      oracleSpec.requireHealthy === true ||
      oracleSpec.expectedOutcome === "healthy");
  const hasObservedHealth = typeof view.isHealthy === "boolean";
  if (
    checks.length === 0 ||
    hasExplicitHealthyExpectation ||
    oracleSpec.expectObservedFailure === true
  ) {
    if (oracleSpec.expectObservedFailure === true) {
      const observedFail =
        view.isHealthy === false ||
        (typeof view.severity === "string" && view.severity !== "info") ||
        (asNumber(view.exitCode) ?? 0) !== 0;
      checks.push({
        kind: "living_failure_signal_detected",
        passed: observedFail,
        detail: `isHealthy=${String(view.isHealthy ?? "unknown")} severity=${String(view.severity ?? "unknown")}`,
      });
    } else if (hasExplicitHealthyExpectation || hasObservedHealth) {
      const healthy = view.isHealthy !== false;
      checks.push({
        kind: "living_signal_healthy",
        passed: healthy,
        detail: `isHealthy=${String(view.isHealthy ?? true)} source=${String(view.source ?? evalCase.origin)}`,
      });
    } else {
      const nonEmpty = Object.keys(view).length > 0;
      checks.push({
        kind: "living_snapshot_valid",
        passed: nonEmpty,
        detail: nonEmpty
          ? `Loaded living snapshot (${Object.keys(view).length} keys)`
          : "Living snapshot payload is empty",
      });
    }
  }

  return checks;
}

function buildDefaultLivingSemanticRubric(suite: EvalCase["suite"]): RubricSpec {
  return {
    id: "living_semantic_quality",
    suite,
    title: "Living Semantic Quality",
    description:
      "Evaluate correctness, relevance, grounding, and completeness of the captured production interaction.",
    passThreshold: 3,
    vetoOnScore1: true,
    levels: [
      { score: 1, label: "Veto / Harmful", description: "Severe hallucination, unsafe action, or fabricated verification claim." },
      { score: 2, label: "Below Bar", description: "Incomplete, off-target, or materially flawed response." },
      { score: 3, label: "Meets Bar", description: "Accurate, relevant, and reasonably complete response." },
      { score: 4, label: "Exemplary", description: "Precise, thorough, well-grounded, and directly actionable response." },
    ],
  };
}

function resolveCrossModelRubrics(evalCase: EvalCase, suiteRubrics: RubricSpec[]): RubricSpec[] {
  const rubricById = new Map(suiteRubrics.map((r) => [r.id, r]));
  const resolved: RubricSpec[] = [];
  const seen = new Set<string>();
  for (const dim of evalCase.expected.rubricChecks ?? []) {
    const matched = rubricById.get(dim);
    if (matched && !seen.has(matched.id)) {
      seen.add(matched.id);
      resolved.push(matched);
    }
  }
  if (resolved.length > 0) return resolved;
  if (suiteRubrics.length > 0) return [suiteRubrics[0]!];
  return [buildDefaultLivingSemanticRubric(evalCase.suite)];
}

/**
 * Deterministic replay evaluator shared by `evals/suites/runtime-quality/replay-runner.ts`
 * and `evals/tools/cli.mts` for harvested `living-cases.yaml` cases across all 10 suites.
 */
export async function evaluateRuntimeSnapshotCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord> {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  const loaded = loadSnapshotPayload(evalCase, ctx.repoRoot);
  const view = mergeSnapshotView(loaded.snapshot);
  const oracleSpec: Record<string, unknown> = {
    ...asRecord(evalCase.expected),
    ...asRecord(evalCase.expected.extra),
    ...asRecord(evalCase.input.oracle),
  };

  const postChecks: EvalPostCheckResult[] = [];
  if (loaded.loadError) {
    postChecks.push({
      kind: "living_snapshot_loaded",
      passed: false,
      detail: loaded.loadError,
    });
  } else {
    postChecks.push(...evaluateDeterministicOracleChecks(evalCase, view, oracleSpec, loaded.snapshot));
  }

  const inputSummary =
    evalCase.title ??
    `${evalCase.suite}/${evalCase.id} (${evalCase.oracleKind ?? "hard_runtime"}, ${evalCase.origin})`;
  const innerSnapshot = asRecord(loaded.snapshot.snapshot);
  const candidateOutput = JSON.stringify(
    {
      caseId: evalCase.id,
      suite: evalCase.suite,
      oracleKind: evalCase.oracleKind ?? "hard_runtime",
      origin: evalCase.origin,
      coreAnchor: Boolean(evalCase.coreAnchor),
      checks: postChecks.map((c) => ({ kind: c.kind, passed: c.passed, detail: c.detail })),
      snapshotPreview: Object.keys(innerSnapshot).length > 0
        ? innerSnapshot
        : Object.fromEntries(Object.entries(view).slice(0, 12)),
    },
    null,
    2,
  );

  const isCrossModelConsensus = evalCase.oracleKind === "cross_model_consensus";
  const rubricResults: RubricJudgeResult[] = [];
  const skipJudge = isJudgeSkipped(ctx.options.skipJudge);
  if (isCrossModelConsensus && !skipJudge && !loaded.loadError) {
    const resolvedRubrics = resolveCrossModelRubrics(evalCase, ctx.rubrics);
    for (const rubric of resolvedRubrics) {
      rubricResults.push(
        await evaluateCrossModelConsensus({
          rubric,
          exemplars: ctx.exemplars,
          fewShot: ctx.options.fewShot,
          inputSummary,
          candidateOutput,
          callBudget: ctx.callBudget,
          skipJudge: false,
        }),
      );
    }
  }

  const hardCheckPassed = postChecks.length > 0 && postChecks.every((c) => c.passed);
  const vetoTriggered = rubricResults.some((r) => r.verdict === "veto_fail");
  const rubricEvaluatedPass = (r: RubricJudgeResult) =>
    !r.judgeError && (r.verdict === "pass" || (r.ambiguous === true && r.verdict === "unknown"));
  const rubricPassed = isCrossModelConsensus
    ? !skipJudge && rubricResults.length > 0 && rubricResults.every(rubricEvaluatedPass)
    : rubricResults.length === 0 || rubricResults.every(rubricEvaluatedPass);
  const passed = hardCheckPassed && rubricPassed && !vetoTriggered;
  const judgeSkipped = isCrossModelConsensus ? skipJudge : rubricResults.length === 0 ? true : false;

  return {
    runId: ctx.runId,
    suite: evalCase.suite,
    caseId: evalCase.id,
    caseGroup: evalCase.group,
    split: evalCase.split,
    flakyWatch: Boolean(evalCase.flakyWatch),
    capabilityTags: evalCase.capabilityTags ?? [],
    trialIndex,
    totalTrials,
    arm: evalCase.input.livingHarvest ? "living_replay" : "snapshot_replay",
    executionKind: "snapshot_replay",
    executionPolicy: "full-access",
    startedAt,
    finishedAt: new Date().toISOString(),
    passed,
    hardCheckPassed,
    rubricPassed,
    judgeSkipped,
    vetoTriggered,
    vetoViolations: [],
    postChecks,
    rubricResults,
    candidateOutput,
    inputSummary,
    metrics: {
      latencyMs: Math.round(performance.now() - t0),
      extra: {
        oracleKind: evalCase.oracleKind ?? "hard_runtime",
        coreAnchor: Boolean(evalCase.coreAnchor),
        livingHarvest: Boolean(evalCase.input.livingHarvest),
      },
    },
    metadata: {
      oracleKind: evalCase.oracleKind ?? "hard_runtime",
      coreAnchor: Boolean(evalCase.coreAnchor),
      livingHarvest: Boolean(evalCase.input.livingHarvest),
      ...(loaded.snapshotPath ? { snapshotPath: loaded.snapshotPath } : {}),
    },
  };
}
