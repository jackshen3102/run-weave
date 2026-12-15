import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openEvolutionLedger } from "../../evolution-loop/ledger/store.mts";
import { defaultCommandRunner } from "../../evolution-loop/repair/git-ops.mts";
import { assertEvolutionBranch, shipRepairPr, syncOpenPrs } from "../../evolution-loop/repair/pr-shipper.mts";
import { scanDiffForLeaks, verifyCandidateWorktree } from "../../evolution-loop/repair/verify.mts";
import {
  buildFullAccessAgentCommand,
  defaultAgentExecutor,
  extractAgentExitDiagnostic,
  runRepairForIssue,
} from "../../evolution-loop/repair/worker.mts";
import { describeBlockReason } from "../../evolution-loop/summary.mts";
import { runAel006And007, runAel008 } from "./deploy-metabolism-cases.mts";
import { createFakeGhServer, createIsolatedGitRepos, gitSync, seedTestIssue } from "./fixtures.mts";
import { runP1CycleAndMetabolismRegressions } from "./p1-cycle-metabolism-regressions.mts";
import { runP1DeployRegressions } from "./p1-deploy-regressions.mts";
import { runWp1AndWp2Regressions } from "./wp1-wp2-regressions.mts";

const BASE_ISO = "2026-12-10T04:00:00.000Z";
const BASE_MS = Date.parse(BASE_ISO);

