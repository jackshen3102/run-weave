import type { AppServerThreadDetailTurn } from "../app-server/events.js";
import type { ConversationTurnCommandAction } from "./conversation.js";
import type { TerminalState } from "./runtime/state.js";

export const RUNWEAVE_TASK_RESULT_PREFIX = "[runweave-task-result:";
export const RUNWEAVE_TASK_SUPERVISION_PREFIX = "[runweave-task-supervision:";
export const RUNWEAVE_CODE_REVIEW_FEEDBACK_PREFIX = "[runweave-code-review-feedback:";

export function isRunweaveTaskResultPrompt(text: string): boolean {
  return text.trimStart().startsWith(RUNWEAVE_TASK_RESULT_PREFIX);
}

export function isRunweaveSystemUserPrompt(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    text.includes(RUNWEAVE_TASK_SUPERVISION_PREFIX) ||
    trimmed.startsWith(RUNWEAVE_CODE_REVIEW_FEEDBACK_PREFIX) ||
    trimmed.startsWith(RUNWEAVE_TASK_RESULT_PREFIX)
  );
}

export type TerminalTaskProvider = "codex" | "agy";

export interface TerminalTaskReplyLocator {
  panelId?: string;
  tmuxPaneId?: string;
}

export interface TerminalTaskSourceReplyTarget {
  panelId: string | null;
  threadId: string;
}

export type TaskSourceDeliveryState =
  | "not_ready"
  | "pending"
  | "writing"
  | "delivered"
  | "manual_only";

export type TaskSourceDeliveryManualReason =
  | "parent_had_input"
  | "parent_target_changed"
  | "parent_deleted"
  | "child_human_control"
  | "interrupted_or_closed"
  | "backend_restarted"
  | "delivery_unknown";

export type TerminalTaskDispatchStatus =
  | "queued"
  | "failed_before_send"
  | "delivery_unknown"
  | "written"
  | "received";

export type TaskDispatchReceiptOutcome =
  | "completed"
  | "turn_failed"
  | "startup_failed"
  | "dispatch_failed"
  | "execution_failed";

export interface TaskDispatchReceiptSummary {
  outcome: TaskDispatchReceiptOutcome;
  error?: { code: string; message: string } | null;
  git: {
    branch: string | null;
    headCommit: string | null;
    workspaceDirtyFilesCount: number;
  };
  actions: {
    editedFiles: string[];
    commands: ConversationTurnCommandAction[];
  };
  /** Explicit provenance for observed actions; prevents unreadable App Server history from masquerading as zero edits. */
  actionsStatus?: "available" | "actions_unavailable";
  needsDecision: boolean;
  finalSummary: string | null;
  receiptPath: string;
  completedAt: string;
}

export interface TaskDispatchSourceDelivery {
  state: TaskSourceDeliveryState;
  manualReason?: TaskSourceDeliveryManualReason | null;
  attemptedAt?: string | null;
  deliveredAt?: string | null;
  receipt?: TaskDispatchReceiptSummary | null;
}

export interface InitialTerminalTaskDispatch {
  dispatchId: string;
  text: string;
  verifyCommands?: string[];
}

export interface ListTerminalTasksQuery {
  sourceTerminalSessionId?: string;
  deliverToSource?: boolean;
}

export interface ActiveSubtaskSummary {
  taskId: string;
  terminalSessionId: string | null;
  phase: TerminalTask["phase"];
  control: TerminalTask["control"];
  goal: string;
  createdAt: string;
}

export type TerminalTaskErrorCode =
  | "subtask_nested_forbidden"
  | "max_active_subtasks_exceeded"
  | "terminal_unavailable"
  | "target_changed"
  | "human_control"
  | "revision_conflict"
  | "task_not_found"
  | "task_conflict"
  | "dispatch_conflict"
  | "agent_not_idle"
  | "agent_not_ready"
  | "agent_busy"
  | "delivery_unresolved"
  | "draft_confirmation_required"
  | "review_conflict"
  | "result_not_settled"
  | "evidence_required"
  | "turn_not_running"
  | "cursor_missing"
  | "profile_not_found"
  | "service_closed"
  | "dispatch_not_found"
  | "already_delivered"
  | "delivery_in_progress"
  | "receipt_not_ready"
  | "parent_unavailable"
  | "parent_busy"
  | "duplicate_delivery_confirmation_required"
  | "receipt_not_found"
  | "delivery_failed"
  | "child_subtasks_changed"
  | (string & {});

