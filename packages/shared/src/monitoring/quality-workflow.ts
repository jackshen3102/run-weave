/** Versioned evidence contract. No free-form business payloads belong in events. */
export const QUALITY_LIMITS = { batchEvents: 64, batchBytes: 256 * 1024, queueEvents: 10_000, queueBytes: 2 * 1024 * 1024, retentionDays: 30, storageBytes: 100 * 1024 * 1024 } as const;
export const QUALITY_PERF_LIMITS = {
  batchRecords: 64,
  batchBytes: 128 * 1024,
  queueBytes: 512 * 1024,
  dailySourceSoftBytes: 256 * 1024,
  dailySourceHardBytes: 320 * 1024,
  minJankDurationMs: 150,
  storageBytes: 16 * 1024 * 1024,
  recordsBudgetBytes: 12 * 1024 * 1024,
  fingerprintsBudgetBytes: 4 * 1024 * 1024,
  fingerprintRetentionHours: 72,
  retentionDays: 30,
} as const;
export const QUALITY_PERF_KINDS = ["terminal_output_paint", "terminal_render_jank", "connection_recover_stages"] as const;
export const QUALITY_ACTIONS = ["terminal_send", "connection_recover", "backend_incident", "desktop_incident"] as const;
export const QUALITY_STAGES = ["started", "request_started", "response_received", "confirmed", "state_updated", "ui_updated", "rejected", "failed", "unknown", "cancelled"] as const;
export interface QualityEvent {
  seq: number; at: string; action: typeof QUALITY_ACTIONS[number]; stage: typeof QUALITY_STAGES[number];
  operationId: string; launchId: string; elapsedMs: number; appVersion: string; buildId: string;
  sourceRevision: string; sourceState: "clean" | "modified" | "unknown";
  terminalSessionId?: string; attemptId?: string; relatedOperationId?: string;
  failureCode?: string; status?: number; closeCode?: number;
}
export interface QualityRange { from: number; through: number; reason: "overflow" | "corruption" | "rejected" }
export interface QualityBatch {
  schemaVersion: 1; backendId: string; sourceId: string; streamId: string;
  client: "desktop" | "web" | "ios" | "backend"; uploadedAt: string;
  events: QualityEvent[]; droppedRanges: QualityRange[];
}
export interface QualityPerfRecordBase {
  seq: number;
  at: string;
  operationId: string;
  launchId: string;
  terminalSessionId?: string;
  appVersion: string;
  buildId: string;
  sourceRevision: string;
  sourceState: "clean" | "modified" | "unknown";
}
export interface QualityTerminalOutputPaintRecord extends QualityPerfRecordBase {
  kind: "terminal_output_paint";
  writeMs: number;
  paintMs: number;
}
export interface QualityTerminalRenderJankRecord extends QualityPerfRecordBase {
  kind: "terminal_render_jank";
  maxLongTaskMs: number;
  countInWindow: number;
}
export interface QualityConnectionRecoverStagesRecord extends QualityPerfRecordBase {
  kind: "connection_recover_stages";
  recoveryMode: "snapshot" | "resume" | "live_only";
  ticketMs?: number;
  wsHandshakeMs?: number;
  recoveryMs?: number;
}
export type QualityPerfRecord =
  | QualityTerminalOutputPaintRecord
  | QualityTerminalRenderJankRecord
  | QualityConnectionRecoverStagesRecord;
export type QualityPerfRecordInput =
  | Omit<QualityTerminalOutputPaintRecord, "seq">
  | Omit<QualityTerminalRenderJankRecord, "seq">
  | Omit<QualityConnectionRecoverStagesRecord, "seq">;
