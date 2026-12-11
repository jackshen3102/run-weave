import type { AgyAgentContext } from "@runweave/shared/terminal/agy-agent";
import type { ClaudeAgentContext } from "@runweave/shared/terminal/claude-agent";
import type { PtyHostBinding } from "@runweave/shared/terminal/pty-host";
import type { FeishuNotificationState } from "../completion/feishu-state";
import type { PiAgentContext } from "@runweave/shared/terminal/pi-agent";
import type {
  TerminalLastThreadStatus,
  TerminalSessionSource,
} from "@runweave/shared/terminal/session";
import type { TerminalState } from "@runweave/shared/terminal/state";
import type { TerminalAgentKind } from "@runweave/shared/terminal/state";
import type { TerminalCompletionEvent } from "@runweave/shared/terminal/completion";

/** Backend projection; text is null when history has no completed reply yet. */
export interface TerminalReplySnapshot {
  threadId: string;
  provider: TerminalAgentKind;
  text: string | null;
  completionRevision: number;
  needsRefresh?: boolean;
}

export interface PersistedTerminalProjectRecord {
  id: string;
  name: string;
  path?: string | null;
  mainBranch?: string | null;
  createdAt: string;
  isDefault: boolean;
  order?: number;
  pinnedChildProjectIds?: string[];
}

/** Confirmed Browser owner; live bindings and access tickets remain ephemeral. */
export interface TerminalBrowserBindingOwner {
  desktopId: string;
  hostId: string;
  ownerSessionId: string;
  ownerKeyHash?: string;
}

export interface PersistedTerminalSessionRecord {
  browserBinding?: TerminalBrowserBindingOwner;
  feishuNotificationState?: FeishuNotificationState;
  source?: TerminalSessionSource;
  pinnedAt?: string | null;
  doneAt?: string | null;
  id: string;
  projectId: string;
  trajectoryId?: string;
  parentTrajectorySpanId?: string;
  trajectoryThreadId?: string;
  trajectoryStartedAt?: string;
  trajectoryHistoryByThread?: Record<string, string>;
  alias?: string | null;
  threadId?: string;
  threadProvider?: TerminalAgentKind;
  agy?: AgyAgentContext;
  claude?: ClaudeAgentContext;
  pi?: PiAgentContext;
  preview?: string;
  latestReply?: TerminalReplySnapshot;
  lastThreadId?: string;
  lastThreadProvider?: TerminalAgentKind;
  lastThreadStatus?: TerminalLastThreadStatus;
  lastThreadUpdatedAt?: string;
  command: string;
  args: string[];
  cwd: string;
  activeCommand: string | null;
  scrollback: string;
  status: "running" | "exited";
  createdAt: string;
  lastActivityAt?: string;
  exitCode?: number;
  ptyHost?: PtyHostBinding;
  runtimeKind?: TerminalRuntimeKind;
  tmuxSessionName?: string;
  tmuxSocketPath?: string;
  tmuxUnavailableReason?: string;
  recoverable?: boolean;
  terminalState?: TerminalState;
  completionRevision?: number;
  acknowledgedCompletionRevision?: number;
  panelSplitEnabled?: boolean;
  order?: number;
}

export interface PersistedTerminalPanelRecord {
  id: string;
  terminalSessionId: string;
  alias?: string | null;
  role?: string | null;
  threadId?: string;
  threadProvider?: TerminalAgentKind;
  agy?: AgyAgentContext;
  claude?: ClaudeAgentContext;
  pi?: PiAgentContext;
  piLastCompletionKey?: string;
  preview?: string;
  latestReply?: TerminalReplySnapshot;
  lastThreadId?: string;
  lastThreadProvider?: TerminalAgentKind;
  lastThreadStatus?: TerminalLastThreadStatus;
  lastThreadUpdatedAt?: string;
  cwd: string;
  activeCommand: string | null;
  terminalState?: TerminalState;
  status: "running" | "exited";
  createdAt: string;
  lastActivityAt: string;
  exitCode?: number;
  runtimeKind: "tmux";
  tmuxPaneId: string;
}

export interface PersistedTerminalPanelWorkspaceRecord {
  terminalSessionId: string;
  activePanelId: string;
  panelIds: string[];
  renderMode: "tmux-native";
  tmuxWindowLayout?: string;
}

export interface PersistedRecentAgentActivityRecord {
  terminalSessionId: string;
  panelId: string | null;
  command: string;
  source: TerminalCompletionEvent["source"];
  operationId: string | null;
  phase: "starting" | "active" | "grace";
  observedAt: number;
  clearedAt: number | null;
}

export type PersistedTerminalSessionMetadataRecord = Omit<
  PersistedTerminalSessionRecord,
  "scrollback"
>;

export type TerminalRuntimeKind = "pty" | "tmux";

