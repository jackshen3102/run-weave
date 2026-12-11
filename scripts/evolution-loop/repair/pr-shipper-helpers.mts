import path from "node:path";
import { loadBetterSqlite3, type EvolutionLedgerStore } from "../ledger/store.mts";
import type { EvolutionIssueRecord, LeaseRecord } from "../types.mts";
import {
  assertEvolutionBranch,
  attachWorktreeToExistingBranch,
  cleanupEvolutionWorktree,
  fingerprintSlug12,
  runGh,
  runGit,
  type CommandRunner,
} from "./git-ops.mts";
import {
  COOLDOWN_DURATION_MS,
  MAX_PRE_PUSH_RETRIES,
  evaluatePrState,
  fetchFailedCheckLogs,
} from "./pr-inspect.mts";
import {
  defaultCiFailureRepair,
  defaultConflictRepair,
  selectPrRetryProvider,
  type PrRepairCallback,
} from "./pr-repair-callbacks.mts";
import type { CandidateEvalRunner, VerifyChecksRunner } from "./verify.mts";
import type { AgentExecutor, AgentProvider } from "./worker.mts";

export const FLOW_CONTROL_CAPPED_BLOCK_REASON = "flow_control_capped";

export interface ShipPrOptions {
  repoRoot?: string;
  baseBranch?: string;
  maxConcurrentOpenPrs?: number;
  maxPrRetries?: number;
  maxPollRounds?: number;
  pollIntervalMs?: number;
  ciPendingTimeoutMs?: number;
  prOpenTimeoutMs?: number;
  leaseTtlSeconds?: number;
  skipFetch?: boolean;
  defaultProvider?: AgentProvider;
  gitRunner?: CommandRunner;
  ghRunner?: CommandRunner;
  agentExecutor?: AgentExecutor;
  runChecks?: VerifyChecksRunner;
  evalRunner?: CandidateEvalRunner;
  evalHome?: string;
  reproPrDraftMode?: boolean;
  onPrePushFailure?: PrRepairCallback;
  onConflictRepair?: PrRepairCallback;
  onCiFailureRepair?: PrRepairCallback;
  onReverifyAfterRebase?: (worktreeDir: string, branchName: string) => Promise<{ ok: boolean; diagnostics?: string }>;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}

export type ShipPrResult =
  | { status: "lease_busy"; fingerprint: string; holder: LeaseRecord }
  | { status: "flow_control_capped"; fingerprint: string; openPrCount: number }
  | { status: "merged"; fingerprint: string; prNumber: number; prUrl: string | null; mergeCommitSha: string | null }
  | { status: "pr_open"; fingerprint: string; prNumber: number; prUrl: string | null; reason: string }
  | { status: "cooled_down"; fingerprint: string; prNumber: number | null; prUrl: string | null; blockReason: string; prClosed: boolean };

export function listDeferredReadyForPrIssues(
  ledger: EvolutionLedgerStore,
  limit = 50,
): EvolutionIssueRecord[] {
  return ledger
    .listIssues({ status: "fixing", limit })
    .filter(
      (issue) =>
        Boolean(issue.branchName) &&
        issue.prNumber === null &&
        issue.blockReason === FLOW_CONTROL_CAPPED_BLOCK_REASON,
    );
}

