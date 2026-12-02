import { settingText } from "@runweave/config-node";
import { scheduledBrowserGroupId } from "@runweave/shared/scheduled-tasks";
import type { AgentProviderRegistry } from "../../agent-providers";
import { HeadlessScheduledTaskAdapter } from "./headless-adapter";
import type {
  ScheduledProviderAdapter,
  ScheduledProviderRequest,
  ScheduledProviderResult,
} from "./types";

export class CodexScheduledTaskProvider implements ScheduledProviderAdapter {
  readonly provider = "codex" as const;
  private readonly adapter: HeadlessScheduledTaskAdapter;

  constructor(
    binary = settingText("agents.codex.binary")?.trim() || "codex",
    autoReviewSupported = false,
    fullAccessSupported = false,
    registry?: AgentProviderRegistry,
  ) {
    this.adapter = new HeadlessScheduledTaskAdapter("codex", {
      binary,
      autoReviewSupported,
      fullAccessSupported,
      requireTurnCompleted: true,
      buildEnv: codexScheduledEnvironment,
      registry,
    });
  }

  run(request: ScheduledProviderRequest): Promise<ScheduledProviderResult> {
    return this.adapter.run(request);
  }
}

export function codexScheduledEnvironment(
  source: NodeJS.ProcessEnv,
  runId: string,
  projectId: string | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...source,
    RUNWEAVE_SCHEDULED_TASK_RUN_ID: runId,
    RUNWEAVE_BROWSER_GROUP_ID: scheduledBrowserGroupId(runId),
  };
  if (projectId) env.RUNWEAVE_PROJECT_ID = projectId;
  else delete env.RUNWEAVE_PROJECT_ID;
  for (const key of [
    "AUTH_USERNAME",
    "AUTH_PASSWORD",
    "AUTH_JWT_SECRET",
    "RUNWEAVE_HOOK_TOKEN",
    "RUNWEAVE_PUSH_SENDER_TOKEN",
    "RUNWEAVE_SNAPSHOT_UPLOAD_TOKEN",
    "RUNWEAVE_TERMINAL_SESSION_ID",
    "RUNWEAVE_TERMINAL_PANEL_ID",
    "RUNWEAVE_TERMINAL_AGENT_OPERATION_ID",
    "RUNWEAVE_TMUX_SESSION_NAME",
    "RUNWEAVE_TMUX_SOCKET_PATH",
    "TMUX",
    "TMUX_PANE",
    "CODEX_THREAD_ID",
    "CODEX_SESSION_ID",
    "RUNWEAVE_APP_SERVER_TOKEN",
  ])
    delete env[key];
  const endpoint = scopedBrowserEndpoint(
    source.PLAYWRIGHT_MCP_CDP_ENDPOINT,
    runId,
    projectId,
  );
  if (endpoint) env.PLAYWRIGHT_MCP_CDP_ENDPOINT = endpoint;
  else delete env.PLAYWRIGHT_MCP_CDP_ENDPOINT;
  return env;
}

function scopedBrowserEndpoint(
  raw: string | undefined,
  runId: string,
  projectId: string | undefined,
): string | null {
  if (!raw?.trim()) return null;
  try {
    const endpoint = new URL(raw);
    const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
    if (
      !["http:", "ws:"].includes(endpoint.protocol) ||
      !loopbackHosts.has(endpoint.hostname) ||
      !endpoint.port
    )
      return null;
    endpoint.searchParams.set("groupId", scheduledBrowserGroupId(runId));
    if (projectId) endpoint.searchParams.set("projectId", projectId);
    else endpoint.searchParams.delete("projectId");
    return endpoint.toString();
  } catch {
    return null;
  }
}
