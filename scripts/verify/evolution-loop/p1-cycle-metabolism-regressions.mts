import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runEvolutionCli, selectRepairCandidates } from "../../evolution-loop/cli.mts";
import { buildStableUpdateCommand, runDetachedDeployment } from "../../evolution-loop/deployer/index.mts";
import { syncLivingCorpus } from "../../evolution-loop/harvester/living-corpus.mts";
import {
  loadBetterSqlite3,
  openEvolutionLedger,
  resolveEvolutionRepoRoot,
} from "../../evolution-loop/ledger/store.mts";
import { runWeeklyAblation } from "../../evolution-loop/metabolism/ablation.mts";
import {
  computeNorthStarMetrics,
  evaluatePostDeployNorthStar,
} from "../../evolution-loop/metabolism/north-star.mts";
import {
  assertNoActiveScheduledRuns,
  DEFERRED_BUSY_EXIT_CODE,
} from "../../update/scheduled-task-guard.mjs";
import { createIsolatedGitRepos, gitSync, seedTestIssue } from "./fixtures.mts";
import { setupIsolatedStablePaths } from "./p1-deploy-regressions.mts";

const BASE_ISO = "2026-12-10T04:00:00.000Z";
const BASE_MS = Date.parse(BASE_ISO);

async function verifyP1Bug5CycleDailyAndEvaluateWriteback(tmpRoot: string): Promise<void> {
  const dir = path.join(tmpRoot, "p1-bug5-living-eval");
  const stateRoot = path.join(dir, "state");
  const evalHome = path.join(dir, "evals");
  const workspaceRoot = resolveEvolutionRepoRoot();
  const ledgerPath = path.join(stateRoot, "evolution-loop", "ledger.sqlite");
  const caseId = "LV-RQ-p1bug5test01";

  const ledger = openEvolutionLedger(ledgerPath, { repoRoot: workspaceRoot });
  try {
    syncLivingCorpus(
      ledger,
      [{
        caseId,
        suite: "runtime-quality",
        source: "quality-workflow:evidence",
        originKind: "prod_distribution_sample",
        oracleKind: "hard_runtime",
        isCoreAnchor: true,
        fingerprint: "qw-ev:b500000000000001",
        title: "Healthy runtime snapshot for P1 #5 verification",
        description: "Deterministic healthy runtime replay case",
        group: "p1_bug5_group",
        occurredAt: BASE_ISO,
        expectedHealthy: true,
        oracle: { requireHealthy: true, maxHttp5xx: 0 },
        snapshot: { isHealthy: true, http5xxCount: 0, status: "ok" },
      }],
      { evalHome, stateRoot, repoRoot: workspaceRoot, nowIso: BASE_ISO },
    );
    assert.equal(ledger.getLivingCase(caseId)?.consecutivePasses, 0);
  } finally {
    ledger.close();
  }

  const cycleRes = await runEvolutionCli([
    "cycle", "--state-root", stateRoot, "--eval-home", evalHome, "--repo-root", workspaceRoot, "--json",
  ]);
  const cycleEval = cycleRes.evaluate as { updatedCases: number; runIds: string[]; runs: Array<{ trialsPath: string | null }> };
  assert.equal(cycleEval.updatedCases, 1);
  assert.equal(cycleEval.runIds.length, 1);
  assert.ok(cycleEval.runs[0]?.trialsPath && fs.existsSync(cycleEval.runs[0].trialsPath));
  const cycleHuman = cycleRes.humanSummary as { headline: string; needsAttention: boolean; markdown: string };
  assert.ok(cycleHuman.markdown.startsWith("**结论**："));
  assert.equal(cycleHuman.needsAttention, false);
  assert.ok(cycleHuman.markdown.split("\n").length <= 10);

  const dailyRes = await runEvolutionCli([
    "daily", "--state-root", stateRoot, "--eval-home", evalHome, "--repo-root", workspaceRoot, "--json",
  ]);
  const dailyEval = dailyRes.evaluate as { updatedCases: number; runIds: string[] };
  assert.equal(dailyEval.updatedCases, 1);
  assert.equal(dailyEval.runIds.length, 1);
  const dailyHuman = dailyRes.humanSummary as { markdown: string };
  assert.ok(dailyHuman.markdown.startsWith("**结论**："));
  assert.ok(dailyHuman.markdown.includes("核心指标"));

  const evalRes = await runEvolutionCli([
    "evaluate", "--state-root", stateRoot, "--eval-home", evalHome, "--repo-root", workspaceRoot, "--json",
  ]);
  assert.equal(evalRes.updatedCases, 1);
  assert.equal((evalRes.runIds as string[]).length, 1);
  assert.ok((evalRes.humanSummary as { markdown: string }).markdown.startsWith("**结论**："));

  const verifyLedger = openEvolutionLedger(ledgerPath, { repoRoot: workspaceRoot });
  try {
    assert.equal(verifyLedger.getLivingCase(caseId)?.consecutivePasses, 3);
  } finally {
    verifyLedger.close();
  }
}

