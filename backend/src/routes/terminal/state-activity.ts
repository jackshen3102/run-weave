import crypto from "node:crypto";
import path from "node:path";
import type { ActivityActorAgent, ActivityEventInput } from "@runweave/shared/activity";
import type { AgentHookStateRequest } from "@runweave/shared/terminal/events";
import type { TerminalSessionManager } from "../../terminal/manager/manager";
import type { TerminalActivityDependencies } from "../../terminal/runtime/activity-events";
import { redactTrajectoryText } from "../../trajectory/redaction";

const LAST_INPUT_OPERATION_TTL_MS = 10_000;
const TOOL_DEDUP_TTL_MS = 60_000;
const TURN_DEDUP_TTL_MS = 2_000;
const MAX_SEMANTIC_DEDUP_ENTRIES = 10_000;

const COMMAND_TOOL_NAMES = new Set([
  "bash",
  "run_command",
  "exec_command",
  "shell",
  "run_shell_command",
  "execute_command",
]);

const FILE_EDIT_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "edit",
  "write",
  "multiedit",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "notebookedit",
  "apply_patch",
]);

interface SemanticDedupEntry {
  recordedAt: number;
  hasResult: boolean;
}

const semanticDedupByCache = new WeakMap<
  Map<string, ActivityEventInput>,
  Map<string, SemanticDedupEntry>
>();

function getSemanticDedupMap(
  hookActivityEvents: Map<string, ActivityEventInput>,
): Map<string, SemanticDedupEntry> {
  let map = semanticDedupByCache.get(hookActivityEvents);
  if (!map) {
    map = new Map();
    semanticDedupByCache.set(hookActivityEvents, map);
  }
  return map;
}

function readStructuredString(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function normalizeEditableFilePath(rawPath: string, cwd?: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (cwd && path.isAbsolute(trimmed)) {
    const relative = path.relative(cwd, trimmed);
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
      return redactTrajectoryText(relative, 200);
    }
  }
  return redactTrajectoryText(trimmed, 200);
}

function extractToolInputSummary(
  toolName: string | undefined,
  toolInput: unknown,
  cwd?: string,
): { command?: string; filePath?: string } {
  if (!toolName || !toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) {
    return {};
  }
  const obj = toolInput as Record<string, unknown>;
  const normalizedName = toolName.trim().toLowerCase();
  if (COMMAND_TOOL_NAMES.has(normalizedName)) {
    const rawCommand = readStructuredString(obj, [
      "command",
      "CommandLine",
      "cmd",
      "command_line",
    ]);
    if (rawCommand) {
      return { command: redactTrajectoryText(rawCommand, 160) };
    }
  }
  if (FILE_EDIT_TOOL_NAMES.has(normalizedName)) {
    const rawPath = readStructuredString(obj, [
      "file_path",
      "filePath",
      "Path",
      "path",
      "TargetFile",
      "target_file",
      "notebook_path",
    ]);
    if (rawPath) {
      const filePath = normalizeEditableFilePath(rawPath, cwd);
      if (filePath) return { filePath };
    }
  }
  return {};
}

function buildSemanticDedupKey(
  hook: AgentHookStateRequest,
  eventName: string,
  contentText: string | undefined,
): { key: string; ttlMs: number } | null {
  if (
    (eventName === "agent.tool.requested" || eventName === "agent.tool.completed") &&
    hook.toolUseId
  ) {
    return {
      key: `tool|${hook.terminalSessionId}|${hook.agent}|${eventName}|${hook.threadId ?? ""}|${hook.toolUseId}`,
      ttlMs: TOOL_DEDUP_TTL_MS,
    };
  }
  if (
    eventName === "user.query.submit_requested" ||
    eventName === "agent.response.observed" ||
    eventName === "agent.thread.started" ||
    eventName === "agent.thread.resumed"
  ) {
    const contentDigest = contentText
      ? crypto.createHash("sha256").update(contentText).digest("hex").slice(0, 16)
      : "";
    return {
      key: `turn|${hook.terminalSessionId}|${hook.agent}|${eventName}|${hook.threadId ?? ""}|${hook.turnId ?? ""}|${contentDigest}`,
      ttlMs: TURN_DEDUP_TTL_MS,
    };
  }
  return null;
}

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
  const contentText =
    content !== undefined && content !== null
      ? typeof content === "string"
        ? content
        : JSON.stringify(content)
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
  const semanticDedup = buildSemanticDedupKey(hook, eventName, contentText);
  if (semanticDedup) {
    const dedupMap = getSemanticDedupMap(hookActivityEvents);
    const now = Date.now();
    const previous = dedupMap.get(semanticDedup.key);
    if (
      previous &&
      now - previous.recordedAt <= semanticDedup.ttlMs &&
      (previous.hasResult || !result)
    ) {
      return;
    }
    dedupMap.delete(semanticDedup.key);
    dedupMap.set(semanticDedup.key, {
      recordedAt: now,
      hasResult: Boolean(result),
    });
    if (dedupMap.size > MAX_SEMANTIC_DEDUP_ENTRIES) {
      const oldestKey = dedupMap.keys().next().value;
      if (oldestKey) dedupMap.delete(oldestKey);
    }
  }
  const scopeOperationId =
    eventName === "user.query.submit_requested"
      ? consumeRecentInputOperationId(session)
      : hook.toolUseId;
  const correlationId = hook.trajectoryId ?? session?.trajectoryId ?? hook.threadId;
  const parentEventId = hook.parentSpanId ?? session?.parentTrajectorySpanId;
  const toolSummary =
    hook.hookEvent === "ToolRequested" || hook.hookEvent === "ToolCompleted"
      ? extractToolInputSummary(hook.toolName, hook.toolInput, cwd)
      : {};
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
      ...(execution?.exitCode !== undefined ? { exitCode: execution.exitCode } : {}),
      ...(toolSummary.command ? { command: toolSummary.command } : {}),
      ...(toolSummary.filePath ? { filePath: toolSummary.filePath } : {}),
    },
  });
  if (hook.activityEventId) {
    event.eventId = hook.activityEventId;
  }
  if (contentText !== undefined) {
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
      bytesBase64: Buffer.from(contentText, "utf8").toString("base64"),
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
