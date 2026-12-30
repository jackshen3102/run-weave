export const EVOLUTION_LEDGER_SCHEMA_VERSION = 1 as const;

export const EVOLUTION_SUITES = [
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

export type EvolutionSuiteName = (typeof EVOLUTION_SUITES)[number] | "terminal-state";

export type SignalSeverity = "p0" | "p1" | "p2" | "info";

export type IssueStatus =
  | "detected"
  | "case_ready"
  | "fixing"
  | "pr_open"
  | "merged"
  | "deploying"
  | "deployed_observing"
  | "verified"
  | "rollback_triggered"
  | "reopened_regression"
  | "cooled_down"
  | "archived";

export const ISSUE_ALLOWED_TRANSITIONS: Readonly<Record<IssueStatus, readonly IssueStatus[]>> = {
  detected: ["case_ready", "fixing", "verified", "archived"],
  case_ready: ["fixing", "verified", "archived"],
  fixing: ["pr_open", "cooled_down"],
  pr_open: ["merged", "fixing", "cooled_down"],
  merged: ["deploying"],
  deploying: ["deployed_observing", "merged", "rollback_triggered"],
  rollback_triggered: ["detected"],
  deployed_observing: ["verified", "reopened_regression"],
  reopened_regression: ["fixing"],
  verified: ["reopened_regression", "archived"],
  cooled_down: ["detected", "pr_open", "archived"],
  archived: ["detected"],
};

export type LivingCaseOriginKind =
  | "failure_harvest"
  | "prod_distribution_sample"
  | "seed_anchor";

export type LivingCaseOracleKind =
  | "hard_runtime"
  | "implicit_user_feedback"
  | "cross_model_consensus";

export type LivingCaseLifecycle = "active" | "archived";

export type DeploymentStatus =
  | "running"
  | "deferred_busy"
  | "succeeded"
  | "rolled_back"
  | "failed";

export interface SourceWatermarkRecord {
  source: string;
  cursor: string;
  epoch: string | null;
  updatedAt: string;
}

export interface EvolutionSignalRecord {
  id: string;
  source: string;
  suite: EvolutionSuiteName;
  fingerprint: string;
  severity: SignalSeverity;
  isHealthy: boolean;
  sourceRevision: string | null;
  occurredAt: string;
  payloadRef: string | null;
  metadata: Record<string, unknown>;
}

export interface EvolutionIssueRecord {
  fingerprint: string;
  suite: EvolutionSuiteName;
  failureClass: string;
  rootCauseKey: string;
  title: string;
  priorityScore: number;
  occurrences: number;
  firstSeenAt: string;
  lastSeenAt: string;
  status: IssueStatus;
  livingCaseId: string | null;
  attemptCount: number;
  prRetryCount: number;
  blockReason: string | null;
  strategyEscalation: string | null;
  cooldownUntil: string | null;
  branchName: string | null;
  prNumber: number | null;
  prUrl: string | null;
  mergeCommitSha: string | null;
  deploymentId: string | null;
  deployedRevision: string | null;
  deployedAt: string | null;
  updatedAt: string;
}

export interface LivingCaseRecord {
  caseId: string;
  suite: EvolutionSuiteName;
  source: string;
  originKind: LivingCaseOriginKind;
  oracleKind: LivingCaseOracleKind;
  lifecycle: LivingCaseLifecycle;
  isCoreAnchor: boolean;
  consecutivePasses: number;
  lastFailedAt: string | null;
  lastSeenProdAt: string;
  snapshotPath: string | null;
  updatedAt: string;
}

export interface RollbackAnchorSnapshot {
  deploymentId: string;
  capturedAt: string;
  updateMode: "runtime" | "app" | "auto";
  previousGitHead: string | null;
  statePath: string;
  previousStateJson: Record<string, unknown> | null;
  desktopRuntimeCurrentPath: string;
  desktopRuntimeCurrentJson: string | null;
  desktopRuntimeReleaseExists: boolean;
  desktopAppPath: string;
  desktopAppBackupPath: string;
  configDir?: string;
  appServerCurrentPath: string;
  appServerCurrentJson: string | null;
  appServerHome: string;
  cliPrefix: string | null;
  cliVersion: string | null;
  cliReleasePath: string | null;
  cliTarballPath: string | null;
}

interface InteractionStats {
  sampleCount: number;
  p95Ms: number | null;
  p95ByGroup?: Record<string, number>;
}

export interface NorthStarMetricsSnapshot {
  computedAt: string;
  date: string;
  windowHours: number;
  crashFailureRate: number;
  firstPassSuccessRate: number;
  coreInteractionP95Ms: number | null;
  coreInteractionP95ByGroup?: Record<string, number>;
  postDeployInteraction?: InteractionStats & {
    since: string;
    revisionCompatible?: InteractionStats;
    byRecoveryBatch?: Pick<InteractionStats, "sampleCount" | "p95Ms">;
  };
  livingEvalCoverageRate: number;
  livingEvalPassRate: number | null;
  mttrMinutes: number | null;
  sampleCounts: {
    totalRuns: number;
    failedRuns: number;
    repeatedMonitorSamples?: number;
    firstPassEligible: number;
    firstPassSucceeded: number;
    perfSamples: number;
    coveredSuites: number;
    totalSuites: number;
    verifiedIssues: number;
  };
}

export interface EvolutionDeploymentRecord {
  id: string;
  targetCommitSha: string;
  updateMode: string;
  prNumbers: number[];
  issueFingerprints: string[];
  rollbackAnchor: RollbackAnchorSnapshot | Record<string, unknown>;
  status: DeploymentStatus;
  healthRevision: string | null;
  rollbackReason: string | null;
  revertPrUrl: string | null;
  preMetrics: NorthStarMetricsSnapshot | Record<string, unknown> | null;
  postMetrics: NorthStarMetricsSnapshot | Record<string, unknown> | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface DeployControlRecord {
  id: 1;
  frozenBadCommit: string | null;
  freezeReason: string | null;
  revertPrUrl: string | null;
  updatedAt: string;
}

export interface AblationRunRecord {
  id: string;
  targetPath: string;
  hypothesis: string;
  baselinePassRate: number;
  ablatedPassRate: number;
  latencyDeltaMs: number | null;
  decision: "pr_merged" | "pr_opened" | "kept_scaffolding" | "skipped" | "failed";
  prUrl: string | null;
  ranAt: string;
}

export interface LeaseRecord {
  leaseKey: string;
  ownerPid: number;
  ownerToken: string;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
}

export interface HarvestSourceStats {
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

export interface HarvestRunResult {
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
  sources: HarvestSourceStats[];
}

export interface LivingCorpusSuiteStatus {
  suite: string;
  activeCount: number;
  archivedCount: number;
  coreAnchorCount: number;
  failureHarvestCount: number;
  distributionSampleCount: number;
  livingCasesFile: string;
  userCasesCount: number;
}

export interface LivingCorpusStatusReport {
  schemaVersion: 1;
  evalHome: string;
  ledgerPath: string;
  totalSuites: number;
  coveredSuites: number;
  totalActiveLivingCases: number;
  totalArchivedLivingCases: number;
  suites: LivingCorpusSuiteStatus[];
}