/** Backend-scoped caller key. It is not a Dots internal task ID. */
export interface CreateTerminalTaskRequest {
  taskId: string;
  projectId: string;
  cwd: string;
  goal: string;
  sourceTerminalSessionId?: string;
  provider?: TerminalTaskProvider;
  profileId?: string;
  model?: string;
  reasoningEffort?: string;
  deliverToSource?: boolean;
  replyTo?: TerminalTaskReplyLocator;
  initialDispatch?: InitialTerminalTaskDispatch;
}

export interface TerminalTaskDispatch {
  dispatchId: string;
  text: string;
  wireText: string;
  delivery: "when_idle" | "queue";
  status: TerminalTaskDispatchStatus;
  sentAt: string | null;
  createdAt?: string;
  turnId: string | null;
  turnStatus: AppServerThreadDetailTurn["status"] | null;
  verifyCommands?: string[];
  briefPath?: string;
  sourceDelivery?: TaskDispatchSourceDelivery;
  error?: string;
}

export interface TerminalTaskReview {
  reviewId: string;
  dispatchId: string;
  outcome: "accepted" | "changes_requested" | "blocked";
  summary: string;
  evidence: string[];
  createdAt: string;
}

export interface TerminalTask {
  taskId: string;
  projectId: string;
  cwd: string;
  goal: string;
  sourceTerminalSessionId?: string;
  trajectoryId?: string;
  parentSpanId?: string;
  deliverToSource?: boolean;
  sourceReplyTarget?: TerminalTaskSourceReplyTarget | null;
  idleRecycleAt?: string | null;
  terminalSessionId: string | null;
  /** Populated by live list projections to indicate whether terminalSessionId still exists and is running. */
  terminalSessionAlive?: boolean;
  panelId: string | null;
  provider: TerminalTaskProvider;
  profileId?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  threadId: string | null;
  launchOperationId: string | null;
  phase: "creating" | "created" | "starting" | "ready" | "unavailable";
  control: "supervisor" | "human";
  controlReason: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  dispatches: TerminalTaskDispatch[];
  reviews: TerminalTaskReview[];
  interruptRequestedAt?: string;
  error?: string;
}

export interface StartTerminalTaskRequest {
  expectedRevision: number;
  commandLine?: string;
}

export interface SendTerminalTaskRequest {
  expectedRevision: number;
  dispatchId: string;
  text: string;
  /** Running TUI input is queued; this does not promise strict turn/steer. */
  delivery: "when_idle" | "queue";
  verifyCommands?: string[];
  replyTo?: TerminalTaskReplyLocator;
}

export interface ControlTerminalTaskRequest {
  expectedRevision: number;
  control: "supervisor" | "human";
  /** Caller has finished or cleared any unsent TUI draft. Not an automatic probe. */
  draftCleared?: boolean;
}

export interface ReviewTerminalTaskRequest extends Omit<TerminalTaskReview, "createdAt"> {
  expectedRevision: number;
}

export interface InterruptTerminalTaskRequest {
  expectedRevision: number;
  /** TUI Escape cannot atomically target a Codex turn. */
  scope: "terminal";
}

export interface TerminalTaskObservation {
  task: TerminalTask;
  terminalUrl: string | null;
  terminalState: TerminalState | null;
  availability: "available" | "starting" | "source_unavailable" | "target_changed" | "terminal_unavailable";
  readAt: string;
  /** Snapshot digest; can be used for bounded waiting, not as an event log cursor. */
  cursor: string;
  turns: AppServerThreadDetailTurn[];
  partial: boolean;
  error?: string;
}

export interface TaskDispatchReceiptDetail {
  taskId: string;
  dispatchId: string;
  provider: TerminalTaskProvider;
  goal: string;
  cwd: string;
  sourceTerminalSessionId: string | null;
  terminalSessionId: string | null;
  turnId: string | null;
  briefPath: string | null;
  gitNote: string;
  summary: TaskDispatchReceiptSummary;
  actionsDigest: string;
  readFiles: string[];
  finalReply: string | null;
  deliveryText: string;
}

export interface DeliverTaskDispatchNowRequest {
  confirmPotentialDuplicate?: boolean;
  replyTo?: TerminalTaskReplyLocator;
}

export interface DeliverTaskDispatchNowResponse {
  task: TerminalTask;
  dispatch: TerminalTaskDispatch;
}

export interface ExpectedChildSubtaskSnapshot {
  taskId: string;
  terminalSessionId: string;
  control: "supervisor" | "human";
}

export interface CloseTerminalSessionChildSummary extends ExpectedChildSubtaskSnapshot {
  goal: string;
  phase: TerminalTask["phase"];
}

export interface CloseTerminalSessionRequest {
  childSubtasks: "close" | "unbind";
  expectedChildren: ExpectedChildSubtaskSnapshot[];
}

export interface CloseTerminalSessionResponse {
  closedSessionIds: string[];
  unboundTaskIds: string[];
}
