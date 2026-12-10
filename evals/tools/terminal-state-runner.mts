import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as livingReplayNs from "../core/living-replay.ts";
import * as manifestNs from "../core/manifest.ts";
import * as typesNs from "../core/types.ts";
import type {
  EvalCallBudget,
  EvalCase,
  EvalSuiteName,
  EvalTrialRecord,
  SuiteExecutionContext,
} from "../core/types.ts";

function unwrapNs<T extends object>(mod: T): T {
  const rec = mod as Record<string, unknown>;
  if (
    rec.default &&
    typeof rec.default === "object" &&
    Object.keys(rec).every((k) => k === "default" || k === "module.exports")
  ) {
    return rec.default as T;
  }
  return mod;
}

const { evaluateRuntimeSnapshotCase } = unwrapNs(livingReplayNs);
const {
  atomicWritePrivateFile,
  createExclusiveRunDir,
  EvalValidationError,
  getEvalHomeDir,
  getGitRepoInfo,
  resolveRepoRoot,
} = unwrapNs(manifestNs);
const { EVAL_EXIT_CODES } = unwrapNs(typesNs);

interface TerminalStateLivingCaseResult {
  id: string;
  title: string;
  origin: string;
  oracleKind: string;
  coreAnchor: boolean;
  passed: boolean;
  hardCheckPassed: boolean;
  rubricPassed: boolean;
  vetoTriggered: boolean;
  postChecks: EvalTrialRecord["postChecks"];
  rubricResults: EvalTrialRecord["rubricResults"];
  snapshotPath?: string;
}

function createUnlimitedCallBudget(): EvalCallBudget {
  let usedCalls = 0;
  return {
    maxCalls: null,
    get usedCalls() { return usedCalls; },
    consume(count = 1) { usedCalls += count; },
    remaining() { return null; },
  };
}

function loadTerminalStateLivingCases(evalHome: string): {
  casesPath: string;
  exists: boolean;
  cases: EvalCase[];
  loadError?: string;
} {
  const casesPath = path.join(evalHome, "terminal-state", "living-cases.json");
  if (!fs.existsSync(casesPath)) {
    return { casesPath, exists: false, cases: [] };
  }
  try {
    const raw = fs.readFileSync(casesPath, "utf8");
    if (!raw.trim()) return { casesPath, exists: true, cases: [] };
    const parsed = JSON.parse(raw) as { cases?: unknown } | unknown[];
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray(parsed.cases)
        ? parsed.cases
        : [];
    const cases: EvalCase[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      if (typeof rec.id !== "string" || !rec.id.trim()) continue;
      cases.push({
        ...(rec as unknown as EvalCase),
        suite: "terminal-state" as unknown as EvalSuiteName,
        executionKind: "snapshot_replay",
        group: typeof rec.group === "string" && rec.group.trim() ? rec.group : `living-terminal-state-${rec.id}`,
        split: rec.split === "calibration" || rec.split === "capability" ? rec.split : "regression",
        origin:
          rec.origin === "prod_distribution_sample" || rec.origin === "bloom_variant" || rec.origin === "manual"
            ? rec.origin
            : "production_harvest",
        capabilityTags: Array.isArray(rec.capabilityTags)
          ? rec.capabilityTags.filter((t): t is string => typeof t === "string")
          : ["terminal-state"],
        rationale: typeof rec.rationale === "string" ? rec.rationale : String(rec.title ?? rec.id),
        input: rec.input && typeof rec.input === "object" && !Array.isArray(rec.input)
          ? (rec.input as EvalCase["input"])
          : { livingHarvest: true },
        expected: rec.expected && typeof rec.expected === "object" && !Array.isArray(rec.expected)
          ? (rec.expected as EvalCase["expected"])
          : {},
      });
    }
    return { casesPath, exists: true, cases };
  } catch (err) {
    return {
      casesPath,
      exists: true,
      cases: [],
      loadError: err instanceof Error ? err.message : String(err),
    };
  }
}

