import type { ScheduledRun } from "@runweave/shared/scheduled-tasks";
import type { TerminalSessionCreationOptions } from "../../terminal/application/create-session";
import { resolveConversationTarget } from "../../terminal/application/conversation";
import {
  isMissingTerminalRuntimeError,
  sendInputToSession,
} from "../../terminal/application/input-dispatcher";
import { buildPaneTarget } from "../../terminal/application/panel-common";
import { resolveEffectivePanelActiveCommand } from "../../terminal/application/panel-metadata";
import type { TerminalSessionManager } from "../../terminal/manager/manager";
import { getAgentForCommand } from "../../terminal/state/terminal-state-service";
import type { TmuxService } from "../../terminal/tmux/service";
import {
  stopTerminalChildren,
  terminalChildren,
  type OwnedTerminalProcess,
} from "./terminal-processes";

export type ScheduledTerminalStopReconciliation =
  | "stopped"
  | "taken_over"
  | "still_running";

export async function interruptScheduledTerminal(params: {
  manager: TerminalSessionManager;
  options: TerminalSessionCreationOptions;
  tmuxService: TmuxService | undefined;
  sessionId: string;
  panelId: string;
  operationId: string;
  threadId: string;
  target: ReturnType<typeof buildPaneTarget>;
  takenOver: () => boolean;
}): Promise<boolean> {
  const { manager, tmuxService, sessionId, panelId, operationId, threadId } =
    params;
  const session = manager.getSession(sessionId);
  const panel = manager.getPanel(panelId);
  if (!session || session.status !== "running" || !panel || !tmuxService) {
    return true;
  }
  const owned = (): boolean => {
    const current = resolveConversationTarget(manager, sessionId, panelId).target;
    return (
      !params.takenOver() &&
      manager.matchesPanelAgentOperationGeneration(
        sessionId,
        panelId,
        operationId,
        "codex",
      ) &&
      (!threadId ||
        !current ||
        (current.provider === "codex" && current.threadId === threadId))
    );
  };
  if (!owned()) return false;

  const panes = await tmuxService.listPanes(params.target).catch((error) => {
    if (isMissingTerminalRuntimeError(error)) return [];
    throw error;
  });
  const pane = panes.find((item) => item.paneId === params.target.paneId);
  if (!pane) return !params.takenOver();

  let panePid: number;
  try {
    panePid = await tmuxService.readPaneProcessId(params.target);
  } catch (error) {
    if (isMissingTerminalRuntimeError(error)) return !params.takenOver();
    throw error;
  }
  const children = await terminalChildren(panePid);
  if (!owned()) return false;

  const agentExited = Boolean(
    pane.agentPrepareExit?.startsWith(`exit:${operationId}:`),
  );
  const liveAgent = getAgentForCommand(
    resolveEffectivePanelActiveCommand(pane, panel.activeCommand),
  );
  // Interrupt the original Codex turn when it is still active in the pane, then
  // terminate its private process tree. If Codex already exited back to the
  // shell (or exits mid-interrupt), skip Escape and still stop lingering children.
  if (!agentExited && liveAgent === "codex") {
    try {
      await sendInputToSession(
        manager,
        {
          ...params.options,
          supervisorInput: true,
          handoffAgent: "codex",
          validateSupervisorTarget: () => {
            if (!owned()) throw new Error("provider_terminal_taken_over");
          },
        },
        session,
        "\u001b",
        "raw",
        undefined,
        params.target,
      );
    } catch {
      if (!owned()) return false;
    }
  }

  if (!owned()) return false;
  let afterInterrupt: OwnedTerminalProcess[] = [];
  try {
    afterInterrupt = await terminalChildren(panePid);
  } catch (error) {
    if (children.length === 0) {
      const stillPresent = await tmuxService
        .listPanes(params.target)
        .then((items) =>
          items.some((item) => item.paneId === params.target.paneId),
        )
        .catch(() => false);
      if (stillPresent) throw error;
    }
  }
  if (!owned()) return false;
  await stopTerminalChildren([...children, ...afterInterrupt]);
  return !params.takenOver();
}

