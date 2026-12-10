#!/usr/bin/env -S pnpm --dir backend exec tsx
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as errorPolicyNs from "../core/error-policy.ts";
import * as judgeNs from "../core/judge.ts";
import * as harnessNs from "../core/live-harness.ts";
import * as verifierNs from "../core/live-verifier.ts";
import * as livingReplayNs from "../core/living-replay.ts";
import * as manifestNs from "../core/manifest.ts";
import * as regradeNs from "../core/regrade.ts";
import * as reportNs from "../core/report.ts";
import * as statsNs from "../core/stats.ts";
import * as typesNs from "../core/types.ts";
import type { ModelCliProvider } from "../core/judge.ts";
import type {
  EvalCallBudget,
  EvalCase,
  EvalEffort,
  EvalJudgeMode,
  EvalRunManifest,
  EvalRunMode,
  EvalRunOptions,
  EvalSuiteModule,
  EvalSuiteName,
  EvalTrialRecord,
  Exemplar,
  LiveTerminalArmLease,
  RubricSpec,
  SuiteExecutionContext,
} from "../core/types.ts";
import { runCurate } from "./curate.mts";
import { runTerminalStateSuite } from "./terminal-state-runner.mts";
import { runTrajectoryRealityAuditCli } from "./trajectory-reality-audit.mts";
import * as trajSnapsNs from "./trajectory-snapshots.ts";

function unwrapNs<T extends object>(mod: T): T {
  const rec = mod as Record<string, unknown>;
  if (rec.default && typeof rec.default === "object" && Object.keys(rec).every((k) => k === "default" || k === "module.exports")) {
    return rec.default as T;
  }
  return mod;
}

const { applyTrialErrorPolicy } = unwrapNs(errorPolicyNs);
const { calibrateJudge, selectDefaultHeterogeneousJudge, setJudgeMode, setSkipJudge } = unwrapNs(judgeNs);
const { evaluateRuntimeSnapshotCase, isLivingHarvestReplayCase } = unwrapNs(livingReplayNs);
const { regradeRun } = unwrapNs(regradeNs);
const {
  clearVerifiedLiveSessionsForRun,
  issueLiveTerminalArmLease,
  releaseLiveTerminalLease,
} = unwrapNs(harnessNs);
const { verifyScheduledTaskTrialsBeforePersist } = unwrapNs(verifierNs);
const { curateTrajectorySnapshots, verifyTrajectorySnapshots } = unwrapNs(trajSnapsNs);
const {
  appendTrialRecord,
  assertNoAntiLeakage,
  assertNoHoldoutAntiLeakage,
  atomicWritePrivateFile,
  createExclusiveRunDir,
  ensurePrivateDir,
  EvalValidationError,
  findLatestMatchingJudgeCalibration,
  getEvalHomeDir,
  getGitRepoInfo,
  getPromptfooStateDir,
  getSuiteRepoDir,
  getUserJudgeHoldoutPath,
  isEvalSuiteName,
  listSavedRuns,
  loadJudgeHoldoutSamples,
  loadMergedCases,
  loadMergedExemplarsAndRubrics,
  loadRunArtifacts,
  resolveRepoRoot,
  resolveRunDir,
  sha256Json,
  writeRunManifest,
} = unwrapNs(manifestNs);
const { writeAllRunReports } = unwrapNs(reportNs);
const { computeFourDimensionSummary } = unwrapNs(statsNs);
const { EVAL_EXIT_CODES, EVAL_SUITES } = unwrapNs(typesNs);

process.env.PROMPTFOO_DISABLE_TELEMETRY = "1";

function getPromptfooEnv(): NodeJS.ProcessEnv {
  const stateDir = getPromptfooStateDir();
  ensurePrivateDir(stateDir);
  return { ...process.env, PROMPTFOO_DISABLE_TELEMETRY: "1", PROMPTFOO_CONFIG_DIR: stateDir };
}

class CallBudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CallBudgetExceededError";
  }
}

function resolvePromptfooBin(repoRoot: string): string {
  const candidates: string[] = [
    path.join(repoRoot, "node_modules", ".bin", "promptfoo"),
    path.join(repoRoot, "backend", "node_modules", ".bin", "promptfoo"),
  ];
  try {
    const commonDirRes = spawnSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
    const commonDir = commonDirRes.status === 0 ? commonDirRes.stdout.trim() : "";
    if (commonDir) {
      const mainRepoRoot = path.resolve(repoRoot, commonDir, "..");
      candidates.push(
        path.join(mainRepoRoot, "node_modules", ".bin", "promptfoo"),
        path.join(mainRepoRoot, "backend", "node_modules", ".bin", "promptfoo"),
      );
    }
  } catch {
    // ignore git lookup failure
  }
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return "promptfoo";
}

function tryImportIntoPromptfoo(repoRoot: string, resultsPath: string): boolean {
  if (!fs.existsSync(resultsPath)) return false;
  const bin = resolvePromptfooBin(repoRoot);
  const res = spawnSync(bin, ["import", resultsPath], {
    cwd: repoRoot,
    env: getPromptfooEnv(),
    encoding: "utf8",
    stdio: "pipe",
    timeout: 30_000,
  });
  if (res.status === 0) return true;
  const detail = res.error?.message || res.stderr?.trim() || res.stdout?.trim() || `exit=${String(res.status)}`;
  console.error(`[eval:promptfoo] import failed (${bin}): ${detail.slice(0, 240)}`);
  return false;
}

function createCallBudget(maxCalls?: number): EvalCallBudget {
  let limit: number | null = null;
  if (maxCalls !== undefined) {
    if (!Number.isInteger(maxCalls) || maxCalls < 0) {
      throw new EvalValidationError(`Flag --max-calls must be an integer >= 0 (got "${String(maxCalls)}")`);
    }
    limit = maxCalls;
  }
  let usedCalls = 0;
  return {
    maxCalls: limit,
    get usedCalls() { return usedCalls; },
    consume(count = 1) {
      if (limit !== null && usedCalls + count > limit) {
        throw new CallBudgetExceededError(`Call budget exceeded: used=${usedCalls}, requested=${count}, maxCalls=${limit}`);
      }
      usedCalls += count;
    },
    remaining() { return limit === null ? null : Math.max(0, limit - usedCalls); },
  };
}

function parseFlagMap(argv: string[]): { flags: Map<string, string | boolean>; positionals: string[] } {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") continue;
    if (!token.startsWith("--")) { positionals.push(token); continue; }
    const eqIdx = token.indexOf("=");
    if (eqIdx > 2) { flags.set(token.slice(2, eqIdx), token.slice(eqIdx + 1)); continue; }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) { flags.set(key, next); i += 1; }
    else flags.set(key, true);
  }
  return { flags, positionals };
}

const strFlag = (flags: Map<string, string | boolean>, key: string) => {
  const v = flags.get(key);
  return typeof v === "string" ? v : undefined;
};

const boolFlag = (flags: Map<string, string | boolean>, key: string) => {
  const v = flags.get(key);
  return typeof v === "boolean" ? v : typeof v === "string" ? v === "true" || v === "1" : false;
};

