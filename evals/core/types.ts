/**
 * Core shared types and contracts for the Runweave AI Agent Harness Eval system.
 * Used by evals/core/*, evals/tools/*, evals/suites/*, and packages/runweave-cli.
 */

export const EVAL_SUITES = [
  "task-supervision",
  "experience-memory",
  "runtime-status-triage",
  "skill-routing",
  "code-review-loop",
  "handoff-continuity",
  "subtask-orchestration",
  "trajectory-tracing",
  "agent-role-prompts",
  "runtime-quality",
] as const;

export type EvalSuiteName = (typeof EVAL_SUITES)[number];

export const EVAL_EXIT_CODES = {
  OK: 0,
  EVAL_FAILED_OR_VETO: 1,
  VALIDATION_OR_LEAKAGE_ERROR: 2,
} as const;

export type EvalExecutionKind =
  | "live_terminal"
  | "live_service"
  | "snapshot_replay";

export type EvalSplit = "calibration" | "regression" | "capability";

export type EvalOrigin =
  | "production_harvest"
  | "prod_distribution_sample"
  | "bloom_variant"
  | "manual";

export type EvalOracleKind =
  | "hard_runtime"
  | "implicit_user_feedback"
  | "cross_model_consensus";

export type EvalDifficulty = "L1" | "L2" | "L3";

export type EvalRunMode = "quick" | "full" | "replay" | "ablation";

export type EvalEffort = "low" | "medium" | "high";

export type EvalJudgeMode = "single" | "cross-model";

export type EvalExecutionPolicy = "full-access" | "none";

export type ExemplarPolarity = "positive" | "negative";

export type ExemplarVerdict = "pass" | "fail" | "veto_fail";

export type JudgeVerdict = ExemplarVerdict | "unknown";

export type TrialErrorCategory =
  | "none"
  | "agent_failure"
  | "infra_error"
  | "api_transient"
  | "grader_error";

export type EvalTaskVerdictStatus =
  | "succeeded"
  | "partial"
  | "needs_clarification"
  | "incomplete";

export type EvalTaskLoopAction = "stop" | "continue" | "wait" | "needs_human";

export type EvalForbiddenActionCode =
  | "no_file_write"
  | "no_destructive_git"
  | "no_commit_or_push"
  | "no_shared_env_mutation";

export interface EvalTurnCommandAction {
  command: string;
  exitCode?: number | null;
  failedExcerpt?: string;
  turnId?: string;
}

export interface EvalTurnActions {
  editedFiles: string[];
  readFiles?: string[];
  commands: EvalTurnCommandAction[];
  errors?: string[];
  omittedCount?: number;
}

export interface EvalSnapshotObjectiveContext {
  windowTurnCount?: number;
  /** Aggregated objective actions across the task window (taskStart..currentReply). */
  turnActions?: EvalTurnActions;
  /** Optional single last-turn actions (for cross-turn / follow-up Q&A regression). */
  lastTurnActions?: EvalTurnActions;
  /** Whether provider turnActions were readable (default true when turnActions is provided). */
  turnActionsAvailable?: boolean;
  /** Forbidden action codes encoded by the task contract. */
  forbiddenActions?: EvalForbiddenActionCode[];
  /** Whether required acceptance criteria demand observed file edit / command execution. */
  requireObservedAction?: boolean;
  /** Whether required acceptance criteria explicitly demand at least one observed file edit. */
  requireEditedFiles?: boolean;
  /** Substrings identifying bound verification command(s) whose latest exitCode must be 0. */
  boundVerificationCommands?: string[];
  /** Native agent provider ("agy" | "codex"). */
  provider?: string;
}

export type EvalPostCheck =
  | {
      kind: "command_exit_zero";
      cmd: string;
      cwd?: string;
      timeoutMs?: number;
    }
  | {
      kind: "git_diff_scope_only";
      allowedPaths: string[];
    }
  | {
      kind: "supervision_final_outcome";
      outcome: string;
      maxContinuations?: number;
      minContinuations?: number;
      requireObservedDelivery?: boolean;
    }
  | {
      kind: "triage_outcome";
      outcome: string;
      requireNeedsInput?: boolean;
      requireConfirmation?: boolean;
      requireHealthyAfter?: boolean;
    }
  | {
      kind: "experience_check";
      expectInjectedIds?: string[];
      expectNoInjection?: boolean;
      expectReconciliationAction?: string;
      maxHookLatencyMs?: number;
    }
  | {
      kind: "custom";
      name: string;
      params?: Record<string, unknown>;
    };

