import path from "node:path";
import { resolveEvolutionRepoRoot, type EvolutionLedgerStore } from "../ledger/store.mts";
import type { EvolutionIssueRecord } from "../types.mts";
import {
  assertEvolutionBranch,
  attachWorktreeToExistingBranch,
  cleanupEvolutionWorktree,
  defaultCommandRunner,
  fingerprintSlug12,
  resolveBaseCommit,
  runGh,
  runGit,
} from "./git-ops.mts";
import {
  COOLDOWN_DURATION_MS,
  EXTERNAL_PROTECTION_BLOCK_REASON,
  JUDGE_CODE_HUMAN_REVIEW_BLOCK_REASON,
  MAX_CONCURRENT_OPEN_PRS,
  MAX_PR_RETRIES,
  REPRO_DRAFT_HUMAN_REVIEW_BLOCK_REASON,
  cleanupAfterMerge,
  createNonDraftPr,
  defaultSleep,
  evaluatePrState,
  findExistingOpenPr,
  formatRepairPrBody,
  inspectPr,
  verifyPrMerged,
} from "./pr-inspect.mts";
import {
  DEFAULT_CI_REPAIR_CALLBACK,
  DEFAULT_CONFLICT_REPAIR_CALLBACK,
  defaultCiFailureRepair,
  defaultConflictRepair,
  type PrRepairCallback,
  type PrRepairCallbackContext,
  type PrRepairCallbackResult,
} from "./pr-repair-callbacks.mts";
import { shipRevertPr, type RevertPrOptions, type RevertPrResult } from "./pr-revert.mts";
import {
  FLOW_CONTROL_CAPPED_BLOCK_REASON,
  closePrAndCooldown,
  handlePrRetry,
  listDeferredReadyForPrIssues,
  persistDeferredFixingState,
  pushEvolutionBranch,
  type ShipPrOptions,
  type ShipPrResult,
} from "./pr-shipper-helpers.mts";
import { touchesJudgeCorePaths } from "./verify.mts";
import type { RepairWorktreeInfo } from "./worker.mts";

export {
  DEFAULT_CI_REPAIR_CALLBACK,
  DEFAULT_CONFLICT_REPAIR_CALLBACK,
  FLOW_CONTROL_CAPPED_BLOCK_REASON,
  assertEvolutionBranch,
  defaultCiFailureRepair,
  defaultConflictRepair,
  listDeferredReadyForPrIssues,
  shipRevertPr,
  type PrRepairCallback,
  type PrRepairCallbackContext,
  type PrRepairCallbackResult,
  type RevertPrOptions,
  type RevertPrResult,
  type ShipPrOptions,
  type ShipPrResult,
};

