import fs from "node:fs";
import path from "node:path";
import type { EvolutionLedgerStore } from "../ledger/store.mts";
import {
  defaultCommandRunner,
  isCommitAncestor,
  runGit,
  type CommandRunner,
} from "../repair/git-ops.mts";
import { shipRevertPr, type RevertPrResult } from "../repair/pr-shipper.mts";
import type { EvolutionIssueRecord, RollbackAnchorSnapshot } from "../types.mts";
import { rollbackStableRelease } from "../../update/rollback-stable.mjs";
import { atomicWritePrivateFile, DEFAULT_HEALTH_URL } from "./anchor.mts";

export interface ResolveBatchRevertCommitsParams {
  deployRepoDir: string;
  targetCommitSha: string;
  previousGitHead: string | null;
  ledger: EvolutionLedgerStore;
  batchIssues: readonly EvolutionIssueRecord[];
  skipRepoSync?: boolean;
  runner?: CommandRunner;
}

function dedupeOrdered(shas: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of shas) {
    const sha = raw.trim();
    if (!sha || seen.has(sha)) continue;
    seen.add(sha);
    out.push(sha);
  }
  return out;
}

function parseRevList(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function orderByTopoHistory(
  repoDir: string,
  targetCommitSha: string,
  shas: readonly string[],
  runner: CommandRunner,
): Promise<string[]> {
  const unique = dedupeOrdered([targetCommitSha, ...shas]);
  if (unique.length <= 1) return unique;
  const topoRes = await runGit(repoDir, ["rev-list", "--topo-order", "-n", "200", targetCommitSha], runner);
  if (topoRes.exitCode !== 0) return unique;
  const indexBySha = new Map<string, number>();
  for (const [idx, sha] of parseRevList(topoRes.stdout).entries()) {
    indexBySha.set(sha, idx);
  }
  const rest = unique
    .filter((sha) => sha !== targetCommitSha)
    .sort((a, b) => (indexBySha.get(a) ?? Number.MAX_SAFE_INTEGER) - (indexBySha.get(b) ?? Number.MAX_SAFE_INTEGER));
  return [targetCommitSha, ...rest];
}

export async function resolveBadBatchRevertCommits(
  params: ResolveBatchRevertCommitsParams,
): Promise<string[]> {
  const runner = params.runner ?? defaultCommandRunner;
  const targetCommitSha = params.targetCommitSha.trim();
  const batchMergeShas = dedupeOrdered(
    params.batchIssues.map((i) => i.mergeCommitSha ?? "").filter(Boolean),
  );
  const hasGitRepo = fs.existsSync(path.join(params.deployRepoDir, ".git"));
  if (!hasGitRepo) {
    return dedupeOrdered([targetCommitSha, ...batchMergeShas]);
  }

  const candidateBases: string[] = [];
  if (params.previousGitHead?.trim() && params.previousGitHead.trim() !== targetCommitSha) {
    candidateBases.push(params.previousGitHead.trim());
  }
  const latestSucceeded = params.ledger
    .listDeployments(20)
    .find((dep) => dep.status === "succeeded" && dep.targetCommitSha && dep.targetCommitSha !== targetCommitSha);
  if (latestSucceeded) {
    const succeededSha = (latestSucceeded.healthRevision ?? latestSucceeded.targetCommitSha).trim();
    if (succeededSha && succeededSha !== targetCommitSha) {
      candidateBases.push(succeededSha);
    }
  }

  let bestRangeCommits: string[] | null = null;
  for (const baseSha of dedupeOrdered(candidateBases)) {
    const isAncestor = await isCommitAncestor(params.deployRepoDir, baseSha, targetCommitSha, runner);
    if (!isAncestor) continue;
    let coversAllBatchMerges = true;
    for (const mergeSha of batchMergeShas) {
      if (mergeSha === baseSha || (await isCommitAncestor(params.deployRepoDir, mergeSha, baseSha, runner))) {
        coversAllBatchMerges = false;
        break;
      }
    }
    if (!coversAllBatchMerges) continue;
    const revRes = await runGit(
      params.deployRepoDir,
      ["rev-list", "--first-parent", `${baseSha}..${targetCommitSha}`],
      runner,
    );
    if (revRes.exitCode !== 0) continue;
    const commits = parseRevList(revRes.stdout);
    if (commits.length === 0) continue;
    if (!bestRangeCommits || commits.length < bestRangeCommits.length) {
      bestRangeCommits = commits;
    }
  }

  if (bestRangeCommits && bestRangeCommits.length > 0) {
    const missingMerges = batchMergeShas.filter((sha) => !bestRangeCommits!.includes(sha));
    if (missingMerges.length === 0) {
      return dedupeOrdered([targetCommitSha, ...bestRangeCommits]);
    }
    return orderByTopoHistory(params.deployRepoDir, targetCommitSha, [...bestRangeCommits, ...missingMerges], runner);
  }

  // Fallback when no valid previousGitHead/succeeded base is an ancestor:
  // include the full first-parent span down to the oldest batch merge commit if present.
  if (batchMergeShas.length > 0) {
    const fpRes = await runGit(
      params.deployRepoDir,
      ["rev-list", "--first-parent", "-n", "200", targetCommitSha],
      runner,
    );
    if (fpRes.exitCode === 0) {
      const fpList = parseRevList(fpRes.stdout);
      const mergeSet = new Set([targetCommitSha, ...batchMergeShas]);
      let deepestIdx = -1;
      for (let i = 0; i < fpList.length; i += 1) {
        if (mergeSet.has(fpList[i]!)) deepestIdx = i;
      }
      if (deepestIdx >= 0) {
        const span = fpList.slice(0, deepestIdx + 1);
        const missing = batchMergeShas.filter((sha) => !span.includes(sha));
        return missing.length === 0
          ? dedupeOrdered([targetCommitSha, ...span])
          : orderByTopoHistory(params.deployRepoDir, targetCommitSha, [...span, ...missing], runner);
      }
    }
  }

  return orderByTopoHistory(params.deployRepoDir, targetCommitSha, batchMergeShas, runner);
}

export function isRollbackVerified(
  rollbackSummary: Record<string, unknown> | null | undefined,
  skipRollbackHealthCheck = false,
): boolean {
  if (!rollbackSummary || rollbackSummary.rolledBack !== true) return false;
  if (skipRollbackHealthCheck) return true;
  return rollbackSummary.healthVerified === true;
}

export function recordRollbackFailureIssue(
  ledger: EvolutionLedgerStore,
  params: {
    deploymentId: string;
    targetCommitSha: string;
    reason: string;
    crashLogPath: string;
    rollbackSummary: Record<string, unknown>;
    nowIso: string;
  },
): EvolutionIssueRecord {
  const shortSha = params.targetCommitSha.slice(0, 12);
  const fp = `deploy_rollback_failed:${shortSha}`;
  const signal = {
    id: `deploy_rollback_failed:${params.deploymentId}:${shortSha}`,
    source: "deployer",
    suite: "runtime-quality" as const,
    fingerprint: fp,
    severity: "p0" as const,
    isHealthy: false,
    sourceRevision: params.targetCommitSha,
    occurredAt: params.nowIso,
    payloadRef: params.crashLogPath,
    metadata: {
      deploymentId: params.deploymentId,
      reason: params.reason,
      targetCommitSha: params.targetCommitSha,
      crashLogPath: params.crashLogPath,
      rollbackSummary: params.rollbackSummary,
    },
  };
  ledger.upsertSignals([signal]);
  let issue = ledger.upsertIssueFromSignal({
    signal,
    failureClass: "deploy_rollback_failed",
    rootCauseKey: fp,
    title: `Deploy rollback failed on ${shortSha}: ${params.reason.slice(0, 120)}`,
    impactScore: 150,
    now: params.nowIso,
  });
  if (issue.status === "detected") {
    issue = ledger.transitionIssue(fp, "case_ready", {
      priorityScore: 1000,
      blockReason: params.crashLogPath,
      deploymentId: params.deploymentId,
      deployedRevision: params.targetCommitSha,
      updatedAt: params.nowIso,
    });
  }
  return issue;
}

export interface HandleFailedDeploymentParams {
  ledger: EvolutionLedgerStore;
  deploymentId: string;
  targetCommitSha: string;
  failureReason: string;
  crashDetail: string;
  finishedAt: string;
  stateRoot: string;
  repoRoot: string;
  deployRepoDir: string;
  anchor: RollbackAnchorSnapshot;
  batchIssues: readonly EvolutionIssueRecord[];
  issueFingerprints: string[];
  skipRepoSync?: boolean;
  skipRollbackHealthCheck?: boolean;
  healthUrl?: string;
  healthTimeoutMs?: number;
  runner: CommandRunner;
  ghRunner?: CommandRunner;
  rollbackRunner?: (anchor: RollbackAnchorSnapshot) => Promise<Record<string, unknown>>;
  revertShipper?: (badCommits: string[], reason: string) => Promise<RevertPrResult>;
}

export type FailedDeploymentOutcome =
  | {
      status: "rolled_back";
      deploymentId: string;
      targetCommitSha: string;
      rollbackReason: string;
      bootCrashIssue: EvolutionIssueRecord;
      rolledBackIssues: string[];
      rollbackSummary: Record<string, unknown>;
      revertResult: RevertPrResult;
    }
  | {
      status: "failed";
      deploymentId: string;
      targetCommitSha: string;
      rollbackReason: string;
      bootCrashIssue: EvolutionIssueRecord;
      affectedIssues: string[];
      rollbackSummary: Record<string, unknown>;
      revertResult: RevertPrResult;
    };

export async function handleFailedDeployment(
  params: HandleFailedDeploymentParams,
): Promise<FailedDeploymentOutcome> {
  const {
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
    runner,
  } = params;
  const crashLogPath = path.join(stateRoot, "evolution-loop", "deploy-logs", `${deploymentId}.log`);
  atomicWritePrivateFile(crashLogPath, `${crashDetail.trim()}\n`, repoRoot);

  const revertCommits = await resolveBadBatchRevertCommits({
    deployRepoDir,
    targetCommitSha,
    previousGitHead: anchor.previousGitHead,
    ledger,
    batchIssues,
    skipRepoSync: params.skipRepoSync,
    runner,
  });

  let rollbackSummary: Record<string, unknown>;
  try {
    rollbackSummary = params.rollbackRunner
      ? await params.rollbackRunner(anchor)
      : ((await rollbackStableRelease(anchor, {
          healthUrl: params.healthUrl ?? DEFAULT_HEALTH_URL,
          healthTimeoutMs: params.healthTimeoutMs ?? 30_000,
        })) as Record<string, unknown>);
  } catch (err) {
    rollbackSummary = {
      rolledBack: false,
      healthVerified: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const runRevert = (reason: string) =>
    params.revertShipper
      ? params.revertShipper(revertCommits, reason)
      : shipRevertPr(ledger, revertCommits, reason, {
          repoRoot,
          gitRunner: runner,
          ghRunner: params.ghRunner ?? runner,
        });

  if (!isRollbackVerified(rollbackSummary, Boolean(params.skipRollbackHealthCheck))) {
    const suffix = rollbackSummary.rolledBack !== true ? "rollback_failed" : "rollback_health_verification_failed";
    const combinedReason = `${failureReason}; ${suffix}`;
    ledger.updateDeployment(deploymentId, { status: "failed", rollbackReason: combinedReason, finishedAt });
    ledger.setDeployFreeze(targetCommitSha, combinedReason, null, finishedAt);
    const bootCrashIssue = recordRollbackFailureIssue(ledger, {
      deploymentId,
      targetCommitSha,
      reason: combinedReason,
      crashLogPath,
      rollbackSummary,
      nowIso: finishedAt,
    });
    const revertResult = await runRevert(combinedReason);
    if (revertResult.prUrl) ledger.updateDeployment(deploymentId, { revertPrUrl: revertResult.prUrl });
    ledger.setDeployFreeze(targetCommitSha, combinedReason, revertResult.prUrl ?? null, finishedAt);
    return {
      status: "failed",
      deploymentId,
      targetCommitSha,
      rollbackReason: combinedReason,
      bootCrashIssue,
      affectedIssues: issueFingerprints,
      rollbackSummary,
      revertResult,
    };
  }

  ledger.updateDeployment(deploymentId, { status: "rolled_back", rollbackReason: failureReason, finishedAt });
  const { rolledBackIssues, bootCrashIssue } = ledger.markBatchRollback(
    deploymentId,
    failureReason,
    targetCommitSha,
    crashLogPath,
    finishedAt,
  );
  const revertResult = await runRevert(failureReason);
  if (revertResult.prUrl) {
    ledger.updateDeployment(deploymentId, { revertPrUrl: revertResult.prUrl });
    if (revertResult.status !== "merged") {
      ledger.setDeployFreeze(targetCommitSha, failureReason, revertResult.prUrl, finishedAt);
    }
  }
  return {
    status: "rolled_back",
    deploymentId,
    targetCommitSha,
    rollbackReason: failureReason,
    bootCrashIssue,
    rolledBackIssues: rolledBackIssues.map((i) => i.fingerprint),
    rollbackSummary,
    revertResult,
  };
}
