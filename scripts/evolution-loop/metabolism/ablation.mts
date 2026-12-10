import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveEvolutionRepoRoot, type EvolutionLedgerStore } from "../ledger/store.mts";
import {
  assertEvolutionBranch,
  cleanupEvolutionWorktree,
  defaultCommandRunner,
  ensureWorktreeForBranch,
  runGit,
  sanitizeBranchToken,
  type CommandRunner,
} from "../repair/git-ops.mts";
import { createNonDraftPr, evaluatePrState, inspectPr, verifyPrMerged } from "../repair/pr-inspect.mts";
import { scanDiffForLeaks } from "../repair/verify.mts";
import type { AblationRunRecord, EvolutionSuiteName } from "../types.mts";
import {
  runRealAblationEvaluation,
  type AblationCandidate,
  type AblationEvalContext,
  type AblationEvalOutcome,
  type AblationEvaluator,
} from "./ablation-eval.mts";

export type { AblationCandidate, AblationEvalContext, AblationEvalOutcome, AblationEvaluator };

export interface WeeklyAblationOptions {
  repoRoot?: string;
  evalHome?: string;
  baseRef?: string;
  limit?: number;
  dryRun?: boolean;
  candidates?: AblationCandidate[];
  evaluator?: AblationEvaluator;
  evalCommand?: readonly string[];
  gitRunner?: CommandRunner;
  ghRunner?: CommandRunner;
  commandRunner?: CommandRunner;
  prShipper?: (params: {
    worktreeDir: string;
    branchName: string;
    candidate: AblationCandidate;
    evalOutcome: AblationEvalOutcome;
  }) => Promise<{ status: "merged" | "opened" | "failed"; prUrl: string | null }>;
  prepareDeps?: boolean;
  skipFetch?: boolean;
  nowIso?: string;
}

export interface WeeklyAblationResult {
  ranAt: string;
  dryRun: boolean;
  candidatesScanned: number;
  runs: AblationRunRecord[];
}

const SOFT_SCAFFOLDING_RE = /(?:^##\s+.*(?:提醒|注意|建议|Notes?|Reminders?|Tips?|Scaffolding).*$)/im;

function walkMarkdownAndYaml(dirPath: string, repoRoot: string, out: string[], maxDepth = 3): void {
  if (maxDepth < 0 || !fs.existsSync(dirPath)) return;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        walkMarkdownAndYaml(full, repoRoot, out, maxDepth - 1);
      } else if (entry.isFile() && /\.(?:md|yaml|yml)$/i.test(entry.name)) {
        out.push(path.relative(repoRoot, full).split(path.sep).join("/"));
      }
    }
  } catch {
    // ignore unreadable directory
  }
}

export function discoverAblationCandidates(
  repoRoot: string,
  ledger?: EvolutionLedgerStore,
  maxCandidates = 10,
): AblationCandidate[] {
  const recentlyTested = new Set((ledger?.listAblationRuns(30) ?? []).map((r) => r.targetPath));
  const files: string[] = [];
  walkMarkdownAndYaml(path.join(repoRoot, "plugins", "toolkit", "skills"), repoRoot, files, 3);
  walkMarkdownAndYaml(path.join(repoRoot, "evals", "suites"), repoRoot, files, 3);

  const softCandidates: AblationCandidate[] = [];
  const generalCandidates: AblationCandidate[] = [];
  for (const relPath of files) {
    if (softCandidates.length >= maxCandidates) break;
    if (recentlyTested.has(relPath)) continue;
    const absPath = path.join(repoRoot, relPath);
    try {
      const content = fs.readFileSync(absPath, "utf8");
      const lines = content.split(/\r?\n/);
      const isSkillGuide = relPath.startsWith("plugins/toolkit/skills/") && relPath.endsWith("SKILL.md");
      const hasSoftReminder = SOFT_SCAFFOLDING_RE.test(content);
      if (hasSoftReminder) {
        softCandidates.push({
          targetPath: relPath,
          hypothesis: `Remove soft-reminder scaffolding section in ${relPath} without degrading pass rate or latency`,
          suite: relPath.includes("evals/suites/") ? (relPath.split("/")[2] as EvolutionSuiteName) : "skill-routing",
        });
      } else if (isSkillGuide && lines.length >= 40 && generalCandidates.length < maxCandidates) {
        generalCandidates.push({
          targetPath: relPath,
          hypothesis: `Simplify verbose skill guidance in ${relPath} without degrading pass rate`,
          suite: "skill-routing",
        });
      }
    } catch {
      // ignore unreadable file
    }
  }
  return [...softCandidates, ...generalCandidates].slice(0, maxCandidates);
}

