import { isAgyAgentContext } from "@runweave/shared/terminal/agy-agent";
import { isClaudeAgentContext } from "@runweave/shared/terminal/claude-agent";
import { isPiAgentContext } from "@runweave/shared/terminal/pi-agent";
import type { AppServerEventEnvelope } from "@runweave/shared/app-server-events";
import { resolveAppServerEventThreadId } from "@runweave/shared/trajectory";
import { logger } from "../../logging/index";
import { processTerminalAgentHook } from "../../terminal/application/agent-hook-processor";
import type { TerminalSessionManager } from "../../terminal/manager/manager";
import type { TerminalStateService } from "../../terminal/state/terminal-state-service";
import {
  readAppServerAgent,
  readAppServerHookSource,
  readAppServerHookEvent,
  readAppServerPayloadString,
} from "./agent-event-payload";
import { resolveAppServerTerminalAgent } from "./terminal-agent-context";

const agentHookLogger = logger.child({
  component: "app-server-agent-hook",
});

export async function handleAgentHookEvent(
  event: AppServerEventEnvelope,
  options: {
    terminalSessionManager: TerminalSessionManager;
    terminalStateService: TerminalStateService;
  },
): Promise<void> {
  const terminalSessionId = event.scope?.terminalSessionId;
  const panelId =
    event.scope?.terminalPanelId ??
    readAppServerPayloadString(event.payload, "panelId");
  const tmuxPaneId =
    event.scope?.terminalTmuxPaneId ??
    readAppServerPayloadString(event.payload, "tmuxPaneId");
  const commandName = readAppServerPayloadString(event.payload, "commandName");
  const operationId = readAppServerPayloadString(event.payload, "operationId");
  const agent =
    readAppServerAgent(event.payload) ??
    (terminalSessionId
      ? resolveAppServerTerminalAgent({
          terminalSessionManager: options.terminalSessionManager,
          terminalSessionId,
          reportedSource: readAppServerHookSource(event.payload),
          panelId,
          tmuxPaneId,
          commandName,
        })
      : null);
  const hookEvent = readAppServerHookEvent(event.payload);
  if (!terminalSessionId || !agent || !hookEvent) {
    agentHookLogger.debug("app-server.agent-hook.ignored", {
      message: "App-server agent hook event ignored",
      eventId: event.id,
      terminalSessionId: terminalSessionId ?? null,
      agent,
      hookEvent,
    });
    return;
  }

  const result = await processTerminalAgentHook(options, {
    terminalSessionId,
    agent,
    hookEvent,
    query: readAppServerPayloadString(event.payload, "query"),
    activityEventId: readAppServerPayloadString(event.payload, "activityEventId") ?? undefined,
    threadId: resolveAppServerEventThreadId(event),
    panelId,
    tmuxPaneId,
    commandName,
    operationId,
    toolUseId: readAppServerPayloadString(event.payload, "toolUseId"),
    toolName: readAppServerPayloadString(event.payload, "toolName"),
    ...(isAgyAgentContext((event.payload as Record<string, unknown>)?.agy) ? { agy: (event.payload as { agy: import("@runweave/shared/terminal/agy-agent").AgyAgentContext }).agy } : {}),
    ...(isClaudeAgentContext((event.payload as Record<string, unknown>)?.claude) ? { claude: (event.payload as { claude: import("@runweave/shared/terminal/claude-agent").ClaudeAgentContext }).claude } : {}),
    ...(isPiAgentContext((event.payload as Record<string, unknown>)?.pi) ? { pi: (event.payload as { pi: import("@runweave/shared/terminal/pi-agent").PiAgentContext }).pi } : {}),
  });
  if (result.status === "not_found" || result.status === "exited") {
    return;
  }
  if (result.status === "ignored") {
    agentHookLogger.info("app-server.agent-hook.ignored", {
      message: "App-server agent hook ignored because agent is not current",
      eventId: event.id,
      terminalSessionId: result.terminalSessionId,
      agent: result.agent,
      hookEvent: result.hookEvent,
      activeCommand: result.activeCommand,
      panelId: result.panelId,
    });
    return;
  }

  agentHookLogger.info("app-server.agent-hook.recorded", {
    message: "App-server agent hook recorded",
    eventId: event.id,
    terminalSessionId: result.terminalSessionId,
    agent: result.agent,
    hookEvent: result.hookEvent,
    state: result.terminalState.state,
    panelId: result.panelId,
  });
}
