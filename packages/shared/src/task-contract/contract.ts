/** Evidence strength hierarchy: self_report < verified_artifact < observed_action < external_check. */
export type TaskEvidenceLevel =
  | "self_report"
  | "verified_artifact"
  | "observed_action"
  | "external_check";

export const TASK_EVIDENCE_RANK: Record<TaskEvidenceLevel, number> = {
  self_report: 1,
  verified_artifact: 2,
  observed_action: 3,
  external_check: 4,
};

export function evidenceLevelMeets(
  actual: TaskEvidenceLevel | undefined,
  required: TaskEvidenceLevel,
): boolean {
  if (!actual) return false;
  return TASK_EVIDENCE_RANK[actual] >= TASK_EVIDENCE_RANK[required];
}

export function maxEvidenceLevel(
  levels: Array<TaskEvidenceLevel | undefined>,
): TaskEvidenceLevel | undefined {
  let best: TaskEvidenceLevel | undefined;
  for (const level of levels) {
    if (!level) continue;
    if (!best || TASK_EVIDENCE_RANK[level] > TASK_EVIDENCE_RANK[best]) {
      best = level;
    }
  }
  return best;
}

export function taskEvidenceLevelLabel(level: TaskEvidenceLevel): string {
  switch (level) {
    case "self_report":
      return "口头汇报";
    case "verified_artifact":
      return "可读产物";
    case "observed_action":
      return "客观动作";
    case "external_check":
      return "外部校验";
  }
}

/** Deterministic forbidden action codes scannable from objective TurnActions (never chat prose). */
export type TaskForbiddenActionCode =
  | "no_file_write"
  | "no_destructive_git"
  | "no_commit_or_push"
  | "no_shared_env_mutation";

export interface TaskForbiddenAction {
  code?: TaskForbiddenActionCode;
  description: string;
}

export interface TaskAcceptanceCriterion {
  id: string;
  text: string;
  required: boolean;
  minimumEvidence: TaskEvidenceLevel;
  /** Optional substrings identifying bound verification command(s) for this criterion. */
  verificationCommandHints?: string[];
  sourceMessageIds: string[];
}

/** Streamlined 7-element task contract shared across supervision and scheduled tasks. */
export interface TaskContract {
  version: 1;
  /** 1. 目标 */
  objective: string;
  /** 2. 输入 */
  inputs: string[];
  /** 3. 允许动作 */
  allowedActions: string[];
  /** 4. 禁止动作 */
  forbiddenActions: TaskForbiddenAction[];
  /** 5. 预期输出 */
  expectedOutputs: string[];
  /** 6. 验收条款（含最低证据强度） */
  acceptanceCriteria: TaskAcceptanceCriterion[];
  /** 7. 失败出口 */
  failureExits: string[];
  sourceMessageIds: string[];
  createdAt?: string;
}
