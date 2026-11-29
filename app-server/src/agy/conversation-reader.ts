import {
  formatThreadPreviewText,
  type AppServerThreadDetail,
  type AppServerThreadRef,
} from "@runweave/shared/app-server-events";
import type { ConversationTurn } from "@runweave/shared/terminal/conversation";
import {
  decodeAgyArgValue,
  TurnActionsCollector,
} from "../agents/turn-actions.js";
import { asRecord, readString } from "../codex/helpers.js";
import type { AgySessionReader } from "./session-reader.js";

const AGY_EDIT_TOOLS = new Set([
  "edit_file",
  "write_file",
  "multi_edit",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
]);

const AGY_READ_TOOLS = new Set([
  "read_file",
  "view_file",
  "find_by_name",
  "grep_search",
  "list_dir",
  "view_file_outline",
  "view_code_item",
]);

const AGY_CMD_TOOLS = new Set(["run_command", "command_status"]);

type Thread = Pick<AppServerThreadRef, "agent" | "threadId"> &
  Partial<Pick<AppServerThreadRef, "cwd">>;

interface AgyTurnSettlementState {
  settled: boolean;
  completedAt?: string;
}

export function extractAgyUserText(raw: string): string {
  let trimmed = raw.trim();
  for (;;) {
    const next = trimmed
      .replace(
        /\s*<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>(?:(?!<\/?\1>)[\s\S])*?<\/\1>\s*$/,
        "",
      )
      .trim();
    if (next === trimmed) break;
    trimmed = next;
  }
  const wrapped = /^<USER_REQUEST>\s*([\s\S]*)\s*<\/USER_REQUEST>$/.exec(trimmed);
  if (wrapped) return wrapped[1]!.trim();
  return trimmed
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
}

function hasTruncatedContent(record: Record<string, unknown>): boolean {
  return (
    Array.isArray(record.truncated_fields) &&
    record.truncated_fields.some((field) => field === "content")
  );
}

/** Read-only native AGY projection from transcript_full.jsonl (fallback transcript.jsonl). */
export class AgyConversationReader {
  constructor(private readonly sessions: AgySessionReader) {}

  isSourceUnchanged(threadId: string, signature: string, expectedCwd?: string | null): Promise<boolean> {
    return this.sessions.isUnchanged(threadId, signature, expectedCwd);
  }

