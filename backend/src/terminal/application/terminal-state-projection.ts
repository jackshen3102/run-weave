import type { TerminalState } from "@runweave/shared/terminal/state";
import type { TerminalSessionManager } from "../manager/manager";
import {
  aggregatePanelTerminalState,
  type TerminalStateService,
} from "../state/terminal-state-service";

type TerminalSession = NonNullable<
  ReturnType<TerminalSessionManager["getSession"]>
>;

export function resolveEffectiveTerminalState(
  terminalSessionManager: TerminalSessionManager,
  terminalStateService: TerminalStateService,
  session: TerminalSession,
): TerminalState;
export function resolveEffectiveTerminalState(
  terminalSessionManager: TerminalSessionManager,
  terminalStateService: TerminalStateService | undefined,
  session: TerminalSession,
): TerminalState | undefined;
export function resolveEffectiveTerminalState(
  terminalSessionManager: TerminalSessionManager,
  terminalStateService: TerminalStateService | undefined,
  session: TerminalSession,
): TerminalState | undefined {
  if (session.status === "exited") {
    return { state: "shell_idle", agent: null };
  }
  const runningPanels = terminalSessionManager
    .listPanels(session.id)
    .filter((panel) => panel.status === "running");
  if (runningPanels.length > 0) {
    const activePanelId =
      terminalSessionManager.getPanelWorkspace(session.id)?.activePanelId ??
      null;
    return aggregatePanelTerminalState(runningPanels, activePanelId);
  }
  return (
    terminalStateService?.getCurrent(session.id, session) ??
    session.terminalState
  );
}
