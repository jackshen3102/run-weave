import type {
  ScheduledContinuationPolicy,
  ScheduledContinuation,
  ScheduledRunAttempt,
} from "./continuation";
import type {
  RuntimeStatusAttention,
  RuntimeStatusCapabilityId,
} from "../monitoring/runtime-status";
import type { RuntimeStatusTriageMode } from "../monitoring/runtime-status-triage";

export type ScheduledTaskProvider = "codex" | "trae" | "pi" | "agy";
export type ScheduledExecutionPolicy = "full-access";
export type ScheduledTaskOutcome = "succeeded" | "blocked" | "failed";

/** Weekdays use 0 = Sunday through 6 = Saturday. Interval supports 15–1440 minutes. All timestamps are UTC ISO strings. */
export type TaskSchedule =
  | { kind: "daily" | "weekdays"; timezone: string; localTime: string }
  | { kind: "weekly"; timezone: string; localTime: string; weekdays: number[] }
  | { kind: "once"; timezone: string; runAt: string }
  | { kind: "interval"; timezone: string; everyMinutes: number };

export type ScheduledMisfirePolicy =
  | { mode: "skip" }
  | { mode: "catch-up-latest"; maxDelaySeconds: number };

export type ScheduledFallbackPolicy =
  | { mode: "disabled" }
  | {
      mode: "custom";
      provider: ScheduledTaskProvider;
      model?: string;
      effort?: string;
    };

export interface ScheduledFallbackExecution {
  fromProvider: ScheduledTaskProvider;
  fromModel?: string;
  toProvider: ScheduledTaskProvider;
  toModel?: string;
  toEffort?: string;
  triggerCode: string;
  triggerReason: string;
  switchedAt: string;
}

export type ScheduledQuickInputBackgroundRuntime = "headless" | "terminal";

export interface ScheduledQuickInputOrigin {
  kind: "quick-input";
  quickInputId: string;
  projectId: string;
  projectName: string;
  worktreeName: string | null;
  /** Absent on legacy runs: defaults to "headless". */
  backgroundRuntime?: ScheduledQuickInputBackgroundRuntime;
}

export interface ScheduledRuntimeStatusTriageOrigin {
  kind: "runtime-status-triage";
  incidentId: string;
  itemId: string;
  sourceId: string;
  capabilityId: RuntimeStatusCapabilityId | (string & {});
  attention: Exclude<RuntimeStatusAttention, "none">;
  mode: RuntimeStatusTriageMode;
}

export type ScheduledTaskOrigin =
  | ScheduledQuickInputOrigin
  | ScheduledRuntimeStatusTriageOrigin;

export interface ScheduledTaskConfig {
  name: string;
  provider: ScheduledTaskProvider;
  prompt: string;
  model?: string;
  effort?: string;
  /** Optional compatibility field normalized to full-access. */
  executionPolicy?: ScheduledExecutionPolicy;
  /** Missing on older configurations: automatic continuation is off. */
  continuationPolicy?: ScheduledContinuationPolicy;
  /** Absent means global default heterogeneous fallback (agy <-> codex). */
  fallback?: ScheduledFallbackPolicy;
  schedule: TaskSchedule;
  misfirePolicy: ScheduledMisfirePolicy;
  /** Present only for internal tasks created from quick inputs or runtime status triage. */
  origin?: ScheduledTaskOrigin;
}

export interface ScheduledTask extends ScheduledTaskConfig {
  id: string;
  revision: number;
  enabled: boolean;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export type ScheduledRunStatus =
  | "queued"
  | "running"
  | "stopping"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "skipped";
export type AttachmentState = "creating" | "starting" | "ready" | "failed";
export interface ScheduledTerminalBinding {
  terminalSessionId: string;
  panelId: string;
  attachmentState: AttachmentState;
  error?: string;
}

export interface ScheduledExecutionLease {
  kind: "quick-input-terminal";
  survivesRestart: boolean;
  terminalSessionId: string;
  panelId: string;
  operationId: string;
  initialTurnCount: number;
  deadlineAt: number;
}

export type ScheduledExecutionContext =
  | { kind: "task-workspace"; cwd: string }
  | { kind: "project"; cwd: string; projectId: string }
  | { kind: "unavailable"; cwd: null; reason: "legacy-context-unavailable"; originalProjectId: string | null };

export interface ScheduledRun {
  id: string;
  revision?: number;
  resultRevision?: number;
  activeAttemptId?: string | null;
  /** Explicit reply queued by a user for the next attempt; cleared when it finishes. */
  continuationInput?: string;
  executionBudget?: { timeoutMs: number; maxOutputBytes: number };
  continuation?: ScheduledContinuation;
  /** Included on detail responses; older runs have no attempt history. */
  attempts?: ScheduledRunAttempt[];
  taskId: string;
  taskRevision: number;
  snapshot: ScheduledTaskConfig;
  trigger: "scheduled" | "manual";
  scheduledFor: string;
  /** Admission timing, separate from time spent waiting in the execution queue. */
  dispatch: {
    evaluatedAt: string;
    latenessMs: number;
    catchUp: boolean;
    coalescedFrom?: string;
  } | null;
  status: ScheduledRunStatus;
  startedAt: string | null;
  finishedAt: string | null;
  /** User moved this finished quick-input run out of the dashboard; outcome is unchanged. */
  archivedAt?: string;
  summary: string | null;
  /** Agent-reported business result; absent on legacy runs. */
  outcome?: ScheduledTaskOutcome;
  /** Recorded when primary provider hit an infrastructure/quota failure and switched to fallback. */
  fallbackExecution?: ScheduledFallbackExecution | null;
  error: { code: string; message: string } | null;
  artifacts: Array<{
    label: string;
    kind: "link" | "file" | "text";
    url?: string;
    text?: string;
    fileRef?: string;
  }>;
  outputCursor: string | null;
  executionContext: ScheduledExecutionContext;
  threadRef: {
    provider: ScheduledTaskProvider;
    threadId: string;
    sessionFile?: string;
  } | null;
  /** Backend confirms the execution owner has released this thread. */
  recoverable: boolean;
  /** Active execution lease persisted while a restart-aware provider owns the run. */
  executionLease?: ScheduledExecutionLease | null;
  terminalBinding: ScheduledTerminalBinding | null;
}

export interface ScheduledTaskSource {
  type: "scheduled-task";
  taskId: string;
  runId: string;
}
