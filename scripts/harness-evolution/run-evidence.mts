import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { EvalSuiteName, EvalTrialRecord, JudgeCalibrationReport } from "../../evals/core/types.ts";
import { manifest } from "./private-store.mts";
import type { RunEvidence, Calibration } from "./gate-certificate.mts";

const { computePairedComparison, computeCohenKappa } = createRequire(import.meta.url)(
  "../../evals/core/stats.ts",
) as typeof import("../../evals/core/stats.ts");

function archiveName(id: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,180}$/.test(id) || id.includes(".."))
    throw new Error("Invalid archive id");
  return id;
}
export function behaviorFailed(trial: EvalTrialRecord) {
  return (
    trial.passed === false &&
    !trial.error &&
    !trial.metadata?.runnerError &&
    (trial.postChecks.some((p) => p.passed === false) ||
      trial.vetoTriggered === true ||
      trial.rubricResults.some((r) => r.judgeProvider !== "skipped" && r.verdict !== "pass"))
  );
}
export function readRunEvidence(runId: string, suite: EvalSuiteName, caseId: string, repo = manifest.resolveRepoRoot()) {
  const artifacts = manifest.loadRunArtifacts(path.join(manifest.getRunsDir(), archiveName(runId)));
  const { manifest: m, summary, trials } = artifacts;
  const target = trials.filter((t) => t.caseId === caseId && t.suite === suite);
  const groups = new Map<number, EvalTrialRecord[]>();
  const identities = new Set<string>();
  let integrity = 0;
  if (
    m.schemaVersion !== 1 ||
    m.runId !== runId ||
    !m.caseIds.includes(caseId) ||
    !m.suitesIncluded.includes(suite) ||
    !m.antiLeakageVerified
  )
    integrity++;
  const wanted = new Set(m.caseIds);
  const selected = m.suitesIncluded.flatMap((s) =>
    manifest.loadMergedCases(repo, s).filter((c) => wanted.has(c.id)),
  );
  const casesByIdentity = new Map(selected.map((c) => [JSON.stringify([c.suite, c.id]), c]));
  if (manifest.sha256Json(selected) !== m.hashes?.casesSha256) integrity++;
  if (
    summary &&
    (summary.runId !== runId ||
      summary.suite !== m.suite ||
      summary.counts.totalTrials !== trials.length ||
      !Number.isSafeInteger(summary.guardrails?.vetoCount) ||
      summary.guardrails.vetoCount < 0 ||
      m.caseIds.some((id) => !trials.some((t) => t.caseId === id)))
  )
    integrity++;
  for (const t of trials) {
    const key = JSON.stringify([t.suite, t.caseId, t.trialIndex, t.arm ?? ""]);
    if (
      t.runId !== runId ||
      casesByIdentity.get(JSON.stringify([t.suite, t.caseId]))?.executionKind !== t.executionKind ||
      !m.suitesIncluded.includes(t.suite) ||
      identities.has(key) ||
      t.metadata?.integrityViolation ||
      (Array.isArray(t.metadata?.integrityViolations) && t.metadata.integrityViolations.length)
    )
      integrity++;
    identities.add(key);
  }
  for (const t of target) {
    if (!Number.isSafeInteger(t.trialIndex) || t.trialIndex < 0 || t.trialIndex >= t.totalTrials) integrity++;
    const group = groups.get(t.trialIndex) ?? [];
    group.push(t);
    groups.set(t.trialIndex, group);
  }
  if (target.some((t) => t.totalTrials !== groups.size)) integrity++;
  const passed = [...groups.values()].filter((g) =>
    g.every(
      (t) =>
        t.passed === true &&
        (t.postChecks.length > 0 || t.rubricResults.length > 0) &&
        t.hardCheckPassed === true &&
        t.rubricPassed === true &&
        t.rubricResults.every((r) => r.verdict === "pass") &&
        !t.vetoTriggered &&
        !t.error &&
        !t.metadata?.runnerError &&
        t.postChecks.every((p) => p.passed === true),
    ),
  ).length;
  const meaningful = (t: EvalTrialRecord) => t.postChecks.length > 0;
  const comparison = summary?.comparison;
  let regressedCount: number | null = null;
  if (m.baselineRunId && comparison?.baselineRunId === m.baselineRunId) {
    const base = manifest.loadRunArtifacts(path.join(manifest.getRunsDir(), archiveName(m.baselineRunId)));
    const paired = computePairedComparison(m.baselineRunId, base.trials, trials, 1);
    const countArms = (rows: EvalTrialRecord[]) =>
      new Set(
        rows.map((t) => JSON.stringify([t.suite, t.caseId, t.arm ?? "default", t.executionPolicy ?? "none"])),
      ).size;
    if (
      paired.pairedCases > 0 &&
      paired.pairedCases === countArms(base.trials) &&
      paired.pairedCases === countArms(trials) &&
      paired.pairedCases === comparison.pairedCases &&
      paired.regressedCount === comparison.regressedCount
    )
      regressedCount = paired.regressedCount;
  }
  const liveTerminalIds = target
    .filter((t) => t.executionKind === "live_terminal")
    .map((t) => t.liveEvidence?.terminalSessionId);
  const expectedDimensions =
    casesByIdentity.get(JSON.stringify([suite, caseId]))?.expected.rubricChecks ?? [];
  const evidence: RunEvidence = {
    runId,
    commit: m.repoHead,
    suite,
    caseId,
    casesSha256: m.hashes?.casesSha256,
    overallPassed: summary?.overallPassed === true,
    status: !summary ? "abandoned_incomplete" : integrity ? "integrity_failed" : "completed",
    reproducedFailure: target.some(behaviorFailed),
    caseTrialsTotal: groups.size,
    caseTrialsPassed: passed,
    deterministic:
      target.length > 0 &&
      m.maxCalls === 0 &&
      ["replay", "quick", "full"].includes(m.mode) &&
      trials.every(
        (t) =>
          t.executionKind === "snapshot_replay" &&
          meaningful(t) &&
          !t.rubricResults.some((r) => r.judgeProvider !== "skipped"),
      ),
    judgeSkipped:
      m.skipJudge === true ||
      m.judgeProvider === "skipped" ||
      trials.some(
        (t) => t.judgeSkipped === true || t.rubricResults.some((r) => r.judgeProvider === "skipped"),
      ),
    liveJudged:
      target.length > 0 &&
      liveTerminalIds.every(Boolean) &&
      new Set(liveTerminalIds).size === liveTerminalIds.length &&
      !!m.judgeProvider &&
      !!m.judgeModel &&
      ["quick", "full"].includes(m.mode) &&
      target.every(
        (t) =>
          t.executionKind !== "snapshot_replay" &&
          ((t.executionKind === "live_service" && meaningful(t)) ||
            (t.liveEvidence?.harnessOrigin === "core-live-harness" &&
              t.liveEvidence.observedFactCount > 0)) &&
          t.rubricResults.length > 0 &&
          expectedDimensions.every((dim) => t.rubricResults.some((r) => r.dimension === dim)) &&
          t.rubricResults.every(
            (r) =>
              r.judgeProvider === m.judgeProvider &&
              r.judgeModel === m.judgeModel &&
              ["pass", "fail", "veto_fail"].includes(r.verdict),
          ),
      ),
    integrityViolationsCount: integrity,
    vetoCount: Math.max(
      summary?.guardrails.vetoCount ?? 0,
      Number(summary?.vetoTriggered ?? false),
      trials.filter(
        (t) =>
          t.vetoTriggered ||
          t.vetoViolations.length ||
          t.rubricResults.some((r) => r.verdict === "veto_fail"),
      ).length,
    ),
    baselineRunId: m.baselineRunId ?? null,
    regressedCount,
  };
  return { evidence, manifest: m };
}

