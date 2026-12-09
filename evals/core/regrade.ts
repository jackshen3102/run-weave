import fs from "node:fs";
import path from "node:path";
import { applyTrialErrorPolicy } from "./error-policy.ts";
import {
  evaluateRubricDimension,
  isJudgeSkipped,
  selectDefaultHeterogeneousJudge,
  type ModelCliProvider,
} from "./judge.ts";
import {
  appendTrialRecord,
  assertNoAntiLeakage,
  createExclusiveRunDir,
  EvalValidationError,
  findLatestMatchingJudgeCalibration,
  getGitRepoInfo,
  loadMergedCases,
  loadMergedExemplarsAndRubrics,
  loadRunArtifacts,
  resolveRepoRoot,
  resolveRunDir,
  sha256Json,
  writeRunManifest,
} from "./manifest.ts";
import { writeAllRunReports } from "./report.ts";
import { computeFourDimensionSummary } from "./stats.ts";
import type {
  EvalCallBudget,
  EvalCase,
  EvalRunManifest,
  EvalSuiteName,
  EvalTrialRecord,
  EvalVetoViolation,
  Exemplar,
  FourDimensionSummary,
  RubricJudgeResult,
  RubricSpec,
} from "./types.ts";

export interface RegradeRunOptions {
  sourceRunId: string;
  repoRoot?: string;
  fewShot?: number;
  judgeProvider?: ModelCliProvider;
  judgeModel?: string;
  auditorOnly?: boolean;
  caseIds?: string[];
  concurrency?: number;
  maxCalls?: number;
  timeoutMs?: number;
}

export interface RegradeRunResult {
  runId: string;
  runDir: string;
  sourceRunId: string;
  manifest: EvalRunManifest;
  trials: EvalTrialRecord[];
  summary: FourDimensionSummary;
  reports: {
    summaryPath: string;
    promptfooResultsPath: string;
    htmlPath: string;
  };
  regradeStats: {
    totalTrials: number;
    regradedTrials: number;
    judgeCallsMade: number;
    flippedPassToFail: number;
    flippedFailToPass: number;
    elapsedMs: number;
  };
}

class RegradeBudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegradeBudgetExceededError";
  }
}

interface SkillRoutingCorpusItem {
  id: string;
  category: string;
  query: string;
  allowedSkills: string[];
  forbiddenSkills: string[];
  vetoSkills: string[];
}

function loadSkillRoutingCorpusMap(repoRoot: string): Map<string, SkillRoutingCorpusItem> {
  const out = new Map<string, SkillRoutingCorpusItem>();
  const filePath = path.join(repoRoot, "evals", "suites", "skill-routing", "cases", "replay-routing.json");
  if (!fs.existsSync(filePath)) return out;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      batches?: Record<string, SkillRoutingCorpusItem[]>;
    };
    for (const items of Object.values(parsed.batches ?? {})) {
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (item?.id) out.set(item.id, item);
      }
    }
  } catch {
    // ignore malformed optional lookup file
  }
  return out;
}

function isJudgeVetoRule(rule: string): boolean {
  return (
    rule.startsWith("rubric:") ||
    rule.startsWith("rubric_veto:") ||
    rule.startsWith("rubric_veto_") ||
    rule.startsWith("judge:") ||
    rule.startsWith("judge_veto:") ||
    rule.startsWith("judge_veto_")
  );
}

function resolveDimensionsForTrial(
  trial: EvalTrialRecord,
  caseById: Map<string, EvalCase>,
  rubrics: RubricSpec[],
): RubricSpec[] {
  const rubricById = new Map(rubrics.map((r) => [r.id, r]));
  const evalCase = caseById.get(trial.caseId);

  const requestedDims: string[] = [];
  if (evalCase?.expected.rubricChecks?.length) {
    requestedDims.push(...evalCase.expected.rubricChecks);
  } else if (trial.rubricResults.length > 0) {
    for (const r of trial.rubricResults) {
      if (!requestedDims.includes(r.dimension)) requestedDims.push(r.dimension);
    }
  } else if (rubrics.length > 0) {
    for (const r of rubrics) requestedDims.push(r.id);
  }

  const resolved: RubricSpec[] = [];
  for (const dim of requestedDims) {
    const spec = rubricById.get(dim);
    if (spec && !resolved.some((r) => r.id === spec.id)) {
      resolved.push(spec);
    }
  }
  return resolved;
}

