import type {
  ScheduledRunStatus,
  ScheduledTaskOutcome,
  ScheduledTaskProvider,
  TaskSchedule,
} from "../scheduled-tasks/index";
import type { QualityIssue } from "./quality-workflow";

export const DAILY_OVERVIEW_WINDOWS = [24, 168] as const;
export type DailyOverviewWindowHours = (typeof DAILY_OVERVIEW_WINDOWS)[number];

export type DailyAiAnomalyKind =
  | "volume-drop"
  | "latency-regression"
  | "duration-spike"
  | "cross-source-correlation"
  | "coverage-gap";

export interface DailyAiAnomalyTarget {
  kind: "scheduled-task" | "quality-issue" | "suiji-drawer" | "none";
  taskId: string | null;
  runId: string | null;
  issueId: string | null;
  suijiTab: "work" | "tasks" | "records" | null;
}

export interface DailyAiAnomalyItem {
  id: string;
  kind: DailyAiAnomalyKind;
  title: string;
  summary: string;
  baselineEvidence: string;
  target: DailyAiAnomalyTarget;
}

export interface DailyAiAnalysisSnapshot {
  status: "idle" | "running" | "ready" | "failed" | "unavailable";
  generatedAt: string | null;
  trigger: "scheduled" | "manual" | null;
  verdict: "healthy" | "anomalies_detected" | null;
  headline: string | null;
  anomalies: DailyAiAnomalyItem[];
  errorMessage: string | null;
}

export interface DailyAbnormalTaskItem {
  taskId: string;
  name: string;
  provider: ScheduledTaskProvider;
  schedule: TaskSchedule;
  run: {
    runId: string;
    status: ScheduledRunStatus;
    outcome: ScheduledTaskOutcome | null;
    scheduledFor: string;
    startedAt: string | null;
    finishedAt: string | null;
    durationMs: number | null;
    latenessMs: number | null;
    summary: string | null;
    errorMessage: string | null;
    recoverable: boolean;
  };
}

export type DailyOpenQualityIssue = Pick<
  QualityIssue,
  | "issueId"
  | "status"
  | "attribution"
  | "summary"
  | "impact"
  | "nextAction"
  | "lastAt"
>;

export interface DailyHarnessAnomalyItem {
  id: string;
  kind: "eval_regression" | "incomplete_run" | "calibration_stale" | "evolution_mr_pending" | "evolution_circuit_broken" | "liveness_stale";
  suite: string | null;
  title: string;
  summary: string;
  prUrl: string | null;
  updatedAt: string;
}

export interface DailyHarnessAnomalies {
  liveness: {
    status: "healthy" | "stale" | "unreadable";
    indexUpdatedAt: string | null;
    staleReason: string | null;
  };
  evalHealth: {
    failedRunCount: number;
    abandonedIncompleteCount: number;
    integrityFailedCount: number;
    skipJudgeRunCount: number;
    staleOrFailedCalibrationCount: number;
    codeReviewRuntimeFaultCount?: number;
  };
  items: DailyHarnessAnomalyItem[];
}

export interface DailyEvolutionNorthStarTrendPoint {
  date: string;
  crashFailureRate: number | null;
  firstPassSuccessRate: number | null;
  coreInteractionP95Ms: number | null;
  livingEvalCoverageRate: number | null;
  livingEvalPassRate: number | null;
  mttrMinutes: number | null;
}

export interface DailyEvolutionMergedPrItem {
  prNumber: number | null;
  prUrl: string | null;
  suite: string;
  title: string;
  mergeCommitSha: string | null;
  status: string;
  updatedAt: string;
}

export interface DailyEvolutionDeploymentSummary {
  id: string;
  targetCommitSha: string;
  updateMode: string;
  status: string;
  healthRevision: string | null;
  rollbackReason: string | null;
  revertPrUrl: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface DailyEvolutionCooledDownAlert {
  fingerprint: string;
  suite: string;
  title: string;
  blockReason: string | null;
  prUrl: string | null;
  cooldownUntil: string | null;
  attemptCount: number;
}

export interface DailyEvolutionLoopOverview {
  updatedAt: string | null;
  harvestedCases24h: number;
  activeLivingCases: number;
  coveredSuites: number;
  totalSuites: number;
  currentRevision: string | null;
  frozenBadCommit: string | null;
  freezeReason: string | null;
  mergedPrs: DailyEvolutionMergedPrItem[];
  latestDeployment: DailyEvolutionDeploymentSummary | null;
  northStar7d: DailyEvolutionNorthStarTrendPoint[];
  cooledDownCount: number;
  cooledDownAlerts: DailyEvolutionCooledDownAlert[];
}

export interface DailyObservationGroup {
  label: string;
  recurring: number;
  review: number;
}

export interface DailyOverviewResponse {
  protocolVersion: 1;
  generatedAt: string;
  windowHours: DailyOverviewWindowHours;
  filteredNormalCounts: {
    succeededTaskCount: number;
    totalEnabledTaskCount: number;
    closedOrObservingQualityCount: number;
    healthyHarnessEvalCount?: number;
  };
  harnessAnomalies?: DailyHarnessAnomalies;
  evolutionLoop?: DailyEvolutionLoopOverview;
  aiAnalysis: DailyAiAnalysisSnapshot;
  abnormalTasks: DailyAbnormalTaskItem[];
  qualityAnomalies: {
    storageFull: boolean;
    openIssues: DailyOpenQualityIssue[];
    overdueObservingCount?: number;
    overdueObservingClosableCount?: number;
    overdueObservingRecurringCount?: number;
    observationGroups?: DailyObservationGroup[];
  };
}

export interface TriggerDailyAiAnalysisRequest {
  windowHours?: DailyOverviewWindowHours;
  suijiDailyDigest?: {
    workDays: {
      date: string;
      count: number;
      coverage: "complete" | "partial" | "unknown";
    }[];
    browseDayCounts?: {
      provider: string;
      todayCount: number;
      avg7dCount: number;
      errorCount: number;
    }[];
  };
}
