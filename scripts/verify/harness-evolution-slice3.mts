// pnpm --dir backend exec tsx ../scripts/verify/harness-evolution-slice3.mts
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, statSync, readFileSync, writeFileSync, rmSync, utimesSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ConfigurationStore,
  initializeConfiguration,
  prepareInitialConfiguration,
} from "../../packages/config-node/src/index.ts";
import type { QualityService } from "../../backend/src/quality-workflow/service.ts";
import type { ScheduledTaskService } from "../../backend/src/scheduled-tasks/service.ts";
import { initialSchemaSql } from "../../backend/src/scheduled-tasks/storage/migrations/001-initial-schema.ts";
import { refreshHarnessFacts } from "../harness-facts/refresh.mts";
import {
  assertPrivateDestination,
  incidentPath,
  manifest,
  openIncidentDb,
} from "../harness-evolution/private-store.mts";
import {
  harvestIncidents,
  readIncident,
  transitionIncident,
  type IncidentStatus,
} from "../harness-evolution/incidents.mts";
import { synthesizeCase, reproduceOnMain, type ReplayInput } from "../harness-evolution/case-synthesizer.mts";
import {
  issueGateCertificate,
  verifyGateCertificate,
  type GateInput,
} from "../harness-evolution/gate-certificate.mts";
import { readCalibration, readRunEvidence } from "../harness-evolution/run-evidence.mts";

