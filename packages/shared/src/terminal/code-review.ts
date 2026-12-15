import type { HandoffPlanFileCandidate } from "./context-handoff.js";
import type { TerminalPreviewChangeFile, TerminalPreviewChangeKind, TerminalPreviewContentSide } from "./preview.js";

/** Maximum rounds with a saved report allowed per open case for automatic CLI re-review loops. */
export const CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS = 3;
/** Maximum total attempts (including timed-out/failed runs without a report) allowed per open case for automatic CLI loops. */
export const CODE_REVIEW_AUTO_MAX_TOTAL_ATTEMPTS = 5;
/** Maximum Markdown plan files allowed in a single independent plan review run. */
export const PLAN_REVIEW_MAX_FILES = 5;

export type CodeReviewKind = "code" | "plan";
export type CodeReviewScope = "code" | "code_and_goals" | "plan" | "plan_and_goals";
export type CodeReviewSnapshotChangeKind = TerminalPreviewChangeKind | "plan";

export type CodeReviewPhase = "preparing" | "starting" | "reviewing" | "completed" | "blocked" | "failed" | "cancelled";
export type CodeReviewBlockKind = "quality_gate" | "runtime_fault" | "human_handoff";
export type CodeReviewDeliveryState = "not_ready" | "skipped" | "pending" | "writing" | "written" | "target_changed" | "unavailable" | "unknown";
export type CodeReviewCaseStatus = "open" | "passed" | "closed";
export type CodeReviewGateErrorCode =
  | "review_from_subtask_forbidden"
  | "active_child_tasks";
export type CodeReviewErrorCode =
  | CodeReviewGateErrorCode
  | "request_conflict"
  | "target_changed"
  | "workspace_unavailable"
  | "review_source_unavailable"
  | "profile_not_found"
  | "provider_unavailable"
  | "heterogeneous_source_unsupported"
  | "review_in_progress"
  | "review_round_limit_reached"
  | "delivery_pending"
  | "no_changes"
  | "no_reviewable_changes"
  | "restart_requires_human"
  | "reviewer_unavailable"
  | "reviewer_launch_failed"
  | "review_timeout"
  | "human_control"
  | "dispatch_unknown"
  | "final_unavailable"
  | "review_goal_failed"
  | "review_incomplete"
  | "review_stale"
  | "invalid_plan_files"
  | (string & {});
