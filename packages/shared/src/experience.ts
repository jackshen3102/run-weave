/** Local, curated experience for ordinary agent sessions. No Team dependency. */
export type ExperienceKind = "bug_workaround" | "workflow" | "invariant";
export type ExperienceTier = "L0_hot" | "L1_verified" | "L1_probation_static";
export type ExperienceDismissReason =
  | "not_relevant"
  | "already_covered"
  | "premise_mismatch"
  | "wrong_root_cause"
  | "superseded_by_code";

export interface ExperienceCodeAnchor {
  paths: string[];
  symbols: string[];
  errorPhrases: string[];
}

export interface ExperienceEvidenceInput {
  path: string;
  startLine: number;
  endLine: number;
  note: string;
}
export interface ExperienceEvidence extends ExperienceEvidenceInput {
  sha256: string;
  /** Bounded, redacted excerpt retained independently of temporary source files. */
  archived?: { text: string; sha256: string };
}
export interface ExperienceDraft {
  id: string;
  title: string;
  /** Semantic trigger groups; matched via hybrid FTS5 + symptom coverage gate. */
  triggers: string[][];
  avoid: string[];
  actions: string[];
  verification: string[];
  applicability: string;
  expiresAt: string;
  state: "active" | "retired" | "needs_revalidation";
  evidence: ExperienceEvidenceInput[];
  /** Optional navigation hints only; never read or hashed to determine availability. */
  codePaths?: string[];
  kind?: ExperienceKind;
  errorPatterns?: string[];
  checkBeforeApply?: string;
  anchors?: ExperienceCodeAnchor;
  verifiedAtCommit?: string;
  verifiedAt?: string;
  previousRevision?: string;
  supersededBy?: string;
  resolvedByCommit?: string;
  revalidationReason?: string;
}
export interface ExperienceRecord extends Omit<ExperienceDraft, "evidence"> {
  repositoryId: string;
  namespace: string;
  revision: string;
  updatedAt: string;
  evidence: ExperienceEvidence[];
  sourceJobId?: string;
}
export interface ExperienceView {
  record: ExperienceRecord;
  available: boolean;
  invalidReasons: string[];
}
export interface ExperienceSearchResult {
  lookupId: string;
  repositoryId: string;
  namespace: string;
  matches: Array<
    ExperienceView & {
      matchedTerms: string[];
      tier?: ExperienceTier;
      redirectedFrom?: string;
    }
  >;
  excluded: Array<{ id: string; reasons: string[] }>;
}
export interface ExperienceDiagnostics {
  repositoryId: string;
  namespace: string;
  /** Saved observations, not a success rate or proof of benefit. */
  lookups: {
    total: number;
    withMatches: number;
    withFeedback: number;
    recent: Array<{
      query: string;
      at: string;
      matches: Array<{ id: string; revision: string }>;
      excluded: Array<{ id: string; reasons: string[] }>;
    }>;
  };
  feedback: {
    used: number;
    dismissed: number;
    autoAttributed?: number;
    attribution: "agent_report" | "mixed";
  };
  records: Array<{
    id: string;
    revision: string;
    title: string;
    available: boolean;
    invalidReasons: string[];
    /** Counts include all historical revisions of this record. */
    returned: number;
    used: number;
    dismissed: number;
    tier?: ExperienceTier;
    /** Present only for a diagnostic query; never creates a lookup. */
    queryMatch?: {
      matchedTerms: string[];
      missingGroups: string[][];
      outcome: "returned" | "ranked_out" | "excluded" | "trigger_mismatch";
    };
  }>;
}

export interface ExperienceFeedbackInput {
  lookupId: string;
  id: string;
  revision: string;
  task: string;
  decision: "used" | "dismissed";
  dismissReason?: ExperienceDismissReason;
  reason: string;
  action: string;
  outcome: string;
  result?: "succeeded" | "failed" | "unknown";
  evidence: ExperienceEvidenceInput[];
}
export interface ExperienceFeedback extends Omit<
  ExperienceFeedbackInput,
  "evidence"
> {
  feedbackId: string;
  repositoryId: string;
  namespace: string;
  recordedAt: string;
  /** agent_report comes from explicit agent receipt; auto_trajectory comes from observed PostToolUse resolution/recurrence. */
  attribution: "agent_report" | "auto_trajectory";
  evidence: ExperienceEvidence[];
}

