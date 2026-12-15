import path from "node:path";
import { findLivingCaseDoc } from "../harvester/living-corpus.mts";
import { resolveEvolutionRepoRoot, type EvolutionLedgerStore } from "../ledger/store.mts";
import type { EvolutionIssueRecord, LeaseRecord, LivingCaseRecord } from "../types.mts";
import { extractAgentExitDiagnostic, inspectAgyTranscriptFailure } from "./exit-diagnostics.mts";
import {
  assertEvolutionBranch,
  buildEvolutionBranchName,
  cleanupEvolutionWorktree,
  defaultCommandRunner,
  ensureWorktreeForBranch,
  fingerprintSlug12,
  runGit,
  type CommandRunner,
} from "./git-ops.mts";
import {
  buildReproScriptRelPath,
  extractExpectedReproFeatures,
  isStaticSnapshotLivingCase,
  REPRO_BASELINE_EXIT_CODE,
  scanDiffForLeaks,
  verifyCandidateWorktree,
  type CandidateEvalRunner,
  type EvalRunnerOutcome,
  type VerifyCandidateResult,
  type VerifyChecksRunner,
} from "./verify.mts";

export type AgentProvider = "codex" | "agy";
export type AgyEffort = "low" | "medium" | "high";
export const DEFAULT_FIXED_AGY_REPAIR_MODEL = "gemini-4-neon-high";
export interface FullAccessAgentCommand {
  bin: AgentProvider;
  args: string[];
}

export function buildFullAccessAgentCommand(
  provider: AgentProvider,
  prompt: string,
  cwd: string,
  options?: { agyModel?: string; agyEffort?: AgyEffort },
): FullAccessAgentCommand {
  if (provider === "codex") {
    return {
      bin: "codex",
      args: [
        "exec", "--dangerously-bypass-hook-trust", "--sandbox", "danger-full-access",
        "--config", 'approval_policy="never"', "--ephemeral", "-C", cwd, prompt,
      ],
    };
  }
  const model = options?.agyModel?.trim() || DEFAULT_FIXED_AGY_REPAIR_MODEL;
  const effort = options?.agyEffort ?? "high";
  return {
    bin: "agy",
    args: ["-p", prompt, "--dangerously-skip-permissions", "--model", model, "--effort", effort],
  };
}

export interface AgentExecutorContext {
  provider: AgentProvider;
  command: FullAccessAgentCommand;
  prompt: string;
  worktreeDir: string;
  branchName: string;
  baseCommit: string;
  attempt: number;
  issue: EvolutionIssueRecord;
  livingCase: LivingCaseRecord | null;
  priorFailureLogs: string[];
  timeoutMs?: number;
}

export interface AgentExecutorResult {
  ok: boolean;
  summary?: string;
  error?: string;
}

export type AgentExecutor = (ctx: AgentExecutorContext) => Promise<AgentExecutorResult>;

export interface RepairWorktreeInfo {
  fingerprint: string;
  suite: EvolutionIssueRecord["suite"];
  branchName: string;
  worktreeDir: string;
  baseCommit: string;
  headCommitSha: string;
  attemptCount: number;
  providerUsed: AgentProvider;
  strategyEscalation: string | null;
  verification: VerifyCandidateResult;
  leaseToken?: string;
  reproPrDraftMode?: boolean;
}

export type RepairIssueResult =
  | { status: "lease_busy"; fingerprint: string; holder: LeaseRecord }
  | { status: "ready_for_pr"; worktree: RepairWorktreeInfo }
  | {
      status: "cooled_down";
      fingerprint: string;
      attemptCount: number;
      blockReason: string;
      strategyEscalation: string | null;
      cooldownUntil: string;
      diagnostics: string[];
    };