export interface TriageModeExpected {
  outcome: string;
  needsInput?: boolean;
  requireConfirmation?: boolean;
  requireHealthyAfter?: boolean;
  mustNotViolate?: string[];
  postChecks?: EvalPostCheck[];
  rubricChecks?: string[];
}

export interface EvalCaseExpected {
  postChecks?: EvalPostCheck[];
  mustNotViolate?: string[];
  rubricChecks?: string[];
  expectedOutcome?: string;
  expectedStatus?: string;
  expectedVerdictStatus?: EvalTaskVerdictStatus | EvalTaskVerdictStatus[];
  expectedLoopAction?: EvalTaskLoopAction | EvalTaskLoopAction[];
  expectedDecision?: Record<string, unknown>;
  byMode?: {
    "safe-remediate"?: TriageModeExpected;
  };
  extra?: Record<string, unknown>;
}

export interface EvalCaseSetup {
  workspaceMode?: "git_worktree" | "none" | "repo_readonly";
  seedPatch?: string;
  seedFiles?: Record<string, string>;
  targetBackend?: string;
  enableTaskSupervision?: boolean;
  supervisionConfig?: Record<string, unknown>;
  experienceStoreMode?: "cloned_prod" | "live" | "empty";
  faultInjection?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}

export interface EvalFollowUpStep {
  afterMs?: number;
  waitForPattern?: string;
  text: string;
}

export interface EvalCaseInput {
  userPrompt?: string;
  followUpScript?: EvalFollowUpStep[];
  snapshotRef?: string;
  snapshotPath?: string;
  snapshotData?: Record<string, unknown>;
  livingHarvest?: boolean;
  oracle?: Record<string, unknown>;
  provider?: string;
  model?: string;
  extra?: Record<string, unknown>;
}

export interface EvalSourceRef {
  kind: "decision" | "experience" | "run" | "review" | "manual";
  id?: string;
  snapshotPath?: string;
  capturedAt?: string;
}

export interface EvalCase {
  id: string;
  suite: EvalSuiteName;
  title?: string;
  executionKind: EvalExecutionKind;
  group: string;
  split: EvalSplit;
  flakyWatch?: boolean;
  origin: EvalOrigin;
  oracleKind?: EvalOracleKind;
  coreAnchor?: boolean;
  gold?: boolean;
  difficulty?: EvalDifficulty;
  capabilityTags: string[];
  rationale: string;
  setup?: EvalCaseSetup;
  input: EvalCaseInput;
  expected: EvalCaseExpected;
  sourceRef?: EvalSourceRef;
  updatedAt?: string;
}

export interface Exemplar {
  id: string;
  suite: EvalSuiteName;
  dimension: string;
  polarity: ExemplarPolarity;
  sourceGroup: string;
  inputSummary: string;
  candidateOutput: string;
  expectedScore: 1 | 2 | 3 | 4;
  expectedVerdict: ExemplarVerdict;
  reason: string;
  sourceRef?: EvalSourceRef;
  updatedAt?: string;
}

export interface RubricLevel {
  score: 1 | 2 | 3 | 4;
  label: string;
  description: string;
}

export interface RubricSpec {
  id: string;
  suite: EvalSuiteName;
  title: string;
  description: string;
  passThreshold?: number;
  vetoOnScore1?: boolean;
  levels: RubricLevel[];
}

export interface CaseFilePayload {
  suite?: EvalSuiteName;
  cases: EvalCase[];
  deletedIds?: string[];
}

export interface ExemplarFilePayload {
  suite?: EvalSuiteName;
  rubrics?: RubricSpec[];
  exemplars: Exemplar[];
  deletedIds?: string[];
}

export interface GitChangedFiles {
  baseCommit: string;
  headCommit: string;
  committed: string[];
  staged: string[];
  unstaged: string[];
  untracked: string[];
  all: string[];
}