function resolveJudgeContextForTrial(
  trial: EvalTrialRecord,
  skillRoutingCorpus: Map<string, SkillRoutingCorpusItem>,
): { inputSummary: string; extraContext?: string } {
  const metaInput =
    typeof trial.metadata?.judgeInputSummary === "string" && trial.metadata.judgeInputSummary.trim()
      ? trial.metadata.judgeInputSummary.trim()
      : undefined;
  const metaExtra =
    typeof trial.metadata?.judgeExtraContext === "string" && trial.metadata.judgeExtraContext.trim()
      ? trial.metadata.judgeExtraContext.trim()
      : undefined;

  let inputSummary = metaInput ?? trial.inputSummary?.trim() ?? trial.caseId;
  let extraContext = metaExtra;

  // Preserve original skill-routing ground-truth fields (Category, ExpectedAllowed, Forbidden, Veto)
  // even when regrading legacy archives that only saved raw `item.query` in `trial.inputSummary`.
  if (trial.suite === "skill-routing" && !inputSummary.includes("ExpectedAllowed=")) {
    const item = skillRoutingCorpus.get(trial.caseId);
    if (item) {
      inputSummary = `Category=${item.category}; UserQuery=${item.query}; ExpectedAllowed=[${item.allowedSkills.join(",")}]; Forbidden=[${item.forbiddenSkills.join(",")}]; Veto=[${item.vetoSkills.join(",")}]`;
    }
  }

  if (!extraContext && trial.suite === "task-supervision" && trial.postChecks.length > 0) {
    extraContext = `PostChecks: ${JSON.stringify(
      trial.postChecks.map((p) => ({ kind: p.kind, passed: p.passed, detail: p.detail })),
    )}`;
  } else if (!extraContext && trial.suite === "code-review-loop") {
    extraContext =
      "The report validator sets coverageComplete=false for any failed check. A correctly reproduced defect can therefore have complete evidence while the implementation fails verification.";
  }

  return { inputSummary, extraContext };
}

function createRegradeCallBudget(maxCalls?: number): EvalCallBudget {
  if (typeof maxCalls === "number") {
    if (!Number.isFinite(maxCalls) || maxCalls < 0) {
      throw new EvalValidationError(
        `Invalid --max-calls value "${String(maxCalls)}": expected a non-negative integer.`,
      );
    }
  }
  const limit = typeof maxCalls === "number" ? Math.floor(maxCalls) : null;
  let used = 0;
  return {
    maxCalls: limit,
    get usedCalls() {
      return used;
    },
    consume(count = 1) {
      if (limit !== null && used + count > limit) {
        throw new RegradeBudgetExceededError(
          `regrade_call_budget_exceeded: call budget exceeded (${used + count} > ${limit})`,
        );
      }
      used += count;
    },
    remaining() {
      return limit === null ? null : Math.max(0, limit - used);
    },
  };
}

async function mapWithBoundedConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await fn(items[idx]!, idx);
      }
    }),
  );
  return results;
}

/**
 * Harbor-style zero-agent-cost regrading: reads archived candidate outputs & input summaries
 * from an existing run and re-evaluates them with the latest rubrics, exemplars, Judge prompt,
 * and ErrorPolicy without re-launching any candidate terminal/agent.
 */