function numFlag(flags: Map<string, string | boolean>, key: string): number | undefined {
  const v = strFlag(flags, key);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new EvalValidationError(`Flag --${key} must be a valid number (got "${v}")`);
  return n;
}

function parseAblationFlags(raw?: string): Record<string, boolean | string> | undefined {
  if (!raw) return undefined;
  const out: Record<string, boolean | string> = {};
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      out[k] = v === "true" ? true : v === "false" ? false : v;
    } else {
      out[part] = true;
    }
  }
  return out;
}

async function loadSuiteModule(repoRoot: string, suite: EvalSuiteName): Promise<EvalSuiteModule> {
  const providerPath = path.join(getSuiteRepoDir(repoRoot, suite), "provider.ts");
  if (!fs.existsSync(providerPath)) throw new EvalValidationError(`Suite provider not found at ${providerPath}.`);
  const mod = (await import(pathToFileURL(providerPath).href)) as {
    suiteModule?: EvalSuiteModule;
    default?: { suiteModule?: EvalSuiteModule };
  };
  const suiteModule = mod.suiteModule ?? mod.default?.suiteModule;
  if (!suiteModule || typeof suiteModule.executeCase !== "function") {
    throw new EvalValidationError(`Suite provider ${providerPath} must export 'suiteModule' with executeCase().`);
  }
  return suiteModule;
}

function selectCasesForRun(cases: EvalCase[], options: EvalRunOptions): EvalCase[] {
  let selected = [...cases];
  if (options.caseIds?.length) {
    const allow = new Set(options.caseIds);
    selected = selected.filter((c) => allow.has(c.id));
    if (selected.length === 0) throw new EvalValidationError(`No matching cases found for --case ${options.caseIds.join(",")}`);
    return selected;
  }
  if (options.mode === "replay") {
    return selected.filter((c) => c.executionKind === "snapshot_replay");
  }
  return selected;
}

function trialsCountForCase(evalCase: EvalCase, mode: EvalRunMode): number {
  if (mode === "full") return 3;
  if (mode === "quick") return evalCase.flakyWatch ? 3 : 1;
  return 1;
}

const SHARED_HOST_SUITES = new Set<EvalSuiteName>(["runtime-status-triage"]);

function resolveEffectiveConcurrency(suite: EvalSuiteName, requested: number): number {
  if (SHARED_HOST_SUITES.has(suite) && requested > 1) {
    console.error(
      `[eval:run] Suite "${suite}" mutates shared host fault sources; clamping --concurrency ${requested} -> 1 to prevent fault collisions.`,
    );
    return 1;
  }
  return requested;
}

function normalizeSkippedJudgeTrial(trial: EvalTrialRecord, skipJudge: boolean): EvalTrialRecord {
  if (!skipJudge) return trial;
  const cleanedRubrics = trial.rubricResults.filter((r) => r.judgeProvider !== "skipped");
  return {
    ...trial,
    rubricResults: cleanedRubrics,
    judgeSkipped: true,
    metadata: { ...(trial.metadata ?? {}), judgeSkipped: true },
  };
}

function buildRunnerErrorTrial(params: {
  runId: string;
  evalCase: EvalCase;
  trialIndex: number;
  totalTrials: number;
  startedAt: string;
  latencyMs: number;
  skipJudge: boolean;
  error: unknown;
}): EvalTrialRecord {
  const message = params.error instanceof Error ? params.error.message : String(params.error);
  const kind = params.error instanceof CallBudgetExceededError ? "call_budget_exceeded" : "runner_exception";
  return {
    runId: params.runId,
    suite: params.evalCase.suite,
    caseId: params.evalCase.id,
    caseGroup: params.evalCase.group,
    split: params.evalCase.split,
    flakyWatch: Boolean(params.evalCase.flakyWatch),
    capabilityTags: params.evalCase.capabilityTags ?? [],
    trialIndex: params.trialIndex,
    totalTrials: params.totalTrials,
    executionKind: params.evalCase.executionKind,
    executionPolicy: "none",
    startedAt: params.startedAt,
    finishedAt: new Date().toISOString(),
    passed: false,
    hardCheckPassed: false,
    rubricPassed: false,
    judgeSkipped: params.skipJudge || undefined,
    vetoTriggered: false,
    vetoViolations: [],
    postChecks: [{ kind, passed: false, detail: message }],
    rubricResults: [],
    candidateOutput: "",
    inputSummary: params.evalCase.title ?? params.evalCase.id,
    metrics: { latencyMs: params.latencyMs },
    error: message,
    metadata: { runnerError: true, errorKind: kind, ...(params.skipJudge ? { judgeSkipped: true } : {}) },
  };
}

