import type { TerminalSessionStateProjection } from "@runweave/shared/terminal/events";
import type { TerminalProgramStatus } from "@runweave/shared/terminal/program-status";
import type {
  TerminalState,
  TerminalStateChangeReason,
} from "@runweave/shared/terminal/state";
import type {
  TerminalPanelRecord,
  TerminalSessionRecord,
} from "../manager/records";
import type { TerminalEventService } from "./terminal-event-service";
import type { TerminalStateService } from "./terminal-state-service";

/**
 * Restricted low-level mutation port for terminal state.
 * Only `backend/src/bootstrap/` and `backend/src/terminal/state/` may import
 * this module (enforced by `scripts/architecture/import-graph.mjs`).
 */
export interface TerminalStateMutationTarget {
  getSession(terminalSessionId: string): TerminalSessionRecord | undefined;
  getPanel(panelId: string): TerminalPanelRecord | undefined;
  listPanels(terminalSessionId: string): TerminalPanelRecord[];
  getPanelWorkspace(terminalSessionId: string): {
    terminalSessionId: string;
    activePanelId: string;
    panelIds: string[];
    renderMode: "tmux-native";
  } | undefined;
  updateSessionTerminalState(
    terminalSessionId: string,
    terminalState: TerminalState,
  ): Promise<TerminalSessionRecord | undefined>;
  __mutatePanelTerminalStateInternal(
    panelId: string,
    terminalState: TerminalState,
    operationId?: string | null,
  ): Promise<TerminalPanelRecord | undefined>;
  __mutatePanelProgramStatusInternal(
    panelId: string,
    status?: Pick<TerminalProgramStatus, "state" | "kind">,
  ): boolean;
  __mutateSessionProgramStatusInternal(
    terminalSessionId: string,
    status?: Omit<TerminalProgramStatus, "source">,
  ): boolean;
}

export interface TerminalStateMutationPort {
  readonly manager: TerminalStateMutationTarget;
  readonly stateService?: TerminalStateService;
  readonly eventService?: TerminalEventService;
  writePanelTerminalState(
    panelId: string,
    terminalState: TerminalState,
    operationId?: string | null,
  ): Promise<TerminalPanelRecord | undefined>;
  writeSessionTerminalState(
    terminalSessionId: string,
    terminalState: TerminalState,
  ): Promise<TerminalSessionRecord | undefined>;
  writePanelProgramStatus(
    panelId: string,
    status?: Pick<TerminalProgramStatus, "state" | "kind">,
  ): boolean;
  writeSessionProgramStatus(
    terminalSessionId: string,
    status?: Omit<TerminalProgramStatus, "source">,
  ): boolean;
  commitSessionState(
    terminalSessionId: string,
    next: TerminalState,
    context?: {
      projectId: string | null;
      reason: TerminalStateChangeReason;
      sessionProjection?: TerminalSessionStateProjection;
      forceEmit?: boolean;
    },
  ): TerminalState;
}

export function createTerminalStateMutationPort(deps: {
  manager: TerminalStateMutationTarget;
  stateService?: TerminalStateService;
  eventService?: TerminalEventService;
}): TerminalStateMutationPort {
  return {
    manager: deps.manager,
    stateService: deps.stateService,
    eventService: deps.eventService,
    writePanelTerminalState(panelId, terminalState, operationId) {
      return deps.manager.__mutatePanelTerminalStateInternal(
        panelId,
        terminalState,
        operationId,
      );
    },
    writeSessionTerminalState(terminalSessionId, terminalState) {
      return deps.manager.updateSessionTerminalState(
        terminalSessionId,
        terminalState,
      );
    },
    writePanelProgramStatus(panelId, status) {
      return deps.manager.__mutatePanelProgramStatusInternal(panelId, status);
    },
    writeSessionProgramStatus(terminalSessionId, status) {
      return deps.manager.__mutateSessionProgramStatusInternal(
        terminalSessionId,
        status,
      );
    },
    commitSessionState(terminalSessionId, next, context) {
      if (deps.stateService) {
        return deps.stateService.__commitStateFromCoordinator(
          terminalSessionId,
          next,
          context,
        );
      }
      return next;
    },
  };
}
