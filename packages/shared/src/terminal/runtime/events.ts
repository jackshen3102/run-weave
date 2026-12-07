import type {
  AttentionActionKind,
  AttentionSlot,
  AttentionState,
} from "../../attention";
import type { AgyAgentContext } from "../../terminal/agy-agent";
import type { ClaudeAgentContext } from "../../terminal/claude-agent";
import type { PiAgentContext } from "../pi-agent";
import type { DeviceStatusSnapshot } from "../../monitoring/device-status";
import type { TerminalCompletionEventPayload } from "./completion";
import type { TerminalPanelListItem, TerminalPanelWorkspace } from "../panel";
import type { TerminalProjectListItem } from "../project";
import type {
  ProgramStatusReport,
  TerminalProgramStatus,
  TerminalProgramStatusKind,
  TerminalProgramStatusState,
} from "./program-status";
import type { TerminalSessionListItem } from "./session";
import type {
  TerminalAgentKind,
  TerminalState,
  TerminalStateChangeReason,
  TerminalStateValue,
} from "./state";

export interface TerminalStateChangedEventPayload {
  previous: TerminalState;
  next: TerminalState;
  reason: TerminalStateChangeReason;
  sessionProjection?: TerminalSessionStateProjection;
}

export interface TerminalBellEventPayload {
  count: number;
}

export interface TerminalSessionMetadataSnapshot {
  cwd: string;
  activeCommand: string | null;
}

export interface TerminalSessionMetadataChangedEventPayload {
  previous: TerminalSessionMetadataSnapshot;
  next: TerminalSessionMetadataSnapshot;
  sessionProjection?: TerminalSessionStateProjection;
}

export interface TerminalSessionDoneChangedEventPayload {
  doneAt: string | null;
}

export interface TerminalNotificationEventPayload {
  level: "info" | "success" | "warning" | "error";
  title: string;
  message?: string;
  source: "codex" | "pi" | "terminal" | "system";
  dedupeKey?: string;
  action?: {
    type: "open_terminal";
    terminalSessionId: string;
  };
}

export interface TerminalProjectCreatedEventPayload {
  project: TerminalProjectListItem;
}

export interface TerminalSessionCreatedEventPayload {
  session: TerminalSessionListItem;
  /** Open this terminal on live delivery; reconnect catch-up must not steal focus. */
  activate?: boolean;
}

export interface TerminalProjectDeletedEventPayload {
  projectId: string;
  terminalSessionIds: string[];
}

export interface TerminalSessionDeletedEventPayload {
  terminalSessionId: string;
  projectId: string | null;
}

export interface TerminalPanelCreatedEventPayload {
  panel: TerminalPanelListItem;
  workspace: TerminalPanelWorkspace;
  sessionProjection?: TerminalSessionStateProjection;
}

export interface TerminalPanelUpdatedEventPayload {
  panel: TerminalPanelListItem;
  workspace: TerminalPanelWorkspace;
  sessionProjection?: TerminalSessionStateProjection;
}

export interface TerminalPanelDeletedEventPayload {
  terminalSessionId: string;
  panelId: string;
  workspace: TerminalPanelWorkspace;
  sessionProjection?: TerminalSessionStateProjection;
}

export interface TerminalPanelFocusedEventPayload {
  terminalSessionId: string;
  panelId: string;
  alias: string | null;
  role?: string | null;
  source: "ui" | "cli" | "api" | "tmux";
  workspace: TerminalPanelWorkspace;
  sessionProjection?: TerminalSessionStateProjection;
}

export interface TerminalPanelInputSentEventPayload {
  terminalSessionId: string;
  panelId: string;
  alias: string | null;
  role?: string | null;
  operationId: string;
  workspace: TerminalPanelWorkspace;
}

export interface TerminalTaskChangedEventPayload {
  taskId: string;
  sourceTerminalSessionId: string | null;
  terminalSessionId: string | null;
  reason: "created" | "updated" | "delivery_changed" | "detached" | "deleted";
}

