import {
  AGENT_PROVIDER_MANIFEST_LIST,
  listAllAgentCommandNames,
} from "@runweave/shared/agent-providers";
import type { AgentHookStateEvent } from "@runweave/shared/terminal/events";
import type { TerminalAgentKind, TerminalState, TerminalStateChangeReason } from "@runweave/shared/terminal/state";
import { getExecutableCommandName } from "../completion/source-gate";
import type { TerminalPanelRecord, TerminalSessionRecord } from "../manager/records";
import type { TerminalEventService } from "./terminal-event-service";
import type { TerminalStateStore } from "./terminal-state-store";

type TerminalStateSessionSnapshot = Pick<
  TerminalSessionRecord,
  "activeCommand" | "status" | "terminalState"
>;
type TerminalStatePanelSnapshot = Pick<
  TerminalStateSessionSnapshot,
  "activeCommand" | "status" | "terminalState"
>;

const SHELL_IDLE: TerminalState = { state: "shell_idle", agent: null };
const AGENT_COMMANDS: Readonly<Record<string, ReadonlySet<string>>> =
  Object.fromEntries(
    AGENT_PROVIDER_MANIFEST_LIST.flatMap((manifest) =>
      listAllAgentCommandNames(manifest.id).map((name) => [
        name,
        new Set([name]),
      ]),
    ),
  );

interface TerminalStatePublishContext {
  projectId: string | null;
  reason: TerminalStateChangeReason;
}

export class TerminalStateService {
  constructor(
    private readonly store: TerminalStateStore,
    private readonly eventService?: TerminalEventService,
    private readonly onStateChange?: (
      terminalSessionId: string,
      state: TerminalState,
    ) => void,
  ) {}

  notifyPi(terminalSessionId: string, projectId: string, title: string): void {
    this.eventService?.record({ kind: "terminal_notification", terminalSessionId, projectId,
      payload: { source: "pi", level: "warning", title } });
  }

  setShellActiveCommand(
    terminalSessionId: string,
    sessionSnapshot: TerminalStateSessionSnapshot,
    context?: TerminalStatePublishContext,
  ): TerminalState {
    const agent = getTerminalSessionAgent(sessionSnapshot);
    if (sessionSnapshot.status === "exited" || !agent) {
      return this.setAndPublish(terminalSessionId, SHELL_IDLE, context);
    }

    const stored = this.store.get(terminalSessionId);
    const persisted = sessionSnapshot.terminalState;
    return this.setAndPublish(
      terminalSessionId,
      resolveStoredAgentState(stored, agent) ??
        resolveStoredAgentState(persisted, agent) ??
        createAgentState(agent, "agent_starting"),
      context,
    );
  }

  setAgentStarting(
    terminalSessionId: string,
    agent: TerminalAgentKind,
    context?: Partial<TerminalStatePublishContext>,
  ): TerminalState {
    const publishContext = context
      ? {
          projectId: context.projectId ?? null,
          reason: context.reason ?? "metadata",
        }
      : undefined;
    return this.setAndPublish(
      terminalSessionId,
      createAgentState(agent, "agent_starting"),
      publishContext,
    );
  }

  setAgentIdle(
    terminalSessionId: string,
    agent: TerminalAgentKind,
    context?: Partial<TerminalStatePublishContext>,
  ): TerminalState {
    const publishContext = context
      ? {
          projectId: context.projectId ?? null,
          reason: context.reason ?? "metadata",
        }
      : undefined;
    return this.setAndPublish(
      terminalSessionId,
      createAgentState(agent, "agent_idle"),
      publishContext,
    );
  }

  setAgentRunning(
    terminalSessionId: string,
    agent: TerminalAgentKind,
    context?: Partial<TerminalStatePublishContext>,
  ): TerminalState {
    const publishContext = context
      ? {
          projectId: context.projectId ?? null,
          reason: context.reason ?? "metadata",
        }
      : undefined;
    return this.setAndPublish(
      terminalSessionId,
      createAgentState(agent, "agent_running"),
      publishContext,
    );
  }