async function advanceOpenPr(params: {
  ledger: EvolutionLedgerStore;
  issue: EvolutionIssueRecord;
  repoRoot: string;
  worktreeDir: string | null;
  branchName: string;
  prNumber: number;
  prUrl: string | null;
  options: ShipPrOptions;
}): Promise<ShipPrResult> {
  const { ledger, repoRoot, worktreeDir, branchName, prNumber, prUrl, options } = params;
  const gitRunner = options.gitRunner ?? defaultCommandRunner;
  const ghRunner = options.ghRunner ?? defaultCommandRunner;
  const nowFn = options.nowFn ?? (() => Date.now());
  const sleepFn = options.sleepFn ?? defaultSleep;
  const maxRetries = options.maxPrRetries ?? MAX_PR_RETRIES;
  const maxPollRounds = Math.max(1, options.maxPollRounds ?? 10);
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const baseBranch = options.baseBranch ?? "main";

  let issue = ledger.getIssue(params.issue.fingerprint) ?? params.issue;
  const prOpenedAtMs = Date.parse(issue.updatedAt) || nowFn();
  let ciPendingSinceMs: number | null = null;
  let lastPendingReason = "pending_next_cycle";

  for (let round = 0; round < maxPollRounds; round += 1) {
    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const { view, checks, checksUnavailable, checksError } = await inspectPr(worktreeDir ?? repoRoot, prNumber, ghRunner);
    const hasPending = !checksUnavailable && checks.some((c) => c.bucket === "pending");
    ciPendingSinceMs = hasPending ? (ciPendingSinceMs ?? nowMs) : checksUnavailable ? ciPendingSinceMs : null;

    const action = evaluatePrState({
      view,
      checks,
      checksUnavailable,
      checksError,
      prOpenedAtMs: Date.parse(view.createdAt ?? "") || prOpenedAtMs,
      ciPendingSinceMs,
      nowMs,
      ciPendingTimeoutMs: options.ciPendingTimeoutMs,
      prOpenTimeoutMs: options.prOpenTimeoutMs,
    });

    if (action.kind === "already_merged") {
      ledger.transitionIssue(issue.fingerprint, "merged", { mergeCommitSha: action.mergeCommitSha, blockReason: null, updatedAt: nowIso });
      await cleanupAfterMerge(repoRoot, worktreeDir, branchName, gitRunner);
      return { status: "merged", fingerprint: issue.fingerprint, prNumber, prUrl, mergeCommitSha: action.mergeCommitSha };
    }
    if (action.kind === "external_protection_blocked") {
      const keptUrl = prUrl ?? view.url ?? issue.prUrl;
      ledger.transitionIssue(issue.fingerprint, "cooled_down", {
        blockReason: EXTERNAL_PROTECTION_BLOCK_REASON, cooldownUntil: null, prNumber, prUrl: keptUrl, updatedAt: nowIso,
      });
      return { status: "cooled_down", fingerprint: issue.fingerprint, prNumber, prUrl: keptUrl, blockReason: EXTERNAL_PROTECTION_BLOCK_REASON, prClosed: false };
    }
    if (action.kind === "timeout_close") {
      return closePrAndCooldown({ ledger, issue, repoRoot, worktreeDir, prNumber, prUrl, reason: action.reason, nowMs, gitRunner, ghRunner });
    }
    if (action.kind === "closed_externally") {
      if (worktreeDir) await cleanupEvolutionWorktree(repoRoot, worktreeDir, gitRunner);
      ledger.transitionIssue(issue.fingerprint, "cooled_down", {
        blockReason: action.reason, cooldownUntil: new Date(nowMs + COOLDOWN_DURATION_MS).toISOString(), updatedAt: nowIso,
      });
      return { status: "cooled_down", fingerprint: issue.fingerprint, prNumber, prUrl, blockReason: action.reason, prClosed: true };
    }

    if (action.kind === "needs_rebase_behind" || action.kind === "needs_rebase_conflict" || action.kind === "ci_failed") {
      if (issue.prRetryCount >= maxRetries) {
        return closePrAndCooldown({ ledger, issue, repoRoot, worktreeDir, prNumber, prUrl, reason: `pr_retries_exhausted:${action.reason}`, nowMs, gitRunner, ghRunner });
      }
      const nextRetry = issue.prRetryCount + 1;
      issue = ledger.transitionIssue(issue.fingerprint, "fixing", { prRetryCount: nextRetry, blockReason: action.reason, updatedAt: nowIso });
      const retryRes = await handlePrRetry({
        action, issue, repoRoot, worktreeDir, branchName, baseBranch, prNumber, retryAttempt: nextRetry, options, gitRunner, ghRunner,
      });
      issue = ledger.transitionIssue(issue.fingerprint, "pr_open", {
        prRetryCount: nextRetry, blockReason: retryRes.ok ? null : retryRes.error, updatedAt: nowIso,
      });
      if (!retryRes.ok && nextRetry >= maxRetries) {
        return closePrAndCooldown({ ledger, issue, repoRoot, worktreeDir, prNumber, prUrl, reason: `pr_retries_exhausted:${retryRes.error}`, nowMs, gitRunner, ghRunner });
      }
      continue;
    }

    if (action.kind === "ready_to_merge") {
      const mergeRes = await runGh(
        worktreeDir ?? repoRoot,
        ["pr", "merge", String(prNumber), "--squash", "--match-head-commit", action.headRefOid],
        ghRunner,
      );
      if (mergeRes.exitCode === 0) {
        const verified = await verifyPrMerged(worktreeDir ?? repoRoot, prNumber, ghRunner);
        if (verified.merged) {
          ledger.transitionIssue(issue.fingerprint, "merged", { mergeCommitSha: verified.mergeCommitSha, blockReason: null, updatedAt: nowIso });
          await cleanupAfterMerge(repoRoot, worktreeDir, branchName, gitRunner);
          return { status: "merged", fingerprint: issue.fingerprint, prNumber, prUrl, mergeCommitSha: verified.mergeCommitSha };
        }
      }
    }
    if (action.kind === "pending" && action.reason.startsWith("ci_checks_unavailable:")) {
      lastPendingReason = action.reason;
    }
    if (round + 1 < maxPollRounds && pollIntervalMs > 0) await sleepFn(pollIntervalMs);
  }
  return { status: "pr_open", fingerprint: issue.fingerprint, prNumber, prUrl, reason: lastPendingReason };
}