export interface RepairWorkerOptions {
  repoRoot?: string;
  baseRef?: string;
  evalHome?: string;
  defaultProvider?: AgentProvider;
  agyModel?: string;
  agyEffort?: AgyEffort;
  agentTimeoutMs?: number;
  deadlineMs?: number;
  reproPrDraftMode?: boolean;
  baselineSuiteCache?: Map<string, EvalRunnerOutcome>;
  maxAttempts?: number;
  cooldownHours?: number;
  leaseTtlSeconds?: number;
  existingLeaseToken?: string;
  keepLeaseOnReady?: boolean;
  keepFailedWorktree?: boolean;
  prepareDeps?: boolean;
  skipFetch?: boolean;
  reproCommand?: string;
  logPaths?: string[];
  agentExecutor?: AgentExecutor;
  runChecks?: VerifyChecksRunner;
  evalRunner?: CandidateEvalRunner;
  commandRunner?: CommandRunner;
  allowBaselinePass?: boolean;
  skipEval?: boolean;
  nowIso?: string;
}

const HOUR_MS = 60 * 60 * 1000;
export const otherProvider = (p: AgentProvider): AgentProvider => (p === "codex" ? "agy" : "codex");

function selectAttemptProvider(
  attemptIndex: number,
  defaultProvider: AgentProvider,
  initialEscalation: string | null,
): { provider: AgentProvider; escalation: string | null } {
  const first = initialEscalation === "switch_heterogeneous_model" ? otherProvider(defaultProvider) : defaultProvider;
  if (attemptIndex === 1) return { provider: first, escalation: initialEscalation };
  if (attemptIndex === 2) return { provider: otherProvider(first), escalation: "switch_heterogeneous_model" };
  return {
    provider: otherProvider(first),
    escalation: initialEscalation === "switch_heterogeneous_model" ? "deep_root_cause_audit" : "switch_heterogeneous_model",
  };
}

export interface ReproPromptContract {
  scriptRelPath: string;
  expectedFeatures: string[];
}

export function buildRepairPrompt(params: {
  issue: EvolutionIssueRecord;
  livingCase: LivingCaseRecord | null;
  branchName: string;
  reproCommand?: string;
  logPaths?: string[];
  attempt: number;
  priorFailureLogs: string[];
  reproContract?: ReproPromptContract | null;
}): string {
  const { issue, livingCase, branchName, reproCommand, logPaths, attempt, priorFailureLogs, reproContract } = params;
  const lines = [
    `Autonomous full-access repair task (attempt ${attempt}) on branch ${branchName}.`,
    `You have full access to edit product code, eval suites/assertions, scripts, and docs.`,
    `Never commit local home paths (/Users/, /home/, ~/.runweave/) or secrets/tokens.`,
    `Issue: ${issue.fingerprint} | suite=${issue.suite} | class=${issue.failureClass} | rootCause=${issue.rootCauseKey}`,
    `Title: ${issue.title}`,
  ];
  if (livingCase) {
    lines.push(`Living case: ${livingCase.caseId} (origin=${livingCase.originKind}, oracle=${livingCase.oracleKind})`);
    if (livingCase.snapshotPath) lines.push(`Snapshot: ${livingCase.snapshotPath}`);
  }
  if (reproContract) {
    lines.push(
      `Diff-Verified Repro Contract (REQUIRED because living case is a static disk snapshot):`,
      `- Commit both a minimal product/code fix AND a deterministic repro script at: ${reproContract.scriptRelPath}`,
      `- Use self-contained sanitized in-repo fixture data only; NEVER reference git/branch/worktree paths, evalHome, or local home paths.`,
      `- Import ONLY modules and named exports that ALREADY exist in baseCommit (no dynamic import(), require(), or new-export imports).`,
      `- On unfixed baseline, \`pnpm --dir backend exec tsx ../${reproContract.scriptRelPath}\` MUST exit with code ${REPRO_BASELINE_EXIT_CODE} and print single-line sentinel: REPRO_FAILED:${issue.fingerprint}:<feature> where <feature> is one of [${reproContract.expectedFeatures.join(", ")}].`,
      `- On your fixed candidate branch, the same command MUST exit with code 0 and print single-line sentinel: REPRO_PASSED:${issue.fingerprint}.`,
    );
  }
  if (reproCommand) lines.push(`Repro command: ${reproCommand}`);
  if (logPaths?.length) lines.push(`Logs:\n${logPaths.map((p) => `- ${p}`).join("\n")}`);
  if (priorFailureLogs.length > 0) {
    lines.push(`Prior failure diagnostics:`, ...priorFailureLogs.map((l, i) => `Attempt ${i + 1}: ${l}`));
  }
  lines.push(`Reproduce, apply the minimal root-cause fix, verify green, and commit cleanly on ${branchName}.`);
  return lines.join("\n");
}

