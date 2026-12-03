import type { TerminalSessionStateProjection } from "@runweave/shared/terminal/events";
import type { TerminalProgramStatus } from "@runweave/shared/terminal/program-status";
import { resolveEffectiveSessionProjection } from "@runweave/shared/terminal/state-projection";
import type {
  TerminalAgentKind,
  TerminalState,
  TerminalStateChangeReason,
} from "@runweave/shared/terminal/state";
import type {
  TerminalPanelRecord,
  TerminalSessionRecord,
} from "../manager/records";
import {
  aggregatePanelTerminalState,
  getTerminalSessionAgent,
} from "./terminal-state-service";
import { projectionsEqualForTrace } from "./terminal-state-trace-helpers";
import {
  createTerminalStateMutationPort,
  type TerminalStateMutationPort,
  type TerminalStateMutationTarget,
} from "./mutation-port";
import type { TerminalEventService } from "./terminal-event-service";
import type { TerminalStateService } from "./terminal-state-service";

const SHELL_IDLE: TerminalState = { state: "shell_idle", agent: null };

/**
 * Single authoritative write coordinator for all terminal state and OSC 7501
 * program status transitions. Enforces invariants I1–I4 & I7 and maintains
 * monotonic per-session projection revisions.
 */
export class TerminalStateCoordinator {
  private readonly revisions = new Map<string, number>();
  private readonly lastProjections = new Map<
    string,
    TerminalSessionStateProjection
  >();

  constructor(private readonly port: TerminalStateMutationPort) {}

  getProjectionRevision(terminalSessionId: string): number {
    return this.revisions.get(terminalSessionId) ?? 0;
  }

  computeSessionProjection(
    terminalSessionId: string,
    overrideTerminalState?: TerminalState,
  ): TerminalSessionStateProjection {
    const session = this.port.manager.getSession(terminalSessionId);
    const panels = this.port.manager.listPanels(terminalSessionId);
    const activePanelId =
      this.port.manager.getPanelWorkspace(terminalSessionId)?.activePanelId ??
      null;
    const currentRev = this.getProjectionRevision(terminalSessionId);
    if (!session || session.status === "exited") {
      return resolveEffectiveSessionProjection("exited", [], undefined, SHELL_IDLE, currentRev);
    }
    const projectablePanels = panels.map((panel) => ({
      panelId: panel.id,
      status: panel.status,
      focused: Boolean(activePanelId && panel.id === activePanelId),
      activeCommand: panel.activeCommand,
      terminalState: panel.terminalState,
      programStatus: panel.oscProgramStatus,
    }));
    const fallbackState =
      overrideTerminalState ??
      this.port.stateService?.getCurrent(terminalSessionId, session) ??
      session.terminalState ??
      SHELL_IDLE;
    return resolveEffectiveSessionProjection(
      "running",
      projectablePanels,
      session.oscProgramStatus,
      fallbackState,
      currentRev,
    );
  }

  private advanceProjection(
    terminalSessionId: string,
    overrideTerminalState?: TerminalState,
  ): { projection: TerminalSessionStateProjection; changed: boolean } {
    const previous = this.lastProjections.get(terminalSessionId);
    const candidate = this.computeSessionProjection(
      terminalSessionId,
      overrideTerminalState,
    );
    const changed = !previous || !projectionsEqualForTrace(previous, candidate);
    const nextRevision = changed
      ? Math.max((previous?.revision ?? 0) + 1, this.getProjectionRevision(terminalSessionId) + 1)
      : Math.max(previous?.revision ?? 0, this.getProjectionRevision(terminalSessionId));
    const projection: TerminalSessionStateProjection = {
      ...candidate,
      revision: nextRevision,
    };
    this.revisions.set(terminalSessionId, nextRevision);
    this.lastProjections.set(terminalSessionId, projection);
    return { projection, changed };
  }