export interface CodeReviewExpectedTarget {
  projectId: string;
  threadId: string | null;
  provider: string | null;
}
export interface CreateCodeReviewRequest {
  requestId: string;
  /** Defaults to "code" when omitted. */
  kind?: CodeReviewKind;
  /** Workspace-relative Markdown plan file paths when kind === "plan". */
  planFilePaths?: string[];
  /** Optional originating panel ID from Web UI for binding delivery target safety. */
  panelId?: string | null;
  /** CLI completion delivery. An omitted locator requires an unambiguous source. */
  replyTo?: { panelId?: string; tmuxPaneId?: string };
  profileId?: string;
  provider?: "codex" | "agy";
  heterogeneous?: boolean;
}
export interface PlanReviewCandidatesResponse {
  projectId: string;
  rootPath: string;
  candidates: HandoffPlanFileCandidate[];
}
export interface CodeReviewSnapshotSide extends TerminalPreviewContentSide {
  /** Null means unavailable, never an invented empty file. */
  content: string | null;
  stamp: string;
}
export interface CodeReviewSnapshotEntry extends TerminalPreviewChangeFile {
  changeKind: CodeReviewSnapshotChangeKind;
  old: CodeReviewSnapshotSide;
  new: CodeReviewSnapshotSide;
  omission: string | null;
}
export interface CodeReviewSnapshot {
  schemaVersion: 1;
  /** Absent in historical snapshots (defaults to "code"). */
  kind?: CodeReviewKind;
  snapshotId: string;
  head: string | null;
  rootPath: string;
  fingerprint: string;
  capturedAt: string;
  entries: CodeReviewSnapshotEntry[];
  omissions: string[];
}
export interface CodeReviewFinding {
  severity: "P0" | "P1" | "P2" | "P3";
  title: string;
  path: string;
  changeKind: CodeReviewSnapshotChangeKind;
  side: "old" | "new";
  lineStart: number;
  lineEnd: number;
  impact: string;
  basis: "static" | "runtime";
  evidenceRefs: string[];
}
export interface CodeReviewCheck {
  description: string;
  status: "passed" | "failed" | "not_run";
  environment: string;
  observedResult: string;
  evidenceRefs: string[];
  /** Runtime checks require the before and after fingerprint of this range. */
  beforeFingerprint: string | null;
  afterFingerprint: string | null;
}
export interface CodeReviewArtifact {
  artifactId: string;
  /** Relative to this run's output directory. */
  path: string;
  mimeType: "text/plain" | "application/json" | "image/png" | "image/jpeg";
}
/** Private eval snapshot. Older captures may only contain a complete small text file. */
export interface CapturedReviewArtifact extends CodeReviewArtifact {
  sizeBytes: number;
  contentBase64?: string;
  textPreview?: string;
}
export interface CodeReviewReport {
  /** Absent in historical reports. Coverage applies only to this declared scope. */
  scope?: CodeReviewScope;
  schemaVersion: 1;
  reviewId: string;
  snapshotId: string;
  fingerprint: string;
  summary: string;
  findings: CodeReviewFinding[];
  checks: CodeReviewCheck[];
  reviewedChanges: Array<{ path: string; changeKind: CodeReviewSnapshotChangeKind }>;
  limitations: string[];
  coverageComplete: boolean;
  cleanup: string;
  artifacts: CodeReviewArtifact[];
}
export interface CodeReviewRun {
  /** Absent in historical runs (defaults to "code"). */
  kind?: CodeReviewKind;
  /** Canonical workspace-relative Markdown paths frozen for plan review runs. */
  planFilePaths?: string[];
  /** Source conversation thread ID active when this review was created (`null` when no thread was active). */
  sourceThreadId?: string | null;
  scope?: CodeReviewScope;
  resultDelivery?: "source_conversation";
  reviewId: string;
  trajectoryId?: string;
  parentSpanId?: string;
  /** One case can contain multiple immutable snapshot/report rounds. */
  caseId: string;
  caseStatus: CodeReviewCaseStatus;
  round: number;
  /** Number of rounds in this case that produced a saved report. */
  caseReportedRounds?: number;
  /** True when the case has reached the automatic CLI re-review limit. */
  autoRoundLimitReached?: boolean;
  requestId: string;
  projectId: string;
  phase: CodeReviewPhase;
  blockKind?: CodeReviewBlockKind;
  createdAt: string;
  updatedAt: string;
  reviewerTerminalId: string | null;
  reviewerPanelId: string | null;
  reviewerProvider?: "codex" | "agy";
  reviewerProfileId?: string | null;
  reviewerSelectionNote?: string | null;
  reportId: string | null;
  stale: boolean;
  delivery: CodeReviewDeliveryState;
  error: { code: CodeReviewErrorCode; message: string } | null;
  deliveryError: string | null;
  summary: string | null;
  findingCount: number | null;
}
export interface CodeReviewPage { runs: CodeReviewRun[]; before: string | null; target: { panelId: string | null; expectedTarget: CodeReviewExpectedTarget } | null }
export interface CodeReviewDetail {
  run: CodeReviewRun;
  snapshot: Omit<CodeReviewSnapshot, "entries"> & { entries: Array<Omit<CodeReviewSnapshotEntry, "old" | "new">> } | null;
  report: CodeReviewReport | null;
}

const QUALITY_GATE_ERROR_CODES = new Set<string>([
  "review_goal_failed",
  "review_incomplete",
  "no_changes",
  "no_reviewable_changes",
  "review_stale",
]);

const HUMAN_HANDOFF_ERROR_CODES = new Set<string>([
  "human_control",
  "restart_requires_human",
]);

/**
 * Pure classification of why a CodeReviewRun was blocked, failed, or invalidated.
 * Covers current runs, post-review stale plans, and legacy records without persisted `blockKind`.
 */
export function deriveCodeReviewBlockKind(
  run: Pick<CodeReviewRun, "phase" | "error">,
): CodeReviewBlockKind | undefined {
  const code = run.error?.code;
  if (run.phase === "completed") {
    return code === "review_stale" ? "quality_gate" : undefined;
  }
  if (run.phase === "blocked") {
    if (code && QUALITY_GATE_ERROR_CODES.has(code)) return "quality_gate";
    if (code && HUMAN_HANDOFF_ERROR_CODES.has(code)) return "human_handoff";
    return "runtime_fault";
  }
  if (run.phase === "failed") {
    return "runtime_fault";
  }
  return undefined;
}

export function matchesCodeReviewSourceThread(
  run: Pick<CodeReviewRun, "sourceThreadId">,
  currentThreadId: string | null | undefined,
): boolean {
  return (run.sourceThreadId ?? null) === (currentThreadId ?? null);
}
