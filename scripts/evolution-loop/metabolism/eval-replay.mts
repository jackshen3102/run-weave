import fs from "node:fs";
import path from "node:path";
import { loadBackendPackage, type EvolutionLedgerStore } from "../ledger/store.mts";
import { defaultCommandRunner, type CommandRunner } from "../repair/git-ops.mts";
import { EVOLUTION_SUITES, type EvolutionSuiteName, type LivingCaseRecord } from "../types.mts";

export interface ParsedTrialOutcome {
  caseId: string;
  passed: boolean;
  vetoTriggered: boolean;
  rewardValid: boolean;
  split?: string;
  isCoreAnchor: boolean;
}

export interface AggregatedCaseOutcome {
  caseId: string;
  passed: boolean;
  split?: string;
  isCoreAnchor: boolean;
  trialCount: number;
}

export interface EvalRunJsonSummary {
  runId?: string;
  runDir?: string;
  summary?: {
    overallPassed?: boolean;
    counts?: { totalCases?: number; totalTrials?: number; passedTrials?: number; validTrials?: number };
    goal?: {
      overallPassAt1?: number;
      perCase?: Array<{ caseId?: string; split?: string; trials?: number; passes?: number; vetoCount?: number }>;
    };
  };
  reports?: { summaryPath?: string; htmlPath?: string; promptfooResultsPath?: string };
}

export interface EvalSuiteRunReport {
  suite: string;
  runId: string | null;
  runDir: string | null;
  trialsPath: string | null;
  exitCode: number;
  caseCount: number;
  passedCount: number;
  failedCount: number;
  updatedCases: number;
}

export interface RunLivingEvalReplayOptions {
  repoRoot: string;
  evalHome: string;
  suite?: string;
  mode: "replay" | "full";
  dryRun?: boolean;
  nowIso?: string;
  commandRunner?: CommandRunner;
}

export interface RunLivingEvalReplayResult {
  command: "evaluate";
  dryRun: boolean;
  suite: string;
  mode: "replay" | "full";
  exitCode: number;
  skipped?: boolean;
  reason?: string;
  activeLivingCases: number;
  updatedCases: number;
  runIds: string[];
  runs: EvalSuiteRunReport[];
}

export function extractTrailingJson<T>(stdout: string): T | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (direct && typeof direct === "object") return direct as T;
  } catch {
    // Fall through to scan for trailing top-level JSON object (e.g. after pnpm banners).
  }
  const lastClose = trimmed.lastIndexOf("}");
  if (lastClose < 0) return null;
  const starts: number[] = [];
  for (let i = 0; i <= lastClose; i += 1) {
    if (trimmed[i] === "{" && (i === 0 || trimmed[i - 1] === "\n" || trimmed[i - 1] === "\r")) {
      starts.push(i);
    }
  }
  for (let i = starts.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(trimmed.slice(starts[i]!, lastClose + 1)) as unknown;
      if (parsed && typeof parsed === "object") return parsed as T;
    } catch {
      // keep trying earlier top-level opening braces
    }
  }
  return null;
}

export function readTrialsFromRunDir(runDir: string | null | undefined): ParsedTrialOutcome[] {
  if (!runDir) return [];
  const trialsPath = path.join(runDir, "trials.jsonl");
  if (!fs.existsSync(trialsPath)) return [];
  const trials: ParsedTrialOutcome[] = [];
  try {
    const raw = fs.readFileSync(trialsPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed) as {
          caseId?: unknown;
          passed?: unknown;
          vetoTriggered?: unknown;
          rewardValid?: unknown;
          split?: unknown;
          metadata?: Record<string, unknown>;
        };
        if (typeof rec.caseId !== "string" || !rec.caseId.trim()) continue;
        trials.push({
          caseId: rec.caseId.trim(),
          passed: rec.passed === true,
          vetoTriggered: rec.vetoTriggered === true,
          rewardValid: rec.rewardValid !== false,
          split: typeof rec.split === "string" ? rec.split : undefined,
          isCoreAnchor: Boolean(rec.metadata?.coreAnchor),
        });
      } catch {
        // skip malformed jsonl line
      }
    }
  } catch {
    return [];
  }
  return trials;
}

export function readSummaryFromRunDir(runDir: string | null | undefined): EvalRunJsonSummary["summary"] | null {
  if (!runDir) return null;
  const summaryPath = path.join(runDir, "summary.json");
  if (!fs.existsSync(summaryPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(summaryPath, "utf8")) as EvalRunJsonSummary["summary"];
  } catch {
    return null;
  }
}