export type TerminalEventKind =
  | "completion"
  | "project_created"
  | "project_deleted"
  | "terminal_session_created"
  | "terminal_session_moved"
  | "terminal_session_deleted"
  | "terminal_state_changed"
  | "terminal_bell"
  | "completion_acknowledged"
  | "terminal_session_metadata_changed"
  | "terminal_session_done_changed"
  | "terminal_notification"
  | "terminal_panel_created"
  | "terminal_panel_updated"
  | "terminal_panel_deleted"
  | "terminal_panel_focused"
  | "terminal_panel_input_sent"
  | "terminal_task_changed";

interface TerminalEventEnvelopeBase {
  id: string;
  terminalSessionId: string | null;
  projectId: string | null;
  createdAt: string;
}

export type TerminalEventEnvelope =
  | (TerminalEventEnvelopeBase & {
      kind: "terminal_session_moved";
      terminalSessionId: string;
      projectId: string;
      payload: { previousProjectId: string; session: TerminalSessionListItem };
    })
  | (TerminalEventEnvelopeBase & {
      kind: "completion_acknowledged";
      terminalSessionId: string;
      payload: { completionRevision: number; acknowledgedCompletionRevision: number };
    })
  | (TerminalEventEnvelopeBase & {
      kind: "completion";
      terminalSessionId: string;
      payload: TerminalCompletionEventPayload;
    })
  | (TerminalEventEnvelopeBase & {
      kind: "terminal_state_changed";
      terminalSessionId: string;
      payload: TerminalStateChangedEventPayload;
    })
  | (TerminalEventEnvelopeBase & {
      kind: "terminal_bell";
      terminalSessionId: string;
      projectId: string;
      payload: TerminalBellEventPayload;
    })
  | (TerminalEventEnvelopeBase & {
      kind: "terminal_session_metadata_changed";
      terminalSessionId: string;
      projectId: string;
      payload: TerminalSessionMetadataChangedEventPayload;
    })
  | (TerminalEventEnvelopeBase & {
      kind: "terminal_session_done_changed";
      terminalSessionId: string;
      projectId: string | null;
      payload: TerminalSessionDoneChangedEventPayload;
    })
  | (TerminalEventEnvelopeBase & {
      kind: "terminal_notification";
      terminalSessionId: string;
      payload: TerminalNotificationEventPayload;
    })
  | (TerminalEventEnvelopeBase & {
      kind: "project_created";
      terminalSessionId: null;
      projectId: string;
      payload: TerminalProjectCreatedEventPayload;
    })
  | (TerminalEventEnvelopeBase & {
      kind: "project_deleted";
      terminalSessionId: null;
      projectId: string;
      payload: TerminalProjectDeletedEventPayload;
    })
  | (TerminalEventEnvelopeBase & {
      kind: "terminal_session_created";
      terminalSessionId: string;
      projectId: string;
      payload: TerminalSessionCreatedEventPayload;
    })
  | (TerminalEventEnvelopeBase & {
      kind: "terminal_session_deleted";
      terminalSessionId: string;
      projectId: string | null;
      payload: TerminalSessionDeletedEventPayload;
    })
  | (TerminalEventEnvelopeBase & {
      kind: "terminal_panel_created";
      terminalSessionId: string;
      payload: TerminalPanelCreatedEventPayload;
    })
  | (TerminalEventEnvelopeBase & {
      kind: "terminal_panel_updated";
      terminalSessionId: string;
      payload: TerminalPanelUpdatedEventPayload;
    })
  | (TerminalEventEnvelopeBase & {
      kind: "terminal_panel_deleted";
      terminalSessionId: string;
      payload: TerminalPanelDeletedEventPayload;
    })
  | (TerminalEventEnvelopeBase & {
      kind: "terminal_panel_focused";
      terminalSessionId: string;
      payload: TerminalPanelFocusedEventPayload;
    })
  | (TerminalEventEnvelopeBase & {
      kind: "terminal_panel_input_sent";
      terminalSessionId: string;
      payload: TerminalPanelInputSentEventPayload;
    })
  | (TerminalEventEnvelopeBase & {
      kind: "terminal_task_changed";
      terminalSessionId: string | null;
      projectId: string | null;
      payload: TerminalTaskChangedEventPayload;
    });

export interface TerminalCompletionEventListResponse {
  events: TerminalEventEnvelope[];
}

export type TerminalStateWinningSource =
  | "session_exited"
  | "panel_aggregation"
  | "state_service"
  | "persisted_fallback";