  async setPanelTerminalState(params: {
    terminalSessionId: string;
    panelId: string;
    terminalState: TerminalState;
    reason: TerminalStateChangeReason;
    operationId?: string | null;
    clearOsc?: boolean;
  }): Promise<{
    panel: TerminalPanelRecord | undefined;
    sessionState: TerminalState;
    projection: TerminalSessionStateProjection;
  }> {
    const session = this.port.manager.getSession(params.terminalSessionId);
    if (!session || session.status === "exited") {
      const { projection } = this.advanceProjection(
        params.terminalSessionId,
        SHELL_IDLE,
      );
      return { panel: undefined, sessionState: SHELL_IDLE, projection };
    }

    const panel = await this.port.writePanelTerminalState(
      params.panelId,
      params.terminalState,
      params.operationId,
    );
    if (
      panel &&
      (params.clearOsc ||
        (panel.oscProgramStatus && params.terminalState.agent !== "codex"))
    ) {
      this.port.writePanelProgramStatus(panel.id, undefined);
    }

    const panels = this.port.manager.listPanels(params.terminalSessionId);
    const activePanelId =
      this.port.manager.getPanelWorkspace(params.terminalSessionId)
        ?.activePanelId ?? null;
    const aggregated = aggregatePanelTerminalState(panels, activePanelId);
    const { projection } = this.advanceProjection(
      params.terminalSessionId,
      aggregated,
    );
    const committed = this.port.commitSessionState(
      params.terminalSessionId,
      aggregated,
      {
        projectId: session.projectId,
        reason: params.reason,
        sessionProjection: projection,
      },
    );
    await this.port.writeSessionTerminalState(
      params.terminalSessionId,
      committed,
    );
    return { panel, sessionState: committed, projection };
  }

  async setSessionTerminalState(params: {
    terminalSessionId: string;
    terminalState: TerminalState;
    reason: TerminalStateChangeReason;
    clearOsc?: boolean;
  }): Promise<{
    sessionState: TerminalState;
    projection: TerminalSessionStateProjection;
  }> {
    const session = this.port.manager.getSession(params.terminalSessionId);
    if (!session || session.status === "exited") {
      const { projection } = this.advanceProjection(
        params.terminalSessionId,
        SHELL_IDLE,
      );
      const committed = this.port.commitSessionState(
        params.terminalSessionId,
        SHELL_IDLE,
        {
          projectId: session?.projectId ?? null,
          reason: "exit",
          sessionProjection: projection,
        },
      );
      return { sessionState: committed, projection };
    }
    if (
      params.clearOsc ||
      (session.oscProgramStatus && params.terminalState.agent !== "codex")
    ) {
      this.port.writeSessionProgramStatus(params.terminalSessionId, undefined);
    }
    const { projection } = this.advanceProjection(
      params.terminalSessionId,
      params.terminalState,
    );
    const committed = this.port.commitSessionState(
      params.terminalSessionId,
      params.terminalState,
      {
        projectId: session.projectId,
        reason: params.reason,
        sessionProjection: projection,
      },
    );
    await this.port.writeSessionTerminalState(
      params.terminalSessionId,
      committed,
    );
    return { sessionState: committed, projection };
  }

  syncSessionFromMetadata(
    terminalSessionId: string,
    sessionSnapshot?: Pick<
      TerminalSessionRecord,
      "activeCommand" | "status" | "terminalState" | "projectId"
    >,
    reason?: TerminalStateChangeReason,
  ): {
    sessionState: TerminalState;
    projection: TerminalSessionStateProjection;
  } {
    const session =
      this.port.manager.getSession(terminalSessionId) ?? sessionSnapshot;
    if (!session || session.status === "exited") {
      const { projection } = this.advanceProjection(
        terminalSessionId,
        SHELL_IDLE,
      );
      const committed = this.port.commitSessionState(
        terminalSessionId,
        SHELL_IDLE,
        {
          projectId: session?.projectId ?? null,
          reason: "exit",
          sessionProjection: projection,
        },
      );
      return { sessionState: committed, projection };
    }

    const runningPanels = this.port.manager
      .listPanels(terminalSessionId)
      .filter((panel) => panel.status === "running");
    const activePanelId =
      this.port.manager.getPanelWorkspace(terminalSessionId)?.activePanelId ??
      null;
    let nextState: TerminalState;
    if (runningPanels.length > 0) {
      nextState = aggregatePanelTerminalState(runningPanels, activePanelId);
    } else {
      const agent = getTerminalSessionAgent(session);
      if (!agent) {
        nextState = SHELL_IDLE;
      } else {
        const stored = this.port.stateService?.peekStored(terminalSessionId);
        const persisted = session.terminalState;
        const resolved =
          stored?.agent === agent && stored.state !== "shell_idle"
            ? stored
            : persisted?.agent === agent && persisted.state !== "shell_idle"
              ? persisted
              : ({ state: "agent_starting", agent } satisfies TerminalState);
        nextState = resolved;
      }
    }

    const { projection } = this.advanceProjection(terminalSessionId, nextState);
    const committed = this.port.commitSessionState(
      terminalSessionId,
      nextState,
      {
        projectId: session.projectId,
        reason: reason ?? "metadata",
        sessionProjection: projection,
      },
    );
    return { sessionState: committed, projection };
  }

