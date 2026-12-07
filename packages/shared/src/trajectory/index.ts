export type TrajectoryId = string;
export type TrajectorySpanId = string;

export const TRAJECTORY_ID_PREFIX = "traj_";
export const TRAJECTORY_SPAN_ID_PREFIX = "span_";
export const TRAJECTORY_DIGEST_DEFAULT_MAX_BYTES = 4096;

export function isTrajectoryId(value: string): boolean {
  return typeof value === "string" && value.startsWith(TRAJECTORY_ID_PREFIX) && value.length > TRAJECTORY_ID_PREFIX.length;
}

/**
 * Resolve the provider conversation/thread identity carried by an App Server event.
 * Prefer `payload.threadId`; fall back to `correlationId` only for legacy events
 * that did not store a trajectory id (`traj_...`) in `correlationId`.
 */
export function resolveAppServerEventThreadId(event: {
  payload?: unknown;
  correlationId?: string | null;
}): string | null {
  if (
    event.payload &&
    typeof event.payload === "object" &&
    !Array.isArray(event.payload)
  ) {
    const payloadThreadId = (event.payload as Record<string, unknown>).threadId;
    if (typeof payloadThreadId === "string" && payloadThreadId.trim()) {
      return payloadThreadId.trim();
    }
  }
  const correlationId = event.correlationId?.trim();
  if (correlationId && !isTrajectoryId(correlationId)) {
    return correlationId;
  }
  return null;
}

export type TrajectoryNodeKind =
  | "root_terminal"
  | "agent_turn"
  | "tool_exec"
  | "subtask"
  | "code_review"
  | "supervision"
  | "experience_inject"
  | "browser_nav"
  | "handoff";

export type TrajectorySourceAuthority =
  | "activity"
  | "terminal_task"
  | "code_review"
  | "supervision"
  | "experience"
  | "native_transcript";

export interface TrajectorySourcePointer {
  authority: TrajectorySourceAuthority;
  locator: string;
  digest?: string;
}

export type TrajectorySpanStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "blocked"
  | "cancelled"
  | "unknown";

export interface TrajectorySpanMetrics {
  toolCalls?: number;
  toolFailures?: number;
  round?: number;
}

export interface TrajectorySpanDetails {
  summary?: string;
  blocker?: string;
  editedFiles?: string[];
  command?: string;
  toolName?: string;
  exitCode?: number | null;
  findingCount?: number | null;
  reviewKind?: "code" | "plan";
  taskId?: string;
  reviewId?: string;
  experienceIds?: string[];
  originStartedAt?: string;
}

export interface TrajectorySpan {
  spanId: TrajectorySpanId;
  parentSpanId?: TrajectorySpanId;
  trajectoryId: TrajectoryId;
  kind: TrajectoryNodeKind;
  label: string;
  agent?: string;
  terminalSessionId?: string;
  threadId?: string;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  status: TrajectorySpanStatus;
  code?: string;
  metrics?: TrajectorySpanMetrics;
  details?: TrajectorySpanDetails;
  pointer: TrajectorySourcePointer;
}

export type TrajectorySourceName =
  | "activity"
  | "tasks"
  | "reviews"
  | "supervision"
  | "experience";

export type TrajectorySourceAvailability =
  | "available"
  | "partial"
  | "unavailable";

export interface TrajectoryTree {
  schemaVersion: 1;
  trajectoryId: TrajectoryId;
  rootTerminalSessionId: string;
  projectId?: string;
  repositoryId?: string;
  createdAt: string;
  updatedAt: string;
  spans: TrajectorySpan[];
  sourceStatus: Record<TrajectorySourceName, TrajectorySourceAvailability>;
}

export interface TrajectoryDigestVerificationCommand {
  command: string;
  exitCode: number | null;
  status: TrajectorySpanStatus;
  at?: string;
}

export interface TrajectoryDigestFailure {
  label: string;
  code?: string;
  terminalSessionId?: string;
  at?: string;
}

export interface TrajectoryDigestSubtask {
  taskId: string;
  terminalSessionId?: string | null;
  goal: string;
  status: TrajectorySpanStatus;
  summary?: string;
}

export interface TrajectoryDigestReview {
  reviewId: string;
  kind: "code" | "plan";
  round: number;
  status: TrajectorySpanStatus;
  findingCount?: number | null;
  summary?: string;
  blocker?: string;
}

export interface TrajectoryDigest {
  trajectoryId: TrajectoryId;
  rootTerminalSessionId: string;
  terminalCount: number;
  durationSec: number;
  editedFiles: string[];
  verificationCommands: TrajectoryDigestVerificationCommand[];
  recentFailures: TrajectoryDigestFailure[];
  subtasks: TrajectoryDigestSubtask[];
  reviews: TrajectoryDigestReview[];
  supervisionSummary?: string;
  injectedExperiences: string[];
  truncated: boolean;
  byteLength: number;
}

export interface AtifTrajectoryStep {
  step_id: number;
  span_id: TrajectorySpanId;
  parent_span_id?: TrajectorySpanId;
  kind: TrajectoryNodeKind;
  timestamp: string;
  ended_at?: string;
  duration_ms?: number;
  source: "user" | "agent" | "tool" | "system";
  agent?: string;
  terminal_session_id?: string;
  thread_id?: string;
  label: string;
  status: TrajectorySpanStatus;
  code?: string;
  metrics?: TrajectorySpanMetrics;
  raw_pointer: TrajectorySourcePointer;
}

export interface AtifTrajectoryExport {
  schema_version: "ATIF-v1.8-runweave-lite";
  session_id: string;
  trajectory_id: TrajectoryId;
  agent: {
    name: string;
    terminal_session_id: string;
    thread_id?: string;
  };
  steps: AtifTrajectoryStep[];
  subagent_trajectories: AtifTrajectoryExport[];
  final_metrics: {
    total_steps: number;
    total_spans: number;
    terminal_count: number;
    tool_calls: number;
    tool_failures: number;
    subtask_count: number;
    review_count: number;
    duration_ms: number;
  };
}