export function persistDeferredFixingState(
  ledger: EvolutionLedgerStore,
  fingerprint: string,
  patch: {
    branchName: string;
    blockReason: string;
    attemptCount: number;
    strategyEscalation: string | null;
    updatedAt: string;
  },
): void {
  const maybeLedger = ledger as EvolutionLedgerStore & {
    updateIssueFields?: (
      fp: string,
      fields: Partial<
        Pick<
          EvolutionIssueRecord,
          "branchName" | "blockReason" | "attemptCount" | "strategyEscalation" | "updatedAt"
        >
      >,
    ) => EvolutionIssueRecord;
  };
  if (typeof maybeLedger.updateIssueFields === "function") {
    maybeLedger.updateIssueFields(fingerprint, patch);
    return;
  }
  const Driver = loadBetterSqlite3();
  const db = new Driver(ledger.ledgerPath, { timeout: 5000 });
  try {
    db.pragma("busy_timeout = 5000");
    db.prepare(
      "UPDATE issues SET branch_name = ?, block_reason = ?, attempt_count = ?, strategy_escalation = ?, updated_at = ? WHERE fingerprint = ? AND status = 'fixing'",
    ).run(
      patch.branchName,
      patch.blockReason,
      patch.attemptCount,
      patch.strategyEscalation,
      patch.updatedAt,
      fingerprint,
    );
  } finally {
    if (db.open) db.close();
  }
}