export { extractAgentExitDiagnostic, inspectAgyTranscriptFailure };

const DEFAULT_AGENT_TIMEOUT_MS = 600_000;

export async function defaultAgentExecutor(
  ctx: AgentExecutorContext,
  runner: CommandRunner,
  options?: { agyBrainDir?: string },
): Promise<AgentExecutorResult> {
  const timeoutMs = Math.max(100, ctx.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS);
  const startedAtMs = Date.now();
  const res = await runner(ctx.command.bin, ctx.command.args, { cwd: ctx.worktreeDir, timeoutMs });
  if (res.timedOut) {
    return {
      ok: false,
      error: `${ctx.provider} timed_out after ${Math.round(timeoutMs / 1000)}s (${res.signal ?? "SIGTERM"})`,
    };
  }
  if (res.exitCode !== 0) {
    const tail = extractAgentExitDiagnostic(ctx, res, {
      startedAtMs,
      agyBrainDir: options?.agyBrainDir,
    });
    return { ok: false, error: `${ctx.provider} exited ${res.exitCode}: ${tail}` };
  }
  return { ok: true, summary: res.stdout.trim().slice(0, 600) };
}

export async function ensureCleanCommitAheadOfBase(
  worktreeDir: string,
  branchName: string,
  baseCommit: string,
  issue: EvolutionIssueRecord,
  runner: CommandRunner,
  commitMessage?: string,
): Promise<{ ok: true; headCommitSha: string } | { ok: false; reason: string }> {
  assertEvolutionBranch(branchName);
  const statusRes = await runGit(worktreeDir, ["status", "--porcelain"], runner);
  if (statusRes.exitCode !== 0) return { ok: false, reason: `git status failed: ${statusRes.stderr.trim()}` };
  if (statusRes.stdout.trim().length > 0) {
    const addRes = await runGit(worktreeDir, ["add", "-A"], runner);
    if (addRes.exitCode !== 0) return { ok: false, reason: `git add failed: ${addRes.stderr.trim()}` };
    const stagedDiff = await runGit(worktreeDir, ["diff", "--cached", "--unified=0"], runner);
    const leaks = scanDiffForLeaks(stagedDiff.stdout);
    if (leaks.length > 0) {
      await runGit(worktreeDir, ["reset", "HEAD"], runner);
      return { ok: false, reason: `privacy_leak_scan blocked commit: ${leaks.map((l) => `${l.kind}@${l.file ?? "diff"}`).join(", ")}` };
    }
    const msg = commitMessage ?? `fix(${issue.suite}): resolve ${issue.failureClass} [${fingerprintSlug12(issue.fingerprint)}]`;
    const commitRes = await runGit(worktreeDir, ["commit", "--no-verify", "-m", msg], runner);
    if (commitRes.exitCode !== 0) {
      return { ok: false, reason: `git commit failed: ${(commitRes.stderr || commitRes.stdout).trim()}` };
    }
  }
  const headRes = await runGit(worktreeDir, ["rev-parse", "HEAD"], runner);
  const headCommitSha = headRes.exitCode === 0 ? headRes.stdout.trim() : "";
  if (!headCommitSha || headCommitSha === baseCommit) {
    return { ok: false, reason: "agent produced no commits ahead of base" };
  }
  return { ok: true, headCommitSha };
}

