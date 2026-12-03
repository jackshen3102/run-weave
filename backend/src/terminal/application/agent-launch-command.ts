import { resolveAgyAuthMode } from "@runweave/config-node/agy";
import {
  AGENT_PROVIDER_MANIFESTS,
  normalizeAgentProviderId,
} from "@runweave/shared/agent-providers";
import type {
  PrepareTerminalAgentRequest,
  TerminalAgentPreparationFailureDetails,
} from "@runweave/shared/terminal/agent-preparation";
import { buildAgentResumeArgs } from "@runweave/shared/terminal/agent-resume";
import {
  TMUX_AGENT_PREPARE_COMMAND_OPTION,
  TMUX_AGENT_PREPARE_EXIT_OPTION,
} from "../tmux/service";

type LaunchAgent = TerminalAgentPreparationFailureDetails["provider"];
export type AgentLaunchCommandRequest = Omit<
  PrepareTerminalAgentRequest,
  "agent"
> & { agent: LaunchAgent };

const CODEX_SKIP_UPDATE_ON_STARTUP_ARGS = [
  "-c",
  "check_for_update_on_startup=false",
] as const;

export function buildAgentLaunchCommand(
  request: AgentLaunchCommandRequest,
  operationId: string,
  skipInitialPrompt = false,
  execInNewPane = false,
  options?: { agyTrustedWorkspaces?: readonly string[] },
): string {
  const command = request.command?.trim() || request.agent;
  const requestedArgs = request.resumeThreadId?.trim()
    ? [
        ...(request.args ?? []),
        ...buildAgentResumeArgs(request.agent, request.resumeThreadId.trim()),
      ]
    : (request.args ?? []);
  const args =
    request.agent === "codex"
      ? withCodexSkipUpdateOnStartupArgs(requestedArgs)
      : requestedArgs;
  const canonicalProvider = normalizeAgentProviderId(request.agent);
  const promptArgSpec = canonicalProvider
    ? AGENT_PROVIDER_MANIFESTS[canonicalProvider].terminalInteraction
        .initialPromptArg
    : { kind: "positional" as const };
  const initialPromptArg =
    skipInitialPrompt || !request.prompt.trim()
      ? null
      : promptArgSpec.kind === "flag"
        ? `${promptArgSpec.value} ${shellQuote(request.prompt)}`
        : shellQuote(request.prompt);
  const hasCustomCommandLine = Boolean(request.commandLine?.trim());
  const agyTrustArg = buildAgyTrustedWorkspacesArg(
    request.agent,
    options?.agyTrustedWorkspaces,
    args,
    request.commandLine,
  );
  const invocation = hasCustomCommandLine
    ? [request.commandLine!.trim(), agyTrustArg, initialPromptArg]
        .filter(Boolean)
        .join(" ")
    : [
        shellQuote(command),
        ...args.map(shellQuote),
        agyTrustArg,
        initialPromptArg,
      ]
        .filter(Boolean)
        .join(" ");
  const codexContext =
    request.agent === "codex" && !hasCustomCommandLine
      ? `RUNWEAVE_CODEX_CONFIG_ARGS=${shellQuote(JSON.stringify(args))} RUNWEAVE_CODEX_EXECUTABLE=${shellQuote(command)} `
      : "";

  const agyAuthMode =
    request.agent === "agy" && process.platform !== "win32"
      ? readSafeAgyAuthMode()
      : "inherit";

  if (agyAuthMode === "keychain") {
    if (!hasCustomCommandLine) {
      if (execInNewPane) {
        return `exec env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY RUNWEAVE_TERMINAL_AGENT_OPERATION_ID=${shellQuote(operationId)} ${invocation}`;
      }
      return `env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY RUNWEAVE_TERMINAL_AGENT_OPERATION_ID=${shellQuote(operationId)} ${invocation} ; __runweave_agent_exit=$?; tmux set-option -p -t "$TMUX_PANE" ${TMUX_AGENT_PREPARE_EXIT_OPTION} "exit:${operationId}:$__runweave_agent_exit"; tmux set-option -p -u -t "$TMUX_PANE" ${TMUX_AGENT_PREPARE_COMMAND_OPTION}`;
    }
    if (execInNewPane) {
      return `unset SSH_CONNECTION SSH_CLIENT SSH_TTY; RUNWEAVE_TERMINAL_AGENT_OPERATION_ID=${shellQuote(operationId)} exec ${invocation}`;
    }
    return `(unset SSH_CONNECTION SSH_CLIENT SSH_TTY; RUNWEAVE_TERMINAL_AGENT_OPERATION_ID=${shellQuote(operationId)} ${invocation}) ; __runweave_agent_exit=$?; tmux set-option -p -t "$TMUX_PANE" ${TMUX_AGENT_PREPARE_EXIT_OPTION} "exit:${operationId}:$__runweave_agent_exit"; tmux set-option -p -u -t "$TMUX_PANE" ${TMUX_AGENT_PREPARE_COMMAND_OPTION}`;
  }

  if (agyAuthMode === "ssh-token") {
    if (execInNewPane) {
      return `SSH_CONNECTION="\${SSH_CONNECTION:-runweave}" RUNWEAVE_TERMINAL_AGENT_OPERATION_ID=${shellQuote(operationId)} exec ${invocation}`;
    }
    return `SSH_CONNECTION="\${SSH_CONNECTION:-runweave}" RUNWEAVE_TERMINAL_AGENT_OPERATION_ID=${shellQuote(operationId)} ${invocation} ; __runweave_agent_exit=$?; tmux set-option -p -t "$TMUX_PANE" ${TMUX_AGENT_PREPARE_EXIT_OPTION} "exit:${operationId}:$__runweave_agent_exit"; tmux set-option -p -u -t "$TMUX_PANE" ${TMUX_AGENT_PREPARE_COMMAND_OPTION}`;
  }

  if (execInNewPane) {
    return `RUNWEAVE_TERMINAL_AGENT_OPERATION_ID=${shellQuote(operationId)} ${codexContext}exec ${invocation}`;
  }
  return `RUNWEAVE_TERMINAL_AGENT_OPERATION_ID=${shellQuote(operationId)} ${codexContext}${invocation} ; __runweave_agent_exit=$?; tmux set-option -p -t "$TMUX_PANE" ${TMUX_AGENT_PREPARE_EXIT_OPTION} "exit:${operationId}:$__runweave_agent_exit"; tmux set-option -p -u -t "$TMUX_PANE" ${TMUX_AGENT_PREPARE_COMMAND_OPTION}`;
}

