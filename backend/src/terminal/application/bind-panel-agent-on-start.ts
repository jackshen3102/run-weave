import type { TerminalAgentKind } from "@runweave/shared/terminal/state";
import type {
  TerminalPanelRecord,
  TerminalSessionManager,
  TerminalSessionRecord,
} from "../manager/manager";

/** Bind the verified launch before a wrapper or synchronous hook becomes the foreground command. */
export async function bindPanelAgentOnStart(
  manager: TerminalSessionManager,
  session: TerminalSessionRecord,
  panel: TerminalPanelRecord,
  agent: TerminalAgentKind,
  syncSessionCommand: boolean,
) {
  await manager.observePanelActiveCommand(
    session.id, panel.id, panel.activeCommand, agent,
  );
  panel.activeCommand = agent;
  await manager.upsertPanel(panel);
  if (syncSessionCommand) {
    await manager.updateSessionMetadata(session.id, {
      cwd: session.cwd,
      activeCommand: agent,
    });
  }
}
