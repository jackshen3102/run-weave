import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { prepareDependencies } from "../../harness-evolution/worktree-dependencies.mts";
import { loadBackendPackage, type EvolutionLedgerStore } from "../ledger/store.mts";
import {
  cleanupEvolutionWorktree,
  defaultCommandRunner,
  resolveBaseCommit,
  runGit,
  type CommandRunner,
} from "../repair/git-ops.mts";
import type { EvolutionSuiteName } from "../types.mts";
import {
  aggregateCaseOutcomes,
  extractTrailingJson,
  readSummaryFromRunDir,
  readTrialsFromRunDir,
  type AggregatedCaseOutcome,
  type EvalRunJsonSummary,
} from "./eval-replay.mts";

export interface AblationCandidate {
  targetPath: string;
  hypothesis: string;
  suite?: EvolutionSuiteName;
  removalMarker?: string;
}

export interface AblationEvalContext {
  candidate: AblationCandidate;
  repoRoot?: string;
  baseRef?: string;
  baseCommit?: string | null;
  evalHome?: string;
  worktreeDir: string | null;
  dryRun: boolean;
}

export interface AblationEvalOutcome {
  baselinePassRate: number;
  ablatedPassRate: number;
  latencyDeltaMs: number | null;
  regressionDegraded: boolean;
  coreAnchorDegraded: boolean;
  skipped?: boolean;
  skipReason?: string;
}

export type AblationEvaluator = (ctx: AblationEvalContext) => Promise<AblationEvalOutcome>;

interface MeasuredEvalRun {
  passRate: number;
  durationMs: number;
  trialCount: number;
  outcomes: Map<string, AggregatedCaseOutcome>;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function extractReplayCaseIdsFromYaml(filePath: string, backendHostRepo: string): string[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  if (!raw.trim()) return [];
  const yaml = loadBackendPackage<{ parse(text: string): unknown }>("yaml", backendHostRepo);
  try {
    const parsed = yaml.parse(raw) as
      | { cases?: Array<{ id?: unknown; executionKind?: unknown }> }
      | Array<{ id?: unknown; executionKind?: unknown }>;
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.cases) ? parsed.cases : [];
    const ids: string[] = [];
    for (const item of list) {
      if (item?.executionKind === "snapshot_replay" && typeof item.id === "string" && item.id.trim()) {
        ids.push(item.id.trim());
      }
    }
    return ids;
  } catch {
    return [];
  }
}

function collectRunnableReplayCases(
  targetWorktree: string,
  backendHostRepo: string,
  evalHome: string | undefined,
  suite: EvolutionSuiteName,
): { livingCaseIds: string[]; repoCaseIds: string[] } {
  const livingCaseIds: string[] = [];
  if (evalHome) {
    const livingPath = path.join(evalHome, "suites", suite, "cases", "living-cases.yaml");
    livingCaseIds.push(...extractReplayCaseIdsFromYaml(livingPath, backendHostRepo));
  }
  const repoCaseIds: string[] = [];
  const repoCasesDir = path.join(targetWorktree, "evals", "suites", suite, "cases");
  if (fs.existsSync(repoCasesDir)) {
    const files = fs
      .readdirSync(repoCasesDir)
      .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
      .sort();
    for (const file of files) {
      repoCaseIds.push(...extractReplayCaseIdsFromYaml(path.join(repoCasesDir, file), backendHostRepo));
    }
  }
  return { livingCaseIds, repoCaseIds };
}

function listRunDirEntries(evalHome: string | undefined): Set<string> {
  if (!evalHome) return new Set();
  const runsDir = path.join(evalHome, "runs");
  if (!fs.existsSync(runsDir)) return new Set();
  try {
    return new Set(fs.readdirSync(runsDir));
  } catch {
    return new Set();
  }
}

