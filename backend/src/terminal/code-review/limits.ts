import {
  CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS,
  CODE_REVIEW_AUTO_MAX_TOTAL_ATTEMPTS,
  type CodeReviewRun,
} from "@runweave/shared/terminal/code-review";

type ReviewBudgetRecord = { run: CodeReviewRun };

export interface CodeReviewCaseBudget {
  reportedRounds: number;
  totalAttempts: number;
  reportedLimitReached: boolean;
  attemptLimitReached: boolean;
  autoLimitReached: boolean;
}

export function summarizeCaseReviewBudget(
  records: Iterable<ReviewBudgetRecord>,
  caseId: string,
): CodeReviewCaseBudget {
  let reportedRounds = 0;
  let totalAttempts = 0;
  for (const record of records) {
    if (record.run.caseId !== caseId) continue;
    totalAttempts += 1;
    if (record.run.reportId !== null) {
      reportedRounds += 1;
    }
  }
  const reportedLimitReached =
    reportedRounds >= CODE_REVIEW_AUTO_MAX_REPORTED_ROUNDS;
  const attemptLimitReached =
    totalAttempts >= CODE_REVIEW_AUTO_MAX_TOTAL_ATTEMPTS;
  return {
    reportedRounds,
    totalAttempts,
    reportedLimitReached,
    attemptLimitReached,
    autoLimitReached: reportedLimitReached || attemptLimitReached,
  };
}

export function syncCaseReviewBudgetFields(
  records: Iterable<ReviewBudgetRecord>,
  caseId: string,
): CodeReviewCaseBudget {
  const caseRecords: ReviewBudgetRecord[] = [];
  for (const record of records) {
    if (record.run.caseId === caseId) {
      caseRecords.push(record);
    }
  }
  const budget = summarizeCaseReviewBudget(caseRecords, caseId);
  for (const record of caseRecords) {
    record.run.caseReportedRounds = budget.reportedRounds;
    record.run.autoRoundLimitReached = budget.autoLimitReached;
  }
  return budget;
}
