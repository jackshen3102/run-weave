// All mutable Git refs, product fixtures, HTTP listeners and databases live under the temporary root.
import assert from "node:assert/strict";
import { spawnSync, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { manifest, openIncidentDb } from "../harness-evolution/private-store.mts";
import { acquireLease } from "../harness-evolution/lease.mts";
import { branchFor, repairPath, advanceRepair, repairFailed } from "../harness-evolution/pr-flow.mts";
import { issueGateCertificate, type RunEvidence } from "../harness-evolution/gate-certificate.mts";
import { writeFileSync } from "node:fs";
import { stageRepairPatch } from "../harness-evolution/repair-patch.mts";
import {
  guardDiff,
  inspectDiff,
  inspectIndex,
  staticGates,
  type GateEvidence,
} from "../harness-evolution/diff-guard.mts";
import {
  syncPrStates,
  verifyDeployedIncidents,
  healthUrl,
} from "../harness-evolution/post-merge-verifier.mts";
import { validateCanary } from "../harness-evolution/pr-validation.mts";
import { harvestIncidents, readIncident, transitionIncident } from "../harness-evolution/incidents.mts";
import { refreshHarnessFacts } from "../harness-facts/refresh.mts";
import { initialSchemaSql } from "../../backend/src/scheduled-tasks/storage/migrations/001-initial-schema.ts";

import { verifyCandidateCycle } from "./harness-candidate-cycle.mts";

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "rw-cycle-")));
const repo = path.join(root, "fixture-repo"),
  index = path.join(root, "harness-facts", "index.sqlite");
mkdirSync(repo);
process.env.RUNWEAVE_EVAL_HOME = path.join(root, "eval");
const db = openIncidentDb(root),
  sources = {
    stateRoot: root,
    scheduledDb: path.join(root, "schedule.sqlite"),
    supervisionDir: path.join(root, "supervision"),
  };
