import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareDependencies } from "../../harness-evolution/worktree-dependencies.mts";
import { findLivingCaseDoc } from "../harvester/living-corpus.mts";
import { redactSensitiveText } from "../harvester/paths.mts";
import {
  aggregateCaseOutcomes,
  compareSuiteOutcomes,
  extractTrailingJson,
  readTrialsFromRunDir,
  type AggregatedCaseOutcome,
  type EvalRunJsonSummary,
} from "../metabolism/eval-replay.mts";
import type { EvolutionIssueRecord, LivingCaseRecord } from "../types.mts";
import {
  defaultCommandRunner,
  runGit,
  type CommandRunner,
} from "./git-ops.mts";
import {
  buildReproScriptRelPath,
  extractExpectedReproFeatures,
  isStaticSnapshotLivingCase,
  REPRO_BASELINE_EXIT_CODE,
  runDiffVerifiedReproCheck,
  touchesJudgeCorePaths,
  validateReproScriptAgainstBaseline,
  type DiffVerifiedReproEvidence,
} from "./repro-contract.mts";

export {
  buildReproScriptRelPath,
  extractExpectedReproFeatures,
  isStaticSnapshotLivingCase,
  REPRO_BASELINE_EXIT_CODE,
  touchesJudgeCorePaths,
  validateReproScriptAgainstBaseline,
  type DiffVerifiedReproEvidence,
};

export interface LeakFinding {
  file: string | null;
  line: number | null;
  kind: string;
  snippet: string;
}

const LEAK_RULES: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  { kind: "mac_home_path", pattern: /\/Users\/[A-Za-z0-9._-]+/ },
  { kind: "linux_home_path", pattern: /\/home\/[A-Za-z0-9._-]+/ },
  { kind: "windows_home_path", pattern: /C:[\\]Users[\\][A-Za-z0-9._-]+/i },
  { kind: "runweave_home_path", pattern: /~\/\.runweave\// },
  { kind: "github_pat_ghp", pattern: /\bghp_[A-Za-z0-9]{10,}\b/ },
  { kind: "github_oauth_gho", pattern: /\bgho_[A-Za-z0-9]{10,}\b/ },
  { kind: "secret_key_sk", pattern: /\bsk-[A-Za-z0-9_-]{12,}\b/ },
  { kind: "private_key_pem", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { kind: "bearer_token", pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/i },
];

export function scanDiffForLeaks(diffText: string): LeakFinding[] {
  const findings: LeakFinding[] = [];
  let currentFile: string | null = null;
  let currentLine: number | null = null;

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith("+++ ")) {
      const target = rawLine.slice(4).trim();
      currentFile = target === "/dev/null" ? null : target.replace(/^b\//, "");
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const match = /\+(\d+)/.exec(rawLine);
      currentLine = match ? Number(match[1]) : null;
      continue;
    }
    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      const addedText = rawLine.slice(1);
      for (const rule of LEAK_RULES) {
        if (rule.pattern.test(addedText)) {
          findings.push({
            file: currentFile,
            line: currentLine,
            kind: rule.kind,
            snippet: redactSensitiveText(addedText.trim()).slice(0, 120),
          });
        }
      }
      if (currentLine !== null) currentLine += 1;
      continue;
    }
    if (!rawLine.startsWith("-") && currentLine !== null) {
      currentLine += 1;
    }
  }
  return findings;
}

export interface VerifyChecksContext {
  worktreeDir: string;
  baseCommit: string;
  changedFiles: string[];
  issue: EvolutionIssueRecord;
}

export interface VerifyChecksOutcome {
  ok: boolean;
  failedStep?: string | null;
  diagnostics?: string[];
}

export type VerifyChecksRunner = (ctx: VerifyChecksContext) => Promise<VerifyChecksOutcome>;

const FULL_SUITE_VERIFY_MIN_BUDGET_MS = 120_000;