export async function reconcileScheduledTerminalStop(params: {
  manager: TerminalSessionManager;
  options: TerminalSessionCreationOptions;
  run: ScheduledRun;
  forceStop?: boolean;
}): Promise<ScheduledTerminalStopReconciliation> {
  const binding = params.run.terminalBinding;
  const tmuxService = params.options.tmuxService;
  if (!binding || !tmuxService) return "stopped";

  const session = params.manager.getSession(binding.terminalSessionId);
  const panel = params.manager.getPanel(binding.panelId);
  if (
    !session ||
    session.status !== "running" ||
    !panel ||
    session.runtimeKind !== "tmux"
  ) {
    return "stopped";
  }

  const target = buildPaneTarget(session, tmuxService, panel);
  const panes = await tmuxService
    .listPanes(target)
    .catch((error) => (isMissingTerminalRuntimeError(error) ? [] : null));
  if (panes === null) return "still_running";
  const pane = panes.find((item) => item.paneId === target.paneId);
  if (!pane) return "stopped";

  const operationId =
    params.run.executionLease?.kind === "quick-input-terminal"
      ? params.run.executionLease.operationId
      : undefined;
  const threadId = params.run.threadRef?.threadId ?? "";
  const isTakenOver = (livePane: typeof pane): boolean => {
    const currentPanel = params.manager.getPanel(panel.id);
    const currentTarget = resolveConversationTarget(
      params.manager,
      session.id,
      panel.id,
    ).target;
    const generation = params.manager.getPanelAgentOperationGeneration(
      session.id,
      panel.id,
    );
    const liveAgent = getAgentForCommand(
      resolveEffectivePanelActiveCommand(
        livePane,
        currentPanel?.activeCommand ?? panel.activeCommand,
      ),
    );
    return Boolean(
      (generation &&
        (generation.provider !== "codex" ||
          (operationId && generation.operationId !== operationId))) ||
        (operationId &&
          livePane.agentPrepareExit &&
          livePane.agentPrepareExit !== `pending:${operationId}` &&
          !livePane.agentPrepareExit.startsWith(`exit:${operationId}:`)) ||
        (threadId &&
          currentTarget &&
          (currentTarget.provider !== "codex" ||
            currentTarget.threadId !== threadId)) ||
        (liveAgent && liveAgent !== "codex"),
    );
  };
  if (isTakenOver(pane)) return "taken_over";

  let panePid: number;
  try {
    panePid = await tmuxService.readPaneProcessId(target);
  } catch (error) {
    return isMissingTerminalRuntimeError(error) ? "stopped" : "still_running";
  }
  let children: OwnedTerminalProcess[];
  try {
    children = await terminalChildren(panePid);
  } catch {
    return "still_running";
  }
  if (children.length === 0) return "stopped";
  if (!params.forceStop) return "still_running";

  const agentExited = Boolean(
    operationId && pane.agentPrepareExit?.startsWith(`exit:${operationId}:`),
  );
  const liveAgent = getAgentForCommand(
    resolveEffectivePanelActiveCommand(pane, panel.activeCommand),
  );
  if (!agentExited && liveAgent === "codex") {
    try {
      await sendInputToSession(
        params.manager,
        {
          ...params.options,
          supervisorInput: true,
          handoffAgent: "codex",
          validateSupervisorTarget: () => {
            if (isTakenOver(pane)) {
              throw new Error("provider_terminal_taken_over");
            }
          },
        },
        session,
        "\u001b",
        "raw",
        undefined,
        target,
      );
    } catch {
      if (isTakenOver(pane)) return "taken_over";
    }
  }

  let afterInterrupt: OwnedTerminalProcess[] = [];
  try {
    afterInterrupt = await terminalChildren(panePid);
  } catch {
    if (children.length === 0) {
      const stillPresent = await tmuxService
        .listPanes(target)
        .then((items) => items.some((item) => item.paneId === target.paneId))
        .catch(() => false);
      if (stillPresent) return "still_running";
    }
  }
  const latestPane = await tmuxService
    .listPanes(target)
    .then((items) => items.find((item) => item.paneId === target.paneId))
    .catch(() => undefined);
  if (latestPane && isTakenOver(latestPane)) return "taken_over";

  try {
    await stopTerminalChildren([...children, ...afterInterrupt]);
    return "stopped";
  } catch {
    return "still_running";
  }
}