export async function shipRepairPr(
  ledger: EvolutionLedgerStore,
  issueInput: EvolutionIssueRecord,
  worktreeInfo: RepairWorktreeInfo,
  options: ShipPrOptions = {},
): Promise<ShipPrResult> {
  assertEvolutionBranch(worktreeInfo.branchName);
  const repoRoot = path.resolve(options.repoRoot ?? resolveEvolutionRepoRoot());
  const gitRunner = options.gitRunner ?? defaultCommandRunner;
  const ghRunner = options.ghRunner ?? defaultCommandRunner;
  const nowFn = options.nowFn ?? (() => Date.now());
  const leaseKey = `repair:${issueInput.fingerprint}`;
  const leaseTtl = options.leaseTtlSeconds ?? 180;

  let ownLeaseToken: string | null = null;
  if (!worktreeInfo.leaseToken) {
    const acquired = ledger.acquireLease(leaseKey, leaseTtl, new Date(nowFn()).toISOString());
    if (!acquired.acquired) return { status: "lease_busy", fingerprint: issueInput.fingerprint, holder: acquired.holder };
    ownLeaseToken = acquired.ownerToken;
  }
  const activeLeaseToken = worktreeInfo.leaseToken ?? ownLeaseToken!;

  try {
    let issue = ledger.getIssue(issueInput.fingerprint);
    if (!issue) throw new Error(`Issue not found: ${issueInput.fingerprint}`);
    const maxOpen = options.maxConcurrentOpenPrs ?? MAX_CONCURRENT_OPEN_PRS;
    if (issue.status !== "pr_open" && ledger.countOpenPrIssues() >= maxOpen) {
      const openPrCount = ledger.countOpenPrIssues();
      if (issue.status === "fixing") {
        persistDeferredFixingState(ledger, issue.fingerprint, {
          branchName: worktreeInfo.branchName,
          blockReason: FLOW_CONTROL_CAPPED_BLOCK_REASON,
          attemptCount: worktreeInfo.attemptCount,
          strategyEscalation: worktreeInfo.strategyEscalation,
          updatedAt: new Date(nowFn()).toISOString(),
        });
      }
      return { status: "flow_control_capped", fingerprint: issue.fingerprint, openPrCount };
    }

    const pushRes = await pushEvolutionBranch({
      worktreeDir: worktreeInfo.worktreeDir, branchName: worktreeInfo.branchName,
      issue, gitRunner, onPrePushFailure: options.onPrePushFailure,
    });
    if (!pushRes.ok) {
      await cleanupEvolutionWorktree(repoRoot, worktreeInfo.worktreeDir, gitRunner);
      const nowMs = nowFn();
      if (issue.status === "fixing") {
        ledger.transitionIssue(issue.fingerprint, "cooled_down", {
          attemptCount: worktreeInfo.attemptCount, strategyEscalation: worktreeInfo.strategyEscalation,
          blockReason: pushRes.error, cooldownUntil: new Date(nowMs + COOLDOWN_DURATION_MS).toISOString(), updatedAt: new Date(nowMs).toISOString(),
        });
      }
      return { status: "cooled_down", fingerprint: issue.fingerprint, prNumber: null, prUrl: null, blockReason: pushRes.error, prClosed: false };
    }

    let changedFiles = worktreeInfo.verification.changedFiles;
    if (changedFiles.length === 0) {
      const diffFilesRes = await runGit(
        worktreeInfo.worktreeDir,
        ["diff", "--name-only", `${worktreeInfo.baseCommit}..HEAD`],
        gitRunner,
      );
      if (diffFilesRes.exitCode === 0) {
        changedFiles = diffFilesRes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      }
    }
    const judgeCoreTouched =
      Boolean(worktreeInfo.verification.touchesJudgeCore) || touchesJudgeCorePaths(changedFiles);
    const reproDraftMode = Boolean(
      (options.reproPrDraftMode ?? worktreeInfo.reproPrDraftMode) &&
        worktreeInfo.verification.reproEvidence?.mode === "diff_verified_repro",
    );
    const mustCreateDraft = judgeCoreTouched || reproDraftMode;

    const existing = await findExistingOpenPr(worktreeInfo.worktreeDir, worktreeInfo.branchName, ghRunner);
    const pr =
      existing ??
      (await createNonDraftPr({
        cwd: worktreeInfo.worktreeDir,
        baseBranch: options.baseBranch ?? "main",
        branchName: worktreeInfo.branchName,
        title: `fix(${issue.suite}): ${issue.title.slice(0, 72)}`,
        body: formatRepairPrBody(issue, worktreeInfo.branchName, {
          changedFiles,
          reproEvidence: worktreeInfo.verification.reproEvidence ?? null,
          judgeCoreTouched,
        }),
        draft: mustCreateDraft,
        ghRunner,
      }));

    if (mustCreateDraft) {
      const blockReason = judgeCoreTouched
        ? JUDGE_CODE_HUMAN_REVIEW_BLOCK_REASON
        : REPRO_DRAFT_HUMAN_REVIEW_BLOCK_REASON;
      const nowIso = new Date(nowFn()).toISOString();
      if (issue.status === "fixing" || issue.status === "pr_open") {
        ledger.transitionIssue(issue.fingerprint, "cooled_down", {
          attemptCount: worktreeInfo.attemptCount,
          strategyEscalation: worktreeInfo.strategyEscalation,
          branchName: worktreeInfo.branchName,
          prNumber: pr.number,
          prUrl: pr.url,
          blockReason,
          cooldownUntil: null,
          updatedAt: nowIso,
        });
      }
      return {
        status: "cooled_down",
        fingerprint: issue.fingerprint,
        prNumber: pr.number,
        prUrl: pr.url,
        blockReason,
        prClosed: false,
      };
    }

    if (issue.status === "fixing") {
      issue = ledger.transitionIssue(issue.fingerprint, "pr_open", {
        attemptCount: worktreeInfo.attemptCount, strategyEscalation: worktreeInfo.strategyEscalation,
        branchName: worktreeInfo.branchName, prNumber: pr.number, prUrl: pr.url, blockReason: null, updatedAt: new Date(nowFn()).toISOString(),
      });
    }

    return await advanceOpenPr({
      ledger, issue, repoRoot, worktreeDir: worktreeInfo.worktreeDir,
      branchName: worktreeInfo.branchName, prNumber: pr.number, prUrl: pr.url, options,
    });
  } finally {
    ledger.releaseLease(leaseKey, activeLeaseToken);
  }
}