async function runAel004(tmpRoot: string): Promise<void> {
  const codexCmd = buildFullAccessAgentCommand("codex", "fix bug", "/tmp/wt");
  assert.equal(codexCmd.bin, "codex");
  assert.deepEqual(codexCmd.args, [
    "exec", "--dangerously-bypass-hook-trust", "--sandbox", "danger-full-access",
    "--config", 'approval_policy="never"', "--ephemeral", "-C", "/tmp/wt", "fix bug",
  ]);
  const agyCmd = buildFullAccessAgentCommand("agy", "fix bug", "/tmp/wt");
  assert.equal(agyCmd.bin, "agy");
  assert.deepEqual(agyCmd.args, [
    "-p", "fix bug", "--dangerously-skip-permissions", "--model", "gemini-4-neon-high", "--effort", "high",
  ]);

  const stdinEofRes = await defaultCommandRunner(
    process.execPath,
    ["-e", 'process.stdin.resume(); process.stdin.on("end", () => process.stdout.write("eof"));'],
    { cwd: tmpRoot, timeoutMs: 5_000 },
  );
  assert.equal(stdinEofRes.exitCode, 0);
  assert.equal(stdinEofRes.stdout, "eof");

  // Verify real stdout failure diagnostic is NOT swallowed by synthetic "command exited with code 1" stderr.
  const stdoutOnlyFail = await defaultCommandRunner(
    process.execPath,
    ["-e", 'process.stdout.write("fatal: custom repair failure on stdout\\n"); process.exit(1);'],
    { cwd: tmpRoot, timeoutMs: 5_000 },
  );
  const dummyIssue = {
    fingerprint: "qw-ev:diag100step00001",
    suite: "runtime-quality" as const,
    failureClass: "TEST",
    rootCauseKey: "TEST",
    title: "Test diag",
    priorityScore: 600,
    occurrences: 1,
    firstSeenAt: BASE_ISO,
    lastSeenAt: BASE_ISO,
    status: "fixing" as const,
    livingCaseId: null,
    attemptCount: 1,
    prRetryCount: 0,
    blockReason: null,
    strategyEscalation: null,
    cooldownUntil: null,
    branchName: "evolve/runtime-quality/diag100step0",
    prNumber: null,
    prUrl: null,
    mergeCommitSha: null,
    deploymentId: null,
    deployedRevision: null,
    deployedAt: null,
    updatedAt: BASE_ISO,
  };
  const stdoutDiag = extractAgentExitDiagnostic({ provider: "agy", issue: dummyIssue }, stdoutOnlyFail);
  assert.ok(stdoutDiag.includes("fatal: custom repair failure on stdout"), `expected stdout failure detail, got: ${stdoutDiag}`);

  // Verify AGY 100-step single-turn ceiling is extracted from transcript when stdout/stderr are empty.
  const fakeBrain = path.join(tmpRoot, "fake-agy-brain");
  const convLogDir = path.join(fakeBrain, "conv-100-step", ".system_generated", "logs");
  fs.mkdirSync(convLogDir, { recursive: true });
  const startedMs = Date.now() - 100;
  fs.writeFileSync(
    path.join(convLogDir, "transcript.jsonl"),
    [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: `Issue: ${dummyIssue.fingerprint}` }),
      JSON.stringify({ step_index: 98, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: {} }] }),
      JSON.stringify({ step_index: 99, type: "GENERIC", status: "DONE" }),
    ].join("\n") + "\n",
    "utf8",
  );
  const silentExit1 = await defaultCommandRunner(process.execPath, ["-e", "process.exit(1);"], { cwd: tmpRoot, timeoutMs: 5_000 });
  const stepLimitDiag = extractAgentExitDiagnostic(
    { provider: "agy", issue: dummyIssue },
    silentExit1,
    { startedAtMs: startedMs, agyBrainDir: fakeBrain },
  );
  assert.ok(stepLimitDiag.includes("100-step single-turn limit"), `expected 100-step diagnostic, got: ${stepLimitDiag}`);
  assert.equal(describeBlockReason(`agy exited 1: ${stepLimitDiag}`), "触及单轮 100 步上限未收敛");

  // Verify AGY_ERROR JSON extraction & human classification.
  const agy404Exec = await defaultAgentExecutor(
    {
      provider: "agy",
      command: { bin: "agy", args: ["-p", "x"] },
      prompt: "x",
      worktreeDir: tmpRoot,
      branchName: "evolve/runtime-quality/diag100step0",
      baseCommit: "0000",
      attempt: 1,
      issue: dummyIssue,
      livingCase: null,
      priorFailureLogs: [],
    },
    async () => ({
      exitCode: 3,
      stdout: "",
      stderr: 'error: NOT_FOUND\nAGY_ERROR: {"short_error":"NOT_FOUND (code 404): Requested entity was not found.","status":"NOT_FOUND","error_code":404}',
      rawStderr: 'error: NOT_FOUND\nAGY_ERROR: {"short_error":"NOT_FOUND (code 404): Requested entity was not found.","status":"NOT_FOUND","error_code":404}',
    }),
  );
  assert.equal(agy404Exec.ok, false);
  assert.ok(agy404Exec.error?.includes("NOT_FOUND (code 404)"));
  assert.equal(describeBlockReason(agy404Exec.error), "模型或接口 404 不可用");

  const syntheticDiff = [
    "+++ b/src/leak.ts",
    "@@ -1,0 +1,8 @@",
    `+const a = "${"/Users"}/alice/secret.txt";`,
    `+const b = "${"/home"}/bob/.env";`,
    `+const c = "${"C:\\Users"}\\carol\\token";`,
    `+const d = "${"~/.runweave"}/ledger.sqlite";`,
    `+const e = "${"ghp"}_1234567890abcdef1234567890abcdef";`,
    `+const f = "${"sk"}-testsecret1234567890abcdef";`,
    `+const g = "${"-----BEGIN RSA"} PRIVATE KEY-----";`,
    `+const h = "${"Bearer"} eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";`,
  ].join("\n");
  assert.ok(scanDiffForLeaks(syntheticDiff).length >= 8);

  const caseDir = path.join(tmpRoot, "ael004");
  const { repoDir, initialSha } = createIsolatedGitRepos(caseDir);
  const ledger = openEvolutionLedger(path.join(caseDir, "state", "evolution-loop", "ledger.sqlite"), { repoRoot: repoDir });
  try {
    const issue = seedTestIssue(ledger, { fingerprint: "qw-ev:1111222233334444", livingCaseId: "LV-RQ-1", nowIso: BASE_ISO });
    ledger.upsertLivingCase({
      caseId: "LV-RQ-1", suite: "runtime-quality", source: "quality-workflow:evidence",
      originKind: "failure_harvest", oracleKind: "hard_runtime", lifecycle: "active",
      isCoreAnchor: true, consecutivePasses: 0, lastFailedAt: BASE_ISO, lastSeenProdAt: BASE_ISO, snapshotPath: null, updatedAt: BASE_ISO,
    });

    const repairRes = await runRepairForIssue(ledger, issue, {
      repoRoot: repoDir, prepareDeps: false, nowIso: BASE_ISO,
      agentExecutor: async (ctx) => {
        fs.writeFileSync(path.join(ctx.worktreeDir, "src", "app.ts"), "export const healthy = true;\n", "utf8");
        fs.writeFileSync(
          path.join(ctx.worktreeDir, "evals", "suites", "runtime-quality", "case.yaml"),
          "id: LV-RQ-1\nexpect: healthy\nassertMode: strict\n",
          "utf8",
        );
        return { ok: true, summary: "fixed product and eval" };
      },
      runChecks: async () => ({ ok: true, diagnostics: ["checks: ok"] }),
      evalRunner: async (req) => {
        if (req.mode === "baseline") return { passed: false, diagnostics: "baseline red" };
        const content = fs.readFileSync(path.join(req.worktreeDir, "src", "app.ts"), "utf8");
        return { passed: content.includes("healthy = true") };
      },
    });

    assert.equal(repairRes.status, "ready_for_pr");
    assert.ok(repairRes.worktree.branchName.startsWith("evolve/runtime-quality/"));
    assert.equal(repairRes.worktree.verification.redToGreenVerified, true);
    assert.equal(repairRes.worktree.verification.coreAnchorsPassed, true);
    assert.ok(repairRes.worktree.verification.changedFiles.includes("src/app.ts"));
    assert.ok(repairRes.worktree.verification.changedFiles.includes("evals/suites/runtime-quality/case.yaml"));

    fs.appendFileSync(path.join(repairRes.worktree.worktreeDir, "src", "app.ts"), `// ${"/Users"}/alice/leak\n`);
    const leakCheck = await verifyCandidateWorktree({
      worktreeDir: repairRes.worktree.worktreeDir, baseCommit: initialSha, issue,
      runChecks: async () => ({ ok: true }), skipEval: true,
    });
    assert.equal(leakCheck.ok, false);
    assert.equal(leakCheck.failedStep, "privacy_leak_scan");
  } finally {
    ledger.close();
  }
}

