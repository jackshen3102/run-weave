import type { AgyAgentContext } from "@runweave/shared/terminal/agy-agent";
import type { ClaudeAgentContext } from "@runweave/shared/terminal/claude-agent";
import type { PtyHostBinding } from "@runweave/shared/terminal/pty-host";
import type { CodexConversationContext } from "@runweave/shared/terminal/codex-context";
import type { FeishuNotificationState } from "../completion/feishu-state";
import type { PiAgentContext } from "@runweave/shared/terminal/pi-agent";
import type {
  TerminalLastThreadStatus,
  TerminalSessionSource,
} from "@runweave/shared/terminal/session";
import type { TerminalReplySnapshot } from "../store/store";
import type { TerminalState } from "@runweave/shared/terminal/state";
import type { TerminalProgramStatus } from "@runweave/shared/terminal/program-status";
import type { TerminalAgentKind } from "@runweave/shared/terminal/state";
import type { TerminalProjectContextListItem } from "@runweave/shared/terminal/project-context";
import type {
  PersistedTerminalProjectRecord,
  PersistedTerminalPanelRecord,
  PersistedTerminalPanelWorkspaceRecord,
  PersistedTerminalSessionMetadataRecord,
  PersistedTerminalSessionRecord,
  TerminalBrowserBindingOwner,
  TerminalRuntimeKind,
} from "../store/store";
import {
  createScrollbackBuffer,
  readScrollbackBuffer,
  type ScrollbackBuffer,
} from "../scrollback/scrollback-buffer";

export interface TerminalProjectRecord {
  id: string;
  name: string;
  path: string | null;
  mainBranch?: string | null;
  createdAt: Date;
  isDefault: boolean;
  order?: number;
  pinnedChildProjectIds: string[];
}

export interface TerminalProjectContextRecord
  extends TerminalProjectRecord,
    TerminalProjectContextListItem {}

interface CodexNativeTurn {
  threadId: string;
  turnId: string;
}

export interface TerminalSessionRecord {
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
  trajectoryStartedAt?: Date;
  trajectoryHistoryByThread?: Record<string, string>;
  /** Ephemeral in-memory marker set by in-place handoff so the next new thread inherits the current trajectory. */
  inheritTrajectoryOnNextThread?: boolean;
  alias: string | null;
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
  lastThreadUpdatedAt?: Date;
  command: string;
  args: string[];
  cwd: string;
  activeCommand: string | null;
  scrollback: string;
  status: "running" | "exited";
  createdAt: Date;
  lastActivityAt: Date;
  exitCode?: number;
  order?: number;
  ptyHost?: PtyHostBinding;
  runtimeKind: TerminalRuntimeKind;
  tmuxSessionName?: string;
  tmuxSocketPath?: string;
  tmuxUnavailableReason?: string;
  recoverable?: boolean;
  terminalState?: TerminalState;
  oscProgramStatus?: TerminalProgramStatus;
  codexNativeTurn?: CodexNativeTurn;
  completionRevision: number;
  acknowledgedCompletionRevision: number;
  panelSplitEnabled: boolean;
  /** Ephemeral in-memory operationId from the most recent client terminal input (short TTL). */
  lastInputOperation?: { operationId: string; recordedAt: number };
  /** Panel-scoped ephemeral input operations keyed by panelId ("" for default/PTY). */
  lastInputOperationsByPanel?: Map<string, { operationId: string; recordedAt: number }>;
}

export interface TerminalPanelRecord {
  /** undefined: official CLI; null: managed CLI context not yet available. */
  codexContext?: CodexConversationContext | null;
  id: string;
  terminalSessionId: string;
  alias: string | null;
  role: string | null;
  threadId?: string;
  threadProvider?: TerminalAgentKind;
  agy?: AgyAgentContext;
  pendingAgyQuestion?: {
    observedAt: number;
    processGeneration: string;
    conversationId: string;
    eventId: string;
  };
  claude?: ClaudeAgentContext;
  pendingPermissionRequest?: {
    hookTimestamp: number;
    processGeneration: string;
    sessionId: string;
  };
  pi?: PiAgentContext;
  piLastCompletionKey?: string;
  preview?: string;
  latestReply?: TerminalReplySnapshot;
  lastThreadId?: string;
  lastThreadProvider?: TerminalAgentKind;
  lastThreadStatus?: TerminalLastThreadStatus;
  lastThreadUpdatedAt?: Date;
  cwd: string;
  activeCommand: string | null;
  terminalState?: TerminalState;
  oscProgramStatus?: TerminalProgramStatus;
  codexNativeTurn?: CodexNativeTurn;
  oscNativeTurnEndedAt?: number;
  status: "running" | "exited";
  createdAt: Date;
  lastActivityAt: Date;
  exitCode?: number;
  runtimeKind: "tmux";
  tmuxPaneId: string;
}