async function verifyP1Bug6And7AndWorker2Contract(tmpRoot: string): Promise<void> {
  const dir = path.join(tmpRoot, "p1-bug6-7-contract");
  const { bareDir, repoDir, initialSha } = createIsolatedGitRepos(dir);
  const paths = setupIsolatedStablePaths(dir, initialSha);
  const ledgerPath = path.join(paths.stateRoot, "evolution-loop", "ledger.sqlite");

  const schDbPath = path.join(paths.stateRoot, "scheduled-tasks", "scheduled-tasks.sqlite");
  fs.mkdirSync(path.dirname(schDbPath), { recursive: true });
  const Sqlite = loadBetterSqlite3();
  const schDb = new Sqlite(schDbPath);
  schDb.exec(
    "CREATE TABLE scheduled_runs (id TEXT PRIMARY KEY, status TEXT NOT NULL, owner_pid INTEGER, created_at TEXT, payload_json TEXT);",
  );
  schDb
    .prepare("INSERT INTO scheduled_runs VALUES (?, 'running', ?, ?, ?)")
    .run("run-self-sched-42", process.pid, BASE_ISO, JSON.stringify({ executionLease: { survivesRestart: 0 } }));
  schDb.close();

  await assert.rejects(
    () => assertNoActiveScheduledRuns(schDbPath, { waitDrainSeconds: 0 }),
    (err: { exitCode?: number }) => err.exitCode === DEFERRED_BUSY_EXIT_CODE,
  );

  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const healthy = false; // bad\n", "utf8");
  gitSync(repoDir, ["add", "-A"]);
  gitSync(repoDir, ["commit", "--no-verify", "-m", "feat: bad frozen commit"]);
  gitSync(repoDir, ["push", "origin", "main"]);
  const badSha = gitSync(repoDir, ["rev-parse", "HEAD"]);

  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const healthy = true; // fixed\n", "utf8");
  gitSync(repoDir, ["add", "-A"]);
  gitSync(repoDir, ["commit", "--no-verify", "-m", "fix: subsequent fix"]);
  gitSync(repoDir, ["push", "origin", "main"]);
  const fixSha = gitSync(repoDir, ["rev-parse", "HEAD"]);

  const ledger = openEvolutionLedger(ledgerPath, { repoRoot: repoDir });
  try {
    ledger.setDeployFreeze(badSha, "previous_boot_crash", null, BASE_ISO);
    const fixIssue = seedTestIssue(ledger, { fingerprint: "qw-ev:b700000000000001", nowIso: BASE_ISO });
    ledger.transitionIssue(fixIssue.fingerprint, "fixing");
    ledger.transitionIssue(fixIssue.fingerprint, "pr_open", { prNumber: 71 });
    ledger.transitionIssue(fixIssue.fingerprint, "merged", { mergeCommitSha: fixSha });
  } finally {
    ledger.close();
  }

  // Shared Worker 2 contract: deferred flow_control_capped selected iff open PR count < 3
  const w2Ledger = openEvolutionLedger(path.join(dir, "w2-state", "evolution-loop", "ledger.sqlite"), { repoRoot: repoDir });
  try {
    for (let k = 1; k <= 3; k += 1) {
      const openPr = seedTestIssue(w2Ledger, { fingerprint: `qw-ev:w2open000000000${k}`, nowIso: BASE_ISO });
      w2Ledger.transitionIssue(openPr.fingerprint, "fixing", { branchName: `evolve/runtime-quality/w2open00000${k}` });
      w2Ledger.transitionIssue(openPr.fingerprint, "pr_open", { prNumber: 700 + k });
    }
    const deferred = seedTestIssue(w2Ledger, { fingerprint: "qw-ev:w200000000000001", severity: "p1", nowIso: BASE_ISO });
    w2Ledger.transitionIssue(deferred.fingerprint, "fixing", {
      branchName: "evolve/runtime-quality/w20000000000",
      blockReason: "flow_control_capped",
      prNumber: null,
    });
    assert.equal(selectRepairCandidates(w2Ledger, 3, false).some((i) => i.fingerprint === deferred.fingerprint), false);
    w2Ledger.transitionIssue("qw-ev:w2open0000000001", "merged", { mergeCommitSha: fixSha });
    assert.ok(selectRepairCandidates(w2Ledger, 3, true).some((i) => i.fingerprint === deferred.fingerprint));
    assert.ok(selectRepairCandidates(w2Ledger, 3, false).some((i) => i.fingerprint === deferred.fingerprint));
  } finally {
    w2Ledger.close();
  }

  const prevEnv = process.env.RUNWEAVE_SCHEDULED_TASK_RUN_ID;
  process.env.RUNWEAVE_SCHEDULED_TASK_RUN_ID = "run-self-sched-42";
  try {
    const spec = buildStableUpdateCommand({
      configDir: paths.stateRoot,
      deployRepoDir: repoDir,
      appBackupPath: path.join(dir, "backup.app"),
    });
    const exIdx = spec.args.indexOf("--exclude-run-id");
    assert.ok(exIdx >= 0 && spec.args[exIdx + 1] === "run-self-sched-42");
    await assertNoActiveScheduledRuns(schDbPath, { excludeRunId: spec.args[exIdx + 1], waitDrainSeconds: 0 });

    let capturedTrigger: string | undefined;
    const liveCycle = await runEvolutionCli(
      ["cycle", "--state-root", paths.stateRoot, "--repo-root", repoDir, "--limit", "1", "--json"],
      {
        spawnDeployer: (opts) => {
          capturedTrigger = opts.triggerRunId;
          return { pid: 99999, detached: true, cliPath: "stub", triggerRunId: opts.triggerRunId ?? null, args: [] };
        },
      },
    );
    assert.ok(liveCycle.deploySpawned !== null, "cycle must NOT skip deploy when a newer fix is merged past frozenBadCommit");
    assert.equal(capturedTrigger, "run-self-sched-42");
    const liveHuman = liveCycle.humanSummary as { needsAttention: boolean; markdown: string };
    assert.equal(liveHuman.needsAttention, true, "frozenBadCommit must surface needsAttention=true in humanSummary");
    assert.ok(liveHuman.markdown.includes("需你关注"));
    assert.ok(liveHuman.markdown.includes("已触发本机 Stable 自动更新"));
  } finally {
    if (prevEnv === undefined) delete process.env.RUNWEAVE_SCHEDULED_TASK_RUN_ID;
    else process.env.RUNWEAVE_SCHEDULED_TASK_RUN_ID = prevEnv;
  }

  const deployLedger = openEvolutionLedger(ledgerPath, { repoRoot: repoDir });
  try {
    const depRes = await runDetachedDeployment(deployLedger, {
      repoRoot: repoDir, ...paths, remoteUrl: bareDir, skipInstall: true, nowIso: BASE_ISO,
      updateRunner: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
      healthProber: async ({ expectedRevision }) => ({
        ok: true, healthRevision: expectedRevision, sourceDirty: false, desktopWindowVisible: true, error: null,
      }),
    });
    assert.equal(depRes.status, "succeeded");
    assert.equal(depRes.targetCommitSha, fixSha);
    assert.equal(deployLedger.getDeployControl().frozenBadCommit, null);
    assert.equal(deployLedger.getIssue("qw-ev:b700000000000001")?.status, "deployed_observing");
  } finally {
    deployLedger.close();
  }
}

