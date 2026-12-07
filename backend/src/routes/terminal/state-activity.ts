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
const MAX_USER_INPUT_STEP_ENTRIES = 512;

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

interface AgyPromptStepState {
  lastStep: number;
  awaitingFlushedStepAdvance: boolean;
}

const lastRecordedStepByCache = new WeakMap<
  Map<string, ActivityEventInput>,
  Map<string, AgyPromptStepState>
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

function getLastRecordedStepMap(
  hookActivityEvents: Map<string, ActivityEventInput>,
): Map<string, AgyPromptStepState> {
  let map = lastRecordedStepByCache.get(hookActivityEvents);
  if (!map) {
    map = new Map();
    lastRecordedStepByCache.set(hookActivityEvents, map);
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
  scopeOperationId?: string,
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
    // AGY user prompts use authoritative (panel, thread, userInputStepIndex) state tracking
    // + activityEventId dedup. Skipping the 2s text-TTL dedup prevents dropping genuine
    // repeat/missing-step/reset-step AGY prompts within 2 seconds.
    if (hook.agent === "agy" && eventName === "user.query.submit_requested") {
      return null;
    }
    const contentDigest = contentText
      ? crypto.createHash("sha256").update(contentText).digest("hex").slice(0, 16)
      : "";
    const stepPart =
      eventName === "user.query.submit_requested" && hook.userInputStepIndex !== undefined
        ? String(hook.userInputStepIndex)
        : "";
    const opPart = eventName === "user.query.submit_requested" ? (scopeOperationId ?? "") : "";
    return {
      key: `turn|${hook.terminalSessionId}|${hook.panelId ?? ""}|${hook.agent}|${eventName}|${hook.threadId ?? ""}|${hook.turnId ?? ""}|${stepPart}|${opPart}|${contentDigest}`,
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
  panelId?: string | null,
): string | undefined {
  if (!session) return undefined;
  const panelKey = panelId?.trim() || "";
  if (session.lastInputOperationsByPanel) {
    const panelEntry = session.lastInputOperationsByPanel.get(panelKey);
    if (panelEntry) {
      session.lastInputOperationsByPanel.delete(panelKey);
      if (Date.now() - panelEntry.recordedAt <= LAST_INPUT_OPERATION_TTL_MS) {
        return panelEntry.operationId;
      }
      return undefined;
    }
  }
  // Legacy fallback only when no specific panelId is targeted, so parallel panes never steal slots.
  if (!panelKey && session.lastInputOperation) {
    const recent = session.lastInputOperation;
    session.lastInputOperation = undefined;
    if (Date.now() - recent.recordedAt <= LAST_INPUT_OPERATION_TTL_MS) {
      return recent.operationId;
    }
  }
  return undefined;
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
  const scopeOperationId =
    eventName === "user.query.submit_requested"
      ? consumeRecentInputOperationId(session, hook.panelId)
      : hook.toolUseId;
  if (eventName === "agent.response.observed" && hook.agent === "agy") {
    // Once a turn finishes, any subsequent PreInvocation with a higher step_index is a new turn.
    const stepMap = getLastRecordedStepMap(hookActivityEvents);
    const stepKey = `${hook.terminalSessionId}|${hook.panelId ?? ""}|${hook.threadId ?? ""}`;
    const existing = stepMap.get(stepKey);
    if (existing && existing.awaitingFlushedStepAdvance) {
      stepMap.set(stepKey, {
        lastStep: existing.lastStep,
        awaitingFlushedStepAdvance: false,
      });
    }
  }
  if (eventName === "user.query.submit_requested" && hook.agent === "agy") {
    const stepMap = getLastRecordedStepMap(hookActivityEvents);
    const stepKey = `${hook.terminalSessionId}|${hook.panelId ?? ""}|${hook.threadId ?? ""}`;
    const prevState = stepMap.get(stepKey);
    const incomingStep = hook.userInputStepIndex;
    // Fail-open when incomingStep is missing or reset (< lastStep).
    // Skip internal continuations when:
    //  1) incomingStep === lastStep and no fresh panel inputOperationId arrived; OR
    //  2) previous turn's first PreInvocation arrived before transcript flushed (consuming a
    //     fresh inputOperationId at old lastStep) and this internal continuation now observes
    //     the newly flushed step (> lastStep) without a new inputOperationId.
    if (incomingStep !== undefined && prevState !== undefined && !scopeOperationId) {
      if (incomingStep === prevState.lastStep) {
        return;
      }
      if (incomingStep > prevState.lastStep && prevState.awaitingFlushedStepAdvance) {
        stepMap.delete(stepKey);
        stepMap.set(stepKey, {
          lastStep: incomingStep,
          awaitingFlushedStepAdvance: false,
        });
        return;
      }
    }
    if (incomingStep !== undefined) {
      const unflushedFreshTurn = Boolean(
        scopeOperationId && prevState !== undefined && incomingStep === prevState.lastStep,
      );
      stepMap.delete(stepKey);
      stepMap.set(stepKey, {
        lastStep: incomingStep,
        awaitingFlushedStepAdvance: unflushedFreshTurn,
      });
      if (stepMap.size > MAX_USER_INPUT_STEP_ENTRIES) {
        const oldestKey = stepMap.keys().next().value;
        if (oldestKey !== undefined) stepMap.delete(oldestKey);
      }
    } else if (prevState && prevState.awaitingFlushedStepAdvance) {
      stepMap.set(stepKey, {
        lastStep: prevState.lastStep,
        awaitingFlushedStepAdvance: false,
      });
    }
  }
  const semanticDedup = buildSemanticDedupKey(
    hook,
    eventName,
    contentText,
    scopeOperationId,
  );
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
      ...(hook.userInputStepIndex !== undefined
        ? { userInputStepIndex: hook.userInputStepIndex }
        : {}),
      ...(hook.hookBundleSha256 ? { hookBundleSha256: hook.hookBundleSha256 } : {}),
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
