import { manifest } from "./private-store.mts";

export type Tier = "tier1_deterministic" | "tier2_live_calibrated";
export interface RunEvidence {
  runId: string;
  commit: string;
  suite: string;
  caseId: string;
  casesSha256: string;
  overallPassed: boolean;
  status: "completed" | "abandoned_incomplete" | "integrity_failed";
  reproducedFailure: boolean;
  judgeSkipped: boolean;
  deterministic: boolean;
  liveJudged: boolean;
  baselineRunId: string | null;
  integrityViolationsCount: number;
  vetoCount: number;
  regressedCount: number | null;
  caseTrialsPassed: number;
  caseTrialsTotal: number;
}
export interface Calibration {
  freshness: "fresh" | "stale" | "unknown";
  passed: boolean;
  sampleCount: number;
  cohenKappaVerdict: number;
  vetoBinary: { fn: number };
  reportSha256: string;
}
export interface GateInput {
  tier: Tier;
  baseCommit: string;
  candidateCommit: string;
  suite: string;
  caseId: string;
  before: RunEvidence;
  after: RunEvidence;
  calibration?: Calibration | null;
  minCaseTrials?: number;
  minCalibrationSamples?: number;
}
export type EvalGateCertificate = ReturnType<typeof issueGateCertificate>;
export function issueGateCertificate(input: GateInput, issuedAt = new Date().toISOString()) {
  const { tier, baseCommit, candidateCommit, suite, caseId, before, after } = input;
  const minCaseTrials = input.minCaseTrials ?? 3,
    minCalibrationSamples = input.minCalibrationSamples ?? 30;
  const calibration = input.calibration ?? null;
  const reasons: string[] = [];
  function check(ok: boolean, reason: string) {
    if (!ok) reasons.push(reason);
  }
  const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
  const commit = (s: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s);
  check(tier === "tier1_deterministic" || tier === "tier2_live_calibrated", "invalid_tier");
  check(positive(minCaseTrials) && positive(minCalibrationSamples), "invalid_threshold");
  check(
    commit(baseCommit) &&
      commit(candidateCommit) &&
      baseCommit !== candidateCommit &&
      before.commit === baseCommit &&
      after.commit === candidateCommit,
    "commit_mismatch",
  );
  check(
    !!caseId && !!suite && [before, after].every((r) => r.suite === suite && r.caseId === caseId),
    "case_mismatch",
  );
  check(
    /^[a-f0-9]{64}$/.test(before.casesSha256) && before.casesSha256 === after.casesSha256,
    "case_set_changed",
  );
  check(
    !!before.runId && !!after.runId && before.runId !== after.runId && after.baselineRunId === before.runId,
    "baseline_mismatch",
  );
  check(
    before.status === "completed" &&
      before.integrityViolationsCount === 0 &&
      before.reproducedFailure === true &&
      positive(before.caseTrialsTotal) &&
      Number.isSafeInteger(before.caseTrialsPassed) &&
      before.caseTrialsPassed >= 0 &&
      before.caseTrialsPassed < before.caseTrialsTotal,
    "missing_baseline_red",
  );
  check(after.status === "completed" && after.overallPassed === true, "after_not_green");
  check(after.integrityViolationsCount === 0, "integrity_violation");
  check(after.vetoCount === 0, "veto");
  check(after.regressedCount === 0, "regression_or_missing_comparison");
  check(
    positive(after.caseTrialsTotal) &&
      after.caseTrialsPassed === after.caseTrialsTotal &&
      after.caseTrialsTotal >= minCaseTrials,
    "insufficient_passing_trials",
  );
  if (tier === "tier1_deterministic")
    check(before.deterministic === true && after.deterministic === true, "not_deterministic");
  if (tier === "tier2_live_calibrated") {
    check(before.judgeSkipped === false && after.judgeSkipped === false, "judge_skipped");
    check(before.liveJudged === true && after.liveJudged === true, "missing_live_judgment");
    check(calibration?.passed === true, "calibration_not_passed");
    check(calibration?.freshness === "fresh", "calibration_not_fresh");
    check(
      !!calibration && positive(calibration.sampleCount) && calibration.sampleCount >= minCalibrationSamples,
      "calibration_sample_count",
    );
    check(
      !!calibration &&
        Number.isFinite(calibration.cohenKappaVerdict) &&
        calibration.cohenKappaVerdict >= 0.7 &&
        calibration.cohenKappaVerdict <= 1,
      "calibration_kappa",
    );
    check(!!calibration && /^[0-9a-f]{64}$/.test(calibration.reportSha256), "invalid_calibration_digest");
    check(calibration?.vetoBinary?.fn === 0, "calibration_veto_false_negative");
  }
  const payload = {
    schemaVersion: 1 as const,
    tier,
    baseCommit,
    candidateCommit,
    suite,
    caseId,
    beforeRunId: before.runId,
    afterRunId: after.runId,
    judgeSkipped: after.judgeSkipped,
    calibration,
    integrityViolationsCount: after.integrityViolationsCount,
    vetoCount: after.vetoCount,
    regressedCount: after.regressedCount,
    caseTrialsPassed: after.caseTrialsPassed,
    caseTrialsTotal: after.caseTrialsTotal,
    minCaseTrials,
    minCalibrationSamples,
    passed: reasons.length === 0,
    reasons,
    issuedAt,
  };
  const digestSha256 = manifest.sha256Json(payload);
  return { ...payload, certificateId: "sha256:" + digestSha256, digestSha256 };
}
export function verifyGateCertificate(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { certificateId, digestSha256, ...payload } = value as EvalGateCertificate;
  return (
    payload.schemaVersion === 1 &&
    typeof digestSha256 === "string" &&
    certificateId === "sha256:" + digestSha256 &&
    manifest.sha256Json(payload) === digestSha256
  );
}
