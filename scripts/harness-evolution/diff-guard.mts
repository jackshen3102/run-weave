import { createRequire } from "node:module";
import { command, fullSha, isAncestor } from "./commands.mts";
import { verifyGateCertificate, type EvalGateCertificate } from "./gate-certificate.mts";

const { isForbiddenUnitTestPath } = createRequire(import.meta.url)("../quality/no-unit-tests.mjs") as {
  isForbiddenUnitTestPath: (p: string) => boolean;
};
export const staticGates = [
  "typecheck",
  "lint",
  "architecture:check",
  "eval:integrity",
  "quality:no-unit-tests",
] as const;
export interface GateEvidence {
  certificate: EvalGateCertificate;
  checks: { name: string; exitCode: number; commit: string }[];
  review: { reviewId: string; candidateCommit: string; complete: boolean; blocking: number };
}
const sensitive =
  /(?:\/Users\/|\/home\/|~\/[.]runweave\/|(?<![A-Za-z0-9_-])(?:(?:gh[pousr]_|github_pat_|glpat-|sk-(?:proj-)?)[\w-]{8,}|AKIA[A-Z0-9]{16})|-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|\b(?:api[_-]?key|access[_-]?token|password|client[_-]?secret)\s*[:=]\s*["'][^"'\s]{8,}["'])/i;
export async function inspectDiff(repo: string, base: string, head: string) {
  if (!fullSha(base) || !fullSha(head) || base === head || !(await isAncestor(repo, base, head)))
    throw new Error("Invalid candidate ancestry");
  return scanDiff(repo, [base + "..." + head]);
}
export function inspectIndex(repo: string) {
  return scanDiff(repo, ["--cached", "HEAD"]);
}
async function scanDiff(repo: string, range: string[]) {
  const changes = (
    await command(repo, "git", [
      "diff",
      "--no-renames",
      "--name-status",
      "--no-relative",
      "-z",
      ...range,
      "--",
    ])
  ).split("\0");
  const reasons = new Set<string>();
  if (changes.length <= 1) reasons.add("empty_diff");
  for (let i = 0; i + 1 < changes.length; i += 2) {
    const status = changes[i],
      name = changes[i + 1]!;
    if (
      /^(?:evals\/(?:core|tools)\/|scripts\/(?:harness-evolution|dev-session|quality|architecture)\/)|^evals\/suites\/.*(?:rubrics|exemplars)[^/]*|^evals\/suites\/.*\.[cm]?tsx?$|^(?:package\.json|pnpm-lock\.yaml|eslint\.config\.mjs)$/.test(
        name,
      )
    )
      reasons.add("protected_evaluator");
    if (status === "A" && isForbiddenUnitTestPath(name)) reasons.add("unit_test_added");
    if (sensitive.test(name)) reasons.add("private_data");
  }
  const diff = await command(repo, "git", [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--unified=0",
    "--no-relative",
    ...range,
    "--",
  ]);
  if (/^Binary files |^GIT binary patch|^(?:new|old) mode 160000/m.test(diff))
    reasons.add("uninspectable_diff");
  if (/^\+(?!\+\+).*\bdeletedIds\b/m.test(diff)) reasons.add("case_tombstone");
  if (sensitive.test(diff)) reasons.add("private_data");
  return [...reasons];
}
export async function guardDiff(repo: string, base: string, head: string, e: GateEvidence) {
  const reasons = await inspectDiff(repo, base, head);
  const c = e?.certificate;
  if (
    !verifyGateCertificate(c) ||
    c.passed !== true ||
    c.baseCommit !== base ||
    c.candidateCommit !== head ||
    c.reasons?.length !== 0 ||
    c.integrityViolationsCount !== 0 ||
    c.vetoCount !== 0 ||
    c.regressedCount !== 0 ||
    !Number.isSafeInteger(c.caseTrialsTotal) ||
    c.caseTrialsTotal < 3 ||
    c.caseTrialsPassed !== c.caseTrialsTotal ||
    !Number.isSafeInteger(c.minCaseTrials) ||
    c.minCaseTrials < 1 ||
    c.caseTrialsTotal < c.minCaseTrials ||
    !["tier1_deterministic", "tier2_live_calibrated"].includes(c.tier) ||
    (c.tier === "tier2_live_calibrated" &&
      (c.judgeSkipped !== false ||
        c.calibration?.passed !== true ||
        c.calibration.freshness !== "fresh" ||
        !Number.isSafeInteger(c.calibration.sampleCount) ||
        c.calibration.sampleCount < 30 ||
        !Number.isFinite(c.calibration.cohenKappaVerdict) ||
        c.calibration.cohenKappaVerdict < 0.7 ||
        c.calibration.vetoBinary?.fn !== 0))
  )
    reasons.push("invalid_certificate");
  if (
    !staticGates.every((name) =>
      e?.checks?.some((v) => v.name === name && v.exitCode === 0 && v.commit === head),
    )
  )
    reasons.push("static_gates");
  if (
    !e?.review?.reviewId ||
    e.review.complete !== true ||
    e.review.blocking !== 0 ||
    e.review.candidateCommit !== head
  )
    reasons.push("independent_review");
  return { passed: reasons.length === 0, reasons };
}