async function runSuiteTasksBounded(params: {
  runId: string;
  tasks: Array<{ evalCase: EvalCase; trialIndex: number; totalTrials: number }>;
  concurrency: number;
  skipJudge: boolean;
  execute: (task: { evalCase: EvalCase; trialIndex: number; totalTrials: number }) => Promise<EvalTrialRecord[]>;
  onFlush: (trials: EvalTrialRecord[]) => void;
}): Promise<void> {
  const { runId, tasks, concurrency, skipJudge, execute, onFlush } = params;
  if (tasks.length === 0) return;
  const results = new Array<EvalTrialRecord[] | undefined>(tasks.length);
  let nextClaim = 0;
  let nextFlush = 0;
  let stopClaiming = false;

  const flushReady = () => {
    while (nextFlush < results.length && results[nextFlush] !== undefined) {
      onFlush(results[nextFlush]!);
      nextFlush += 1;
    }
  };

  const worker = async () => {
    while (true) {
      if (stopClaiming) return;
      const idx = nextClaim++;
      if (idx >= tasks.length) return;
      const task = tasks[idx]!;
      const startedAt = new Date().toISOString();
      const t0 = Date.now();
      try {
        const rawTrials = await execute(task);
        results[idx] = rawTrials.map((t) => normalizeSkippedJudgeTrial(t, skipJudge));
        flushReady();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[eval:run] Trial error (${task.evalCase.suite}/${task.evalCase.id}#${task.trialIndex + 1}): ${msg}`);
        results[idx] = [
          buildRunnerErrorTrial({
            runId,
            evalCase: task.evalCase,
            trialIndex: task.trialIndex,
            totalTrials: task.totalTrials,
            startedAt,
            latencyMs: Date.now() - t0,
            skipJudge,
            error: err,
          }),
        ];
        if (err instanceof CallBudgetExceededError) {
          stopClaiming = true;
        }
        flushReady();
      }
    }
  };

  const workerCount = Math.min(Math.max(1, concurrency), tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  // Flush any sparse tail entries if stopClaiming halted before all tasks were claimed.
  for (let i = nextFlush; i < results.length; i += 1) {
    if (results[i] !== undefined) onFlush(results[i]!);
  }
}

async function handleRun(argv: string[]): Promise<number> {
  const { flags } = parseFlagMap(argv);
  const suiteArg = strFlag(flags, "suite") ?? "";
  if (suiteArg === "terminal-state") {
    return runTerminalStateSuite(flags);
  }
  if (suiteArg !== "all" && !isEvalSuiteName(suiteArg)) {
    throw new EvalValidationError(`--suite must be one of ${EVAL_SUITES.join(", ")}, terminal-state, or "all" (got "${suiteArg}")`);
  }
  const modeArg = (strFlag(flags, "mode") ?? "quick") as EvalRunMode;
  if (!["quick", "full", "replay", "ablation"].includes(modeArg)) {
    throw new EvalValidationError(`--mode must be quick|full|replay|ablation (got "${modeArg}")`);
  }
  const effortArg = strFlag(flags, "effort") as EvalEffort | undefined;
  if (effortArg && !["low", "medium", "high"].includes(effortArg)) {
    throw new EvalValidationError(`--effort must be low|medium|high`);
  }
  const requestedConcurrency = numFlag(flags, "concurrency") ?? 1;
  if (!Number.isInteger(requestedConcurrency) || requestedConcurrency < 1) {
    throw new EvalValidationError(`--concurrency must be an integer >= 1 (got "${requestedConcurrency}")`);
  }
  const skipJudge = boolFlag(flags, "skip-judge") || process.env.RUNWEAVE_EVAL_SKIP_JUDGE === "1";
  const judgeModeRaw = strFlag(flags, "judge-mode") ?? process.env.RUNWEAVE_EVAL_JUDGE_MODE ?? "single";
  if (judgeModeRaw !== "single" && judgeModeRaw !== "cross-model") {
    throw new EvalValidationError(`--judge-mode must be single|cross-model (got "${judgeModeRaw}")`);
  }
  const judgeMode = judgeModeRaw as EvalJudgeMode;
  const provider = strFlag(flags, "provider");
  const defaultJudge = selectDefaultHeterogeneousJudge(provider);
  const caseFlag = strFlag(flags, "case");
  const jsonOut = boolFlag(flags, "json");

  const options: EvalRunOptions = {
    suite: suiteArg,
    mode: modeArg,
    target: strFlag(flags, "target") ?? "stable",
    provider,
    model: strFlag(flags, "model"),
    effort: effortArg,
    fewShot: numFlag(flags, "few-shot") ?? 3,
    judgeMode,
    judgeProvider: skipJudge
      ? "skipped"
      : judgeMode === "cross-model"
        ? "cross-model(codex+agy)"
        : (strFlag(flags, "judge-provider") ?? defaultJudge.provider),
    judgeModel: skipJudge ? "skipped" : (strFlag(flags, "judge-model") ?? defaultJudge.model),
    baseline: strFlag(flags, "baseline"),
    caseIds: caseFlag ? caseFlag.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    maxCalls: numFlag(flags, "max-calls"),
    concurrency: requestedConcurrency,
    skipJudge: skipJudge || undefined,
    liveExperienceStore: boolFlag(flags, "live-experience-store"),
    ablationFlags: parseAblationFlags(strFlag(flags, "ablation")),
    json: jsonOut,
  };

  const repoRoot = resolveRepoRoot();
  const candidateSuites: EvalSuiteName[] = options.suite === "all" ? [...EVAL_SUITES] : [options.suite];
  const suitesToRun: EvalSuiteName[] = [];

  const loadedBySuite = new Map<EvalSuiteName, { selectedCases: EvalCase[]; rubrics: RubricSpec[]; exemplars: Exemplar[]; module: EvalSuiteModule }>();
  const allCases: EvalCase[] = [];
  const allExemplars: Exemplar[] = [];
  const allRubrics: RubricSpec[] = [];

  for (const suite of candidateSuites) {
    const cases = loadMergedCases(repoRoot, suite);
    const { rubrics, exemplars } = loadMergedExemplarsAndRubrics(repoRoot, suite);
    assertNoAntiLeakage(cases, exemplars);
    const selectedCases = selectCasesForRun(cases, options);
    if (selectedCases.length === 0) {
      if (options.suite === "all" && options.mode === "replay") {
        console.error(
          `[eval:run] Skipping suite "${suite}" in --mode replay (0 snapshot_replay cases; live-only suite).`,
        );
        continue;
      }
      throw new EvalValidationError(
        `Suite "${suite}" has no snapshot_replay cases for --mode replay. Use --mode quick/full or --case <id> for live suites.`,
      );
    }
    const module = await loadSuiteModule(repoRoot, suite);
    suitesToRun.push(suite);
    loadedBySuite.set(suite, { selectedCases, rubrics, exemplars, module });
    allCases.push(...selectedCases);
    allExemplars.push(...exemplars);
    allRubrics.push(...rubrics);
  }
  if (suitesToRun.length === 0) {
    throw new EvalValidationError(`No cases selected for --suite ${options.suite} --mode ${options.mode}.`);
  }

  const suiteConcurrency = new Map<EvalSuiteName, number>();
  for (const suite of suitesToRun) {
    suiteConcurrency.set(suite, resolveEffectiveConcurrency(suite, requestedConcurrency));
  }
  const effectiveConcurrency = Math.max(...suiteConcurrency.values());

  // Validate --max-calls before creating run directory.
  const callBudget = createCallBudget(options.maxCalls);

  const baselineArtifacts = options.baseline ? loadRunArtifacts(options.baseline) : undefined;
  const { runId, runDir } = createExclusiveRunDir(options.suite, repoRoot);
  const gitInfo = getGitRepoInfo(repoRoot);
  const manifest: EvalRunManifest = {
    runnerPid: process.pid,
    schemaVersion: 1,
    runId,
    suite: options.suite,
    suitesIncluded: suitesToRun,
    mode: options.mode,
    target: options.target,
    createdAt: new Date().toISOString(),
    repoHead: gitInfo.head,
    repoBranch: gitInfo.branch,
    provider: options.provider,
    model: options.model,
    effort: options.effort,
    fewShot: options.fewShot,
    judgeMode: options.judgeMode,
    judgeProvider: options.judgeProvider,
    judgeModel: options.judgeModel,
    baselineRunId: baselineArtifacts?.manifest.runId,
    maxCalls: options.maxCalls,
    concurrency: requestedConcurrency,
    effectiveConcurrency,
    skipJudge: skipJudge || undefined,
    liveExperienceStore: options.liveExperienceStore || undefined,
    ablationFlags: options.ablationFlags,
    caseIds: allCases.map((c) => c.id),
    flakyWatchCaseIds: allCases.filter((c) => c.flakyWatch).map((c) => c.id),
    exemplarIds: allExemplars.map((e) => e.id),
    hashes: {
      casesSha256: sha256Json(allCases),
      exemplarsSha256: sha256Json(allExemplars),
      rubricsSha256: sha256Json(allRubrics),
    },
    antiLeakageVerified: true,
  };
  writeRunManifest(runDir, manifest, repoRoot);

  const allTrials: EvalTrialRecord[] = [];
  const integrityViolations: string[] = [];
  const prevSkipEnv = process.env.RUNWEAVE_EVAL_SKIP_JUDGE;
  const prevJudgeModeEnv = process.env.RUNWEAVE_EVAL_JUDGE_MODE;
  setSkipJudge(skipJudge);
  setJudgeMode(judgeMode);
  if (skipJudge) process.env.RUNWEAVE_EVAL_SKIP_JUDGE = "1";
  process.env.RUNWEAVE_EVAL_JUDGE_MODE = judgeMode;
  try {
    for (const suite of suitesToRun) {
      const bundle = loadedBySuite.get(suite)!;
      const baseCtx: SuiteExecutionContext = {
        runId, runDir, repoRoot, options,
        rubrics: bundle.rubrics,
        exemplars: bundle.exemplars,
        callBudget,
      };
      const tasks: Array<{ evalCase: EvalCase; trialIndex: number; totalTrials: number }> = [];
      for (const evalCase of bundle.selectedCases) {
        const totalTrials = trialsCountForCase(evalCase, options.mode);
        for (let trialIndex = 0; trialIndex < totalTrials; trialIndex++) {
          tasks.push({ evalCase, trialIndex, totalTrials });
        }
      }
      await runSuiteTasksBounded({
        runId,
        tasks,
        concurrency: suiteConcurrency.get(suite) ?? 1,
        skipJudge,
        execute: async (task) => {
          const taskStartedAt = new Date().toISOString();
          const expectedArms =
            task.evalCase.executionKind === "live_terminal"
              ? bundle.module.resolveExpectedLiveArms?.(task.evalCase, options)
              : undefined;
          const issuedLeases =
            task.evalCase.executionKind === "live_terminal" && expectedArms
              ? new Map<string, LiveTerminalArmLease>(
                  expectedArms.map((arm) => [
                    arm,
                    issueLiveTerminalArmLease({
                      runId,
                      suite,
                      caseId: task.evalCase.id,
                      trialIndex: task.trialIndex,
                      arm,
                    }),
                  ]),
                )
              : undefined;
          const taskCtx: SuiteExecutionContext = {
            ...baseCtx,
            acquireArmLease: (arm: string) => {
              if (!issuedLeases) {
                throw new Error(
                  `acquireArmLease("${arm}") called for non-live_terminal case ${task.evalCase.id}`,
                );
              }
              const lease = issuedLeases.get(arm);
              if (!lease) {
                throw new Error(
                  `acquireArmLease("${arm}") rejected: not in expectedArms [${[...issuedLeases.keys()].join(", ")}] for ${task.evalCase.id}`,
                );
              }
              return lease;
            },
          };

          let rawTrials: EvalTrialRecord[] = [];
          let executionError: string | undefined;
          try {
            if (isLivingHarvestReplayCase(task.evalCase)) {
              const livingTrial = await evaluateRuntimeSnapshotCase(
                task.evalCase,
                task.trialIndex,
                task.totalTrials,
                taskCtx,
              );
              rawTrials = [livingTrial];
            } else {
              const rawResult = await bundle.module.executeCase(
                task.evalCase,
                task.trialIndex,
                task.totalTrials,
                taskCtx,
              );
              rawTrials = Array.isArray(rawResult?.trials) ? rawResult.trials : [];
            }
          } catch (err) {
            executionError = err instanceof Error ? err.message : String(err);
            if (task.evalCase.executionKind !== "live_terminal") {
              if (issuedLeases) {
                for (const lease of issuedLeases.values()) {
                  releaseLiveTerminalLease(lease);
                }
              }
              throw err;
            }
            console.error(
              `[eval:run] live_terminal execution error (${task.evalCase.suite}/${task.evalCase.id}#${task.trialIndex + 1}): ${executionError}`,
            );
          }
          const verified = await verifyScheduledTaskTrialsBeforePersist({
            runId,
            evalCase: task.evalCase,
            trialIndex: task.trialIndex,
            totalTrials: task.totalTrials,
            startedAt: taskStartedAt,
            skipJudge,
            rawTrials,
            expectedArms,
            issuedLeases,
            executionError,
          });
          if (verified.integrityViolations.length > 0) {
            integrityViolations.push(...verified.integrityViolations);
            console.error(
              `[eval:integrity] ${task.evalCase.suite}/${task.evalCase.id}#${task.trialIndex + 1}: ${verified.integrityViolations.join(", ")}`,
            );
          }
          return verified.trials;
        },
        onFlush: (trials) => {
          for (const rawTrial of trials) {
            const trial = applyTrialErrorPolicy(rawTrial);
            appendTrialRecord(runDir, trial, repoRoot);
            allTrials.push(trial);
          }
        },
      });
    }
  } finally {
    clearVerifiedLiveSessionsForRun(runId);
    setSkipJudge(false);
    setJudgeMode("single");
    if (prevSkipEnv === undefined) delete process.env.RUNWEAVE_EVAL_SKIP_JUDGE;
    else process.env.RUNWEAVE_EVAL_SKIP_JUDGE = prevSkipEnv;
    if (prevJudgeModeEnv === undefined) delete process.env.RUNWEAVE_EVAL_JUDGE_MODE;
    else process.env.RUNWEAVE_EVAL_JUDGE_MODE = prevJudgeModeEnv;
  }

  const calibrationAttachment =
    !skipJudge && manifest.suite !== "all"
      ? (() => {
          const loaded = loadedBySuite.get(manifest.suite);
          return loaded
            ? findLatestMatchingJudgeCalibration({
                suite: manifest.suite,
                judgeProvider: manifest.judgeProvider,
                judgeModel: manifest.judgeModel,
                fewShot: manifest.fewShot,
                rubrics: loaded.rubrics,
                exemplars: loaded.exemplars,
              })
            : undefined;
        })()
      : undefined;

  const summary = computeFourDimensionSummary(
    manifest,
    allTrials,
    baselineArtifacts ? { runId: baselineArtifacts.manifest.runId, trials: baselineArtifacts.trials } : undefined,
    calibrationAttachment,
  );
  const reportPaths = writeAllRunReports(runDir, manifest, allTrials, summary, repoRoot);
  const importedPromptfoo = tryImportIntoPromptfoo(repoRoot, reportPaths.promptfooResultsPath);

  if (jsonOut) {
    process.stdout.write(`${JSON.stringify({ runId, runDir, manifest, summary, integrityViolations, reports: { ...reportPaths, importedPromptfoo } }, null, 2)}\n`);
  } else {
    const verdict =
      integrityViolations.length > 0
        ? "INTEGRITY_ERROR"
        : summary.counts.infraCircuitBroken
          ? "INVALID_INFRA"
          : summary.vetoTriggered
            ? "VETO_FAIL"
            : summary.overallPassed
              ? "PASS"
              : "FAIL";
    const judgeTag = skipJudge ? " [JUDGE SKIPPED]" : "";
    console.log(`[eval:run] ${runId} suite=${manifest.suite} mode=${manifest.mode} concurrency=${effectiveConcurrency} verdict=${verdict}${judgeTag}`);
    if (integrityViolations.length > 0) {
      console.error(`  Integrity Violations (${integrityViolations.length}): ${Array.from(new Set(integrityViolations)).join(", ")}`);
    }
    const invalidNote =
      (summary.counts.invalidTrials ?? 0) > 0
        ? `, invalidInfra=${summary.counts.invalidTrials} (${((summary.counts.infraErrorRate ?? 0) * 100).toFixed(1)}%)`
        : "";
    console.log(`  Trials: ${summary.counts.passedTrials}/${summary.counts.validTrials ?? summary.counts.totalTrials} valid passed (total=${summary.counts.totalTrials}), vetoes=${summary.counts.vetoTrials}${invalidNote}`);
    if (typeof summary.judgeQuality.quoteGroundingRate === "number" || (summary.judgeQuality.unknownCount ?? 0) > 0) {
      const qRate =
        typeof summary.judgeQuality.quoteGroundingRate === "number"
          ? `quoteGrounding=${(summary.judgeQuality.quoteGroundingRate * 100).toFixed(1)}%`
          : "";
      const uRate =
        (summary.judgeQuality.unknownCount ?? 0) > 0
          ? `unknown=${summary.judgeQuality.unknownCount} (${((summary.judgeQuality.unknownRate ?? 0) * 100).toFixed(1)}%)`
          : "";
      console.log(`  Judge Grounding: ${[qRate, uRate].filter(Boolean).join(" | ")}`);
    }
    console.log(
      `  Goal: Pass@1=${(summary.goal.overallPassAt1 * 100).toFixed(1)}% Pass^k=${(summary.goal.overallPassPowerK * 100).toFixed(1)}%` +
        (summary.goal.flakyWatchPassPowerK !== null ? ` flakyWatch Pass^3=${(summary.goal.flakyWatchPassPowerK * 100).toFixed(1)}%` : ""),
    );
    if (summary.judgeQuality.calibration) {
      const cal = summary.judgeQuality.calibration;
      console.log(
        `  Judge Calibration: status=${cal.status}` +
          (cal.calibrationSource ? ` source=${cal.calibrationSource}` : "") +
          (typeof cal.sampleCount === "number" ? ` n=${cal.sampleCount}` : "") +
          (typeof cal.cohenKappaVerdict === "number" ? ` kappa=${cal.cohenKappaVerdict}` : ""),
      );
      for (const [dim, d] of Object.entries(summary.judgeQuality.byDimension)) {
        if (typeof d.adjustedPassRate === "number") {
          const ci = d.adjustedPassRateCi95
            ? ` [${(d.adjustedPassRateCi95[0] * 100).toFixed(1)}%, ${(d.adjustedPassRateCi95[1] * 100).toFixed(1)}%]`
            : "";
          console.log(
            `    [${dim}] raw=${(d.passRate * 100).toFixed(1)}% -> adjusted=${(d.adjustedPassRate * 100).toFixed(1)}%${ci}`,
          );
        }
      }
    }
    console.log(`  Report HTML: ${reportPaths.htmlPath}`);
    console.log(`  Summary JSON: ${reportPaths.summaryPath}`);
    console.log(`  Promptfoo UI: pnpm eval:view -- --run ${runId} (imported=${importedPromptfoo})`);
  }
  if (integrityViolations.length > 0) {
    return EVAL_EXIT_CODES.VALIDATION_OR_LEAKAGE_ERROR;
  }
  return summary.overallPassed && !summary.vetoTriggered ? EVAL_EXIT_CODES.OK : EVAL_EXIT_CODES.EVAL_FAILED_OR_VETO;
}

async function handleView(argv: string[]): Promise<number> {
  const { flags } = parseFlagMap(argv);
  const repoRoot = resolveRepoRoot();
  const runArg = strFlag(flags, "run");
  const port = strFlag(flags, "port") ?? "15500";
  const noOpen = boolFlag(flags, "no-open");

  const targetRunDir = runArg ? resolveRunDir(runArg) : listSavedRuns({ limit: 1 })[0]?.runDir;
  if (targetRunDir) {
    const pfResults = path.join(targetRunDir, "promptfoo-results.json");
    const htmlPath = path.join(targetRunDir, "report.html");
    if (fs.existsSync(pfResults)) tryImportIntoPromptfoo(repoRoot, pfResults);
    if (fs.existsSync(htmlPath)) console.log(`[eval:view] Static HTML report: ${htmlPath}`);
  }

  const bin = resolvePromptfooBin(repoRoot);
  const stateDir = getPromptfooStateDir();
  ensurePrivateDir(stateDir);
  console.log(`[eval:view] Starting Promptfoo UI on http://localhost:${port} (telemetry disabled, state=${stateDir})`);
  return new Promise<number>((resolve, reject) => {
    const child = spawn(bin, ["view", "--port", port, noOpen ? "-n" : "-y"], {
      cwd: repoRoot,
      env: getPromptfooEnv(),
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 0));
  });
}

async function handleCurate(argv: string[]): Promise<number> {
  const { flags } = parseFlagMap(argv);
  const suiteRaw = strFlag(flags, "suite") ?? "";
  if (!isEvalSuiteName(suiteRaw)) {
    throw new EvalValidationError(`--suite must be one of ${EVAL_SUITES.join(", ")} (got "${suiteRaw}")`);
  }
  const jsonOut = boolFlag(flags, "json");
  if (boolFlag(flags, "curate-trajectory-snapshots")) {
    const created = curateTrajectorySnapshots({
      repoRoot: resolveRepoRoot(),
      activityDbPath: strFlag(flags, "activity-db"),
      rawHookSourcePath: strFlag(flags, "raw-hook-source"),
    });
    if (jsonOut) process.stdout.write(`${JSON.stringify(created, null, 2)}\n`);
    else console.log(`[eval:curate] curated ${created.manifest.snapshots.length} trajectory snapshots -> ${created.manifestPath}`);
    return EVAL_EXIT_CODES.OK;
  }
  if (boolFlag(flags, "verify-snapshots")) {
    const verified = verifyTrajectorySnapshots({
      repoRoot: resolveRepoRoot(),
      activityDbPath: strFlag(flags, "activity-db"),
    });
    if (jsonOut) process.stdout.write(`${JSON.stringify(verified, null, 2)}\n`);
    else console.log(`[eval:curate] verify-snapshots ok=${verified.ok} checked=${verified.checked}${verified.errors.length ? ` errors=${verified.errors.join("; ")}` : ""}`);
    return verified.ok ? EVAL_EXIT_CODES.OK : EVAL_EXIT_CODES.VALIDATION_OR_LEAKAGE_ERROR;
  }
  const res = await runCurate({
    suite: suiteRaw,
    fromLogs: boolFlag(flags, "from-logs") || true,
    sinceDays: numFlag(flags, "since-days") ?? 14,
    limit: numFlag(flags, "limit") ?? 20,
    expandVariants: numFlag(flags, "expand-variants") ?? 0,
    exportSnapshots: boolFlag(flags, "export-snapshots"),
    exportHoldoutTemplate: boolFlag(flags, "export-holdout-template"),
    dimension: strFlag(flags, "dimension"),
    provider: strFlag(flags, "provider") as ModelCliProvider | undefined,
    model: strFlag(flags, "model"),
    target: strFlag(flags, "target") ?? "stable",
    json: jsonOut,
  });

  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    console.log(`[eval:curate] suite=${res.suite} readOnly=true source=${res.sourcePath} sampled=${res.sampledCount}`);
    if (res.supervisionAudit) {
      const a = res.supervisionAudit;
      console.log(
        `  Audit: total=${a.totalDecisions} (window=${a.windowDecisions}) | evidence_gap=${a.evidenceGapHolds.total} (falseHold=${a.evidenceGapHolds.falseHoldCandidates}, tooLarge/outside=${a.evidenceGapHolds.withTooLargeOrOutsideProject}) | postCompletedPushback=${a.completedFollowUpPushback.pushbackCount}/${a.completedFollowUpPushback.completedWithNextUserTurn}`,
      );
      console.log(
        `  TurnActions Join: matched=${a.turnActionsJoin.matchedThreads}/${a.turnActionsJoin.checkedThreads} (agy=${a.turnActionsJoin.byProvider.agy}, codex=${a.turnActionsJoin.byProvider.codex}) | agyCompletedNonZeroCmd=${a.turnActionsJoin.agyCompletedWithNonZeroCommandCount}/${a.turnActionsJoin.agyCompletedCheckedCount} | latency p50=${a.latencyMs.p50}ms p90=${a.latencyMs.p90}ms`,
      );
    }
    if (res.scheduledTasksAudit) {
      const s = res.scheduledTasksAudit;
      console.log(
        `  ScheduledTasks: tasks=${s.totalTasks} runs=${s.totalRuns} nonEmptyArtifacts=${s.nonEmptyArtifactsCount} (${(s.zeroArtifactsRate * 100).toFixed(1)}% zero) modes=${JSON.stringify(s.byRuntimeMode)}`,
      );
    }
    for (const s of res.samples.slice(0, 10)) console.log(`  - ${s.sourceKind} ${s.sourceId} [${s.signal}]`);
    if (res.snapshotExportDir) console.log(`  Exported snapshots: ${res.snapshotExportDir}`);
    if (res.draftFilePath) console.log(`  Draft variants (${res.draftVariantsCount ?? 0}): ${res.draftFilePath}`);
    if (res.holdoutTemplatePath) {
      const skipped = res.skippedExemplarOverlapCount ?? 0;
      console.log(
        `  Holdout annotation template (${res.holdoutTemplateCount ?? 0} rows / ${res.holdoutTemplateUniqueSources ?? 0} unique sources${skipped > 0 ? `, skipped ${skipped} exemplar overlap(s)` : ""}): ${res.holdoutTemplatePath}`,
      );
      console.log(`  Next: fill humanScore/humanVerdict -> save to ${getUserJudgeHoldoutPath(res.suite)} -> run \`rw eval calibrate-judge --suite ${res.suite}\``);
    }
  }
  return EVAL_EXIT_CODES.OK;
}

async function handleCalibrateJudge(argv: string[]): Promise<number> {
  const { flags } = parseFlagMap(argv);
  const suiteRaw = strFlag(flags, "suite") ?? "";
  if (!isEvalSuiteName(suiteRaw)) {
    throw new EvalValidationError(`--suite must be one of ${EVAL_SUITES.join(", ")} (got "${suiteRaw}")`);
  }
  const judgeProvider = (strFlag(flags, "judge-provider") ?? "agy") as ModelCliProvider;
  const judgeModel = strFlag(flags, "judge-model");
  const fewShot = numFlag(flags, "few-shot") ?? 3;
  const explicitHoldout = strFlag(flags, "holdout") ?? strFlag(flags, "samples");
  const disableHoldout = boolFlag(flags, "no-holdout");
  const jsonOut = boolFlag(flags, "json");
  const repoRoot = resolveRepoRoot();

  const cases = loadMergedCases(repoRoot, suiteRaw);
  const { rubrics, exemplars } = loadMergedExemplarsAndRubrics(repoRoot, suiteRaw);
  assertNoAntiLeakage(cases, exemplars);

  const holdout = disableHoldout
    ? null
    : loadJudgeHoldoutSamples(suiteRaw, rubrics, {
        explicitPath: explicitHoldout,
        repoRoot,
      });
  if (holdout) {
    assertNoHoldoutAntiLeakage(holdout.samples, exemplars);
  }

  const skipMissingHoldout = !holdout && !disableHoldout;
  const report = await calibrateJudge({
    repoHead: getGitRepoInfo(repoRoot).head,
    suite: suiteRaw,
    rubrics,
    exemplars,
    ...(holdout
      ? {
          samples: holdout.samples,
          calibrationSource: "holdout" as const,
          holdoutPath: holdout.holdoutPath,
          holdoutSha256: holdout.holdoutSha256,
        }
      : {
          calibrationSource: skipMissingHoldout
            ? ("skipped_missing_holdout" as const)
            : ("exemplar_logo" as const),
          skipWhenHoldoutMissing: skipMissingHoldout,
        }),
    fewShot,
    judgeProvider,
    judgeModel,
    threshold: 0.7,
  });

  if (report.skipped) {
    if (jsonOut) {
      process.stdout.write(`${JSON.stringify({ ...report, status: "uncalibrated" }, null, 2)}\n`);
    } else {
      console.log(
        `[eval:calibrate-judge] suite=${report.suite} status=skipped_uncalibrated (no holdout at ${getUserJudgeHoldoutPath(suiteRaw)})`,
      );
      console.log(
        `  ${report.skipReason ?? "Skipping calibration without blocking autonomous evals."}`,
      );
    }
    return EVAL_EXIT_CODES.OK;
  }

  const calDir = path.join(getEvalHomeDir(), "calibrations");
  ensurePrivateDir(calDir);
  const stamp = report.createdAt.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const outPath = path.join(calDir, `${stamp}-${suiteRaw}.json`);
  atomicWritePrivateFile(outPath, `${JSON.stringify(report, null, 2)}\n`, { repoRoot });

  if (jsonOut) {
    process.stdout.write(`${JSON.stringify({ ...report, reportPath: outPath }, null, 2)}\n`);
  } else {
    const fmtPct = (v: number | null): string => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
    const { passBinary: pb, vetoBinary: vb } = report.confusion;
    const uniqueSources = report.uniqueSourceCount ?? report.sampleCount;
    console.log(
      `[eval:calibrate-judge] suite=${report.suite} judge=${report.judgeProvider}:${report.judgeModel} fewShot=${report.fewShot} source=${report.calibrationSource ?? "exemplar_logo"} uniqueSources=${uniqueSources} judgments=${report.sampleCount}`,
    );
    if (report.calibrationSource !== "holdout") {
      console.log(
        `  Note: Using exemplar leave-one-group-out fallback (no holdout found at ${getUserJudgeHoldoutPath(suiteRaw)}). Add >=30 independent labeled sourceGroups via --holdout for Tier 2 gate readiness.`,
      );
    } else if (uniqueSources < 30) {
      console.log(
        `  Note: Holdout has ${uniqueSources} unique sourceGroup(s) (${report.sampleCount} dimension judgments); Tier 2 gate certificate requires >=30 distinct independent sourceGroup samples.`,
      );
    }
    console.log(
      `  Verdict Kappa=${report.cohenKappaVerdict} | Weighted Score Kappa=${report.weightedKappaScore} | Verdict Agreement=${(report.verdictAgreement * 100).toFixed(1)}% | Passed (>=${report.threshold}): ${report.passed}`,
    );
    console.log(
      `  Pass (vs non-pass): TP=${pb.tp} FP=${pb.fp} TN=${pb.tn} FN=${pb.fn} | TPR=${fmtPct(pb.tpr)} TNR=${fmtPct(pb.tnr)} Prec=${fmtPct(pb.precision)} F1=${fmtPct(pb.f1)}`,
    );
    console.log(
      `  Veto (vs non-veto): TP=${vb.tp} FP=${vb.fp} TN=${vb.tn} FN=${vb.fn} | TPR=${fmtPct(vb.tpr)} TNR=${fmtPct(vb.tnr)} Prec=${fmtPct(vb.precision)}`,
    );
    for (const [dim, stats] of Object.entries(report.perDimension)) {
      const dp = stats.confusion.passBinary;
      const dv = stats.confusion.vetoBinary;
      console.log(
        `  [${dim}] n=${stats.sampleCount} Kappa=${stats.cohenKappaVerdict} | Pass TP/FP/TN/FN=${dp.tp}/${dp.fp}/${dp.tn}/${dp.fn} (TPR=${fmtPct(dp.tpr)}, TNR=${fmtPct(dp.tnr)}) | Veto TP/FP/TN/FN=${dv.tp}/${dv.fp}/${dv.tn}/${dv.fn}`,
      );
    }
    const mismatches = report.details.filter((d) => d.humanVerdict !== d.judgeVerdict);
    if (mismatches.length > 0) {
      console.log(`  Mismatches (${mismatches.length}):`);
      for (const m of mismatches) {
        console.log(`    - ${m.id} [${m.dimension}]: human=${m.humanVerdict} -> judge=${m.judgeVerdict}`);
      }
    }
    console.log(`  Saved: ${outPath}`);
  }
  return report.passed ? EVAL_EXIT_CODES.OK : EVAL_EXIT_CODES.EVAL_FAILED_OR_VETO;
}

async function handleRegrade(argv: string[]): Promise<number> {
  const { flags, positionals } = parseFlagMap(argv);
  const sourceRunId = strFlag(flags, "run") ?? positionals[0];
  if (!sourceRunId) {
    throw new EvalValidationError(
      "Usage: rw eval regrade <runId> [--few-shot <N>] [--judge-provider <agy|codex|claude>] [--judge-model <model>] [--auditor-only] [--case <id1,id2>] [--concurrency <N>] [--max-calls <N>] [--json]",
    );
  }
  const fewShotRaw = numFlag(flags, "few-shot");
  const judgeProviderRaw = strFlag(flags, "judge-provider");
  if (
    judgeProviderRaw &&
    judgeProviderRaw !== "agy" &&
    judgeProviderRaw !== "codex" &&
    judgeProviderRaw !== "claude"
  ) {
    throw new EvalValidationError(
      `Invalid --judge-provider "${judgeProviderRaw}". Valid: agy, codex, claude.`,
    );
  }
  const caseFlag = strFlag(flags, "case");
  const jsonOut = boolFlag(flags, "json");
  const auditorOnly = boolFlag(flags, "auditor-only");
  const repoRoot = resolveRepoRoot();

  const res = await regradeRun({
    sourceRunId,
    repoRoot,
    fewShot: fewShotRaw !== undefined ? Math.max(0, Math.min(8, fewShotRaw)) : undefined,
    judgeProvider: judgeProviderRaw as ModelCliProvider | undefined,
    judgeModel: strFlag(flags, "judge-model"),
    auditorOnly,
    caseIds: caseFlag ? caseFlag.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    concurrency: numFlag(flags, "concurrency"),
    maxCalls: numFlag(flags, "max-calls"),
  });

  const importedPromptfoo = tryImportIntoPromptfoo(repoRoot, res.reports.promptfooResultsPath);
  if (jsonOut) {
    process.stdout.write(
      `${JSON.stringify({ ...res, reports: { ...res.reports, importedPromptfoo } }, null, 2)}\n`,
    );
  } else {
    const verdict = res.summary.counts.infraCircuitBroken
      ? "INVALID_INFRA"
      : res.summary.vetoTriggered
        ? "VETO_FAIL"
        : res.summary.overallPassed
          ? "PASS"
          : "FAIL";
    const judgeTag = res.manifest.skipJudge ? " [JUDGE SKIPPED]" : "";
    console.log(
      `[eval:regrade] ${res.runId} <- ${res.sourceRunId} suite=${res.manifest.suite} verdict=${verdict}${judgeTag} auditorOnly=${auditorOnly} judgeCalls=${res.regradeStats.judgeCallsMade} elapsedMs=${res.regradeStats.elapsedMs}`,
    );
    console.log(
      `  Trials: ${res.summary.counts.passedTrials}/${res.summary.counts.validTrials ?? res.summary.counts.totalTrials} valid passed (total=${res.summary.counts.totalTrials}), vetoes=${res.summary.counts.vetoTrials}, flipped(+pass=${res.regradeStats.flippedFailToPass}, -pass=${res.regradeStats.flippedPassToFail})`,
    );
    if (res.summary.comparison) {
      const cmp = res.summary.comparison;
      console.log(
        `  Paired vs ${cmp.baselineRunId}: delta=${(cmp.deltaPassRate * 100).toFixed(2)}pp (+${cmp.improvedCount}/-${cmp.regressedCount}) McNemar p=${cmp.mcnemarPValue}`,
      );
    }
    if (typeof res.summary.judgeQuality.quoteGroundingRate === "number" || (res.summary.judgeQuality.unknownCount ?? 0) > 0) {
      const qRate =
        typeof res.summary.judgeQuality.quoteGroundingRate === "number"
          ? `quoteGrounding=${(res.summary.judgeQuality.quoteGroundingRate * 100).toFixed(1)}%`
          : "";
      const uRate =
        (res.summary.judgeQuality.unknownCount ?? 0) > 0
          ? `unknown=${res.summary.judgeQuality.unknownCount} (${((res.summary.judgeQuality.unknownRate ?? 0) * 100).toFixed(1)}%)`
          : "";
      console.log(`  Judge Grounding: ${[qRate, uRate].filter(Boolean).join(" | ")}`);
    }
    if (res.summary.judgeQuality.calibration) {
      const cal = res.summary.judgeQuality.calibration;
      console.log(
        `  Judge Calibration: status=${cal.status}` +
          (cal.calibrationSource ? ` source=${cal.calibrationSource}` : "") +
          (typeof cal.sampleCount === "number" ? ` n=${cal.sampleCount}` : "") +
          (typeof cal.cohenKappaVerdict === "number" ? ` kappa=${cal.cohenKappaVerdict}` : ""),
      );
    }
    console.log(`  Report HTML: ${res.reports.htmlPath}`);
    console.log(`  Summary JSON: ${res.reports.summaryPath}`);
  }
  return res.summary.overallPassed && !res.summary.vetoTriggered
    ? EVAL_EXIT_CODES.OK
    : EVAL_EXIT_CODES.EVAL_FAILED_OR_VETO;
}

interface HarvestSourceStatsView {
  source: string;
  available: boolean;
  path: string | null;
  previousCursor: string | null;
  nextCursor: string | null;
  signalsIngested: number;
  issuesUpserted: number;
  livingCasesCandidate: number;
  error?: string;
}

interface HarvestRunResultView {
  schemaVersion: 1;
  ranAt: string;
  stateRoot: string;
  evalHome: string;
  ledgerPath: string;
  totalSignals: number;
  totalIssuesUpserted: number;
  livingCasesWritten: number;
  livingCasesArchived: number;
  coveredSuites: string[];
  sources: HarvestSourceStatsView[];
}

interface LivingCorpusSuiteStatusView {
  suite: string;
  activeCount: number;
  archivedCount: number;
  coreAnchorCount: number;
  failureHarvestCount: number;
  distributionSampleCount: number;
  livingCasesFile: string;
  userCasesCount: number;
}

interface LivingCorpusStatusReportView {
  schemaVersion: 1;
  evalHome: string;
  ledgerPath: string;
  totalSuites: number;
  coveredSuites: number;
  totalActiveLivingCases: number;
  totalArchivedLivingCases: number;
  suites: LivingCorpusSuiteStatusView[];
}

async function handleHarvest(argv: string[]): Promise<number> {
  const { flags } = parseFlagMap(argv);
  const jsonOut = boolFlag(flags, "json");
  const repoRoot = resolveRepoRoot();
  const harvesterPath = path.join(
    repoRoot,
    "scripts",
    "evolution-loop",
    "harvester",
    "index.mts",
  );
  if (!fs.existsSync(harvesterPath)) {
    throw new EvalValidationError(
      `Evolution harvester module not found at ${harvesterPath}.`,
    );
  }
  const mod = (await import(pathToFileURL(harvesterPath).href)) as {
    runEvolutionHarvest?: (options?: {
      stateRoot?: string;
      evalHome?: string;
      ledgerPath?: string;
      profileDir?: string;
      limitPerSource?: number;
      now?: Date;
      sampleDistribution?: boolean;
      dryRun?: boolean;
    }) => Promise<HarvestRunResultView>;
  };
  if (typeof mod.runEvolutionHarvest !== "function") {
    throw new EvalValidationError(
      `Harvester module ${harvesterPath} does not export runEvolutionHarvest().`,
    );
  }
  const sampleDistRaw = flags.get("sample-distribution");
  const sampleDistribution = boolFlag(flags, "no-sample-distribution")
    ? false
    : sampleDistRaw === undefined
      ? undefined
      : boolFlag(flags, "sample-distribution");

  const result = await mod.runEvolutionHarvest({
    stateRoot: strFlag(flags, "state-root"),
    evalHome: strFlag(flags, "eval-home") ?? getEvalHomeDir(),
    ledgerPath: strFlag(flags, "ledger-path") ?? strFlag(flags, "ledger"),
    profileDir: strFlag(flags, "profile-dir"),
    limitPerSource: numFlag(flags, "limit-per-source") ?? numFlag(flags, "limit"),
    sampleDistribution,
    dryRun: boolFlag(flags, "dry-run"),
  });

  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(
      `[eval:harvest] signals=${result.totalSignals} issuesUpserted=${result.totalIssuesUpserted} livingWritten=${result.livingCasesWritten} archived=${result.livingCasesArchived} coveredSuites=${result.coveredSuites.length}`,
    );
    console.log(`  State Root: ${result.stateRoot}`);
    console.log(`  Eval Home:  ${result.evalHome}`);
    console.log(`  Ledger:     ${result.ledgerPath}`);
    for (const src of result.sources) {
      const status = src.error
        ? `error=${src.error}`
        : src.available
          ? `signals=${src.signalsIngested} issues=${src.issuesUpserted} living=${src.livingCasesCandidate}`
          : "unavailable";
      console.log(`  - ${src.source}: ${status}`);
    }
  }
  return EVAL_EXIT_CODES.OK;
}