export interface TerminalRuntimeMetadata {
  ptyHost?: PtyHostBinding;
  runtimeKind: TerminalRuntimeKind;
  tmuxSessionName?: string;
  tmuxSocketPath?: string;
  tmuxUnavailableReason?: string;
  recoverable?: boolean;
}

export interface UpdateTerminalSessionExitParams {
  terminalSessionId: string;
  status: "exited";
  lastActivityAt?: string;
  exitCode?: number;
}

export interface UpdateTerminalSessionStatusParams {
  terminalSessionId: string;
  status: "running" | "exited";
  lastActivityAt?: string;
  exitCode?: number;
}

export interface UpdateTerminalSessionScrollbackParams {
  terminalSessionId: string;
  scrollback: string;
}

export interface AppendTerminalSessionScrollbackParams {
  terminalSessionId: string;
  chunk: string;
}

export interface UpdateTerminalSessionMetadataParams {
  terminalSessionId: string;
  cwd: string;
  activeCommand: string | null;
  lastActivityAt?: string;
}

export interface UpdateTerminalSessionActivityParams {
  terminalSessionId: string;
  lastActivityAt: string;
}

export interface UpdateTerminalSessionLaunchParams {
  terminalSessionId: string;
  command: string;
  args: string[];
}

export interface UpdateTerminalSessionAliasParams {
  terminalSessionId: string;
  alias: string | null;
}

export interface UpdateTerminalSessionThreadIdParams {
  agy?: AgyAgentContext;
  claude?: ClaudeAgentContext;
  pi?: PiAgentContext;
  terminalSessionId: string;
  threadId: string | null;
  provider: TerminalAgentKind | null;
}

export interface UpdateTerminalSessionPreviewParams {
  terminalSessionId: string;
  preview: string | null;
}

export interface UpdateTerminalSessionLastThreadParams {
  terminalSessionId: string;
  threadId: string;
  provider: TerminalAgentKind;
  status: TerminalLastThreadStatus;
  updatedAt: string;
}

export interface UpdateTerminalSessionRuntimeMetadataParams extends TerminalRuntimeMetadata {
  terminalSessionId: string;
}

export interface UpdateTerminalSessionTerminalStateParams {
  terminalSessionId: string;
  terminalState: TerminalState;
}

export interface UpdateTerminalSessionCompletionParams {
  terminalSessionId: string;
  completionRevision: number;
  acknowledgedCompletionRevision: number;
}

export interface UpdateTerminalPanelThreadIdParams {
  panelId: string;
  threadId: string | null;
  provider: TerminalAgentKind | null;
}

export interface UpdateTerminalPanelPreviewParams {
  panelId: string;
  preview: string | null;
}

export interface UpdateTerminalPanelLastThreadParams {
  panelId: string;
  threadId: string;
  provider: TerminalAgentKind;
  status: TerminalLastThreadStatus;
  updatedAt: string;
}

export interface UpdateTerminalPanelTerminalStateParams {
  panelId: string;
  terminalState: TerminalState;
}

export interface UpdateTerminalSessionPanelSplitEnabledParams {
  terminalSessionId: string;
  panelSplitEnabled: boolean;
}

export interface UpsertTerminalPanelParams {
  panel: PersistedTerminalPanelRecord;
}

export interface UpdateTerminalPanelWorkspaceParams {
  workspace: PersistedTerminalPanelWorkspaceRecord;
}

export interface UpdateTerminalPanelStatusParams {
  panelId: string;
  status: "running" | "exited";
  lastActivityAt?: string;
  exitCode?: number;
}

export interface UpdateTerminalProjectParams {
  mainBranch?: string | null;
  projectId: string;
  name?: string;
  path?: string | null;
  pinnedChildProjectIds?: string[];
}

