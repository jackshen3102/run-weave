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

export interface DailyOverviewResponse {
  protocolVersion: 1;
  generatedAt: string;
  windowHours: DailyOverviewWindowHours;
  filteredNormalCounts: {
    succeededTaskCount: number;
    totalEnabledTaskCount: number;
    closedOrObservingQualityCount: number;
  };
  aiAnalysis: DailyAiAnalysisSnapshot;
  abnormalTasks: DailyAbnormalTaskItem[];
  qualityAnomalies: {
    storageFull: boolean;
    openIssues: DailyOpenQualityIssue[];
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
