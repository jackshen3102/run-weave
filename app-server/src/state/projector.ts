import { isAgyAgentContext, isNewerAgyContext, agyHookStatus } from "@runweave/shared/terminal/agy-agent";
import { isClaudeAgentContext, isNewerClaudeContext, claudeHookStatus } from "@runweave/shared/terminal/claude-agent";
import { isPiAgentContext, isNewerPiContext } from "@runweave/shared/terminal/pi-agent";
import type {
  AppServerAgentKind,
  AppServerAgentRunStatus,
  AppServerCompletionReason,
  AppServerEventEnvelope,
  AppServerThreadRef,
} from "@runweave/shared/app-server-events";
import { resolveAppServerEventThreadId } from "@runweave/shared/trajectory";
import {
  AppServerStateStore,
  buildFallbackThreadId,
  type StateRefUpdate,
  type StateStoreChange,
} from "./store.js";

export interface AppServerProjectionResult {
  threadChange: StateStoreChange<AppServerThreadRef> | null;
}

const AGENT_KINDS = new Set<AppServerAgentKind>([
  "agy",
  "claude",
  "codex",
  "trae",
  "traecli",
  "traex",
  "pi",
  "unknown",
]);
const STOP_EVENTS = new Set(["stop", "subagent_stop", "subagentstop"]);

export class AppServerStateProjector {
  constructor(private readonly stateStore: AppServerStateStore) {}

  project(event: AppServerEventEnvelope): AppServerProjectionResult {
    if (event.kind === "thread.state.changed") {
      return { threadChange: null };
    }
    if (
      event.kind !== "agent.hook" &&
      event.kind !== "agent.completion" &&
      event.kind !== "agent.lifecycle.observed"
    ) {
      return { threadChange: null };
    }

    const projection = buildProjection(event);
    if (!projection) {
      return { threadChange: null };
    }

    const previous = this.stateStore.getThread(projection.threadId);
    if (previous && previous.agent !== projection.agent &&
        (previous.agent === "claude" || projection.agent === "claude" || previous.agent === "agy" || projection.agent === "agy")) {
      return { threadChange: null };
    }
    if (projection.agent === "agy") {
      const native = projection.agy;
      if (native) {
        const status = agyHookStatus(native);
        if (native.conversationId !== projection.threadId || !isNewerAgyContext(native, previous?.agy) ||
            ((!previous?.agy || previous.agy.instanceId !== native.instanceId) &&
              native.event !== "sessionstart" && status !== "running")) return { threadChange: null };
        projection.status = status ?? previous?.status ?? "unknown";
      } else if (previous?.agy) {
        return { threadChange: null };
      }
    }
    if (projection.agent === "claude") {
      const native = projection.claude;
      if (native) {
        const status = claudeHookStatus(native);
        if (native.sessionId !== projection.threadId || !isNewerClaudeContext(native, previous?.claude) ||
            ((!previous?.claude || previous.claude.instanceId !== native.instanceId) &&
              native.event !== "sessionstart" && status !== "running")) return { threadChange: null };
        projection.status = status ?? previous?.status ?? "unknown";
      } else if (previous?.claude) {
        // A legacy generic/completion event cannot undo a native observation.
        return { threadChange: null };
      }
    }
    if (projection.agent === "pi" && (!projection.pi || projection.pi.sessionId !== projection.threadId || !isNewerPiContext(projection.pi, this.stateStore.getThread(projection.threadId)?.pi))) return { threadChange: null };
    const threadChange = this.stateStore.upsertThread(projection);
    return { threadChange };
  }
}

function buildProjection(event: AppServerEventEnvelope): StateRefUpdate | null {
  const payload = readPayloadRecord(event.payload);
  const agent = readAgent(payload);
  // Legacy Claude events are identity-only. Native contexts are ordered above;
  // raw Stop and completion text never prove that the TUI settled.
  const status = agent === "claude" || agent === "agy" ? "unknown" :
    event.kind === "agent.hook"
      ? readHookStatus(payload)
      : event.kind === "agent.completion"
        ? readCompletionStatus(payload)
        : readLifecycleStatus(payload);
  if (!status) {
    return null;
  }

  const threadId =
    resolveAppServerEventThreadId(event) ??
    buildFallbackThreadId({
      agent,
      terminalSessionId: event.scope?.terminalSessionId ?? null,
      terminalPanelId: event.scope?.terminalPanelId ?? null,
      threadId: "",
    });
  const hookEvent =
    event.kind === "agent.hook" ? readHookEvent(payload) : undefined;
  const completionReason =
    event.kind === "agent.completion"
      ? readCompletionReason(payload)
      : undefined;

  return {
    agent,
    ...(event.kind === "agent.hook" && isAgyAgentContext(payload.agy) ? { agy: payload.agy } : {}),
    ...(event.kind === "agent.hook" && isClaudeAgentContext(payload.claude) ? { claude: payload.claude } : {}),
    ...(isPiAgentContext(payload.pi) ? { pi: payload.pi } : {}),
    status,
    threadId,
    projectId: event.scope?.projectId ?? null,
    terminalSessionId: event.scope?.terminalSessionId ?? null,
    terminalPanelId: event.scope?.terminalPanelId ?? null,
    terminalTmuxPaneId:
      event.scope?.terminalTmuxPaneId ??
      readString(payload, "tmuxPaneId") ??
      null,
    runId: event.scope?.runId ?? null,
    cwd: event.scope?.cwd ?? readString(payload, "cwd"),
    sourceInstanceId: event.source.instanceId,
    lastEventId: event.id,
    lastHookEvent: hookEvent,
    lastCompletionReason: completionReason,
    ...(event.kind === "agent.lifecycle.observed"
      ? {
          lifecycleStatus: readLifecycleAvailability(payload),
          lastLifecycleType: readString(payload, "observedLifecycle"),
          lastLifecycleCursor: readString(payload, "lifecycleCursor"),
        }
      : {}),
    lastActivityAt: event.createdAt,
    updatedAt: event.createdAt,
  };
}

