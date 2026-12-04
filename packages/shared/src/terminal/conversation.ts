import type { TerminalAgentKind } from "./runtime/state.js";
import type { AppServerAgentKind } from "../app-server/events.js";

export interface ConversationMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt?: string;
  rawTurnId?: string;
  phase?: "commentary" | "final";
}

export interface ConversationTurnCommandAction {
  /** Normalized single-line command text (truncated <= 240 chars). */
  command: string;
  /** Exit code when confirmed; null when unknown. */
  exitCode?: number | null;
  /** Trailing <= 512 bytes excerpt only when exitCode !== 0 or tool errored. */
  failedExcerpt?: string;
  /** Trailing <= 384 bytes stdout excerpt on exitCode === 0 so empty/skipped checks cannot hide behind exit 0. */
  outputExcerpt?: string;
}

export interface ConversationTurnActions {
  /** Edited/created/deleted file paths (prefer relative to cwd, deduped, <= 24). */
  editedFiles: string[];
  /** Inspected/searched file paths (deduped, <= 24, never file contents). */
  readFiles: string[];
  /** Command summaries executed in this turn (<= 12). */
  commands: ConversationTurnCommandAction[];
  /** Explicit runtime errors or interrupt notices (<= 4, <= 240 chars each). */
  errors?: string[];
  /** Count of additional actions omitted beyond per-turn caps. */
  omittedCount?: number;
}

export interface ConversationTurnMetrics {
  model?: string;
  elapsedMs?: number;
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
}

export interface ConversationSessionMetrics {
  model?: string;
  latestContextTokens?: number;
  contextWindowLimit?: number | null;
  cacheHitRatio?: number | null;
  totalOutputTokens?: number;
  lastTurnElapsedMs?: number;
}

export interface ConversationTurn {
  id: string;
  messages: ConversationMessage[];
  rawTurnId?: string;
  startedAt?: string;
  completedAt?: string;
  /** Populated only when caller requests includeActions=true. */
  actions?: ConversationTurnActions;
  /** Optional read-only per-turn token/timing metrics when natively recorded by the provider. */
  metrics?: ConversationTurnMetrics;
  /** True when the turn is still in progress (no final settled answer yet). */
  inProgress?: boolean;
}

export type ConversationAvailability =
  | "available"
  | "no_thread"
  | "provider_unsupported"
  | "source_missing";

export interface ConversationContent {
  availability: ConversationAvailability;
  readAt: string;
  partial: boolean;
  turns: ConversationTurn[];
  /** Optional read-only session-level token/context metrics when natively recorded by the provider. */
  sessionMetrics?: ConversationSessionMetrics;
  /** Optional portable projection, computed before the recent-message transport limit. */
  handoff?: import("./context-handoff.js").HandoffProjection;
}

export interface AppServerConversationResponse extends ConversationContent {
  threadId: string;
  provider: string;
}

/** Provider identity retained by the caller when the event projection is absent. */
export interface AppServerConversationQuery {
  provider?: AppServerAgentKind;
  handoffCwd?: string;
  includeActions?: boolean;
  metricsOnly?: boolean;
}

export interface ConversationTarget {
  terminalSessionId: string;
  panelId: string | null;
  threadId: string;
  provider: TerminalAgentKind;
}

export interface TerminalConversationResponse extends ConversationContent {
  target: ConversationTarget | null;
}

/** Bounded semantic projection for monitoring; never a replacement for the full conversation UI. */
export interface SupervisionConversationResponse extends AppServerConversationResponse {
  indexing: boolean;
  sourceVersion?: string;
  scannedBytes?: number;
  sourceBytes?: number;
  runtimeError?: { turnId?: string; code: string; message: string };
}