export interface TerminalPanelAgentLeaseExplain {
  phase: "starting" | "active" | "grace";
  provider: string;
  operationId: string | null;
  observedAt: string;
  clearedAt: string | null;
}

export interface TerminalPanelProgramStatusExplain {
  state: TerminalProgramStatusState;
  waitKind: TerminalProgramStatusKind | null;
  source: "osc" | "hook";
  observedAt: string | null;
}

export interface TerminalPanelExplain {
  panelId: string;
  alias: string | null;
  role: string | null;
  status: "running" | "exited";
  activeCommand: string | null;
  terminalState: TerminalState | null;
  agentLease: TerminalPanelAgentLeaseExplain | null;
  oscProgramStatus: TerminalPanelProgramStatusExplain | null;
  pendingPermissionRequest: {
    pending: boolean;
    observedAt: string | null;
  };
  pendingQuestion: {
    pending: boolean;
    provider: "codex" | "agy" | null;
    observedAt: string | null;
  };
  piWaitState: {
    waiting: boolean;
    failed: boolean;
    event: string | null;
  } | null;
}

export interface TerminalAttentionSuppressedCandidateExplain {
  state: AttentionState;
  actionKind?: AttentionActionKind;
  panelId: string | null;
  evidence: string;
  reason: string;
}

export type TerminalSessionDisplayStatus =
  | "exited"
  | "running"
  | "agent-starting"
  | "agent-idle"
  | "idle";

export type TerminalSessionDisplayStatusLabel =
  | "Exited"
  | "Agent Running"
  | "Agent Starting"
  | "Agent Idle"
  | "Idle";

export interface TerminalSessionStateProjection {
  revision: number;
  status: "running" | "exited";
  terminalState: TerminalState;
  programStatus?: TerminalProgramStatus;
  displayStatus: TerminalSessionDisplayStatus;
  displayStatusLabel: TerminalSessionDisplayStatusLabel;
}

export interface TerminalStateTraceEnvSnapshot {
  nowMs: number;
  agyHierarchy?: {
    isSubagent: boolean;
    depth: number;
    rootIdHash: string | null;
    source: "db" | "fs" | "reverse_panel" | "none";
  };
  codexRolloutMeta?: {
    isSubagent: boolean;
    parentThreadIdHash?: string | null;
    nativeTurnPhase?: "start" | "end";
    turnIdHash?: string | null;
  };
  paneLookup?: {
    resolvedPanelId: string | null;
    runningPanelCount: number;
  };
  processGenerationValid?: boolean;
}

export type TerminalStateTraceInput =
  | {
      kind: "agent_hook";
      agent: TerminalAgentKind;
      hookEvent: string;
      panelId: string | null;
      tmuxPaneId: string | null;
      operationId: string | null;
      commandName: string | null;
      threadIdHash: string | null;
      subagentHint?: {
        isSubagent: boolean;
        parentThreadIdHash?: string | null;
      };
      agyMeta?: {
        instanceId: string;
        startedAt: number;
        observedAt: number;
        event: string;
        terminationReason?: string;
        fullyIdle?: boolean;
      };
      claudeMeta?: {
        instanceId: string;
        startedAt: number;
        observedAt: number;
        event: string;
        notificationType?: string;
      };
      piMeta?: {
        instanceId: string;
        sequence: number;
        event: string;
        outcome?: string;
      };
    }
  | {
      kind: "metadata_sync";
      panelId: string | null;
      activeCommandName: string | null;
      activeCommandSource: "runweave_command" | "pane_current_command" | null;
      paneCommandName: string | null;
      agentPrepareCommandName: string | null;
      agentPreparePending: boolean;
    }
  | {
      kind: "osc_program_status";
      panelId: string | null;
      report: ProgramStatusReport;
    }
  | {
      kind: "lifecycle_control";
      action:
        | "starting_reconcile"
        | "rollout_compensation"
        | "user_interrupt"
        | "agent_prepare_start"
        | "agent_prepare_fail"
        | "tmux_cold_recovery"
        | "session_exit"
        | "panel_created"
        | "panel_exited";
      panelId: string | null;
      agent?: TerminalAgentKind | null;
      targetState?: TerminalStateValue;
    };

