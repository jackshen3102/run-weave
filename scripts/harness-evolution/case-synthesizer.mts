import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CaseFilePayload, EvalCase } from "../../evals/core/types.ts";
import { EVAL_SUITES, assertPrivateDestination, manifest } from "./private-store.mts";
import { readIncident, transitionIncident } from "./incidents.mts";
import type { RunEvidence } from "./gate-certificate.mts";

export type ReplayInput = Pick<EvalCase, "suite" | "executionKind" | "input" | "expected" | "setup">;

// The facts index deliberately lacks replay inputs. The caller supplies the suite-native
// private capture and its expected behavior. Never infer an oracle from the failing output.
export function synthesizeCase(
  db: DatabaseSync,
  fingerprint: string,
  replay: ReplayInput,
  split: "calibration" | "regression" = "calibration",
  repo = manifest.resolveRepoRoot(),
) {
  if (
    !["snapshot_replay", "live_terminal", "live_service"].includes(replay.executionKind) ||
    !EVAL_SUITES.includes(replay.suite) ||
    !["calibration", "regression"].includes(split)
  )
    throw new Error("Unsupported suite or split");
  if (
    !Object.keys(replay.input).length ||
    !Object.values(replay.expected).some((v) =>
      Array.isArray(v) ? v.length : typeof v === "object" && v ? Object.keys(v).length : !!v,
    )
  )
    throw new Error("A private capture and a behavioral expectation are required");
  db.exec("BEGIN IMMEDIATE");
  try {
    const incident = readIncident(db, fingerprint);
    if (!["detected", "case_synthesized"].includes(incident.status))
      throw new Error("Incident is not awaiting synthesis");
    if (EVAL_SUITES.some((s) => s === incident.suite) && incident.suite !== replay.suite)
      throw new Error("Replay suite does not match incident");
    const file = path.join(manifest.getSuiteUserDir(replay.suite), "cases", "user-cases.yaml");
    assertPrivateDestination(file);
    const raw = existsSync(file)
      ? manifest.parseYaml<CaseFilePayload | EvalCase[]>(readFileSync(file, "utf8"), repo)
      : { cases: [] };
    const payload = Array.isArray(raw) ? { cases: raw } : raw;
    if (!payload || !Array.isArray(payload.cases)) throw new Error("Invalid private case file");
    const id = "incident-" + fingerprint.slice(0, 24);
    const item: EvalCase = {
      id,
      suite: replay.suite,
      executionKind: replay.executionKind,
      group: id,
      split,
      flakyWatch: true,
      origin: "production_harvest",
      capabilityTags: ["incident-regression"],
      rationale: `Replay ${incident.failureClass} failure ${fingerprint}`,
      input: replay.input,
      expected: replay.expected,
      ...(replay.setup ? { setup: replay.setup } : {}),
      sourceRef: { kind: "manual", id: fingerprint, capturedAt: incident.firstSeenAt },
    };
    const cases = manifest.loadMergedCases(repo, replay.suite);
    const existing = cases.find((c) => c.id === id);
    if (
      payload.deletedIds?.includes(id) ||
      (existing && manifest.sha256Json(existing) !== manifest.sha256Json(item))
    )
      throw new Error("Existing case or tombstone conflicts with incident");
    const { exemplars } = manifest.loadMergedExemplarsAndRubrics(repo, replay.suite);
    manifest.assertNoAntiLeakage([...cases.filter((c) => c.id !== id), item], exemplars);
    if (!existing) {
      manifest.ensurePrivateDir(path.dirname(file));
      manifest.atomicWritePrivateFile(
        file,
        manifest.stringifyYaml({ ...payload, suite: replay.suite, cases: [...payload.cases, item] }, repo),
        { repoRoot: repo },
      );
    }
    if (incident.status === "detected")
      transitionIncident(db, fingerprint, "detected", "case_synthesized", { caseId: id });
    db.exec("COMMIT");
    return item;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export interface MainVerifier {
  readonly mainCommit: string;
  run(caseId: string, suite: string): Promise<RunEvidence>;
}
export async function reproduceOnMain(
  db: DatabaseSync,
  fingerprint: string,
  suite: string,
  verifier: MainVerifier,
) {
  const incident = readIncident(db, fingerprint);
  if (incident.status !== "case_synthesized" || !incident.caseId)
    throw new Error("Incident has no pending case");
  if (EVAL_SUITES.some((s) => s === incident.suite) && incident.suite !== suite)
    throw new Error("Baseline suite mismatch");
  const result = await verifier.run(incident.caseId, suite);
  if (
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(verifier.mainCommit) ||
    result.commit !== verifier.mainCommit ||
    result.caseId !== incident.caseId ||
    result.suite !== suite ||
    !result.runId ||
    result.status !== "completed" ||
    result.integrityViolationsCount !== 0 ||
    !Number.isSafeInteger(result.caseTrialsTotal) ||
    result.caseTrialsTotal < 1 ||
    !Number.isSafeInteger(result.caseTrialsPassed) ||
    result.caseTrialsPassed < 0 ||
    result.caseTrialsPassed > result.caseTrialsTotal
  )
    throw new Error("Invalid baseline evidence");
  if (result.reproducedFailure && result.caseTrialsPassed < result.caseTrialsTotal)
    transitionIncident(db, fingerprint, "case_synthesized", "reproduced", { beforeRunId: result.runId });
  else if (result.caseTrialsPassed === result.caseTrialsTotal)
    transitionIncident(db, fingerprint, "case_synthesized", "unverifiable_dormant");
  else throw new Error("Baseline has no attributable behavioral result");
  return readIncident(db, fingerprint);
}