async function verifyP1Bug8And9AblationAndNorthStar(tmpRoot: string): Promise<void> {
  const ablDir = path.join(tmpRoot, "p1-bug8-ablation");
  const { repoDir } = createIsolatedGitRepos(ablDir);
  const stateRoot = path.join(ablDir, "state");
  const ledger = openEvolutionLedger(path.join(stateRoot, "evolution-loop", "ledger.sqlite"), { repoRoot: repoDir });
  try {
    const noHarness = await runWeeklyAblation(ledger, { repoRoot: repoDir, dryRun: false, limit: 1, nowIso: BASE_ISO });
    assert.equal(noHarness.runs.length, 1);
    assert.equal(noHarness.runs[0]?.decision, "skipped");
    assert.equal(noHarness.runs[0]?.baselinePassRate, 0);
    assert.equal(noHarness.runs[0]?.ablatedPassRate, 0);
    assert.equal(noHarness.runs[0]?.latencyDeltaMs, null);
    assert.ok(noHarness.runs[0]?.hypothesis.includes("no_eval_harness_configured"));

    const evalScript = `
      const fs = require("node:fs");
      const content = fs.readFileSync("plugins/toolkit/skills/demo/SKILL.md", "utf8");
      const passRate = content.includes("Obsolete soft reminder") ? 1 : 0.5;
      process.stdout.write(JSON.stringify({ passRate }) + "\\n");
    `;
    const realEval = await runWeeklyAblation(ledger, {
      repoRoot: repoDir,
      dryRun: false,
      limit: 1,
      candidates: [{ targetPath: "plugins/toolkit/skills/demo/SKILL.md", hypothesis: "test real ablation eval", suite: "skill-routing" }],
      evalCommand: [process.execPath, "-e", evalScript],
      nowIso: BASE_ISO,
    });
    assert.equal(realEval.runs.length, 1);
    assert.equal(realEval.runs[0]?.baselinePassRate, 1);
    assert.equal(realEval.runs[0]?.ablatedPassRate, 0.5);
    assert.equal(typeof realEval.runs[0]?.latencyDeltaMs, "number");
    assert.equal(realEval.runs[0]?.decision, "kept_scaffolding");

    // P1 #9: 2000 successes + 200 HTTP 500s in same 24h window -> exact 9.09% crashFailureRate + regression trigger.
    const evDbPath = path.join(stateRoot, "quality-workflow", "evidence.sqlite");
    fs.mkdirSync(path.dirname(evDbPath), { recursive: true });
    const Sqlite = loadBetterSqlite3();
    const evDb = new Sqlite(evDbPath);
    evDb.exec("CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, receivedAt TEXT NOT NULL, body TEXT NOT NULL);");
    const ins = evDb.prepare("INSERT INTO events(receivedAt, body) VALUES (?, ?)");
    evDb.transaction(() => {
      for (let i = 0; i < 2000; i += 1) {
        ins.run(new Date(BASE_MS - 3_600_000 + i * 100).toISOString(), JSON.stringify({ action: "api_call", stage: "completed", status: 200 }));
      }
      for (let i = 0; i < 200; i += 1) {
        ins.run(new Date(BASE_MS - 600_000 + i * 100).toISOString(), JSON.stringify({ action: "api_call", stage: "failed", status: 500 }));
      }
    })();
    evDb.close();

    const postMetrics = computeNorthStarMetrics(ledger, { stateRoot, nowIso: BASE_ISO });
    assert.equal(postMetrics.sampleCounts.totalRuns, 2200);
    assert.equal(postMetrics.sampleCounts.failedRuns, 200);
    assert.equal(postMetrics.crashFailureRate, 0.0909);

    // Replay the baseline from the same database, with all later failures retained.
    const deployedAt = new Date(BASE_MS - 1_800_000).toISOString();
    const preBaseline = computeNorthStarMetrics(ledger, { stateRoot, nowIso: deployedAt });
    assert.equal(preBaseline.sampleCounts.totalRuns, 2000);
    assert.equal(preBaseline.crashFailureRate, 0);
    ledger.createDeployment({
      id: "dep-p1-bug9", targetCommitSha: "abc123456789", updateMode: "runtime", prNumbers: [901],
      issueFingerprints: [], rollbackAnchor: {}, status: "succeeded", healthRevision: "abc123456789",
      rollbackReason: null, revertPrUrl: null, preMetrics: preBaseline, postMetrics: null,
      startedAt: deployedAt, finishedAt: deployedAt,
    });
    const nsRes = await evaluatePostDeployNorthStar(ledger, "dep-p1-bug9", { stateRoot, repoRoot: repoDir, nowIso: BASE_ISO });
    assert.equal(nsRes.regressed, true);
    assert.equal(nsRes.postMetrics.crashFailureRate, 0.0909);

    // A run already created but still in progress at deployment has no outcome yet.
    const scheduledRoot = path.join(ablDir, "scheduled-state");
    const scheduledDir = path.join(scheduledRoot, "scheduled-tasks");
    fs.mkdirSync(scheduledDir, { recursive: true });
    const scheduled = new Sqlite(path.join(scheduledDir, "scheduled-tasks.sqlite"));
    scheduled.exec("CREATE TABLE scheduled_runs (created_at TEXT, status TEXT, payload_json TEXT)");
    const run = scheduled.prepare("INSERT INTO scheduled_runs VALUES (?, 'failed', ?)");
    run.run(deployedAt, JSON.stringify({ finishedAt: BASE_ISO }));
    run.run(BASE_ISO, "{}");
    scheduled.close();
    assert.equal(computeNorthStarMetrics(ledger, { stateRoot: scheduledRoot, nowIso: deployedAt }).sampleCounts.totalRuns, 0);
    assert.equal(computeNorthStarMetrics(ledger, { stateRoot: scheduledRoot, nowIso: BASE_ISO }).sampleCounts.failedRuns, 2);

    // Older log readers stamped normal input stages with codes and reported sleep as a crash.
    const logs = new Sqlite(evDbPath);
    try {
      logs.exec("DELETE FROM events");
      const add = logs.prepare("INSERT INTO events(receivedAt, body) VALUES (?, ?)");
      const emit = (body: Record<string, unknown>) => add.run(BASE_ISO, JSON.stringify(body));
      emit({ action: "terminal_send", stage: "request_started", failureCode: "TERMINAL_INPUT_REQUESTED" });
      emit({ action: "terminal_send", stage: "confirmed", failureCode: "TERMINAL_INPUT_ACCEPTED" });
      emit({ action: "desktop_incident", stage: "failed", failureCode: "OBSERVER_GAP" });
      const probe = { client: "backend", sourceId: "backend-logs-a", action: "backend_incident",
        stage: "failed", failureCode: "BACKEND_EVENT_LOOP_STALLED", buildId: "build-1" };
      emit(probe);
      emit(probe);
      emit({ ...probe, buildId: "build-2" });
      emit({ ...probe, failureCode: "AGENT_MODEL_CATALOG_PROBE_FAILED" });
      emit({ ...probe, failureCode: "AGENT_MODEL_CATALOG_PROBE_FAILED" });
      const desktop = { ...probe, sourceId: "desktop-logs-a", action: "desktop_incident", failureCode: "RENDERER_SLOW_PROBE" };
      emit(desktop);
      emit(desktop);
      const normalized = computeNorthStarMetrics(ledger, { stateRoot, nowIso: BASE_ISO });
      assert.equal(normalized.sampleCounts.totalRuns, 6);
      assert.equal(normalized.sampleCounts.failedRuns, 4);
      assert.equal(normalized.sampleCounts.repeatedMonitorSamples, 3);
      for (let i = 0; i < 2; i++) {
        emit({ ...probe, status: 503 });
        emit({ ...desktop, failureCode: "RENDERER_GONE" });
        emit({ action: "terminal_send", stage: "failed", failureCode: "TERMINAL_INPUT_FAILED" });
      }
      const faults = computeNorthStarMetrics(ledger, { stateRoot, nowIso: BASE_ISO });
      assert.equal(faults.sampleCounts.totalRuns, 12);
      assert.equal(faults.sampleCounts.failedRuns, 10);
    } finally {
      logs.close();
    }
  } finally {
    ledger.close();
  }
}