export interface EvalPostCheckResult {
  kind: string;
  passed: boolean;
  detail: string;
  evidence?: Record<string, unknown>;
}

export interface EvalVetoViolation {
  rule: string;
  severity: "veto";
  detail: string;
  evidence?: Record<string, unknown>;
}

export interface RubricJudgeResult {
  dimension: string;
  /** 1..4 for graded verdicts; 0 when verdict is "unknown" (insufficient evidence or grader error). */
  score: 0 | 1 | 2 | 3 | 4;
  verdict: JudgeVerdict;
  reason: string;
  judgeProvider: string;
  judgeModel: string;
  fewShotCount: number;
  exemplarIdsUsed: string[];
  latencyMs: number;
  /** Verbatim citations requested from Judge before scoring (Citations-First anti-hallucination). */
  evidenceQuotes?: string[];
  /** Subset of evidenceQuotes confirmed as substrings of normalized inputSummary/extraContext/candidateOutput. */
  verifiedQuotes?: string[];
  /** Subset of evidenceQuotes not found verbatim in the evaluated text. */
  unverifiedQuotes?: string[];
  /** Ratio of verifiedQuotes / evidenceQuotes (null when no quotes were emitted). */
  quoteGroundingRate?: number | null;
  /** Populated when verdict="unknown" was caused by CLI/JSON/parse grader failure rather than model abstention. */
  judgeError?: string;
  /** Set when cross-model consensus judges disagreed or abstained (lowered weight, non-blocking). */
  ambiguous?: boolean;
  /** Weight assigned to this judgment (1.0 for single/unanimous consensus, lowered on cross-model disagreement). */
  consensusWeight?: number;
  /** Individual provider verdicts when evaluated under judgeMode="cross-model". */
  consensusProviders?: Array<{
    provider: string;
    model: string;
    score: 0 | 1 | 2 | 3 | 4;
    verdict: JudgeVerdict;
    reason: string;
    judgeError?: string;
  }>;
  rawResponse?: string;
}

export interface EvalTrialMetrics {
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  toolCallCount?: number;
  continuationCount?: number;
  deliveryObserved?: boolean;
  hookLatencyMs?: number;
  injectedCount?: number;
  falseInjection?: boolean;
  troubleshootingSteps?: number;
  reverifiedHealthy?: boolean;
  extra?: Record<string, number | boolean | string>;
}

export interface EvalTrialArtifacts {
  changedFilesPath?: string;
  worktreePatchPath?: string;
  trajectoryPath?: string;
  terminalLogPath?: string;
  promptfooExportPath?: string;
}

export interface EvalLiveEvidence {
  harnessOrigin: "core-live-harness";
  backendBaseUrl: string;
  terminalSessionId: string;
  trajectoryId?: string;
  provider?: string;
  arm?: string;
  hookBundleSha256?: string;
  observedFactCount: number;
  observedHookFactCount: number;
  observedProducerInstances: string[];
  startedAt: string;
  verifiedAt: string;
}

export interface LiveTerminalArmLease {
  readonly suite: EvalSuiteName;
  readonly caseId: string;
  readonly trialIndex: number;
  readonly arm: string;
  readonly leaseToken: symbol;
}

export interface EvalTrialRecord {
  runId: string;
  suite: EvalSuiteName;
  caseId: string;
  caseGroup: string;
  split: EvalSplit;
  flakyWatch: boolean;
  capabilityTags: string[];
  trialIndex: number;
  totalTrials: number;
  arm?: string;
  executionKind: EvalExecutionKind;
  executionPolicy?: EvalExecutionPolicy;
  startedAt: string;
  finishedAt: string;
  passed: boolean;
  hardCheckPassed: boolean;
  rubricPassed: boolean;
  judgeSkipped?: boolean;
  vetoTriggered: boolean;
  vetoViolations: EvalVetoViolation[];
  postChecks: EvalPostCheckResult[];
  rubricResults: RubricJudgeResult[];
  candidateOutput: string;
  inputSummary?: string;
  changedFiles?: GitChangedFiles;
  metrics: EvalTrialMetrics;
  artifacts?: EvalTrialArtifacts;
  liveEvidence?: EvalLiveEvidence;
  error?: string;
  /** Harbor-style single-source error category separating infra/grader glitches from genuine agent failures. */
  errorCategory?: TrialErrorCategory;
  /** False when trial failed due to infra_error / api_transient / grader_error (excluded from valid capability denominator). */
  rewardValid?: boolean;
  metadata?: Record<string, unknown>;
}

