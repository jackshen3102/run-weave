import { scheduledBrowserGroupId } from "@runweave/shared/scheduled-tasks";
import type { TerminalSessionSource } from "@runweave/shared/terminal/session";
import { configuration, settingText } from "@runweave/config-node";
import { getBridgedSshAuthSock } from "../tmux/ssh-auth-sock";
export const TERMINAL_APP_SERVER_ENV_KEYS = [
  "RUNWEAVE_APP_SERVER_TOKEN",
  "RUNWEAVE_APP_SERVER_URL",
] as const;

export const TERMINAL_RUNTIME_ENV_KEYS = [
  "RUNWEAVE_RUNTIME_KIND",
  "RUNWEAVE_RUNTIME_INSTANCE_ID",
  "RUNWEAVE_RUNTIME_CONFIG_ROOT",
  "RUNWEAVE_RUNTIME_TMUX_BINARY",
  "RUNWEAVE_CODEX_BINARY",
  "RUNWEAVE_TERMINAL_SESSION_ID",
  "RUNWEAVE_TERMINAL_PANEL_ID",
  "RUNWEAVE_PROJECT_ID",
  "RUNWEAVE_TRAJECTORY_ID",
  "RUNWEAVE_PARENT_SPAN_ID",
  "RUNWEAVE_BROWSER_GROUP_ID",
  "RUNWEAVE_TMUX_SESSION_NAME",
  "RUNWEAVE_TMUX_SOCKET_PATH",
  "RUNWEAVE_TOOLKIT_PLUGIN_ROOT",
  "RUNWEAVE_HOOK_ENDPOINT",
  "RUNWEAVE_COMPLETION_HOOK_ENDPOINT",
  "RUNWEAVE_HOOK_DEBUG_LOG",
  "RUNWEAVE_HOOK_TOKEN",
  "RUNWEAVE_BASE_URL",
  "RUNWEAVE_BACKEND_PORT",
  "RUNWEAVE_CONFIG_FILE",
  "RUNWEAVE_DESKTOP_CHANNEL",
  ...TERMINAL_APP_SERVER_ENV_KEYS,
] as const;

export function buildTerminalRuntimeEnvironment(
  identity: {
    terminalSessionId: string;
    projectId: string;
    trajectoryId?: string;
    parentTrajectorySpanId?: string;
    source?: TerminalSessionSource;
    terminalPanelId?: string;
    tmuxSessionName?: string;
    tmuxSocketPath?: string;
  },
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const context = configuration().context;
  const appServerEnabled = settingText("appServer.discovery") !== "disabled";
  const bridgedSshAuthSock = getBridgedSshAuthSock(context.configRoot, env);
  return {
    ...(bridgedSshAuthSock ? { SSH_AUTH_SOCK: bridgedSshAuthSock } : {}),
    RUNWEAVE_RUNTIME_KIND: context.kind,
    RUNWEAVE_RUNTIME_INSTANCE_ID: context.instanceId,
    RUNWEAVE_RUNTIME_CONFIG_ROOT: context.configRoot,
    RUNWEAVE_RUNTIME_TMUX_BINARY: settingText("terminal.tmux.binary") ?? "tmux",
    RUNWEAVE_CODEX_BINARY: settingText("agents.codex.binary") ?? "codex",
    RUNWEAVE_TERMINAL_SESSION_ID: identity.terminalSessionId,
    RUNWEAVE_TERMINAL_PANEL_ID: identity.terminalPanelId,
    RUNWEAVE_PROJECT_ID: identity.projectId,
    RUNWEAVE_TRAJECTORY_ID: identity.trajectoryId,
    RUNWEAVE_PARENT_SPAN_ID: identity.parentTrajectorySpanId,
    RUNWEAVE_BROWSER_GROUP_ID:
      identity.source?.type === "scheduled-task"
        ? scheduledBrowserGroupId(identity.source.runId)
        : undefined,
    RUNWEAVE_TMUX_SESSION_NAME: identity.tmuxSessionName,
    RUNWEAVE_TMUX_SOCKET_PATH: identity.tmuxSocketPath,
    RUNWEAVE_TOOLKIT_PLUGIN_ROOT: env.RUNWEAVE_TOOLKIT_PLUGIN_ROOT,
    RUNWEAVE_HOOK_ENDPOINT: env.RUNWEAVE_HOOK_ENDPOINT,
    RUNWEAVE_COMPLETION_HOOK_ENDPOINT:
      env.RUNWEAVE_COMPLETION_HOOK_ENDPOINT,
    RUNWEAVE_HOOK_DEBUG_LOG: env.RUNWEAVE_HOOK_DEBUG_LOG,
    RUNWEAVE_HOOK_TOKEN: env.RUNWEAVE_HOOK_TOKEN,
    RUNWEAVE_BASE_URL: env.RUNWEAVE_BASE_URL,
    RUNWEAVE_BACKEND_PORT: env.RUNWEAVE_BACKEND_PORT,
    RUNWEAVE_CONFIG_FILE: undefined,
    RUNWEAVE_DESKTOP_CHANNEL: env.RUNWEAVE_DESKTOP_CHANNEL,
    RUNWEAVE_APP_SERVER_TOKEN: appServerEnabled ? env.RUNWEAVE_APP_SERVER_TOKEN : undefined,
    RUNWEAVE_APP_SERVER_URL: appServerEnabled ? env.RUNWEAVE_APP_SERVER_URL : undefined,
  };
}

export function buildTmuxSessionRuntimeEnvironment(
  identity: {
    terminalSessionId: string;
    projectId: string;
    trajectoryId?: string;
    parentTrajectorySpanId?: string;
    source?: TerminalSessionSource;
    tmuxSessionName: string;
    tmuxSocketPath?: string;
  },
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const terminalEnv = buildTerminalRuntimeEnvironment(identity, env);
  const sessionEnv = Object.fromEntries(
    TERMINAL_RUNTIME_ENV_KEYS.filter(
      (key) => key !== "RUNWEAVE_TERMINAL_PANEL_ID",
    ).map((key) => [key, terminalEnv[key]]),
  );
  if (terminalEnv.SSH_AUTH_SOCK) {
    sessionEnv.SSH_AUTH_SOCK = terminalEnv.SSH_AUTH_SOCK;
  }
  return sessionEnv;
}