function findNewestRunDir(evalHome: string | undefined, before: Set<string>, suite: string): string | null {
  if (!evalHome) return null;
  const runsDir = path.join(evalHome, "runs");
  if (!fs.existsSync(runsDir)) return null;
  try {
    const created = fs
      .readdirSync(runsDir)
      .filter((name) => !before.has(name) && name.includes(suite))
      .sort();
    const newest = created.at(-1);
    return newest ? path.join(runsDir, newest) : null;
  } catch {
    return null;
  }
}

async function runCustomEvalCommand(
  command: readonly string[],
  cwd: string,
  runner: CommandRunner,
  evalHome?: string,
): Promise<MeasuredEvalRun> {
  const [bin, ...args] = command;
  const env: NodeJS.ProcessEnv = { ...process.env, PROMPTFOO_DISABLE_TELEMETRY: "1" };
  if (evalHome) env.RUNWEAVE_EVAL_HOME = path.resolve(evalHome);
  const t0 = performance.now();
  const res = await runner(bin!, args, { cwd, env, timeoutMs: 600_000 });
  const durationMs = performance.now() - t0;
  const parsed = extractTrailingJson<
    EvalRunJsonSummary & { passRate?: number; coreAnchorRegressions?: number; regressionDegraded?: boolean }
  >(res.stdout);
  let passRate = res.exitCode === 0 ? 1 : 0;
  let trialCount = 1;
  if (typeof parsed?.passRate === "number" && Number.isFinite(parsed.passRate)) {
    passRate = round4(parsed.passRate);
  } else if (typeof parsed?.summary?.goal?.overallPassAt1 === "number") {
    passRate = round4(parsed.summary.goal.overallPassAt1);
    trialCount = parsed.summary.counts?.totalTrials ?? 1;
  } else if (
    parsed?.summary?.counts &&
    typeof parsed.summary.counts.passedTrials === "number" &&
    typeof parsed.summary.counts.totalTrials === "number" &&
    parsed.summary.counts.totalTrials > 0
  ) {
    passRate = round4(parsed.summary.counts.passedTrials / parsed.summary.counts.totalTrials);
    trialCount = parsed.summary.counts.totalTrials;
  }
  const runDir = parsed?.runDir ?? (parsed?.runId && evalHome ? path.join(evalHome, "runs", parsed.runId) : null);
  const trials = readTrialsFromRunDir(runDir);
  const outcomes = aggregateCaseOutcomes(trials, parsed?.summary ?? readSummaryFromRunDir(runDir));
  if (trials.length > 0) trialCount = trials.length;
  return { passRate, durationMs, trialCount, outcomes };
}

async function ensureWorktreeDepsForEval(hostRepo: string, targetWorktree: string): Promise<void> {
  const targetBackendNm = path.join(targetWorktree, "backend", "node_modules");
  if (fs.existsSync(targetBackendNm)) return;
  const hostBackendNm = path.join(hostRepo, "backend", "node_modules");
  if (!fs.existsSync(hostBackendNm)) return;
  try {
    await prepareDependencies(hostRepo, targetWorktree);
  } catch {
    // Fall back below if prepareDependencies could not clone symlinked test deps.
  }
  if (fs.existsSync(targetBackendNm)) return;
  for (const rel of ["node_modules", path.join("backend", "node_modules")]) {
    const src = path.join(hostRepo, rel);
    const dst = path.join(targetWorktree, rel);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.symlinkSync(fs.realpathSync(src), dst, "dir");
    }
  }
}

