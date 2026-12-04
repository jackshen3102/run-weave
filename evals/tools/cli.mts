#!/usr/bin/env -S pnpm --dir backend exec tsx
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as judgeNs from "../core/judge.ts";
import * as manifestNs from "../core/manifest.ts";
import * as reportNs from "../core/report.ts";
import * as statsNs from "../core/stats.ts";
import * as typesNs from "../core/types.ts";
import type { ModelCliProvider } from "../core/judge.ts";
import type {
  EvalCallBudget,
  EvalCase,
  EvalEffort,
  EvalRunManifest,
  EvalRunMode,
  EvalRunOptions,
  EvalSuiteModule,
  EvalSuiteName,
  EvalTrialRecord,
  Exemplar,
  RubricSpec,
  SuiteExecutionContext,
} from "../core/types.ts";
import { runCurate } from "./curate.mts";
import { runTerminalStateSuite } from "./terminal-state-runner.mts";

function unwrapNs<T extends object>(mod: T): T {
  const rec = mod as Record<string, unknown>;
  if (rec.default && typeof rec.default === "object" && Object.keys(rec).every((k) => k === "default" || k === "module.exports")) {
    return rec.default as T;
  }
  return mod;
}

const { calibrateJudge, selectDefaultHeterogeneousJudge, setSkipJudge } = unwrapNs(judgeNs);
const {
  appendTrialRecord,
  assertNoAntiLeakage,
  atomicWritePrivateFile,
  createExclusiveRunDir,
  ensurePrivateDir,
  EvalValidationError,
  getEvalHomeDir,
  getGitRepoInfo,
  getPromptfooStateDir,
  getSuiteRepoDir,
  isEvalSuiteName,
  listSavedRuns,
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

function resolvePromptfooBin(repoRoot: string): string {
  const localBin = path.join(repoRoot, "node_modules", ".bin", "promptfoo");
  return fs.existsSync(localBin) ? localBin : "promptfoo";
}

function tryImportIntoPromptfoo(repoRoot: string, resultsPath: string): boolean {
  if (!fs.existsSync(resultsPath)) return false;
  const res = spawnSync(resolvePromptfooBin(repoRoot), ["import", resultsPath], {
    cwd: repoRoot,
    env: getPromptfooEnv(),
    stdio: "pipe",
    timeout: 30_000,
  });
  return res.status === 0;
}

function createCallBudget(maxCalls?: number): EvalCallBudget {
  const limit = typeof maxCalls === "number" && Number.isFinite(maxCalls) && maxCalls > 0 ? Math.floor(maxCalls) : null;
  let usedCalls = 0;
  return {
    maxCalls: limit,
    get usedCalls() { return usedCalls; },
    consume(count = 1) {
      if (limit !== null && usedCalls + count > limit) {
        throw new Error(`Call budget exceeded: used=${usedCalls}, requested=${count}, maxCalls=${limit}`);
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
    const replayOnly = selected.filter((c) => c.executionKind === "snapshot_replay");
    if (replayOnly.length > 0) return replayOnly;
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

async function runSuiteTasksBounded(params: {
  tasks: Array<{ evalCase: EvalCase; trialIndex: number; totalTrials: number }>;
  concurrency: number;
  skipJudge: boolean;
  execute: (task: { evalCase: EvalCase; trialIndex: number; totalTrials: number }) => Promise<EvalTrialRecord[]>;
  onFlush: (trials: EvalTrialRecord[]) => void;
}): Promise<void> {
  const { tasks, concurrency, skipJudge, execute, onFlush } = params;
  if (tasks.length === 0) return;
  const results = new Array<EvalTrialRecord[] | undefined>(tasks.length);
  let nextClaim = 0;
  let nextFlush = 0;
  let firstError: unknown = null;

  const flushReady = () => {
    while (nextFlush < results.length && results[nextFlush] !== undefined) {
      onFlush(results[nextFlush]!);
      nextFlush += 1;
    }
  };

  const worker = async () => {
    while (true) {
      if (firstError !== null) return;
      const idx = nextClaim++;
      if (idx >= tasks.length) return;
      try {
        const rawTrials = await execute(tasks[idx]!);
        results[idx] = rawTrials.map((t) => normalizeSkippedJudgeTrial(t, skipJudge));
        flushReady();
      } catch (err) {
        if (firstError === null) firstError = err;
        return;
      }
    }
  };

  const workerCount = Math.min(Math.max(1, concurrency), tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  flushReady();
  if (firstError !== null) throw firstError;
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
  const skipJudge = boolFlag(flags, "skip-judge");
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
    judgeProvider: skipJudge ? "skipped" : (strFlag(flags, "judge-provider") ?? defaultJudge.provider),
    judgeModel: skipJudge ? "skipped" : (strFlag(flags, "judge-model") ?? defaultJudge.model),
    baseline: strFlag(flags, "baseline"),
    caseIds: caseFlag ? caseFlag.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    maxCalls: numFlag(flags, "max-calls"),
    concurrency: requestedConcurrency,
    skipJudge: skipJudge || undefined,
    unrestrictedReadOnlyProbe: boolFlag(flags, "unrestricted-read-only-probe"),
    liveExperienceStore: boolFlag(flags, "live-experience-store"),
    ablationFlags: parseAblationFlags(strFlag(flags, "ablation")),
    json: jsonOut,
  };

  const repoRoot = resolveRepoRoot();
  const suitesToRun: EvalSuiteName[] = options.suite === "all" ? [...EVAL_SUITES] : [options.suite];
  const suiteConcurrency = new Map<EvalSuiteName, number>();
  for (const suite of suitesToRun) {
    suiteConcurrency.set(suite, resolveEffectiveConcurrency(suite, requestedConcurrency));
  }
  const effectiveConcurrency = Math.max(...suiteConcurrency.values());

  const loadedBySuite = new Map<EvalSuiteName, { selectedCases: EvalCase[]; rubrics: RubricSpec[]; exemplars: Exemplar[]; module: EvalSuiteModule }>();
  const allCases: EvalCase[] = [];
  const allExemplars: Exemplar[] = [];
  const allRubrics: RubricSpec[] = [];

  for (const suite of suitesToRun) {
    const cases = loadMergedCases(repoRoot, suite);
    const { rubrics, exemplars } = loadMergedExemplarsAndRubrics(repoRoot, suite);
    assertNoAntiLeakage(cases, exemplars);
    const selectedCases = selectCasesForRun(cases, options);
    const module = await loadSuiteModule(repoRoot, suite);
    loadedBySuite.set(suite, { selectedCases, rubrics, exemplars, module });
    allCases.push(...selectedCases);
    allExemplars.push(...exemplars);
    allRubrics.push(...rubrics);
  }

  const baselineArtifacts = options.baseline ? loadRunArtifacts(options.baseline) : undefined;
  const { runId, runDir } = createExclusiveRunDir(options.suite, repoRoot);
  const gitInfo = getGitRepoInfo(repoRoot);
  const manifest: EvalRunManifest = {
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
    judgeProvider: options.judgeProvider,
    judgeModel: options.judgeModel,
    baselineRunId: baselineArtifacts?.manifest.runId,
    maxCalls: options.maxCalls,
    concurrency: requestedConcurrency,
    effectiveConcurrency,
    skipJudge: skipJudge || undefined,
    unrestrictedReadOnlyProbe: options.unrestrictedReadOnlyProbe || undefined,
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

  const callBudget = createCallBudget(options.maxCalls);
  const allTrials: EvalTrialRecord[] = [];
  const prevSkipEnv = process.env.RUNWEAVE_EVAL_SKIP_JUDGE;
  setSkipJudge(skipJudge);
  if (skipJudge) process.env.RUNWEAVE_EVAL_SKIP_JUDGE = "1";
  try {
    for (const suite of suitesToRun) {
      const bundle = loadedBySuite.get(suite)!;
      const ctx: SuiteExecutionContext = {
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
        tasks,
        concurrency: suiteConcurrency.get(suite) ?? 1,
        skipJudge,
        execute: async (task) => (await bundle.module.executeCase(task.evalCase, task.trialIndex, task.totalTrials, ctx)).trials,
        onFlush: (trials) => {
          for (const trial of trials) {
            appendTrialRecord(runDir, trial, repoRoot);
            allTrials.push(trial);
          }
        },
      });
    }
  } finally {
    setSkipJudge(false);
    if (prevSkipEnv === undefined) delete process.env.RUNWEAVE_EVAL_SKIP_JUDGE;
    else process.env.RUNWEAVE_EVAL_SKIP_JUDGE = prevSkipEnv;
  }

  const summary = computeFourDimensionSummary(
    manifest,
    allTrials,
    baselineArtifacts ? { runId: baselineArtifacts.manifest.runId, trials: baselineArtifacts.trials } : undefined,
  );
  const reportPaths = writeAllRunReports(runDir, manifest, allTrials, summary, repoRoot);
  const importedPromptfoo = tryImportIntoPromptfoo(repoRoot, reportPaths.promptfooResultsPath);

  if (jsonOut) {
    process.stdout.write(`${JSON.stringify({ runId, runDir, manifest, summary, reports: { ...reportPaths, importedPromptfoo } }, null, 2)}\n`);
  } else {
    const verdict = summary.vetoTriggered ? "VETO_FAIL" : summary.overallPassed ? "PASS" : "FAIL";
    const judgeTag = skipJudge ? " [JUDGE SKIPPED]" : "";
    console.log(`[eval:run] ${runId} suite=${manifest.suite} mode=${manifest.mode} concurrency=${effectiveConcurrency} verdict=${verdict}${judgeTag}`);
    console.log(`  Trials: ${summary.counts.passedTrials}/${summary.counts.totalTrials} passed, vetoes=${summary.counts.vetoTrials}`);
    console.log(
      `  Goal: Pass@1=${(summary.goal.overallPassAt1 * 100).toFixed(1)}% Pass^k=${(summary.goal.overallPassPowerK * 100).toFixed(1)}%` +
        (summary.goal.flakyWatchPassPowerK !== null ? ` flakyWatch Pass^3=${(summary.goal.flakyWatchPassPowerK * 100).toFixed(1)}%` : ""),
    );
    console.log(`  Report HTML: ${reportPaths.htmlPath}`);
    console.log(`  Summary JSON: ${reportPaths.summaryPath}`);
    console.log(`  Promptfoo UI: pnpm eval:view -- --run ${runId} (imported=${importedPromptfoo})`);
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
  const res = await runCurate({
    suite: suiteRaw,
    fromLogs: boolFlag(flags, "from-logs") || true,
    sinceDays: numFlag(flags, "since-days") ?? 14,
    limit: numFlag(flags, "limit") ?? 20,
    expandVariants: numFlag(flags, "expand-variants") ?? 0,
    exportSnapshots: boolFlag(flags, "export-snapshots"),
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
  const jsonOut = boolFlag(flags, "json");
  const repoRoot = resolveRepoRoot();

  const cases = loadMergedCases(repoRoot, suiteRaw);
  const { rubrics, exemplars } = loadMergedExemplarsAndRubrics(repoRoot, suiteRaw);
  assertNoAntiLeakage(cases, exemplars);
  if (exemplars.length === 0) throw new EvalValidationError(`No exemplars found for suite "${suiteRaw}". Add exemplars first.`);

  const report = await calibrateJudge({ suite: suiteRaw, rubrics, exemplars, fewShot, judgeProvider, judgeModel, threshold: 0.7 });
  const calDir = path.join(getEvalHomeDir(), "calibrations");
  ensurePrivateDir(calDir);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const outPath = path.join(calDir, `${stamp}-${suiteRaw}.json`);
  atomicWritePrivateFile(outPath, `${JSON.stringify(report, null, 2)}\n`, { repoRoot });

  if (jsonOut) {
    process.stdout.write(`${JSON.stringify({ ...report, reportPath: outPath }, null, 2)}\n`);
  } else {
    console.log(`[eval:calibrate-judge] suite=${report.suite} judge=${report.judgeProvider}:${report.judgeModel} samples=${report.sampleCount}`);
    console.log(
      `  Verdict Kappa=${report.cohenKappaVerdict} | Weighted Score Kappa=${report.weightedKappaScore} | Verdict Agreement=${(report.verdictAgreement * 100).toFixed(1)}% | Passed (>=${report.threshold}): ${report.passed}`,
    );
    console.log(`  Saved: ${outPath}`);
  }
  return report.passed ? EVAL_EXIT_CODES.OK : EVAL_EXIT_CODES.EVAL_FAILED_OR_VETO;
}

async function main(): Promise<void> {
  const [subcommand, ...rest] = process.argv.slice(2);
  let exitCode: number;
  try {
    if (subcommand === "run") exitCode = await handleRun(rest);
    else if (subcommand === "view") exitCode = await handleView(rest);
    else if (subcommand === "curate") exitCode = await handleCurate(rest);
    else if (subcommand === "calibrate-judge") exitCode = await handleCalibrateJudge(rest);
    else {
      console.error("Usage: cli.mts <run|view|curate|calibrate-judge> [options]");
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