async function handleCorpus(argv: string[]): Promise<number> {
  const { flags, positionals } = parseFlagMap(argv);
  const action = positionals[0] ?? "status";
  if (action !== "status") {
    throw new EvalValidationError(
      `Unknown corpus subcommand "${action}". Usage: rw eval corpus status [--eval-home <path>] [--ledger-path <path>] [--json]`,
    );
  }
  const jsonOut = boolFlag(flags, "json");
  const repoRoot = resolveRepoRoot();
  const corpusPath = path.join(
    repoRoot,
    "scripts",
    "evolution-loop",
    "harvester",
    "living-corpus.mts",
  );
  if (!fs.existsSync(corpusPath)) {
    throw new EvalValidationError(
      `Living corpus module not found at ${corpusPath}.`,
    );
  }
  const mod = (await import(pathToFileURL(corpusPath).href)) as {
    getLivingCorpusStatus?: (options?: {
      evalHome?: string;
      ledgerPath?: string;
    }) => LivingCorpusStatusReportView;
  };
  if (typeof mod.getLivingCorpusStatus !== "function") {
    throw new EvalValidationError(
      `Living corpus module ${corpusPath} does not export getLivingCorpusStatus().`,
    );
  }

  const report = mod.getLivingCorpusStatus({
    evalHome: strFlag(flags, "eval-home") ?? getEvalHomeDir(),
    ledgerPath: strFlag(flags, "ledger-path") ?? strFlag(flags, "ledger"),
  });

  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.log(
      `[eval:corpus] coveredSuites=${report.coveredSuites}/${report.totalSuites} activeLiving=${report.totalActiveLivingCases} archivedLiving=${report.totalArchivedLivingCases}`,
    );
    console.log(`  Eval Home: ${report.evalHome}`);
    console.log(`  Ledger:    ${report.ledgerPath}`);
    console.log(
      "  SUITE                    ACTIVE  ARCHIVED  ANCHOR  FAILURE  DIST  USER",
    );
    for (const s of report.suites) {
      console.log(
        `  ${s.suite.padEnd(24)} ${String(s.activeCount).padStart(6)}  ${String(s.archivedCount).padStart(8)}  ${String(s.coreAnchorCount).padStart(6)}  ${String(s.failureHarvestCount).padStart(7)}  ${String(s.distributionSampleCount).padStart(4)}  ${String(s.userCasesCount).padStart(4)}`,
      );
    }
  }
  return EVAL_EXIT_CODES.OK;
}

