import path from "node:path";
import { resolveEvolutionRepoRoot, type EvolutionLedgerStore } from "../ledger/store.mts";
import type { EvolutionIssueRecord } from "../types.mts";
import {
  assertEvolutionBranch,
  cleanupEvolutionWorktree,
  defaultCommandRunner,
  ensureWorktreeForBranch,
  runGh,
  runGit,
  type CommandRunner,
} from "./git-ops.mts";
import {
  cleanupAfterMerge,
  createNonDraftPr,
  defaultSleep,
  evaluatePrState,
  findExistingOpenPr,
  inspectPr,
  verifyPrMerged,
} from "./pr-inspect.mts";

export interface RevertPrOptions {
  repoRoot?: string;
  baseBranch?: string;
  baseRef?: string;
  maxPollRounds?: number;
  pollIntervalMs?: number;
  skipFetch?: boolean;
  gitRunner?: CommandRunner;
  ghRunner?: CommandRunner;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface RevertPrResult {
  status: "merged" | "blocked_external_protection" | "open_pending" | "failed";
  branchName: string;
  prNumber: number | null;
  prUrl: string | null;
  mergeCommitSha: string | null;
  recoveredIssues: EvolutionIssueRecord[];
  reason?: string;
}

export async function shipRevertPr(
  ledger: EvolutionLedgerStore,
  badBatchCommits: string[],
  reason: string,
  options: RevertPrOptions = {},
): Promise<RevertPrResult> {
  const commits = badBatchCommits.map((c) => c.trim()).filter(Boolean);
  if (commits.length === 0) {
    return { status: "failed", branchName: "", prNumber: null, prUrl: null, mergeCommitSha: null, recoveredIssues: [], reason: "no_commits_to_revert" };
  }
  const primaryBadSha = commits[0]!;
  const branchName = `evolve/revert-${primaryBadSha.slice(0, 8)}`;
  assertEvolutionBranch(branchName);

  const repoRoot = path.resolve(options.repoRoot ?? resolveEvolutionRepoRoot());
  const gitRunner = options.gitRunner ?? defaultCommandRunner;
  const ghRunner = options.ghRunner ?? defaultCommandRunner;
  const nowFn = options.nowFn ?? (() => Date.now());
  const sleepFn = options.sleepFn ?? defaultSleep;
  const worktreeDir = path.join(repoRoot, ".worktree", `evolve-revert-${primaryBadSha.slice(0, 8)}-${Date.now()}`);

  try {
    const wt = await ensureWorktreeForBranch({
      repoRoot, worktreeDir, branchName, baseRef: options.baseRef ?? "origin/main",
      prepareDeps: false, skipFetch: options.skipFetch, runner: gitRunner,
    });

    for (const sha of commits) {
      const revRes = await runGit(wt.worktreeDir, ["revert", "--no-edit", sha], gitRunner);
      if (revRes.exitCode !== 0) {
        await runGit(wt.worktreeDir, ["revert", "--abort"], gitRunner);
        return {
          status: "failed", branchName, prNumber: null, prUrl: null, mergeCommitSha: null, recoveredIssues: [],
          reason: `git revert ${sha} failed: ${(revRes.stderr || revRes.stdout).trim().slice(0, 400)}`,
        };
      }
    }

    const pushRes = await runGit(wt.worktreeDir, ["push", "-u", "--force-with-lease", "origin", branchName], gitRunner);
    if (pushRes.exitCode !== 0) {
      return {
        status: "failed", branchName, prNumber: null, prUrl: null, mergeCommitSha: null, recoveredIssues: [],
        reason: `git push revert branch failed: ${(pushRes.stderr || pushRes.stdout).trim().slice(0, 400)}`,
      };
    }

    const existing = await findExistingOpenPr(wt.worktreeDir, branchName, ghRunner);
    const pr =
      existing ??
      (await createNonDraftPr({
        cwd: wt.worktreeDir,
        baseBranch: options.baseBranch ?? "main",
        branchName,
        title: `revert: rollback bad deploy commit ${primaryBadSha.slice(0, 8)}`,
        body: `Automatic rollback Revert PR for commit(s): ${commits.join(", ")}\n\nReason: ${reason}`,
        ghRunner,
      }));

    const maxRounds = Math.max(1, options.maxPollRounds ?? 10);
    const pollMs = options.pollIntervalMs ?? 5_000;
    for (let round = 0; round < maxRounds; round += 1) {
      const { view, checks } = await inspectPr(wt.worktreeDir, pr.number, ghRunner);
      const action = evaluatePrState({ view, checks, prOpenedAtMs: nowFn(), ciPendingSinceMs: null, nowMs: nowFn() });
      if (action.kind === "external_protection_blocked") {
        ledger.setDeployFreeze(primaryBadSha, reason, pr.url, new Date(nowFn()).toISOString());
        return {
          status: "blocked_external_protection", branchName, prNumber: pr.number, prUrl: pr.url,
          mergeCommitSha: null, recoveredIssues: [], reason: action.reason,
        };
      }
      if (action.kind === "ready_to_merge") {
        const mRes = await runGh(
          wt.worktreeDir,
          ["pr", "merge", String(pr.number), "--squash", "--match-head-commit", action.headRefOid],
          ghRunner,
        );
        if (mRes.exitCode === 0) {
          const verified = await verifyPrMerged(wt.worktreeDir, pr.number, ghRunner);
          if (verified.merged) {
            const recoveredIssues = ledger.recoverBatchAfterRevert(primaryBadSha, new Date(nowFn()).toISOString());
            await cleanupAfterMerge(repoRoot, wt.worktreeDir, branchName, gitRunner);
            return { status: "merged", branchName, prNumber: pr.number, prUrl: pr.url, mergeCommitSha: verified.mergeCommitSha, recoveredIssues };
          }
        }
      }
      if (action.kind === "already_merged") {
        const recoveredIssues = ledger.recoverBatchAfterRevert(primaryBadSha, new Date(nowFn()).toISOString());
        await cleanupAfterMerge(repoRoot, wt.worktreeDir, branchName, gitRunner);
        return { status: "merged", branchName, prNumber: pr.number, prUrl: pr.url, mergeCommitSha: action.mergeCommitSha, recoveredIssues };
      }
      if (round + 1 < maxRounds && pollMs > 0) await sleepFn(pollMs);
    }

    ledger.setDeployFreeze(primaryBadSha, reason, pr.url, new Date(nowFn()).toISOString());
    return { status: "open_pending", branchName, prNumber: pr.number, prUrl: pr.url, mergeCommitSha: null, recoveredIssues: [] };
  } finally {
    await cleanupEvolutionWorktree(repoRoot, worktreeDir, gitRunner);
  }
}
