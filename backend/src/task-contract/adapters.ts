import type {
  TaskContract,
  TaskEvidenceBundle,
  TaskEvidenceItem,
  TaskVerdict,
} from "@runweave/shared/task-contract";
import type { ConversationTurn } from "@runweave/shared/terminal/conversation";
import { buildTaskEvidenceBundle, aggregateWindowTurnActions } from "./evidence";

/**
 * Phase 2/3 adapter boundary for scheduled-tasks & quick-input (terminal and headless).
 */
export interface ScheduledTaskEvidenceAdapterInput {
  runId: string;
  prompt: string;
  finalReplyText: string;
  finalReplyId?: string;
  turns?: ConversationTurn[];
  provider?: string;
}

export function buildScheduledTaskEvidenceBundle(
  params: ScheduledTaskEvidenceAdapterInput,
): TaskEvidenceBundle {
  const replyId = params.finalReplyId ?? `scheduled-reply:${params.runId}`;
  const currentReply = {
    id: replyId,
    role: "assistant" as const,
    text: params.finalReplyText,
    rawTurnId: replyId,
    phase: "final" as const,
  };
  if (params.turns && params.turns.length > 0) {
    const { actions, windowTurnCount } = aggregateWindowTurnActions(params.turns);
    return buildTaskEvidenceBundle({
      currentReply,
      turnActions: actions,
      turnActionsAvailable: true,
      windowTurnCount,
      provider: params.provider,
    });
  }
  return buildTaskEvidenceBundle({
    currentReply,
    turnActionsAvailable: false,
    provider: params.provider,
  });
}

/**
 * Phase 2/3 adapter boundary for terminal/tasks receipts (editedFiles + verifyCommands exitCode).
 */
export interface TerminalTaskReceiptEvidenceInput {
  taskId: string;
  editedFiles: string[];
  commands: Array<{ command: string; exitCode: number | null; failedExcerpt?: string }>;
  summaryText: string;
}

export function buildTerminalTaskReceiptEvidence(
  receipt: TerminalTaskReceiptEvidenceInput,
): TaskEvidenceBundle {
  return buildTaskEvidenceBundle({
    currentReply: {
      id: `terminal-task:${receipt.taskId}`,
      role: "assistant",
      text: receipt.summaryText,
      rawTurnId: receipt.taskId,
      phase: "final",
    },
    turnActions: {
      editedFiles: receipt.editedFiles,
      commands: receipt.commands,
    },
    turnActionsAvailable: true,
    windowTurnCount: 1,
    provider: "terminal-task",
  });
}

/**
 * Reserved external_check adapter interface for terminal/code-review (deferred from Phase 1
 * because production audit showed only 1/85 reviews had coverageComplete=true & hasFindings=false).
 */
export interface CodeReviewExternalCheckInput {
  reviewId: string;
  coverageComplete: boolean;
  hasFindings: boolean;
  summary: string;
}

export function toCodeReviewExternalCheckEvidence(
  review: CodeReviewExternalCheckInput,
): TaskEvidenceItem {
  return {
    id: `ext:code-review:${review.reviewId}`,
    kind: "external_check",
    level: "external_check",
    available: review.coverageComplete,
    availabilityReason: review.coverageComplete ? "available" : "unavailable",
    summary: `CodeReview ${review.reviewId}: coverageComplete=${review.coverageComplete}, hasFindings=${review.hasFindings} — ${review.summary.slice(0, 140)}`,
  };
}

export interface TaskContractConsumerAdapter<TInput, TDecision> {
  readonly domain: "task-supervision" | "scheduled-tasks" | "terminal-tasks" | "code-review";
  buildContract(input: TInput): TaskContract;
  collectEvidence(input: TInput): Promise<TaskEvidenceBundle>;
  mapVerdict(verdict: TaskVerdict, input: TInput): TDecision;
}