export interface TerminalStateTraceEntry {
  seq: number;
  at: string;
  input: TerminalStateTraceInput;
  env: TerminalStateTraceEnvSnapshot;
  outcome: "applied" | "noop" | "ignored";
  ignoreReason?: string | null;
  reasonDetail?:
    | "subagent_filtered"
    | "agy_waiting_subagents"
    | "osc_child_cleared"
    | null;
  previousProjection: TerminalSessionStateProjection;
  nextProjection: TerminalSessionStateProjection;
  emittedEventKinds: Array<
    | "terminal_state_changed"
    | "terminal_panel_updated"
    | "terminal_session_metadata_changed"
  >;
}

export interface TerminalStateExplain {
  sessionStatus: "running" | "exited";
  winningSource: TerminalStateWinningSource;
  panels: TerminalPanelExplain[];
  attention: {
    activeSlot: AttentionSlot | null;
    suppressedCandidates: TerminalAttentionSuppressedCandidateExplain[];
  };
  trace?: TerminalStateTraceEntry[];
}

export interface TerminalStateResponse {
  terminalState: TerminalState;
  explain?: TerminalStateExplain;
}

export type AgentHookIgnoreReason =
  | "agent_lifecycle_unavailable"
  | "codex_context_mismatch"
  | "panel_identity_mismatch"
  | "operation_identity_mismatch"
  | "agent_identity_mismatch"
  | "inactive_agent";

export interface AgentHookExperienceInjection {
  surface: "SessionStart" | "UserPromptSubmit" | "PostToolUse";
  lookupId: string;
  items: Array<{ id: string; revision: string }>;
  /** Escaped advisory reference block wrapped in <project-experience-reference advisory="true" non-authoritative="true">. */
  formattedBlock: string;
}

export type AgentHookStateResponse =
  | {
      terminalState: TerminalState;
      disposition: "recorded" | "exited";
      panelId?: string | null;
      experienceInjection?: AgentHookExperienceInjection;
    }
  | {
      terminalState: TerminalState;
      disposition: "ignored";
      ignoreReason: AgentHookIgnoreReason;
      experienceInjection?: AgentHookExperienceInjection;
    };

export type AgentHookStateEvent =
  | "SessionStart"
  | "UserPromptSubmit"
  | "Stop"
  | "ToolRequested"
  | "ToolCompleted"
  | "AgentMetadata";

export interface AgentHookStateRequest {
  agy?: AgyAgentContext;
  claude?: ClaudeAgentContext;
  pi?: PiAgentContext;
  activityEventId?: string;
  operationId?: string;
  trajectoryId?: string;
  parentSpanId?: string;
  terminalSessionId: string;
  projectId?: string;
  threadId?: string;
  turnId?: string;
  panelId?: string | null;
  tmuxPaneId?: string | null;
  commandName?: string | null;
  rawHookEvent?: string;
  sessionSource?: "startup" | "resume";
  query?: string;
  response?: string;
  toolUseId?: string;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: unknown;
  /** Optional provider transcript step index (e.g. Agy PostToolUse stepIdx) for tool output recovery. */
  toolStepIndex?: number;
  /** Optional provider transcript step index of the latest explicit USER_INPUT step (for Agy PreInvocation dedup). */
  userInputStepIndex?: number;
  /** Optional SHA-256 digest of the executing hook bundle for runtime provenance verification. */
  hookBundleSha256?: string;
  /** Explicit provider execution signals; absence means unknown, not success. */
  toolExecution?: { exitCode?: number; isError?: boolean };
  agent: TerminalAgentKind;
  hookEvent: AgentHookStateEvent;
}

export interface TerminalEventCursorGap {
  reason: "cursor-too-old" | "cursor-ahead";
  requestedAfter: string;
  oldestAvailableEventId: string | null;
  latestEventId: string | null;
}

export type TerminalEventServerMessage =
  | { type: "device-status"; snapshot: DeviceStatusSnapshot }
  | {
      type: "connected";
      acceptedAfter: string | null;
      streamId: string;
      gap: TerminalEventCursorGap | null;
    }
  | {
      type: "terminal-events";
      delivery: "catchup";
      events: TerminalEventEnvelope[];
    }
  | {
      type: "terminal-event";
      delivery: "live";
      event: TerminalEventEnvelope;
    }
  | {
      type: "error";
      message: string;
    };