  setPanelProgramStatus(
    terminalSessionId: string,
    panelId: string,
    status?: Pick<TerminalProgramStatus, "state" | "kind">,
  ): { changed: boolean; projection: TerminalSessionStateProjection } {
    const session = this.port.manager.getSession(terminalSessionId);
    if (!session || session.status === "exited") {
      const { projection } = this.advanceProjection(
        terminalSessionId,
        SHELL_IDLE,
      );
      return { changed: false, projection };
    }
    const changed = this.port.writePanelProgramStatus(panelId, status);
    const { projection } = this.advanceProjection(terminalSessionId);
    return { changed, projection };
  }

  setSessionProgramStatus(
    terminalSessionId: string,
    status?: Omit<TerminalProgramStatus, "source">,
  ): { changed: boolean; projection: TerminalSessionStateProjection } {
    const session = this.port.manager.getSession(terminalSessionId);
    if (!session || session.status === "exited") {
      const { projection } = this.advanceProjection(
        terminalSessionId,
        SHELL_IDLE,
      );
      return { changed: false, projection };
    }
    const changed = this.port.writeSessionProgramStatus(
      terminalSessionId,
      status,
    );
    const { projection } = this.advanceProjection(terminalSessionId);
    return { changed, projection };
  }

  handleSessionExited(
    terminalSessionId: string,
  ): TerminalSessionStateProjection {
    const session = this.port.manager.getSession(terminalSessionId);
    for (const panel of this.port.manager.listPanels(terminalSessionId)) {
      if (panel.oscProgramStatus) {
        delete panel.oscProgramStatus;
      }
    }
    if (session?.oscProgramStatus) {
      delete session.oscProgramStatus;
    }
    const { projection } = this.advanceProjection(
      terminalSessionId,
      SHELL_IDLE,
    );
    this.port.commitSessionState(terminalSessionId, SHELL_IDLE, {
      projectId: session?.projectId ?? null,
      reason: "exit",
      sessionProjection: projection,
      forceEmit: true,
    });
    return projection;
  }

  async applyUserInterrupt(params: {
    terminalSessionId: string;
    panelId?: string | null;
  }): Promise<boolean> {
    const session = this.port.manager.getSession(params.terminalSessionId);
    if (!session || session.status !== "running") {
      return false;
    }
    if (params.panelId) {
      const panel = this.port.manager.getPanel(params.panelId);
      if (
        !panel ||
        panel.status !== "running" ||
        panel.terminalState?.state !== "agent_running" ||
        !panel.terminalState.agent
      ) {
        return false;
      }
      await this.setPanelTerminalState({
        terminalSessionId: session.id,
        panelId: panel.id,
        terminalState: { state: "agent_idle", agent: panel.terminalState.agent },
        reason: "user_interrupt",
        clearOsc: true,
      });
      return true;
    }
    const current =
      this.port.stateService?.getCurrent(session.id, session) ??
      session.terminalState ??
      SHELL_IDLE;
    if (current.state !== "agent_running" || !current.agent) {
      return false;
    }
    await this.setSessionTerminalState({
      terminalSessionId: session.id,
      terminalState: { state: "agent_idle", agent: current.agent },
      reason: "user_interrupt",
      clearOsc: true,
    });
    return true;
  }

  getNextProjectionSnapshot(
    terminalSessionId: string,
    overrideTerminalState?: TerminalState,
  ): TerminalSessionStateProjection {
    return this.advanceProjection(terminalSessionId, overrideTerminalState)
      .projection;
  }

  setAgentStarting(
    terminalSessionId: string,
    agent: TerminalAgentKind,
    reason: TerminalStateChangeReason = "metadata",
  ): Promise<{
    sessionState: TerminalState;
    projection: TerminalSessionStateProjection;
  }> {
    return this.setSessionTerminalState({
      terminalSessionId,
      terminalState: { state: "agent_starting", agent },
      reason,
    });
  }
}

export function createTerminalStateCoordinator(deps: {
  manager: TerminalStateMutationTarget;
  stateService?: TerminalStateService;
  eventService?: TerminalEventService;
}): TerminalStateCoordinator {
  return new TerminalStateCoordinator(createTerminalStateMutationPort(deps));
}