export interface TerminalSessionStore {
  updateSessionBrowserBinding(terminalSessionId: string, owner: TerminalBrowserBindingOwner): Promise<void>;
  /** Atomically move and append to the target project's session order. */
  moveSession(terminalSessionId: string, projectId: string, orderedIds: string[]): Promise<void>;
  updateLatestReply(
    terminalSessionId: string,
    panelId: string | null,
    reply: TerminalReplySnapshot,
  ): Promise<void>;
  initialize(): Promise<void>;
  dispose(): Promise<void>;
  listProjects(): Promise<PersistedTerminalProjectRecord[]>;
  getProject(projectId: string): Promise<PersistedTerminalProjectRecord | null>;
  insertProject(project: PersistedTerminalProjectRecord): Promise<void>;
  updateProject(params: UpdateTerminalProjectParams): Promise<void>;
  deleteProject(projectId: string): Promise<void>;
  setDefaultProject(projectId: string): Promise<void>;
  listSessions(): Promise<PersistedTerminalSessionRecord[]>;
  listSessionMetadata(): Promise<PersistedTerminalSessionMetadataRecord[]>;
  getSession(
    terminalSessionId: string,
  ): Promise<PersistedTerminalSessionRecord | null>;
  listPanels(): Promise<PersistedTerminalPanelRecord[]>;
  listPanelWorkspaces(): Promise<PersistedTerminalPanelWorkspaceRecord[]>;
  listRecentAgentActivities(): Promise<
    PersistedRecentAgentActivityRecord[]
  >;
  upsertRecentAgentActivity(
    activity: PersistedRecentAgentActivityRecord,
  ): Promise<void>;
  deleteRecentAgentActivity(
    terminalSessionId: string,
    panelId: string | null,
  ): Promise<void>;
  deleteRecentAgentActivitiesForSession(
    terminalSessionId: string,
  ): Promise<void>;
  upsertPanel(params: UpsertTerminalPanelParams): Promise<void>;
  updatePanelThreadId(params: UpdateTerminalPanelThreadIdParams): Promise<void>;
  updatePanelPreview(params: UpdateTerminalPanelPreviewParams): Promise<void>;
  updatePanelLastThread(
    params: UpdateTerminalPanelLastThreadParams,
  ): Promise<void>;
  clearPanelConversation(panelId: string): Promise<void>;
  updatePanelTerminalState(
    params: UpdateTerminalPanelTerminalStateParams,
  ): Promise<void>;
  updatePanelStatus(params: UpdateTerminalPanelStatusParams): Promise<void>;
  updatePanelWorkspace(
    params: UpdateTerminalPanelWorkspaceParams,
  ): Promise<void>;
  deletePanelsForSession(terminalSessionId: string): Promise<void>;
  readSessionScrollback(terminalSessionId: string): Promise<string>;
  readSessionLiveScrollback(terminalSessionId: string): Promise<string>;
  insertSession(session: PersistedTerminalSessionRecord): Promise<void>;
  updateSessionMetadata(
    params: UpdateTerminalSessionMetadataParams,
  ): Promise<void>;
  updateSessionActivity(
    params: UpdateTerminalSessionActivityParams,
  ): Promise<void>;
  updateSessionsActivity?(
    updates: UpdateTerminalSessionActivityParams[],
  ): Promise<void>;
  updateSessionLaunch(params: UpdateTerminalSessionLaunchParams): Promise<void>;
  updateSessionAlias(params: UpdateTerminalSessionAliasParams): Promise<void>;
  updateSessionTrajectory?(
    terminalSessionId: string,
    trajectoryId: string,
    parentTrajectorySpanId?: string,
    meta?: {
      trajectoryThreadId?: string | null;
      trajectoryStartedAt?: string | null;
      trajectoryHistoryByThread?: Record<string, string>;
      clearParentTrajectorySpanId?: boolean;
    },
  ): Promise<void>;
  clearSessionSource(terminalSessionId: string): Promise<void>;
  setSessionPinned(terminalSessionId: string, pinned: boolean): Promise<string | null>;
  setSessionDone(terminalSessionId: string, doneAt: string | null): Promise<string | null>;
  updateSessionThreadId(
    params: UpdateTerminalSessionThreadIdParams,
  ): Promise<void>;
  updateSessionPreview(
    params: UpdateTerminalSessionPreviewParams,
  ): Promise<void>;
  updateSessionLastThread(
    params: UpdateTerminalSessionLastThreadParams,
  ): Promise<void>;
  clearSessionConversation(terminalSessionId: string): Promise<void>;
  updateSessionRuntimeMetadata(
    params: UpdateTerminalSessionRuntimeMetadataParams,
  ): Promise<void>;
  updateSessionTerminalState(
    params: UpdateTerminalSessionTerminalStateParams,
  ): Promise<void>;
  updateFeishuNotificationState(id: string, state: FeishuNotificationState): Promise<void>;
  updateSessionCompletion(
    params: UpdateTerminalSessionCompletionParams,
  ): Promise<void>;
  updateSessionPanelSplitEnabled(
    params: UpdateTerminalSessionPanelSplitEnabledParams,
  ): Promise<void>;
  updateSessionScrollback(
    params: UpdateTerminalSessionScrollbackParams,
  ): Promise<void>;
  appendSessionScrollback(
    params: AppendTerminalSessionScrollbackParams,
  ): Promise<void>;
  updateSessionStatus(params: UpdateTerminalSessionStatusParams): Promise<void>;
  updateSessionExit(params: UpdateTerminalSessionExitParams): Promise<void>;
  reorderProjects(orderedIds: string[]): Promise<void>;
  reorderSessions(projectId: string, orderedIds: string[]): Promise<void>;
  deleteSession(terminalSessionId: string): Promise<void>;
}