export async function syncOpenPrs(ledger: EvolutionLedgerStore, options: ShipPrOptions = {}): Promise<ShipPrResult[]> {
  const repoRoot = path.resolve(options.repoRoot ?? resolveEvolutionRepoRoot());
  const gitRunner = options.gitRunner ?? defaultCommandRunner;
  const ghRunner = options.ghRunner ?? defaultCommandRunner;
  const nowFn = options.nowFn ?? (() => Date.now());
  const maxOpen = options.maxConcurrentOpenPrs ?? MAX_CONCURRENT_OPEN_PRS;
  const results: ShipPrResult[] = [];

  for (const issue of ledger.listIssues({ status: "cooled_down" })) {
    if (issue.blockReason !== EXTERNAL_PROTECTION_BLOCK_REASON || !issue.prNumber || !issue.branchName) continue;
    const inspection = await inspectPr(repoRoot, issue.prNumber, ghRunner);
    if (inspection.checksUnavailable) continue;
    const evalAction = evaluatePrState({
      view: inspection.view,
      checks: inspection.checks,
      checksUnavailable: inspection.checksUnavailable,
      checksError: inspection.checksError,
      prOpenedAtMs: Date.parse(issue.updatedAt) || nowFn(),
      ciPendingSinceMs: null,
      nowMs: nowFn(),
    });
    if (evalAction.kind !== "external_protection_blocked") {
      ledger.transitionIssue(issue.fingerprint, "pr_open", { blockReason: null, updatedAt: new Date(nowFn()).toISOString() });
    }
  }

  for (const issue of ledger.listIssues({ status: "pr_open" })) {
    if (!issue.prNumber || !issue.branchName) continue;
    const leaseKey = `repair:${issue.fingerprint}`;
    const acquired = ledger.acquireLease(leaseKey, options.leaseTtlSeconds ?? 180, new Date(nowFn()).toISOString());
    if (!acquired.acquired) {
      results.push({ status: "lease_busy", fingerprint: issue.fingerprint, holder: acquired.holder });
      continue;
    }
    try {
      results.push(await advanceOpenPr({
        ledger, issue, repoRoot, worktreeDir: null, branchName: issue.branchName,
        prNumber: issue.prNumber, prUrl: issue.prUrl, options: { ...options, maxPollRounds: options.maxPollRounds ?? 2 },
      }));
    } finally {
      ledger.releaseLease(leaseKey, acquired.ownerToken);
    }
  }

  if (ledger.countOpenPrIssues() < maxOpen) {
    for (const issue of listDeferredReadyForPrIssues(ledger)) {
      if (ledger.countOpenPrIssues() >= maxOpen) break;
      if (!issue.branchName) continue;
      let attached: { worktreeDir: string; branchName: string; headCommitSha: string; createdTemp: boolean } | null = null;
      try {
        const tempWt = path.join(repoRoot, ".worktree", `evolve-ship-${fingerprintSlug12(issue.fingerprint)}-${Date.now()}`);
        attached = await attachWorktreeToExistingBranch({
          repoRoot, branchName: issue.branchName, worktreeDir: tempWt,
          prepareDeps: false, skipFetch: options.skipFetch, runner: gitRunner,
        });
        const baseCommit = await resolveBaseCommit(repoRoot, options.baseBranch ? `origin/${options.baseBranch}` : "origin/main", gitRunner);
        const worktreeInfo: RepairWorktreeInfo = {
          fingerprint: issue.fingerprint, suite: issue.suite, branchName: attached.branchName,
          worktreeDir: attached.worktreeDir, baseCommit, headCommitSha: attached.headCommitSha,
          attemptCount: Math.max(1, issue.attemptCount), providerUsed: options.defaultProvider ?? "codex",
          strategyEscalation: issue.strategyEscalation,
          verification: {
            ok: true, failedStep: null, diagnostics: ["deferred_ready_for_pr_resumed"],
            leakedFindings: [], changedFiles: [], redToGreenVerified: true, coreAnchorsPassed: true,
          },
        };
        const shipRes = await shipRepairPr(ledger, issue, worktreeInfo, { ...options, maxPollRounds: options.maxPollRounds ?? 2 });
        results.push(shipRes);
        if (
          attached.createdTemp &&
          (shipRes.status === "pr_open" || shipRes.status === "lease_busy" || shipRes.status === "flow_control_capped")
        ) {
          await cleanupEvolutionWorktree(repoRoot, attached.worktreeDir, gitRunner);
        }
      } catch (err) {
        if (attached?.createdTemp) await cleanupEvolutionWorktree(repoRoot, attached.worktreeDir, gitRunner);
        const reason = `deferred_pr_ship_failed:${(err instanceof Error ? err.message : String(err)).slice(0, 260)}`;
        const nowMs = nowFn();
        ledger.transitionIssue(issue.fingerprint, "cooled_down", {
          blockReason: reason, cooldownUntil: new Date(nowMs + COOLDOWN_DURATION_MS).toISOString(), updatedAt: new Date(nowMs).toISOString(),
        });
        results.push({ status: "cooled_down", fingerprint: issue.fingerprint, prNumber: null, prUrl: null, blockReason: reason, prClosed: false });
      }
    }
  }
  return results;
}
