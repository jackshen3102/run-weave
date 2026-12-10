import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEvolutionStateRoot } from "../harvester/paths.mts";
import { resolveEvolutionRepoRoot, type EvolutionLedgerStore } from "../ledger/store.mts";
import {
  defaultCommandRunner,
  isCommitAncestor,
  type CommandRunner,
  type ExecResult,
} from "../repair/git-ops.mts";
import type { RevertPrResult } from "../repair/pr-shipper.mts";
import type { EvolutionIssueRecord, LeaseRecord, NorthStarMetricsSnapshot, RollbackAnchorSnapshot } from "../types.mts";
import { DEFERRED_BUSY_EXIT_CODE } from "../../update/scheduled-task-guard.mjs";
import {
  DEFAULT_HEALTH_URL,
  buildStableAppBackupPath,
  captureRollbackAnchor,
  probeDeploymentHealth,
  resolveDefaultStablePaths,
  syncDeployRepo,
  type HealthProbeResult,
} from "./anchor.mts";
import { handleFailedDeployment, type FailedDeploymentOutcome } from "./batch-revert.mts";

export { captureRollbackAnchor };

export function resolveTriggerRunId(
  explicit?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fromFlag = explicit?.trim();
  if (fromFlag) return fromFlag;
  const fromEnv = env.RUNWEAVE_SCHEDULED_TASK_RUN_ID?.trim();
  return fromEnv || undefined;
}

export interface SpawnDetachedDeployerOptions {
  repoRoot?: string;
  cliPath?: string;
  stateRoot?: string;
  ledgerPath?: string;
  triggerRunId?: string;
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
}

export function createStableUpdateEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.RUNWEAVE_DEV_SESSION_ID;
  delete env.RUNWEAVE_DESKTOP_INSTANCE_ID;
  env.RUNWEAVE_UPDATE_TARGET = "stable";
  return env;
}