export interface QualityPerfBatch {
  schemaVersion: 1;
  backendId: string;
  sourceId: string;
  streamId: string;
  client: "desktop" | "web" | "ios";
  uploadedAt: string;
  records: QualityPerfRecord[];
  droppedRanges: QualityRange[];
}
export interface QualityReceipt { ackThrough: number; acceptedCount: number; duplicateCount: number; receivedAt: string }
export interface QualityCapabilities {
  enabled: boolean;
  schemaVersion: 1;
  backendId: string | null;
  limits: typeof QUALITY_LIMITS;
  perfTelemetry?: {
    enabled: boolean;
    schemaVersion: 1;
    limits: typeof QUALITY_PERF_LIMITS;
  };
}
export interface QualityEvidence extends QualityEvent {
  receiveId: number; receivedAt: string; backendId: string; sourceId: string; streamId: string;
  client: QualityBatch["client"]; projectId: string | null;
}
export interface QualityPage { schemaVersion: 1; epoch: string; events: QualityEvidence[]; nextCursor: string; hasMore: boolean; snapshotUpper: number }
/** Retained stages for exact operation identities, bounded by a persisted read checkpoint. */
export interface QualityContextRequest {
  schemaVersion: 1; backendId: string; readCursor: string;
  operations: Pick<QualityEvidence, "sourceId" | "launchId" | "action" | "operationId">[];
  after?: number; limit?: number;
}
export interface QualityContextPage {
  schemaVersion: 1; events: QualityEvidence[]; through: number; cleanedThrough: number; nextAfter: number | null;
}
export interface QualityCoverage {
  schemaVersion: 1; backendId: string; epoch: string; earliestReceiveId: number; latestReceiveId: number;
  cleanedThrough: number; earliestCursor: string; storageBytes: number; storageState: "available" | "storage_full";
  sources: { sourceId: string; streamId: string; client: QualityBatch["client"]; lastReceivedAt: string; ackThrough: number; droppedRanges: QualityRange[] }[];
  gaps: { kind: string; at: string; sourceId?: string }[];
  clientQueueState: "unknown"; offlineCoverage: "unknown";
  logSources: { kind: "backend" | "desktop"; state: "configured" | "unconfigured" }[];
}
export interface QualityIssue {
  issueId: string; groupKey: string; firstAt: string; lastAt: string;
  status: "open" | "observing" | "awaiting_confirmation" | "closed";
  attribution: "located" | "hypothesis"; summary: string; cause: string; supporting: string[];
  counterEvidence: string[]; gaps: string[]; impact: string; suggestion: string; nextAction: string;
  evidenceIds: number[]; fixVersion: string | null; nextReviewAt: string | null;
  verification: { at: string; version: string; result: string; evidenceIds: number[] }[];
}
export interface QualityLedger {
  schemaVersion: 1; revision: number; issues: QualityIssue[];
  readCursor: string | null; analysisCursor: string | null; pending: QualityEvidence[];
  lease: { runKey: string; expiresAt: string } | null; reports: { runKey: string; at: string; summary: string }[];
}
export interface QualityLatencyStageStats {
  count: number;
  p50Ms: number;
  p90Ms: number;
  maxMs: number;
}
export interface QualityRenderJankSummary {
  client: "desktop" | "web" | "ios";
  appVersion: string;
  buildId: string;
  sourceRevision: string;
  sourceState: "clean" | "modified" | "unknown";
  count24h: number;
  severe500Count24h: number;
  maxMs24h: number;
  firstAt: string;
  lastAt: string;
  samplePerfRecordIds: number[];
}
export interface QualityLatencyBucket {
  client: "desktop" | "web" | "ios";
  action: "terminal_send" | "connection_recover" | "terminal_output_paint";
  appVersion: string;
  buildId: string;
  sourceRevision: string;
  sourceState: "clean" | "modified" | "unknown";
  firstAt: string;
  lastAt: string;
  count: number;
  p50Ms: number;
  p90Ms: number;
  maxMs: number;
  sampleEvidenceIds: number[];
  samplePerfRecordIds?: number[];
  stages?: Record<string, QualityLatencyStageStats>;
}
export interface QualityLatencyBaselinesResponse {
  schemaVersion: 1;
  backendId: string;
  buckets: QualityLatencyBucket[];
  jankSummaries?: QualityRenderJankSummary[];
}
/** Checkpoint pages before analysis; one expiring writer lease protects daily runs. */
export interface QualityLedgerCommit {
  schemaVersion: 1; backendId: string; runKey: string; commitKey: string; expectedRevision: number;
  phase: "acquire" | "checkpoint" | "analysis" | "release" | "recovery" | "mark_fixed" | "confirm_close";
  confirmedIssueIds?: string[];
  /** Manual confirmation of a single open hypothesis, or a batch (1..20) of overdue observing issues without recurrence. */
  notReproduced?: { version: string; result: string };
  fixedIssueIds?: string[];
  fixVersion?: string;
  nextReviewAt?: string;
  readCursor?: string; analysisCursor?: string; pending?: QualityEvidence[]; issues?: QualityIssue[]; summary?: string;
}
export type QualityIssueHandoffTargetAgent = "codex" | "claude" | "pi" | "traex" | "agy";
export interface CreateQualityIssueHandoffRequest {
  operationId: string;
  targetProjectId: string;
  targetAgent: QualityIssueHandoffTargetAgent;
  prompt?: string;
  submitPrompt?: boolean;
  allowHypothesis?: boolean;
}
export interface CreateQualityIssueHandoffResponse {
  issueId: string;
  terminalSessionId: string;
  panelId: string;
  projectId: string;
  targetAgent: QualityIssueHandoffTargetAgent;
  handoffFilePath: string;
  includedEvidenceCount: number;
  expiredEvidenceCount: number;
  status: "delivered";
}
export function qualityCanonical(value: unknown): string {
  const sort = (item: unknown): unknown => Array.isArray(item) ? item.map(sort) : item && typeof item === "object"
    ? Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sort(v)])) : item;
  return JSON.stringify(sort(value));
}