export interface EvalRunnerRequest {
  mode: "baseline" | "candidate" | "core_anchors";
  worktreeDir: string;
  cwd: string;
  commitSha: string;
  suite: EvolutionIssueRecord["suite"];
  caseId: string | null;
  evalHome?: string;
  deadlineMs?: number;
}

export interface EvalRunnerOutcome {
  passed: boolean;
  diagnostics?: string;
  caseOutcomes?: Map<string, AggregatedCaseOutcome>;
  timedOut?: boolean;
}

export type CandidateEvalRunner = (req: EvalRunnerRequest) => Promise<EvalRunnerOutcome>;

export interface VerifyCandidateOptions {
  worktreeDir: string;
  baseCommit: string;
  issue: EvolutionIssueRecord;
  livingCase?: LivingCaseRecord | null;
  repoRoot?: string;
  evalHome?: string;
  prepareDeps?: boolean;
  runChecks?: VerifyChecksRunner;
  evalRunner?: CandidateEvalRunner;
  commandRunner?: CommandRunner;
  baselineSuiteCache?: Map<string, EvalRunnerOutcome>;
  deadlineMs?: number;
  allowBaselinePass?: boolean;
  skipEval?: boolean;
  alwaysRunDocsCheck?: boolean;
}

export interface VerifyCandidateResult {
  ok: boolean;
  failedStep: string | null;
  diagnostics: string[];
  leakedFindings: LeakFinding[];
  changedFiles: string[];
  redToGreenVerified: boolean;
  coreAnchorsPassed: boolean;
  reproEvidence?: DiffVerifiedReproEvidence | null;
  touchesJudgeCore?: boolean;
}

async function runDefaultRepoChecks(
  ctx: VerifyChecksContext,
  runner: CommandRunner,
  alwaysRunDocsCheck: boolean,
  deadlineMs?: number,
): Promise<VerifyChecksOutcome> {
  const steps: Array<{ name: string; args: string[] }> = [
    { name: "typecheck", args: ["typecheck"] },
    { name: "lint", args: ["lint"] },
    { name: "architecture:check", args: ["architecture:check"] },
    { name: "quality:no-unit-tests", args: ["quality:no-unit-tests"] },
  ];
  const touchedDocs =
    alwaysRunDocsCheck ||
    ctx.changedFiles.some((f) => f.startsWith("docs/") || f.endsWith(".md") || f.endsWith(".mdx"));
  if (touchedDocs) {
    steps.push({ name: "docs:check", args: ["docs:check"] });
  }

  const diagnostics: string[] = [];
  for (const step of steps) {
    const remainingMs = deadlineMs !== undefined ? deadlineMs - Date.now() : undefined;
    if (remainingMs !== undefined && remainingMs <= 0) {
      diagnostics.push(`${step.name} skipped: batch time budget exhausted`);
      return { ok: false, failedStep: "verification_time_budget_exhausted", diagnostics };
    }
    const timeoutMs =
      remainingMs !== undefined ? Math.max(1_000, Math.min(300_000, remainingMs)) : 300_000;
    const res = await runner("pnpm", step.args, {
      cwd: ctx.worktreeDir,
      timeoutMs,
    });
    if (res.exitCode !== 0) {
      if (res.timedOut && deadlineMs !== undefined && Date.now() >= deadlineMs) {
        diagnostics.push(`${step.name} timed out at batch deadline`);
        return { ok: false, failedStep: "verification_time_budget_exhausted", diagnostics };
      }
      const detail = (res.stderr || res.stdout).trim().slice(0, 1500);
      diagnostics.push(`${step.name} failed (exit ${res.exitCode}): ${redactSensitiveText(detail)}`);
      return { ok: false, failedStep: step.name, diagnostics };
    }
    diagnostics.push(`${step.name}: ok`);
  }
  return { ok: true, failedStep: null, diagnostics };
}

