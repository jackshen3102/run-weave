import type { TaskEvidenceLevel } from "./contract.js";

export type TaskEvidenceKind =
  | "assistant_reply"
  | "runtime_error"
  | "deliverable_snapshot"
  | "observed_file_edit"
  | "observed_command"
  | "external_check";

export type TaskEvidenceAvailability =
  | "available"
  | "missing"
  | "unavailable"
  | "too_large"
  | "outside_project";

export interface TaskEvidenceItem {
  id: string;
  kind: TaskEvidenceKind;
  level: TaskEvidenceLevel;
  available: boolean;
  availabilityReason?: TaskEvidenceAvailability;
  summary: string;
  sourceMessageId?: string;
  filePath?: string;
  command?: string;
  exitCode?: number | null;
  failedExcerpt?: string;
  turnId?: string;
  /** Chronological sequence number within the task window for latest-command resolution. */
  sequence?: number;
  reference?: string;
  digest?: string;
}

/** Normalized evidence collected across the current task window (taskStart..currentReply). */
export interface TaskEvidenceBundle {
  version: 1;
  provider?: string;
  /** False when provider TurnActions could not be read (or historical/legacy replay). */
  turnActionsAvailable: boolean;
  /** True when an attempted runtime TurnActions fetch threw or returned unavailable. */
  collectionFailed?: boolean;
  windowTurnCount?: number;
  items: TaskEvidenceItem[];
  omittedDeliverablesCount: number;
  /** Number of observed actions omitted when exceeding per-window budget. */
  omittedActionsCount?: number;
  collectedAt: string;
}