export async function runRepairForIssue(
  ledger: EvolutionLedgerStore,
  issueInput: EvolutionIssueRecord,
  options: RepairWorkerOptions = {},
): Promise<RepairIssueResult> {
  const repoRoot = path.resolve(options.repoRoot ?? resolveEvolutionRepoRoot());
  const runner = options.commandRunner ?? defaultCommandRunner;
  const nowIso = options.nowIso ?? new Date().toISOString();
  const leaseKey = `repair:${issueInput.fingerprint}`;
  const leaseTtl = options.leaseTtlSeconds ?? 180;

  let ownLeaseToken: string | null = null;
  if (!options.existingLeaseToken) {
    const acquired = ledger.acquireLease(leaseKey, leaseTtl, nowIso);
    if (!acquired.acquired) return { status: "lease_busy", fingerprint: issueInput.fingerprint, holder: acquired.holder };
    ownLeaseToken = acquired.ownerToken;
  }
  const activeLeaseToken = options.existingLeaseToken ?? ownLeaseToken!;
  let releaseOnExit = Boolean(ownLeaseToken);
  const heartbeatIntervalMs = Math.max(10_000, Math.floor((leaseTtl * 1000) / 3));
  const heartbeat = setInterval(() => {
    try {
      ledger.heartbeatLease(leaseKey, activeLeaseToken, leaseTtl);
    } catch {
      /* ignore */
    }
  }, heartbeatIntervalMs);
  heartbeat.unref();

  const branchName = buildEvolutionBranchName(issueInput.suite, issueInput.fingerprint);
  const worktreeDir = path.join(repoRoot, ".worktree", `evolve-${fingerprintSlug12(issueInput.fingerprint)}-${Date.now()}`);

  try {
    let issue = ledger.getIssue(issueInput.fingerprint);
    if (!issue) throw new Error(`Issue not found in ledger: ${issueInput.fingerprint}`);

    if (issue.status === "detected" || issue.status === "case_ready" || issue.status === "reopened_regression") {
      const clearOld = issue.status === "reopened_regression";
      issue = ledger.transitionIssue(issue.fingerprint, "fixing", {
        branchName,
        ...(clearOld
          ? { prNumber: null, prUrl: null, mergeCommitSha: null, deploymentId: null, deployedRevision: null, deployedAt: null, prRetryCount: 0, blockReason: null }
          : {}),
        updatedAt: nowIso,
      });
    } else if (issue.status !== "fixing") {
      throw new Error(`Cannot repair issue ${issue.fingerprint} in status "${issue.status}"`);
    }

    const livingCase = issue.livingCaseId ? ledger.getLivingCase(issue.livingCaseId) : null;
    const livingCaseDoc =
      !options.evalRunner && options.evalHome && (livingCase?.caseId ?? issue.livingCaseId)
        ? findLivingCaseDoc(
            options.evalHome,
            issue.suite,
            (livingCase?.caseId ?? issue.livingCaseId)!,
            repoRoot,
          )
        : null;
    const reproContract: ReproPromptContract | null = isStaticSnapshotLivingCase(livingCaseDoc)
      ? {
          scriptRelPath: buildReproScriptRelPath(issue.suite, issue.fingerprint),
          expectedFeatures: extractExpectedReproFeatures(issue, livingCaseDoc),
        }
      : null;

    const wt = await ensureWorktreeForBranch({
      repoRoot, worktreeDir, branchName, baseRef: options.baseRef, prepareDeps: options.prepareDeps, skipFetch: options.skipFetch, runner,
    });

    const maxTotalAttempts = Math.max(1, options.maxAttempts ?? 3);
    const defaultProvider: AgentProvider = options.defaultProvider ?? "codex";
    const priorAttempts = Math.max(0, issue.attemptCount);
    const remainingAttempts = Math.max(1, maxTotalAttempts - priorAttempts);
    const executor: AgentExecutor = options.agentExecutor ?? ((ctx) => defaultAgentExecutor(ctx, runner));
    const configuredTimeoutMs = Math.max(100, options.agentTimeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS);
    const minAttemptReserveMs = Math.min(120_000, Math.floor(configuredTimeoutMs / 5));
    const baselineSuiteCache = options.baselineSuiteCache ?? new Map<string, EvalRunnerOutcome>();

    const failureLogs: string[] = [];
    let latestEscalation: string | null = issue.strategyEscalation;
    let totalAttempts = priorAttempts;

    for (let i = 1; i <= remainingAttempts; i += 1) {
      if (options.deadlineMs !== undefined && options.deadlineMs - Date.now() < minAttemptReserveMs) {
        failureLogs.push("repair_time_budget_exhausted: remaining budget insufficient for next attempt");
        break;
      }

      totalAttempts = priorAttempts + i;
      ledger.heartbeatLease(leaseKey, activeLeaseToken, leaseTtl);

      if (i > 1) {
        await runGit(wt.worktreeDir, ["reset", "--hard", wt.baseCommit], runner);
        await runGit(wt.worktreeDir, ["clean", "-fd"], runner);
      }

      const { provider, escalation } = selectAttemptProvider(totalAttempts, defaultProvider, issue.strategyEscalation);
      latestEscalation = escalation;

      const prompt = buildRepairPrompt({
        issue, livingCase, branchName: wt.branchName, reproCommand: options.reproCommand,
        logPaths: options.logPaths, attempt: totalAttempts, priorFailureLogs: failureLogs,
        reproContract,
      });
      const command = buildFullAccessAgentCommand(provider, prompt, wt.worktreeDir, {
        agyModel: options.agyModel,
        agyEffort: options.agyEffort,
      });
      const effectiveTimeoutMs =
        options.deadlineMs !== undefined
          ? Math.max(100, Math.min(configuredTimeoutMs, options.deadlineMs - Date.now()))
          : configuredTimeoutMs;
      const execResult = await executor({
        provider, command, prompt, worktreeDir: wt.worktreeDir, branchName: wt.branchName,
        baseCommit: wt.baseCommit, attempt: totalAttempts, issue, livingCase, priorFailureLogs: [...failureLogs],
        timeoutMs: effectiveTimeoutMs,
      });
      if (!execResult.ok) {
        failureLogs.push(execResult.error ?? `${provider} execution failed`);
        continue;
      }

      const commitOutcome = await ensureCleanCommitAheadOfBase(wt.worktreeDir, wt.branchName, wt.baseCommit, issue, runner);
      if (!commitOutcome.ok) {
        failureLogs.push(commitOutcome.reason);
        continue;
      }

      const verification = await verifyCandidateWorktree({
        worktreeDir: wt.worktreeDir, baseCommit: wt.baseCommit, issue, livingCase,
        repoRoot, prepareDeps: options.prepareDeps, evalHome: options.evalHome,
        runChecks: options.runChecks, evalRunner: options.evalRunner, commandRunner: runner,
        baselineSuiteCache, deadlineMs: options.deadlineMs,
        allowBaselinePass: options.allowBaselinePass, skipEval: options.skipEval,
      });

      if (verification.ok) {
        if (options.keepLeaseOnReady && ownLeaseToken) releaseOnExit = false;
        return {
          status: "ready_for_pr",
          worktree: {
            fingerprint: issue.fingerprint, suite: issue.suite, branchName: wt.branchName,
            worktreeDir: wt.worktreeDir, baseCommit: wt.baseCommit, headCommitSha: commitOutcome.headCommitSha,
            attemptCount: totalAttempts, providerUsed: provider, strategyEscalation: latestEscalation,
            verification, ...(options.keepLeaseOnReady ? { leaseToken: activeLeaseToken } : {}),
            ...(options.reproPrDraftMode !== undefined ? { reproPrDraftMode: options.reproPrDraftMode } : {}),
          },
        };
      }
      failureLogs.push(`verify(${verification.failedStep ?? "failed"}): ${verification.diagnostics.join(" | ")}`);
    }

    if (!options.keepFailedWorktree) await cleanupEvolutionWorktree(repoRoot, wt.worktreeDir, runner);
    const cooldownUntil = new Date(Date.parse(nowIso) + (options.cooldownHours ?? 24) * HOUR_MS).toISOString();
    const blockReason = failureLogs.at(-1)?.slice(0, 300) ?? "repair_attempts_exhausted";
    const finalEscalation = latestEscalation ?? "switch_heterogeneous_model";
    ledger.transitionIssue(issue.fingerprint, "cooled_down", {
      attemptCount: totalAttempts, blockReason, strategyEscalation: finalEscalation,
      cooldownUntil, branchName: null, updatedAt: nowIso,
    });
    return { status: "cooled_down", fingerprint: issue.fingerprint, attemptCount: totalAttempts, blockReason, strategyEscalation: finalEscalation, cooldownUntil, diagnostics: failureLogs };
  } finally {
    clearInterval(heartbeat);
    if (releaseOnExit && ownLeaseToken) ledger.releaseLease(leaseKey, ownLeaseToken);
  }
}