export async function pushEvolutionBranch(params: {
  worktreeDir: string;
  branchName: string;
  issue: EvolutionIssueRecord;
  gitRunner: CommandRunner;
  onPrePushFailure?: PrRepairCallback;
  forceWithLease?: boolean;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  assertEvolutionBranch(params.branchName);
  const curBranchRes = await runGit(params.worktreeDir, ["rev-parse", "--abbrev-ref", "HEAD"], params.gitRunner);
  if (curBranchRes.exitCode === 0 && curBranchRes.stdout.trim()) assertEvolutionBranch(curBranchRes.stdout.trim());
  const pushArgs = params.forceWithLease
    ? ["push", "--force-with-lease", "origin", params.branchName]
    : ["push", "-u", "origin", params.branchName];

  for (let round = 0; round <= MAX_PRE_PUSH_RETRIES; round += 1) {
    const pushRes = await runGit(params.worktreeDir, pushArgs, params.gitRunner);
    if (pushRes.exitCode === 0) return { ok: true };
    const errText = (pushRes.stderr || pushRes.stdout).trim();
    if (round >= MAX_PRE_PUSH_RETRIES || !params.onPrePushFailure) {
      return { ok: false, error: `git push failed: ${errText.slice(0, 800)}` };
    }
    const repaired = await params.onPrePushFailure({
      issue: params.issue, worktreeDir: params.worktreeDir, branchName: params.branchName, kind: "pre_push", diagnostics: errText,
    });
    if (!repaired.ok) return { ok: false, error: repaired.diagnostics ?? `pre_push repair failed: ${errText.slice(0, 600)}` };
  }
  return { ok: false, error: "git push retries exhausted" };
}

export async function closePrAndCooldown(params: {
  ledger: EvolutionLedgerStore;
  issue: EvolutionIssueRecord;
  repoRoot: string;
  worktreeDir: string | null;
  prNumber: number;
  prUrl: string | null;
  reason: string;
  nowMs: number;
  gitRunner: CommandRunner;
  ghRunner: CommandRunner;
}): Promise<ShipPrResult> {
  await runGh(params.repoRoot, ["pr", "close", String(params.prNumber)], params.ghRunner);
  if (params.worktreeDir) await cleanupEvolutionWorktree(params.repoRoot, params.worktreeDir, params.gitRunner);
  const nowIso = new Date(params.nowMs).toISOString();
  const cooldownUntil = new Date(params.nowMs + COOLDOWN_DURATION_MS).toISOString();
  params.ledger.transitionIssue(params.issue.fingerprint, "cooled_down", {
    blockReason: params.reason, cooldownUntil, updatedAt: nowIso,
  });
  return {
    status: "cooled_down",
    fingerprint: params.issue.fingerprint,
    prNumber: params.prNumber,
    prUrl: params.prUrl,
    blockReason: params.reason,
    prClosed: true,
  };
}

export async function handlePrRetry(params: {
  action: Extract<ReturnType<typeof evaluatePrState>, { kind: "needs_rebase_behind" | "needs_rebase_conflict" | "ci_failed" }>;
  issue: EvolutionIssueRecord;
  repoRoot: string;
  worktreeDir: string | null;
  branchName: string;
  baseBranch: string;
  prNumber: number;
  retryAttempt: number;
  options: ShipPrOptions;
  gitRunner: CommandRunner;
  ghRunner: CommandRunner;
}): Promise<{ ok: boolean; error: string }> {
  const { action, issue, repoRoot, worktreeDir, branchName, baseBranch, prNumber, retryAttempt, options, gitRunner, ghRunner } = params;
  let tempWt: string | null = null;
  let activeWt = worktreeDir;
  if (!activeWt) {
    const candidateWt = path.join(repoRoot, ".worktree", `evolve-sync-${fingerprintSlug12(issue.fingerprint)}-${Date.now()}`);
    const attached = await attachWorktreeToExistingBranch({
      repoRoot,
      branchName,
      worktreeDir: candidateWt,
      preferRemote: true,
      prepareDeps: false,
      skipFetch: options.skipFetch,
      runner: gitRunner,
    });
    activeWt = attached.worktreeDir;
    if (attached.createdTemp) tempWt = attached.worktreeDir;
  }
  const provider = selectPrRetryProvider(retryAttempt, options.defaultProvider);
  try {
    if (action.kind === "needs_rebase_behind" || action.kind === "needs_rebase_conflict") {
      await runGit(activeWt, ["fetch", "origin"], gitRunner);
      const rebaseRes = await runGit(activeWt, ["rebase", `origin/${baseBranch}`], gitRunner);
      if (rebaseRes.exitCode !== 0) {
        const conflictRepair = options.onConflictRepair ?? defaultConflictRepair;
        const fixRes = await conflictRepair({
          issue,
          worktreeDir: activeWt,
          branchName,
          kind: "conflict",
          diagnostics: (rebaseRes.stderr || rebaseRes.stdout).trim(),
          retryAttempt,
          repoRoot,
          baseBranch,
          provider,
          gitRunner,
          agentExecutor: options.agentExecutor,
          runChecks: options.runChecks,
          evalRunner: options.evalRunner,
          evalHome: options.evalHome,
        });
        if (!fixRes.ok) {
          await runGit(activeWt, ["rebase", "--abort"], gitRunner);
          return { ok: false, error: fixRes.diagnostics ?? fixRes.reason ?? "conflict_repair_failed" };
        }
      }
      if (action.kind === "needs_rebase_conflict" && options.onReverifyAfterRebase) {
        const rev = await options.onReverifyAfterRebase(activeWt, branchName);
        if (!rev.ok) return { ok: false, error: rev.diagnostics ?? "reverify_after_rebase_failed" };
      }
      const pushRes = await pushEvolutionBranch({ worktreeDir: activeWt, branchName, issue, gitRunner, forceWithLease: true });
      return pushRes.ok ? { ok: true, error: "" } : { ok: false, error: pushRes.error };
    }

    const logs = await fetchFailedCheckLogs(activeWt, prNumber, action.failedChecks, ghRunner);
    const ciRepair = options.onCiFailureRepair ?? defaultCiFailureRepair;
    const fixRes = await ciRepair({
      issue,
      worktreeDir: activeWt,
      branchName,
      kind: "ci_failure",
      diagnostics: logs,
      failedChecks: action.failedChecks,
      retryAttempt,
      repoRoot,
      baseBranch,
      provider,
      gitRunner,
      agentExecutor: options.agentExecutor,
      runChecks: options.runChecks,
      evalRunner: options.evalRunner,
      evalHome: options.evalHome,
    });
    if (!fixRes.ok) return { ok: false, error: fixRes.diagnostics ?? fixRes.reason ?? "ci_failure_repair_failed" };
    const pushRes = await pushEvolutionBranch({ worktreeDir: activeWt, branchName, issue, gitRunner, forceWithLease: false });
    return pushRes.ok ? { ok: true, error: "" } : { ok: false, error: pushRes.error };
  } finally {
    if (tempWt) await cleanupEvolutionWorktree(repoRoot, tempWt, gitRunner);
  }
}