async function resolveDepSourceRoot(
  worktreeDir: string,
  explicitRepoRoot: string | undefined,
  runner: CommandRunner,
): Promise<string | null> {
  if (fs.existsSync(path.join(worktreeDir, "node_modules"))) return worktreeDir;
  if (explicitRepoRoot && fs.existsSync(path.join(explicitRepoRoot, "node_modules"))) {
    return explicitRepoRoot;
  }
  const commonRes = await runGit(worktreeDir, ["rev-parse", "--git-common-dir"], runner);
  if (commonRes.exitCode === 0 && commonRes.stdout.trim()) {
    const commonDir = path.resolve(worktreeDir, commonRes.stdout.trim());
    const repoCandidate = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
    if (fs.existsSync(path.join(repoCandidate, "node_modules"))) return repoCandidate;
  }
  return null;
}

async function withDetachedBaselineWorktree<T>(
  params: {
    worktreeDir: string;
    baseCommit: string;
    repoRoot?: string;
    prepareDeps?: boolean;
    runner: CommandRunner;
  },
  fn: (baselineDir: string) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), "rw-evolve-baseline-"));
  const baselineDir = path.join(tmpParent, "wt");
  let worktreeAdded = false;
  try {
    const addRes = await runGit(
      params.worktreeDir,
      ["worktree", "add", "--detach", baselineDir, params.baseCommit],
      params.runner,
    );
    if (addRes.exitCode !== 0) {
      return {
        ok: false,
        error: `baseline worktree checkout at ${params.baseCommit} failed: ${redactSensitiveText((addRes.stderr || addRes.stdout).trim()).slice(0, 600)}`,
      };
    }
    worktreeAdded = true;

    if (params.prepareDeps !== false) {
      const depSource = await resolveDepSourceRoot(params.worktreeDir, params.repoRoot, params.runner);
      if (depSource) {
        try {
          await prepareDependencies(depSource, baselineDir);
        } catch {
          // Fall back to symlinked deps below if prepareDependencies could not clone symlinked node_modules.
        }
        if (!fs.existsSync(path.join(baselineDir, "backend", "node_modules"))) {
          for (const rel of ["node_modules", path.join("backend", "node_modules")]) {
            const src = path.join(depSource, rel);
            const dst = path.join(baselineDir, rel);
            if (fs.existsSync(src) && !fs.existsSync(dst)) {
              fs.mkdirSync(path.dirname(dst), { recursive: true });
              fs.symlinkSync(fs.realpathSync(src), dst, "dir");
            }
          }
        }
      }
    }

    const value = await fn(baselineDir);
    return { ok: true, value };
  } finally {
    if (worktreeAdded) {
      await runGit(params.worktreeDir, ["worktree", "remove", "--force", baselineDir], params.runner);
    }
    try {
      fs.rmSync(tmpParent, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
    if (worktreeAdded) {
      await runGit(params.worktreeDir, ["worktree", "prune"], params.runner);
    }
  }
}

function listRunDirEntries(evalHome: string | undefined): Set<string> {
  if (!evalHome) return new Set();
  const runsDir = path.join(path.resolve(evalHome), "runs");
  if (!fs.existsSync(runsDir)) return new Set();
  try {
    return new Set(fs.readdirSync(runsDir));
  } catch {
    return new Set();
  }
}

function detectAddedRunDir(evalHome: string | undefined, before: Set<string>, suite: string): string | null {
  if (!evalHome) return null;
  const runsDir = path.join(path.resolve(evalHome), "runs");
  if (!fs.existsSync(runsDir)) return null;
  try {
    const added = fs
      .readdirSync(runsDir)
      .filter((name) => !before.has(name) && name.includes(suite))
      .sort();
    const newest = added.at(-1);
    return newest ? path.join(runsDir, newest) : null;
  } catch {
    return null;
  }
}

export async function runDefaultEvalCheck(
  req: EvalRunnerRequest,
  runner: CommandRunner,
): Promise<EvalRunnerOutcome> {
  const isCoreAnchors = req.mode === "core_anchors";
  const args = ["eval:run", "--", "--suite", req.suite, "--mode", "replay"];
  if (isCoreAnchors) {
    args.push("--skip-judge");
  } else if (req.caseId) {
    args.push("--case", req.caseId);
  }
  args.push("--json");

  const env: NodeJS.ProcessEnv = { ...process.env, PROMPTFOO_DISABLE_TELEMETRY: "1" };
  const resolvedEvalHome = req.evalHome ? path.resolve(req.evalHome) : process.env.RUNWEAVE_EVAL_HOME;
  if (req.evalHome) env.RUNWEAVE_EVAL_HOME = resolvedEvalHome;
  const beforeRuns = listRunDirEntries(resolvedEvalHome);

  const defaultTimeoutMs = isCoreAnchors ? 600_000 : 180_000;
  const remainingMs = req.deadlineMs !== undefined ? req.deadlineMs - Date.now() : undefined;
  if (remainingMs !== undefined && remainingMs <= 0) {
    return {
      passed: false,
      timedOut: true,
      diagnostics: "verification_time_budget_exhausted: deadline already reached before eval launch",
      caseOutcomes: new Map(),
    };
  }
  const timeoutMs =
    remainingMs !== undefined
      ? Math.max(1_000, Math.min(defaultTimeoutMs, remainingMs))
      : defaultTimeoutMs;

  const res = await runner("pnpm", args, {
    cwd: req.cwd || req.worktreeDir,
    env,
    timeoutMs,
  });

  const parsed = extractTrailingJson<EvalRunJsonSummary>(res.stdout);
  const runDir =
    parsed?.runDir ??
    (parsed?.runId && resolvedEvalHome ? path.join(resolvedEvalHome, "runs", parsed.runId) : null) ??
    detectAddedRunDir(resolvedEvalHome, beforeRuns, req.suite);
  const trials = readTrialsFromRunDir(runDir);
  const caseOutcomes = aggregateCaseOutcomes(trials);

  return {
    passed: res.exitCode === 0,
    timedOut: res.timedOut,
    diagnostics: redactSensitiveText((res.stderr || res.stdout).trim()).slice(0, 800),
    caseOutcomes,
  };
}

export async function verifyCandidateWorktree(
  options: VerifyCandidateOptions,
): Promise<VerifyCandidateResult> {
  const runner = options.commandRunner ?? defaultCommandRunner;
  const diagnostics: string[] = [];

  const headRes = await runGit(options.worktreeDir, ["rev-parse", "HEAD"], runner);
  const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : options.baseCommit;

  const diffCommitted = await runGit(
    options.worktreeDir,
    ["diff", "--unified=0", `${options.baseCommit}..HEAD`],
    runner,
  );
  const diffWorking = await runGit(options.worktreeDir, ["diff", "--unified=0", "HEAD"], runner);
  const fullDiff = [diffCommitted.stdout, diffWorking.stdout].filter(Boolean).join("\n");

  const changedRes = await runGit(
    options.worktreeDir,
    ["diff", "--name-only", `${options.baseCommit}..HEAD`],
    runner,
  );
  const changedFiles = changedRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const touchesJudgeCore = touchesJudgeCorePaths(changedFiles);

  // 1. Privacy & secret diff scanner (always runs first, zero exceptions)
  const leakedFindings = scanDiffForLeaks(fullDiff);
  if (leakedFindings.length > 0) {
    for (const finding of leakedFindings) {
      diagnostics.push(
        `leak(${finding.kind}) at ${finding.file ?? "diff"}:${finding.line ?? 0}: ${finding.snippet}`,
      );
    }
    return {
      ok: false,
      failedStep: "privacy_leak_scan",
      diagnostics,
      leakedFindings,
      changedFiles,
      redToGreenVerified: false,
      coreAnchorsPassed: false,
      reproEvidence: null,
      touchesJudgeCore,
    };
  }

  // 2. Automated static & architecture gates
  const checksOutcome = options.runChecks
    ? await options.runChecks({
        worktreeDir: options.worktreeDir,
        baseCommit: options.baseCommit,
        changedFiles,
        issue: options.issue,
      })
    : await runDefaultRepoChecks(
        {
          worktreeDir: options.worktreeDir,
          baseCommit: options.baseCommit,
          changedFiles,
          issue: options.issue,
        },
        runner,
        Boolean(options.alwaysRunDocsCheck),
        options.deadlineMs,
      );
  if (checksOutcome.diagnostics?.length) diagnostics.push(...checksOutcome.diagnostics);
  if (!checksOutcome.ok) {
    return {
      ok: false,
      failedStep: checksOutcome.failedStep ?? "repo_checks",
      diagnostics,
      leakedFindings: [],
      changedFiles,
      redToGreenVerified: false,
      coreAnchorsPassed: false,
      reproEvidence: null,
      touchesJudgeCore,
    };
  }

  // 3. Target living case red -> green proof & core anchor zero-regression
  const caseId = options.livingCase?.caseId ?? options.issue.livingCaseId;
  const evalRunner: CandidateEvalRunner =
    options.evalRunner ?? ((req) => runDefaultEvalCheck(req, runner));
  const livingCaseDoc =
    !options.evalRunner && options.evalHome && caseId
      ? findLivingCaseDoc(options.evalHome, options.issue.suite, caseId, options.repoRoot)
      : null;
  const useDiffVerifiedRepro = !options.evalRunner && isStaticSnapshotLivingCase(livingCaseDoc);
  const suiteCacheKey = `${options.baseCommit}:${options.issue.suite}`;

  let redToGreenVerified = true;
  let coreAnchorsPassed = true;
  let reproEvidence: DiffVerifiedReproEvidence | null = null;

  if (!options.skipEval && (caseId || options.evalRunner)) {
    const evalOutcome = await withDetachedBaselineWorktree(
      {
        worktreeDir: options.worktreeDir,
        baseCommit: options.baseCommit,
        repoRoot: options.repoRoot,
        prepareDeps: options.prepareDeps,
        runner,
      },
      async (baselineDir): Promise<VerifyCandidateResult | null> => {
        // 3a. Target red -> green proof
        if (useDiffVerifiedRepro && livingCaseDoc) {
          const reproRes = await runDiffVerifiedReproCheck({
            issue: options.issue,
            livingCaseDoc,
            candidateWorktreeDir: options.worktreeDir,
            baselineWorktreeDir: baselineDir,
            changedFiles,
            evalHome: options.evalHome,
            repoRoot: options.repoRoot,
            runner,
          });
          if (!reproRes.ok) {
            diagnostics.push(...reproRes.diagnostics);
            return {
              ok: false,
              failedStep: reproRes.failedStep,
              diagnostics,
              leakedFindings: [],
              changedFiles,
              redToGreenVerified: false,
              coreAnchorsPassed: false,
              reproEvidence: null,
              touchesJudgeCore,
            };
          }
          reproEvidence = reproRes.evidence;
          diagnostics.push(...reproRes.diagnostics);
        } else {
          const baseline = await evalRunner({
            mode: "baseline",
            worktreeDir: baselineDir,
            cwd: baselineDir,
            commitSha: options.baseCommit,
            suite: options.issue.suite,
            caseId,
            evalHome: options.evalHome,
            deadlineMs: options.deadlineMs,
          });
          const candidate = await evalRunner({
            mode: "candidate",
            worktreeDir: options.worktreeDir,
            cwd: options.worktreeDir,
            commitSha: headSha,
            suite: options.issue.suite,
            caseId,
            evalHome: options.evalHome,
            deadlineMs: options.deadlineMs,
          });
          const baselineRedOk = !baseline.passed || Boolean(options.allowBaselinePass);
          redToGreenVerified = baselineRedOk && candidate.passed;
          if (!redToGreenVerified) {
            const failedStep = !candidate.passed
              ? "living_case_candidate_failed"
              : "living_case_baseline_not_red";
            diagnostics.push(
              `${failedStep}: baselinePassed=${baseline.passed} candidatePassed=${candidate.passed} ${candidate.diagnostics ?? baseline.diagnostics ?? ""}`.trim(),
            );
            return {
              ok: false,
              failedStep,
              diagnostics,
              leakedFindings: [],
              changedFiles,
              redToGreenVerified: false,
              coreAnchorsPassed: false,
              reproEvidence: null,
              touchesJudgeCore,
            };
          }
          diagnostics.push(`red_to_green(${caseId ?? options.issue.fingerprint}): ok`);
        }

        // 3b. Suite-level core anchor / zero-regression check (per-case diff when caseOutcomes available)
        if (options.deadlineMs !== undefined && options.deadlineMs - Date.now() < FULL_SUITE_VERIFY_MIN_BUDGET_MS) {
          diagnostics.push("core_anchors skipped: remaining batch time budget < 120s");
          return {
            ok: false,
            failedStep: "verification_time_budget_exhausted",
            diagnostics,
            leakedFindings: [],
            changedFiles,
            redToGreenVerified,
            coreAnchorsPassed: false,
            reproEvidence,
            touchesJudgeCore,
          };
        }

        const candidateAnchors = await evalRunner({
          mode: "core_anchors",
          worktreeDir: options.worktreeDir,
          cwd: options.worktreeDir,
          commitSha: headSha,
          suite: options.issue.suite,
          caseId: null,
          evalHome: options.evalHome,
          deadlineMs: options.deadlineMs,
        });

        if (candidateAnchors.timedOut && options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
          diagnostics.push("core_anchors candidate timed out at batch deadline");
          return {
            ok: false,
            failedStep: "verification_time_budget_exhausted",
            diagnostics,
            leakedFindings: [],
            changedFiles,
            redToGreenVerified,
            coreAnchorsPassed: false,
            reproEvidence,
            touchesJudgeCore,
          };
        }

        if (candidateAnchors.caseOutcomes !== undefined) {
          if (candidateAnchors.caseOutcomes.size === 0) {
            diagnostics.push(
              `core_anchor_regression(${options.issue.suite}): reason=empty_candidate_outcomes candidate=0${candidateAnchors.diagnostics ? ` candidateDiag=${candidateAnchors.diagnostics.slice(0, 240)}` : ""}`,
            );
            return {
              ok: false,
              failedStep: "core_anchor_regression",
              diagnostics,
              leakedFindings: [],
              changedFiles,
              redToGreenVerified,
              coreAnchorsPassed: false,
              reproEvidence,
              touchesJudgeCore,
            };
          }

          let baselineAnchors = options.baselineSuiteCache?.get(suiteCacheKey);
          if (!baselineAnchors) {
            if (options.deadlineMs !== undefined && options.deadlineMs - Date.now() < FULL_SUITE_VERIFY_MIN_BUDGET_MS) {
              diagnostics.push("core_anchors baseline skipped: remaining batch time budget < 120s");
              return {
                ok: false,
                failedStep: "verification_time_budget_exhausted",
                diagnostics,
                leakedFindings: [],
                changedFiles,
                redToGreenVerified,
                coreAnchorsPassed: false,
                reproEvidence,
                touchesJudgeCore,
              };
            }
            baselineAnchors = await evalRunner({
              mode: "core_anchors",
              worktreeDir: baselineDir,
              cwd: baselineDir,
              commitSha: options.baseCommit,
              suite: options.issue.suite,
              caseId: null,
              evalHome: options.evalHome,
              deadlineMs: options.deadlineMs,
            });
            if (baselineAnchors.timedOut && options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
              diagnostics.push("core_anchors baseline timed out at batch deadline");
              return {
                ok: false,
                failedStep: "verification_time_budget_exhausted",
                diagnostics,
                leakedFindings: [],
                changedFiles,
                redToGreenVerified,
                coreAnchorsPassed: false,
                reproEvidence,
                touchesJudgeCore,
              };
            }
            if (baselineAnchors.caseOutcomes && baselineAnchors.caseOutcomes.size > 0 && !baselineAnchors.timedOut) {
              options.baselineSuiteCache?.set(suiteCacheKey, baselineAnchors);
            }
          }

          const baselineOutcomes = baselineAnchors.caseOutcomes ?? new Map<string, AggregatedCaseOutcome>();
          const cmp = compareSuiteOutcomes(baselineOutcomes, candidateAnchors.caseOutcomes);
          coreAnchorsPassed = cmp.ok;
          if (!cmp.ok) {
            const detailParts = [
              `reason=${cmp.reason ?? "regression"}`,
              `baseline=${cmp.baselineTotal}`,
              `candidate=${cmp.candidateTotal}`,
              `checkedPassing=${cmp.checkedPassingCount}`,
              ...(cmp.regressedCaseIds.length > 0 ? [`regressed=[${cmp.regressedCaseIds.join(",")}]`] : []),
              ...(cmp.missingCaseIds.length > 0 ? [`missing=[${cmp.missingCaseIds.join(",")}]`] : []),
              ...(cmp.skippedJudgeCount > 0 ? [`judgeSkipped=${cmp.skippedJudgeCount}`] : []),
              ...(cmp.baselineTotal === 0 && baselineAnchors.diagnostics
                ? [`baselineDiag=${baselineAnchors.diagnostics.slice(0, 240)}`]
                : []),
              ...(cmp.candidateTotal === 0 && candidateAnchors.diagnostics
                ? [`candidateDiag=${candidateAnchors.diagnostics.slice(0, 240)}`]
                : []),
            ];
            diagnostics.push(`core_anchor_regression(${options.issue.suite}): ${detailParts.join(" ")}`);
            return {
              ok: false,
              failedStep: "core_anchor_regression",
              diagnostics,
              leakedFindings: [],
              changedFiles,
              redToGreenVerified,
              coreAnchorsPassed: false,
              reproEvidence,
              touchesJudgeCore,
            };
          }
          diagnostics.push(
            `core_anchors(${options.issue.suite}): ok (checkedPassing=${cmp.checkedPassingCount}, baselineFailingIgnored=${cmp.baselineFailingIgnoredCount}, judgeSkipped=${cmp.skippedJudgeCount})`,
          );
          return null;
        }

        // Legacy fallback for injected custom evalRunner stubs that only return boolean `passed`.
        coreAnchorsPassed = candidateAnchors.passed;
        if (!coreAnchorsPassed) {
          diagnostics.push(
            `core_anchor_regression(${options.issue.suite}): ${candidateAnchors.diagnostics ?? "failed"}`,
          );
          return {
            ok: false,
            failedStep: "core_anchor_regression",
            diagnostics,
            leakedFindings: [],
            changedFiles,
            redToGreenVerified,
            coreAnchorsPassed: false,
            reproEvidence,
            touchesJudgeCore,
          };
        }
        diagnostics.push(`core_anchors(${options.issue.suite}): ok`);
        return null;
      },
    );

    if (!evalOutcome.ok) {
      diagnostics.push(evalOutcome.error);
      return {
        ok: false,
        failedStep: "living_case_baseline_checkout_failed",
        diagnostics,
        leakedFindings: [],
        changedFiles,
        redToGreenVerified: false,
        coreAnchorsPassed: false,
        reproEvidence: null,
        touchesJudgeCore,
      };
    }
    if (evalOutcome.value) {
      return evalOutcome.value;
    }
  }

  return {
    ok: true,
    failedStep: null,
    diagnostics,
    leakedFindings: [],
    changedFiles,
    redToGreenVerified,
    coreAnchorsPassed,
    reproEvidence,
    touchesJudgeCore,
  };
}