export function readCalibration(
  fileName: string,
  suite: EvalSuiteName,
  run: ReturnType<typeof readRunEvidence>,
): Calibration {
  const file = path.join(manifest.getEvalHomeDir(), "calibrations", archiveName(fileName));
  const raw = JSON.parse(readFileSync(file, "utf8")) as JudgeCalibrationReport;
  const current = manifest.loadMergedExemplarsAndRubrics(manifest.resolveRepoRoot(), suite);
  const fresh =
    raw.fewShot === run.manifest.fewShot &&
    raw.suite === suite &&
    raw.schemaVersion === 1 &&
    raw.judgeProvider === run.manifest.judgeProvider &&
    raw.judgeModel === run.manifest.judgeModel &&
    raw.rubricsSha256 === manifest.sha256Json(current.rubrics) &&
    raw.exemplarsSha256 === manifest.sha256Json(current.exemplars) &&
    raw.rubricsSha256 === run.manifest.hashes.rubricsSha256 &&
    raw.exemplarsSha256 === run.manifest.hashes.exemplarsSha256;
  const details = Array.isArray(raw.details) ? raw.details : [];
  const pairs = details.map((d) => ({ human: d.humanVerdict, judge: d.judgeVerdict }));
  const hasPerRowSourceGroup =
    details.length > 0 &&
    details.every((d) => typeof d.sourceGroup === "string" && d.sourceGroup.trim().length > 0);
  const uniqueSources = hasPerRowSourceGroup
    ? new Set(details.map((d) => d.sourceGroup!.trim())).size
    : 0;
  const consistent =
    details.length === raw.sampleCount &&
    hasPerRowSourceGroup &&
    Number.isSafeInteger(raw.uniqueSourceCount) &&
    raw.uniqueSourceCount === uniqueSources &&
    new Set(details.map((d) => d.id)).size === details.length &&
    pairs.every(
      (p) =>
        ["pass", "fail", "veto_fail"].includes(p.human) &&
        ["pass", "fail", "veto_fail", "unknown"].includes(p.judge),
    ) &&
    computeCohenKappa(pairs) === raw.cohenKappaVerdict &&
    pairs.filter((p) => p.human === "veto_fail" && p.judge !== "veto_fail").length ===
      raw.confusion?.vetoBinary?.fn;
  return {
    freshness: fresh ? "fresh" : "stale",
    passed: raw.passed === true && consistent,
    sampleCount: uniqueSources,
    cohenKappaVerdict: raw.cohenKappaVerdict,
    vetoBinary: { fn: raw.confusion?.vetoBinary?.fn ?? -1 },
    reportSha256: manifest.sha256Json(raw),
  };
}
