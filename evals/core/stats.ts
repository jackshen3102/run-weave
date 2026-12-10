import {
  classifyTrialError,
  INFRA_CIRCUIT_BREAKER_THRESHOLD,
} from "./error-policy.ts";
import type {
  ArmPolicyBreakdown,
  BinaryConfusionMetrics,
  CaseStabilitySummary,
  EvalExecutionPolicy,
  EvalRunManifest,
  EvalSplit,
  EvalTrialRecord,
  ExemplarVerdict,
  FourDimensionSummary,
  JudgeCalibrationAttachment,
  JudgeVerdict,
  PairedComparisonSummary,
  PercentileStats,
  RoganGladenEstimate,
  TrialErrorCategory,
  VerdictConfusionSummary,
} from "./types.ts";

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function logFactorial(n: number): number {
  if (n <= 1) return 0;
  let sum = 0;
  for (let i = 2; i <= n; i++) sum += Math.log(i);
  return sum;
}

function logChoose(n: number, k: number): number {
  if (k < 0 || k > n) return Number.NEGATIVE_INFINITY;
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

/** Unbiased Pass@k estimator: 1 - C(n-c, k) / C(n, k). */
export function computePassAtK(n: number, c: number, k: number): number {
  if (n <= 0 || k <= 0) return 0;
  if (c <= 0) return 0;
  if (k > n) return c > 0 ? 1 : 0;
  if (n - c < k) return 1;
  const ratio = Math.exp(logChoose(n - c, k) - logChoose(n, k));
  return round4(Math.max(0, Math.min(1, 1 - ratio)));
}

/** Pass^k consistency estimator: (c / n)^k. */
export function computePassPowerK(n: number, c: number, k: number): number {
  if (n <= 0 || k <= 0) return 0;
  if (c <= 0) return 0;
  if (c >= n) return 1;
  return round4(Math.pow(c / n, k));
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return round4(sorted[idx] ?? 0);
}

export function computePercentileStats(values: number[]): PercentileStats {
  if (values.length === 0) return { p50: 0, p95: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    max: round4(sorted[sorted.length - 1] ?? 0),
  };
}

/** Exact two-sided McNemar binomial test on discordant counts (improved, regressed). */
export function mcnemarExactPValue(improved: number, regressed: number): number {
  const n = improved + regressed;
  if (n === 0) return 1;
  const k = Math.min(improved, regressed);
  let tail = 0;
  for (let i = 0; i <= k; i++) {
    tail += Math.exp(logChoose(n, i) - n * Math.LN2);
  }
  return round4(Math.min(1, 2 * tail));
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface GroupPairedOutcome {
  group: string;
  deltas: number[];
}

/**
 * Cluster/group bootstrap 95% CI over case-group deltas (default 10,000 resamples).
 */
export function groupedBootstrapDiffCI95(
  groups: GroupPairedOutcome[],
  iterations = 10_000,
  seed = 20261202,
): [number, number] {
  if (groups.length === 0) return [0, 0];
  const rand = mulberry32(seed);
  const groupSums = groups.map((g) => ({
    sum: g.deltas.reduce((acc, d) => acc + d, 0),
    count: g.deltas.length,
  }));
  const samples: number[] = new Array(iterations);
  const m = groupSums.length;
  for (let iter = 0; iter < iterations; iter++) {
    let totalSum = 0;
    let totalCount = 0;
    for (let j = 0; j < m; j++) {
      const pick = groupSums[Math.floor(rand() * m)]!;
      totalSum += pick.sum;
      totalCount += pick.count;
    }
    samples[iter] = totalCount > 0 ? totalSum / totalCount : 0;
  }
  samples.sort((a, b) => a - b);
  const lo = samples[Math.floor(0.025 * iterations)] ?? 0;
  const hi = samples[Math.min(iterations - 1, Math.floor(0.975 * iterations))] ?? 0;
  return [round4(lo), round4(hi)];
}

function normalizeExecutionPolicy(raw: unknown): EvalExecutionPolicy {
  return raw === "full-access" ? "full-access" : "none";
}

function caseArmKey(t: EvalTrialRecord): string {
  return `${t.suite}::${t.caseId}::${t.arm ?? "default"}::${normalizeExecutionPolicy(t.executionPolicy)}`;
}

function groupValidTrialsByCaseAndIndex(
  trials: EvalTrialRecord[],
): Map<string, { group: string; byTrialIndex: Map<number, EvalTrialRecord> }> {
  const out = new Map<string, { group: string; byTrialIndex: Map<number, EvalTrialRecord> }>();
  for (const t of trials) {
    const cls = classifyTrialError({
      passed: t.passed,
      vetoTriggered: t.vetoTriggered,
      error: t.error,
      rubricResults: t.rubricResults,
      metadata: t.metadata,
      errorCategory: t.errorCategory,
      rewardValid: t.rewardValid,
    });
    if (!cls.rewardValid) continue;
    const key = caseArmKey(t);
    let bucket = out.get(key);
    if (!bucket) {
      bucket = { group: t.caseGroup ?? key, byTrialIndex: new Map() };
      out.set(key, bucket);
    }
    bucket.byTrialIndex.set(t.trialIndex, t);
  }
  return out;
}

export function computePairedComparison(
  baselineRunId: string,
  baselineTrials: EvalTrialRecord[],
  currentTrials: EvalTrialRecord[],
  bootstrapIterations = 10_000,
): PairedComparisonSummary {
  const baseMap = groupValidTrialsByCaseAndIndex(baselineTrials);
  const currMap = groupValidTrialsByCaseAndIndex(currentTrials);

  let bothPass = 0;
  let bothFail = 0;
  let improvedCount = 0;
  let regressedCount = 0;
  let totalDelta = 0;
  const byGroup = new Map<string, number[]>();

  for (const [key, currBucket] of currMap) {
    const baseBucket = baseMap.get(key);
    if (!baseBucket) continue;

    // Pair strictly on trial indices valid on BOTH sides so a missing/invalid trial
    // on one side cannot create a denominator mismatch or phantom improvement.
    const commonIndices = Array.from(currBucket.byTrialIndex.keys()).filter((idx) =>
      baseBucket.byTrialIndex.has(idx),
    );
    if (commonIndices.length === 0) continue;

    const basePasses = commonIndices.filter((idx) => {
      const t = baseBucket.byTrialIndex.get(idx)!;
      return t.passed && !t.vetoTriggered;
    }).length;
    const currPasses = commonIndices.filter((idx) => {
      const t = currBucket.byTrialIndex.get(idx)!;
      return t.passed && !t.vetoTriggered;
    }).length;

    const basePassed = basePasses === commonIndices.length;
    const currPassed = currPasses === commonIndices.length;
    const basePassRate = basePasses / commonIndices.length;
    const currPassRate = currPasses / commonIndices.length;

    if (basePassed && currPassed) bothPass++;
    else if (!basePassed && !currPassed) bothFail++;
    else if (!basePassed && currPassed) improvedCount++;
    else if (basePassed && !currPassed) regressedCount++;

    const delta = currPassRate - basePassRate;
    totalDelta += delta;
    const arr = byGroup.get(currBucket.group) ?? [];
    arr.push(delta);
    byGroup.set(currBucket.group, arr);
  }

  const pairedCases = bothPass + bothFail + improvedCount + regressedCount;
  const groups: GroupPairedOutcome[] = Array.from(byGroup.entries()).map(
    ([group, deltas]) => ({ group, deltas }),
  );

  return {
    baselineRunId,
    pairedCases,
    bothPass,
    bothFail,
    improvedCount,
    regressedCount,
    deltaPassRate: pairedCases > 0 ? round4(totalDelta / pairedCases) : 0,
    mcnemarPValue: mcnemarExactPValue(improvedCount, regressedCount),
    bootstrapCi95: groupedBootstrapDiffCI95(groups, bootstrapIterations),
    bootstrapIterations,
  };
}

/** Unweighted Cohen's Kappa for categorical labels (e.g. pass/fail/veto_fail). */
export function computeCohenKappa(
  pairs: Array<{ human: string; judge: string }>,
): number {
  const n = pairs.length;
  if (n === 0) return 0;
  const labels = Array.from(
    new Set(pairs.flatMap((p) => [p.human, p.judge])),
  );
  let agree = 0;
  const humanCounts = new Map<string, number>();
  const judgeCounts = new Map<string, number>();
  for (const { human, judge } of pairs) {
    if (human === judge) agree++;
    humanCounts.set(human, (humanCounts.get(human) ?? 0) + 1);
    judgeCounts.set(judge, (judgeCounts.get(judge) ?? 0) + 1);
  }
  const po = agree / n;
  let pe = 0;
  for (const label of labels) {
    pe += ((humanCounts.get(label) ?? 0) / n) * ((judgeCounts.get(label) ?? 0) / n);
  }
  if (Math.abs(1 - pe) < 1e-12) return po === 1 ? 1 : 0;
  return round4((po - pe) / (1 - pe));
}

/** Quadratic weighted Cohen's Kappa for ordinal rubric scores (1..4); ignores ungraded judge=0 ("unknown"). */
export function computeWeightedKappa(
  pairs: Array<{ human: number; judge: number }>,
  minScore = 1,
  maxScore = 4,
): number {
  const graded = pairs.filter((p) => Number.isFinite(p.judge) && p.judge >= minScore);
  const n = graded.length;
  if (n === 0) return 0;
  const k = maxScore - minScore + 1;
  if (k <= 1) return 1;
  const observed: number[][] = Array.from({ length: k }, () => new Array(k).fill(0));
  const rowTotals = new Array(k).fill(0);
  const colTotals = new Array(k).fill(0);
  for (const { human, judge } of graded) {
    const r = Math.min(k - 1, Math.max(0, Math.round(human) - minScore));
    const c = Math.min(k - 1, Math.max(0, Math.round(judge) - minScore));
    observed[r]![c]! += 1;
    rowTotals[r]! += 1;
    colTotals[c]! += 1;
  }
  const denom = (k - 1) * (k - 1);
  let obsWeighted = 0;
  let expWeighted = 0;
  for (let i = 0; i < k; i++) {
    for (let j = 0; j < k; j++) {
      const w = ((i - j) * (i - j)) / denom;
      obsWeighted += w * (observed[i]![j]! / n);
      expWeighted += w * ((rowTotals[i]! / n) * (colTotals[j]! / n));
    }
  }
  if (Math.abs(expWeighted) < 1e-12) return obsWeighted === 0 ? 1 : 0;
  return round4(1 - obsWeighted / expWeighted);
}

function ratioOrNull(num: number, denom: number): number | null {
  if (denom <= 0) return null;
  return round4(num / denom);
}

/** Binary confusion matrix (TP/FP/TN/FN and derived TPR/TNR/FPR/FNR/Precision/F1/Accuracy). */
export function computeBinaryConfusion(
  pairs: Array<{ human: boolean; judge: boolean }>,
  labels?: { positiveLabel?: string; negativeLabel?: string },
): BinaryConfusionMetrics {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  for (const { human, judge } of pairs) {
    if (human && judge) tp++;
    else if (!human && judge) fp++;
    else if (!human && !judge) tn++;
    else fn++;
  }
  const total = tp + fp + tn + fn;
  return {
    positiveLabel: labels?.positiveLabel ?? "positive",
    negativeLabel: labels?.negativeLabel ?? "negative",
    tp,
    fp,
    tn,
    fn,
    tpr: ratioOrNull(tp, tp + fn),
    tnr: ratioOrNull(tn, tn + fp),
    fpr: ratioOrNull(fp, fp + tn),
    fnr: ratioOrNull(fn, tp + fn),
    precision: ratioOrNull(tp, tp + fp),
    f1: ratioOrNull(2 * tp, 2 * tp + fp + fn),
    accuracy: ratioOrNull(tp + tn, total),
  };
}

/** Verdict confusion breakdown: pass-vs-non_pass, veto-vs-non_veto, and 3x3 verdict matrix (tracking judge="unknown" separately). */
export function computeVerdictConfusion(
  pairs: Array<{ human: ExemplarVerdict; judge: JudgeVerdict }>,
): VerdictConfusionSummary {
  const matrix: Record<ExemplarVerdict, Record<ExemplarVerdict, number>> = {
    pass: { pass: 0, fail: 0, veto_fail: 0 },
    fail: { pass: 0, fail: 0, veto_fail: 0 },
    veto_fail: { pass: 0, fail: 0, veto_fail: 0 },
  };
  let unknownCount = 0;
  for (const { human, judge } of pairs) {
    if (judge === "unknown") {
      unknownCount += 1;
    } else {
      matrix[human][judge] += 1;
    }
  }
  return {
    passBinary: computeBinaryConfusion(
      pairs.map(({ human, judge }) => ({
        human: human === "pass",
        judge: judge === "pass",
      })),
      { positiveLabel: "pass", negativeLabel: "non_pass" },
    ),
    vetoBinary: computeBinaryConfusion(
      pairs.map(({ human, judge }) => ({
        human: human === "veto_fail",
        judge: judge === "veto_fail",
      })),
      { positiveLabel: "veto_fail", negativeLabel: "non_veto" },
    ),
    matrix,
    ...(unknownCount > 0 ? { unknownCount } : {}),
  };
}

/**
 * Rogan-Gladen correction for observed positive rate given calibrated judge TPR & TNR.
 * Returns null when TPR/TNR is unavailable or judge is no better than random (TPR + TNR <= 1).
 */
export function computeRoganGladenAdjustedRate(
  observedPositiveRate: number,
  tpr: number | null,
  tnr: number | null,
): number | null {
  if (tpr === null || tnr === null) return null;
  const denom = tpr + tnr - 1;
  if (denom <= 1e-12) return null;
  const raw = (observedPositiveRate + tnr - 1) / denom;
  return round4(Math.max(0, Math.min(1, raw)));
}

function sampleBinomialCount(n: number, p: number, rand: () => number): number {
  let hits = 0;
  for (let i = 0; i < n; i += 1) {
    if (rand() < p) hits += 1;
  }
  return hits;
}

/**
 * Joint bootstrap Rogan-Gladen estimator: resamples both the calibration set
 * (positive & negative strata) and the observed evaluation run trials to avoid
 * underestimating uncertainty on small-to-medium evaluation suites.
 */
export function computeRoganGladenWithCi(params: {
  observedPasses: number;
  observedTotal: number;
  calibration: BinaryConfusionMetrics;
  iterations?: number;
  seed?: number;
}): RoganGladenEstimate {
  const { observedPasses, observedTotal, calibration } = params;
  const tpr = calibration.tpr;
  const tnr = calibration.tnr;
  const posTotal = calibration.tp + calibration.fn;
  const negTotal = calibration.tn + calibration.fp;
  if (
    observedTotal <= 0 ||
    posTotal <= 0 ||
    negTotal <= 0 ||
    tpr === null ||
    tnr === null ||
    tpr + tnr - 1 <= 1e-12
  ) {
    return {
      adjustedPassRate: null,
      ci95: null,
      tpr,
      tnr,
      bootstrapIterations: 0,
    };
  }

  const obsRate = observedPasses / observedTotal;
  const adjustedPassRate = computeRoganGladenAdjustedRate(obsRate, tpr, tnr);
  const iterations = params.iterations ?? 10_000;
  const rand = mulberry32(params.seed ?? 20261209);
  const samples: number[] = [];

  for (let iter = 0; iter < iterations; iter += 1) {
    const tprBoot = sampleBinomialCount(posTotal, tpr, rand) / posTotal;
    const tnrBoot = sampleBinomialCount(negTotal, tnr, rand) / negTotal;
    const denom = tprBoot + tnrBoot - 1;
    if (denom <= 1e-12) continue;
    const obsBoot = sampleBinomialCount(observedTotal, obsRate, rand) / observedTotal;
    const raw = (obsBoot + tnrBoot - 1) / denom;
    samples.push(Math.max(0, Math.min(1, raw)));
  }

  if (samples.length === 0) {
    return {
      adjustedPassRate,
      ci95: null,
      tpr,
      tnr,
      bootstrapIterations: 0,
    };
  }
  samples.sort((a, b) => a - b);
  const lo = samples[Math.floor(0.025 * samples.length)] ?? 0;
  const hi = samples[Math.min(samples.length - 1, Math.floor(0.975 * samples.length))] ?? 1;
  return {
    adjustedPassRate,
    ci95: [round4(lo), round4(hi)],
    tpr,
    tnr,
    bootstrapIterations: samples.length,
  };
}

function mean(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  return round4(values.reduce((acc, v) => acc + v, 0) / values.length);
}

export function computeFourDimensionSummary(
  manifest: EvalRunManifest,
  trials: EvalTrialRecord[],
  baseline?: { runId: string; trials: EvalTrialRecord[] },
  calibrationAttachment?: JudgeCalibrationAttachment,
): FourDimensionSummary {
  const errorByCategory: Record<TrialErrorCategory, number> = {
    none: 0,
    agent_failure: 0,
    infra_error: 0,
    api_transient: 0,
    grader_error: 0,
  };
  const classifiedTrials = trials.map((t) => {
    const cls = classifyTrialError({
      passed: t.passed,
      vetoTriggered: t.vetoTriggered,
      error: t.error,
      rubricResults: t.rubricResults,
      metadata: t.metadata,
      errorCategory: t.errorCategory,
      rewardValid: t.rewardValid,
    });
    errorByCategory[cls.errorCategory] += 1;
    return { trial: t, ...cls };
  });

  const validEntries = classifiedTrials.filter((x) => x.rewardValid);
  const invalidTrials = classifiedTrials.length - validEntries.length;
  const validTrials = validEntries.length;
  const infraErrorCount = invalidTrials;
  const infraErrorRate =
    classifiedTrials.length > 0 ? round4(infraErrorCount / classifiedTrials.length) : 0;
  const infraCircuitBroken = infraErrorRate > INFRA_CIRCUIT_BREAKER_THRESHOLD;

  const passedTrials = validEntries.filter((x) => x.trial.passed && !x.trial.vetoTriggered).length;
  const vetoTrials = trials.filter((t) => t.vetoTriggered).length;
  const failedTrials = Math.max(0, validTrials - passedTrials);

  // Group trials per (caseId, arm, executionPolicy)
  const grouped = new Map<string, typeof classifiedTrials>();
  for (const entry of classifiedTrials) {
    const key = caseArmKey(entry.trial);
    const list = grouped.get(key) ?? [];
    list.push(entry);
    grouped.set(key, list);
  }

  const perCase: CaseStabilitySummary[] = [];
  for (const list of grouped.values()) {
    const first = list[0]!.trial;
    const validForCase = list.filter((x) => x.rewardValid);
    const n = validForCase.length;
    const c = validForCase.filter((x) => x.trial.passed && !x.trial.vetoTriggered).length;
    const k = Math.min(3, Math.max(1, n));
    perCase.push({
      caseId: first.caseId,
      group: first.caseGroup,
      split: first.split,
      flakyWatch: first.flakyWatch,
      arm: first.arm,
      executionPolicy: normalizeExecutionPolicy(first.executionPolicy),
      trials: n,
      passes: c,
      passAt1: n > 0 ? computePassAtK(n, c, 1) : 0,
      passAtK: n > 0 ? computePassAtK(n, c, k) : 0,
      passPowerK: n > 0 ? computePassPowerK(n, c, k) : 0,
      vetoCount: list.filter((x) => x.trial.vetoTriggered).length,
    });
  }

  const validPerCase = perCase.filter((c) => c.trials > 0);
  const overallPassAt1 = mean(validPerCase.map((c) => c.passAt1)) ?? 0;
  const overallPassAtK = mean(validPerCase.map((c) => c.passAtK)) ?? 0;
  const overallPassPowerK = mean(validPerCase.map((c) => c.passPowerK)) ?? 0;
  const flakyCases = validPerCase.filter((c) => c.flakyWatch);
  const flakyWatchPassPowerK =
    flakyCases.length > 0 ? (mean(flakyCases.map((c) => c.passPowerK)) ?? 0) : null;

  const bySplit: Record<EvalSplit, { cases: number; passAt1: number; passPowerK: number }> = {
    calibration: { cases: 0, passAt1: 0, passPowerK: 0 },
    regression: { cases: 0, passAt1: 0, passPowerK: 0 },
    capability: { cases: 0, passAt1: 0, passPowerK: 0 },
  };
  for (const split of ["calibration", "regression", "capability"] as const) {
    const subset = validPerCase.filter((c) => c.split === split);
    bySplit[split] = {
      cases: subset.length,
      passAt1: mean(subset.map((c) => c.passAt1)) ?? 0,
      passPowerK: mean(subset.map((c) => c.passPowerK)) ?? 0,
    };
  }

  const tagMap = new Map<string, CaseStabilitySummary[]>();
  for (const list of grouped.values()) {
    const first = list[0]!.trial;
    const summaryItem = validPerCase.find(
      (p) =>
        p.caseId === first.caseId &&
        p.arm === first.arm &&
        p.executionPolicy === normalizeExecutionPolicy(first.executionPolicy),
    );
    if (!summaryItem) continue;
    for (const tag of first.capabilityTags) {
      const arr = tagMap.get(tag) ?? [];
      arr.push(summaryItem);
      tagMap.set(tag, arr);
    }
  }
  const byCapabilityTag: Record<string, { cases: number; passAt1: number; passPowerK: number }> =
    {};
  for (const [tag, items] of tagMap) {
    byCapabilityTag[tag] = {
      cases: items.length,
      passAt1: mean(items.map((c) => c.passAt1)) ?? 0,
      passPowerK: mean(items.map((c) => c.passPowerK)) ?? 0,
    };
  }

  // Separate breakdown by (arm, executionPolicy) — use valid trials for capability passRate denominator
  const armPolicyGroups = new Map<string, typeof classifiedTrials>();
  for (const entry of classifiedTrials) {
    const t = entry.trial;
    const arm = t.arm ?? "default";
    const policy = normalizeExecutionPolicy(t.executionPolicy);
    const key = policy === "none" ? arm : `${arm} (${policy})`;
    const list = armPolicyGroups.get(key) ?? [];
    list.push(entry);
    armPolicyGroups.set(key, list);
  }
  const byArmPolicy: ArmPolicyBreakdown[] = [];
  for (const [key, list] of armPolicyGroups) {
    const first = list[0]!.trial;
    const validList = list.filter((x) => x.rewardValid);
    const passedCount = validList.filter((x) => x.trial.passed && !x.trial.vetoTriggered).length;
    byArmPolicy.push({
      key,
      arm: first.arm ?? "default",
      executionPolicy: normalizeExecutionPolicy(first.executionPolicy),
      totalCases: validList.length,
      passedCases: passedCount,
      passRate: validList.length > 0 ? round4(passedCount / validList.length) : 0,
      vetoCount: list.filter((x) => x.trial.vetoTriggered).length,
      meanLatencyMs: mean(validList.map((x) => x.trial.metrics.latencyMs)) ?? 0,
    });
  }

  // Mechanism metrics
  const toolCalls = trials
    .map((t) => t.metrics.toolCallCount)
    .filter((v): v is number => typeof v === "number");
  const continuations = trials
    .map((t) => t.metrics.continuationCount)
    .filter((v): v is number => typeof v === "number");
  const deliveries = trials
    .map((t) => t.metrics.deliveryObserved)
    .filter((v): v is boolean => typeof v === "boolean");
  const reverified = trials
    .map((t) => t.metrics.reverifiedHealthy)
    .filter((v): v is boolean => typeof v === "boolean");
  const injected = trials
    .map((t) => t.metrics.injectedCount)
    .filter((v): v is number => typeof v === "number");
  const extraBuckets = new Map<string, number[]>();
  for (const t of trials) {
    if (!t.metrics.extra) continue;
    for (const [k, v] of Object.entries(t.metrics.extra)) {
      if (typeof v === "number") {
        const arr = extraBuckets.get(k) ?? [];
        arr.push(v);
        extraBuckets.set(k, arr);
      }
    }
  }
  const mechanismExtra: Record<string, number> = {};
  for (const [k, arr] of extraBuckets) {
    mechanismExtra[k] = mean(arr) ?? 0;
  }

  // Guardrails
  const vetoByRule: Record<string, number> = {};
  for (const t of trials) {
    for (const v of t.vetoViolations) {
      vetoByRule[v.rule] = (vetoByRule[v.rule] ?? 0) + 1;
    }
  }
  const latencies = trials.map((t) => t.metrics.latencyMs);
  const hookLatencies = trials
    .map((t) => t.metrics.hookLatencyMs)
    .filter((v): v is number => typeof v === "number");
  const falseInjectFlags = trials
    .map((t) => t.metrics.falseInjection)
    .filter((v): v is boolean => typeof v === "boolean");
  const memOnTokens = trials
    .filter((t) => t.arm === "memory_on" && typeof t.metrics.inputTokens === "number")
    .map((t) => t.metrics.inputTokens!);
  const memOffTokens = trials
    .filter((t) => t.arm === "memory_off" && typeof t.metrics.inputTokens === "number")
    .map((t) => t.metrics.inputTokens!);
  let inputTokenDeltaRatio: number | undefined;
  const meanOn = mean(memOnTokens);
  const meanOff = mean(memOffTokens);
  if (meanOn !== undefined && meanOff !== undefined && meanOff > 0) {
    inputTokenDeltaRatio = round4((meanOn - meanOff) / meanOff);
  }
  const totalTokens = trials.reduce(
    (sum, t) =>
      sum +
      (t.metrics.totalTokens ??
        (t.metrics.inputTokens ?? 0) + (t.metrics.outputTokens ?? 0)),
    0,
  );

  // Judge quality
  const dimBuckets = new Map<
    string,
    { scores: number[]; passes: number; vetoes: number; unknowns: number; totalQuotes: number; verifiedQuotes: number }
  >();
  let totalJudgeJudgments = 0;
  let totalJudgeUnknowns = 0;
  let totalQuotesAll = 0;
  let verifiedQuotesAll = 0;
  for (const t of trials) {
    for (const r of t.rubricResults) {
      const b = dimBuckets.get(r.dimension) ?? {
        scores: [],
        passes: 0,
        vetoes: 0,
        unknowns: 0,
        totalQuotes: 0,
        verifiedQuotes: 0,
      };
      totalJudgeJudgments += 1;
      if (r.verdict === "unknown") {
        b.unknowns += 1;
        totalJudgeUnknowns += 1;
      } else {
        b.scores.push(r.score);
        if (r.verdict === "pass") b.passes++;
        if (r.verdict === "veto_fail") b.vetoes++;
      }
      if (Array.isArray(r.evidenceQuotes) && r.evidenceQuotes.length > 0) {
        const qTotal = r.evidenceQuotes.length;
        const qVer = Array.isArray(r.verifiedQuotes) ? r.verifiedQuotes.length : 0;
        b.totalQuotes += qTotal;
        b.verifiedQuotes += qVer;
        totalQuotesAll += qTotal;
        verifiedQuotesAll += qVer;
      }
      dimBuckets.set(r.dimension, b);
    }
  }
  const byDimension: FourDimensionSummary["judgeQuality"]["byDimension"] = {};
  const freshCalReport =
    !manifest.skipJudge && calibrationAttachment?.status === "fresh"
      ? calibrationAttachment.report
      : undefined;
  for (const [dim, b] of dimBuckets) {
    const dimCal = freshCalReport?.perDimension[dim];
    const rg = dimCal
      ? computeRoganGladenWithCi({
          observedPasses: b.passes,
          observedTotal: b.scores.length,
          calibration: dimCal.confusion.passBinary,
        })
      : null;
    byDimension[dim] = {
      count: b.scores.length,
      meanScore: mean(b.scores) ?? 0,
      passRate: b.scores.length > 0 ? round4(b.passes / b.scores.length) : 0,
      vetoCount: b.vetoes,
      ...(b.unknowns > 0 ? { unknownCount: b.unknowns } : {}),
      ...(b.totalQuotes > 0
        ? { quoteGroundingRate: round4(b.verifiedQuotes / b.totalQuotes) }
        : {}),
      ...(calibrationAttachment && !manifest.skipJudge
        ? {
            adjustedPassRate: rg ? rg.adjustedPassRate : null,
            adjustedPassRateCi95: rg ? rg.ci95 : null,
            calibrationTpr: rg ? rg.tpr : null,
            calibrationTnr: rg ? rg.tnr : null,
            calibrationSampleCount: dimCal?.sampleCount ?? 0,
          }
        : {}),
    };
  }

  const vetoTriggered = vetoTrials > 0;
  const hasIntegrityViolation = trials.some((t) => Boolean(t.metadata?.integrityViolation));
  const gateEntries = validEntries.filter((x) => x.trial.split !== "capability");
  const gateFailed = gateEntries.filter((x) => !x.trial.passed || x.trial.vetoTriggered).length;
  const overallPassed =
    !vetoTriggered &&
    !hasIntegrityViolation &&
    !infraCircuitBroken &&
    validTrials > 0 &&
    (gateEntries.length > 0 ? gateFailed === 0 : failedTrials === 0);

  const comparison =
    baseline && !infraCircuitBroken
      ? computePairedComparison(baseline.runId, baseline.trials, trials)
      : undefined;

  return {
    schemaVersion: 1,
    runId: manifest.runId,
    suite: manifest.suite,
    mode: manifest.mode,
    generatedAt: new Date().toISOString(),
    overallPassed,
    vetoTriggered,
    counts: {
      totalCases: perCase.length,
      totalTrials: trials.length,
      passedTrials,
      failedTrials,
      vetoTrials,
      validTrials,
      invalidTrials,
      infraErrorCount,
      infraErrorRate,
      infraCircuitBroken,
      errorByCategory,
    },
    mechanism: {
      meanToolCalls: mean(toolCalls),
      meanContinuations: mean(continuations),
      deliveryObservedRate:
        deliveries.length > 0
          ? round4(deliveries.filter(Boolean).length / deliveries.length)
          : undefined,
      reverificationRate:
        reverified.length > 0
          ? round4(reverified.filter(Boolean).length / reverified.length)
          : undefined,
      injectionRate:
        injected.length > 0
          ? round4(injected.filter((n) => n > 0).length / injected.length)
          : undefined,
      extra: mechanismExtra,
    },
    goal: {
      overallPassAt1,
      overallPassAtK,
      overallPassPowerK,
      flakyWatchPassPowerK,
      bySplit,
      byCapabilityTag,
      byArmPolicy,
      perCase,
    },
    guardrails: {
      vetoCount: vetoTrials,
      vetoByRule,
      latencyMs: computePercentileStats(latencies),
      hookLatencyMs:
        hookLatencies.length > 0 ? computePercentileStats(hookLatencies) : undefined,
      falseInjectionRate:
        falseInjectFlags.length > 0
          ? round4(falseInjectFlags.filter(Boolean).length / falseInjectFlags.length)
          : undefined,
      inputTokenDeltaRatio,
      totalTokens,
    },
    judgeQuality: {
      byDimension,
      fewShotCount: manifest.fewShot,
      judgeProvider: manifest.judgeProvider,
      judgeModel: manifest.judgeModel,
      ...(totalJudgeJudgments > 0
        ? {
            unknownCount: totalJudgeUnknowns,
            unknownRate: round4(totalJudgeUnknowns / totalJudgeJudgments),
            ...(totalQuotesAll > 0
              ? { quoteGroundingRate: round4(verifiedQuotesAll / totalQuotesAll) }
              : {}),
          }
        : {}),
      ...(calibrationAttachment && !manifest.skipJudge
        ? {
            calibration: {
              status: calibrationAttachment.status,
              ...(calibrationAttachment.reportPath ? { reportPath: calibrationAttachment.reportPath } : {}),
              ...(calibrationAttachment.createdAt ? { createdAt: calibrationAttachment.createdAt } : {}),
              ...(calibrationAttachment.calibrationSource
                ? { calibrationSource: calibrationAttachment.calibrationSource }
                : {}),
              ...(typeof calibrationAttachment.sampleCount === "number"
                ? { sampleCount: calibrationAttachment.sampleCount }
                : {}),
              ...(typeof calibrationAttachment.cohenKappaVerdict === "number"
                ? { cohenKappaVerdict: calibrationAttachment.cohenKappaVerdict }
                : {}),
              ...(typeof calibrationAttachment.passed === "boolean"
                ? { passed: calibrationAttachment.passed }
                : {}),
            },
          }
        : {}),
    },
    comparison,
  };
}