function applyAblationEdit(worktreeDir: string, candidate: AblationCandidate): boolean {
  const targetAbs = path.join(worktreeDir, candidate.targetPath);
  if (!fs.existsSync(targetAbs)) return false;
  const original = fs.readFileSync(targetAbs, "utf8");
  let updated = original;

  if (candidate.removalMarker && original.includes(candidate.removalMarker)) {
    updated = original.replace(candidate.removalMarker, "").replace(/\n{3,}/g, "\n\n");
  } else {
    const match = SOFT_SCAFFOLDING_RE.exec(original);
    if (match && match.index >= 0) {
      const before = original.slice(0, match.index);
      const afterStart = original.slice(match.index + match[0].length);
      const nextHeading = /\n##\s+/.exec(afterStart);
      const after = nextHeading ? afterStart.slice(nextHeading.index + 1) : "";
      updated = `${before.trimEnd()}\n\n${after.trimStart()}`.trimEnd() + "\n";
    } else {
      // Fallback: trim redundant trailing blank/comment reminder lines if present
      const lines = original.split(/\r?\n/);
      const filtered = lines.filter((line) => !/^\s*(?:<!--.*-->|#\s*TODO:.*)\s*$/i.test(line));
      if (filtered.length < lines.length) {
        updated = `${filtered.join("\n").trimEnd()}\n`;
      }
    }
  }

  if (updated === original) return false;
  fs.writeFileSync(targetAbs, updated, "utf8");
  return true;
}

async function defaultShipAblationPr(params: {
  repoRoot: string;
  worktreeDir: string;
  branchName: string;
  candidate: AblationCandidate;
  evalOutcome: AblationEvalOutcome;
  gitRunner: CommandRunner;
  ghRunner: CommandRunner;
}): Promise<{ status: "merged" | "opened" | "failed"; prUrl: string | null }> {
  assertEvolutionBranch(params.branchName);
  const diffRes = await runGit(params.worktreeDir, ["diff", "--unified=0", "HEAD~1..HEAD"], params.gitRunner);
  if (scanDiffForLeaks(diffRes.stdout).length > 0) {
    return { status: "failed", prUrl: null };
  }
  const pushRes = await runGit(params.worktreeDir, ["push", "-u", "origin", params.branchName], params.gitRunner);
  if (pushRes.exitCode !== 0) return { status: "failed", prUrl: null };

  const pr = await createNonDraftPr({
    cwd: params.worktreeDir,
    baseBranch: "main",
    branchName: params.branchName,
    title: `chore(ablation): simplify ${params.candidate.targetPath}`,
    body: [
      `## Weekly Scaffolding Ablation`,
      ``,
      `- **Target**: \`${params.candidate.targetPath}\``,
      `- **Hypothesis**: ${params.candidate.hypothesis}`,
      `- **Pass Rate**: ${params.evalOutcome.baselinePassRate} -> ${params.evalOutcome.ablatedPassRate}`,
      `- **Latency Delta**: ${params.evalOutcome.latencyDeltaMs ?? "n/a"}ms`,
    ].join("\n"),
    ghRunner: params.ghRunner,
  });

  const { view, checks, checksUnavailable, checksError } = await inspectPr(
    params.worktreeDir,
    pr.number,
    params.ghRunner,
  );
  const action = evaluatePrState({
    view,
    checks,
    checksUnavailable,
    checksError,
    prOpenedAtMs: Date.now(),
    ciPendingSinceMs: null,
    nowMs: Date.now(),
  });
  if (action.kind === "ready_to_merge") {
    const mergeRes = await params.ghRunner(
      "gh",
      ["pr", "merge", String(pr.number), "--squash", "--match-head-commit", action.headRefOid],
      { cwd: params.worktreeDir },
    );
    if (mergeRes.exitCode === 0) {
      const verified = await verifyPrMerged(params.worktreeDir, pr.number, params.ghRunner);
      if (verified.merged) return { status: "merged", prUrl: pr.url };
    }
  }
  return { status: "opened", prUrl: pr.url };
}

export async function runWeeklyAblation(
  ledger: EvolutionLedgerStore,
  options: WeeklyAblationOptions = {},
): Promise<WeeklyAblationResult> {
  const repoRoot = path.resolve(options.repoRoot ?? resolveEvolutionRepoRoot());
  const ranAt = options.nowIso ?? new Date().toISOString();
  const dryRun = Boolean(options.dryRun);
  const limit = Math.max(1, Math.min(2, options.limit ?? 1));
  const gitRunner = options.gitRunner ?? defaultCommandRunner;
  const ghRunner = options.ghRunner ?? defaultCommandRunner;
  const commandRunner = options.commandRunner ?? defaultCommandRunner;
  const baseRef = options.baseRef ?? "origin/main";
  const evaluator: AblationEvaluator =
    options.evaluator ??
    ((ctx) =>
      runRealAblationEvaluation(ctx, ledger, {
        evalCommand: options.evalCommand,
        gitRunner,
        commandRunner,
      }));

  const discovered = options.candidates ?? discoverAblationCandidates(repoRoot, ledger, Math.max(limit * 3, 6));
  const selected = discovered.slice(0, limit);
  const runs: AblationRunRecord[] = [];

  for (const candidate of selected) {
    const runId = `abl-${ranAt.replace(/[-:TZ.]/g, "").slice(0, 14)}-${crypto.randomBytes(3).toString("hex")}`;
    const slug = sanitizeBranchToken(path.basename(candidate.targetPath, path.extname(candidate.targetPath)), 20);
    const branchName = `evolve/ablation/${slug}-${runId.slice(-6)}`;
    let worktreeDir: string | null = null;
    let baseCommit: string | null = null;

    try {
      if (!dryRun) {
        worktreeDir = path.join(repoRoot, ".worktree", `evolve-abl-${runId.slice(-6)}`);
        const wt = await ensureWorktreeForBranch({
          repoRoot,
          worktreeDir,
          branchName,
          baseRef,
          prepareDeps: options.prepareDeps ?? fs.existsSync(path.join(repoRoot, "backend", "node_modules")),
          skipFetch: options.skipFetch,
          runner: gitRunner,
        });
        baseCommit = wt.baseCommit;
        applyAblationEdit(worktreeDir, candidate);
      }

      const outcome = await evaluator({
        candidate,
        repoRoot,
        baseRef,
        baseCommit,
        evalHome: options.evalHome,
        worktreeDir,
        dryRun,
      });

      if (outcome.skipped) {
        const hypothesis = outcome.skipReason
          ? `${candidate.hypothesis} [skipped: ${outcome.skipReason}]`
          : candidate.hypothesis;
        const skippedRecord: AblationRunRecord = {
          id: runId,
          targetPath: candidate.targetPath,
          hypothesis,
          baselinePassRate: 0,
          ablatedPassRate: 0,
          latencyDeltaMs: null,
          decision: "skipped",
          prUrl: null,
          ranAt,
        };
        ledger.insertAblationRun(skippedRecord);
        runs.push(skippedRecord);
        continue;
      }

      const passesCriteria =
        !outcome.regressionDegraded &&
        !outcome.coreAnchorDegraded &&
        outcome.ablatedPassRate >= outcome.baselinePassRate &&
        (outcome.latencyDeltaMs === null || outcome.latencyDeltaMs <= 0);

      let decision: AblationRunRecord["decision"] = "kept_scaffolding";
      let prUrl: string | null = null;

      if (passesCriteria) {
        if (dryRun) {
          decision = "skipped";
        } else if (worktreeDir) {
          const statusRes = await runGit(worktreeDir, ["status", "--porcelain"], gitRunner);
          if (statusRes.stdout.trim()) {
            await runGit(worktreeDir, ["add", "-A"], gitRunner);
            await runGit(worktreeDir, ["commit", "--no-verify", "-m", `chore(ablation): simplify ${candidate.targetPath}`], gitRunner);
            const shipRes = options.prShipper
              ? await options.prShipper({ worktreeDir, branchName, candidate, evalOutcome: outcome })
              : await defaultShipAblationPr({ repoRoot, worktreeDir, branchName, candidate, evalOutcome: outcome, gitRunner, ghRunner });
            prUrl = shipRes.prUrl;
            decision = shipRes.status === "merged" ? "pr_merged" : shipRes.status === "opened" ? "pr_opened" : "failed";
          } else {
            decision = "skipped";
          }
        }
      }

      const record: AblationRunRecord = {
        id: runId,
        targetPath: candidate.targetPath,
        hypothesis: candidate.hypothesis,
        baselinePassRate: outcome.baselinePassRate,
        ablatedPassRate: outcome.ablatedPassRate,
        latencyDeltaMs: outcome.latencyDeltaMs,
        decision,
        prUrl,
        ranAt,
      };
      ledger.insertAblationRun(record);
      runs.push(record);
    } catch {
      const failedRecord: AblationRunRecord = {
        id: runId,
        targetPath: candidate.targetPath,
        hypothesis: candidate.hypothesis,
        baselinePassRate: 0,
        ablatedPassRate: 0,
        latencyDeltaMs: null,
        decision: "failed",
        prUrl: null,
        ranAt,
      };
      ledger.insertAblationRun(failedRecord);
      runs.push(failedRecord);
    } finally {
      if (worktreeDir) await cleanupEvolutionWorktree(repoRoot, worktreeDir, gitRunner);
    }
  }

  return { ranAt, dryRun, candidatesScanned: discovered.length, runs };
}
