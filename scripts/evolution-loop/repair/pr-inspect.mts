import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSensitiveText } from "../harvester/paths.mts";
import type { EvolutionIssueRecord } from "../types.mts";
import {
  assertEvolutionBranch,
  cleanupEvolutionWorktree,
  findWorktreeForBranch,
  runGh,
  runGit,
  type CommandRunner,
} from "./git-ops.mts";

export const MAX_CONCURRENT_OPEN_PRS = 3;
export const MAX_PR_RETRIES = 3;
export const MAX_PRE_PUSH_RETRIES = 2;
export const CI_PENDING_TIMEOUT_MS = 45 * 60 * 1000;
export const PR_OPEN_TIMEOUT_MS = 4 * 60 * 60 * 1000;
export const COOLDOWN_DURATION_MS = 24 * 60 * 60 * 1000;
export const EXTERNAL_PROTECTION_BLOCK_REASON = "external_repo_protection_blocked";
export const JUDGE_CODE_HUMAN_REVIEW_BLOCK_REASON = "judge_code_requires_human_review";
export const REPRO_DRAFT_HUMAN_REVIEW_BLOCK_REASON = "repro_draft_requires_human_review";

export interface GhPrView {
  number: number;
  url?: string;
  state: string;
  headRefOid: string;
  mergeable: string | null;
  mergeStateStatus: string | null;
  reviewDecision: string | null;
  statusCheckRollup?: unknown[];
  createdAt?: string;
  updatedAt?: string;
  mergedAt?: string | null;
  mergeCommit?: { oid?: string } | null;
}

export interface GhPrCheck {
  name: string;
  state: string;
  bucket: string;
  link?: string;
}

export interface PrInspection {
  view: GhPrView;
  checks: GhPrCheck[];
  checksUnavailable: boolean;
  checksError: string | null;
}

const CHECKS_UNAVAILABLE_SYMBOL = Symbol("evolution.prChecksUnavailable");
const CHECKS_ERROR_SYMBOL = Symbol("evolution.prChecksError");

interface AnnotatedChecksArray extends Array<GhPrCheck> {
  [CHECKS_UNAVAILABLE_SYMBOL]?: boolean;
  [CHECKS_ERROR_SYMBOL]?: string | null;
}

function isValidGhPrCheck(value: unknown): value is GhPrCheck {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.name === "string" &&
    typeof record.state === "string" &&
    typeof record.bucket === "string"
  );
}

function isNoChecksReportedOutput(stderr: string, stdout: string): boolean {
  return /no checks reported/i.test(`${stderr}\n${stdout}`);
}

function markChecksUnavailable(checks: GhPrCheck[], errorMessage: string): GhPrCheck[] {
  const annotated = checks as AnnotatedChecksArray;
  Object.defineProperty(annotated, CHECKS_UNAVAILABLE_SYMBOL, { value: true, enumerable: false });
  Object.defineProperty(annotated, CHECKS_ERROR_SYMBOL, { value: errorMessage, enumerable: false });
  return checks;
}

export type PrEvaluationAction =
  | { kind: "already_merged"; mergeCommitSha: string | null }
  | { kind: "closed_externally"; reason: string }
  | { kind: "external_protection_blocked"; reason: string }
  | { kind: "needs_rebase_conflict"; reason: string }
  | { kind: "needs_rebase_behind"; reason: string }
  | { kind: "ci_failed"; failedChecks: GhPrCheck[]; reason: string }
  | { kind: "ready_to_merge"; headRefOid: string }
  | { kind: "timeout_close"; reason: string }
  | { kind: "pending"; reason: string };

export const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function parseJsonSafe<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function findExistingOpenPr(
  cwd: string,
  branchName: string,
  ghRunner: CommandRunner,
): Promise<{ number: number; url: string; headRefOid?: string } | null> {
  const res = await runGh(
    cwd,
    ["pr", "list", "--head", branchName, "--state", "open", "--json", "number,url,headRefOid"],
    ghRunner,
  );
  if (res.exitCode !== 0) return null;
  const rows = parseJsonSafe<Array<{ number: number; url: string; headRefOid?: string }>>(res.stdout);
  return Array.isArray(rows) && rows.length > 0 ? rows[0]! : null;
}