export function spawnDetachedDeployer(
  options: SpawnDetachedDeployerOptions = {},
): { pid: number | null; detached: true; cliPath: string; triggerRunId: string | null; args: string[] } {
  const repoRoot = path.resolve(options.repoRoot ?? resolveEvolutionRepoRoot());
  const cliPath = path.resolve(
    options.cliPath ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mts"),
  );
  const toolRepoRoot = fs.existsSync(path.join(repoRoot, "backend", "package.json"))
    ? repoRoot
    : resolveEvolutionRepoRoot(path.dirname(cliPath));
  const baseEnv = options.env ?? process.env;
  const triggerRunId = resolveTriggerRunId(options.triggerRunId, baseEnv);
  const args = [
    "--dir",
    path.join(toolRepoRoot, "backend"),
    "exec",
    "tsx",
    cliPath,
    "deploy",
    "--repo-root",
    repoRoot,
  ];
  if (options.stateRoot) args.push("--state-root", path.resolve(options.stateRoot));
  if (options.ledgerPath) args.push("--ledger-path", path.resolve(options.ledgerPath));
  if (triggerRunId) args.push("--exclude-run-id", triggerRunId);
  if (options.extraArgs?.length) args.push(...options.extraArgs);

  const child = spawn("pnpm", args, {
    cwd: toolRepoRoot,
    env: createStableUpdateEnv(baseEnv),
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return { pid: child.pid ?? null, detached: true, cliPath, triggerRunId: triggerRunId ?? null, args };
}

export interface StableUpdateCommandSpec {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export function buildStableUpdateCommand(params: {
  configDir: string;
  deployRepoDir: string;
  appBackupPath: string;
  triggerRunId?: string | null;
  waitDrainSeconds?: number;
  runtimeHome?: string;
  appPath?: string;
  appServerHome?: string;
  updateStatePath?: string;
  baseEnv?: NodeJS.ProcessEnv;
}): StableUpdateCommandSpec {
  const args = [
    "runweave:update",
    "--verify-desktop",
    "--instance",
    "stable",
    "--config-dir",
    path.resolve(params.configDir),
    "--source-root",
    path.resolve(params.deployRepoDir),
    "--app-backup-path",
    path.resolve(params.appBackupPath),
    "--wait-drain-seconds",
    String(params.waitDrainSeconds ?? 60),
  ];
  const effectiveRunId = resolveTriggerRunId(params.triggerRunId, params.baseEnv ?? process.env);
  if (effectiveRunId) args.push("--exclude-run-id", effectiveRunId);
  if (params.runtimeHome) args.push("--runtime-home", path.resolve(params.runtimeHome));
  if (params.appPath) args.push("--app-path", path.resolve(params.appPath));
  if (params.appServerHome) args.push("--app-server-home", path.resolve(params.appServerHome));
  if (params.updateStatePath) args.push("--state-path", path.resolve(params.updateStatePath));

  return {
    bin: "pnpm",
    args,
    cwd: path.resolve(params.deployRepoDir),
    env: createStableUpdateEnv(params.baseEnv ?? process.env),
  };
}

export interface RunDeploymentOptions {
  repoRoot?: string;
  stateRoot?: string;
  deployRepoDir?: string;
  remoteUrl?: string;
  targetRef?: string;
  targetCommitSha?: string;
  updateMode?: "runtime" | "app" | "auto";
  runtimeHome?: string;
  appPath?: string;
  appServerHome?: string;
  updateStatePath?: string;
  triggerRunId?: string;
  waitDrainSeconds?: number;
  healthUrl?: string;
  healthTimeoutMs?: number;
  healthPollIntervalMs?: number;
  leaseTtlSeconds?: number;
  skipRepoSync?: boolean;
  skipInstall?: boolean;
  skipRollbackHealthCheck?: boolean;
  forceDeploy?: boolean;
  preMetrics?: NorthStarMetricsSnapshot | null;
  nowIso?: string;
  commandRunner?: CommandRunner;
  updateRunner?: (spec: StableUpdateCommandSpec) => Promise<ExecResult>;
  healthProber?: (params: { expectedRevision: string; desktopVerificationPath: string }) => Promise<HealthProbeResult>;
  rollbackRunner?: (anchor: RollbackAnchorSnapshot) => Promise<Record<string, unknown>>;
  revertShipper?: (badCommits: string[], reason: string) => Promise<RevertPrResult>;
  ghRunner?: CommandRunner;
}

export type RunDeploymentResult =
  | { status: "lease_busy"; holder: LeaseRecord }
  | { status: "frozen_bad_commit"; frozenBadCommit: string; freezeReason: string | null; revertPrUrl: string | null }
  | { status: "nothing_to_deploy"; targetCommitSha: string }
  | { status: "deferred_busy"; deploymentId: string; targetCommitSha: string; deferredIssues: string[] }
  | { status: "succeeded"; deploymentId: string; targetCommitSha: string; healthRevision: string; deployedIssues: string[] }
  | FailedDeploymentOutcome;

async function selectCoveredMergedIssues(
  ledger: EvolutionLedgerStore,
  deployRepoDir: string,
  targetCommitSha: string,
  skipAncestorCheck: boolean,
  runner: CommandRunner,
): Promise<EvolutionIssueRecord[]> {
  const merged = ledger.listIssues({ status: "merged" });
  const covered: EvolutionIssueRecord[] = [];
  for (const issue of merged) {
    if (!issue.mergeCommitSha || issue.mergeCommitSha === targetCommitSha) {
      covered.push(issue);
      continue;
    }
    if (skipAncestorCheck) {
      covered.push(issue);
      continue;
    }
    if (await isCommitAncestor(deployRepoDir, issue.mergeCommitSha, targetCommitSha, runner)) {
      covered.push(issue);
    }
  }
  return covered;
}

export async function runDetachedDeployment(
  ledger: EvolutionLedgerStore,
  options: RunDeploymentOptions = {},
): Promise<RunDeploymentResult> {
  const repoRoot = path.resolve(options.repoRoot ?? resolveEvolutionRepoRoot());
  const stateRoot = resolveEvolutionStateRoot(options.stateRoot);
  const runner = options.commandRunner ?? defaultCommandRunner;
  const nowIso = options.nowIso ?? new Date().toISOString();
  const leaseKey = "deploy:stable";
  const leaseTtl = options.leaseTtlSeconds ?? 180;

  const acquired = ledger.acquireLease(leaseKey, leaseTtl, nowIso);
  if (!acquired.acquired) return { status: "lease_busy", holder: acquired.holder };

  const heartbeatTimer = setInterval(() => {
    try { ledger.heartbeatLease(leaseKey, acquired.ownerToken, leaseTtl); } catch { /* ignore */ }
  }, 60_000);
  heartbeatTimer.unref();

  try {
    const deployRepoDir = path.resolve(options.deployRepoDir ?? path.join(stateRoot, "evolution-loop", "deploy-repo"));
    let targetCommitSha = options.targetCommitSha?.trim() ?? "";

    if (!options.skipRepoSync) {
      const synced = await syncDeployRepo({
        deployRepoDir,
        sourceRepoRoot: repoRoot,
        remoteUrl: options.remoteUrl,
        targetRef: options.targetRef ?? "origin/main",
        skipInstall: options.skipInstall,
        runner,
      });
      targetCommitSha = synced.targetCommitSha;
    } else if (!targetCommitSha) {
      const res = await runner("git", ["rev-parse", "HEAD"], { cwd: deployRepoDir });
      targetCommitSha = res.stdout.trim();
    }
    if (!targetCommitSha) throw new Error("Unable to determine targetCommitSha for deployment");

    const control = ledger.getDeployControl();
    if (control.frozenBadCommit) {
      const mergedCandidates = ledger.listIssues({ status: "merged" });
      const hasNewMergedFix = mergedCandidates.some(
        (issue) => Boolean(issue.mergeCommitSha) && issue.mergeCommitSha !== control.frozenBadCommit,
      );
      const movedPast =
        targetCommitSha !== control.frozenBadCommit &&
        (options.skipRepoSync
          ? true
          : (await isCommitAncestor(deployRepoDir, control.frozenBadCommit, targetCommitSha, runner)) ||
            hasNewMergedFix);
      if (!movedPast) {
        return {
          status: "frozen_bad_commit",
          frozenBadCommit: control.frozenBadCommit,
          freezeReason: control.freezeReason,
          revertPrUrl: control.revertPrUrl,
        };
      }
      ledger.clearDeployFreeze(nowIso);
    }

    const batchIssues = await selectCoveredMergedIssues(
      ledger,
      deployRepoDir,
      targetCommitSha,
      Boolean(options.skipRepoSync),
      runner,
    );
    if (batchIssues.length === 0 && !options.forceDeploy) {
      return { status: "nothing_to_deploy", targetCommitSha };
    }

    const stamp = nowIso.replace(/[-:TZ.]/g, "").slice(0, 14);
    const deploymentId = `dep-${stamp}-${crypto.randomBytes(3).toString("hex")}`;
    const defaults = resolveDefaultStablePaths(stateRoot);
    const appPath = path.resolve(options.appPath ?? defaults.appPath);
    const appBackupPath = buildStableAppBackupPath(appPath, deploymentId);
    const updateStatePath = path.resolve(options.updateStatePath ?? defaults.updateStatePath);
    const desktopVerificationPath = path.join(path.dirname(updateStatePath), "desktop-verification.json");

    const { anchor } = captureRollbackAnchor({
      deploymentId,
      stateRoot,
      repoRoot,
      updateMode: options.updateMode ?? "auto",
      runtimeHome: options.runtimeHome,
      appPath,
      appBackupPath,
      appServerHome: options.appServerHome,
      updateStatePath,
      nowIso,
    });

    const prNumbers = batchIssues.map((i) => i.prNumber).filter((n): n is number => typeof n === "number");
    const issueFingerprints = batchIssues.map((i) => i.fingerprint);
    ledger.createDeployment({
      id: deploymentId,
      targetCommitSha,
      updateMode: anchor.updateMode,
      prNumbers,
      issueFingerprints,
      rollbackAnchor: anchor,
      status: "running",
      healthRevision: null,
      rollbackReason: null,
      revertPrUrl: null,
      preMetrics: options.preMetrics ?? null,
      postMetrics: null,
      startedAt: nowIso,
      finishedAt: null,
    });

    for (const issue of batchIssues) {
      ledger.transitionIssue(issue.fingerprint, "deploying", { deploymentId, updatedAt: nowIso });
    }

    const effectiveTriggerRunId = resolveTriggerRunId(options.triggerRunId, process.env);
    const updateSpec = buildStableUpdateCommand({
      configDir: stateRoot,
      deployRepoDir,
      appBackupPath,
      triggerRunId: effectiveTriggerRunId,
      waitDrainSeconds: options.waitDrainSeconds ?? 60,
      runtimeHome: options.runtimeHome,
      appPath: options.appPath,
      appServerHome: options.appServerHome,
      updateStatePath: options.updateStatePath,
    });

    const updateRes = options.updateRunner
      ? await options.updateRunner(updateSpec)
      : await runner(updateSpec.bin, updateSpec.args, {
          cwd: updateSpec.cwd,
          env: updateSpec.env,
          timeoutMs: 900_000,
        });

    if (updateRes.exitCode === DEFERRED_BUSY_EXIT_CODE) {
      const doneIso = options.nowIso ?? new Date().toISOString();
      ledger.updateDeployment(deploymentId, { status: "deferred_busy", finishedAt: doneIso });
      for (const issue of batchIssues) {
        ledger.transitionIssue(issue.fingerprint, "merged", { deploymentId: null, updatedAt: doneIso });
      }
      return { status: "deferred_busy", deploymentId, targetCommitSha, deferredIssues: issueFingerprints };
    }

    let failureReason: string | null = null;
    let crashDetail = "";
    let verifiedRevision = targetCommitSha;

    if (updateRes.exitCode !== 0) {
      failureReason = `runweave:update failed with exit ${updateRes.exitCode}`;
      crashDetail = `${failureReason}\nSTDOUT:\n${updateRes.stdout}\nSTDERR:\n${updateRes.stderr}`;
    } else {
      const probe = options.healthProber
        ? await options.healthProber({ expectedRevision: targetCommitSha, desktopVerificationPath })
        : await probeDeploymentHealth({
            healthUrl: options.healthUrl ?? DEFAULT_HEALTH_URL,
            expectedRevision: targetCommitSha,
            desktopVerificationPath,
            timeoutMs: options.healthTimeoutMs ?? 30_000,
            pollIntervalMs: options.healthPollIntervalMs ?? 1_000,
          });
      if (!probe.ok) {
        failureReason = `health_probe_failed: ${probe.error ?? "unhealthy"}`;
        crashDetail = `${failureReason}\nExpected revision: ${targetCommitSha}\nObserved revision: ${probe.healthRevision}\nDirty: ${probe.sourceDirty}\nDesktop visible: ${probe.desktopWindowVisible}`;
      } else {
        verifiedRevision = probe.healthRevision ?? targetCommitSha;
      }
    }

    const finishedAt = options.nowIso ?? new Date().toISOString();
    if (!failureReason) {
      ledger.updateDeployment(deploymentId, { status: "succeeded", healthRevision: verifiedRevision, finishedAt });
      for (const issue of batchIssues) {
        ledger.transitionIssue(issue.fingerprint, "deployed_observing", {
          deployedRevision: verifiedRevision,
          deployedAt: finishedAt,
          updatedAt: finishedAt,
        });
      }
      return {
        status: "succeeded",
        deploymentId,
        targetCommitSha,
        healthRevision: verifiedRevision,
        deployedIssues: issueFingerprints,
      };
    }

    return await handleFailedDeployment({
      ledger,
      deploymentId,
      targetCommitSha,
      failureReason,
      crashDetail,
      finishedAt,
      stateRoot,
      repoRoot,
      deployRepoDir,
      anchor,
      batchIssues,
      issueFingerprints,
      skipRepoSync: options.skipRepoSync,
      skipRollbackHealthCheck: options.skipRollbackHealthCheck,
      healthUrl: options.healthUrl,
      healthTimeoutMs: options.healthTimeoutMs,
      runner,
      ghRunner: options.ghRunner,
      rollbackRunner: options.rollbackRunner,
      revertShipper: options.revertShipper,
    });
  } finally {
    clearInterval(heartbeatTimer);
    ledger.releaseLease(leaseKey, acquired.ownerToken);
  }
}