async function evaluateTerminalStateLivingCases(params: {
  repoRoot: string;
  runId: string;
  runDir: string;
  skipJudge: boolean;
}): Promise<{
  casesPath: string;
  exists: boolean;
  loadError?: string;
  results: TerminalStateLivingCaseResult[];
}> {
  const loaded = loadTerminalStateLivingCases(getEvalHomeDir());
  if (loaded.cases.length === 0) {
    return { casesPath: loaded.casesPath, exists: loaded.exists, loadError: loaded.loadError, results: [] };
  }
  const ctx: SuiteExecutionContext = {
    runId: params.runId,
    runDir: params.runDir,
    repoRoot: params.repoRoot,
    options: {
      suite: "terminal-state" as unknown as EvalSuiteName,
      mode: "replay",
      target: "local-replay",
      fewShot: 0,
      skipJudge: params.skipJudge || undefined,
    },
    rubrics: [],
    exemplars: [],
    callBudget: createUnlimitedCallBudget(),
  };

  const trials: EvalTrialRecord[] = [];
  const results: TerminalStateLivingCaseResult[] = [];
  for (const evalCase of loaded.cases) {
    const trial = await evaluateRuntimeSnapshotCase(evalCase, 0, 1, ctx);
    trials.push(trial);
    const snapshotPath =
      typeof trial.metadata?.snapshotPath === "string" ? trial.metadata.snapshotPath : undefined;
    results.push({
      id: trial.caseId,
      title: evalCase.title ?? trial.caseId,
      origin: evalCase.origin,
      oracleKind: evalCase.oracleKind ?? "hard_runtime",
      coreAnchor: Boolean(evalCase.coreAnchor),
      passed: trial.passed,
      hardCheckPassed: trial.hardCheckPassed,
      rubricPassed: trial.rubricPassed,
      vetoTriggered: trial.vetoTriggered,
      postChecks: trial.postChecks,
      rubricResults: trial.rubricResults,
      ...(snapshotPath ? { snapshotPath } : {}),
    });
  }
  if (trials.length > 0) {
    atomicWritePrivateFile(
      path.join(params.runDir, "living-trials.jsonl"),
      `${trials.map((t) => JSON.stringify(t)).join("\n")}\n`,
      { repoRoot: params.repoRoot },
    );
  }
  return { casesPath: loaded.casesPath, exists: loaded.exists, loadError: loaded.loadError, results };
}

function strFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const val = flags.get(key);
  return typeof val === "string" ? val : undefined;
}

function boolFlag(flags: Map<string, string | boolean>, key: string): boolean {
  const val = flags.get(key);
  return val === true || val === "true";
}