async function runHarnessEvalInWorktree(params: {
  backendHostRepo: string;
  targetWorktree: string;
  suite: EvolutionSuiteName;
  evalHome?: string;
  runner: CommandRunner;
}): Promise<MeasuredEvalRun> {
  const evalCliPath = path.join(params.targetWorktree, "evals", "tools", "cli.mts");
  const targetBackendDir = path.join(params.targetWorktree, "backend");
  const execBackendDir = fs.existsSync(path.join(targetBackendDir, "node_modules"))
    ? targetBackendDir
    : path.join(params.backendHostRepo, "backend");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PROMPTFOO_DISABLE_TELEMETRY: "1",
    RUNWEAVE_EVAL_HOST_REPO: path.resolve(params.backendHostRepo),
  };
  if (params.evalHome) env.RUNWEAVE_EVAL_HOME = path.resolve(params.evalHome);
  const runsBefore = listRunDirEntries(params.evalHome);
  const cliArgs = [
    "--dir",
    execBackendDir,
    "exec",
    "tsx",
    evalCliPath,
    "run",
    "--suite",
    params.suite,
    "--mode",
    "replay",
    "--skip-judge",
    "--json",
  ];
  const t0 = performance.now();
  const res = await params.runner("pnpm", cliArgs, { cwd: params.targetWorktree, env, timeoutMs: 600_000 });
  const durationMs = performance.now() - t0;
  const parsed = extractTrailingJson<EvalRunJsonSummary>(res.stdout);
  const runDir =
    parsed?.runDir ??
    (parsed?.runId && params.evalHome ? path.join(params.evalHome, "runs", parsed.runId) : null) ??
    findNewestRunDir(params.evalHome, runsBefore, params.suite);
  const trials = readTrialsFromRunDir(runDir);
  const summary = parsed?.summary ?? readSummaryFromRunDir(runDir);
  const outcomes = aggregateCaseOutcomes(trials, summary);

  let passRate = 0;
  let trialCount = trials.length;
  if (outcomes.size > 0) {
    let passed = 0;
    for (const o of outcomes.values()) {
      if (o.passed) passed += 1;
    }
    passRate = round4(passed / outcomes.size);
    if (trialCount === 0) trialCount = outcomes.size;
  } else if (typeof summary?.goal?.overallPassAt1 === "number") {
    passRate = round4(summary.goal.overallPassAt1);
    trialCount = summary.counts?.totalTrials ?? 0;
  } else if (
    summary?.counts &&
    typeof summary.counts.passedTrials === "number" &&
    typeof summary.counts.totalTrials === "number" &&
    summary.counts.totalTrials > 0
  ) {
    passRate = round4(summary.counts.passedTrials / summary.counts.totalTrials);
    trialCount = summary.counts.totalTrials;
  }

  return { passRate, durationMs, trialCount, outcomes };
}

function compareMeasuredRuns(
  baseline: MeasuredEvalRun,
  ablated: MeasuredEvalRun,
  coreAnchorIds: Set<string>,
): AblationEvalOutcome {
  let regressionDegraded = ablated.passRate < baseline.passRate;
  let coreAnchorDegraded = false;
  for (const [caseId, baseOutcome] of baseline.outcomes.entries()) {
    if (!baseOutcome.passed) continue;
    const cand = ablated.outcomes.get(caseId);
    if (!cand || !cand.passed) {
      if (baseOutcome.split === "regression") regressionDegraded = true;
      if (baseOutcome.isCoreAnchor || coreAnchorIds.has(caseId)) coreAnchorDegraded = true;
    }
  }
  return {
    baselinePassRate: baseline.passRate,
    ablatedPassRate: ablated.passRate,
    latencyDeltaMs: Math.round(ablated.durationMs - baseline.durationMs),
    regressionDegraded,
    coreAnchorDegraded,
  };
}