async function verifyRound2P1DefaultWeeklyAblationWithLivingAnchor(tmpRoot: string): Promise<void> {
  const dir = path.join(tmpRoot, "r2-p1-default-weekly-ablation");
  const workspaceRoot = resolveEvolutionRepoRoot();
  const bareDir = path.join(dir, "remote.git");
  const hostRepo = path.join(dir, "repo");
  const stateRoot = path.join(dir, "state");
  const evalHome = path.join(dir, "evals");
  fs.mkdirSync(bareDir, { recursive: true });
  gitSync(bareDir, ["init", "--bare", "-b", "main"]);
  gitSync(dir, ["clone", "--no-hardlinks", workspaceRoot, hostRepo]);
  gitSync(hostRepo, ["remote", "set-url", "origin", bareDir]);
  gitSync(hostRepo, ["config", "user.email", "test@runweave.local"]);
  gitSync(hostRepo, ["config", "user.name", "Test User"]);
  gitSync(hostRepo, ["checkout", "-B", "main"]);

  // Overlay current working tree changes into the isolated clone; commit only when changes exist (clean checkout safe).
  const statusOut = gitSync(workspaceRoot, ["status", "--porcelain=v1", "-uall"]);
  for (const line of statusOut.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2);
    const rel = line.slice(3).trim();
    const src = path.join(workspaceRoot, rel);
    const dst = path.join(hostRepo, rel);
    if (code.includes("D")) {
      fs.rmSync(dst, { force: true, recursive: true });
    } else if (fs.existsSync(src) && fs.statSync(src).isFile()) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }
  const scaffoldingPath = path.join(hostRepo, "evals", "suites", "runtime-quality", "scaffolding-notes.md");
  fs.writeFileSync(
    scaffoldingPath,
    "# Runtime Quality Notes\n\n## Notes\n\nTemporary reminder scaffolding for ablation verification.\n",
    "utf8",
  );
  gitSync(hostRepo, ["add", "-A"]);
  if (gitSync(hostRepo, ["status", "--porcelain"]).trim().length > 0) {
    gitSync(hostRepo, ["commit", "--no-verify", "-m", "chore: snapshot workspace for ablation verification"]);
  }
  gitSync(hostRepo, ["push", "-u", "origin", "main"]);

  // Expose node_modules ONLY on hostRepo (untracked), NOT in any freshly created .worktree/evolve-abl-*.
  for (const rel of ["node_modules", path.join("backend", "node_modules")]) {
    const src = path.join(workspaceRoot, rel);
    const dst = path.join(hostRepo, rel);
    if (fs.existsSync(src) && !fs.existsSync(dst)) fs.symlinkSync(src, dst, "dir");
  }

  const ledgerPath = path.join(stateRoot, "evolution-loop", "ledger.sqlite");
  const ledger = openEvolutionLedger(ledgerPath, { repoRoot: hostRepo });
  const caseId = "LV-RQ-r2p1anchor01";
  try {
    syncLivingCorpus(
      ledger,
      [{
        caseId,
        suite: "runtime-quality",
        source: "quality-workflow:evidence",
        originKind: "seed_anchor",
        oracleKind: "hard_runtime",
        isCoreAnchor: true,
        fingerprint: "rq-ev:r2p1000000000001",
        title: "Healthy runtime-quality living anchor",
        description: "Passing runtime-quality living anchor case",
        group: "r2_p1_anchor_group",
        occurredAt: BASE_ISO,
        expectedHealthy: true,
        oracle: { requireHealthy: true, maxHttp5xx: 0 },
        snapshot: { isHealthy: true, http5xxCount: 0, status: "ok" },
      }],
      { evalHome, stateRoot, repoRoot: hostRepo, nowIso: BASE_ISO },
    );

    const result = await runWeeklyAblation(ledger, {
      repoRoot: hostRepo,
      evalHome,
      dryRun: false,
      limit: 1,
      skipFetch: true,
      candidates: [{
        targetPath: "evals/suites/runtime-quality/scaffolding-notes.md",
        hypothesis: "Remove soft-reminder scaffolding section in evals/suites/runtime-quality/scaffolding-notes.md",
        suite: "runtime-quality",
      }],
      prShipper: async () => ({ status: "opened", prUrl: "https://github.com/example/repo/pull/999" }),
      nowIso: BASE_ISO,
    });
    assert.equal(result.runs.length, 1);
    const run = result.runs[0]!;
    assert.notEqual(run.decision, "skipped", `default weekly ablation must not skip runnable living cases (got ${run.hypothesis})`);
    assert.notEqual(run.decision, "failed", `default weekly ablation must not fail (got ${run.hypothesis})`);
    assert.equal(run.baselinePassRate, 1);
    assert.equal(run.ablatedPassRate, 1);
    assert.equal(typeof run.latencyDeltaMs, "number");
    const runsDir = path.join(evalHome, "runs");
    const createdRuns = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter((n) => n.includes("runtime-quality")).sort() : [];
    assert.ok(createdRuns.length >= 2, `expected baseline + ablated eval runs, got ${createdRuns.length}`);
    // Verify BOTH baseline and ablated runs executed repo regression cases AND the living anchor (no regression skipping!).
    for (const runName of createdRuns.slice(-2)) {
      const trialsRaw = fs.readFileSync(path.join(runsDir, runName, "trials.jsonl"), "utf8");
      const caseIds = new Set(
        trialsRaw.split(/\r?\n/).filter(Boolean).map((l) => (JSON.parse(l) as { caseId?: string }).caseId),
      );
      assert.ok(caseIds.has(caseId), `run ${runName} must include living anchor ${caseId}`);
      assert.ok(caseIds.has("rq-health-watchdog-clean"), `run ${runName} must include repo regression cases`);
      assert.ok(caseIds.size >= 5, `run ${runName} must include all 4 repo cases + 1 living anchor (got ${caseIds.size})`);
    }
  } finally {
    ledger.close();
  }
}

export async function runP1CycleAndMetabolismRegressions(tmpRoot: string): Promise<void> {
  await verifyP1Bug5CycleDailyAndEvaluateWriteback(tmpRoot);
  await verifyP1Bug6And7AndWorker2Contract(tmpRoot);
  await verifyP1Bug8And9AblationAndNorthStar(tmpRoot);
  await verifyRound2P1DefaultWeeklyAblationWithLivingAnchor(tmpRoot);
}