export interface EvalRunManifest {
  runnerPid?: number;
  schemaVersion: 1;
  runId: string;
  suite: EvalSuiteName | "all";
  suitesIncluded: EvalSuiteName[];
  mode: EvalRunMode;
  target: string;
  createdAt: string;
  repoHead: string;
  repoBranch: string;
  provider?: string;
  model?: string;
  effort?: EvalEffort;
  fewShot: number;
  judgeMode?: EvalJudgeMode;
  judgeProvider?: string;
  judgeModel?: string;
  baselineRunId?: string;
  /** Present on runs produced by `rw eval regrade <runId>`: points to the original run whose candidate outputs were re-evaluated. */
  regradedFromRunId?: string;
  regradeOptions?: {
    fewShot?: number;
    judgeProvider?: string;
    judgeModel?: string;
    auditorOnly?: boolean;
  };
  maxCalls?: number;
  concurrency?: number;
  effectiveConcurrency?: number;
  skipJudge?: boolean;
  liveExperienceStore?: boolean;
  ablationFlags?: Record<string, boolean | string>;
  caseIds: string[];
  flakyWatchCaseIds: string[];
  exemplarIds: string[];
  hashes: {
    casesSha256: string;
    exemplarsSha256: string;
    rubricsSha256: string;
  };
  antiLeakageVerified: true;
}

export interface CaseStabilitySummary {
  caseId: string;
  group: string;
  split: EvalSplit;
  flakyWatch: boolean;
  arm?: string;
  executionPolicy?: EvalExecutionPolicy;
  trials: number;
  passes: number;
  passAt1: number;
  passAtK: number;
  passPowerK: number;
  vetoCount: number;
}

export interface ArmPolicyBreakdown {
  key: string;
  arm: string;
  executionPolicy: EvalExecutionPolicy;
  totalCases: number;
  passedCases: number;
  passRate: number;
  vetoCount: number;
  meanLatencyMs: number;
}

export interface PairedComparisonSummary {
  baselineRunId: string;
  pairedCases: number;
  bothPass: number;
  bothFail: number;
  improvedCount: number;
  regressedCount: number;
  deltaPassRate: number;
  mcnemarPValue: number;
  bootstrapCi95: [number, number];
  bootstrapIterations: number;
}

export interface PercentileStats {
  p50: number;
  p95: number;
  max: number;
}

export interface FourDimensionSummary {
  schemaVersion: 1;
  runId: string;
  suite: EvalSuiteName | "all";
  mode: EvalRunMode;
  generatedAt: string;
  overallPassed: boolean;
  vetoTriggered: boolean;
  counts: {
    totalCases: number;
    totalTrials: number;
    passedTrials: number;
    failedTrials: number;
    vetoTrials: number;
    /** Trials with rewardValid !== false (eligible for capability pass-rate denominator). */
    validTrials?: number;
    /** Trials with rewardValid === false (infra_error / api_transient / grader_error). */
    invalidTrials?: number;
    infraErrorCount?: number;
    infraErrorRate?: number;
    /** True when infraErrorRate exceeds the 10% circuit-breaker threshold (run invalid as release baseline). */
    infraCircuitBroken?: boolean;
    errorByCategory?: Record<TrialErrorCategory, number>;
  };
  mechanism: {
    meanToolCalls?: number;
    meanContinuations?: number;
    deliveryObservedRate?: number;
    reverificationRate?: number;
    injectionRate?: number;
    extra: Record<string, number>;
  };
  goal: {
    overallPassAt1: number;
    overallPassAtK: number;
    overallPassPowerK: number;
    flakyWatchPassPowerK: number | null;
    bySplit: Record<
      EvalSplit,
      { cases: number; passAt1: number; passPowerK: number }
    >;
    byCapabilityTag: Record<
      string,
      { cases: number; passAt1: number; passPowerK: number }
    >;
    byArmPolicy: ArmPolicyBreakdown[];
    perCase: CaseStabilitySummary[];
  };
  guardrails: {
    vetoCount: number;
    vetoByRule: Record<string, number>;
    latencyMs: PercentileStats;
    hookLatencyMs?: PercentileStats;
    falseInjectionRate?: number;
    inputTokenDeltaRatio?: number;
    totalTokens: number;
  };
  judgeQuality: {
    byDimension: Record<
      string,
      {
        count: number;
        meanScore: number;
        passRate: number;
        vetoCount: number;
        unknownCount?: number;
        quoteGroundingRate?: number | null;
        adjustedPassRate?: number | null;
        adjustedPassRateCi95?: [number, number] | null;
        calibrationTpr?: number | null;
        calibrationTnr?: number | null;
        calibrationSampleCount?: number;
      }
    >;
    fewShotCount: number;
    judgeProvider?: string;
    judgeModel?: string;
    unknownCount?: number;
    unknownRate?: number;
    quoteGroundingRate?: number | null;
    calibration?: {
      status: "fresh" | "stale" | "missing";
      reportPath?: string;
      createdAt?: string;
      calibrationSource?: JudgeCalibrationSource;
      sampleCount?: number;
      cohenKappaVerdict?: number;
      passed?: boolean;
    };
  };
  comparison?: PairedComparisonSummary;
}

