import type { AttentionSlot } from "@runweave/shared/attention";
import type { TerminalProgramStatusState } from "@runweave/shared/terminal/program-status";
import type {
  TerminalAgentKind,
  TerminalState,
} from "@runweave/shared/terminal/state";
import type {
  TerminalSendAndWaitResponse,
  TerminalWaitErrorCode,
  TerminalWaitTargetState,
} from "@runweave/shared/terminal/wait";
import type {
  TerminalPanelRecord,
  TerminalSessionManager,
  TerminalSessionRecord,
} from "../manager/manager";
import {
  aggregatePanelTerminalState,
  type TerminalStateService,
} from "../state/terminal-state-service";
import { resolveEffectiveTerminalState } from "./terminal-state-projection";

export interface TargetOccupantIdentity {
  agent: TerminalAgentKind | null;
  instanceId: string | null;
}

export interface TargetObservation {
  exited: boolean;
  terminalState: TerminalState;
  occupant: TargetOccupantIdentity;
  oscState: TerminalProgramStatusState | null;
  blockingSlot: AttentionSlot | null;
  activeSlot: AttentionSlot | null;
  isRunningActivity: boolean;
  isStarting: boolean;
  isBlocked: boolean;
}

export function buildSendWaitResponse(params: {
  operationId: string;
  terminalSessionId: string;
  panelId: string | null;
  inputAccepted: boolean;
  startedAt: number;
  obs: TargetObservation;
  outcome: TerminalSendAndWaitResponse["outcome"];
  matchedState: TerminalWaitTargetState | null;
  code?: TerminalSendAndWaitResponse["code"];
  note?: string;
}): TerminalSendAndWaitResponse {
  const slot = params.obs.blockingSlot ?? params.obs.activeSlot;
  return {
    operationId: params.operationId,
    terminalSessionId: params.terminalSessionId,
    panelId: params.panelId,
    inputAccepted: params.inputAccepted,
    outcome: params.outcome,
    ...(params.code ? { code: params.code } : {}),
    matchedState: params.matchedState,
    terminalState: params.obs.terminalState,
    attentionState: slot?.state ?? null,
    ...(slot?.actionKind ? { attentionActionKind: slot.actionKind } : {}),
    elapsedMs: Math.max(0, Date.now() - params.startedAt),
    ...(params.note ? { note: params.note } : {}),
  };
}

export function resolveTargetPanelState(
  manager: TerminalSessionManager,
  stateService: TerminalStateService | undefined,
  session: TerminalSessionRecord,
  panel: TerminalPanelRecord | null,
): TerminalState {
  if (!panel) {
    return (
      resolveEffectiveTerminalState(manager, stateService, session) ?? {
        state: "shell_idle",
        agent: null,
      }
    );
  }
  if (panel.terminalState) {
    return panel.terminalState;
  }
  if (manager.listPanels(session.id).length <= 1 && stateService) {
    return stateService.getCurrent(session.id, session);
  }
  return aggregatePanelTerminalState([panel]);
}

export function readTargetOccupantIdentity(
  session: TerminalSessionRecord,
  panel: TerminalPanelRecord | null,
  terminalState: TerminalState,
): TargetOccupantIdentity {
  const agent = terminalState.agent;
  if (!agent) {
    return { agent: null, instanceId: null };
  }
  const source = panel ?? session;
  switch (agent) {
    case "claude":
      return { agent, instanceId: source.claude?.instanceId ?? null };
    case "agy":
      return { agent, instanceId: source.agy?.instanceId ?? null };
    case "pi":
      return { agent, instanceId: source.pi?.instanceId ?? null };
    case "codex":
      return {
        agent,
        instanceId:
          panel?.codexContext && !panel.codexContext.closed
            ? panel.codexContext.generation
            : null,
      };
    default:
      return { agent, instanceId: null };
  }
}

export class PinnedOccupantTracker {
  private agent: TerminalAgentKind | null;
  private instanceId: string | null;

  constructor(initial: TargetOccupantIdentity) {
    this.agent = initial.agent;
    this.instanceId = initial.instanceId;
  }

  hasPinnedAgent(): boolean {
    return this.agent !== null;
  }

  pinFromActivity(occupant: TargetOccupantIdentity): void {
    if (this.agent === null && occupant.agent !== null) {
      this.agent = occupant.agent;
      this.instanceId = occupant.instanceId;
      return;
    }
    if (
      this.agent !== null &&
      this.instanceId === null &&
      occupant.agent === this.agent &&
      occupant.instanceId !== null
    ) {
      this.instanceId = occupant.instanceId;
    }
  }

  observe(
    occupant: TargetOccupantIdentity,
    terminalState: TerminalState,
  ): {
    code: Extract<TerminalWaitErrorCode, "AGENT_EXITED" | "AGENT_REPLACED">;
    note: string;
  } | null {
    this.pinFromActivity(occupant);
    if (this.agent === null) {
      return null;
    }
    if (occupant.agent !== null && occupant.agent !== this.agent) {
      return {
        code: "AGENT_REPLACED",
        note: `目标面板中的 Agent 已由 ${this.agent} 切换为 ${occupant.agent}。`,
      };
    }
    if (
      this.instanceId !== null &&
      occupant.instanceId !== null &&
      occupant.instanceId !== this.instanceId
    ) {
      return {
        code: "AGENT_REPLACED",
        note: "目标面板中的 Agent 进程实例已更替，原轮次不再有效。",
      };
    }
    if (terminalState.state === "shell_idle" || terminalState.agent === null) {
      return {
        code: "AGENT_EXITED",
        note: "Agent 已退出并回到 Shell 提示符，未进入可继续对话的空闲态。",
      };
    }
    return null;
  }
}