  handleAgentHook(
    terminalSessionId: string,
    agent: TerminalAgentKind,
    hookEvent: AgentHookStateEvent,
    context?: Partial<TerminalStatePublishContext>,
  ): TerminalState {
    const publishContext = context
      ? {
          projectId: context.projectId ?? null,
          reason: context.reason ?? "agent_hook",
        }
      : undefined;

    return this.setAndPublish(
      terminalSessionId,
      resolveAgentHookTerminalState(agent, hookEvent),
      publishContext,
    );
  }

  setAggregatedPanelAgentHookState(
    terminalSessionId: string,
    terminalState: TerminalState,
    projectId: string | null,
  ): TerminalState {
    return this.setAndPublish(terminalSessionId, terminalState, {
      projectId,
      reason: "agent_hook",
    });
  }

  setAggregatedPanelState(
    terminalSessionId: string,
    terminalState: TerminalState,
    context: TerminalStatePublishContext,
  ): TerminalState {
    return this.setAndPublish(terminalSessionId, terminalState, context);
  }

  fallbackRunningToIdleOnUserInterrupt(
    terminalSessionId: string,
    sessionSnapshot: TerminalStateSessionSnapshot,
    context: { projectId: string | null },
  ): TerminalState | null {
    const current = this.getCurrent(terminalSessionId, sessionSnapshot);
    if (current.state !== "agent_running" || !current.agent) {
      return null;
    }
    return this.setAndPublish(
      terminalSessionId,
      createAgentState(current.agent, "agent_idle"),
      {
        projectId: context.projectId,
        reason: "user_interrupt",
      },
    );
  }

  peekStored(terminalSessionId: string): TerminalState | null {
    return this.store.get(terminalSessionId);
  }

  getCurrent(
    terminalSessionId: string,
    sessionSnapshot: TerminalStateSessionSnapshot | undefined,
  ): TerminalState {
    if (!sessionSnapshot || sessionSnapshot.status === "exited") {
      return SHELL_IDLE;
    }

    const agent = getTerminalSessionAgent(sessionSnapshot);
    if (!agent) {
      return SHELL_IDLE;
    }

    const stored = this.store.get(terminalSessionId);
    const agentState =
      resolveStoredAgentState(stored, agent) ??
      resolveStoredAgentState(sessionSnapshot.terminalState, agent);
    if (agentState) {
      return agentState;
    }
    return createAgentState(agent, "agent_starting");
  }

  private setAndPublish(
    terminalSessionId: string,
    next: TerminalState,
    context: TerminalStatePublishContext | undefined,
  ): TerminalState {
    const previous = this.store.get(terminalSessionId) ?? SHELL_IDLE;
    const saved = this.store.set(terminalSessionId, next);
    const changed =
      previous.state !== next.state || previous.agent !== next.agent;
    if (changed) {
      this.onStateChange?.(terminalSessionId, next);
    }
    if (context && changed) {
      this.eventService?.record({
        kind: "terminal_state_changed",
        terminalSessionId,
        projectId: context.projectId,
        payload: {
          previous,
          next,
          reason: context.reason,
        },
      });
    }
    return saved;
  }
}

function resolveStoredAgentState(
  state: TerminalState | null | undefined,
  agent: TerminalAgentKind,
): TerminalState | null {
  return state?.agent === agent && state.state !== "shell_idle"
    ? state
    : null;
}

export function isCodexSession(
  sessionSnapshot: Pick<TerminalSessionRecord, "activeCommand">,
): boolean {
  return getTerminalSessionAgent(sessionSnapshot) === "codex";
}

export function isCodexActiveCommand(activeCommand: string | null): boolean {
  return getAgentForCommand(activeCommand) === "codex";
}

export function getTerminalSessionAgent(
  sessionSnapshot: Pick<TerminalSessionRecord, "activeCommand">,
): TerminalAgentKind | null {
  return getAgentForCommand(sessionSnapshot.activeCommand);
}