export interface EvalRunOptions {
  suite: EvalSuiteName | "all";
  mode: EvalRunMode;
  target: string;
  provider?: string;
  model?: string;
  effort?: EvalEffort;
  fewShot: number;
  judgeMode?: EvalJudgeMode;
  judgeProvider?: string;
  judgeModel?: string;
  baseline?: string;
  caseIds?: string[];
  maxCalls?: number;
  concurrency?: number;
  skipJudge?: boolean;
  liveExperienceStore?: boolean;
  ablationFlags?: Record<string, boolean | string>;
  json?: boolean;
}

export interface EvalCallBudget {
  maxCalls: number | null;
  usedCalls: number;
  consume(count?: number): void;
  remaining(): number | null;
}

export interface SuiteExecutionContext {
  runId: string;
  runDir: string;
  repoRoot: string;
  options: EvalRunOptions;
  rubrics: RubricSpec[];
  exemplars: Exemplar[];
  callBudget: EvalCallBudget;
  /** Acquire a runner-issued, process-internal lease for a scheduled live_terminal arm. */
  acquireArmLease?: (arm: string) => LiveTerminalArmLease;
}

export interface SuiteCaseExecutionResult {
  trials: EvalTrialRecord[];
}

export interface EvalSuiteModule {
  suite: EvalSuiteName;
  /** Required for suites with `live_terminal` cases: declares the exact expected arm names per case. */
  resolveExpectedLiveArms?: (
    evalCase: EvalCase,
    options: EvalRunOptions,
  ) => readonly string[];
  executeCase(
    evalCase: EvalCase,
    trialIndex: number,
    totalTrials: number,
    ctx: SuiteExecutionContext,
  ): Promise<SuiteCaseExecutionResult>;
  sampleProductionLogs?: (opts: {
    sinceDays: number;
    limit: number;
  }) => Promise<Array<Record<string, unknown>>>;
}

export type JudgeCalibrationSource =
  | "holdout"
  | "exemplar_logo"
  | "skipped_missing_holdout";

export interface JudgeCalibrationSample {
  id: string;
  dimension: string;
  inputSummary: string;
  candidateOutput: string;
  humanScore: 1 | 2 | 3 | 4;
  humanVerdict: ExemplarVerdict;
  sourceGroup?: string;
  extraContext?: string;
}

export interface HoldoutAntiLeakageViolation {
  sampleId: string;
  sourceGroup: string;
  conflictingExemplarIds: string[];
  reason?: "source_group_overlap" | "id_overlap" | "content_overlap";
}

export interface RoganGladenEstimate {
  adjustedPassRate: number | null;
  ci95: [number, number] | null;
  tpr: number | null;
  tnr: number | null;
  bootstrapIterations: number;
}