export interface TerminalPanelWorkspaceRecord {
  terminalSessionId: string;
  activePanelId: string;
  panelIds: string[];
  renderMode: "tmux-native";
  tmuxWindowLayout?: string;
}

export interface RuntimeTerminalSessionRecord extends Omit<
  TerminalSessionRecord,
  "scrollback"
> {
  readonly scrollback: string;
  scrollbackBuffer: ScrollbackBuffer;
  scrollbackLoaded: boolean;
}

export interface CreateTerminalSessionOptions {
  source?: TerminalSessionSource;
  projectId?: string;
  trajectoryId?: string;
  parentTrajectorySpanId?: string;
  command: string;
  args?: string[];
  cwd: string;
}

export function buildProjectRecord(
  persisted: PersistedTerminalProjectRecord,
): TerminalProjectRecord {
  return {
    id: persisted.id,
    name: persisted.name,
    path: persisted.path ?? null,
    mainBranch: persisted.mainBranch ?? null,
    createdAt: new Date(persisted.createdAt),
    isDefault: persisted.isDefault,
    pinnedChildProjectIds: [...(persisted.pinnedChildProjectIds ?? [])],
    ...(persisted.order !== undefined ? { order: persisted.order } : {}),
  };
}

export function toPersistedProject(
  project: TerminalProjectRecord,
): PersistedTerminalProjectRecord {
  return {
    id: project.id,
    name: project.name,
    path: project.path,
    mainBranch: project.mainBranch ?? null,
    createdAt: project.createdAt.toISOString(),
    isDefault: project.isDefault,
    ...(project.pinnedChildProjectIds.length > 0
      ? { pinnedChildProjectIds: [...project.pinnedChildProjectIds] }
      : {}),
  };
}

export function buildSessionRecord(
  persisted: PersistedTerminalSessionMetadataRecord & { scrollback?: string },
): TerminalSessionRecord {
  const legacyBoundThreadId =
    persisted.trajectoryThreadId?.trim() ||
    (persisted.trajectoryId?.trim() && !persisted.trajectoryHistoryByThread
      ? (persisted.threadId?.trim() || persisted.lastThreadId?.trim() || undefined)
      : undefined);
  const trajectoryHistoryByThread = persisted.trajectoryHistoryByThread
    ? { ...persisted.trajectoryHistoryByThread }
    : persisted.trajectoryId?.trim() && legacyBoundThreadId
      ? { [legacyBoundThreadId]: persisted.trajectoryId.trim() }
      : undefined;
  return {
    browserBinding: persisted.browserBinding,
    source: persisted.source,
    id: persisted.id,
    projectId: persisted.projectId,
    ...(persisted.trajectoryId ? { trajectoryId: persisted.trajectoryId } : {}),
    ...(persisted.parentTrajectorySpanId
      ? { parentTrajectorySpanId: persisted.parentTrajectorySpanId }
      : {}),
    ...(legacyBoundThreadId ? { trajectoryThreadId: legacyBoundThreadId } : {}),
    ...(persisted.trajectoryStartedAt
      ? { trajectoryStartedAt: new Date(persisted.trajectoryStartedAt) }
      : {}),
    ...(trajectoryHistoryByThread ? { trajectoryHistoryByThread } : {}),
    alias: persisted.alias ?? null,
    pinnedAt: persisted.pinnedAt ?? null,
    doneAt: persisted.doneAt ?? null,
    threadId: persisted.threadId,
    pi: persisted.pi,
    agy: persisted.agy,
    claude: persisted.claude,
    threadProvider:
      persisted.threadProvider ?? (persisted.threadId ? "codex" : undefined),
    preview: persisted.preview,
    latestReply: persisted.latestReply,
    lastThreadId: persisted.lastThreadId,
    lastThreadProvider:
      persisted.lastThreadProvider ??
      (persisted.lastThreadId ? "codex" : undefined),
    lastThreadStatus: persisted.lastThreadStatus,
    ...(persisted.lastThreadUpdatedAt
      ? { lastThreadUpdatedAt: new Date(persisted.lastThreadUpdatedAt) }
      : {}),
    command: persisted.command,
    args: persisted.args,
    cwd: persisted.cwd,
    activeCommand: persisted.activeCommand ?? null,
    scrollback: persisted.scrollback ?? "",
    status: persisted.status,
    createdAt: new Date(persisted.createdAt),
    lastActivityAt: new Date(persisted.lastActivityAt ?? persisted.createdAt),
    exitCode: persisted.exitCode,
    ...(persisted.order !== undefined ? { order: persisted.order } : {}),
    ptyHost: persisted.ptyHost,
    runtimeKind: persisted.runtimeKind ?? "pty",
    tmuxSessionName: persisted.tmuxSessionName,
    tmuxSocketPath: persisted.tmuxSocketPath,
    tmuxUnavailableReason: persisted.tmuxUnavailableReason,
    recoverable: persisted.recoverable,
    ...(persisted.terminalState !== undefined
      ? { terminalState: persisted.terminalState }
      : {}),
    feishuNotificationState: persisted.feishuNotificationState,
    completionRevision: persisted.completionRevision ?? 0,
    acknowledgedCompletionRevision:
      persisted.acknowledgedCompletionRevision ?? 0,
    panelSplitEnabled: persisted.panelSplitEnabled ?? false,
  };
}

