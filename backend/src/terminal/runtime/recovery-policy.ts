import type { TerminalAgentKind, TerminalState } from "@runweave/shared/terminal/state";
import { isInteractiveShellLaunch, terminalShellName } from "@runweave/shared/terminal/shell";
import type { TerminalAgentRecoveryTarget } from "@runweave/shared/terminal/agent-preparation";
import type { TerminalPanelRecord, TerminalSessionRecord } from "../manager/manager";
import { getAgentForCommand } from "../state/terminal-state-service";

export const RebuildWindowMs = 60_000;
export const MaxRebuildAttempts = 3;

/** Only hosted PTY recovery recognizes this fixed MSYS interactive wrapper. */
export function isInteractiveHostedShellLaunch(launch: Pick<TerminalSessionRecord, "command" | "args">): boolean {
  if (isInteractiveShellLaunch(launch)) return true;
  const name = terminalShellName(launch.command);
  return ["bash", "zsh"].includes(name) && launch.args.length === 2 && launch.args[0] === "-c" &&
    launch.args[1] === `export CHERE_INVOKING=1 MSYS2_PATH_TYPE=inherit; exec /usr/bin/${name} -il`;
}

export class TerminalRebuildLimitError extends Error {
  constructor(
    readonly terminalSessionId: string,
    readonly count: number,
    readonly windowMs: number,
    readonly maxAttempts: number,
    runtime = "terminal",
  ) {
    super(`${runtime} session rebuild exceeded ${maxAttempts} attempts in ${windowMs} ms for ${terminalSessionId}`);
    this.name = "TerminalRebuildLimitError";
  }
}

export function recordTerminalRebuildAttempt(
  history: Map<string, number[]>,
  terminalSessionId: string,
  now = Date.now(),
): { allowed: true; count: number; windowMs: number; maxAttempts: number } {
  const attempts = (history.get(terminalSessionId) ?? []).filter(timestamp => timestamp >= now - RebuildWindowMs);
  history.set(terminalSessionId, attempts);
  if (attempts.length >= MaxRebuildAttempts)
    throw new TerminalRebuildLimitError(terminalSessionId, attempts.length + 1, RebuildWindowMs, MaxRebuildAttempts);
  attempts.push(now);
  return { allowed: true, count: attempts.length, windowMs: RebuildWindowMs, maxAttempts: MaxRebuildAttempts };
}

export type AgentResumeSource = Pick<
  TerminalSessionRecord | TerminalPanelRecord,
  | "activeCommand"
  | "terminalState"
  | "threadId"
  | "threadProvider"
  | "lastThreadId"
  | "lastThreadProvider"
  | "claude"
  | "agy"
  | "pi"
>;

function hasVerifiedClaudeIdentity(
  source: AgentResumeSource,
  expectedThreadId?: string,
): boolean {
  const sessionId = source.claude?.sessionId?.trim();
  if (!source.claude?.instanceId || !sessionId) {
    return false;
  }
  return !expectedThreadId || sessionId === expectedThreadId;
}

function readNativeProviderThreadId(
  source: AgentResumeSource,
  provider: TerminalAgentKind,
): string | null {
  switch (provider) {
    case "claude":
      return hasVerifiedClaudeIdentity(source)
        ? source.claude!.sessionId.trim()
        : null;
    case "agy":
      return source.agy?.conversationId?.trim() || null;
    case "pi":
      return source.pi?.sessionId?.trim() || null;
    default:
      return null;
  }
}

export function resolveAgentThreadToResume(
  source: AgentResumeSource,
): { provider: TerminalAgentKind; threadId: string } | null {
  // Windows shells do not all publish foreground-command markers. A persisted
  // lifecycle hook can still identify the active Agent, but a shell-idle state cannot.
  const activeProvider = getAgentForCommand(source.activeCommand) ??
    (source.terminalState?.state.startsWith("agent_") ? source.terminalState.agent : null);
  if (!activeProvider) return null;
  // Claude command identity alone does not prove a recoverable pane generation;
  // require verified native Claude hook identity before resuming.
  if (activeProvider === "claude" && !hasVerifiedClaudeIdentity(source)) {
    return null;
  }
  const currentThreadId = source.threadId?.trim();
  const currentProvider = source.threadProvider ?? (currentThreadId ? "codex" : undefined);
  if (
    currentThreadId &&
    currentProvider === activeProvider &&
    (activeProvider !== "claude" ||
      hasVerifiedClaudeIdentity(source, currentThreadId))
  ) {
    return { provider: activeProvider, threadId: currentThreadId };
  }
  const nativeThreadId = readNativeProviderThreadId(source, activeProvider);
  if (nativeThreadId)
    return { provider: activeProvider, threadId: nativeThreadId };
  const recentThreadId = source.lastThreadId?.trim();
  if (
    recentThreadId &&
    source.lastThreadProvider === activeProvider &&
    (activeProvider !== "claude" ||
      hasVerifiedClaudeIdentity(source, recentThreadId))
  ) {
    return { provider: activeProvider, threadId: recentThreadId };
  }
  return null;
}

/** Historical threads may be restored only through an explicit user action. */
export function resolveHostedAgentRecovery(
  session: TerminalSessionRecord,
  state: TerminalState | undefined = session.terminalState,
): TerminalAgentRecoveryTarget | null {
  if (session.runtimeKind !== "pty" || !session.ptyHost || session.status !== "running" ||
      !isInteractiveHostedShellLaunch(session)) return null;
  if (session.terminalState?.state === "agent_running" || session.terminalState?.state === "agent_starting") return null;
  if (state?.state === "agent_idle") return getAgentForCommand(session.activeCommand) === state.agent
    ? resolveAgentThreadToResume({ ...session, terminalState: state }) : null;
  if (state?.state !== "shell_idle" || session.activeCommand) return null;
  const provider = session.lastThreadProvider;
  const threadId = session.lastThreadId?.trim();
  if (!provider || !threadId) return null;
  if (provider === "claude" && !hasVerifiedClaudeIdentity(session, threadId)) {
    return null;
  }
  return { provider, threadId };
}
