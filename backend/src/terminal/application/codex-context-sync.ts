import type { TerminalEventService } from "../state/terminal-event-service";
import { recordPanelEvent, syncSinglePanelMetadataToSession } from "./panel-metadata";
import type { TerminalPanelRecord, TerminalSessionManager, TerminalSessionRecord } from "../manager/manager";
import { shouldSyncPanelSessionTrajectory } from "../manager/trajectory-binding";
import { readCodexContext } from "../runtime/codex-context";
import { invalidateTerminalInput } from "../runtime/input-admission";
import { toDefaultPanelWorkspace, toPanelListItem } from "./payloads";

export function publishCodexPanelStatus(manager: TerminalSessionManager, events: TerminalEventService, session: TerminalSessionRecord, panel?: TerminalPanelRecord): void {
  if (!panel) {
    const workspace = toDefaultPanelWorkspace(session);
    const sessionProjection = manager.stateCoordinator?.getNextProjectionSnapshot(session.id);
    events.record({
      kind: "terminal_panel_updated", terminalSessionId: session.id, projectId: session.projectId,
      payload: { panel: workspace.panels[0]!, workspace, ...(sessionProjection ? { sessionProjection } : {}) },
    });
    return;
  }
  const activePanelId = manager.getPanelWorkspace(session.id)?.activePanelId ?? null;
  recordPanelEvent(manager, events, session, "terminal_panel_updated", { panel: toPanelListItem(panel, activePanelId) });
}

/** Called by the existing pane reconciliation loop; no second runtime or polling owner. */
export async function syncCodexContext(manager: TerminalSessionManager, panel: TerminalPanelRecord): Promise<boolean> {
  const observed = readCodexContext(panel);
  const generation = manager.getPanelAgentOperationGeneration(panel.terminalSessionId, panel.id);
  const context = generation && observed.context?.operationId !== generation.operationId ? null : observed.context;
  if (!observed.managed) {
    const changed = panel.codexContext !== undefined;
    delete panel.codexContext;
    return changed;
  }
  let changed = JSON.stringify(panel.codexContext) !== JSON.stringify(context);
  panel.codexContext = context;
  const session = manager.getSession(panel.terminalSessionId);
  if (changed && session) invalidateTerminalInput(session);
  // The launcher's foreground process can be Node before any startup hook is accepted.
  // Only a live native observation from this operation may identify that wrapper.
  if (session && context?.primaryThreadId && !context.closed && panel.activeCommand === "node") {
    const terminalState = { state: context.displayedThreadId === context.primaryThreadId && context.displayedRunning ? "agent_running" as const : "agent_idle" as const, agent: "codex" as const };
    await manager.upsertPanel({ ...panel, activeCommand: "codex", terminalState });
    await manager.updateSessionMetadata(session.id, { cwd: session.cwd, activeCommand: "codex" });
    changed = true;
  }
  if (context?.primaryThreadId && panel.lastThreadId !== context.primaryThreadId) {
    if (
      shouldSyncPanelSessionTrajectory(manager, panel.terminalSessionId, panel) &&
      typeof manager.syncSessionThreadTrajectory === "function"
    ) {
      await manager
        .syncSessionThreadTrajectory(panel.terminalSessionId, context.primaryThreadId, {
          priorThreadHint: panel.threadId ?? panel.lastThreadId,
        })
        .catch(() => undefined);
    }
    await manager.updatePanelThreadId(panel.id, context.primaryThreadId, "codex", context.operationId);
    await manager.updatePanelLastThread(panel.id, context.primaryThreadId, context.displayedThreadId === context.primaryThreadId && context.displayedRunning ? "running" : "idle", new Date(), "codex", context.operationId);
  }
  return changed;
}

export async function observeCodexPane(manager: TerminalSessionManager, events: TerminalEventService, sessionId: string, paneId: string): Promise<void> {
  const session = manager.getSession(sessionId);
  const panels = manager.listPanels(sessionId);
  const panel = panels.find((candidate) => candidate.tmuxPaneId === paneId);
  if (!session || !panel || !(await syncCodexContext(manager, panel))) return;
  if (panels.filter((candidate) => candidate.status === "running").length === 1)
    await syncSinglePanelMetadataToSession(manager, session, manager.getPanel(panel.id) ?? panel);
  publishCodexPanelStatus(manager, events, session, manager.getPanel(panel.id) ?? panel);
}