export function createRuntimeRecord(
  record: TerminalSessionRecord,
  options?: { scrollbackLoaded?: boolean },
): RuntimeTerminalSessionRecord {
  const { scrollback, ...rest } = record;
  const runtimeRecord = { ...rest } as Omit<
    RuntimeTerminalSessionRecord,
    "scrollback" | "scrollbackBuffer"
  > &
    Partial<Pick<RuntimeTerminalSessionRecord, "scrollbackBuffer">>;

  Object.defineProperty(runtimeRecord, "scrollbackBuffer", {
    configurable: false,
    enumerable: false,
    value: createScrollbackBuffer(scrollback),
    writable: true,
  });
  Object.defineProperty(runtimeRecord, "scrollbackLoaded", {
    configurable: false,
    enumerable: false,
    value: options?.scrollbackLoaded ?? true,
    writable: true,
  });

  Object.defineProperty(runtimeRecord, "scrollback", {
    configurable: false,
    enumerable: true,
    get() {
      return readScrollbackBuffer(runtimeRecord.scrollbackBuffer!);
    },
  });

  return runtimeRecord as RuntimeTerminalSessionRecord;
}

export function toPersistedSession(
  session: TerminalSessionRecord,
): PersistedTerminalSessionRecord {
  return {
    browserBinding: session.browserBinding,
    source: session.source,
    id: session.id,
    projectId: session.projectId,
    ...(session.trajectoryId ? { trajectoryId: session.trajectoryId } : {}),
    ...(session.parentTrajectorySpanId
      ? { parentTrajectorySpanId: session.parentTrajectorySpanId }
      : {}),
    ...(session.trajectoryThreadId
      ? { trajectoryThreadId: session.trajectoryThreadId }
      : {}),
    ...(session.trajectoryStartedAt
      ? { trajectoryStartedAt: session.trajectoryStartedAt.toISOString() }
      : {}),
    ...(session.trajectoryHistoryByThread
      ? { trajectoryHistoryByThread: { ...session.trajectoryHistoryByThread } }
      : {}),
    alias: session.alias,
    pinnedAt: session.pinnedAt ?? null,
    doneAt: session.doneAt ?? null,
    threadId: session.threadId,
    threadProvider: session.threadProvider,
    pi: session.pi,
    agy: session.agy,
    claude: session.claude,
    preview: session.preview,
    latestReply: session.latestReply,
    lastThreadId: session.lastThreadId,
    lastThreadProvider: session.lastThreadProvider,
    lastThreadStatus: session.lastThreadStatus,
    ...(session.lastThreadUpdatedAt
      ? { lastThreadUpdatedAt: session.lastThreadUpdatedAt.toISOString() }
      : {}),
    command: session.command,
    args: session.args,
    cwd: session.cwd,
    activeCommand: session.activeCommand,
    scrollback: session.scrollback,
    status: session.status,
    createdAt: session.createdAt.toISOString(),
    lastActivityAt: session.lastActivityAt.toISOString(),
    exitCode: session.exitCode,
    ptyHost: session.ptyHost,
    runtimeKind: session.runtimeKind,
    tmuxSessionName: session.tmuxSessionName,
    tmuxSocketPath: session.tmuxSocketPath,
    tmuxUnavailableReason: session.tmuxUnavailableReason,
    recoverable: session.recoverable,
    ...(session.terminalState !== undefined
      ? { terminalState: session.terminalState }
      : {}),
    feishuNotificationState: session.feishuNotificationState,
    completionRevision: session.completionRevision,
    acknowledgedCompletionRevision: session.acknowledgedCompletionRevision,
    panelSplitEnabled: session.panelSplitEnabled,
  };
}

