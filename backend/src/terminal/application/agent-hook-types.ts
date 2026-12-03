import type { AgyAgentContext } from "@runweave/shared/terminal/agy-agent";
import type { ClaudeAgentContext } from "@runweave/shared/terminal/claude-agent";
import type {
  AgentHookIgnoreReason,
  AgentHookStateEvent,
} from "@runweave/shared/terminal/events";
import type { PiAgentContext } from "@runweave/shared/terminal/pi-agent";
import type {
  TerminalAgentKind,
  TerminalState,
} from "@runweave/shared/terminal/state";

export interface ProcessTerminalAgentHookInput {
  agy?: AgyAgentContext;
  claude?: ClaudeAgentContext;
  pi?: PiAgentContext;
  terminalSessionId: string;
  operationId?: string | null;
  agent: TerminalAgentKind;
  hookEvent: AgentHookStateEvent;
  toolUseId?: string | null;
  toolName?: string | null;
  query?: string | null;
  activityEventId?: string;
  threadId?: string | null;
  panelId?: string | null;
  tmuxPaneId?: string | null;
  commandName?: string | null;
  subagentHint?: {
    isSubagent: boolean;
    parentThreadId?: string | null;
  };
}

export interface ProcessTerminalAgentHookContext {
  currentThreadIdentityMatched?: boolean;
  lifecycleObservation?: boolean;
  codexNativeTurn?: { phase: "start" | "end"; turnId: string };
}

export type ProcessTerminalAgentHookResult =
  | {
      status: "not_found";
      terminalSessionId: string;
    }
  | {
      status: "exited";
      terminalSessionId: string;
      terminalState: TerminalState;
    }
  | {
      status: "ignored";
      terminalSessionId: string;
      agent: TerminalAgentKind;
      hookEvent: AgentHookStateEvent;
      activeCommand: string | null;
      terminalState: TerminalState;
      panelId: string | null;
      ignoreReason: AgentHookIgnoreReason;
      /** Another transport accepted this exact Pi event; only Activity may replay it. */
      activityReplayAllowed?: boolean;
    }
  | {
      status: "recorded";
      terminalSessionId: string;
      agent: TerminalAgentKind;
      hookEvent: AgentHookStateEvent;
      terminalState: TerminalState;
      panelId: string | null;
      agyMidTurnInvocation?: boolean;
    };
