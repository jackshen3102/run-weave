import type { TerminalAgentKind } from "./runtime/state";

/**
 * Safe single-attachment inline envelope (768 KiB, comfortably under the 1 MiB text-attachment cap).
 * Dialogs up to this size are embedded 100% verbatim with zero truncation; larger dialogs keep
 * 100% of user requirement turns anchored inline and archive the complete verbatim transcript on disk.
 */
export const HANDOFF_ATTACHMENT_SAFE_BYTES = 768 * 1024;
export const HANDOFF_PROMPT_BYTES = 32_768;
export const HANDOFF_MAX_PLAN_FILES = 10;
export const HANDOFF_PLACEMENTS = ["new_terminal", "in_place"] as const;
export type HandoffPlacement = (typeof HANDOFF_PLACEMENTS)[number];
export const HANDOFF_CONTEXT_SCOPES = [
  "full_conversation",
  "plan_focused",
] as const;
export type HandoffContextScope = (typeof HANDOFF_CONTEXT_SCOPES)[number];
export const HANDOFF_TARGET_AGENTS = [
  "codex",
  "claude",
  "pi",
  "traex",
  "agy",
] as const;
export type HandoffTargetAgent = (typeof HANDOFF_TARGET_AGENTS)[number];

export interface HandoffPlanFileCandidate {
  relativePath: string;
  absolutePath: string;
  sizeBytes: number;
  source: "mentioned" | "recent_plan";
}

export interface HandoffCoverage {
  totalMessages: number;
  includedMessages: number;
  omittedMessages: number;
  includedTurns: number;
  omittedTurns: number;
  partialTurns: number;
  handoffBytes: number;
  budgetBytes: number;
  /** True when zero turns/messages were omitted or complete verbatim transcript is archived on disk. */
  lossless?: boolean;
  /** Optional path to complete verbatim transcript archive on disk for >768 KiB dialogs. */
  fullHistoryPath?: string | null;
}

export interface HandoffProjection {
  revision: string;
  document: string;
  coverage: HandoffCoverage;
  /**
   * Complete 100% verbatim Markdown transcript when `document` was compacted for inline delivery
   * and no `fullHistoryPath` archive has been written yet. Consumed by Backend to persist the
   * zero-loss disk archive (`fullHistoryPath`) even when App Server returns `turns: []`.
   */
  verbatimDocument?: string;
}

export interface TerminalContextHandoffPreview extends HandoffCoverage {
  sourceTerminalId: string;
  sourcePanelId: string;
  sourceProvider: TerminalAgentKind;
  sourceThreadId: string;
  sourceRevision: string;
  sourceProjectId: string;
  targetProjects: { projectId: string; name: string }[];
  canNativeCodexFork: boolean;
  canInPlaceHandoff: boolean;
  inPlaceUnavailableReason: string | null;
  detectedPlanFiles: HandoffPlanFileCandidate[];
}

export interface HandoffPostReviewOptions {
  enabled: boolean;
  profileId?: string;
}

export interface CreateTerminalContextHandoffRequest {
  operationId: string;
  panelId: string;
  expectedThreadId: string;
  expectedSourceRevision: string;
  targetAgent: HandoffTargetAgent;
  targetProjectId: string;
  mode: "native_fork" | "portable_handoff";
  placement?: HandoffPlacement;
  contextScope?: HandoffContextScope;
  planFilePaths?: string[];
  prompt: string;
  submitPrompt: boolean;
  postReview?: HandoffPostReviewOptions;
}

export interface CreateTerminalContextHandoffResponse {
  terminalSessionId: string;
  panelId: string;
  projectId: string;
  targetAgent: HandoffTargetAgent;
  mode: CreateTerminalContextHandoffRequest["mode"];
  placement: HandoffPlacement;
  handoffFilePath: string | null;
  status: "starting" | "delivered";
}
