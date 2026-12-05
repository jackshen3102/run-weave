import crypto from "node:crypto";
import type { ActivityActorAgent, ActivityEventInput } from "@runweave/shared/activity";
import type { AgentHookStateRequest } from "@runweave/shared/terminal/events";
import type { TerminalSessionManager } from "../../terminal/manager/manager";
import type { TerminalActivityDependencies } from "../../terminal/runtime/activity-events";

const LAST_INPUT_OPERATION_TTL_MS = 10_000;

export function resolveActivityActorAgent(agent: string): ActivityActorAgent {
  const normalized = agent.trim().toLowerCase();
  if (normalized === "pi") return "pi";
  if (normalized === "codex") return "codex";
  if (normalized === "claude") return "claude";
  if (normalized === "agy") return "agy";
  if (normalized.startsWith("trae")) return "trae";
  if (normalized === "playwright") return "playwright";
  return "other";
}

function consumeRecentInputOperationId(
  session: ReturnType<TerminalSessionManager["getSession"]> | undefined,
): string | undefined {
  const recent = session?.lastInputOperation;
  if (!recent) return undefined;
  session.lastInputOperation = undefined;
  if (Date.now() - recent.recordedAt > LAST_INPUT_OPERATION_TTL_MS) {
    return undefined;
  }
  return recent.operationId;
}

export function recordAgentHookActivity(
  activity: TerminalActivityDependencies | undefined,
  hook: AgentHookStateRequest,
  hookActivityEvents: Map<string, ActivityEventInput>,
  cwd?: string,
  session?: ReturnType<TerminalSessionManager["getSession"]>,
): void {
  if (!activity || hook.hookEvent === "AgentMetadata") return;
  const rawHookEvent = hook.rawHookEvent?.toLowerCase() ?? "";
  if (rawHookEvent.includes("subagent")) return;
  const eventName =
    hook.hookEvent === "ToolRequested"
      ? "agent.tool.requested"
      : hook.hookEvent === "ToolCompleted"
        ? "agent.tool.completed"
        : hook.hookEvent === "SessionStart"
          ? hook.sessionSource === "resume"
            ? "agent.thread.resumed"
            : "agent.thread.started"
          : hook.hookEvent === "UserPromptSubmit"
            ? "user.query.submit_requested"
            : "agent.response.observed";
  const content =
    hook.hookEvent === "ToolRequested"
      ? hook.toolInput
      : hook.hookEvent === "ToolCompleted"
        ? hook.toolResult
        : hook.hookEvent === "UserPromptSubmit"
          ? hook.query
          : hook.hookEvent === "Stop"
            ? hook.response
            : undefined;
  const existingEvent = hook.activityEventId
    ? hookActivityEvents.get(hook.activityEventId)
    : undefined;
  if (existingEvent) {
    activity.recorder.record(existingEvent);
    return;
  }
  const execution = hook.hookEvent === "ToolCompleted" ? hook.toolExecution : undefined;
  const result: ActivityEventInput["result"] =
    execution?.exitCode !== undefined || execution?.isError !== undefined
      ? {
          status:
            execution.isError === true ||
            (execution.exitCode !== undefined && execution.exitCode !== 0)
              ? "failed"
              : "succeeded",
          ...(execution.exitCode !== undefined
            ? { code: `exit_code:${execution.exitCode}` }
            : {}),
        }
      : undefined;
  const scopeOperationId =
    eventName === "user.query.submit_requested"
      ? consumeRecentInputOperationId(session)
      : hook.toolUseId;
  const correlationId = hook.trajectoryId ?? session?.trajectoryId ?? hook.threadId;
  const parentEventId = hook.parentSpanId ?? session?.parentTrajectorySpanId;
  const event = activity.eventFactory.create({
    eventName,
    result,
    ...(correlationId ? { correlationId } : {}),
    ...(parentEventId ? { parentEventId } : {}),
    actorType: hook.hookEvent === "UserPromptSubmit" ? "user" : "agent",
    actorAgent: resolveActivityActorAgent(hook.agent),
    scope: {
      cwd,
      projectId: hook.projectId,
      terminalSessionId: hook.terminalSessionId,
      panelId: hook.panelId ?? undefined,
      tmuxPaneId: hook.tmuxPaneId ?? undefined,
      threadId: hook.threadId,
      ...(scopeOperationId ? { operationId: scopeOperationId } : {}),
    },
    payload: {
      agent: hook.agent,
      source: hook.sessionSource ?? "unknown",
      ...(hook.toolUseId ? { toolUseId: hook.toolUseId } : {}),
      ...(hook.toolName ? { toolName: hook.toolName } : {}),
      ...(hook.toolStepIndex !== undefined ? { stepIdx: hook.toolStepIndex } : {}),
    },
  });
  if (hook.activityEventId) {
    event.eventId = hook.activityEventId;
  }
  if (content !== undefined && content !== null) {
    const text = typeof content === "string" ? content : JSON.stringify(content);
    event.contents.push({
      contentId: crypto.randomUUID(),
      role:
        hook.hookEvent === "ToolRequested"
          ? "tool_args"
          : hook.hookEvent === "ToolCompleted"
            ? "tool_result"
            : hook.hookEvent === "UserPromptSubmit"
              ? "query"
              : "response",
      mediaType:
        typeof content === "string" ? "text/plain; charset=utf-8" : "application/json",
      bytesBase64: Buffer.from(text, "utf8").toString("base64"),
    });
  }
  if (hook.activityEventId) {
    hookActivityEvents.set(hook.activityEventId, event);
    if (hookActivityEvents.size > 10_000) {
      const oldestEventId = hookActivityEvents.keys().next().value;
      if (oldestEventId) hookActivityEvents.delete(oldestEventId);
    }
  }
  activity.recorder.record(event);
}
