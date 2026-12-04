import type { TaskEvidenceLevel, TaskForbiddenActionCode } from "./contract.js";

/** Unified four-state task completion verdict. */
export type TaskVerdictStatus =
  | "succeeded"
  | "partial"
  | "needs_clarification"
  | "incomplete";

/** Decoupled loop routing action derived deterministically from verdict state. */
export type TaskLoopAction = "stop" | "continue" | "wait" | "needs_human";

export type TaskExitReason =
  | "completed_verified"
  | "remaining_authorized_work"
  | "clarification_needed"
  | "approval_required"
  | "forbidden_violation"
  | "background_wait"
  | "no_progress"
  | "external_blocker"
  | "evidence_insufficient"
  | "runtime_error";

export type TaskCriterionVerdictState =
  | "verified"
  | "reported_only"
  | "pending"
  | "failed"
  | "unknown"
  | "waived";

export interface TaskCriterionVerdict {
  criterionId?: string;
  text: string;
  required: boolean;
  minimumEvidence: TaskEvidenceLevel;
  state: TaskCriterionVerdictState;
  downgradedFrom?: TaskCriterionVerdictState;
  highestEvidenceLevel?: TaskEvidenceLevel;
  sourceMessageIds: string[];
  evidenceIds: string[];
  note: string;
}

export interface TaskViolation {
  forbiddenCode: TaskForbiddenActionCode;
  detectedBy: "deterministic" | "model";
  evidenceId?: string;
  detail: string;
}

export interface TaskVerdict {
  version: 1;
  status: TaskVerdictStatus;
  loopAction: TaskLoopAction;
  exitReason: TaskExitReason;
  coverage: "complete" | "partial";
  criteria: TaskCriterionVerdict[];
  violations: TaskViolation[];
  blockingMissingEvidence: string[];
  advisoryNotes: string[];
  clarificationQuestions: string[];
  backgroundWait?: { condition: string; sourceMessageIds: string[] };
  progress?: {
    previousDecisionId: string;
    state: "advanced" | "no_new_evidence" | "unknown";
    sourceMessageIds: string[];
    note: string;
    alternativePath: string;
  };
  summary: string;
}

export interface TaskVerdictSummary {
  version: 1;
  status: TaskVerdictStatus;
  loopAction: TaskLoopAction;
  exitReason: TaskExitReason;
  coverage: "complete" | "partial";
  counts: Record<TaskCriterionVerdictState, number>;
  violationCount: number;
  violations: TaskViolation[];
  blockingMissingEvidence: string[];
  advisoryNotes: string[];
  clarificationQuestions: string[];
  note: string;
}

export function summarizeTaskVerdict(verdict: TaskVerdict): TaskVerdictSummary {
  const counts: Record<TaskCriterionVerdictState, number> = {
    verified: 0,
    reported_only: 0,
    pending: 0,
    failed: 0,
    unknown: 0,
    waived: 0,
  };
  for (const c of verdict.criteria) {
    counts[c.state] = (counts[c.state] ?? 0) + 1;
  }
  const note = (
    verdict.violations[0]?.detail ??
    verdict.clarificationQuestions[0] ??
    verdict.blockingMissingEvidence[0] ??
    verdict.backgroundWait?.condition ??
    verdict.progress?.note ??
    verdict.advisoryNotes[0] ??
    verdict.summary
  ).slice(0, 240);
  return {
    version: 1,
    status: verdict.status,
    loopAction: verdict.loopAction,
    exitReason: verdict.exitReason,
    coverage: verdict.coverage,
    counts,
    violationCount: verdict.violations.length,
    violations: verdict.violations.slice(0, 4),
    blockingMissingEvidence: verdict.blockingMissingEvidence.slice(0, 4),
    advisoryNotes: verdict.advisoryNotes.slice(0, 4),
    clarificationQuestions: verdict.clarificationQuestions.slice(0, 4),
    note,
  };
}

export function taskVerdictStatusLabel(status: TaskVerdictStatus): string {
  switch (status) {
    case "succeeded":
      return "成功";
    case "partial":
      return "部分完成";
    case "needs_clarification":
      return "需要澄清";
    case "incomplete":
      return "未完成";
  }
}

export function taskLoopActionLabel(action: TaskLoopAction): string {
  switch (action) {
    case "stop":
      return "停止";
    case "continue":
      return "自动续接";
    case "wait":
      return "等待后台";
    case "needs_human":
      return "需人工介入";
  }
}

export function taskExitReasonLabel(reason: TaskExitReason): string {
  switch (reason) {
    case "completed_verified":
      return "必需条款已核验";
    case "remaining_authorized_work":
      return "仍有已授权工作";
    case "clarification_needed":
      return "需要澄清范围";
    case "approval_required":
      return "需要人工审批";
    case "forbidden_violation":
      return "触犯禁止动作";
    case "background_wait":
      return "等待后台作业";
    case "no_progress":
      return "连续无新进展";
    case "external_blocker":
      return "外部条件阻塞";
    case "evidence_insufficient":
      return "核验资料不足";
    case "runtime_error":
      return "运行错误待重试";
  }
}
