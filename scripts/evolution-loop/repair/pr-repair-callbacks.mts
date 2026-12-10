import fs from "node:fs";
import path from "node:path";
import { redactSensitiveText } from "../harvester/paths.mts";
import { resolveEvolutionRepoRoot } from "../ledger/store.mts";
import type { EvolutionIssueRecord } from "../types.mts";
import {
  assertEvolutionBranch,
  attachWorktreeToExistingBranch,
  cleanupEvolutionWorktree,
  defaultCommandRunner,
  fingerprintSlug12,
  runGit,
  type CommandRunner,
} from "./git-ops.mts";
import type { GhPrCheck } from "./pr-inspect.mts";
import {
  scanDiffForLeaks,
  verifyCandidateWorktree,
  type CandidateEvalRunner,
  type VerifyChecksRunner,
} from "./verify.mts";
import {
  buildFullAccessAgentCommand,
  defaultAgentExecutor,
  ensureCleanCommitAheadOfBase,
  otherProvider,
  type AgentExecutor,
  type AgentProvider,
} from "./worker.mts";

export interface PrRepairCallbackContext {
  issue: EvolutionIssueRecord;
  worktreeDir: string;
  branchName: string;
  kind: "pre_push" | "conflict" | "ci_failure";
  diagnostics: string;
  failedChecks?: GhPrCheck[];
  retryAttempt?: number;
  repoRoot?: string;
  baseBranch?: string;
  provider?: AgentProvider;
  gitRunner?: CommandRunner;
  agentExecutor?: AgentExecutor;
  runChecks?: VerifyChecksRunner;
  evalRunner?: CandidateEvalRunner;
  evalHome?: string;
  skipVerify?: boolean;
}

export interface PrRepairCallbackResult {
  ok: boolean;
  fixed?: boolean;
  reason?: string;
  diagnostics?: string;
  commitSha?: string;
}

export type PrRepairCallback = (ctx: PrRepairCallbackContext) => Promise<PrRepairCallbackResult>;

export function selectPrRetryProvider(
  retryAttempt: number,
  defaultProvider: AgentProvider = "codex",
): AgentProvider {
  return retryAttempt <= 1 ? defaultProvider : otherProvider(defaultProvider);
}

function hasStandardRepoCheckScripts(worktreeDir: string): boolean {
  const pkgPath = path.join(worktreeDir, "package.json");
  if (!fs.existsSync(pkgPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, unknown> };
    return typeof parsed.scripts?.typecheck === "string" && typeof parsed.scripts?.lint === "string";
  } catch {
    return false;
  }
}

async function isRebaseInProgress(worktreeDir: string, gitRunner: CommandRunner): Promise<boolean> {
  for (const marker of ["rebase-merge", "rebase-apply"]) {
    const res = await runGit(worktreeDir, ["rev-parse", "--git-path", marker], gitRunner);
    if (res.exitCode === 0 && res.stdout.trim()) {
      const target = path.resolve(worktreeDir, res.stdout.trim());
      if (fs.existsSync(target)) return true;
    }
  }
  return false;
}

function findFilesWithConflictMarkers(worktreeDir: string, files: string[]): string[] {
  const marked: string[] = [];
  for (const rel of files) {
    const abs = path.join(worktreeDir, rel);
    if (!fs.existsSync(abs)) continue;
    try {
      const content = fs.readFileSync(abs, "utf8");
      if (/^<<<<<<<\s/m.test(content) || /^=======$/m.test(content) || /^>>>>>>>\s/m.test(content)) {
        marked.push(rel);
      }
    } catch {
      // ignore binary/unreadable
    }
  }
  return marked;
}

function buildCiRepairPrompt(ctx: PrRepairCallbackContext, attempt: number): string {
  const failedSummary = (ctx.failedChecks ?? [])
    .map((c) => `- ${c.name}: bucket=${c.bucket}, state=${c.state}${c.link ? `, link=${c.link}` : ""}`)
    .join("\n");
  return [
    `Autonomous PR CI failure repair (retry ${attempt}) on branch ${ctx.branchName}.`,
    `You have full access to edit code, config, evals, and docs in this worktree.`,
    `Never commit local home paths (/Users/, /home/, ~/.runweave/) or secrets/tokens.`,
    `Issue: ${ctx.issue.fingerprint} | suite=${ctx.issue.suite} | title=${ctx.issue.title}`,
    ...(failedSummary ? [`Failed CI checks:\n${failedSummary}`] : []),
    `CI failure logs / diagnostics:\n${redactSensitiveText(ctx.diagnostics).slice(0, 3500)}`,
    `Fix the root cause of the failing CI check(s), verify locally, and commit cleanly on ${ctx.branchName}.`,
  ].join("\n");
}

