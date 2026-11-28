/** Independent message side chat. Never carried over the terminal byte stream. */
export type SideChatStatus = "creating" | "active" | "ending" | "ended" | "unavailable";
export type SideChatTurnState = "accepted" | "running" | "stopping" | "completed" | "stopped" | "failed" | "unknown";
export type SideChatSourceProvider = "codex" | "agy" | "claude" | "pi" | "traex";
export type SideChatExecutorMode = "native_fork" | "portable_snapshot";
export type SideChatExecutorProvider = "codex" | "agy";

export interface SideChatSourceRef {
  terminalSessionId: string;
  panelId: string;
  expectedPrimaryThreadId: string;
  lastCompletedTurnId: string;
  sourceProvider?: SideChatSourceProvider;
}
export interface SideChatSourceSnapshot extends SideChatSourceRef {
  turnNumber?: number;
  model: string;
  cwd: string;
  preview: Array<{ role: "user" | "assistant"; text: string }>;
  permissions: string;
  sourceProvider?: SideChatSourceProvider;
  executorMode?: SideChatExecutorMode;
  executorProvider?: SideChatExecutorProvider;
  syncedCompletedTurnCount?: number;
  syncedRevision?: string;
}
export interface SideChat {
  id: string;
  source: SideChatSourceSnapshot;
  status: SideChatStatus;
  version: number;
  createdAt: string;
  endedAt: string | null;
}
export interface SideChatTurn {
  id: string;
  sideChatId: string;
  clientOperationId: string;
  state: SideChatTurnState;
  acceptedAt: string;
  finishedAt: string | null;
  errorCode: string | null;
}
export interface SideChatMessage {
  id: string;
  sideChatId: string;
  sequence: number;
  turnId: string;
  turnState?: SideChatTurnState;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
}
export interface SideChatMessagePage {
  messages: SideChatMessage[];
  beforeSequence: number | null;
}
export interface SideChatSnapshot extends SideChatMessagePage {
  sideChat: SideChat;
  currentTurn: SideChatTurn | null;
  readAt: string;
  sourceStatus: "running" | "idle" | "unavailable" | "unknown";
  sourceNewTurnsAvailable?: number;
  sourceHasInProgressDelta?: boolean;
  hasPendingContextDelta?: boolean;
}
export interface SideChatExecutorOption {
  provider: SideChatExecutorProvider;
  available: boolean;
  reason: string | null;
  defaultModel: string | null;
  models: Array<{ id: string; label: string }>;
}
export interface SideChatCapabilities {
  supported: boolean;
  reason: string | null;
  source: SideChatSourceRef | null;
  activeSideChatId: string | null;
  executors?: SideChatExecutorOption[];
  recommendedExecutor?: {
    provider: SideChatExecutorProvider;
    model: string | null;
    mode: SideChatExecutorMode;
  } | null;
}
export interface SideChatOperation {
  operationId: string;
  sideChatId: string;
  kind: "create" | "turn" | "stop" | "end" | "sync" | "inject";
  state: "accepted" | "completed" | "unknown";
  turnId: string | null;
  version: number;
}
export interface CreateSideChatRequest {
  operationId: string;
  source: SideChatSourceRef;
  executorProvider?: SideChatExecutorProvider;
  model?: string;
}
export interface SideChatWriteRequest { operationId: string; expectedVersion: number }
export interface SendSideChatRequest extends SideChatWriteRequest { text: string }
export type SyncSideChatContextRequest = SideChatWriteRequest;
export interface InjectSideChatToTerminalRequest {
  operationId: string;
  messageId: string;
  mode: "send_when_idle";
  prefixText?: string;
}
export interface SideChatWriteResponse { operation: SideChatOperation; version: number; turnId: string | null }
export interface CreateSideChatResponse extends SideChatWriteResponse { sideChat: SideChat }
export interface SyncSideChatContextResponse extends SideChatWriteResponse {
  addedCompletedTurns: number;
  includedInProgress: boolean;
  hasMoreCompletedTurns?: boolean;
  syncedCompletedTurnCount: number;
}
export interface InjectSideChatToTerminalResponse {
  operationId: string;
  delivered: boolean;
  terminalSessionId: string;
  panelId: string | null;
}
export const SIDE_CHAT_TEXT_MAX_BYTES = 65_536;
export const SIDE_CHAT_BUSY_STATES: readonly SideChatTurnState[] = ["accepted", "running", "stopping", "unknown"];
