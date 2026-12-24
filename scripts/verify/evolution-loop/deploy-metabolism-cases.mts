import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { runDetachedDeployment } from "../../evolution-loop/deployer/index.mts";
import { verifyDeployedObservingIssues } from "../../evolution-loop/deployer/live-verifier.mts";
import { loadBetterSqlite3, openEvolutionLedger } from "../../evolution-loop/ledger/store.mts";
import { runWeeklyAblation } from "../../evolution-loop/metabolism/ablation.mts";
import { computeNorthStarMetrics, evaluatePostDeployNorthStar } from "../../evolution-loop/metabolism/north-star.mts";
import { shipRevertPr } from "../../evolution-loop/repair/pr-shipper.mts";
import { runRepairForIssue } from "../../evolution-loop/repair/worker.mts";
import { rollbackStableRelease } from "../../update/rollback-stable.mjs";
import { DEFERRED_BUSY_EXIT_CODE } from "../../update/scheduled-task-guard.mjs";
import { createFakeGhServer, createIsolatedGitRepos, gitSync, seedTestIssue } from "./fixtures.mts";

const BASE_ISO = "2026-12-10T04:00:00.000Z";
const BASE_MS = Date.parse(BASE_ISO);

export async function runAel006And007(tmpRoot: string): Promise<void> {
  const caseDir = path.join(tmpRoot, "ael006_007");
  const { bareDir, repoDir, initialSha } = createIsolatedGitRepos(caseDir);
  const stateRoot = path.join(caseDir, "state");
  const runtimeHome = path.join(caseDir, "runtime");
  const appPath = path.join(caseDir, "Applications", "Runweave.app");
  const appServerHome = path.join(stateRoot, "app-server");
  const updateStatePath = path.join(caseDir, "RunweaveLocalUpdate", "state.json");
  const desktopVerificationPath = path.join(path.dirname(updateStatePath), "desktop-verification.json");

  fs.mkdirSync(path.join(runtimeHome, "releases", "rt-good"), { recursive: true });
  fs.writeFileSync(path.join(runtimeHome, "current.json"), JSON.stringify({ releaseId: "rt-good" }), "utf8");
  fs.mkdirSync(path.join(appPath, "Contents"), { recursive: true });
  fs.writeFileSync(path.join(appPath, "Contents", "marker.txt"), "good-v1", "utf8");
  fs.mkdirSync(path.join(appServerHome, "runtime"), { recursive: true });
  fs.writeFileSync(path.join(appServerHome, "runtime", "current.json"), JSON.stringify({ releaseId: "as-good" }), "utf8");
  fs.mkdirSync(path.dirname(updateStatePath), { recursive: true });
  fs.writeFileSync(updateStatePath, JSON.stringify({ gitHead: initialSha, mode: "app" }), "utf8");

  const ledger = openEvolutionLedger(path.join(stateRoot, "evolution-loop", "ledger.sqlite"), { repoRoot: repoDir });
  const gh = createFakeGhServer(bareDir, caseDir);

  try {
    fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const healthy = true;\n", "utf8");
    gitSync(repoDir, ["add", "-A"]);
    gitSync(repoDir, ["commit", "--no-verify", "-m", "fix: good commit"]);
    gitSync(repoDir, ["push", "origin", "main"]);
    const goodSha = gitSync(repoDir, ["rev-parse", "HEAD"]);

    const okIssue = seedTestIssue(ledger, { fingerprint: "qw-ev:6666000011112222", nowIso: BASE_ISO });
    ledger.transitionIssue(okIssue.fingerprint, "fixing");
    ledger.transitionIssue(okIssue.fingerprint, "pr_open", { prNumber: 601, prUrl: "https://github.com/example/r/pull/601" });
    ledger.transitionIssue(okIssue.fingerprint, "merged", { mergeCommitSha: goodSha });

    // AEL-006a: Exit code 75 (DEFERRED_BUSY_EXIT_CODE) -> deferred_busy & rolls issues deploying -> merged.
    let capturedArgs: string[] = [];
    let capturedEnv: NodeJS.ProcessEnv = {};
    const deferred = await runDetachedDeployment(ledger, {
      repoRoot: repoDir, stateRoot, remoteUrl: bareDir, runtimeHome, appPath, appServerHome, updateStatePath,
      triggerRunId: "run-self-123", skipInstall: true, nowIso: BASE_ISO,
      updateRunner: async (spec) => {
        capturedArgs = spec.args;
        capturedEnv = spec.env;
        return { exitCode: DEFERRED_BUSY_EXIT_CODE, stdout: "", stderr: "deferred busy" };
      },
    });
    assert.equal(deferred.status, "deferred_busy");
    assert.ok(capturedArgs.includes("--exclude-run-id") && capturedArgs.includes("run-self-123"));
    assert.equal(capturedEnv.RUNWEAVE_UPDATE_TARGET, "stable");
    assert.equal(capturedEnv.RUNWEAVE_DEV_SESSION_ID, undefined);
    assert.equal(ledger.getIssue(okIssue.fingerprint)?.status, "merged");

    // AEL-006b: Deployment succeeds + health probe passes -> deployed_observing -> 5 healthy signals -> verified.
    fs.writeFileSync(desktopVerificationPath, JSON.stringify({ window: { visible: true } }), "utf8");
    const deployed = await runDetachedDeployment(ledger, {
      repoRoot: repoDir, stateRoot, remoteUrl: bareDir, runtimeHome, appPath, appServerHome, updateStatePath,
      triggerRunId: "run-self-124", skipInstall: true, nowIso: BASE_ISO,
      updateRunner: async () => ({ exitCode: 0, stdout: "updated", stderr: "" }),
      healthProber: async ({ expectedRevision }) => ({
        ok: true, healthRevision: expectedRevision, sourceDirty: false, desktopWindowVisible: true, error: null,
      }),
    });
    assert.equal(deployed.status, "succeeded");
    assert.equal(ledger.getIssue(okIssue.fingerprint)?.status, "deployed_observing");

    const healthySignals = Array.from({ length: 5 }, (_, idx) => ({
      id: `ok-sig-${idx}`, source: "quality-workflow:evidence", suite: "runtime-quality" as const,
      fingerprint: okIssue.fingerprint, severity: "info" as const, isHealthy: true,
      sourceRevision: goodSha, occurredAt: new Date(BASE_MS + (idx + 1) * 60_000).toISOString(),
      payloadRef: null, metadata: {},
    }));
    ledger.upsertSignals(healthySignals);
    const liveRes = await verifyDeployedObservingIssues(ledger, {
      nowIso: new Date(BASE_MS + 10 * 60_000).toISOString(),
      healthFetcher: async () => ({ status: "ok", sourceRevision: goodSha, sourceDirty: false }),
    });
    assert.deepEqual(liveRes.verified, [okIssue.fingerprint]);
    assert.equal(ledger.getIssue(okIssue.fingerprint)?.status, "verified");

    // AEL-007: Bad commit fails probe -> 4-piece rollback -> frozen_bad_commit -> Revert PR (blocked then merged).
    fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const healthy = false; // boot crash\n", "utf8");
    gitSync(repoDir, ["add", "-A"]);
    gitSync(repoDir, ["commit", "--no-verify", "-m", "feat: bad boot crash commit"]);
    gitSync(repoDir, ["push", "origin", "main"]);
    const badSha = gitSync(repoDir, ["rev-parse", "HEAD"]);

    const badIssue = seedTestIssue(ledger, { fingerprint: "qw-ev:7777000011112222", nowIso: BASE_ISO });
    ledger.transitionIssue(badIssue.fingerprint, "fixing");
    ledger.transitionIssue(badIssue.fingerprint, "pr_open", { prNumber: 701, prUrl: "https://github.com/example/r/pull/701" });
    ledger.transitionIssue(badIssue.fingerprint, "merged", { mergeCommitSha: badSha });

    gh.setBranchScenario(`evolve/revert-${badSha.slice(0, 8)}`, [
      { mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED", checks: [{ name: "ci", state: "SUCCESS", bucket: "pass" }] },
    ]);
    const healthServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", sourceRevision: initialSha, sourceDirty: false }));
    });
    await new Promise<void>((resolve) => healthServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = healthServer.address();
    const rollbackHealthUrl =
      addr && typeof addr === "object" ? `http://127.0.0.1:${addr.port}/health` : "http://127.0.0.1:5001/health";

    let rolledBack;
    try {
      rolledBack = await runDetachedDeployment(ledger, {
        repoRoot: repoDir, stateRoot, remoteUrl: bareDir, runtimeHome, appPath, appServerHome, updateStatePath,
        updateMode: "app", skipInstall: true, nowIso: BASE_ISO, ghRunner: gh.ghRunner,
        updateRunner: async (spec) => {
          const backupPath = spec.args[spec.args.indexOf("--app-backup-path") + 1]!;
          fs.cpSync(appPath, backupPath, { recursive: true });
          fs.writeFileSync(path.join(appPath, "Contents", "marker.txt"), "broken-v2", "utf8");
          fs.writeFileSync(path.join(runtimeHome, "current.json"), JSON.stringify({ releaseId: "rt-bad" }), "utf8");
          fs.writeFileSync(path.join(appServerHome, "runtime", "current.json"), JSON.stringify({ releaseId: "as-bad" }), "utf8");
          fs.writeFileSync(updateStatePath, JSON.stringify({ gitHead: badSha, mode: "app" }), "utf8");
          return { exitCode: 0, stdout: "installed broken build", stderr: "" };
        },
        healthProber: async () => ({
          ok: false, healthRevision: null, sourceDirty: null, desktopWindowVisible: false, error: "ECONNREFUSED",
        }),
        rollbackRunner: async (anchor) =>
          (await rollbackStableRelease(anchor, {
            skipRestart: true,
            healthUrl: rollbackHealthUrl,
            healthTimeoutMs: 2_000,
            healthPollIntervalMs: 50,
          })) as Record<string, unknown>,
      });
    } finally {
      await new Promise<void>((resolve) => healthServer.close(() => resolve()));
    }

    assert.equal(rolledBack.status, "rolled_back");
    assert.equal(rolledBack.bootCrashIssue.priorityScore, 1000);
    assert.equal(rolledBack.revertResult.status, "blocked_external_protection");
    assert.equal(fs.readFileSync(path.join(appPath, "Contents", "marker.txt"), "utf8"), "good-v1");
    assert.equal(JSON.parse(fs.readFileSync(path.join(runtimeHome, "current.json"), "utf8")).releaseId, "rt-good");
    assert.equal(JSON.parse(fs.readFileSync(path.join(appServerHome, "runtime", "current.json"), "utf8")).releaseId, "as-good");
    assert.equal(JSON.parse(fs.readFileSync(updateStatePath, "utf8")).gitHead, initialSha);
    assert.equal(ledger.getIssue(badIssue.fingerprint)?.status, "rollback_triggered");
    assert.equal(ledger.getDeployControl().frozenBadCommit, badSha);
    assert.ok(ledger.getDeployControl().revertPrUrl);

    const frozenRes = await runDetachedDeployment(ledger, {
      repoRoot: repoDir, stateRoot, remoteUrl: bareDir, runtimeHome, appPath, appServerHome, updateStatePath, skipInstall: true, nowIso: BASE_ISO,
    });
    assert.equal(frozenRes.status, "frozen_bad_commit");

    gh.setBranchScenario(`evolve/revert-${badSha.slice(0, 8)}`, [
      { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null, checks: [{ name: "ci", state: "SUCCESS", bucket: "pass" }] },
    ]);
    const revertMerged = await shipRevertPr(ledger, [badSha], "boot crash revert", {
      repoRoot: repoDir, ghRunner: gh.ghRunner, pollIntervalMs: 0, maxPollRounds: 3,
    });
    assert.equal(revertMerged.status, "merged");
    assert.equal(ledger.getDeployControl().frozenBadCommit, null);
    assert.equal(ledger.getIssue(badIssue.fingerprint)?.status, "detected");
  } finally {
    ledger.close();
  }
}