export function aggregateCaseOutcomes(
  trials: readonly ParsedTrialOutcome[],
  summaryFallback?: EvalRunJsonSummary["summary"] | null,
): Map<string, AggregatedCaseOutcome> {
  const byCase = new Map<string, ParsedTrialOutcome[]>();
  for (const trial of trials) {
    const list = byCase.get(trial.caseId) ?? [];
    list.push(trial);
    byCase.set(trial.caseId, list);
  }
  const outcomes = new Map<string, AggregatedCaseOutcome>();
  for (const [caseId, list] of byCase.entries()) {
    const valid = list.filter((t) => t.rewardValid);
    const passed = valid.length > 0 && valid.every((t) => t.passed && !t.vetoTriggered);
    outcomes.set(caseId, {
      caseId,
      passed,
      split: list[0]?.split,
      isCoreAnchor: list.some((t) => t.isCoreAnchor),
      trialCount: list.length,
    });
  }
  if (outcomes.size === 0 && Array.isArray(summaryFallback?.goal?.perCase)) {
    for (const item of summaryFallback.goal.perCase) {
      if (!item?.caseId) continue;
      const trialCount = typeof item.trials === "number" ? item.trials : 0;
      const passes = typeof item.passes === "number" ? item.passes : 0;
      const vetoCount = typeof item.vetoCount === "number" ? item.vetoCount : 0;
      outcomes.set(item.caseId, {
        caseId: item.caseId,
        passed: trialCount > 0 && passes === trialCount && vetoCount === 0,
        split: item.split,
        isCoreAnchor: false,
        trialCount,
      });
    }
  }
  return outcomes;
}

function listRunDirNames(evalHome: string): Set<string> {
  const runsDir = path.join(evalHome, "runs");
  if (!fs.existsSync(runsDir)) return new Set();
  try {
    return new Set(
      fs.readdirSync(runsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name),
    );
  } catch {
    return new Set();
  }
}

function detectNewestRunDir(evalHome: string, beforeDirs: Set<string>): string | null {
  const runsDir = path.join(evalHome, "runs");
  if (!fs.existsSync(runsDir)) return null;
  try {
    const added = fs
      .readdirSync(runsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !beforeDirs.has(d.name))
      .map((d) => d.name)
      .sort();
    const latest = added.at(-1);
    return latest ? path.join(runsDir, latest) : null;
  } catch {
    return null;
  }
}

function readCaseIdsFromYamlFile(filePath: string, repoRoot: string): string[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return [];
    const yaml = loadBackendPackage<{ parse(text: string): unknown }>("yaml", repoRoot);
    const parsed = yaml.parse(raw) as { cases?: Array<{ id?: unknown }> } | Array<{ id?: unknown }>;
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.cases) ? parsed.cases : [];
    return list.map((c) => (typeof c?.id === "string" ? c.id.trim() : "")).filter(Boolean);
  } catch {
    return [];
  }
}

function collectSuiteDefinedCaseIds(repoRoot: string, evalHome: string, suite: EvolutionSuiteName): Set<string> {
  const ids = new Set<string>();
  const livingPath = path.join(evalHome, "suites", suite, "cases", "living-cases.yaml");
  for (const id of readCaseIdsFromYamlFile(livingPath, repoRoot)) ids.add(id);
  const userPath = path.join(evalHome, "suites", suite, "cases", "user-cases.yaml");
  for (const id of readCaseIdsFromYamlFile(userPath, repoRoot)) ids.add(id);
  const repoCasesDir = path.join(repoRoot, "evals", "suites", suite, "cases");
  if (fs.existsSync(repoCasesDir)) {
    try {
      for (const name of fs.readdirSync(repoCasesDir).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))) {
        for (const id of readCaseIdsFromYamlFile(path.join(repoCasesDir, name), repoRoot)) ids.add(id);
      }
    } catch {
      // ignore unreadable cases dir
    }
  }
  return ids;
}

