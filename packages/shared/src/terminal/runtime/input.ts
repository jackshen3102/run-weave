import type { CodexInputContext } from "../codex-context";
import type { TerminalPanelRole } from "../panel";

export type TerminalInputMode =
  | "raw"
  | "line"
  | "codex_slash_command"
  | "prompt_paste"
  | "prompt_replace"
  | "tmux_exit_copy_mode";

export type TerminalPromptSubmitKey = "Enter" | "Tab" | "M-Enter" | "M-m";

export type TerminalQuickInputListKind = "recent" | "pinned" | "all";

export type TerminalQuickInputMode =
  | "line"
  | "codex_slash_command"
  | "prompt_paste";

export type TerminalQuickInputBackgroundRuntime = "headless" | "terminal";

export type TerminalQuickInputSource =
  | "web_terminal_quick_input"
  | "web_git_submit"
  | "web_browser_annotation"
  | "api_terminal_input"
  | "ios_quick_reply";

export interface TerminalQuickInputItem {
  id: string;
  title: string;
  data: string;
  mode: TerminalQuickInputMode;
  /** Absent on legacy records: defaults to "headless". */
  backgroundRuntime?: TerminalQuickInputBackgroundRuntime;
  projectId?: string | null;
  terminalSessionId?: string | null;
  cwd?: string | null;
  source: TerminalQuickInputSource;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
  hiddenAt?: string | null;
  useCount: number;
  manualOrder?: number;
  clientImportId?: string;
}

export interface ListTerminalQuickInputsResponse {
  items: TerminalQuickInputItem[];
  nextCursor?: string | null;
  orderVersion?: string;
}

export interface CreateTerminalQuickInputRequest {
  title: string;
  data: string;
  mode: TerminalQuickInputMode;
  backgroundRuntime?: TerminalQuickInputBackgroundRuntime;
  projectId?: string | null;
  terminalSessionId?: string | null;
  cwd?: string | null;
  source?: "ios_quick_reply";
  clientImportId?: string;
}

export interface UpdateTerminalQuickInputRequest {
  title?: string;
  pinned?: boolean;
  data?: string;
  mode?: TerminalQuickInputMode;
  backgroundRuntime?: TerminalQuickInputBackgroundRuntime;
  expectedUpdatedAt?: string;
}

export interface SendTerminalInputRequest {
  /** Leave tmux copy mode on the input pane before writing. Ignored for PTY sessions. */
  exitCopyMode?: boolean;
  codexInputContext?: CodexInputContext;
  textAttachmentIds?: string[];
  data: string;
  /** Reject handoff input when the Codex thread is no longer idle or has changed. */
  expectedThreadId?: string;
  mode?: TerminalInputMode;
  submit?: boolean;
  /**
   * Native key for prompt_replace with submit=true; defaults to Enter.
   * For AGY, omitting submitKey requests immediate insertion and "M-m" requests queueing,
   * mapped by Backend against AGY's effective queuedMessages setting.
   */
  submitKey?: TerminalPromptSubmitKey;
  operationId?: string;
  quickInputSource?: TerminalQuickInputSource;
  /** false skips quick-input history; omitted or true preserves existing recording. */
  recordQuickInput?: boolean;
  panelId?: string;
  panelAlias?: string;
  role?: TerminalPanelRole;
}

export interface SendTerminalInputResponse {
  operationId: string;
  terminalSessionId: string;
  inputAccepted: true;
  inputEnqueued: true;
  runtimeKind: "tmux" | "pty";
  acceptedAt: string;
}

export interface SendTerminalInterruptRequest {
  operationId?: string;
  panelId?: string;
  panelAlias?: string;
  role?: TerminalPanelRole;
}

export interface SendTerminalInterruptResponse extends SendTerminalInputResponse {
  interruptAccepted: true;
  interruptSequence: "escape";
}

export interface CreateTerminalClipboardImageRequest {
  mimeType: string;
  dataBase64: string;
  browserComment?: import("../../browser/annotation").TerminalBrowserAnnotationDraft;
}

export interface CreateTerminalClipboardImageResponse {
  fileName: string;
  filePath: string;
  /** Durable Markdown evidence with a relative screenshot link, when requested. */
  evidencePath?: string;
}

export const TERMINAL_CLIPBOARD_FILE_MAX_BYTES = 100 * 1024 * 1024;

export interface CreateTerminalClipboardFileRequest {
  fileName: string;
  dataBase64: string;
}

export interface CreateTerminalClipboardFileResponse {
  fileName: string;
  /** Absolute path on the receiving Backend's execution host. */
  filePath: string;
}

export { isTerminalAutoResponse, isTerminalQueryResponse } from "./responses";
