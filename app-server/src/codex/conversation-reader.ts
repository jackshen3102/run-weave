import type { ConversationSessionMetrics, ConversationTurn } from "@runweave/shared/terminal/conversation";
import { asRecord, readNonNegativeNumber, readString } from "./helpers.js";
import type { CodexRolloutLifecycleReader } from "./lifecycle-reader.js";
import { conversationText, isInjectedCodexContext, scanConversationSource } from "../agents/conversation-source.js";
import { extractPatchFilePaths, TurnActionsCollector } from "../agents/turn-actions.js";

const CODEX_CMD_TOOLS = new Set([
  "exec_command",
  "shell_command",
  "functions.exec_command",
  "functions.shell_command",
  "shell",
]);

const CODEX_PATCH_TOOLS = new Set(["apply_patch", "functions.apply_patch"]);
const CODEX_READ_TOOLS = new Set(["read_file", "view_file", "functions.read_file"]);

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return asRecord(parsed) ?? null;
  } catch {
    return null;
  }
}

function readUsage(infoValue: unknown): ConversationSessionMetrics | undefined {
  const info = asRecord(infoValue);
  const last = asRecord(info?.last_token_usage);
  const input = readNonNegativeNumber(last?.input_tokens);
  const cached = readNonNegativeNumber(last?.cached_input_tokens);
  const used = readNonNegativeNumber(last?.total_tokens) ?? input;
  if (used === undefined) return undefined;
  return {
    latestContextTokens: used,
    contextWindowLimit: readNonNegativeNumber(info?.model_context_window),
    cacheHitRatio: input && cached !== undefined && cached <= input ? cached / input : undefined,
  };
}

export class CodexConversationReader {
  constructor(private readonly paths: CodexRolloutLifecycleReader) {}

