export type TerminalAgentKind = "codex" | "claude" | "trae" | "traex" | "pi" | "traecli" | "agy";

export type TerminalStateValue =
  | "shell_idle"
  | "agent_starting"
  | "agent_idle"
  | "agent_running";

export interface TerminalState {
  state: TerminalStateValue;
  agent: TerminalAgentKind | null;
}

export type TerminalStateChangeReason =
  | "agent_hook"
  | "metadata"
  | "interrupt"
  | "user_interrupt"
  | "exit";