export async function runLivingEvalReplay(
  ledger: EvolutionLedgerStore,
  options: RunLivingEvalReplayOptions,
): Promise<RunLivingEvalReplayResult> {
  const suiteArg = options.suite ?? "all";
  const suiteFilter =
    suiteArg !== "all" && (EVOLUTION_SUITES as readonly string[]).includes(suiteArg)
      ? (suiteArg as EvolutionSuiteName)
      : undefined;
  const activeCases = ledger.listLivingCases(suiteFilter, "active");
  const nowIso = options.nowIso ?? new Date().toISOString();

  if (options.dryRun) {
    return {
      command: "evaluate",
      dryRun: true,
      suite: suiteArg,
      mode: options.mode,
      exitCode: 0,
      activeLivingCases: activeCases.length,
      updatedCases: 0,
      runIds: [],
      runs: [],
    };
  }

  const evalCliPath = path.join(options.repoRoot, "evals", "tools", "cli.mts");
  const backendPkgPath = path.join(options.repoRoot, "backend", "package.json");
  if (!fs.existsSync(evalCliPath) || !fs.existsSync(backendPkgPath)) {
    return {
      command: "evaluate",
      dryRun: false,
      suite: suiteArg,
      mode: options.mode,
      exitCode: 0,
      skipped: true,
      reason: "eval_harness_unavailable",
      activeLivingCases: activeCases.length,
      updatedCases: 0,
      runIds: [],
      runs: [],
    };
  }

  const runner = options.commandRunner ?? defaultCommandRunner;
  const grouped = new Map<EvolutionSuiteName, LivingCaseRecord[]>();
  for (const item of activeCases) {
    if (!(EVOLUTION_SUITES as readonly string[]).includes(item.suite)) continue;
    const list = grouped.get(item.suite) ?? [];
    list.push(item);
    grouped.set(item.suite, list);
  }

  const plans: Array<{ suite: EvolutionSuiteName; caseIds: string[] | null }> = [];
  for (const [suite, cases] of grouped.entries()) {
    const providerPath = path.join(options.repoRoot, "evals", "suites", suite, "provider.ts");
    if (!fs.existsSync(providerPath)) continue;
    const definedIds = collectSuiteDefinedCaseIds(options.repoRoot, options.evalHome, suite);
    const runnableIds = cases.map((c) => c.caseId).filter((id) => definedIds.has(id));
    if (runnableIds.length > 0) plans.push({ suite, caseIds: runnableIds });
  }

  if (plans.length === 0 && suiteFilter) {
    const providerPath = path.join(options.repoRoot, "evals", "suites", suiteFilter, "provider.ts");
    if (fs.existsSync(providerPath)) plans.push({ suite: suiteFilter, caseIds: null });
  }

  let updatedCases = 0;
  let overallExitCode = 0;
  const runIds: string[] = [];
  const runs: EvalSuiteRunReport[] = [];

  for (const plan of plans) {
    const beforeDirs = listRunDirNames(options.evalHome);
    const cliArgs = [
      "--dir",
      path.join(options.repoRoot, "backend"),
      "exec",
      "tsx",
      evalCliPath,
      "run",
      "--suite",
      plan.suite,
      "--mode",
      options.mode,
      "--json",
    ];
    if (plan.caseIds && plan.caseIds.length > 0) {
      cliArgs.push("--case", plan.caseIds.join(","));
    }
    const res = await runner("pnpm", cliArgs, {
      cwd: options.repoRoot,
      env: {
        ...process.env,
        PROMPTFOO_DISABLE_TELEMETRY: "1",
        RUNWEAVE_EVAL_HOME: path.resolve(options.evalHome),
      },
      timeoutMs: 600_000,
    });
    if (res.exitCode !== 0 && overallExitCode === 0) overallExitCode = res.exitCode;

    const parsed = extractTrailingJson<EvalRunJsonSummary>(res.stdout);
    const runDir =
      parsed?.runDir ??
      (parsed?.runId ? path.join(options.evalHome, "runs", parsed.runId) : detectNewestRunDir(options.evalHome, beforeDirs));
    const runId = parsed?.runId ?? (runDir ? path.basename(runDir) : null);
    if (runId) runIds.push(runId);

    const trials = readTrialsFromRunDir(runDir);
    const summaryFallback = parsed?.summary ?? readSummaryFromRunDir(runDir);
    const outcomes = aggregateCaseOutcomes(trials, summaryFallback);

    let suiteUpdated = 0;
    let passedCount = 0;
    let failedCount = 0;
    for (const outcome of outcomes.values()) {
      if (outcome.passed) passedCount += 1;
      else failedCount += 1;
      if (ledger.recordCaseEvalOutcome(outcome.caseId, outcome.passed, nowIso)) {
        updatedCases += 1;
        suiteUpdated += 1;
      }
    }

    const trialsPath = runDir ? path.join(runDir, "trials.jsonl") : null;
    runs.push({
      suite: plan.suite,
      runId,
      runDir,
      trialsPath: trialsPath && fs.existsSync(trialsPath) ? trialsPath : null,
      exitCode: res.exitCode,
      caseCount: outcomes.size,
      passedCount,
      failedCount,
      updatedCases: suiteUpdated,
    });
  }

  return {
    command: "evaluate",
    dryRun: false,
    suite: suiteArg,
    mode: options.mode,
    exitCode: overallExitCode,
    activeLivingCases: activeCases.length,
    updatedCases,
    runIds,
    runs,
  };
}