function readLifecycleStatus(
  payload: Record<string, unknown>,
): AppServerAgentRunStatus | null {
  const status = readString(payload, "observedStatus");
  return status === "running" || status === "idle" ? status : null;
}

function readLifecycleAvailability(
  payload: Record<string, unknown>,
): "available" | "degraded" | "unknown" {
  const status = readString(payload, "lifecycleStatus");
  return status === "available" || status === "degraded" ? status : "unknown";
}

function readHookStatus(
  payload: Record<string, unknown>,
): AppServerAgentRunStatus | null {
  if (isPiAgentContext(payload.pi)) return payload.pi.runId && payload.pi.event !== "agent_settled" ? "running" : "idle";
  const hookEvent = readHookEvent(payload);
  if (hookEvent === "SessionStart") {
    return "starting";
  }
  if (hookEvent === "UserPromptSubmit") {
    return "running";
  }
  if (hookEvent === "Stop") {
    return "idle";
  }
  return null;
}

function readCompletionStatus(
  payload: Record<string, unknown>,
): AppServerAgentRunStatus | null {
  const reason = readCompletionReason(payload);
  if (reason === "ai_process_exit") {
    return "completed";
  }
  if (reason !== "hook_stop") {
    return null;
  }
  const rawEvent =
    readString(payload, "rawHookEvent") ?? readString(payload, "hookEvent");
  return rawEvent && STOP_EVENTS.has(rawEvent.trim().toLowerCase())
    ? "idle"
    : null;
}

function readHookEvent(payload: Record<string, unknown>): string | null {
  const stateHookEvent = readString(payload, "stateHookEvent");
  if (
    stateHookEvent === "SessionStart" ||
    stateHookEvent === "UserPromptSubmit" ||
    stateHookEvent === "Stop"
  ) {
    return stateHookEvent;
  }
  const rawEvent =
    readString(payload, "normalizedEvent") ??
    readString(payload, "rawHookEvent");
  if (!rawEvent) {
    return null;
  }
  const normalized = rawEvent.trim().toLowerCase();
  if (normalized === "sessionstart" || normalized === "session_start") {
    return "SessionStart";
  }
  if (
    normalized === "userpromptsubmit" ||
    normalized === "user_prompt_submit"
  ) {
    return "UserPromptSubmit";
  }
  if (STOP_EVENTS.has(normalized)) {
    return "Stop";
  }
  return null;
}

function readCompletionReason(
  payload: Record<string, unknown>,
): AppServerCompletionReason | null {
  const reason = readString(payload, "completionReason");
  return reason === "hook_stop" ||
    reason === "notify" ||
    reason === "ai_process_exit" ||
    reason === "manual"
    ? reason
    : null;
}

function readAgent(payload: Record<string, unknown>): AppServerAgentKind {
  if (readString(payload, "source") === "claude" || readString(payload, "agent") === "claude") return "claude";
  if (readString(payload, "source") === "agy" || readString(payload, "agent") === "agy") return "agy";
  const commandAgent = readAgentFromCommand(readString(payload, "commandName"));
  if (commandAgent) {
    return commandAgent;
  }
  const raw = readString(payload, "source") ?? readString(payload, "agent");
  return raw && AGENT_KINDS.has(raw as AppServerAgentKind)
    ? (raw as AppServerAgentKind)
    : "unknown";
}

function readAgentFromCommand(
  command: string | null,
): AppServerAgentKind | null {
  const basename = command
    ?.trim()
    .replace(/\\+/g, "/")
    .split("/")
    .filter(Boolean)
    .at(-1);
  if (
    basename === "codex" ||
    basename === "trae" ||
    basename === "traecli" ||
    basename === "pi" || basename === "traex"
  ) {
    return basename;
  }
  return null;
}

function readPayloadRecord(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === "object" && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {};
}

function readString(
  payload: Record<string, unknown>,
  key: string,
): string | null {
  const value = payload[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