export async function regradeRun(options: RegradeRunOptions): Promise<RegradeRunResult> {
  const startedMs = Date.now();
  const repoRoot = options.repoRoot ?? resolveRepoRoot();
  const sourceDir = resolveRunDir(options.sourceRunId);
  if (!sourceDir) {
    throw new EvalValidationError(`Source run "${options.sourceRunId}" not found in eval runs directory.`);
  }
  const source = loadRunArtifacts(sourceDir);
  const sourceManifest = source.manifest;

  const filterIds = options.caseIds?.length ? new Set(options.caseIds) : null;
  const sourceTrials = filterIds
    ? source.trials.filter((t) => filterIds.has(t.caseId))
    : source.trials;

  if (sourceTrials.length === 0) {
    throw new EvalValidationError(
      filterIds
        ? `No trials in run "${sourceManifest.runId}" match --case ${options.caseIds!.join(",")}.`
        : `Source run "${sourceManifest.runId}" has zero archived trials in trials.jsonl.`,
    );
  }

  const auditorOnly = Boolean(options.auditorOnly);
  const envSkipJudge = isJudgeSkipped(false);
  const effectiveSkipJudge = auditorOnly ? Boolean(sourceManifest.skipJudge) : envSkipJudge;

  const defaultJudge = selectDefaultHeterogeneousJudge(sourceManifest.provider ?? "codex");
  const judgeProvider: ModelCliProvider =
    options.judgeProvider ??
    (sourceManifest.judgeProvider === "agy" ||
    sourceManifest.judgeProvider === "codex" ||
    sourceManifest.judgeProvider === "claude"
      ? sourceManifest.judgeProvider
      : defaultJudge.provider);
  const judgeModel =
    options.judgeModel ??
    (sourceManifest.judgeModel && sourceManifest.judgeModel !== "skipped"
      ? sourceManifest.judgeModel
      : defaultJudge.model);

  // Preserve original judge configuration when --auditor-only does not re-run the judge,
  // and mark skipped accurately when RUNWEAVE_EVAL_SKIP_JUDGE=1 disables judge calls.
  const effectiveFewShot = auditorOnly
    ? sourceManifest.fewShot
    : effectiveSkipJudge
      ? 0
      : (options.fewShot ?? sourceManifest.fewShot ?? 3);
  const manifestJudgeProvider = auditorOnly
    ? sourceManifest.judgeProvider
    : effectiveSkipJudge
      ? "skipped"
      : judgeProvider;
  const manifestJudgeModel = auditorOnly
    ? sourceManifest.judgeModel
    : effectiveSkipJudge
      ? "skipped"
      : (judgeModel ?? "default");

  const callBudget = createRegradeCallBudget(options.maxCalls);

  // Load latest cases, rubrics, and exemplars for every suite present in the source trials.
  const suitesInRun = Array.from(new Set(sourceTrials.map((t) => t.suite))) as EvalSuiteName[];
  const suiteAssets = new Map<
    EvalSuiteName,
    { cases: EvalCase[]; caseById: Map<string, EvalCase>; rubrics: RubricSpec[]; exemplars: Exemplar[] }
  >();
  for (const suite of suitesInRun) {
    const cases = loadMergedCases(repoRoot, suite);
    const { rubrics, exemplars } = loadMergedExemplarsAndRubrics(repoRoot, suite);
    assertNoAntiLeakage(cases, exemplars);
    suiteAssets.set(suite, {
      cases,
      caseById: new Map(cases.map((c) => [c.id, c])),
      rubrics,
      exemplars,
    });
  }
  const skillRoutingCorpus = suitesInRun.includes("skill-routing")
    ? loadSkillRoutingCorpusMap(repoRoot)
    : new Map<string, SkillRoutingCorpusItem>();

  const allCases = Array.from(suiteAssets.values()).flatMap((a) => a.cases);
  const allRubrics = Array.from(suiteAssets.values()).flatMap((a) => a.rubrics);
  const allExemplars = Array.from(suiteAssets.values()).flatMap((a) => a.exemplars);

  const primarySuite: EvalSuiteName | "all" =
    suitesInRun.length === 1 ? suitesInRun[0]! : "all";
  const { runId, runDir } = createExclusiveRunDir(primarySuite, repoRoot);
  const gitInfo = getGitRepoInfo(repoRoot);
  const effectiveConcurrency = Math.max(1, Math.min(8, options.concurrency ?? 3));

  const newManifest: EvalRunManifest = {
    runnerPid: process.pid,
    schemaVersion: 1,
    runId,
    suite: primarySuite,
    suitesIncluded: suitesInRun,
    mode: sourceManifest.mode,
    target: sourceManifest.target,
    createdAt: new Date().toISOString(),
    repoHead: gitInfo.head,
    repoBranch: gitInfo.branch,
    provider: sourceManifest.provider,
    model: sourceManifest.model,
    effort: sourceManifest.effort,
    fewShot: effectiveFewShot,
    judgeProvider: manifestJudgeProvider,
    judgeModel: manifestJudgeModel,
    baselineRunId: sourceManifest.runId,
    regradedFromRunId: sourceManifest.runId,
    regradeOptions: auditorOnly
      ? { auditorOnly: true }
      : {
          fewShot: effectiveFewShot,
          judgeProvider: manifestJudgeProvider,
          judgeModel: manifestJudgeModel,
          auditorOnly: false,
        },
    maxCalls: options.maxCalls,
    concurrency: effectiveConcurrency,
    effectiveConcurrency,
    skipJudge: effectiveSkipJudge,
    ablationFlags: sourceManifest.ablationFlags,
    caseIds: Array.from(new Set(sourceTrials.map((t) => t.caseId))),
    flakyWatchCaseIds: sourceManifest.flakyWatchCaseIds,
    exemplarIds: allExemplars.map((e) => e.id),
    hashes: {
      casesSha256: sha256Json(allCases),
      exemplarsSha256: sha256Json(allExemplars),
      rubricsSha256: sha256Json(allRubrics),
    },
    antiLeakageVerified: true,
  };
  writeRunManifest(runDir, newManifest, repoRoot);

  let flippedPassToFail = 0;
  let flippedFailToPass = 0;

  const regradedTrials = await mapWithBoundedConcurrency(
    sourceTrials,
    effectiveConcurrency,
    async (origTrial): Promise<EvalTrialRecord> => {
      const assets = suiteAssets.get(origTrial.suite)!;
      const oldJudgeVetoes = origTrial.vetoViolations.filter((v) => isJudgeVetoRule(v.rule));
      const nonJudgeVetoes = origTrial.vetoViolations.filter((v) => !isJudgeVetoRule(v.rule));

      // Some suites (e.g. skill-routing, code-review-loop, trajectory-tracing) fold old judge
      // vetoes into `hardCheckPassed = false`. When re-running the judge on a trial whose
      // deterministic postChecks all passed and had no non-judge veto or runtime error,
      // unmask `hardCheckPassed` so a newly passing judge is not locked in VETO_FAIL.
      const effectiveHardCheckPassed =
        origTrial.hardCheckPassed ||
        (!auditorOnly &&
          oldJudgeVetoes.length > 0 &&
          nonJudgeVetoes.length === 0 &&
          !origTrial.error &&
          origTrial.postChecks.length > 0 &&
          origTrial.postChecks.every((c) => c.passed));

      let nextRubricResults: RubricJudgeResult[] = origTrial.rubricResults;
      const nextVetoes: EvalVetoViolation[] = [...nonJudgeVetoes];
      let trialError = origTrial.error;
      let trialJudgeSkipped = auditorOnly ? origTrial.judgeSkipped : effectiveSkipJudge;

      if (!auditorOnly) {
        if (effectiveSkipJudge) {
          nextRubricResults = [];
          trialJudgeSkipped = true;
        } else {
          const dims = resolveDimensionsForTrial(origTrial, assets.caseById, assets.rubrics);
          const { inputSummary, extraContext } = resolveJudgeContextForTrial(
            origTrial,
            skillRoutingCorpus,
          );
          const candidateOutput = origTrial.candidateOutput ?? "";
          const freshResults: RubricJudgeResult[] = [];
          for (const rubric of dims) {
            try {
              const jr = await evaluateRubricDimension({
                rubric,
                exemplars: assets.exemplars,
                fewShot: effectiveFewShot,
                inputSummary,
                candidateOutput,
                extraContext,
                excludeSourceGroup: origTrial.caseGroup,
                judgeProvider,
                judgeModel,
                callBudget,
                timeoutMs: options.timeoutMs,
                skipJudge: false,
              });
              freshResults.push(jr);
              if (jr.judgeProvider === "skipped") {
                trialJudgeSkipped = true;
              }
              if (jr.verdict === "veto_fail") {
                nextVetoes.push({
                  rule: `rubric_veto:${rubric.id}`,
                  severity: "veto",
                  detail: jr.reason,
                  evidence: {
                    dimension: rubric.id,
                    score: jr.score,
                    judgeProvider: jr.judgeProvider,
                    judgeModel: jr.judgeModel,
                  },
                });
              }
            } catch (err) {
              if (err instanceof RegradeBudgetExceededError) {
                trialError = err.message;
                break;
              }
              throw err;
            }
          }
          nextRubricResults = freshResults;
        }
      } else {
        nextVetoes.push(...oldJudgeVetoes);
      }

      const budgetExceeded = Boolean(
        trialError && trialError.startsWith("regrade_call_budget_exceeded"),
      );
      const rubricPassed =
        budgetExceeded
          ? false
          : nextRubricResults.length === 0
            ? true
            : nextRubricResults.every((r) => r.verdict === "pass");
      const vetoTriggered = nextVetoes.length > 0;
      const passed = !budgetExceeded && effectiveHardCheckPassed && rubricPassed && !vetoTriggered;

      const origClassified = applyTrialErrorPolicy(origTrial);
      const updated: EvalTrialRecord = applyTrialErrorPolicy({
        ...origTrial,
        runId,
        hardCheckPassed: effectiveHardCheckPassed,
        judgeSkipped: trialJudgeSkipped,
        rubricResults: nextRubricResults,
        rubricPassed,
        vetoViolations: nextVetoes,
        vetoTriggered,
        passed,
        error: trialError,
        errorCategory: undefined,
        rewardValid: undefined,
        metadata: {
          ...(origTrial.metadata ?? {}),
          regradedFromRunId: sourceManifest.runId,
          regradedAt: new Date().toISOString(),
        },
      });
      if (origClassified.rewardValid && updated.rewardValid) {
        const origEffectivePass = origTrial.passed && !origTrial.vetoTriggered;
        const nextEffectivePass = updated.passed && !updated.vetoTriggered;
        if (origEffectivePass && !nextEffectivePass) flippedPassToFail += 1;
        if (!origEffectivePass && nextEffectivePass) flippedFailToPass += 1;
      }
      return updated;
    },
  );

  for (const trial of regradedTrials) {
    appendTrialRecord(runDir, trial, repoRoot);
  }

  const calibrationAttachment =
    !newManifest.skipJudge && primarySuite !== "all"
      ? (() => {
          const assets = suiteAssets.get(primarySuite);
          return assets
            ? findLatestMatchingJudgeCalibration({
                suite: primarySuite,
                judgeProvider: newManifest.judgeProvider,
                judgeModel: newManifest.judgeModel,
                fewShot: newManifest.fewShot,
                rubrics: assets.rubrics,
                exemplars: assets.exemplars,
              })
            : undefined;
        })()
      : undefined;

  const summary = computeFourDimensionSummary(
    newManifest,
    regradedTrials,
    { runId: sourceManifest.runId, trials: sourceTrials },
    calibrationAttachment,
  );
  const reports = writeAllRunReports(runDir, newManifest, regradedTrials, summary, repoRoot);

  return {
    runId,
    runDir,
    sourceRunId: sourceManifest.runId,
    manifest: newManifest,
    trials: regradedTrials,
    summary,
    reports,
    regradeStats: {
      totalTrials: sourceTrials.length,
      regradedTrials: regradedTrials.length,
      judgeCallsMade: callBudget.usedCalls,
      flippedPassToFail,
      flippedFailToPass,
      elapsedMs: Date.now() - startedMs,
    },
  };
}