export function buildPanelRecord(
  persisted: PersistedTerminalPanelRecord,
): TerminalPanelRecord {
  return {
    id: persisted.id,
    terminalSessionId: persisted.terminalSessionId,
    alias: persisted.alias ?? null,
    role: persisted.role ?? null,
    threadId: persisted.threadId,
    pi: persisted.pi,
    agy: persisted.agy,
    claude: persisted.claude,
    piLastCompletionKey: persisted.piLastCompletionKey,
    threadProvider:
      persisted.threadProvider ?? (persisted.threadId ? "codex" : undefined),
    preview: persisted.preview,
    latestReply: persisted.latestReply,
    lastThreadId: persisted.lastThreadId,
    lastThreadProvider:
      persisted.lastThreadProvider ??
      (persisted.lastThreadId ? "codex" : undefined),
    lastThreadStatus: persisted.lastThreadStatus,
    ...(persisted.lastThreadUpdatedAt
      ? { lastThreadUpdatedAt: new Date(persisted.lastThreadUpdatedAt) }
      : {}),
    cwd: persisted.cwd,
    activeCommand: persisted.activeCommand ?? null,
    ...(persisted.terminalState !== undefined
      ? { terminalState: persisted.terminalState }
      : {}),
    status: persisted.status,
    createdAt: new Date(persisted.createdAt),
    lastActivityAt: new Date(persisted.lastActivityAt),
    exitCode: persisted.exitCode,
    runtimeKind: persisted.runtimeKind,
    tmuxPaneId: persisted.tmuxPaneId,
  };
}

export function toPersistedPanel(
  panel: TerminalPanelRecord,
): PersistedTerminalPanelRecord {
  return {
    id: panel.id,
    terminalSessionId: panel.terminalSessionId,
    alias: panel.alias,
    role: panel.role,
    threadId: panel.threadId,
    threadProvider: panel.threadProvider,
    pi: panel.pi,
    agy: panel.agy,
    claude: panel.claude,
    piLastCompletionKey: panel.piLastCompletionKey,
    preview: panel.preview,
    latestReply: panel.latestReply,
    lastThreadId: panel.lastThreadId,
    lastThreadProvider: panel.lastThreadProvider,
    lastThreadStatus: panel.lastThreadStatus,
    ...(panel.lastThreadUpdatedAt
      ? { lastThreadUpdatedAt: panel.lastThreadUpdatedAt.toISOString() }
      : {}),
    cwd: panel.cwd,
    activeCommand: panel.activeCommand,
    ...(panel.terminalState !== undefined
      ? { terminalState: panel.terminalState }
      : {}),
    status: panel.status,
    createdAt: panel.createdAt.toISOString(),
    lastActivityAt: panel.lastActivityAt.toISOString(),
    exitCode: panel.exitCode,
    runtimeKind: panel.runtimeKind,
    tmuxPaneId: panel.tmuxPaneId,
  };
}

export function buildPanelWorkspaceRecord(
  persisted: PersistedTerminalPanelWorkspaceRecord,
): TerminalPanelWorkspaceRecord {
  return {
    terminalSessionId: persisted.terminalSessionId,
    activePanelId: persisted.activePanelId,
    panelIds: [...persisted.panelIds],
    renderMode: persisted.renderMode,
    ...(persisted.tmuxWindowLayout
      ? { tmuxWindowLayout: persisted.tmuxWindowLayout }
      : {}),
  };
}

export function toPersistedPanelWorkspace(
  workspace: TerminalPanelWorkspaceRecord,
): PersistedTerminalPanelWorkspaceRecord {
  return {
    terminalSessionId: workspace.terminalSessionId,
    activePanelId: workspace.activePanelId,
    panelIds: [...workspace.panelIds],
    renderMode: workspace.renderMode,
    ...(workspace.tmuxWindowLayout
      ? { tmuxWindowLayout: workspace.tmuxWindowLayout }
      : {}),
  };
}