export async function runRealAblationEvaluation(
  ctx: AblationEvalContext,
  ledger: EvolutionLedgerStore,
  options: {
    evalCommand?: readonly string[];
    gitRunner?: CommandRunner;
    commandRunner?: CommandRunner;
  } = {},
): Promise<AblationEvalOutcome> {
  if (ctx.dryRun) {
    return {
      baselinePassRate: 0,
      ablatedPassRate: 0,
      latencyDeltaMs: null,
      regressionDegraded: false,
      coreAnchorDegraded: false,
      skipped: true,
      skipReason: "dry_run",
    };
  }
  if (!ctx.worktreeDir || !ctx.repoRoot) {
    return {
      baselinePassRate: 0,
      ablatedPassRate: 0,
      latencyDeltaMs: null,
      regressionDegraded: false,
      coreAnchorDegraded: false,
      skipped: true,
      skipReason: "missing_worktree",
    };
  }

  const gitRunner = options.gitRunner ?? defaultCommandRunner;
  const runner = options.commandRunner ?? defaultCommandRunner;
  const suite: EvolutionSuiteName = ctx.candidate.suite ?? "skill-routing";
  const hasCustomCommand = Boolean(options.evalCommand && options.evalCommand.length > 0);

  if (!hasCustomCommand) {
    const hasBackendPkg = fs.existsSync(path.join(ctx.repoRoot, "backend", "package.json"));
    const hasEvalCli = fs.existsSync(path.join(ctx.worktreeDir, "evals", "tools", "cli.mts"));
    const hasSuiteProvider = fs.existsSync(path.join(ctx.worktreeDir, "evals", "suites", suite, "provider.ts"));
    if (!hasBackendPkg || !hasEvalCli || !hasSuiteProvider) {
      return {
        baselinePassRate: 0,
        ablatedPassRate: 0,
        latencyDeltaMs: null,
        regressionDegraded: false,
        coreAnchorDegraded: false,
        skipped: true,
        skipReason: "no_eval_harness_configured",
      };
    }
    const runnable = collectRunnableReplayCases(ctx.worktreeDir, ctx.repoRoot, ctx.evalHome, suite);
    if (runnable.livingCaseIds.length === 0 && runnable.repoCaseIds.length === 0) {
      return {
        baselinePassRate: 0,
        ablatedPassRate: 0,
        latencyDeltaMs: null,
        regressionDegraded: false,
        coreAnchorDegraded: false,
        skipped: true,
        skipReason: "no_runnable_eval_cases",
      };
    }
  }

  const baseCommit =
    ctx.baseCommit?.trim() || (await resolveBaseCommit(ctx.repoRoot, ctx.baseRef ?? "origin/main", gitRunner));
  const baselineWt = path.join(
    ctx.repoRoot,
    ".worktree",
    `evolve-abl-base-${crypto.randomBytes(3).toString("hex")}`,
  );
  fs.mkdirSync(path.dirname(baselineWt), { recursive: true });
  const addRes = await runGit(ctx.repoRoot, ["worktree", "add", "--detach", baselineWt, baseCommit], gitRunner);
  if (addRes.exitCode !== 0) {
    throw new Error(`Failed to create ablation baseline worktree: ${(addRes.stderr || addRes.stdout).trim()}`);
  }

  try {
    if (!hasCustomCommand) {
      await ensureWorktreeDepsForEval(ctx.repoRoot, baselineWt);
      await ensureWorktreeDepsForEval(ctx.repoRoot, ctx.worktreeDir);
    }
    const baseline = hasCustomCommand
      ? await runCustomEvalCommand(options.evalCommand!, baselineWt, runner, ctx.evalHome)
      : await runHarnessEvalInWorktree({
          backendHostRepo: ctx.repoRoot,
          targetWorktree: baselineWt,
          suite,
          evalHome: ctx.evalHome,
          runner,
        });
    const ablated = hasCustomCommand
      ? await runCustomEvalCommand(options.evalCommand!, ctx.worktreeDir, runner, ctx.evalHome)
      : await runHarnessEvalInWorktree({
          backendHostRepo: ctx.repoRoot,
          targetWorktree: ctx.worktreeDir,
          suite,
          evalHome: ctx.evalHome,
          runner,
        });

    if (baseline.trialCount === 0 || ablated.trialCount === 0) {
      return {
        baselinePassRate: 0,
        ablatedPassRate: 0,
        latencyDeltaMs: null,
        regressionDegraded: false,
        coreAnchorDegraded: false,
        skipped: true,
        skipReason: "no_runnable_eval_cases",
      };
    }

    const coreAnchorIds = new Set(
      ledger.listLivingCases(suite, "active").filter((c) => c.isCoreAnchor).map((c) => c.caseId),
    );
    return compareMeasuredRuns(baseline, ablated, coreAnchorIds);
  } finally {
    await cleanupEvolutionWorktree(ctx.repoRoot, baselineWt, gitRunner);
  }
}