const tasks = new DatabaseSync(sources.scheduledDb);
const runGit = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
function revision(branch: string, filename: string, body: string, parent?: string) {
  // Build synthetic history directly from fixture bytes, without staging or committing working-tree edits.
  const stream = [
    "commit refs/heads/" + branch,
    "committer Fixture <fixture@example.invalid> 1700000000 +0000",
    "data 7",
    "fixture",
    ...(parent ? ["from " + parent] : []),
    "M 100644 inline " + filename,
    "data " + Buffer.byteLength(body),
    body,
    "",
    "done",
    "",
  ].join("\n");
  execFileSync("git", ["fast-import", "--quiet"], { cwd: repo, input: stream });
  return runGit("rev-parse", branch);
}
let serial = 0;
function addRun(task: string, ok: boolean, at: string) {
  const n = String(++serial);
  tasks.prepare("INSERT INTO scheduled_runs VALUES(?,?,?,'manual',?,?,?,NULL,NULL,?)").run(
    n,
    task,
    ok ? "completed" : "failed",
    at,
    n,
    at,
    JSON.stringify({
      startedAt: at,
      finishedAt: at,
      outcome: ok ? "succeeded" : "failed",
      error: ok ? null : { code: task },
    }),
  );
}
let health = {
  status: "ok",
  service: "runweave-backend",
  sourceRevision: "",
  sourceDirty: false,
  environment: { kind: "stable", instanceId: "stable" },
};
const server = createServer((req, res) => {
  assert.equal(req.url, "/health");
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(health));
});
try {
  runGit("init", "-q", "-b", "main");
  const base = revision("main", "parser.mjs", "export const minutes = n => n;\n");
  const head = revision("fixed", "parser.mjs", "export const minutes = n => n * 60;\n", base);
  const unrelated = revision("unrelated", "other.txt", "fixture\n");
  tasks.exec(initialSchemaSql);
  tasks.exec("PRAGMA foreign_keys=OFF");
  for (const target of ["healthy", "returning", "retry", "dismissed"]) {
    for (let i = 0; i < 2; i++) addRun(target, false, new Date(Date.now() - 20_000 + i).toISOString());
  }
  await refreshHarnessFacts(sources);
  const incidents = harvestIncidents({ stateRoot: root });
  const find = (key: string) => incidents.find((r) => r.codeOrRule === key)!;
  const lease = acquireLease(db)!;
  const competitor = openIncidentDb(root);
  assert.equal(acquireLease(competitor), null);
  db.prepare("UPDATE cycleLease SET expiresAt=1").run();
  const takeover = acquireLease(competitor)!;
  assert.ok(takeover.fencingToken > lease.fencingToken);
  assert.throws(lease.check, /ownership/);
  lease.release();
  takeover.check();
  const child = spawn(process.execPath, ["-e", ""]);
  await once(child, "exit");
  db.prepare("UPDATE cycleLease SET ownerPid=?").run(child.pid!);
  const worker = acquireLease(db)!;
  assert.ok(worker.fencingToken > takeover.fencingToken);
  takeover.release();
  competitor.close();
  console.log("PASS live/expired/dead process lease and stale fencing token");
  for (const r of incidents) {
    const fp = r.failureFingerprint;
    transitionIncident(db, fp, "detected", "case_synthesized", { caseId: "incident-" + fp.slice(0, 24) });
    transitionIncident(db, fp, "case_synthesized", "reproduced", { beforeRunId: "baseline" });
  }
  const closed = find("dismissed"),
    fp = closed.failureFingerprint;
  transitionIncident(db, fp, "reproduced", "fix_in_progress");
  transitionIncident(db, fp, "fix_in_progress", "pr_open", {
    prUrl: "https://github.com/example/fixture/pull/1",
  });
  transitionIncident(db, fp, "pr_open", "dismissed");
  for (const key of ["healthy", "returning"]) {
    const id = find(key).failureFingerprint;
    transitionIncident(db, id, "reproduced", "fix_in_progress");
    transitionIncident(db, id, "fix_in_progress", "pr_open");
    transitionIncident(db, id, "pr_open", "merged");
    db.prepare("INSERT INTO incidentProgress(fingerprint,mergeCommitSha) VALUES(?,?)").run(id, head);
  }
  const row = readIncident(db, find("retry").failureFingerprint),
    branch = branchFor(row);
  const open = (headRefName: string, number: number) => ({
    isDraft: true,
    url: "https://github.com/example/fixture/pull/" + number,
    number,
    headRefName,
  });
  assert.equal(
    (await advanceRepair(db, repo, [open("one", 1), open("two", 2)], worker, {})).status,
    "paused_wip_limit",
  );
  assert.equal((await advanceRepair(db, repo, [open(branch, 1)], worker, {})).status, "existing_pr");
  transitionIncident(db, row.failureFingerprint, "reproduced", "fix_in_progress");
  db.prepare("INSERT INTO incidentProgress(fingerprint) VALUES(?)").run(row.failureFingerprint);
  assert.equal(repairFailed(db, row, 2, worker).status, "retry_pending");
  assert.equal(repairFailed(db, row, 2, worker).status, "circuit_broken");
  addRun("dismissed", false, new Date().toISOString());
  await refreshHarnessFacts(sources);
  harvestIncidents({ stateRoot: root });
  assert.equal(readIncident(db, fp).status, "dismissed");
  assert.equal((await advanceRepair(db, repo, [], worker, {})).status, "no_candidate");
  console.log("PASS WIP, duplicate branch, dismissed suppression and two-attempt circuit breaker");
  const work = await repairPath(repo, row);
  runGit("worktree", "add", "-q", "-b", branch, work, head);
  const redWork = path.join(repo, ".worktree", "base");
  runGit("worktree", "add", "-q", "--detach", redWork, base);
  const evidence = (cwd: string, success: boolean, trialCount: number): RunEvidence => {
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
    const oracle = 'import {minutes} from "./parser.mjs";process.exit(minutes(2)===120?0:1)';
    const passed = Array.from(
      { length: trialCount },
      () => spawnSync(process.execPath, ["--input-type=module", "-e", oracle], { cwd }).status,
    ).filter((v) => v === 0).length;
    assert.equal(passed, success ? trialCount : 0);
    return {
      runId: commit,
      commit,
      suite: row.suite,
      caseId: row.caseId!,
      casesSha256: manifest.sha256Json(oracle),
      overallPassed: success,
      status: "completed",
      reproducedFailure: !success,
      judgeSkipped: true,
      deterministic: true,
      liveJudged: false,
      baselineRunId: success ? base : null,
      integrityViolationsCount: 0,
      vetoCount: 0,
      regressedCount: 0,
      caseTrialsPassed: passed,
      caseTrialsTotal: trialCount,
    };
  };
  const before = evidence(redWork, false, 1),
    after = evidence(work, true, 3);
  const cert = issueGateCertificate({
    tier: "tier1_deterministic",
    baseCommit: base,
    candidateCommit: head,
    suite: row.suite,
    caseId: row.caseId!,
    before,
    after,
  });
  assert.ok(cert.passed);
  const patchFile = path.join(root, "candidate.patch");
  writeFileSync(patchFile, execFileSync("git", ["diff", base + "..." + head], { cwd: repo }));
  await stageRepairPatch(redWork, patchFile, worker);
  assert.equal(
    execFileSync("git", ["write-tree"], { cwd: redWork, encoding: "utf8" }).trim(),
    runGit("rev-parse", head + "^{tree}"),
  );
  assert.deepEqual(await inspectIndex(redWork), []);
  const gates: GateEvidence = {
    certificate: cert,
    checks: staticGates.map((name) => ({ name, commit: head, exitCode: 0 })),
    review: { reviewId: "isolated-review-input", candidateCommit: head, complete: true, blocking: 0 },
  };
  assert.deepEqual(await guardDiff(repo, base, head, gates), { passed: true, reasons: [] });
  const bad = async (h: string, e: GateEvidence, reason: string) =>
    assert.ok((await guardDiff(repo, base, h, e)).reasons.includes(reason), reason);
  for (const [i, [f, body, reason]] of [
    ["evals/core/judge.ts", "changed", "protected_evaluator"],
    ["test/new.test.ts", "test", "unit_test_added"],
    ["notes.txt", path.posix.join("/", "Users", "runweave-fixture", "notes"), "private_data"],
    ["note.txt", "ghp_EXAMPLE_NONCREDENTIAL", "private_data"],
    ["key.txt", "token = 'sk-proj-1234567890abcdef'", "private_data"],
    ["cases.yaml", "deletedIds: [known]", "case_tombstone"],
  ].entries())
    await bad(revision("variant" + i, f!, body!, base), gates, reason!);
  assert.deepEqual(
    await inspectDiff(
      repo,
      base,
      revision("task_contract_path", "backend/src/task-contract/scheduled-verification.ts", "export const ok = 1;\n", base),
    ),
    [],
  );
  await bad(head, { ...gates, certificate: { ...cert, issuedAt: "tampered" } }, "invalid_certificate");
  const { certificateId: _id, digestSha256: _digest, ...payload } = cert;
  assert.equal(_id, "sha256:" + _digest);
  const claimed = { ...payload, tier: "tier2_live_calibrated" as const };
  const digest = manifest.sha256Json(claimed);
  await bad(
    head,
    { ...gates, certificate: { ...claimed, certificateId: "sha256:" + digest, digestSha256: digest } },
    "invalid_certificate",
  );
  await bad(head, { ...gates, checks: [] }, "static_gates");
  await bad(head, { ...gates, review: { ...gates.review, blocking: 1 } }, "independent_review");
  console.log(
    "PASS real Git range diff, actual regression Red and Pass^3, privacy, certificate, static and review rejection branches",
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/health";
  assert.throws(() => healthUrl("http://127.0.0.1:5001", true));
  health = { ...health, sourceRevision: head, environment: { kind: "dev", instanceId: "canary" } };
  await validateCanary(url, head, "canary");
  await assert.rejects(validateCanary(url, base));
  health = { ...health, sourceRevision: unrelated, environment: { kind: "stable", instanceId: "stable" } };
  await assert.rejects(validateCanary(url, unrelated));
  const verify = () => verifyDeployedIncidents(db, repo, index, url, 5, worker);
  assert.equal((await verify()).awaitingDeployment, 2);
  health.sourceRevision = revision("released", "release.txt", "release\n", head);
  health.sourceDirty = true;
  assert.equal((await verify()).awaitingDeployment, 2);
  health.sourceDirty = false;
  assert.equal((await verify()).observing, 2);
  const observed = String(
    db
      .prepare("SELECT observedAt FROM incidentProgress WHERE fingerprint=?")
      .get(find("healthy").failureFingerprint)?.observedAt,
  );
  addRun("healthy", true, observed); // At deployment boundary, never post-deployment.
  await new Promise((resolve) => setTimeout(resolve, 12));
  for (let i = 0; i < 4; i++) addRun("healthy", true, new Date().toISOString());
  addRun("returning", false, new Date().toISOString());
  await refreshHarnessFacts(sources);
  const four = await verify();
  assert.deepEqual([four.observing, four.regressions], [1, 1]);
  addRun("healthy", true, new Date().toISOString());
  await refreshHarnessFacts(sources);
  assert.equal((await verify()).verified, 1);
  assert.equal(readIncident(db, find("returning").failureFingerprint).status, "active_regression");
  if (process.argv.includes("--github-reads")) {
    const sourceRepo = manifest.resolveRepoRoot();
    for (const status of ["merged", "dismissed"]) {
      const args =
        status === "merged" ? ["--state", "merged"] : ["--state", "closed", "--search", "is:unmerged"];
      const [pr] = JSON.parse(
        execFileSync("gh", ["pr", "list", ...args, "--limit", "1", "--json", "number,url,mergeCommit"], {
          cwd: sourceRepo,
          encoding: "utf8",
        }),
      );
      assert.ok(pr?.url);
      const name = "gh_" + status;
      for (let i = 0; i < 2; i++) addRun(name, false, new Date().toISOString());
      await refreshHarnessFacts(sources);
      const incident = harvestIncidents({ stateRoot: root }).find((i) => i.codeOrRule === name)!;
      const fp = incident.failureFingerprint;
      transitionIncident(db, fp, "detected", "case_synthesized", { caseId: "incident-" + fp.slice(0, 24) });
      transitionIncident(db, fp, "case_synthesized", "reproduced", { beforeRunId: "fixture" });
      transitionIncident(db, fp, "reproduced", "fix_in_progress");
      transitionIncident(db, fp, "fix_in_progress", "pr_open", { prUrl: pr.url });
      await syncPrStates(db, sourceRepo, worker);
      assert.equal(readIncident(db, fp).status, status);
      if (status === "merged")
        assert.equal(
          db.prepare("SELECT mergeCommitSha FROM incidentProgress WHERE fingerprint=?").get(fp)
            ?.mergeCommitSha,
          pr.mergeCommit.oid,
        );
      console.log("PASS read-only GitHub PR #" + pr.number + " -> " + status);
    }
  }
  await verifyCandidateCycle(path.join(root, "preparation"), url);
  worker.release();
  console.log(
    "PASS Path A, real HTTP health + Git ancestry, dirty/stale revision rejection, actual SQLite post-deployment streak and recurrence",
  );
} finally {
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  tasks.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
}
