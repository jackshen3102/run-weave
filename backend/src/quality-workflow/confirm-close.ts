import type { QualityLedger, QualityLedgerCommit } from "@runweave/shared/quality-workflow";

export interface QualityErrorCtor {
  new (status: number, code: string, details?: unknown): Error;
}

export function applyConfirmClose(
  ledger: QualityLedger,
  request: QualityLedgerCommit,
  now: string,
  QualityErrorClass: QualityErrorCtor,
): void {
  if (
    !request.confirmedIssueIds?.length ||
    request.confirmedIssueIds.length > 20 ||
    !request.summary ||
    request.pending ||
    request.issues ||
    request.readCursor ||
    request.analysisCursor
  ) {
    throw new QualityErrorClass(400, "invalid_confirmation");
  }
  if (new Set(request.confirmedIssueIds).size !== request.confirmedIssueIds.length) {
    throw new QualityErrorClass(400, "invalid_confirmation");
  }
  const targetIssues = request.confirmedIssueIds.map((id) => {
    const found = ledger.issues.find((item) => item.issueId === id);
    if (!found) throw new QualityErrorClass(409, "issue_not_ready_for_confirmation");
    return found;
  });

  if (!request.notReproduced) {
    // Path A: awaiting_confirmation issues with fixVersion & verification
    for (const issue of targetIssues) {
      if (issue.status !== "awaiting_confirmation" || !issue.fixVersion || !issue.verification.length) {
        throw new QualityErrorClass(409, "issue_not_ready_for_confirmation");
      }
    }
    for (const issue of targetIssues) {
      issue.status = "closed";
    }
    return;
  }

  const allObserving = targetIssues.every((issue) => issue.status === "observing");
  const allOpen = targetIssues.every((issue) => issue.status === "open");

  if (allObserving) {
    // Path C: batch (1..20) overdue observing issues closed without recurrence
    const nowMs = Date.parse(now);
    for (const issue of targetIssues) {
      const reviewMs = issue.nextReviewAt ? Date.parse(issue.nextReviewAt) : Number.NaN;
      if (!issue.nextReviewAt || !Number.isFinite(reviewMs) || reviewMs >= nowMs) {
        throw new QualityErrorClass(409, "issue_not_ready_for_confirmation");
      }
      if (issue.verification.length >= 100) {
        throw new QualityErrorClass(409, "issue_verification_full");
      }
    }
    for (const issue of targetIssues) {
      issue.verification.push({
        at: now,
        version: request.notReproduced.version,
        result: `超期观察无复发关闭。${request.notReproduced.result}`,
        evidenceIds: [],
      });
      issue.nextReviewAt = null;
      issue.status = "closed";
    }
    return;
  }

  if (allOpen) {
    // Path B: single open hypothesis issue closed as not reproduced
    if (targetIssues.length !== 1) throw new QualityErrorClass(400, "single_issue_verification_required");
    const issue = targetIssues[0]!;
    if (issue.attribution !== "hypothesis" || issue.fixVersion) {
      throw new QualityErrorClass(409, "issue_not_open_hypothesis");
    }
    if (issue.verification.length >= 100) {
      throw new QualityErrorClass(409, "issue_verification_full");
    }
    issue.verification.push({
      at: now,
      version: request.notReproduced.version,
      result: `未复现关闭。${request.notReproduced.result}`,
      evidenceIds: [],
    });
    issue.nextReviewAt = null;
    issue.status = "closed";
    return;
  }

  // Mixed statuses (e.g., open + observing) or unsupported status with notReproduced
  throw new QualityErrorClass(409, "issue_not_ready_for_confirmation");
}