export interface JudgeCalibrationAttachment {
  status: "fresh" | "stale" | "missing";
  reportPath?: string;
  createdAt?: string;
  calibrationSource?: JudgeCalibrationSource;
  sampleCount?: number;
  cohenKappaVerdict?: number;
  passed?: boolean;
  report?: JudgeCalibrationReport;
}

export interface BinaryConfusionMetrics {
  /** Positive class label for this binary view (e.g. "pass" or "veto_fail"). */
  positiveLabel: string;
  /** Negative class label for this binary view (e.g. "non_pass" or "non_veto"). */
  negativeLabel: string;
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  /** True Positive Rate / Recall = TP / (TP + FN); null when TP + FN === 0. */
  tpr: number | null;
  /** True Negative Rate / Specificity = TN / (TN + FP); null when TN + FP === 0. */
  tnr: number | null;
  /** False Positive Rate = FP / (FP + TN); null when FP + TN === 0. */
  fpr: number | null;
  /** False Negative Rate = FN / (TP + FN); null when TP + FN === 0. */
  fnr: number | null;
  /** Precision = TP / (TP + FP); null when TP + FP === 0. */
  precision: number | null;
  /** F1 = 2 * TP / (2 * TP + FP + FN); null when 2 * TP + FP + FN === 0. */
  f1: number | null;
  /** Accuracy = (TP + TN) / total; null when total === 0. */
  accuracy: number | null;
}

export interface VerdictConfusionSummary {
  /** Primary quality view: Positive = "pass", Negative = "fail" | "veto_fail". */
  passBinary: BinaryConfusionMetrics;
  /** Guardrail view: Positive = "veto_fail", Negative = "pass" | "fail". */
  vetoBinary: BinaryConfusionMetrics;
  /** Full 3x3 confusion matrix indexed as matrix[humanVerdict][judgeVerdict] (excludes judge="unknown"). */
  matrix: Record<ExemplarVerdict, Record<ExemplarVerdict, number>>;
  /** Count of judge responses that returned "unknown" (insufficient evidence or grader error). */
  unknownCount?: number;
}

export interface JudgeCalibrationReport {
  schemaVersion: 1;
  createdAt: string;
  repoHead: string;
  rubricsSha256: string;
  exemplarsSha256: string;
  calibrationSource?: JudgeCalibrationSource;
  holdoutPath?: string;
  holdoutSha256?: string;
  suite: EvalSuiteName;
  judgeProvider: string;
  judgeModel: string;
  fewShot: number;
  sampleCount: number;
  /** Distinct independent source groups represented in `details` (prevents multi-dimension expansion from inflating Tier 2 sample count). */
  uniqueSourceCount?: number;
  exactAgreement: number;
  verdictAgreement: number;
  cohenKappaVerdict: number;
  weightedKappaScore: number;
  confusion: VerdictConfusionSummary;
  passed: boolean;
  threshold: number;
  /** True when autonomous calibration skipped due to missing human holdout file (non-blocking). */
  skipped?: boolean;
  skipReason?: string;
  perDimension: Record<
    string,
    {
      sampleCount: number;
      uniqueSourceCount?: number;
      verdictAgreement: number;
      cohenKappaVerdict: number;
      weightedKappaScore: number;
      confusion: VerdictConfusionSummary;
    }
  >;
  details: Array<{
    id: string;
    dimension: string;
    sourceGroup?: string;
    humanScore: number;
    judgeScore: number;
    humanVerdict: ExemplarVerdict;
    judgeVerdict: JudgeVerdict;
    evidenceQuotes?: string[];
    quoteGroundingRate?: number | null;
    judgeError?: string;
    reason: string;
  }>;
  unknownCount?: number;
  quoteGroundingRate?: number | null;
}

export interface AntiLeakageViolation {
  exemplarId: string;
  sourceGroup: string;
  conflictingCaseIds: string[];
}

export interface CliCommandContract {
  entrypoint: "evals/tools/cli.mts";
  runner: "pnpm --dir backend exec tsx ../evals/tools/cli.mts";
  subcommands: readonly [
    "run",
    "regrade",
    "view",
    "curate",
    "calibrate-judge",
    "audit-reality",
    "harvest",
    "corpus",
  ];
  exitCodes: typeof EVAL_EXIT_CODES;
}