export interface ExperienceCandidate {
  candidateId: string;
  evidenceIds: string[];
  sourceJobId: string;
  record: ExperienceRecord;
  expectedRevision: string | null;
  status: "pending" | "promoted" | "rejected" | "retired";
  /** Manual retirement preserves the candidate, its review and evidence. */
  retirement?: {
    at: string;
    reason: string;
    previousStatus: "pending" | "promoted" | "rejected";
    expectedVersion: string;
  };
  review: {
    verdict: "supported" | "insufficient" | "contradicted";
    reason: string;
  } | null;
}

export interface ExperienceCandidateView {
  candidate: ExperienceCandidate;
  /** Content fingerprint including review and lifecycle; required for retirement. */
  version: string;
}
export interface RetireExperienceCandidateRequest {
  cwd: string;
  expectedVersion: string;
  reason: string;
}
export type ExperienceCatalogKind = "records" | "revisions" | "candidates" | "jobs";
export interface ExperienceCatalogPage {
  repositoryId: string;
  namespace: string;
  kind: ExperienceCatalogKind;
  sourceAvailable: boolean;
  storeAvailable: boolean;
  items: Array<ExperienceRecord | ExperienceCandidateView | ExperienceLearningJob>;
  nextCursor: string | null;
}

/** Maintenance receipts describe a review, not adoption, publication or task success. */
export interface ExperienceMaintenanceReview {
  requestId: string;
  repositoryId: string;
  namespace: string;
  policy: string;
  kind: ExperienceCatalogKind;
  itemId: string;
  version: string;
  decision: "reviewed" | "deferred";
  reason: string;
  blocker: string | null;
  reviewedAt: string;
}
export interface SaveExperienceMaintenanceReview {
  requestId: string;
  policy: string;
  kind: ExperienceCatalogKind;
  itemId: string;
  expectedVersion: string;
  expectedReviewId: string | null;
  decision: "reviewed" | "deferred";
  reason: string;
  blocker: string | null;
}
export interface ExperienceMaintenanceItem {
  itemId: string;
  /** Includes object content, source availability and observed evidence state. */
  version: string;
  evidenceIssues: string[];
  item: ExperienceCatalogPage["items"][number];
  review: ExperienceMaintenanceReview | null;
  state: "pending" | "reviewed" | "deferred";
}
export interface ExperienceMaintenancePage extends Omit<ExperienceCatalogPage, "items"> {
  policy: string;
  pendingOnly: boolean;
  items: ExperienceMaintenanceItem[];
  /** Counts cover scanned objects, including unchanged objects omitted by pendingOnly. */
  counts: { scanned: number; pending: number; reviewed: number; deferred: number };
  blockers: Array<{ key: string; count: number }>;
}

export interface ExperienceLearningJob {
  jobId: string;
  repositoryId: string;
  cwd: string;
  threadId: string;
  status: "queued" | "running" | "completed" | "skipped" | "failed";
  createdAt: string;
  updatedAt: string;
  attempts: number;
  reason: string | null;
  candidateId: string | null;
  /** Latest 8 failed provider calls, including calls repaired on the second attempt. */
  failureReceipts?: ExperienceLearningFailureReceipt[];
}

export interface ExperienceLearningFailureReceipt {
  receiptId: string;
  at: string;
  attempt: number;
  phase: "extraction" | "review" | "segment" | "reconciliation" | "revalidation";
  callAttempt: number;
  provider: string;
  /** null means provider default; it is not a verified actual model identity. */
  requestedModel: string | null;
  durationMs: number;
  maxWallTimeMs: number;
  maxOutputBytes: number;
  promptSha256: string;
  schemaSha256: string;
  kind:
    | "read_failed"
    | "empty"
    | "invalid_json"
    | "too_large"
    | "schema"
    | "provider";
  code: string;
  outputBytes: number | null;
  /** At most 2 KiB after redaction; never includes the input prompt or environment. */
  outputExcerpt: string;
  excerptTruncated: boolean;
  schemaIssueCodes?: string[];
}

export interface ExperienceLearningStatus {
  enabled: boolean;
  repositoryId: string;
  namespace: string;
  jobs: ExperienceLearningJob[];
  /** Absent on older Backends, whose status returned every full candidate. */
  candidateTotal?: number;
  candidatesTruncated?: boolean;
  /** Recent candidates only; archived evidence is read through candidate/catalog. */
  candidates: ExperienceCandidate[];
}