function buildConflictRepairPrompt(
  ctx: PrRepairCallbackContext,
  conflictedFiles: string[],
  attempt: number,
): string {
  const baseBranch = ctx.baseBranch ?? "main";
  return [
    `Autonomous PR rebase conflict resolution (retry ${attempt}) on branch ${ctx.branchName} onto origin/${baseBranch}.`,
    `You have full access to resolve merge conflicts cleanly without dropping either upstream or repair intent.`,
    `Never commit local home paths (/Users/, /home/, ~/.runweave/) or secrets/tokens.`,
    `Issue: ${ctx.issue.fingerprint} | suite=${ctx.issue.suite} | title=${ctx.issue.title}`,
    ...(conflictedFiles.length > 0 ? [`Conflicted files:\n${conflictedFiles.map((f) => `- ${f}`).join("\n")}`] : []),
    `Rebase diagnostics:\n${redactSensitiveText(ctx.diagnostics).slice(0, 2000)}`,
    `Resolve all conflicts, remove all conflict markers, stage files, and complete \`git -c core.editor=true rebase --continue\`.`,
  ].join("\n");
}

export async function defaultCiFailureRepair(ctx: PrRepairCallbackContext): Promise<PrRepairCallbackResult> {
  assertEvolutionBranch(ctx.branchName);
  const gitRunner = ctx.gitRunner ?? defaultCommandRunner;
  const repoRoot = path.resolve(ctx.repoRoot ?? resolveEvolutionRepoRoot());
  let activeWt = ctx.worktreeDir;
  let tempWtToCleanup: string | null = null;

  if (!activeWt || !fs.existsSync(activeWt)) {
    const tempPath = path.join(
      repoRoot,
      ".worktree",
      `evolve-ci-${fingerprintSlug12(ctx.issue.fingerprint)}-${Date.now()}`,
    );
    const attached = await attachWorktreeToExistingBranch({
      repoRoot,
      branchName: ctx.branchName,
      worktreeDir: tempPath,
      preferRemote: true,
      prepareDeps: false,
      runner: gitRunner,
    });
    activeWt = attached.worktreeDir;
    if (attached.createdTemp) tempWtToCleanup = attached.worktreeDir;
  }

  try {
    const beforeRes = await runGit(activeWt, ["rev-parse", "HEAD"], gitRunner);
    const beforeSha = beforeRes.exitCode === 0 ? beforeRes.stdout.trim() : "";
    if (!beforeSha) {
      const reason = "ci_repair_unable_to_read_head";
      return { ok: false, fixed: false, reason, diagnostics: reason };
    }

    const attempt = Math.max(1, ctx.retryAttempt ?? 1);
    const provider = ctx.provider ?? selectPrRetryProvider(attempt);
    const prompt = buildCiRepairPrompt(ctx, attempt);
    const command = buildFullAccessAgentCommand(provider, prompt, activeWt);
    const executor: AgentExecutor =
      ctx.agentExecutor ?? ((agentCtx) => defaultAgentExecutor(agentCtx, gitRunner));

    const execRes = await executor({
      provider,
      command,
      prompt,
      worktreeDir: activeWt,
      branchName: ctx.branchName,
      baseCommit: beforeSha,
      attempt,
      issue: ctx.issue,
      livingCase: null,
      priorFailureLogs: [ctx.diagnostics],
    });
    if (!execRes.ok) {
      const reason = execRes.error ?? `${provider}_ci_repair_failed`;
      return { ok: false, fixed: false, reason, diagnostics: reason };
    }

    const commitMsg = `fix(${ctx.issue.suite}): resolve CI failure [${fingerprintSlug12(ctx.issue.fingerprint)}]`;
    const commitOutcome = await ensureCleanCommitAheadOfBase(
      activeWt,
      ctx.branchName,
      beforeSha,
      ctx.issue,
      gitRunner,
      commitMsg,
    );
    if (!commitOutcome.ok) {
      return { ok: false, fixed: false, reason: commitOutcome.reason, diagnostics: commitOutcome.reason };
    }

    const runChecks: VerifyChecksRunner | undefined =
      ctx.runChecks ??
      (hasStandardRepoCheckScripts(activeWt)
        ? undefined
        : async () => ({ ok: true, diagnostics: ["clean_diff_check: ok"] }));

    const verification = await verifyCandidateWorktree({
      worktreeDir: activeWt,
      baseCommit: beforeSha,
      issue: ctx.issue,
      repoRoot,
      evalHome: ctx.evalHome,
      prepareDeps: false,
      runChecks,
      evalRunner: ctx.evalRunner,
      commandRunner: gitRunner,
      allowBaselinePass: true,
      skipEval: ctx.skipVerify ?? !ctx.evalRunner,
    });
    if (!verification.ok) {
      await runGit(activeWt, ["reset", "--hard", beforeSha], gitRunner);
      const reason = `ci_repair_verify_failed:${verification.failedStep ?? "unknown"}`;
      return {
        ok: false,
        fixed: false,
        reason,
        diagnostics: `${reason}: ${verification.diagnostics.join(" | ")}`,
      };
    }

    return {
      ok: true,
      fixed: true,
      commitSha: commitOutcome.headCommitSha,
      diagnostics: `ci_repaired(${provider}): ${commitOutcome.headCommitSha.slice(0, 12)}`,
    };
  } finally {
    if (tempWtToCleanup) {
      await cleanupEvolutionWorktree(repoRoot, tempWtToCleanup, gitRunner);
    }
  }
}