  async read(
    thread: Thread,
    signal?: AbortSignal,
    options?: { includeActions?: boolean },
  ) {
    if (thread.agent !== "agy") return null;
    const includeActions = options?.includeActions === true;
    const turns: ConversationTurn[] = [];
    const collectors = new Map<ConversationTurn, TurnActionsCollector>();
    const settlement = new Map<ConversationTurn, AgyTurnSettlementState>();
    let current: ConversationTurn | undefined;
    const pendingToolSlots: Array<
      { collector: TurnActionsCollector; commandIndex: number } | null
    > = [];
    let index = 0;
    let contentTruncated = false;

    const collectorFor = (turn: ConversationTurn): TurnActionsCollector => {
      let collector = collectors.get(turn);
      if (!collector) {
        collector = new TurnActionsCollector(thread.cwd);
        collectors.set(turn, collector);
      }
      return collector;
    };

    const result = await this.sessions.scan(
      thread.threadId,
      (record) => {
        index += 1;
        const source = readString(record.source);
        const type = readString(record.type);
        if (source === "SYSTEM" && type === "ERROR_MESSAGE") {
          if (includeActions && current) {
            collectorFor(current).addError(readString(record.content));
          }
          return;
        }
        if (source === "SYSTEM" || type === "SYSTEM_MESSAGE") return;
        const id = readString(record.id) ?? `${thread.threadId}:${index}`;
        const createdAt = readString(record.timestamp) ?? readString(record.created_at);

        if (source === "USER_EXPLICIT" && type === "USER_INPUT") {
          if (hasTruncatedContent(record)) contentTruncated = true;
          const raw = readString(record.content) ?? "";
          const text = extractAgyUserText(raw);
          current = {
            id,
            messages: [],
            ...(createdAt ? { startedAt: createdAt } : {}),
          };
          turns.push(current);
          settlement.set(current, { settled: false });
          pendingToolSlots.length = 0;
          if (text) {
            current.messages.push({
              id,
              role: "user",
              text,
              ...(createdAt ? { createdAt } : {}),
            });
          }
          return;
        }

        if (source === "MODEL" && type === "PLANNER_RESPONSE") {
          if (hasTruncatedContent(record)) contentTruncated = true;
          const text = readString(record.content)?.trim();
          const toolCalls = Array.isArray(record.tool_calls)
            ? record.tool_calls
            : [];
          if (!text && toolCalls.length === 0) return;
          if (!current) {
            current = {
              id,
              messages: [],
              ...(createdAt ? { startedAt: createdAt } : {}),
            };
            turns.push(current);
            settlement.set(current, { settled: false });
          }
          const turnState = settlement.get(current)!;
          if (toolCalls.length > 0) {
            turnState.settled = false;
            turnState.completedAt = undefined;
          } else if (text) {
            turnState.settled = true;
            turnState.completedAt = createdAt ?? undefined;
          }
          if (!text && !includeActions) return;
          if (includeActions && toolCalls.length > 0) {
            const collector = collectorFor(current);
            for (const rawCall of toolCalls) {
              const call = asRecord(rawCall);
              const name = readString(call?.name) ?? "";
              const args = asRecord(call?.args) ?? asRecord(call?.arguments);
              if (AGY_EDIT_TOOLS.has(name)) {
                collector.addEditedFile(
                  decodeAgyArgValue(args?.Path ?? args?.TargetFile ?? args?.path),
                );
                pendingToolSlots.push(null);
              } else if (AGY_READ_TOOLS.has(name)) {
                collector.addReadFile(
                  decodeAgyArgValue(
                    args?.Path ??
                      args?.AbsolutePath ??
                      args?.SearchPath ??
                      args?.DirectoryPath ??
                      args?.path,
                  ),
                );
                pendingToolSlots.push(null);
              } else if (AGY_CMD_TOOLS.has(name)) {
                const cmd = decodeAgyArgValue(args?.CommandLine ?? args?.command);
                const cmdIndex = collector.addCommand(cmd, null);
                pendingToolSlots.push(
                  cmdIndex !== null ? { collector, commandIndex: cmdIndex } : null,
                );
              } else {
                pendingToolSlots.push(null);
              }
            }
          }
          if (text) {
            current.messages.push({
              id,
              role: "assistant",
              text,
              ...(createdAt ? { createdAt } : {}),
            });
          }
          return;
        }

        if (includeActions && source === "MODEL" && type === "GENERIC") {
          const slot = pendingToolSlots.shift() ?? null;
          if (!slot) return;
          const content = readString(record.content) ?? "";
          const exitMatch = /Command exited with code (\d+)/u.exec(content);
          const exitCode = exitMatch ? Number.parseInt(exitMatch[1]!, 10) : null;
          const statusFailed = readString(record.status) === "ERROR";
          slot.collector.updateCommandResult(
            slot.commandIndex,
            exitCode,
            content,
            statusFailed,
          );
        }
      },
      signal,
      thread.cwd,
    );
    if (!result) return null;
    const lastTurn = turns.at(-1);
    for (const turn of turns) {
      if (includeActions) {
        const actions = collectors.get(turn)?.toActions();
        if (actions) turn.actions = actions;
      }
      const turnState = settlement.get(turn);
      const assistantMessages = turn.messages.filter(
        (message) => message.role === "assistant",
      );
      if (turnState?.settled && assistantMessages.length > 0) {
        for (let i = 0; i < assistantMessages.length; i += 1) {
          assistantMessages[i]!.phase =
            i === assistantMessages.length - 1 ? "final" : "commentary";
        }
        turn.inProgress = false;
        const completedAt =
          turnState.completedAt ??
          assistantMessages.at(-1)?.createdAt ??
          new Date().toISOString();
        if (completedAt) {
          turn.completedAt = completedAt;
        }
      } else {
        for (const message of assistantMessages) {
          message.phase = "commentary";
        }
        if (turn === lastTurn) {
          turn.inProgress = true;
        } else {
          turn.inProgress = false;
        }
      }
    }
    return { ...result, partial: result.partial || contentTruncated, turns };
  }

  async summary(thread: Thread): Promise<AppServerThreadDetail | null> {
    const result = await this.read(thread);
    if (!result) return null;
    return {
      provider: "agy",
      id: thread.threadId,
      status: "unknown",
      preview: formatThreadPreviewText(result.turns.at(-1)?.messages.at(-1)?.text),
      turns: [],
      lifecycle: [],
      lastLifecycleCursor: null,
      sourcePath: null,
    };
  }
}