export async function runAel008(tmpRoot: string): Promise<void> {
  const caseDir = path.join(tmpRoot, "ael008");
  const { bareDir, repoDir, initialSha } = createIsolatedGitRepos(caseDir);
  const stateRoot = path.join(caseDir, "state");
  const ledgerPath = path.join(stateRoot, "evolution-loop", "ledger.sqlite");
  const ledger = openEvolutionLedger(ledgerPath, { repoRoot: repoDir });
  const gh = createFakeGhServer(bareDir, caseDir);

  try {
    // 1. Post-deploy recurrence -> reopened_regression (+200 priority, cleared PR/deploy fields).
    const obs = seedTestIssue(ledger, { fingerprint: "qw-ev:8888000011110001", nowIso: BASE_ISO });
    const startPriority = obs.priorityScore;
    ledger.transitionIssue(obs.fingerprint, "fixing", { branchName: "evolve/runtime-quality/888800001111" });
    ledger.transitionIssue(obs.fingerprint, "pr_open", { prNumber: 801, prUrl: "https://github.com/example/r/pull/801" });
    ledger.transitionIssue(obs.fingerprint, "merged", { mergeCommitSha: initialSha });
    ledger.transitionIssue(obs.fingerprint, "deploying", { deploymentId: "dep-801" });
    ledger.transitionIssue(obs.fingerprint, "deployed_observing", { deployedRevision: initialSha, deployedAt: BASE_ISO });

    ledger.upsertSignals([{
      id: "recur-1", source: "quality-workflow:evidence", suite: "runtime-quality",
      fingerprint: obs.fingerprint, severity: "p1", isHealthy: false, sourceRevision: initialSha,
      occurredAt: new Date(BASE_MS + 120_000).toISOString(), payloadRef: null, metadata: {},
    }]);
    // With only ledger signals, the later recurrence must stay out of the baseline.
    assert.equal(computeNorthStarMetrics(ledger, { stateRoot, nowIso: BASE_ISO }).sampleCounts.failedRuns, 1);
    const obsCheck = await verifyDeployedObservingIssues(ledger, {
      nowIso: new Date(BASE_MS + 180_000).toISOString(),
      healthFetcher: async () => ({ status: "ok", sourceRevision: initialSha, sourceDirty: false }),
    });
    assert.deepEqual(obsCheck.reopened, [obs.fingerprint]);
    const reopened = ledger.getIssue(obs.fingerprint)!;
    assert.equal(reopened.status, "reopened_regression");
    assert.equal(reopened.priorityScore, startPriority + 200);
    assert.equal(reopened.prNumber, null);
    assert.equal(reopened.deploymentId, null);

    // 2. Issue B fails 3 attempts (heterogeneous escalation) -> cooled_down; next picks & repairs Issue C!
    const issueB = seedTestIssue(ledger, { fingerprint: "qw-ev:bbbb000000000002", severity: "p0", nowIso: BASE_ISO });
    const issueC = seedTestIssue(ledger, { fingerprint: "qw-ev:cccc000000000003", severity: "p1", nowIso: BASE_ISO });
    const seenProviders: string[] = [];
    const resB = await runRepairForIssue(ledger, issueB, {
      repoRoot: repoDir, prepareDeps: false, nowIso: BASE_ISO,
      agentExecutor: async (ctx) => {
        seenProviders.push(ctx.provider);
        return { ok: false, error: `intentional failure attempt ${ctx.attempt}` };
      },
      runChecks: async () => ({ ok: true }),
      skipEval: true,
    });
    assert.equal(resB.status, "cooled_down");
    assert.equal(resB.attemptCount, 3);
    assert.deepEqual(seenProviders, ["codex", "agy", "agy"]);

    const nextActionable = ledger.listIssues({ status: ["detected", "case_ready"] });
    assert.equal(nextActionable[0]?.fingerprint, issueC.fingerprint);
    const resC = await runRepairForIssue(ledger, issueC, {
      repoRoot: repoDir, prepareDeps: false, nowIso: BASE_ISO,
      agentExecutor: async (ctx) => {
        fs.writeFileSync(path.join(ctx.worktreeDir, "src", "fix-c.ts"), "export const fixedC = true;\n", "utf8");
        return { ok: true };
      },
      runChecks: async () => ({ ok: true }),
      skipEval: true,
    });
    assert.equal(resC.status, "ready_for_pr");

    const futureIso = new Date(BASE_MS + 25 * 60 * 60 * 1000).toISOString();
    const woken = ledger.wakeExpiredCooldowns(futureIso);
    assert.ok(woken.some((w) => w.fingerprint === issueB.fingerprint && w.status === "detected" && w.attemptCount === 0));

    // 3. 3-tier leases: mutual exclusion + real dead PID auto-reclaim even with non-expired TTL.
    for (const key of ["cycle:global", `repair:${issueC.fingerprint}`, "deploy:stable"]) {
      const l1 = ledger.acquireLease(key, 180, BASE_ISO);
      assert.equal(l1.acquired, true);
      assert.equal(ledger.acquireLease(key, 180, BASE_ISO).acquired, false);
      if (l1.acquired) assert.equal(ledger.releaseLease(key, l1.ownerToken), true);
    }
    const deadChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const deadPid = deadChild.pid ?? 999999;
    const Sqlite = loadBetterSqlite3();
    const rawDb = new Sqlite(ledgerPath);
    rawDb.prepare("INSERT OR REPLACE INTO leases VALUES ('cycle:global', ?, 'dead-tok', ?, ?, ?)").run(
      deadPid, BASE_ISO, BASE_ISO, new Date(BASE_MS + 3600_000).toISOString(),
    );
    rawDb.close();
    const reclaimed = ledger.acquireLease("cycle:global", 180, BASE_ISO);
    assert.equal(reclaimed.acquired, true, "Dead PID lease must be auto-reclaimed even before TTL expires");
    if (reclaimed.acquired) ledger.releaseLease("cycle:global", reclaimed.ownerToken);

    // 4. North Star regression detection + Weekly ablation real PR ship + logging.
    // Expiring 50 fast samples raises the rolling P95 even though both new recoveries are faster.
    const qualityDir = path.join(stateRoot, "quality-workflow");
    fs.mkdirSync(qualityDir, { recursive: true });
    const evidence = new Sqlite(path.join(qualityDir, "evidence.sqlite"));
    const perf = new Sqlite(path.join(qualityDir, "perf-telemetry.sqlite"));
    const iso = (minutes: number) => new Date(BASE_MS + minutes * 60_000).toISOString();
    evidence.exec("CREATE TABLE operation_durations (client TEXT, action TEXT, elapsedMs INTEGER, at TEXT); CREATE TABLE events (receivedAt TEXT, body TEXT)");
    perf.exec("CREATE TABLE perf_records (client TEXT, kind TEXT, at TEXT, body TEXT)");
    const recover = evidence.prepare("INSERT INTO operation_durations VALUES ('desktop', 'connection_recover', ?, ?)");
    const paint = perf.prepare("INSERT INTO perf_records VALUES ('desktop', 'terminal_output_paint', ?, ?)");
    for (let i = 0; i < 50; i++) paint.run(iso(-1410), '{"paintMs":10}');
    for (const ms of [...Array(75).fill(100), 510, 677, 807, 1000, 1000, 1000, 1000]) recover.run(ms, iso(-60));
    const pre = computeNorthStarMetrics(ledger, { stateRoot, nowIso: BASE_ISO });
    assert.equal(pre.coreInteractionP95Ms, 510);
    assert.equal(pre.sampleCounts.perfSamples, 132);
    ledger.createDeployment({
      id: "dep-ns-1", targetCommitSha: initialSha, updateMode: "runtime", prNumbers: [888],
      issueFingerprints: [], rollbackAnchor: {}, status: "succeeded", healthRevision: initialSha,
      rollbackReason: null, revertPrUrl: null, preMetrics: pre, postMetrics: null, startedAt: BASE_ISO, finishedAt: iso(1),
    });
    const evaluate = (minutes: number) => evaluatePostDeployNorthStar(ledger, "dep-ns-1", {
      stateRoot, repoRoot: repoDir, nowIso: iso(minutes),
    });
    paint.run(iso(61), '{"paintMs":900}');
    evidence.prepare("INSERT INTO events VALUES (?, ?)").run(iso(61), '{"status":500}');
    perf.close();
    const quiet = await evaluate(31);
    assert.equal(quiet.postMetrics.postDeployInteraction?.p95Ms, null);
    assert.equal(quiet.regressed, false);
    recover.run(413, iso(32));
    recover.run(239, iso(40));
    const drift = await evaluate(60);
    assert.equal(drift.postMetrics.coreInteractionP95Ms, 807);
    assert.equal(drift.postMetrics.sampleCounts.perfSamples, 84);
    assert.equal(drift.regressed, false);
    assert.equal(drift.regressionIssue, null);
    assert.equal(drift.postMetrics.postDeployInteraction?.p95Ms, 413);
    assert.equal(drift.postMetrics.postDeployInteraction?.sampleCount, 2);
    // More recoveries alone can exceed the pooled baseline (510ms) without
    // exceeding the baseline for desktop recovery (807ms).
    recover.run(807, iso(60));
    const mix = await evaluate(60);
    assert.equal(mix.postMetrics.coreInteractionP95Ms, 807);
    assert.equal(mix.postMetrics.postDeployInteraction?.p95Ms, 807);
    assert.equal(mix.regressionIssue, null);
    evidence.close();
    const nsEval = await evaluate(62);
    assert.equal(nsEval.postMetrics.postDeployInteraction?.p95Ms, 900);
    assert.equal(nsEval.regressed, true);
    assert.equal(nsEval.reasons.length, 2);
    assert.ok(nsEval.regressionIssue?.fingerprint.startsWith("north_star_regression:"));

    // Same action, different clients. Only the share of slower iOS recoveries grows.
    const durations = new Sqlite(path.join(qualityDir, "evidence.sqlite"));
    const insert = durations.prepare("INSERT INTO operation_durations VALUES (?, 'connection_recover', ?, ?)");
    const addMix = (minute: number, iosCount: number) => {
      for (let i = 0; i < 100; i++) {
        if (i < iosCount) insert.run("ios", 351, iso(minute));
        else insert.run("desktop", 133, iso(minute));
      }
    };
    addMix(1500, 4);
    addMix(2941, 15);
    const baseline = computeNorthStarMetrics(ledger, { stateRoot, nowIso: iso(1510) });
    assert.equal(baseline.coreInteractionP95Ms, 133);
    ledger.createDeployment({
      ...ledger.getDeployment("dep-ns-1")!, id: "dep-mix", preMetrics: baseline, postMetrics: null,
      startedAt: iso(1510), finishedAt: iso(1511),
    });
    const checkMix = () => evaluatePostDeployNorthStar(ledger, "dep-mix", { stateRoot, nowIso: iso(2942) });
    const mixed = await checkMix();
    assert.equal(mixed.postMetrics.coreInteractionP95Ms, 351);
    assert.equal(mixed.postMetrics.postDeployInteraction?.p95Ms, 351);
    assert.equal(mixed.regressed, false);
    ledger.updateDeployment("dep-mix", { preMetrics: { ...baseline, coreInteractionP95ByGroup: undefined } });
    assert.equal((await checkMix()).regressed, false, "replay legacy snapshot");
    // A different revision raises the iOS P95 without implicating this deployment.
    // The same delay on the target must count.
    durations.exec("ALTER TABLE operation_durations ADD COLUMN sourceRevision TEXT");
    const slow = durations.prepare("INSERT INTO operation_durations VALUES ('ios', 'connection_recover', 460, ?, ?)");
    slow.run(iso(2942), "f".repeat(40));
    const other = await checkMix();
    assert.equal(other.postMetrics.coreInteractionP95Ms, 351);
    assert.equal(other.postMetrics.postDeployInteraction?.p95ByGroup?.["durations:ios:connection_recover"], 460);
    assert.equal(other.postMetrics.postDeployInteraction?.revisionCompatible?.p95ByGroup?.["durations:ios:connection_recover"], 351);
    assert.equal(other.regressed, false, "another revision cannot trigger a deployment regression");
    slow.run(iso(2942), initialSha.slice(0, 12));
    durations.close();
    const slowdown = await checkMix();
    assert.equal(slowdown.postMetrics.postDeployInteraction?.p95ByGroup?.["durations:ios:connection_recover"], 460);
    assert.match(slowdown.reasons[0]!, /coreInteractionP95Ms regressed/);

    // With 19 paints and one recovery, counting its final stage again moves
    // nearest-rank P95 from the slowest paint to the recovery stage.
    const operations = new Sqlite(path.join(qualityDir, "evidence.sqlite"));
    operations.exec("ALTER TABLE operation_durations ADD COLUMN opKey TEXT");
    const stages = new Sqlite(path.join(qualityDir, "perf-telemetry.sqlite"));
    stages.exec("ALTER TABLE perf_records ADD COLUMN sourceRevision TEXT");
    const addWindow = (minute: number, elapsed: number) => {
      const addPaint = stages.prepare("INSERT INTO perf_records VALUES ('desktop', 'terminal_output_paint', ?, ?, ?)");
      for (let i = 0; i < 19; i++) addPaint.run(iso(minute), '{"paintMs":20}', initialSha);
      operations.prepare("INSERT INTO operation_durations VALUES ('desktop', 'connection_recover', ?, ?, ?, ?)")
        .run(elapsed, iso(minute), initialSha, `events|launch|connection_recover|${minute}`);
    };
    addWindow(4500, 753);
    addWindow(5941, 1255);
    const stage = stages.prepare("INSERT INTO perf_records VALUES ('desktop', 'connection_recover_stages', ?, ?, ?)");
    stage.run(iso(5941), '{"launchId":"launch","operationId":"5941","recoveryMs":183}', initialSha);
    ledger.createDeployment({
      ...ledger.getDeployment("dep-ns-1")!, id: "dep-paired", startedAt: iso(5939), finishedAt: iso(5940),
      preMetrics: computeNorthStarMetrics(ledger, { stateRoot, nowIso: iso(5939) }), postMetrics: null,
    });
    const checkPaired = () => evaluatePostDeployNorthStar(ledger, "dep-paired", { stateRoot, nowIso: iso(5942) });
    const paired = await checkPaired();
    assert.equal(paired.regressed, false);
    assert.equal(paired.postMetrics.coreInteractionP95Ms, 20);
    assert.equal(paired.postMetrics.postDeployInteraction?.sampleCount, 20);
    assert.equal(paired.postMetrics.coreInteractionP95ByGroup?.["durations:desktop:connection_recover"], 1255);
    // A stage from a different launch still represents a separate interaction.
    stage.run(iso(5941), '{"launchId":"other","operationId":"5941","recoveryMs":183}', initialSha);
    const distinct = await checkPaired();
    assert.equal(distinct.postMetrics.coreInteractionP95Ms, 183);
    assert.equal(distinct.regressed, true);

    // Two terminals reconnect together. Keep both durations in the trend,
    // but check whether one shared outage alone pushed recovery above 5%.
    addWindow(7500, 2902);
    stages.close();
    const finish = (offset: number) => new Date(Date.parse(iso(7500)) + offset).toISOString();
    const reconnect = operations.prepare("INSERT INTO operation_durations VALUES ('desktop', 'connection_recover', ?, ?, ?, ?)");
    reconnect.run(2926, finish(25), initialSha, "events|launch|connection_recover|second");
    ledger.createDeployment({
      ...ledger.getDeployment("dep-paired")!, id: "dep-concurrent", startedAt: iso(7498), finishedAt: iso(7499), postMetrics: null,
    });
    const checkConcurrent = () => evaluatePostDeployNorthStar(ledger, "dep-concurrent", { stateRoot, nowIso: iso(7501) });
    const concurrent = await checkConcurrent();
    assert.equal(concurrent.postMetrics.coreInteractionP95Ms, 2902);
    assert.equal(concurrent.postMetrics.postDeployInteraction?.sampleCount, 21);
    assert.equal(concurrent.regressed, false);
    assert.deepEqual(concurrent.postMetrics.postDeployInteraction?.byRecoveryBatch, { sampleCount: 20, p95Ms: 20 });
    // A different launch is independent even at the same time. The slower
    // member of the first batch must still determine the adjusted P95.
    reconnect.run(3000, finish(10), initialSha, "events|other|connection_recover|third");
    const independent = await checkConcurrent();
    assert.equal(independent.postMetrics.postDeployInteraction?.byRecoveryBatch?.p95Ms, 2926);
    assert.equal(independent.regressed, true);
    // Starting after the first completion makes this a new batch even
    // though it overlaps the second terminal's last 15ms.
    reconnect.run(3000, finish(3010), initialSha, "events|launch|connection_recover|retry");
    operations.close();
    const retry = await checkConcurrent();
    assert.deepEqual(retry.postMetrics.postDeployInteraction?.byRecoveryBatch, { sampleCount: 22, p95Ms: 3000 });

    const abl = await runWeeklyAblation(ledger, {
      repoRoot: repoDir,
      limit: 1,
      dryRun: false,
      ghRunner: gh.ghRunner,
      nowIso: BASE_ISO,
      evaluator: async () => ({
        baselinePassRate: 0.95,
        ablatedPassRate: 0.96,
        latencyDeltaMs: -15,
        regressionDegraded: false,
        coreAnchorDegraded: false,
      }),
    });
    assert.equal(abl.runs.length, 1);
    assert.equal(abl.runs[0]?.decision, "pr_merged");
    assert.ok(abl.runs[0]?.prUrl);
    assert.equal(ledger.listAblationRuns(10).length, 1);
  } finally {
    ledger.close();
  }
}