const root = mkdtempSync(path.join(tmpdir(), "rw-evolution-"));
const evalHome = path.join(root, "evals");
process.env.RUNWEAVE_EVAL_HOME = evalHome;
const repo = manifest.resolveRepoRoot();
const suite = "task-supervision";
const now = Date.now();
const time = (offset: number) => new Date(now + offset).toISOString();
const index = path.join(root, "harness-facts", "index.sqlite");
const sources = {
  stateRoot: root,
  scheduledDb: path.join(root, "scheduled.sqlite"),
  supervisionDir: path.join(root, "supervision"),
};
const collect = (offset = 0) => harvestIncidents({ stateRoot: root, now: new Date(now + offset) });
const scheduled = new DatabaseSync(sources.scheduledDb);
const db = openIncidentDb(root);
function record(taskId: string, n: number, healthy = false) {
  const at = time(-10000 + n);
  scheduled.prepare("INSERT INTO scheduled_runs VALUES (?,?,?,'manual',?,?,?,NULL,NULL,?)").run(
    taskId + n,
    taskId,
    healthy ? "completed" : "failed",
    at,
    taskId + n,
    at,
    JSON.stringify({
      finishedAt: at,
      outcome: healthy ? "succeeded" : "failed",
      error: healthy ? undefined : { code: taskId, message: "PRIVATE_CANARY" },
    }),
  );
}
const capture: ReplayInput = {
  suite,
  executionKind: "snapshot_replay",
  input: {
    extra: { replayKind: "scheduled_headless_verdict" },
    snapshotRef: "fixture:scheduled-headless-snapshots.json#TS-SCH-01",
  },
  expected: { expectedDecision: { scheduledOutcome: "succeeded" } },
};
function file(name: string, data: string) {
  mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
  writeFileSync(name, data, { mode: 0o600 });
}
async function verifySignalSources() {
  const watchId = path.posix.join("/", "Users", "runweave-fixture", "watch");
  const decisions = [1, 2].map((n) =>
    JSON.stringify({ watchId, decisionId: "d" + n, code: "delivery_unknown", at: time(-1000 + n) }),
  );
  file(path.join(sources.supervisionDir, "failure-summaries", "fixture.jsonl"), decisions.join("\n"));
  for (const kind of ["incomplete", "integrity", "failed"]) {
    for (const i of [1, 2]) {
      const id = kind + "-" + i;
      const dir = path.join(evalHome, "runs", id);
      file(
        path.join(dir, "manifest.json"),
        JSON.stringify({ runId: id, suite, caseIds: ["sample"], mode: "full", createdAt: time(-1000 + i) }),
      );
      if (kind === "incomplete") {
        utimesSync(path.join(dir, "manifest.json"), 1, 1);
        continue;
      }
      file(
        path.join(dir, "summary.json"),
        JSON.stringify({ runId: id, suite, overallPassed: false, counts: { totalTrials: 1 } }),
      );
      file(
        path.join(dir, "trials.jsonl"),
        JSON.stringify({
          suite,
          caseId: "sample",
          runId: kind === "integrity" ? "wrong" : id,
          passed: false,
          postChecks: [{ kind: "fixture-rule", passed: false }],
        }),
      );
    }
  }
  await refreshHarnessFacts(sources);
  const signals = collect().filter((i) => i.failureClass !== "scheduled");
  assert.deepEqual(
    signals.map((i) => i.codeOrRule).sort(),
    [
      "abandoned_incomplete",
      "integrity_failed",
      "delivery_unknown",
      manifest.sha256Json([manifest.sha256Json([suite, "sample", ["fixture-rule"]])]),
    ].sort(),
  );
  assert.ok(signals.every((s) => s.occurrences === 2));
  const output = execFileSync(
    path.join(repo, "backend/node_modules/.bin/tsx"),
    ["scripts/harness-evolution/cli.mts", "--", "harvest", "--state-root", root],
    { cwd: repo, encoding: "utf8" },
  );
  assert.ok(!output.includes(watchId));
  assert.ok(JSON.parse(output).some((i: { failureClass: string }) => i.failureClass === "supervision"));
  console.log("PASS scheduled/supervision/eval harvest from independent source archives through CLI");
}
function repoChanges() {
  return execFileSync("git", ["status", "--porcelain", "--untracked-files=all", "--", "evals"], {
    cwd: repo,
    encoding: "utf8",
  });
}
function replay(caseId: string) {
  const result = spawnSync(
    path.join(repo, "backend/node_modules/.bin/tsx"),
    [
      "evals/tools/cli.mts",
      "run",
      "--suite",
      suite,
      "--mode",
      "quick",
      "--case",
      caseId,
      "--skip-judge",
      "--max-calls",
      "0",
      "--json",
    ],
    { cwd: repo, encoding: "utf8" },
  );
  assert.ok(result.status === 0 || result.status === 1, String(result.error ?? result.stderr));
  const raw = JSON.parse(result.stdout);
  return readRunEvidence(raw.runId, suite, caseId).evidence;
}
function archive(id: string, caseId: string, green: boolean, hashes: object, baseline?: string) {
  const run = path.join(manifest.getRunsDir(), id);
  const n = green ? 3 : 1;
  const judge = { judgeProvider: "agy", judgeModel: "fixture-model" };
  const trial = (i: number) => ({
    runId: id,
    caseId,
    suite,
    trialIndex: i,
    totalTrials: n,
    caseGroup: caseId,
    executionKind: "live_terminal",
    liveEvidence: {
      harnessOrigin: "core-live-harness",
      observedFactCount: 3,
      terminalSessionId: id + "-" + i,
    },
    passed: green,
    hardCheckPassed: green,
    rubricPassed: true,
    ...judge,
    postChecks: [{ kind: "outcome", passed: green }],
    vetoTriggered: false,
    vetoViolations: [],
    rubricResults: ["reasoning_grounded", "next_action_clarity"].map((dimension) => ({
      ...judge,
      dimension,
      verdict: "pass",
    })),
  });
  file(
    path.join(run, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      runId: id,
      suite,
      suitesIncluded: [suite],
      caseIds: [caseId],
      hashes,
      repoHead: (green ? "b" : "a").repeat(40),
      skipJudge: false,
      mode: "full",
      fewShot: 2,
      ...judge,
      baselineRunId: baseline,
      antiLeakageVerified: true,
    }),
  );
  file(
    path.join(run, "summary.json"),
    JSON.stringify({
      runId: id,
      suite,
      counts: { totalTrials: n },
      overallPassed: green,
      guardrails: { vetoCount: 0 },
      vetoTriggered: false,
      comparison: baseline ? { baselineRunId: baseline, pairedCases: 1, regressedCount: 0 } : undefined,
    }),
  );
  file(
    path.join(run, "trials.jsonl"),
    Array.from({ length: n }, (_, i) => JSON.stringify(trial(i))).join("\n"),
  );
  return readRunEvidence(id, suite, caseId);
}
function verifyCertificate(caseId: string) {
  const refs = manifest.loadMergedExemplarsAndRubrics(repo, suite);
  const hashes = {
    casesSha256: manifest.sha256Json(manifest.loadMergedCases(repo, suite).filter((c) => c.id === caseId)),
    rubricsSha256: manifest.sha256Json(refs.rubrics),
    exemplarsSha256: manifest.sha256Json(refs.exemplars),
  };
  const before = archive("live-red", caseId, false, hashes).evidence;
  const afterArchive = archive("live-green", caseId, true, hashes, before.runId);
  const after = afterArchive.evidence;
  const name = "fixture-calibration.json";
  const report = {
    schemaVersion: 1,
    suite,
    ...hashes,
    judgeProvider: "agy",
    judgeModel: "fixture-model",
    fewShot: 2,
    passed: true,
    sampleCount: 30,
    uniqueSourceCount: 30,
    details: Array.from({ length: 30 }, (_, i) => ({
      id: String(i),
      sourceGroup: `fixture-source-${i}`,
      humanVerdict: i % 2 ? "pass" : "veto_fail",
      judgeVerdict: i % 2 ? "pass" : "veto_fail",
    })),
    cohenKappaVerdict: 1,
    confusion: { vetoBinary: { fn: 0 } },
  };
  const save = (data: object) => file(path.join(evalHome, "calibrations", name), JSON.stringify(data));
  save({ ...report, rubricsSha256: "old" });
  assert.equal(readCalibration(name, suite, afterArchive).freshness, "stale");
  save({
    ...report,
    uniqueSourceCount: undefined,
    details: report.details.map(({ id, humanVerdict, judgeVerdict }) => ({
      id,
      humanVerdict,
      judgeVerdict,
    })),
  });
  const legacyCal = readCalibration(name, suite, afterArchive);
  assert.equal(legacyCal.passed, false);
  assert.equal(legacyCal.sampleCount, 0);
  save({
    ...report,
    uniqueSourceCount: 15,
    details: report.details.map((d, i) => ({ ...d, sourceGroup: `fixture-source-${Math.floor(i / 2)}` })),
  });
  const sharedSourceCal = readCalibration(name, suite, afterArchive);
  assert.equal(sharedSourceCal.passed, true);
  assert.equal(sharedSourceCal.sampleCount, 15);
  save(report);
  const calibration = readCalibration(name, suite, afterArchive);
  const input: GateInput = {
    tier: "tier2_live_calibrated",
    baseCommit: before.commit,
    candidateCommit: after.commit,
    suite,
    caseId,
    before,
    after,
    calibration,
  };
  const cert = issueGateCertificate(input);
  assert.deepEqual(cert.reasons, []);
  assert.ok(cert.passed && verifyGateCertificate(JSON.parse(JSON.stringify(cert))));
  for (const key of Object.keys(cert))
    assert.equal(verifyGateCertificate({ ...cert, [key]: null }), false, key);
  assert.equal(verifyGateCertificate({ ...cert, calibration: { ...calibration, sampleCount: 31 } }), false);
  const reject = (change: Partial<GateInput>, reason: string) => {
    const negative = issueGateCertificate({ ...input, ...change });
    assert.ok(!negative.passed && negative.reasons.includes(reason), negative.reasons.join(","));
  };
  reject({ after: { ...after, judgeSkipped: true } }, "judge_skipped");
  reject({ after: { ...after, liveJudged: false } }, "missing_live_judgment");
  reject({ tier: "tier1_deterministic" }, "not_deterministic");
  reject({ calibration: null }, "calibration_not_passed");
  reject({ calibration: { ...calibration, passed: false } }, "calibration_not_passed");
  reject({ calibration: { ...calibration, freshness: "stale" } }, "calibration_not_fresh");
  reject({ calibration: { ...calibration, sampleCount: 29 } }, "calibration_sample_count");
  reject({ calibration: { ...calibration, cohenKappaVerdict: 0.69 } }, "calibration_kappa");
  reject({ calibration: { ...calibration, vetoBinary: { fn: 1 } } }, "calibration_veto_false_negative");
  reject({ minCalibrationSamples: 0 }, "invalid_threshold");
  reject({ after: { ...after, status: "integrity_failed" } }, "after_not_green");
  reject({ after: { ...after, status: "abandoned_incomplete" } }, "after_not_green");
  reject({ after: { ...after, integrityViolationsCount: 1 } }, "integrity_violation");
  reject({ after: { ...after, vetoCount: 1 } }, "veto");
  reject({ after: { ...after, regressedCount: 1 } }, "regression_or_missing_comparison");
  reject({ after: { ...after, caseTrialsPassed: 2, caseTrialsTotal: 2 } }, "insufficient_passing_trials");
  reject({ after: { ...after, caseTrialsPassed: 2 } }, "insufficient_passing_trials");
  reject({ before: { ...before, reproducedFailure: false } }, "missing_baseline_red");
  reject({ after: { ...after, baselineRunId: null } }, "baseline_mismatch");
  reject({ after: { ...after, casesSha256: "bad" } }, "case_set_changed");
  reject({ caseId: "different" }, "case_mismatch");
  reject({ baseCommit: after.commit }, "commit_mismatch");
  console.log("PASS Tier 2 archive/calibration binding, gate negatives and every certificate field tamper");
}
try {
  scheduled.exec(initialSchemaSql);
  scheduled.exec("PRAGMA foreign_keys=OFF");
  const config = { kind: "dev" as const, instanceId: "slice3-fixture", configRoot: root };
  new ConfigurationStore(config).initialize(
    prepareInitialConfiguration(config, { username: "fixture", password: "fixture-password" }),
  );
  initializeConfiguration(config);
  const changes = repoChanges();
  assert.throws(() => assertPrivateDestination(path.join(repo, "evals", "private")), /git/i);
  const sqlFile = incidentPath(root);
  assert.equal(statSync(path.dirname(sqlFile)).mode & 0o777, 0o700);
  assert.equal(statSync(sqlFile).mode & 0o777, 0o600);
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 1);
  record("pending", 1);
  await refreshHarnessFacts(sources);
  assert.equal(collect().length, 0);
  record("pending", 2);
  await refreshHarnessFacts(sources);
  for (let i = 0; i < 3; i++)
    assert.deepEqual(
      collect().map((r) => [r.status, r.occurrences]),
      [["detected", 2]],
    );
  for (const id of ["broken", "closed", "healthy", "quiet", "green", "leak", "merged", "live"]) {
    record(id, 1);
    record(id, 2);
  }
  await refreshHarnessFacts(sources);
  await verifySignalSources();
  const initial = collect();
  const fp = (code: string) => initial.find((r) => r.codeOrRule === code)!.failureFingerprint;
  const liveCase = synthesizeCase(
    db,
    fp("live"),
    manifest.loadMergedCases(repo, suite).find((c) => c.executionKind === "live_terminal")!,
  );
  const pending = fp("pending");
  assert.throws(() => transitionIncident(db, pending, "detected", "pr_open"), /Illegal/);
  const redCapture = {
    ...capture,
    expected: { expectedDecision: { scheduledOutcome: "fixture-wrong-outcome" } },
  };
  const c = synthesizeCase(db, pending, redCapture);
  assert.equal(c.split, "calibration");
  assert.equal(c.group, "incident-" + pending.slice(0, 24));
  const caseFile = path.join(manifest.getSuiteUserDir(suite), "cases", "user-cases.yaml");
  assert.equal(statSync(path.dirname(caseFile)).mode & 0o777, 0o700);
  assert.equal(statSync(caseFile).mode & 0o777, 0o600);
  assert.deepEqual(synthesizeCase(db, pending, redCapture), c);
  const exemplar = manifest.loadMergedExemplarsAndRubrics(repo, suite).exemplars[0];
  assert.ok(exemplar);
  file(
    path.join(manifest.getSuiteUserDir(suite), "exemplars", "user-exemplars.yaml"),
    JSON.stringify({
      exemplars: [{ ...exemplar, id: "private-fixture", sourceGroup: "incident-" + fp("leak").slice(0, 24) }],
    }),
  );
  const original = readFileSync(caseFile);
  assert.throws(() => synthesizeCase(db, fp("leak"), capture, "regression"), /Anti-leakage/);
  assert.deepEqual(readFileSync(caseFile), original);
  assert.equal(readIncident(db, fp("leak")).status, "detected");
  assert.equal(repoChanges(), changes);
  const actualRed = replay(c.id);
  assert.ok(
    actualRed.reproducedFailure && actualRed.deterministic && actualRed.judgeSkipped,
    JSON.stringify(actualRed),
  );
  await assert.rejects(
    reproduceOnMain(db, pending, suite, { mainCommit: "0".repeat(40), run: async () => actualRed }),
    /Invalid baseline/,
  );
  assert.equal(
    (await reproduceOnMain(db, pending, suite, { mainCommit: actualRed.commit, run: async () => actualRed }))
      .beforeRunId,
    actualRed.runId,
  );
  const greenCase = synthesizeCase(db, fp("green"), capture);
  const actualGreen = replay(greenCase.id);
  assert.equal(actualGreen.caseTrialsPassed, 3);
  assert.equal(
    (
      await reproduceOnMain(db, fp("green"), suite, {
        mainCommit: actualGreen.commit,
        run: async () => actualGreen,
      })
    ).status,
    "unverifiable_dormant",
  );
  // Use the real replay measurements with isolated revision and case bindings to exercise Tier 1 issuance.
  const candidate = "b".repeat(40);
  const tier1 = issueGateCertificate({
    tier: "tier1_deterministic",
    caseId: c.id,
    suite,
    baseCommit: actualRed.commit,
    candidateCommit: candidate,
    before: actualRed,
    after: {
      ...actualGreen,
      caseId: c.id,
      casesSha256: actualRed.casesSha256,
      commit: candidate,
      baselineRunId: actualRed.runId,
      regressedCount: 0,
    },
  });
  assert.deepEqual(tier1.reasons, []);
  assert.equal(tier1.judgeSkipped, true);
  console.log(
    "PASS private synthesis, anti-leakage, genuine zero-call replay Red/Green, Tier 1 fixture issuance",
  );
  const link = "https://github.com/example/harness/pull/10";
  const advance = (key: string, from: IncidentStatus, to: IncidentStatus) =>
    transitionIncident(db, fp(key), from, to, {
      ...(to === "pr_open" ? { prUrl: link } : {}),
      ...(to === "case_synthesized" ? { caseId: "case-" + key } : {}),
      ...(to === "reproduced" ? { beforeRunId: "run-" + key } : {}),
    });
  for (const key of ["pending", "closed", "broken", "merged"]) {
    if (key !== "pending") {
      advance(key, "detected", "case_synthesized");
      advance(key, "case_synthesized", "reproduced");
    }
    advance(key, "reproduced", "fix_in_progress");
    advance(key, "fix_in_progress", key === "broken" ? "circuit_broken" : "pr_open");
    if (key === "closed") advance(key, "pr_open", "dismissed");
    if (key === "merged") {
      advance(key, "pr_open", "merged");
      advance(key, "merged", "active_regression");
      advance(key, "active_regression", "fix_in_progress");
      advance(key, "fix_in_progress", "pr_open");
      advance(key, "pr_open", "merged");
      advance(key, "merged", "deployed_verified");
    }
    record(key, 3);
  }
  for (let n = 3; n <= 6; n++) record("healthy", n, true);
  await refreshHarnessFacts(sources);
  collect();
  assert.equal(readIncident(db, fp("healthy")).status, "detected");
  record("healthy", 7, true);
  await refreshHarnessFacts(sources);
  collect();
  assert.equal(readIncident(db, fp("healthy")).status, "verified_non_recurring");
  for (const [key, status] of [
    ["pending", "pr_open"],
    ["closed", "dismissed"],
    ["broken", "circuit_broken"],
  ] as const) {
    const row = readIncident(db, fp(key));
    assert.deepEqual([row.status, row.occurrences, row.lastSeenAt], [status, 3, time(-9997)]);
  }
  collect(14 * 86400_000 - 9999);
  assert.equal(readIncident(db, fp("quiet")).status, "detected");
  collect(14 * 86400_000 - 9998);
  assert.equal(readIncident(db, fp("quiet")).status, "unverifiable_dormant");
  record("quiet", 3);
  await refreshHarnessFacts(sources);
  collect();
  assert.equal(readIncident(db, fp("quiet")).status, "detected");
  console.log("PASS idempotent harvest, protected states, 5-run and exact 14-day boundaries");
  verifyCertificate(liveCase.id);
  const { DailyOverviewService } = await import("../../backend/src/daily-overview/service.ts");
  const tasks = { dailyOverviewRuns: async () => ({ abnormalTasks: [], baselineRuns: [] }) };
  const quality = {
    capabilities: () => ({ enabled: true }),
    ledger: async () => ({ issues: [] }),
    coverage: async () => ({}),
  };
  const service = new DailyOverviewService(
    root,
    tasks as unknown as ScheduledTaskService,
    quality as unknown as QualityService,
    undefined,
    { harnessIndexPath: index, now: () => Date.now() },
  );
  try {
    const project = async () => {
      await refreshHarnessFacts({ ...sources, incidentsDb: sqlFile });
      const idx = new DatabaseSync(index, { readOnly: true });
      try {
        const rows = idx.prepare("SELECT id,body FROM facts WHERE source='incident' ORDER BY id").all();
        for (const row of rows) {
          assert.match(String(row.id), /^[a-f0-9]{64}$/);
          assert.deepEqual(Object.keys(JSON.parse(String(row.body))).sort(), [
            "prUrl",
            "status",
            "suite",
            "updatedAt",
          ]);
          assert.ok(!String(row.body).includes("PRIVATE_CANARY"));
        }
        const items = (await service.overview()).harnessAnomalies!.items;
        assert.deepEqual(
          items.map((i) => [i.kind, i.prUrl]),
          [
            ["evolution_circuit_broken", null],
            ["evolution_mr_pending", link],
          ],
        );
        return { rows, items };
      } finally {
        idx.close();
      }
    };
    const snapshot = await project();
    unlinkSync(index);
    assert.deepEqual(await project(), snapshot);
  } finally {
    await service.dispose();
  }
  assert.equal(repoChanges(), changes);
  console.log(
    "PASS incident DB -> refresh -> DailyOverviewService and identical projection after index deletion",
  );
} finally {
  db.close();
  scheduled.close();
  rmSync(root, { recursive: true, force: true });
}