function extractTrailingJson(stdout: string): Record<string, unknown> | null {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(stdout.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function runPnpmCommand(
  repoRoot: string,
  args: string[],
  inheritOutput: boolean,
): { exitCode: number; stdout: string; stderr: string } {
  const res = spawnSync("pnpm", args, {
    cwd: repoRoot,
    env: process.env,
    encoding: "utf8",
    stdio: inheritOutput ? "inherit" : "pipe",
  });
  return {
    exitCode: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

export async function runTerminalStateSuite(
  flags: Map<string, string | boolean>,
): Promise<number> {
  const modeArg = strFlag(flags, "mode") ?? "replay";
  if (!["replay", "quick", "full"].includes(modeArg)) {
    throw new EvalValidationError(
      `--suite terminal-state supports --mode replay|quick|full (got "${modeArg}")`,
    );
  }

  const jsonOut = boolFlag(flags, "json");
  const holdoutPath = strFlag(flags, "holdout");
  const skipIos = boolFlag(flags, "skip-ios");
  const skipJudge = boolFlag(flags, "skip-judge") || process.env.RUNWEAVE_EVAL_SKIP_JUDGE === "1";
  const target = strFlag(flags, "target");
  const instance = strFlag(flags, "instance");

  if (modeArg !== "replay") {
    if (!target && !instance) {
      throw new EvalValidationError(
        `--suite terminal-state --mode ${modeArg} requires an isolated Dev Session via --target <url> or --instance <name> (never Stable 5001).`,
      );
    }
    if (
      target === "stable" ||
      (target && /^https?:\/\/[^/]+:5001(?:\/|$)/i.test(target))
    ) {
      throw new EvalValidationError(
        `Refusing to run terminal-state live eval against Stable backend (${target}). Start an isolated Dev Session first.`,
      );
    }
  }

  const repoRoot = resolveRepoRoot();
  const gitInfo = getGitRepoInfo(repoRoot);
  const { runId, runDir } = createExclusiveRunDir(
    "terminal-state" as unknown as "all",
    repoRoot,
  );
  const createdAt = new Date().toISOString();

  const manifest = {
    runnerPid: process.pid,
    schemaVersion: 1,
    runId,
    suite: "terminal-state",
    suitesIncluded: ["terminal-state"],
    mode: modeArg,
    target: modeArg === "replay" ? "local-replay" : target ?? instance,
    createdAt,
    repoHead: gitInfo.head,
    repoBranch: gitInfo.branch,
    ...(holdoutPath ? { holdoutPath } : {}),
  };
  atomicWritePrivateFile(path.join(runDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { repoRoot });

  if (modeArg === "replay") {
    const tsArgs = ["terminal:verify-state", "--", "--require-zero-expected-fail"];
    if (holdoutPath) tsArgs.push("--holdout", holdoutPath);
    const tsRun = runPnpmCommand(repoRoot, tsArgs, false);
    const tsSummary = extractTrailingJson(tsRun.stdout);

    let iosRun: { exitCode: number; stdout: string; stderr: string } | null = null;
    let iosSummary: Record<string, unknown> | null = null;
    if (process.platform === "darwin" && !skipIos) {
      const iosArgs = ["terminal:verify-state:ios"];
      if (holdoutPath) iosArgs.push("--", "--holdout", holdoutPath);
      iosRun = runPnpmCommand(repoRoot, iosArgs, false);
      iosSummary = extractTrailingJson(iosRun.stdout);
    }

    const livingEval = await evaluateTerminalStateLivingCases({
      repoRoot,
      runId,
      runDir,
      skipJudge,
    });

    const tsPassed = tsRun.exitCode === 0;
    const iosPassed = iosRun === null ? true : iosRun.exitCode === 0;
    const baselineTotalCases = Number(tsSummary?.totalCases ?? 0);
    const unexpectedFailures = Number(tsSummary?.unexpectedFailures ?? 0);
    const unexpectedPasses = Number(tsSummary?.unexpectedPasses ?? 0);
    const baselineFailedCases = unexpectedFailures + unexpectedPasses;
    const baselinePassedCases = Math.max(0, baselineTotalCases - baselineFailedCases);

    const livingTotalCases = livingEval.results.length;
    const livingPassedCases = livingEval.results.filter((c) => c.passed).length;
    const livingFailedCases = livingTotalCases - livingPassedCases;
    const livingVetoTriggered = livingEval.results.some((c) => c.vetoTriggered);
    const livingPassed = !livingEval.loadError && livingFailedCases === 0 && !livingVetoTriggered;

    const totalCases = baselineTotalCases + livingTotalCases;
    const passedCases = baselinePassedCases + livingPassedCases;
    const failedCases = baselineFailedCases + livingFailedCases;
    const overallPassed = tsPassed && iosPassed && livingPassed;
    const counts = {
      totalCases,
      passedCases,
      failedCases,
      baselineCases: baselineTotalCases,
      livingCases: livingTotalCases,
      livingPassedCases,
      livingFailedCases,
      totalTransitions: Number(tsSummary?.totalTransitions ?? 0),
      backendCorrectnessRate: tsSummary?.backend_correctness_rate ?? null,
      webConsistencyRate: tsSummary?.web_consistency_rate ?? null,
      iosClientCases: iosSummary ? Number(iosSummary.totalClientCases ?? 0) : null,
      iosConsistencyRate: iosSummary?.ios_consistency_rate ?? null,
    };

    const summary = {
      runId,
      suite: "terminal-state",
      mode: "replay",
      generatedAt: new Date().toISOString(),
      overallPassed,
      vetoTriggered: livingVetoTriggered,
      counts,
      tsReplay: {
        exitCode: tsRun.exitCode,
        summary: tsSummary,
        ...(tsRun.exitCode !== 0 && tsRun.stderr.trim() ? { stderr: tsRun.stderr.trim() } : {}),
      },
      livingReplay: {
        casesPath: livingEval.casesPath,
        exists: livingEval.exists,
        ...(livingEval.loadError ? { loadError: livingEval.loadError } : {}),
        totalCases: livingTotalCases,
        passedCases: livingPassedCases,
        failedCases: livingFailedCases,
        cases: livingEval.results,
      },
      livingCases: livingEval.results,
      iosReplay: iosRun
        ? {
            exitCode: iosRun.exitCode,
            summary: iosSummary,
            ...(iosRun.exitCode !== 0 && iosRun.stderr.trim() ? { stderr: iosRun.stderr.trim() } : {}),
          }
        : { skipped: true, reason: skipIos ? "--skip-ios" : `platform=${process.platform}` },
    };

    atomicWritePrivateFile(
      path.join(runDir, "summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
      { repoRoot },
    );

    if (jsonOut) {
      process.stdout.write(
        `${JSON.stringify({ runId, runDir, overallPassed, counts, livingCases: livingEval.results, summary }, null, 2)}\n`,
      );
    } else {
      console.log(
        `[eval:run] suite=terminal-state mode=replay runId=${runId} passed=${overallPassed}`,
      );
      console.log(
        `  TS cases=${counts.passedCases}/${counts.totalCases} (baseline=${baselinePassedCases}/${baselineTotalCases}, living=${livingPassedCases}/${livingTotalCases}, backend=${String(counts.backendCorrectnessRate)}%, web=${String(counts.webConsistencyRate)}%)` +
          (iosSummary
            ? ` | iOS=${String(iosSummary.passedCases)}/${String(iosSummary.totalClientCases)} (${String(iosSummary.ios_consistency_rate)}%)`
            : ""),
      );
      console.log(`  Artifacts: ${runDir}`);
      if (!tsPassed && tsRun.stderr.trim()) console.error(tsRun.stderr.trim());
      if (iosRun && !iosPassed && iosRun.stderr.trim()) console.error(iosRun.stderr.trim());
      if (livingEval.loadError) console.error(`[living-cases.json] ${livingEval.loadError}`);
    }

    return overallPassed ? EVAL_EXIT_CODES.OK : EVAL_EXIT_CODES.EVAL_FAILED_OR_VETO;
  }

  // Live modes (quick | full): delegate to eval-state-live.mts with strict target isolation.
  const maxCalls = strFlag(flags, "max-calls");
  const scenarios = strFlag(flags, "scenarios");
  const restartCmd = strFlag(flags, "restart-cmd");
  const cwd = strFlag(flags, "cwd");

  const liveArgs = [
    "terminal:eval-state-live",
    "--",
    "--mode",
    modeArg,
    "--out-dir",
    runDir,
  ];
  if (target) liveArgs.push("--target", target);
  if (instance) liveArgs.push("--instance", instance);
  if (maxCalls) liveArgs.push("--max-calls", maxCalls);
  if (scenarios) liveArgs.push("--scenarios", scenarios);
  if (restartCmd) liveArgs.push("--restart-cmd", restartCmd);
  if (cwd) liveArgs.push("--cwd", cwd);

  const liveRun = runPnpmCommand(repoRoot, liveArgs, !jsonOut);
  const liveSummaryPath = path.join(runDir, "summary.json");
  let liveSummary: Record<string, unknown> | null = null;
  if (fs.existsSync(liveSummaryPath)) {
    try {
      liveSummary = JSON.parse(fs.readFileSync(liveSummaryPath, "utf8")) as Record<string, unknown>;
      atomicWritePrivateFile(
        path.join(runDir, "live-summary.json"),
        `${JSON.stringify(liveSummary, null, 2)}\n`,
        { repoRoot },
      );
    } catch {
      liveSummary = null;
    }
  }

  const vetoCounts = (liveSummary?.vetoCounts ?? {}) as Record<string, unknown>;
  const vetoTriggered =
    Number(vetoCounts.stuckTerminalStateCount ?? 0) > 0 ||
    Number(vetoCounts.crossScopeContaminationCount ?? 0) > 0 ||
    Number(vetoCounts.identityLossCount ?? 0) > 0 ||
    Number(vetoCounts.crossSurfaceDriftCount ?? 0) > 0;
  const overallPassed = liveRun.exitCode === 0 && !vetoTriggered && liveSummary !== null;

  if (typeof liveSummary?.target === "string" && liveSummary.target !== manifest.target) {
    manifest.target = liveSummary.target;
    atomicWritePrivateFile(path.join(runDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { repoRoot });
  }
  const summary = {
    runId,
    suite: "terminal-state",
    mode: modeArg,
    generatedAt: new Date().toISOString(),
    overallPassed,
    vetoTriggered,
    counts: liveSummary?.counts ?? null,
    vetoRates: liveSummary?.vetoRates ?? null,
    vetoCounts: liveSummary?.vetoCounts ?? null,
    unmetPass3Scenarios: liveSummary?.unmetPass3Scenarios ?? [],
    exitCode: liveRun.exitCode,
    ...(liveRun.exitCode !== 0 && liveRun.stderr.trim() ? { error: liveRun.stderr.trim() } : {}),
  };

  atomicWritePrivateFile(
    path.join(runDir, "summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
    { repoRoot },
  );

  if (jsonOut) {
    process.stdout.write(`${JSON.stringify({ runId, runDir, overallPassed, vetoTriggered, summary }, null, 2)}\n`);
  }

  return overallPassed ? EVAL_EXIT_CODES.OK : EVAL_EXIT_CODES.EVAL_FAILED_OR_VETO;
}