function readSafeAgyAuthMode(): "inherit" | "keychain" | "ssh-token" {
  try {
    return resolveAgyAuthMode();
  } catch {
    return "inherit";
  }
}

function withCodexSkipUpdateOnStartupArgs(
  args: readonly string[],
): readonly string[] {
  return args.some((arg) => arg.includes("check_for_update_on_startup"))
    ? args
    : [...CODEX_SKIP_UPDATE_ON_STARTUP_ARGS, ...args];
}

function buildAgyTrustedWorkspacesArg(
  agent: LaunchAgent,
  trustedWorkspaces: readonly string[] | undefined,
  args: readonly string[],
  commandLine: string | undefined,
): string | null {
  if (agent !== "agy" || !trustedWorkspaces?.length) return null;
  if (
    args.some((arg) => arg === "--settings" || arg.startsWith("--settings=")) ||
    (commandLine && /(?:^|\s)--settings(?:=|\s|$)/.test(commandLine))
  ) {
    return null;
  }
  const uniqueDirs = Array.from(
    new Set(trustedWorkspaces.map((dir) => dir.trim()).filter(Boolean)),
  );
  if (uniqueDirs.length === 0) return null;
  return `--settings ${shellQuote(JSON.stringify({ trustedWorkspaces: uniqueDirs }))}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