async function runAel005(tmpRoot: string): Promise<void> {
  for (const bad of ["main", "master", "HEAD", "", "feature/abc", "evolve/", "evolve/foo..bar"]) {
    assert.throws(() => assertEvolutionBranch(bad), /Refusing non-evolution/);
  }
  assert.doesNotThrow(() => assertEvolutionBranch("evolve/runtime-quality/abcdef123456"));

  const caseDir = path.join(tmpRoot, "ael005");
  const { bareDir, repoDir } = createIsolatedGitRepos(caseDir);
  const gh = createFakeGhServer(bareDir, caseDir);
  const ledger = openEvolutionLedger(path.join(caseDir, "state", "evolution-loop", "ledger.sqlite"), { repoRoot: repoDir });

  try {
    // 1. Real git merge conflict on src/app.ts + CI fail retry + CLEAN squash merge + worktree cleanup.
    const issue1 = seedTestIssue(ledger, { fingerprint: "qw-ev:aaaa1111bbbb2222", nowIso: BASE_ISO });
    const rep1 = await runRepairForIssue(ledger, issue1, {
      repoRoot: repoDir, prepareDeps: false, keepLeaseOnReady: true, nowIso: BASE_ISO,
      agentExecutor: async (ctx) => {
        fs.writeFileSync(path.join(ctx.worktreeDir, "src", "app.ts"), "export const healthy = true; // branch fix\n", "utf8");
        return { ok: true };
      },
      runChecks: async () => ({ ok: true }),
      skipEval: true,
    });
    assert.equal(rep1.status, "ready_for_pr");

    // Push conflicting change to origin/main on the same line of src/app.ts!
    fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const healthy = false; // upstream edit\n", "utf8");
    gitSync(repoDir, ["add", "src/app.ts"]);
    gitSync(repoDir, ["commit", "--no-verify", "-m", "chore: conflicting upstream edit"]);
    gitSync(repoDir, ["push", "origin", "main"]);

    gh.setBranchScenario(rep1.worktree.branchName, [
      { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY", checks: [{ name: "ci", state: "SUCCESS", bucket: "pass" }] },
      { mergeable: "MERGEABLE", mergeStateStatus: "UNSTABLE", checks: [{ name: "lint", state: "FAILURE", bucket: "fail" }] },
      { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null, checks: [{ name: "ci", state: "SUCCESS", bucket: "pass" }, { name: "opt", state: "SKIPPED", bucket: "skipping" }] },
    ]);

    let conflictRepairCalled = false;
    let ciRepairCalled = false;
    let reverifyCalled = false;
    const ship1 = await shipRepairPr(ledger, issue1, rep1.worktree, {
      repoRoot: repoDir, ghRunner: gh.ghRunner, pollIntervalMs: 0, maxPollRounds: 8,
      onConflictRepair: async (ctx) => {
        conflictRepairCalled = true;
        fs.writeFileSync(path.join(ctx.worktreeDir, "src", "app.ts"), "export const healthy = true; // resolved conflict\n", "utf8");
        gitSync(ctx.worktreeDir, ["add", "src/app.ts"]);
        gitSync(ctx.worktreeDir, ["-c", "core.editor=true", "rebase", "--continue"]);
        return { ok: true };
      },
      onReverifyAfterRebase: async () => { reverifyCalled = true; return { ok: true }; },
      onCiFailureRepair: async (ctx) => {
        ciRepairCalled = true;
        fs.appendFileSync(path.join(ctx.worktreeDir, "src", "app.ts"), "// ci fixed\n");
        gitSync(ctx.worktreeDir, ["add", "-A"]);
        gitSync(ctx.worktreeDir, ["commit", "--no-verify", "-m", "fix: resolve ci failure"]);
        return { ok: true };
      },
    });

    assert.equal(ship1.status, "merged");
    assert.equal(conflictRepairCalled, true, "real merge conflict must invoke onConflictRepair");
    assert.equal(reverifyCalled, true);
    assert.equal(ciRepairCalled, true);
    assert.equal(fs.existsSync(rep1.worktree.worktreeDir), false);
    assert.equal(gh.prs.get(ship1.prNumber)?.isDraft, false);
    assert.equal(ledger.getIssue(issue1.fingerprint)?.status, "merged");
    assert.equal(gitSync(bareDir, ["rev-parse", "refs/heads/main"]), ship1.mergeCommitSha);

    // 2. External repo protection block -> cooled_down keeping PR open -> resumes on syncOpenPrs!
    const issue2 = seedTestIssue(ledger, { fingerprint: "qw-ev:cccc3333dddd4444", nowIso: BASE_ISO });
    const rep2 = await runRepairForIssue(ledger, issue2, {
      repoRoot: repoDir, prepareDeps: false, keepLeaseOnReady: true, nowIso: BASE_ISO,
      agentExecutor: async (ctx) => {
        fs.writeFileSync(path.join(ctx.worktreeDir, "src", "feature2.ts"), "export const f2 = 1;\n", "utf8");
        return { ok: true };
      },
      runChecks: async () => ({ ok: true }),
      skipEval: true,
    });
    assert.equal(rep2.status, "ready_for_pr");
    gh.setBranchScenario(rep2.worktree.branchName, [
      { mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED", checks: [{ name: "ci", state: "SUCCESS", bucket: "pass" }] },
    ]);
    const ship2 = await shipRepairPr(ledger, issue2, rep2.worktree, {
      repoRoot: repoDir, ghRunner: gh.ghRunner, pollIntervalMs: 0, maxPollRounds: 2,
    });
    assert.equal(ship2.status, "cooled_down");
    assert.equal(ship2.prClosed, false);
    assert.equal(ledger.getIssue(issue2.fingerprint)?.blockReason, "external_repo_protection_blocked");

    gh.setBranchScenario(rep2.worktree.branchName, [
      { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null, checks: [{ name: "ci", state: "SUCCESS", bucket: "pass" }] },
    ]);
    const synced = await syncOpenPrs(ledger, { repoRoot: repoDir, ghRunner: gh.ghRunner, pollIntervalMs: 0, maxPollRounds: 2 });
    assert.ok(synced.some((r) => r.fingerprint === issue2.fingerprint && r.status === "merged"));

    // 3. Timeout closes dead PR + transitions to cooled_down (24h).
    const issue3 = seedTestIssue(ledger, { fingerprint: "qw-ev:eeee5555ffff6666", nowIso: BASE_ISO });
    const rep3 = await runRepairForIssue(ledger, issue3, {
      repoRoot: repoDir, prepareDeps: false, keepLeaseOnReady: true, nowIso: BASE_ISO,
      agentExecutor: async (ctx) => {
        fs.writeFileSync(path.join(ctx.worktreeDir, "src", "feature3.ts"), "export const f3 = 1;\n", "utf8");
        return { ok: true };
      },
      runChecks: async () => ({ ok: true }),
      skipEval: true,
    });
    assert.equal(rep3.status, "ready_for_pr");
    gh.setBranchScenario(rep3.worktree.branchName, [
      { mergeable: "MERGEABLE", mergeStateStatus: "UNKNOWN", checks: [{ name: "ci", state: "IN_PROGRESS", bucket: "pending" }] },
    ]);
    let fakeNow = BASE_MS;
    const ship3 = await shipRepairPr(ledger, issue3, rep3.worktree, {
      repoRoot: repoDir, ghRunner: gh.ghRunner, pollIntervalMs: 0, maxPollRounds: 3,
      ciPendingTimeoutMs: 1000, nowFn: () => (fakeNow += 2000),
    });
    assert.equal(ship3.status, "cooled_down");
    assert.equal(ship3.prClosed, true);
    assert.equal(gh.prs.get(ship3.prNumber!)?.state, "CLOSED");

    // 4. Flow-control cap: max 3 concurrent pr_open globally blocks a 4th.
    for (let k = 1; k <= 3; k += 1) {
      const fi = seedTestIssue(ledger, { fingerprint: `qw-ev:cap000000000000${k}`, nowIso: BASE_ISO });
      ledger.transitionIssue(fi.fingerprint, "fixing", { branchName: `evolve/runtime-quality/cap000000000${k}` });
      ledger.transitionIssue(fi.fingerprint, "pr_open", { prNumber: 900 + k, prUrl: `https://github.com/example/r/pull/${900 + k}` });
    }
    const issue4 = seedTestIssue(ledger, { fingerprint: "qw-ev:cap0000000000004", nowIso: BASE_ISO });
    const rep4 = await runRepairForIssue(ledger, issue4, {
      repoRoot: repoDir, prepareDeps: false, keepLeaseOnReady: true, nowIso: BASE_ISO,
      agentExecutor: async (ctx) => {
        fs.writeFileSync(path.join(ctx.worktreeDir, "src", "feature4.ts"), "export const f4 = 1;\n", "utf8");
        return { ok: true };
      },
      runChecks: async () => ({ ok: true }),
      skipEval: true,
    });
    assert.equal(rep4.status, "ready_for_pr");
    const capped = await shipRepairPr(ledger, issue4, rep4.worktree, { repoRoot: repoDir, ghRunner: gh.ghRunner });
    assert.equal(capped.status, "flow_control_capped");
    assert.equal(capped.openPrCount, 3);
  } finally {
    ledger.close();
  }
}

async function main(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rw-evolve-verify-"));
  try {
    await runAel004(tmpRoot);
    console.log("[verify] AEL-004 PASS: full-access worker, product+eval edits, red->green, leak rejection");
    await runAel005(tmpRoot);
    console.log("[verify] AEL-005 PASS: evolve branch guard, real conflict rebase, CI retry, protection block, timeout close, squash merge");
    await runAel006And007(tmpRoot);
    console.log("[verify] AEL-006 & AEL-007 PASS: deferred_busy(75), live verify, 4-piece rollback, frozen_bad_commit, auto Revert PR");
    await runAel008(tmpRoot);
    console.log("[verify] AEL-008 PASS: recurrence reopen, 3-attempt heterogeneous backoff, 3-tier leases + dead PID reclaim, North Star & ablation PR");
    await runP1DeployRegressions(tmpRoot);
    await runP1CycleAndMetabolismRegressions(tmpRoot);
    console.log("[verify] P1-REGRESSIONS PASS: all 9 P1 fixes + flow_control_capped candidate selection verified end-to-end");
    await runWp1AndWp2Regressions(tmpRoot);
    console.log("[verify] ALL repair-pr-deploy checks passed!");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

await main();