export function getAgentForCommand(
  activeCommand: string | null,
): TerminalAgentKind | null {
  if (!activeCommand) {
    return null;
  }
  const basename = getExecutableCommandName(activeCommand);
  if (!basename) {
    return null;
  }
  for (const [agent, commands] of Object.entries(AGENT_COMMANDS)) {
    if (commands.has(basename)) {
      return agent as TerminalAgentKind;
    }
  }
  return null;
}

export function aggregatePanelTerminalState(
  panels: TerminalStatePanelSnapshot[],
): TerminalState {
  const runningPanels = panels.filter((panel) => panel.status === "running");
  const agentPanels = runningPanels
    .map((panel) => ({
      agent: panel.terminalState?.agent ?? getAgentForCommand(panel.activeCommand),
      state: panel.terminalState?.state,
    }))
    .filter(
      (panel): panel is {
        agent: TerminalAgentKind;
        state: TerminalState["state"] | undefined;
      } => Boolean(panel.agent),
    );

  const runningAgentPanel = agentPanels.find(
    (panel) => panel.state === "agent_running",
  );
  if (runningAgentPanel) {
    return createAgentState(runningAgentPanel.agent, "agent_running");
  }

  const startingAgentPanel = agentPanels.find(
    (panel) => panel.state === "agent_starting",
  );
  if (startingAgentPanel) {
    return createAgentState(startingAgentPanel.agent, "agent_starting");
  }

  const idleAgentPanel = agentPanels[0];
  if (idleAgentPanel) {
    return createAgentState(idleAgentPanel.agent, "agent_idle");
  }

  return SHELL_IDLE;
}

export function resolveAgentHookTerminalState(
  agent: TerminalAgentKind,
  hookEvent: AgentHookStateEvent,
): TerminalState {
  return createAgentState(
    agent,
    hookEvent === "UserPromptSubmit" ? "agent_running" : "agent_idle",
  );
}

function createAgentState(
  agent: TerminalAgentKind,
  state: "agent_starting" | "agent_idle" | "agent_running",
): TerminalState {
  return { state, agent };
}

export interface UserInterruptPanelManager {
  listPanels(terminalSessionId: string): TerminalPanelRecord[];
  updatePanelTerminalState(
    panelId: string,
    terminalState: TerminalState,
    operationId?: string | null,
  ): Promise<TerminalPanelRecord | undefined>;
}

/**
 * Drops a currently `agent_running` panel or session back to `agent_idle` when
 * a real user sends an unambiguous standalone interrupt key (`\x03` / `\x1b`).
 * Intentionally does NOT touch `completionRevision` or fire completion notices;
 * any subsequent authoritative CLI hook continues to take precedence.
 */
export async function applyUserInterruptTerminalStateFallback(params: {
  terminalSessionManager: UserInterruptPanelManager;
  terminalStateService?: TerminalStateService;
  session: Pick<
    TerminalSessionRecord,
    "id" | "projectId" | "activeCommand" | "status" | "terminalState"
  >;
  panel?: TerminalPanelRecord;
}): Promise<boolean> {
  const { terminalSessionManager, terminalStateService, session, panel } = params;
  if (!terminalStateService || session.status !== "running") {
    return false;
  }
  if (panel) {
    if (
      panel.status !== "running" ||
      panel.terminalState?.state !== "agent_running" ||
      !panel.terminalState.agent
    ) {
      return false;
    }
    const nextPanelState = createAgentState(
      panel.terminalState.agent,
      "agent_idle",
    );
    await terminalSessionManager.updatePanelTerminalState(
      panel.id,
      nextPanelState,
    );
    const aggregated = aggregatePanelTerminalState(
      terminalSessionManager.listPanels(session.id),
    );
    terminalStateService.setAggregatedPanelState(session.id, aggregated, {
      projectId: session.projectId,
      reason: "user_interrupt",
    });
    return true;
  }
  return (
    terminalStateService.fallbackRunningToIdleOnUserInterrupt(
      session.id,
      session,
      { projectId: session.projectId },
    ) !== null
  );
}