export async function createNonDraftPr(params: {
  cwd: string;
  baseBranch: string;
  branchName: string;
  title: string;
  body: string;
  draft?: boolean;
  ghRunner: CommandRunner;
}): Promise<{ number: number; url: string }> {
  assertEvolutionBranch(params.branchName);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rw-evolve-pr-"));
  const bodyFile = path.join(dir, "pr-body.md");
  fs.writeFileSync(bodyFile, `${redactSensitiveText(params.body).trim()}\n`, { mode: 0o600 });
  try {
    const createArgs = [
      "pr", "create", "--base", params.baseBranch, "--head", params.branchName,
      "--label", "auto-evolve", "--title", params.title, "--body-file", bodyFile,
    ];
    if (params.draft) createArgs.push("--draft");
    const res = await runGh(
      params.cwd,
      createArgs,
      params.ghRunner,
    );
    if (res.exitCode !== 0) throw new Error(`gh pr create failed: ${(res.stderr || res.stdout).trim()}`);
    const urlMatch = /https?:\/\/\S+/.exec(res.stdout);
    const prUrl = urlMatch ? urlMatch[0].trim() : res.stdout.trim();
    const numMatch = /\/pull\/(\d+)/.exec(prUrl);
    if (numMatch) return { number: Number(numMatch[1]), url: prUrl };
    const existing = await findExistingOpenPr(params.cwd, params.branchName, params.ghRunner);
    if (existing) return { number: existing.number, url: existing.url };
    throw new Error(`Unable to determine PR number after gh pr create: ${res.stdout.trim()}`);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

export async function inspectPr(
  cwd: string,
  prNumber: number,
  ghRunner: CommandRunner,
): Promise<PrInspection> {
  const viewRes = await runGh(
    cwd,
    [
      "pr", "view", String(prNumber), "--json",
      "number,url,state,headRefOid,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,createdAt,updatedAt,mergedAt,mergeCommit",
    ],
    ghRunner,
  );
  if (viewRes.exitCode !== 0) {
    throw new Error(`gh pr view #${prNumber} failed: ${(viewRes.stderr || viewRes.stdout).trim()}`);
  }
  const view = parseJsonSafe<GhPrView>(viewRes.stdout);
  if (!view || typeof view.state !== "string") throw new Error(`Invalid gh pr view JSON for #${prNumber}`);

  const checksRes = await runGh(cwd, ["pr", "checks", String(prNumber), "--json", "name,state,bucket"], ghRunner);
  const parsedChecks = parseJsonSafe<unknown>(checksRes.stdout);
  const validChecks =
    Array.isArray(parsedChecks) && parsedChecks.every(isValidGhPrCheck) ? parsedChecks : null;
  const stderrTrim = checksRes.stderr.trim();
  const stdoutTrim = checksRes.stdout.trim();
  const rollupCount = Array.isArray(view.statusCheckRollup) ? view.statusCheckRollup.length : 0;

  if (checksRes.exitCode === 0) {
    if (validChecks === null) {
      const errText = redactSensitiveText(stderrTrim || stdoutTrim || "gh_pr_checks_invalid_json").slice(0, 300);
      return { view, checks: markChecksUnavailable([], errText), checksUnavailable: true, checksError: errText };
    }
    if (validChecks.length === 0 && rollupCount > 0) {
      const errText = "gh_pr_checks_empty_with_status_rollup";
      return { view, checks: markChecksUnavailable([], errText), checksUnavailable: true, checksError: errText };
    }
    return { view, checks: validChecks, checksUnavailable: false, checksError: null };
  }

  if (isNoChecksReportedOutput(stderrTrim, stdoutTrim) && rollupCount === 0) {
    return { view, checks: [], checksUnavailable: false, checksError: null };
  }
  if (stderrTrim === "" && validChecks !== null && validChecks.length > 0) {
    return { view, checks: validChecks, checksUnavailable: false, checksError: null };
  }

  const errText = redactSensitiveText(
    stderrTrim || stdoutTrim || `gh_pr_checks_failed_exit_${checksRes.exitCode}`,
  ).slice(0, 300);
  return { view, checks: markChecksUnavailable([], errText), checksUnavailable: true, checksError: errText };
}

export async function verifyPrMerged(
  cwd: string,
  prNumber: number,
  ghRunner: CommandRunner,
): Promise<{ merged: boolean; mergeCommitSha: string | null; mergedAt: string | null }> {
  const res = await runGh(cwd, ["pr", "view", String(prNumber), "--json", "state,mergedAt,mergeCommit"], ghRunner);
  if (res.exitCode !== 0) return { merged: false, mergeCommitSha: null, mergedAt: null };
  const parsed = parseJsonSafe<{ state?: string; mergedAt?: string | null; mergeCommit?: { oid?: string } | null }>(res.stdout);
  return {
    merged: parsed?.state === "MERGED",
    mergeCommitSha: parsed?.mergeCommit?.oid ?? null,
    mergedAt: parsed?.mergedAt ?? null,
  };
}

export async function fetchFailedCheckLogs(
  cwd: string,
  prNumber: number,
  failedChecks: GhPrCheck[],
  ghRunner: CommandRunner,
): Promise<string> {
  const summary = failedChecks.map((c) => `${c.name}=${c.bucket}(${c.state})`).join(", ");
  const failedNames = new Set(failedChecks.map((c) => c.name));
  const runIds = new Set<string>();

  const collectRunId = (link?: string) => {
    if (!link) return;
    const match = /\/actions\/runs\/(\d+)/.exec(link);
    if (match?.[1]) runIds.add(match[1]);
  };
  for (const check of failedChecks) collectRunId(check.link);

  const jsonRes = await runGh(
    cwd,
    ["pr", "checks", String(prNumber), "--json", "name,state,bucket,link"],
    ghRunner,
  );
  if (jsonRes.exitCode === 0) {
    const detailed = parseJsonSafe<GhPrCheck[]>(jsonRes.stdout);
    if (Array.isArray(detailed)) {
      for (const check of detailed) {
        if (failedNames.size === 0 || failedNames.has(check.name) || check.bucket === "fail" || check.bucket === "cancel") {
          collectRunId(check.link);
        }
      }
    }
  }

  const sections: string[] = [summary];
  for (const runId of [...runIds].slice(0, 2)) {
    const logRes = await runGh(cwd, ["run", "view", runId, "--log-failed"], ghRunner);
    if (logRes.exitCode === 0 && logRes.stdout.trim()) {
      sections.push(`--- run ${runId} failed log ---\n${logRes.stdout.trim().slice(-2400)}`);
    }
  }

  if (sections.length === 1) {
    const textRes = await runGh(cwd, ["pr", "checks", String(prNumber)], ghRunner);
    const detail = (textRes.stdout || textRes.stderr).trim().slice(0, 1200);
    if (detail) sections.push(detail);
  }
  return redactSensitiveText(sections.filter(Boolean).join("\n")).trim();
}

export async function cleanupAfterMerge(
  repoRoot: string,
  worktreeDir: string | null,
  branchName: string,
  gitRunner: CommandRunner,
): Promise<void> {
  const resolvedRoot = path.resolve(repoRoot);
  const targetWt = worktreeDir ?? (await findWorktreeForBranch(repoRoot, branchName, gitRunner));
  if (targetWt && path.resolve(targetWt) !== resolvedRoot) {
    await cleanupEvolutionWorktree(repoRoot, targetWt, gitRunner);
  }
  assertEvolutionBranch(branchName);
  await runGit(repoRoot, ["push", "origin", "--delete", branchName], gitRunner);
}

export function evaluatePrState(params: {
  view: GhPrView;
  checks: GhPrCheck[];
  checksUnavailable?: boolean;
  checksError?: string | null;
  prOpenedAtMs: number;
  ciPendingSinceMs: number | null;
  nowMs: number;
  ciPendingTimeoutMs?: number;
  prOpenTimeoutMs?: number;
}): PrEvaluationAction {
  const { view, checks, prOpenedAtMs, ciPendingSinceMs, nowMs } = params;
  const ciTimeout = params.ciPendingTimeoutMs ?? CI_PENDING_TIMEOUT_MS;
  const openTimeout = params.prOpenTimeoutMs ?? PR_OPEN_TIMEOUT_MS;

  if (view.state === "MERGED") return { kind: "already_merged", mergeCommitSha: view.mergeCommit?.oid ?? null };
  if (view.state === "CLOSED") return { kind: "closed_externally", reason: "pr_closed_externally" };

  const annotated = checks as AnnotatedChecksArray;
  const checksUnavailable = Boolean(params.checksUnavailable || annotated[CHECKS_UNAVAILABLE_SYMBOL]);
  const checksError = params.checksError ?? annotated[CHECKS_ERROR_SYMBOL] ?? null;
  if (checksUnavailable) {
    return { kind: "pending", reason: `ci_checks_unavailable:${checksError ?? "unknown"}` };
  }

  const reviewDecision = (view.reviewDecision ?? "").toUpperCase();
  const mergeable = (view.mergeable ?? "").toUpperCase();
  const mergeState = (view.mergeStateStatus ?? "").toUpperCase();
  const failedChecks = checks.filter((c) => c.bucket === "fail" || c.bucket === "cancel");
  const allChecksGreen = checks.every((c) => c.bucket === "pass" || c.bucket === "skipping");

  if (reviewDecision === "REVIEW_REQUIRED" || reviewDecision === "CHANGES_REQUESTED") {
    return { kind: "external_protection_blocked", reason: `${EXTERNAL_PROTECTION_BLOCK_REASON}:${reviewDecision.toLowerCase()}` };
  }
  if (allChecksGreen && mergeState === "BLOCKED") {
    return { kind: "external_protection_blocked", reason: `${EXTERNAL_PROTECTION_BLOCK_REASON}:merge_state_blocked` };
  }
  if (mergeable === "CONFLICTING" || mergeState === "DIRTY") {
    return { kind: "needs_rebase_conflict", reason: `merge_${mergeState || mergeable}` };
  }
  if (mergeState === "BEHIND") return { kind: "needs_rebase_behind", reason: "branch_behind_main" };
  if (failedChecks.length > 0) {
    return { kind: "ci_failed", failedChecks, reason: `ci_failed:${failedChecks.map((c) => c.name).join(",")}` };
  }
  if (
    view.state === "OPEN" && mergeable === "MERGEABLE" && mergeState === "CLEAN" &&
    reviewDecision !== "REVIEW_REQUIRED" && reviewDecision !== "CHANGES_REQUESTED" && allChecksGreen
  ) {
    return { kind: "ready_to_merge", headRefOid: view.headRefOid };
  }
  if (nowMs - prOpenedAtMs > openTimeout) return { kind: "timeout_close", reason: "pr_open_timeout_exceeded" };
  if (ciPendingSinceMs !== null && nowMs - ciPendingSinceMs > ciTimeout) {
    return { kind: "timeout_close", reason: "ci_pending_timeout_exceeded" };
  }
  return { kind: "pending", reason: `waiting_checks_${mergeState || "unknown"}` };
}

export function formatRepairPrBody(
  issue: EvolutionIssueRecord,
  branchName: string,
  extra?: {
    changedFiles?: readonly string[];
    reproEvidence?: {
      scriptRelPath: string;
      baselineExitCode: number;
      baselineSentinel: string;
      candidateExitCode: number;
      candidateSentinel: string;
      matchedFeature: string;
    } | null;
    judgeCoreTouched?: boolean;
  },
): string {
  const lines = [
    `## Autonomous Evolution Loop Fix`,
    ``,
    `- **Fingerprint**: \`${issue.fingerprint}\``,
    `- **Suite**: \`${issue.suite}\``,
    `- **Failure Class**: \`${issue.failureClass}\``,
    `- **Root Cause Key**: \`${issue.rootCauseKey}\``,
    `- **Branch**: \`${branchName}\``,
    ...(issue.livingCaseId ? [`- **Living Case**: \`${issue.livingCaseId}\``] : []),
  ];
  if (extra?.reproEvidence) {
    lines.push(
      ``,
      `### Diff-Verified Repro Evidence`,
      `- **Repro Script**: \`${extra.reproEvidence.scriptRelPath}\``,
      `- **Baseline**: \`exit=${extra.reproEvidence.baselineExitCode}\` · \`${extra.reproEvidence.baselineSentinel}\``,
      `- **Candidate**: \`exit=${extra.reproEvidence.candidateExitCode}\` · \`${extra.reproEvidence.candidateSentinel}\``,
      `- **Matched Feature**: \`${extra.reproEvidence.matchedFeature}\``,
    );
  }
  if (extra?.changedFiles && extra.changedFiles.length > 0) {
    lines.push(
      ``,
      `### Changed Files`,
      ...extra.changedFiles.slice(0, 30).map((f) => `- \`${f}\``),
    );
  }
  if (extra?.judgeCoreTouched) {
    lines.push(
      ``,
      `> **Human Review Required**: This candidate modifies judge/gate core files (\`evals/core/\`, \`scripts/evolution-loop/repair/verify.mts\`, \`scripts/evolution-loop/repair/repro-contract.mts\`, or \`scripts/quality/\`). Auto-merge is paused and this PR was created as a Draft.`,
    );
  }
  lines.push(
    ``,
    `Automatically verified (privacy leak scan, static/architecture checks, living-case red->green, core-anchor zero-regression).`,
  );
  return lines.join("\n");
}