export async function defaultConflictRepair(ctx: PrRepairCallbackContext): Promise<PrRepairCallbackResult> {
  assertEvolutionBranch(ctx.branchName);
  const gitRunner = ctx.gitRunner ?? defaultCommandRunner;
  const activeWt = ctx.worktreeDir;
  const baseBranch = ctx.baseBranch ?? "main";
  const attempt = Math.max(1, ctx.retryAttempt ?? 1);
  const provider = ctx.provider ?? selectPrRetryProvider(attempt);

  const unmergedRes = await runGit(activeWt, ["diff", "--name-only", "--diff-filter=U"], gitRunner);
  const conflictedFiles = unmergedRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const headRes = await runGit(activeWt, ["rev-parse", "HEAD"], gitRunner);
  const baseCommit = headRes.exitCode === 0 ? headRes.stdout.trim() : `origin/${baseBranch}`;

  const prompt = buildConflictRepairPrompt(ctx, conflictedFiles, attempt);
  const command = buildFullAccessAgentCommand(provider, prompt, activeWt);
  const executor: AgentExecutor =
    ctx.agentExecutor ?? ((agentCtx) => defaultAgentExecutor(agentCtx, gitRunner));

  const execRes = await executor({
    provider,
    command,
    prompt,
    worktreeDir: activeWt,
    branchName: ctx.branchName,
    baseCommit,
    attempt,
    issue: ctx.issue,
    livingCase: null,
    priorFailureLogs: [ctx.diagnostics],
  });
  if (!execRes.ok) {
    const reason = execRes.error ?? `${provider}_conflict_repair_failed`;
    return { ok: false, fixed: false, reason, diagnostics: reason };
  }

  for (let step = 0; step < 5 && (await isRebaseInProgress(activeWt, gitRunner)); step += 1) {
    const remRes = await runGit(activeWt, ["diff", "--name-only", "--diff-filter=U"], gitRunner);
    const remaining = remRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const filesToScan = remaining.length > 0 ? remaining : conflictedFiles;
    const stillMarked = findFilesWithConflictMarkers(activeWt, filesToScan);
    if (stillMarked.length > 0) {
      const reason = `conflict_markers_remain:${stillMarked.join(",")}`;
      return { ok: false, fixed: false, reason, diagnostics: reason };
    }
    const addRes = await runGit(activeWt, ["add", "-A"], gitRunner);
    if (addRes.exitCode !== 0) {
      const reason = `conflict_git_add_failed:${(addRes.stderr || addRes.stdout).trim().slice(0, 300)}`;
      return { ok: false, fixed: false, reason, diagnostics: reason };
    }
    const stagedDiff = await runGit(activeWt, ["diff", "--cached", "--unified=0"], gitRunner);
    const leaks = scanDiffForLeaks(stagedDiff.stdout);
    if (leaks.length > 0) {
      const reason = `privacy_leak_scan_blocked_conflict_repair:${leaks.map((l) => l.kind).join(",")}`;
      return { ok: false, fixed: false, reason, diagnostics: reason };
    }
    const contRes = await runGit(activeWt, ["-c", "core.editor=true", "rebase", "--continue"], gitRunner);
    if (contRes.exitCode !== 0) {
      const reason = `rebase_continue_failed:${(contRes.stderr || contRes.stdout).trim().slice(0, 400)}`;
      return { ok: false, fixed: false, reason, diagnostics: reason };
    }
  }

  if (await isRebaseInProgress(activeWt, gitRunner)) {
    const reason = "rebase_still_in_progress_after_conflict_repair";
    return { ok: false, fixed: false, reason, diagnostics: reason };
  }

  const finalDiff = await runGit(activeWt, ["diff", "--unified=0", `origin/${baseBranch}..HEAD`], gitRunner);
  const finalLeaks = scanDiffForLeaks(finalDiff.stdout);
  if (finalLeaks.length > 0) {
    const reason = `privacy_leak_scan_blocked_conflict_repair:${finalLeaks.map((l) => l.kind).join(",")}`;
    return { ok: false, fixed: false, reason, diagnostics: reason };
  }

  return { ok: true, fixed: true, diagnostics: `conflict_repaired(${provider})` };
}

export const DEFAULT_CI_REPAIR_CALLBACK: PrRepairCallback = defaultCiFailureRepair;
export const DEFAULT_CONFLICT_REPAIR_CALLBACK: PrRepairCallback = defaultConflictRepair;