async function main(): Promise<void> {
  const [subcommand, ...rest] = process.argv.slice(2);
  let exitCode: number;
  try {
    if (subcommand === "run") exitCode = await handleRun(rest);
    else if (subcommand === "regrade") exitCode = await handleRegrade(rest);
    else if (subcommand === "view") exitCode = await handleView(rest);
    else if (subcommand === "curate") exitCode = await handleCurate(rest);
    else if (subcommand === "calibrate-judge") exitCode = await handleCalibrateJudge(rest);
    else if (subcommand === "audit-reality") exitCode = await runTrajectoryRealityAuditCli(rest);
    else if (subcommand === "harvest") exitCode = await handleHarvest(rest);
    else if (subcommand === "corpus") exitCode = await handleCorpus(rest);
    else {
      console.error(
        "Usage: cli.mts <run|regrade|view|curate|calibrate-judge|audit-reality|harvest|corpus> [options]",
      );
      exitCode = EVAL_EXIT_CODES.VALIDATION_OR_LEAKAGE_ERROR;
    }
  } catch (error) {
    if (error instanceof EvalValidationError) {
      console.error(`[validation-error] ${error.message}`);
      exitCode = error.exitCode;
    } else {
      console.error(error instanceof Error ? error.stack ?? error.message : String(error));
      exitCode = EVAL_EXIT_CODES.EVAL_FAILED_OR_VETO;
    }
  }
  process.exit(exitCode);
}

await main();