  async read(
    threadId: string,
    signal?: AbortSignal,
    options?: { includeActions?: boolean; metricsOnly?: boolean },
  ) {
    const file = await this.paths.findThreadPath(threadId);
    if (!file) return null;
    const includeActions = options?.includeActions === true;
    let sessionMetrics: ConversationSessionMetrics | undefined;
    let valid = false;
    let identityMismatch = false;
    let turnId: string | null = null;
    let sessionCwd: string | null = null;
    let current: ConversationTurn | undefined;
    let lastTurnSettled = true;
    const turns: ConversationTurn[] = [];
    const collectors = new Map<ConversationTurn, TurnActionsCollector>();
    const pendingCommands = new Map<
      string,
      { collector: TurnActionsCollector; commandIndex: number }
    >();
    const seen = new Set<string>();

    const collectorFor = (turn: ConversationTurn): TurnActionsCollector => {
      let collector = collectors.get(turn);
      if (!collector) {
        collector = new TurnActionsCollector(sessionCwd);
        collectors.set(turn, collector);
      }
      return collector;
    };

    const consume = (record: Record<string, unknown>, offset: number, truncated: boolean) => {
      const item = asRecord(record.payload);
      if (!item) return;
      if (record.type === "session_meta") {
        identityMismatch ||= item.id !== threadId;
        valid = item.id === threadId;
        sessionCwd = readString(item.cwd) ?? sessionCwd;
        return;
      }
      if (record.type === "event_msg" && item.type === "token_count") {
        sessionMetrics = readUsage(item.info) ?? sessionMetrics;
        return;
      }
      if (options?.metricsOnly) return;
      if (record.type === "event_msg" && item.type === "task_started") {
        turnId = readString(item.turn_id) ?? readString(item.turnId);
        current = undefined;
        lastTurnSettled = false;
        return;
      }
      if (
        record.type === "event_msg" &&
        (item.type === "task_complete" || item.type === "turn_aborted")
      ) {
        lastTurnSettled = true;
        return;
      }
      if (record.type !== "response_item") return;

      if (includeActions && current) {
        if (item.type === "function_call" || item.type === "custom_tool_call") {
          const name = readString(item.name) ?? "";
          const callId = readString(item.call_id) ?? "";
          const collector = collectorFor(current);
          if (CODEX_PATCH_TOOLS.has(name)) {
            const rawPatch =
              readString(item.input) ??
              readString(item.arguments) ??
              readString(parseJsonObject(item.arguments)?.patch) ??
              "";
            for (const filePath of extractPatchFilePaths(rawPatch)) {
              collector.addEditedFile(filePath);
            }
          } else if (CODEX_CMD_TOOLS.has(name)) {
            const parsedArgs = parseJsonObject(item.arguments);
            const rawCmd =
              readString(parsedArgs?.cmd) ??
              readString(parsedArgs?.command) ??
              (Array.isArray(parsedArgs?.command)
                ? parsedArgs.command.map(String).join(" ")
                : null);
            const cmdIndex = collector.addCommand(rawCmd, null);
            if (cmdIndex !== null && callId) {
              pendingCommands.set(callId, { collector, commandIndex: cmdIndex });
            }
          } else if (CODEX_READ_TOOLS.has(name)) {
            const parsedArgs = parseJsonObject(item.arguments);
            collector.addReadFile(
              readString(parsedArgs?.path) ?? readString(parsedArgs?.file_path),
            );
          }
          return;
        }
        if (
          item.type === "function_call_output" ||
          item.type === "custom_tool_call_output"
        ) {
          const callId = readString(item.call_id) ?? "";
          const matched = callId ? pendingCommands.get(callId) : undefined;
          if (!matched) return;
          pendingCommands.delete(callId);
          const rawOutput =
            typeof item.output === "string"
              ? item.output
              : JSON.stringify(item.output ?? "");
          const parsedReceipt = parseJsonObject(item.output);
          let exitCode: number | null =
            typeof parsedReceipt?.exit_code === "number"
              ? parsedReceipt.exit_code
              : null;
          const outputText =
            typeof parsedReceipt?.output === "string"
              ? parsedReceipt.output
              : rawOutput;
          if (exitCode === null) {
            const m = /Process exited with code (\d+)/u.exec(outputText);
            if (m) exitCode = Number.parseInt(m[1]!, 10);
          }
          matched.collector.updateCommandResult(
            matched.commandIndex,
            exitCode,
            outputText,
          );
          return;
        }
      }

      if (item.type !== "message") return;
      if (item.role !== "user" && item.role !== "assistant") return;
      if (item.role === "assistant" &&
        ((item.channel != null && !["commentary", "final", "final_answer"].includes(String(item.channel))) ||
         (item.phase != null && !["commentary", "final", "final_answer"].includes(String(item.phase))))) return;
      const text = conversationText(item.content);
      if (!text.trim() || (item.role === "user" && isInjectedCodexContext(text))) return;
      const id = readString(item.id) ?? `record:${offset}`;
      if (seen.has(id)) return;
      seen.add(id);
      if (item.role === "user") {
        // Several steered user messages can belong to one running turn.
        if (!current || current.messages.some((message) => message.role === "assistant")) {
          current = { id: turnId ? `${turnId}:${id}` : id, messages: [], ...(turnId ? { rawTurnId: turnId } : {}) };
          turns.push(current);
          lastTurnSettled = false;
        }
      }
      if (!current && truncated) {
        current = { id: turnId ? `${turnId}:${id}` : id, messages: [], ...(turnId ? { rawTurnId: turnId } : {}) };
        turns.push(current);
      }
      if (!current) return;
      current.messages.push({ id, role: item.role, text,
        ...(turnId ? { rawTurnId: turnId } : {}),
        ...(item.role === "assistant" && (item.phase ?? item.channel) != null
          ? { phase: (item.phase ?? item.channel) === "commentary" ? "commentary" as const : "final" as const } : {}),
        ...(typeof record.timestamp === "string" ? { createdAt: record.timestamp } : {}) });
    };
    // Most recent requests fit in the tail. Fall back to the normal read window
    // when a large tool result follows the last usage event.
    let result = await scanConversationSource(file, consume, signal, undefined,
      options?.metricsOnly ? 256 * 1024 : undefined);
    if (options?.metricsOnly && result?.truncated && valid && !identityMismatch && !sessionMetrics) {
      valid = false;
      result = await scanConversationSource(file, consume, signal);
    }
    if (!result || !valid || identityMismatch) return null;
    if (includeActions) {
      for (const turn of turns) {
        const actions = collectors.get(turn)?.toActions();
        if (actions) turn.actions = actions;
      }
      const last = turns.at(-1);
      if (last && !lastTurnSettled) last.inProgress = true;
    }
    return { ...result, turns, ...(sessionMetrics && { sessionMetrics }) };
  }
}
