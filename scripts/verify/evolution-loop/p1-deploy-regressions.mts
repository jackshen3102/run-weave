import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { runDetachedDeployment } from "../../evolution-loop/deployer/index.mts";
import { verifyDeployedObservingIssues } from "../../evolution-loop/deployer/live-verifier.mts";
import { openEvolutionLedger } from "../../evolution-loop/ledger/store.mts";
import { rollbackStableRelease } from "../../update/rollback-stable.mjs";
import { createFakeGhServer, createIsolatedGitRepos, gitSync, seedTestIssue } from "./fixtures.mts";

const BASE_ISO = "2026-12-10T04:00:00.000Z";
const BASE_MS = Date.parse(BASE_ISO);

export async function withHttpHealthServer(
  handler: http.RequestListener,
  fn: (healthUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const url = addr && typeof addr === "object" ? `http://127.0.0.1:${addr.port}/health` : "";
  try {
    await fn(url);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export function setupIsolatedStablePaths(baseDir: string, initialSha: string) {
  const stateRoot = path.join(baseDir, "state");
  const runtimeHome = path.join(baseDir, "runtime");
  const appPath = path.join(baseDir, "Applications", "Runweave.app");
  const appServerHome = path.join(stateRoot, "app-server");
  const updateStatePath = path.join(baseDir, "RunweaveLocalUpdate", "state.json");
  fs.mkdirSync(path.join(runtimeHome, "releases", "rt-good"), { recursive: true });
  fs.writeFileSync(path.join(runtimeHome, "current.json"), JSON.stringify({ releaseId: "rt-good" }), "utf8");
  fs.mkdirSync(path.join(appPath, "Contents"), { recursive: true });
  fs.writeFileSync(path.join(appPath, "Contents", "marker.txt"), "good-v1", "utf8");
  fs.mkdirSync(path.join(appServerHome, "runtime"), { recursive: true });
  fs.writeFileSync(path.join(appServerHome, "runtime", "current.json"), JSON.stringify({ releaseId: "as-good" }), "utf8");
  fs.mkdirSync(path.dirname(updateStatePath), { recursive: true });
  fs.writeFileSync(updateStatePath, JSON.stringify({ gitHead: initialSha, mode: "runtime" }), "utf8");
  return { stateRoot, runtimeHome, appPath, appServerHome, updateStatePath };
}

async function verifyP1Bug1MultiCommitBatchRevert(tmpRoot: string): Promise<void> {
  const dir = path.join(tmpRoot, "p1-bug1-batch-revert");
  const { bareDir, repoDir } = createIsolatedGitRepos(dir);
  fs.writeFileSync(path.join(repoDir, "boot.mjs"), "process.exit(0);\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Baseline\n", "utf8");
  gitSync(repoDir, ["add", "-A"]);
  gitSync(repoDir, ["commit", "--no-verify", "-m", "chore: add boot script and readme"]);
  gitSync(repoDir, ["push", "origin", "main"]);
  const goodBaseSha = gitSync(repoDir, ["rev-parse", "HEAD"]);

  // Commit 1 breaks boot (exit 1); Commit 2 only edits docs.
  fs.writeFileSync(path.join(repoDir, "boot.mjs"), "process.exit(1);\n", "utf8");
  gitSync(repoDir, ["add", "boot.mjs"]);
  gitSync(repoDir, ["commit", "--no-verify", "-m", "feat: broken boot commit"]);
  const brokenBootSha = gitSync(repoDir, ["rev-parse", "HEAD"]);

  fs.writeFileSync(path.join(repoDir, "README.md"), "# Baseline\nUpdated docs.\n", "utf8");
  gitSync(repoDir, ["add", "README.md"]);
  gitSync(repoDir, ["commit", "--no-verify", "-m", "docs: edit readme"]);
  gitSync(repoDir, ["push", "origin", "main"]);
  const docSha = gitSync(repoDir, ["rev-parse", "HEAD"]);

  const paths = setupIsolatedStablePaths(dir, goodBaseSha);
  const ledger = openEvolutionLedger(path.join(paths.stateRoot, "evolution-loop", "ledger.sqlite"), { repoRoot: repoDir });
  const gh = createFakeGhServer(bareDir, dir);

  try {
    const i1 = seedTestIssue(ledger, { fingerprint: "qw-ev:b100000000000001", nowIso: BASE_ISO });
    ledger.transitionIssue(i1.fingerprint, "fixing");
    ledger.transitionIssue(i1.fingerprint, "pr_open", { prNumber: 11, prUrl: "https://github.com/example/r/pull/11" });
    ledger.transitionIssue(i1.fingerprint, "merged", { mergeCommitSha: brokenBootSha });
    const i2 = seedTestIssue(ledger, { fingerprint: "qw-ev:b100000000000002", nowIso: BASE_ISO });
    ledger.transitionIssue(i2.fingerprint, "fixing");
    ledger.transitionIssue(i2.fingerprint, "pr_open", { prNumber: 12, prUrl: "https://github.com/example/r/pull/12" });
    ledger.transitionIssue(i2.fingerprint, "merged", { mergeCommitSha: docSha });

    await withHttpHealthServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok", sourceRevision: goodBaseSha, sourceDirty: false }));
      },
      async (healthUrl) => {
        const res = await runDetachedDeployment(ledger, {
          repoRoot: repoDir, ...paths, skipInstall: true, nowIso: BASE_ISO, ghRunner: gh.ghRunner,
          updateRunner: async (spec) => {
            const boot = spawnSync(process.execPath, [path.join(spec.cwd, "boot.mjs")], { encoding: "utf8" });
            return { exitCode: boot.status ?? 1, stdout: boot.stdout ?? "", stderr: boot.stderr ?? "" };
          },
          rollbackRunner: async (anchor) =>
            (await rollbackStableRelease(anchor, {
              skipRestart: true, healthUrl, healthTimeoutMs: 2_000, healthPollIntervalMs: 50,
            })) as Record<string, unknown>,
        });
        assert.equal(res.status, "rolled_back");
        assert.equal(res.revertResult.status, "merged");
      },
    );

    const checkDir = path.join(dir, "verify-main");
    gitSync(dir, ["clone", bareDir, checkDir]);
    assert.equal(fs.readFileSync(path.join(checkDir, "README.md"), "utf8"), "# Baseline\n");
    const bootAfter = spawnSync(process.execPath, [path.join(checkDir, "boot.mjs")]);
    assert.equal(bootAfter.status, 0, "Both broken boot commit AND doc commit must be reverted on main");
  } finally {
    ledger.close();
  }
}

async function verifyP1Bug2UpstreamOriginTracking(tmpRoot: string): Promise<void> {
  const dir = path.join(tmpRoot, "p1-bug2-upstream-origin");
  const { bareDir, repoDir: cloneA, initialSha } = createIsolatedGitRepos(dir);
  const cloneB = path.join(dir, "clone-b");
  gitSync(dir, ["clone", bareDir, cloneB]);
  gitSync(cloneB, ["config", "user.name", "Clone B"]);
  gitSync(cloneB, ["config", "user.email", "b@example.invalid"]);
  fs.writeFileSync(path.join(cloneB, "src", "app.ts"), "export const healthy = true; // from clone B\n", "utf8");
  gitSync(cloneB, ["add", "-A"]);
  gitSync(cloneB, ["commit", "--no-verify", "-m", "fix: pushed from clone B"]);
  gitSync(cloneB, ["push", "origin", "main"]);
  const remoteSha = gitSync(cloneB, ["rev-parse", "HEAD"]);

  // Clone A fetches origin, but its local refs/heads/main stays on old initialSha.
  gitSync(cloneA, ["fetch", "origin"]);
  assert.equal(gitSync(cloneA, ["rev-parse", "main"]), initialSha);

  const paths = setupIsolatedStablePaths(dir, initialSha);
  const ledger = openEvolutionLedger(path.join(paths.stateRoot, "evolution-loop", "ledger.sqlite"), { repoRoot: cloneA });
  try {
    const issue = seedTestIssue(ledger, { fingerprint: "qw-ev:b200000000000001", nowIso: BASE_ISO });
    ledger.transitionIssue(issue.fingerprint, "fixing");
    ledger.transitionIssue(issue.fingerprint, "pr_open", { prNumber: 21, prUrl: "https://github.com/example/r/pull/21" });
    ledger.transitionIssue(issue.fingerprint, "merged", { mergeCommitSha: remoteSha });

    const res = await runDetachedDeployment(ledger, {
      repoRoot: cloneA, ...paths, skipInstall: true, nowIso: BASE_ISO,
      updateRunner: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
      healthProber: async ({ expectedRevision }) => ({
        ok: true, healthRevision: expectedRevision, sourceDirty: false, desktopWindowVisible: true, error: null,
      }),
    });
    assert.equal(res.status, "succeeded");
    assert.equal(res.targetCommitSha, remoteSha);
    assert.equal(ledger.getIssue(issue.fingerprint)?.status, "deployed_observing");

    // Existing deploy-repo previously pointing at stale cloneA must reset origin to bareDir.
    const deployRepoDir = path.join(paths.stateRoot, "evolution-loop", "deploy-repo");
    gitSync(deployRepoDir, ["remote", "set-url", "origin", cloneA]);
    fs.writeFileSync(path.join(cloneB, "src", "app.ts"), "export const healthy = true; // v3\n", "utf8");
    gitSync(cloneB, ["add", "-A"]);
    gitSync(cloneB, ["commit", "--no-verify", "-m", "fix: second commit from clone B"]);
    gitSync(cloneB, ["push", "origin", "main"]);
    const remoteSha2 = gitSync(cloneB, ["rev-parse", "HEAD"]);
    const issue2 = seedTestIssue(ledger, { fingerprint: "qw-ev:b200000000000002", nowIso: BASE_ISO });
    ledger.transitionIssue(issue2.fingerprint, "fixing");
    ledger.transitionIssue(issue2.fingerprint, "pr_open", { prNumber: 22 });
    ledger.transitionIssue(issue2.fingerprint, "merged", { mergeCommitSha: remoteSha2 });
    const res2 = await runDetachedDeployment(ledger, {
      repoRoot: cloneA, ...paths, skipInstall: true, nowIso: BASE_ISO,
      updateRunner: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
      healthProber: async ({ expectedRevision }) => ({
        ok: true, healthRevision: expectedRevision, sourceDirty: false, desktopWindowVisible: true, error: null,
      }),
    });
    assert.equal(res2.status, "succeeded");
    assert.equal(res2.targetCommitSha, remoteSha2);
    assert.equal(gitSync(deployRepoDir, ["remote", "get-url", "origin"]), bareDir);
  } finally {
    ledger.close();
  }
}

async function verifyP1Bug3RollbackHealth503Fails(tmpRoot: string): Promise<void> {
  const dir = path.join(tmpRoot, "p1-bug3-rollback-503");
  const { bareDir, repoDir, initialSha } = createIsolatedGitRepos(dir);
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const healthy = false; // broken\n", "utf8");
  gitSync(repoDir, ["add", "-A"]);
  gitSync(repoDir, ["commit", "--no-verify", "-m", "feat: broken candidate"]);
  gitSync(repoDir, ["push", "origin", "main"]);
  const badSha = gitSync(repoDir, ["rev-parse", "HEAD"]);

  const paths = setupIsolatedStablePaths(dir, initialSha);
  const ledger = openEvolutionLedger(path.join(paths.stateRoot, "evolution-loop", "ledger.sqlite"), { repoRoot: repoDir });
  const gh = createFakeGhServer(bareDir, dir);

  try {
    const issue = seedTestIssue(ledger, { fingerprint: "qw-ev:b300000000000001", nowIso: BASE_ISO });
    ledger.transitionIssue(issue.fingerprint, "fixing");
    ledger.transitionIssue(issue.fingerprint, "pr_open", { prNumber: 31, prUrl: "https://github.com/example/r/pull/31" });
    ledger.transitionIssue(issue.fingerprint, "merged", { mergeCommitSha: badSha });

    await withHttpHealthServer(
      (_req, res) => {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "unhealthy" }));
      },
      async (url503) => {
        const res = await runDetachedDeployment(ledger, {
          repoRoot: repoDir, ...paths, skipInstall: true, nowIso: BASE_ISO, ghRunner: gh.ghRunner,
          updateRunner: async () => ({ exitCode: 1, stdout: "", stderr: "candidate update failed" }),
          rollbackRunner: async (anchor) =>
            (await rollbackStableRelease(anchor, {
              skipRestart: true, healthUrl: url503, healthTimeoutMs: 250, healthPollIntervalMs: 50,
            })) as Record<string, unknown>,
        });
        assert.equal(res.status, "failed");
        assert.equal(res.rollbackSummary.healthVerified, false);
        assert.equal(res.bootCrashIssue.priorityScore, 1000);
        const dep = ledger.getDeployment(res.deploymentId);
        assert.equal(dep?.status, "failed");
        assert.ok(dep?.rollbackReason?.includes("rollback_health_verification_failed"));
        assert.notEqual(ledger.getIssue(issue.fingerprint)?.status, "rollback_triggered");
        assert.equal(ledger.getDeployControl().frozenBadCommit, badSha);
      },
    );
  } finally {
    ledger.close();
  }
}

