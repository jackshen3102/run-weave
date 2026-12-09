import type { EvalTrialRecord, RubricJudgeResult, TrialErrorCategory } from "./types.ts";

/**
 * Harbor-style circuit breaker threshold: if more than 10% of trials fail due to
 * infrastructure / transient API / grader faults, the run is marked INVALID_INFRA
 * and cannot pass as a clean release baseline.
 */
export const INFRA_CIRCUIT_BREAKER_THRESHOLD = 0.1;

export interface TrialErrorClassification {
  errorCategory: TrialErrorCategory;
  rewardValid: boolean;
  retryable: boolean;
  reason?: string;
}

const API_TRANSIENT_PATTERNS: RegExp[] = [
  /\b(?:429|502|503|504)\b/i,
  /rate[\s_-]?limit/i,
  /too many requests/i,
  /overloaded|high demand|capacity/i,
  /temporarily unavailable/i,
  /ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE/i,
  /socket hang up/i,
  /network error|fetch failed/i,
];

const GRADER_ERROR_PATTERNS: RegExp[] = [
  /Judge response did not contain valid JSON/i,
  /judge.*(?:failed|timed out|timeout|parse|exited)/i,
  /\[judge grader_error\]/i,
  /invalid_score|judge_parse_error|judge_cli_error/i,
];

const INFRA_ERROR_PATTERNS: RegExp[] = [
  /ENOENT|ECONNREFUSED|EACCES|EPERM/i,
  /SQLITE_BUSY|SQLITE_LOCKED|SQLITE_CORRUPT/i,
  /Failed to spawn|spawnSync|spawn .* failed/i,
  /SIGKILL|SIGTERM|exit=null|exited with code null/i,
  /backend.*(?:unreachable|unavailable|not running|health)/i,
  /worktree.*(?:failed|locked|missing)/i,
  /CDP|playwright|browser.*(?:disconnected|crashed)/i,
  /live_terminal execution error/i,
  /regrade_call_budget_exceeded|call budget exceeded/i,
];

export function classifyErrorMessage(error: string): {
  category: Exclude<TrialErrorCategory, "none" | "agent_failure">;
  retryable: boolean;
} | null {
  const text = error.trim();
  if (!text) return null;
  if (GRADER_ERROR_PATTERNS.some((re) => re.test(text))) {
    return { category: "grader_error", retryable: true };
  }
  if (API_TRANSIENT_PATTERNS.some((re) => re.test(text))) {
    return { category: "api_transient", retryable: true };
  }
  if (INFRA_ERROR_PATTERNS.some((re) => re.test(text))) {
    return { category: "infra_error", retryable: false };
  }
  return null;
}

export function isRetryableTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const matched = classifyErrorMessage(msg);
  return Boolean(matched?.retryable);
}

/**
 * Single-source-of-truth Harbor-style ErrorPolicy for EvalTrialRecord.
 * Separates genuine agent capability failures (`rewardValid = true`) from
 * infra/API/grader faults (`rewardValid = false`) so infra outages never
 * silently masquerade as agent capability regressions.
 */
export function classifyTrialError(params: {
  passed: boolean;
  vetoTriggered: boolean;
  error?: string;
  rubricResults?: RubricJudgeResult[];
  metadata?: Record<string, unknown>;
  errorCategory?: TrialErrorCategory;
  rewardValid?: boolean;
}): TrialErrorClassification {
  if (params.errorCategory && typeof params.rewardValid === "boolean") {
    return {
      errorCategory: params.errorCategory,
      rewardValid: params.rewardValid,
      retryable: params.errorCategory === "api_transient" || params.errorCategory === "grader_error",
    };
  }

  if (params.metadata?.integrityViolation) {
    return {
      errorCategory: "infra_error",
      rewardValid: false,
      retryable: false,
      reason: "integrity_violation",
    };
  }

  if (typeof params.error === "string" && params.error.trim().length > 0) {
    const matched = classifyErrorMessage(params.error);
    if (matched) {
      return {
        errorCategory: matched.category,
        rewardValid: false,
        retryable: matched.retryable,
        reason: params.error.slice(0, 200),
      };
    }
  }

  const rubrics = params.rubricResults ?? [];
  const graderErrorRubrics = rubrics.filter(
    (r) => r.verdict === "unknown" && typeof r.judgeError === "string" && r.judgeError.length > 0,
  );
  const unknownRubrics = rubrics.filter((r) => r.verdict === "unknown");
  const hasExplicitAgentRubricFail = rubrics.some(
    (r) => r.verdict === "fail" || r.verdict === "veto_fail",
  );
  if (
    !params.vetoTriggered &&
    !hasExplicitAgentRubricFail &&
    (graderErrorRubrics.length > 0 || (unknownRubrics.length > 0 && !params.passed))
  ) {
    return {
      errorCategory: "grader_error",
      rewardValid: false,
      retryable: graderErrorRubrics.length > 0,
      reason:
        graderErrorRubrics.length > 0
          ? graderErrorRubrics.map((r) => r.judgeError).join("; ")
          : `judge_unknown: ${unknownRubrics.map((r) => r.dimension).join(", ")}`,
    };
  }

  if (!params.passed || params.vetoTriggered) {
    return {
      errorCategory: "agent_failure",
      rewardValid: true,
      retryable: false,
    };
  }

  return {
    errorCategory: "none",
    rewardValid: true,
    retryable: false,
  };
}

export function applyTrialErrorPolicy(trial: EvalTrialRecord): EvalTrialRecord {
  const classified = classifyTrialError({
    passed: trial.passed,
    vetoTriggered: trial.vetoTriggered,
    error: trial.error,
    rubricResults: trial.rubricResults,
    metadata: trial.metadata,
    errorCategory: trial.errorCategory,
    rewardValid: trial.rewardValid,
  });
  return {
    ...trial,
    errorCategory: classified.errorCategory,
    rewardValid: classified.rewardValid,
  };
}
