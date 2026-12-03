import {
  AGENT_PROVIDER_MANIFEST_LIST,
  listAllAgentCommandNames,
} from "../../agent-providers/index";
import type { AttentionSlot } from "../../attention";
import type {
  TerminalEventEnvelope,
  TerminalSessionDisplayStatus,
  TerminalSessionDisplayStatusLabel,
  TerminalSessionStateProjection,
} from "./events";
import {
  aggregateProgramStatus,
  type TerminalProgramStatus,
  type TerminalProgramStatusKind,
} from "./program-status";
import type { TerminalPanelWorkspace } from "../panel";
import type { TerminalSessionListItem } from "./session";
import type { TerminalAgentKind, TerminalState } from "./state";

export type {
  TerminalSessionDisplayStatus,
  TerminalSessionDisplayStatusLabel,
  TerminalSessionStateProjection,
};

const SHELL_IDLE: TerminalState = { state: "shell_idle", agent: null };

const AGENT_COMMAND_TO_KIND = new Map<string, TerminalAgentKind>(
  AGENT_PROVIDER_MANIFEST_LIST.flatMap((manifest) =>
    listAllAgentCommandNames(manifest.id).map(
      (name) => [name, manifest.id as TerminalAgentKind] as const,
    ),
  ),
);

export function resolveAgentForCommand(
  activeCommand: string | null | undefined,
): TerminalAgentKind | null {
  const trimmed = activeCommand?.trim();
  if (!trimmed) return null;
  const firstToken = trimmed.split(/\s+/u)[0] ?? "";
  const unquoted = firstToken.replace(/^['"]|['"]$/gu, "");
  if (!unquoted) return null;
  const base = unquoted.split(/[\\/]/u).filter(Boolean).at(-1) ?? unquoted;
  const normalized = base.replace(/\.(?:exe|cmd|bat)$/iu, "").toLowerCase();
  return AGENT_COMMAND_TO_KIND.get(normalized) ?? null;
}

export interface ProjectablePanelSnapshot {
  panelId: string;
  status: "running" | "exited";
  focused?: boolean;
  activeCommand: string | null;
  terminalState?: TerminalState;
  programStatus?: TerminalProgramStatus;
}

function statePriority(state: TerminalState["state"] | undefined): number {
  switch (state) {
    case "agent_running":
      return 3;
    case "agent_starting":
      return 2;
    case "agent_idle":
      return 1;
    default:
      return 0;
  }
}

/**
 * Pure multi-pane aggregation: considers only running panels, orders by
 * agent_running > agent_starting > agent_idle > shell_idle, breaking ties by
 * focused === true first and then stable lexical panelId ascending.
 */
export function aggregatePanelTerminalState(
  panels: readonly ProjectablePanelSnapshot[],
): TerminalState {
  const candidates = panels
    .filter((panel) => panel.status === "running")
    .map((panel) => ({
      panelId: panel.panelId,
      focused: panel.focused === true,
      agent: panel.terminalState?.agent ?? resolveAgentForCommand(panel.activeCommand),
      state: panel.terminalState?.state,
    }))
    .filter(
      (
        item,
      ): item is {
        panelId: string;
        focused: boolean;
        agent: TerminalAgentKind;
        state: TerminalState["state"] | undefined;
      } => Boolean(item.agent),
    );

  if (candidates.length === 0) {
    return SHELL_IDLE;
  }

  candidates.sort((left, right) => {
    const pDiff =
      statePriority(right.state ?? "agent_idle") -
      statePriority(left.state ?? "agent_idle");
    if (pDiff !== 0) return pDiff;
    const fDiff = (right.focused ? 1 : 0) - (left.focused ? 1 : 0);
    if (fDiff !== 0) return fDiff;
    return left.panelId.localeCompare(right.panelId);
  });

  const winner = candidates[0]!;
  const resolvedState: TerminalState["state"] =
    winner.state === "agent_running"
      ? "agent_running"
      : winner.state === "agent_starting"
        ? "agent_starting"
        : "agent_idle";
  return { state: resolvedState, agent: winner.agent };
}

export function deriveHookProgramStatus(
  terminalState: TerminalState | undefined,
  observedAt?: string,
): TerminalProgramStatus | undefined {
  if (!terminalState || terminalState.state === "shell_idle") {
    return undefined;
  }
  const map = {
    agent_starting: "starting",
    agent_running: "working",
    agent_idle: "idle",
  } as const;
  return {
    state: map[terminalState.state],
    source: "hook",
    ...(observedAt ? { observedAt } : {}),
  };
}

export function deriveDisplayStatus(
  sessionStatus: "running" | "exited",
  terminalState: TerminalState,
): {
  displayStatus: TerminalSessionDisplayStatus;
  displayStatusLabel: TerminalSessionDisplayStatusLabel;
} {
  if (sessionStatus === "exited") {
    return { displayStatus: "exited", displayStatusLabel: "Exited" };
  }
  switch (terminalState.state) {
    case "agent_running":
      return { displayStatus: "running", displayStatusLabel: "Agent Running" };
    case "agent_starting":
      return {
        displayStatus: "agent-starting",
        displayStatusLabel: "Agent Starting",
      };
    case "agent_idle":
      return { displayStatus: "agent-idle", displayStatusLabel: "Agent Idle" };
    default:
      return { displayStatus: "idle", displayStatusLabel: "Idle" };
  }
}

export function resolveEffectiveSessionProjection(
  sessionStatus: "running" | "exited",
  panels: readonly ProjectablePanelSnapshot[],
  sessionOscProgramStatus: TerminalProgramStatus | undefined,
  terminalState: TerminalState,
  revision: number,
): TerminalSessionStateProjection {
  if (sessionStatus === "exited") {
    return {
      revision,
      status: "exited",
      terminalState: SHELL_IDLE,
      displayStatus: "exited",
      displayStatusLabel: "Exited",
    };
  }
  const runningPanels = panels.filter((panel) => panel.status === "running");
  const effectiveState =
    runningPanels.length > 0
      ? aggregatePanelTerminalState(runningPanels)
      : terminalState;
  const programStatus =
    runningPanels.length > 0
      ? aggregateProgramStatus(
          runningPanels.map((panel) => ({
            panelId: panel.panelId,
            status: panel.status,
            programStatus:
              panel.programStatus ??
              deriveHookProgramStatus(panel.terminalState),
          })),
        )
      : (sessionOscProgramStatus ?? deriveHookProgramStatus(effectiveState));
  const display = deriveDisplayStatus("running", effectiveState);
  return {
    revision,
    status: "running",
    terminalState: { ...effectiveState },
    ...(programStatus ? { programStatus: { ...programStatus } } : {}),
    displayStatus: display.displayStatus,
    displayStatusLabel: display.displayStatusLabel,
  };
}

export interface SessionWorkingAndBlockedView {
  exited: boolean;
  working: boolean;
  starting: boolean;
  blocked: boolean;
  blockedKind: TerminalProgramStatusKind | "pr_attention" | "generic" | null;
  error: boolean;
}

export function resolveSessionWorkingAndBlocked(
  sessionStatus: "running" | "exited",
  terminalState: TerminalState | undefined,
  programStatus: TerminalProgramStatus | undefined,
  attentionSlot?: AttentionSlot | null,
  hasLiveWorkspace?: boolean,
): SessionWorkingAndBlockedView {
  if (sessionStatus === "exited") {
    return {
      exited: true,
      working: false,
      starting: false,
      blocked: false,
      blockedKind: null,
      error: false,
    };
  }

  let blocked = false;
  let blockedKind: SessionWorkingAndBlockedView["blockedKind"] = null;
  let error = false;

  if (programStatus?.state === "blocked") {
    blocked = true;
    blockedKind = programStatus.kind ?? "generic";
  } else if (programStatus?.state === "error") {
    error = true;
  } else if (
    attentionSlot &&
    !(hasLiveWorkspace && attentionSlot.source.evidence.startsWith("osc7501:"))
  ) {
    if (
      attentionSlot.state === "needs_action" ||
      attentionSlot.state === "blocked"
    ) {
      blocked = true;
      blockedKind =
        attentionSlot.actionKind === "permission" ||
        attentionSlot.actionKind === "question" ||
        attentionSlot.actionKind === "auth" ||
        attentionSlot.actionKind === "pr_attention"
          ? attentionSlot.actionKind
          : "generic";
    } else if (attentionSlot.state === "failed") {
      error = true;
    }
  }

  const working =
    programStatus?.source === "osc"
      ? programStatus.state === "working" || programStatus.state === "starting"
      : terminalState?.state === "agent_running" ||
        terminalState?.state === "agent_starting";

  const starting =
    programStatus?.source === "osc"
      ? programStatus.state === "starting"
      : terminalState?.state === "agent_starting";

  return { exited: false, working, starting, blocked, blockedKind, error };
}

export interface WebSessionPatchTarget {
  status: "running" | "exited";
  cwd: string;
  activeCommand: string | null;
  terminalState?: TerminalState;
  programStatus?: TerminalProgramStatus;
  doneAt?: string | null;
  completionRevision: number;
  acknowledgedCompletionRevision: number;
}

export interface WebSessionPatchResult<T extends WebSessionPatchTarget> {
  session: T;
  workspace: TerminalPanelWorkspace | undefined;
  projectionRevision: number;
  displayStatus: TerminalSessionDisplayStatus;
  displayStatusLabel: TerminalSessionDisplayStatusLabel;
  changed: boolean;
}

function readEventSessionProjection(
  event: TerminalEventEnvelope,
): TerminalSessionStateProjection | undefined {
  switch (event.kind) {
    case "terminal_state_changed":
    case "terminal_session_metadata_changed":
    case "terminal_panel_created":
    case "terminal_panel_updated":
    case "terminal_panel_deleted":
    case "terminal_panel_focused":
      return event.payload.sessionProjection;
    default:
      return undefined;
  }
}

/**
 * Pure Web session WS event patcher. Consumes Backend `sessionProjection` when
 * present and strictly enforces monotonic `revision` ordering; falls back to
 * legacy session-level rules when talking to an older Backend.
 */
export function applyWebSessionEventPatch<
  T extends WebSessionPatchTarget = TerminalSessionListItem,
>(
  session: T,
  workspace: TerminalPanelWorkspace | undefined,
  event: TerminalEventEnvelope,
  currentProjectionRevision = 0,
): WebSessionPatchResult<T> {
  let nextSession = session;
  let nextWorkspace = workspace;
  let nextRevision = currentProjectionRevision;
  let changed = false;

  const ensureClone = (): T => {
    if (nextSession === session) {
      nextSession = { ...session };
    }
    return nextSession;
  };

  if (
    event.kind === "terminal_panel_created" ||
    event.kind === "terminal_panel_updated" ||
    event.kind === "terminal_panel_deleted" ||
    event.kind === "terminal_panel_focused" ||
    event.kind === "terminal_panel_input_sent"
  ) {
    nextWorkspace = event.payload.workspace;
  }

  if (event.kind === "terminal_session_metadata_changed") {
    if (
      session.cwd !== event.payload.next.cwd ||
      session.activeCommand !== event.payload.next.activeCommand
    ) {
      const target = ensureClone();
      target.cwd = event.payload.next.cwd;
      target.activeCommand = event.payload.next.activeCommand;
      changed = true;
    }
  } else if (event.kind === "terminal_session_done_changed") {
    if ((session.doneAt ?? null) !== event.payload.doneAt) {
      const target = ensureClone();
      target.doneAt = event.payload.doneAt;
      changed = true;
    }
  } else if (event.kind === "completion") {
    const rev = Math.max(
      session.completionRevision,
      event.payload.completionRevision,
    );
    if (rev !== session.completionRevision) {
      const target = ensureClone();
      target.completionRevision = rev;
      changed = true;
    }
  } else if (event.kind === "completion_acknowledged") {
    const comp = Math.max(
      session.completionRevision,
      event.payload.completionRevision,
    );
    const ack = Math.max(
      session.acknowledgedCompletionRevision,
      event.payload.acknowledgedCompletionRevision,
    );
    if (
      comp !== session.completionRevision ||
      ack !== session.acknowledgedCompletionRevision
    ) {
      const target = ensureClone();
      target.completionRevision = comp;
      target.acknowledgedCompletionRevision = ack;
      changed = true;
    }
  }

  const incomingProjection = readEventSessionProjection(event);
  if (incomingProjection) {
    if (incomingProjection.revision > currentProjectionRevision) {
      const target = ensureClone();
      target.status = incomingProjection.status;
      target.terminalState = { ...incomingProjection.terminalState };
      if (incomingProjection.programStatus) {
        target.programStatus = { ...incomingProjection.programStatus };
      } else {
        delete target.programStatus;
      }
      nextRevision = incomingProjection.revision;
      changed = true;
      return {
        session: nextSession,
        workspace: nextWorkspace,
        projectionRevision: nextRevision,
        displayStatus: incomingProjection.displayStatus,
        displayStatusLabel: incomingProjection.displayStatusLabel,
        changed,
      };
    }
    // Stale/out-of-order sessionProjection dropped strictly.
    const currentDisplay = deriveDisplayStatus(
      nextSession.status,
      nextSession.terminalState ?? SHELL_IDLE,
    );
    return {
      session: nextSession,
      workspace: nextWorkspace,
      projectionRevision: nextRevision,
      displayStatus: currentDisplay.displayStatus,
      displayStatusLabel: currentDisplay.displayStatusLabel,
      changed,
    };
  }

  // Legacy Backend fallback (when event has no sessionProjection).
  if (event.kind === "terminal_state_changed") {
    const nextState = event.payload.next;
    const target = ensureClone();
    target.terminalState = { ...nextState };
    if (event.payload.reason === "exit") {
      target.status = "exited";
      delete target.programStatus;
    } else if (target.programStatus?.source !== "osc") {
      const hookProg =
        target.status === "running"
          ? deriveHookProgramStatus(nextState)
          : undefined;
      if (hookProg) {
        target.programStatus = hookProg;
      } else {
        delete target.programStatus;
      }
    }
    changed = true;
  }

  const display = deriveDisplayStatus(
    nextSession.status,
    nextSession.terminalState ?? SHELL_IDLE,
  );
  return {
    session: nextSession,
    workspace: nextWorkspace,
    projectionRevision: nextRevision,
    displayStatus: display.displayStatus,
    displayStatusLabel: display.displayStatusLabel,
    changed,
  };
}