async function verifyP1Bug4LiveVerifier503RefusesVerify(tmpRoot: string): Promise<void> {
  const dir = path.join(tmpRoot, "p1-bug4-live-503");
  const { repoDir, initialSha } = createIsolatedGitRepos(dir);
  const ledger = openEvolutionLedger(path.join(dir, "state", "evolution-loop", "ledger.sqlite"), { repoRoot: repoDir });
  try {
    const issue = seedTestIssue(ledger, { fingerprint: "qw-ev:b400000000000001", nowIso: BASE_ISO });
    ledger.transitionIssue(issue.fingerprint, "fixing");
    ledger.transitionIssue(issue.fingerprint, "pr_open", { prNumber: 41 });
    ledger.transitionIssue(issue.fingerprint, "merged", { mergeCommitSha: initialSha });
    ledger.transitionIssue(issue.fingerprint, "deploying", { deploymentId: "dep-41" });
    ledger.transitionIssue(issue.fingerprint, "deployed_observing", { deployedRevision: initialSha, deployedAt: BASE_ISO });

    const after72h = new Date(BASE_MS + 72 * 60 * 60 * 1000).toISOString();
    await withHttpHealthServer(
      (_req, res) => {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "down" }));
      },
      async (url503) => {
        const res = await verifyDeployedObservingIssues(ledger, { healthUrl: url503, nowIso: after72h });
        assert.equal(res.liveRevision, null);
        assert.equal(res.healthReachable, false);
        assert.equal(res.skippedUnhealthyHost, true);
        assert.deepEqual(res.verified, []);
        assert.equal(ledger.getIssue(issue.fingerprint)?.status, "deployed_observing");

        const dirtyRes = await verifyDeployedObservingIssues(ledger, {
          nowIso: after72h,
          healthFetcher: async () => ({ status: "ok", sourceRevision: initialSha, sourceDirty: true }),
        });
        assert.deepEqual(dirtyRes.verified, []);
        assert.equal(dirtyRes.skippedUnhealthyHost, true);
        assert.equal(ledger.getIssue(issue.fingerprint)?.status, "deployed_observing");

        ledger.upsertSignals([{
          id: "recur-503", source: "quality-workflow:evidence", suite: "runtime-quality",
          fingerprint: issue.fingerprint, severity: "p1", isHealthy: false, sourceRevision: initialSha,
          occurredAt: new Date(BASE_MS + 60_000).toISOString(), payloadRef: null, metadata: {},
        }]);
        const recurRes = await verifyDeployedObservingIssues(ledger, { healthUrl: url503, nowIso: after72h });
        assert.deepEqual(recurRes.reopened, [issue.fingerprint]);
        assert.equal(ledger.getIssue(issue.fingerprint)?.status, "reopened_regression");
      },
    );
  } finally {
    ledger.close();
  }
}

export async function runP1DeployRegressions(tmpRoot: string): Promise<void> {
  await verifyP1Bug1MultiCommitBatchRevert(tmpRoot);
  await verifyP1Bug2UpstreamOriginTracking(tmpRoot);
  await verifyP1Bug3RollbackHealth503Fails(tmpRoot);
  await verifyP1Bug4LiveVerifier503RefusesVerify(tmpRoot);
}
