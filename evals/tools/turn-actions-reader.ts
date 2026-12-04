import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface CuratedCommandAction {
  command: string;
  exitCode?: number | null;
  failedExcerpt?: string;
  turnId?: string;
}

export interface CuratedTurnActions {
  editedFiles: string[];
  readFiles: string[];
  commands: CuratedCommandAction[];
  errors?: string[];
  omittedCount?: number;
}

export interface ParsedNativeTurn {
  id: string;
  rawTurnId?: string;
  messageIds: string[];
  actions?: CuratedTurnActions;
}

export interface ThreadTurnActionsJoin {
  provider: "agy" | "codex" | "unknown";
  sourcePath?: string;
  totalTurns: number;
  windowTurnCount: number;
  windowActions: CuratedTurnActions;
  lastTurnActions: CuratedTurnActions;
  hasNonZeroCommandInWindow: boolean;
  hasPassingCommandInWindow: boolean;
}

const MAX_FILES = 48;
const MAX_COMMANDS = 48;
const MAX_ERRORS = 12;
const MAX_COMMAND_CHARS = 240;
const MAX_ERROR_CHARS = 240;
const MAX_FAILED_EXCERPT_CHARS = 400;
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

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

const CODEX_CMD_TOOLS = new Set([
  "exec_command",
  "shell_command",
  "functions.exec_command",
  "functions.shell_command",
  "shell",
]);

const CODEX_PATCH_TOOLS = new Set(["apply_patch", "functions.apply_patch"]);
const CODEX_READ_TOOLS = new Set(["read_file", "view_file", "functions.read_file"]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function normalizeSingleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

function tailChars(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(trimmed.length - maxChars).trim();
}

function normalizePath(rawPath: string | null | undefined, cwd?: string | null): string | null {
  if (!rawPath) return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  if (cwd && path.isAbsolute(trimmed)) {
    const rel = path.relative(path.resolve(cwd), path.resolve(trimmed));
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel;
    }
  }
  return trimmed;
}

function decodeAgyArgValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall back to raw string
    }
  }
  return trimmed;
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== "string") return null;
  try {
    return asRecord(JSON.parse(raw)) ?? null;
  } catch {
    return null;
  }
}

function extractPatchFilePaths(patchText: string): string[] {
  const results: string[] = [];
  const pattern = /^\*\*\* (?:Update|Add|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gmu;
  for (const match of patchText.matchAll(pattern)) {
    const candidate = (match[1] ?? match[2] ?? "").trim();
    if (candidate) results.push(candidate);
  }
  return results;
}

function unwrapCodexCommand(rawCommand: unknown, parsedCmd: unknown): string | null {
  if (Array.isArray(parsedCmd) && parsedCmd.length === 1) {
    const single = readString(asRecord(parsedCmd[0])?.cmd);
    if (single) return single;
  }
  if (Array.isArray(rawCommand)) {
    const parts = rawCommand.filter((p): p is string => typeof p === "string");
    if (
      parts.length === 3 &&
      /(?:^|[\\/])(?:zsh|bash|sh|dash|pwsh|powershell)(?:\.exe)?$/iu.test(parts[0]!) &&
      /^(?:-[a-z]*c|-Command)$/iu.test(parts[1]!)
    ) {
      return parts[2]!;
    }
    return parts.length > 0 ? parts.join(" ") : null;
  }
  if (typeof rawCommand === "string") return rawCommand;
  if (Array.isArray(parsedCmd) && parsedCmd.length > 0) {
    const joined = parsedCmd
      .map((part) => readString(asRecord(part)?.cmd))
      .filter(Boolean)
      .join(" && ");
    return joined || null;
  }
  return null;
}

class LocalActionsCollector {
  private readonly editedSet = new Set<string>();
  private readonly readSet = new Set<string>();
  private readonly errorSet = new Set<string>();
  readonly editedFiles: string[] = [];
  readonly readFiles: string[] = [];
  readonly commands: CuratedCommandAction[] = [];
  readonly errors: string[] = [];
  omittedCount = 0;

  constructor(
    private readonly cwd?: string | null,
    private readonly turnId?: string,
  ) {}

  addEditedFile(rawPath: string | null | undefined): void {
    const norm = normalizePath(rawPath, this.cwd);
    if (!norm || this.editedSet.has(norm)) return;
    if (this.editedFiles.length >= MAX_FILES) {
      this.omittedCount += 1;
      return;
    }
    this.editedSet.add(norm);
    this.editedFiles.push(norm);
  }

  addReadFile(rawPath: string | null | undefined): void {
    const norm = normalizePath(rawPath, this.cwd);
    if (!norm || this.readSet.has(norm)) return;
    if (this.readFiles.length >= MAX_FILES) {
      this.omittedCount += 1;
      return;
    }
    this.readSet.add(norm);
    this.readFiles.push(norm);
  }

  addCommand(
    rawCommand: string | null | undefined,
    exitCode?: number | null,
    failedOutput?: string,
  ): number | null {
    if (!rawCommand) return null;
    const command = normalizeSingleLine(rawCommand, MAX_COMMAND_CHARS);
    if (!command) return null;
    const entry: CuratedCommandAction = {
      command,
      ...(this.turnId ? { turnId: this.turnId } : {}),
    };
    if (exitCode !== undefined) entry.exitCode = exitCode;
    if (failedOutput && exitCode !== 0) {
      const excerpt = tailChars(failedOutput, MAX_FAILED_EXCERPT_CHARS);
      if (excerpt) entry.failedExcerpt = excerpt;
    }
    this.commands.push(entry);
    return this.commands.length - 1;
  }

  updateCommandResult(
    index: number | null,
    exitCode: number | null,
    output?: string,
    explicitFailed = false,
  ): void {
    if (index === null || index < 0 || index >= this.commands.length) return;
    const entry = this.commands[index]!;
    entry.exitCode = exitCode;
    const failed = explicitFailed || (exitCode !== null && exitCode !== 0);
    if (failed && output) {
      const excerpt = tailChars(output, MAX_FAILED_EXCERPT_CHARS);
      if (excerpt) entry.failedExcerpt = excerpt;
    }
  }

  addError(rawMessage: string | null | undefined): void {
    if (!rawMessage) return;
    const message = normalizeSingleLine(rawMessage, MAX_ERROR_CHARS);
    if (!message || this.errorSet.has(message)) return;
    if (this.errors.length >= MAX_ERRORS) {
      this.omittedCount += 1;
      return;
    }
    this.errorSet.add(message);
    this.errors.push(message);
  }

  toActions(): CuratedTurnActions | undefined {
    if (
      this.editedFiles.length === 0 &&
      this.readFiles.length === 0 &&
      this.commands.length === 0 &&
      this.errors.length === 0
    ) {
      return undefined;
    }
    const overflowCommands = Math.max(0, this.commands.length - MAX_COMMANDS);
    const commands =
      overflowCommands > 0 ? this.commands.slice(-MAX_COMMANDS) : this.commands;
    const totalOmitted = this.omittedCount + overflowCommands;
    return {
      editedFiles: this.editedFiles,
      readFiles: this.readFiles,
      commands,
      ...(this.errors.length > 0 ? { errors: this.errors } : {}),
      ...(totalOmitted > 0 ? { omittedCount: totalOmitted } : {}),
    };
  }
}

function emptyActions(): CuratedTurnActions {
  return { editedFiles: [], readFiles: [], commands: [] };
}

function readJsonlBoundedWithOffsets(
  filePath: string,
): Array<{ line: string; offset: number }> {
  try {
    const stat = fs.statSync(filePath);
    let buf: Buffer;
    let baseOffset = 0;
    let skipFirstPartialLine = false;
    if (stat.size <= MAX_TRANSCRIPT_BYTES) {
      buf = fs.readFileSync(filePath);
    } else {
      const fd = fs.openSync(filePath, "r");
      try {
        buf = Buffer.allocUnsafe(MAX_TRANSCRIPT_BYTES);
        baseOffset = stat.size - MAX_TRANSCRIPT_BYTES;
        const bytesRead = fs.readSync(fd, buf, 0, MAX_TRANSCRIPT_BYTES, baseOffset);
        buf = buf.subarray(0, bytesRead);
        skipFirstPartialLine = true;
      } finally {
        fs.closeSync(fd);
      }
    }
    const rows: Array<{ line: string; offset: number }> = [];
    let pos = 0;
    if (skipFirstPartialLine) {
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return [];
      pos = nl + 1;
    }
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      const end = nl >= 0 ? nl : buf.length;
      rows.push({
        line: buf.subarray(pos, end).toString("utf8"),
        offset: baseOffset + pos,
      });
      if (nl < 0) break;
      pos = nl + 1;
    }
    return rows;
  } catch {
    return [];
  }
}

function readJsonlBounded(filePath: string): string[] {
  return readJsonlBoundedWithOffsets(filePath).map((r) => r.line);
}

function extractCodexMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const rec = asRecord(part);
      return readString(rec?.text) ?? readString(rec?.output_text) ?? readString(rec?.input_text) ?? "";
    })
    .filter(Boolean)
    .join("\n");
}

function isInjectedCodexContextText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith("# AGENTS.md instructions") ||
    trimmed.startsWith("<environment_context>") ||
    trimmed.startsWith("<user_instructions>") ||
    trimmed.startsWith("<INSTRUCTIONS>") ||
    trimmed.startsWith("<permissions instructions>") ||
    trimmed.startsWith("<collaboration_mode>")
  );
}

export function locateAgyTranscript(threadId: string): string | null {
  const brainDir =
    process.env.RUNWEAVE_AGY_BRAIN_DIR?.trim() ||
    path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
  const logsDir = path.join(brainDir, threadId, ".system_generated", "logs");
  const fullPath = path.join(logsDir, "transcript_full.jsonl");
  if (fs.existsSync(fullPath)) return fullPath;
  const compactPath = path.join(logsDir, "transcript.jsonl");
  if (fs.existsSync(compactPath)) return compactPath;
  return null;
}

export function buildCodexSessionIndex(): Map<string, string> {
  const index = new Map<string, string>();
  const codexHome =
    process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  const roots = [
    path.join(codexHome, "sessions"),
    path.join(codexHome, "archived_sessions"),
  ];
  const uuidRe =
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const stack = [root];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          const match = uuidRe.exec(entry.name);
          if (match?.[1] && !index.has(match[1])) {
            index.set(match[1], full);
          }
        }
      }
    }
  }
  return index;
}

export function parseAgyTranscriptTurns(
  threadId: string,
  filePath: string,
  cwd?: string | null,
): ParsedNativeTurn[] {
  const lines = readJsonlBounded(filePath);
  const turns: ParsedNativeTurn[] = [];
  const collectors = new Map<ParsedNativeTurn, LocalActionsCollector>();
  const pendingSlots: Array<
    { collector: LocalActionsCollector; commandIndex: number } | null
  > = [];
  let current: ParsedNativeTurn | undefined;
  let lineIndex = 0;

  const collectorFor = (turn: ParsedNativeTurn): LocalActionsCollector => {
    let collector = collectors.get(turn);
    if (!collector) {
      collector = new LocalActionsCollector(cwd, turn.id);
      collectors.set(turn, collector);
    }
    return collector;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let record: Record<string, unknown> | undefined;
    try {
      record = asRecord(JSON.parse(trimmed));
    } catch {
      continue;
    }
    if (!record) continue;
    lineIndex += 1;

    const source = readString(record.source);
    const type = readString(record.type);
    const id = readString(record.id) ?? `${threadId}:${lineIndex}`;

    if (source === "SYSTEM" && type === "ERROR_MESSAGE") {
      if (current) collectorFor(current).addError(readString(record.content));
      continue;
    }
    if (source === "SYSTEM" || type === "SYSTEM_MESSAGE") continue;

    if (source === "USER_EXPLICIT" && type === "USER_INPUT") {
      current = { id, rawTurnId: id, messageIds: [id] };
      turns.push(current);
      pendingSlots.length = 0;
      continue;
    }

    if (source === "MODEL" && type === "PLANNER_RESPONSE") {
      if (!current) {
        current = { id, rawTurnId: id, messageIds: [] };
        turns.push(current);
      }
      current.messageIds.push(id);
      const toolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
      if (toolCalls.length > 0) {
        const collector = collectorFor(current);
        for (const rawCall of toolCalls) {
          const call = asRecord(rawCall);
          const name = readString(call?.name) ?? "";
          const args = asRecord(call?.args) ?? asRecord(call?.arguments);
          if (AGY_EDIT_TOOLS.has(name)) {
            collector.addEditedFile(
              decodeAgyArgValue(args?.Path ?? args?.TargetFile ?? args?.path),
            );
            pendingSlots.push(null);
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
            pendingSlots.push(null);
          } else if (AGY_CMD_TOOLS.has(name)) {
            const cmd = decodeAgyArgValue(args?.CommandLine ?? args?.command);
            const cmdIndex = collector.addCommand(cmd, null);
            pendingSlots.push(
              cmdIndex !== null ? { collector, commandIndex: cmdIndex } : null,
            );
          } else {
            pendingSlots.push(null);
          }
        }
      }
      continue;
    }

    if (source === "MODEL" && type === "GENERIC") {
      const slot = pendingSlots.shift() ?? null;
      if (!slot) continue;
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
  }

  for (const turn of turns) {
    const actions = collectors.get(turn)?.toActions();
    if (actions) turn.actions = actions;
  }
  return turns;
}

export function parseCodexRolloutTurns(filePath: string): ParsedNativeTurn[] {
  const rows = readJsonlBoundedWithOffsets(filePath);
  const turns: ParsedNativeTurn[] = [];
  const collectors = new Map<ParsedNativeTurn, LocalActionsCollector>();
  const pendingCommands = new Map<
    string,
    { collector: LocalActionsCollector; commandIndex: number; normalizedCommand: string }
  >();
  const seenCompletedItemIds = new Set<string>();
  const seenMessageIds = new Set<string>();
  const turnHasAssistant = new WeakSet<ParsedNativeTurn>();
  let sessionCwd: string | null = null;
  let turnId: string | null = null;
  let current: ParsedNativeTurn | undefined;

  const collectorFor = (turn: ParsedNativeTurn): LocalActionsCollector => {
    let collector = collectors.get(turn);
    if (!collector) {
      collector = new LocalActionsCollector(sessionCwd, turn.rawTurnId ?? turn.id);
      collectors.set(turn, collector);
    }
    return collector;
  };

  for (const { line: rawLine, offset } of rows) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let record: Record<string, unknown> | undefined;
    try {
      record = asRecord(JSON.parse(trimmed));
    } catch {
      continue;
    }
    if (!record) continue;
    const payload = asRecord(record.payload);
    if (!payload) continue;

    if (record.type === "session_meta") {
      sessionCwd = readString(payload.cwd) ?? sessionCwd;
      continue;
    }
    if (record.type === "event_msg" && payload.type === "task_started") {
      turnId = readString(payload.turn_id) ?? readString(payload.turnId) ?? null;
      current = undefined;
      continue;
    }
    if (record.type === "event_msg" && payload.type === "item_completed" && current) {
      const completed = asRecord(payload.item);
      if (!completed) continue;
      const status = readString(completed.status);
      if (status && status !== "completed" && status !== "failed") continue;
      const itemId = readString(completed.id);
      if (itemId) {
        if (seenCompletedItemIds.has(itemId)) continue;
        seenCompletedItemIds.add(itemId);
      }
      const collector = collectorFor(current);
      if (completed.type === "FileChange") {
        const changes = completed.changes;
        if (Array.isArray(changes)) {
          for (const entry of changes) {
            const rec = asRecord(entry);
            collector.addEditedFile(readString(rec?.path) ?? readString(rec?.file_path));
            collector.addEditedFile(
              readString(rec?.move_path) ??
                readString(rec?.movePath) ??
                readString(rec?.new_path),
            );
          }
        } else {
          const changesMap = asRecord(changes);
          if (changesMap) {
            for (const [filePathKey, val] of Object.entries(changesMap)) {
              collector.addEditedFile(filePathKey);
              const rec = asRecord(val);
              collector.addEditedFile(
                readString(rec?.move_path) ??
                  readString(rec?.movePath) ??
                  readString(rec?.new_path),
              );
            }
          }
        }
      } else if (completed.type === "CommandExecution") {
        const rawCmd = unwrapCodexCommand(completed.command, completed.parsed_cmd);
        const normCmd = rawCmd ? normalizeSingleLine(rawCmd, MAX_COMMAND_CHARS) : "";
        const exitCode =
          typeof completed.exit_code === "number" ? completed.exit_code : null;
        const outputText =
          readString(completed.aggregated_output) ?? readString(completed.stderr);
        const explicitFailed = status === "failed";
        if (itemId && pendingCommands.has(itemId)) {
          const matched = pendingCommands.get(itemId)!;
          pendingCommands.delete(itemId);
          matched.collector.updateCommandResult(
            matched.commandIndex,
            exitCode,
            outputText,
            explicitFailed,
          );
          continue;
        }
        let matchedByCmd = false;
        if (normCmd) {
          for (const [key, entry] of pendingCommands.entries()) {
            if (entry.collector === collector && entry.normalizedCommand === normCmd) {
              pendingCommands.delete(key);
              collector.updateCommandResult(
                entry.commandIndex,
                exitCode,
                outputText,
                explicitFailed,
              );
              matchedByCmd = true;
              break;
            }
          }
        }
        if (!matchedByCmd) {
          const idx = collector.addCommand(rawCmd, exitCode, outputText);
          if (explicitFailed && exitCode === null && idx !== null) {
            collector.updateCommandResult(idx, null, outputText, true);
          }
        }
      }
      continue;
    }

    if (record.type !== "response_item") continue;

    if (
      current &&
      (payload.type === "function_call" || payload.type === "custom_tool_call")
    ) {
      const collector = collectorFor(current);
      const name = readString(payload.name) ?? "";
      const callId = readString(payload.call_id) ?? "";
      if (CODEX_PATCH_TOOLS.has(name)) {
        const rawPatch =
          readString(payload.input) ??
          readString(payload.arguments) ??
          readString(parseJsonObject(payload.arguments)?.patch) ??
          "";
        for (const p of extractPatchFilePaths(rawPatch)) collector.addEditedFile(p);
      } else if (CODEX_CMD_TOOLS.has(name)) {
        if (!callId || !seenCompletedItemIds.has(callId)) {
          const parsedArgs = parseJsonObject(payload.arguments);
          const rawCmd =
            readString(parsedArgs?.cmd) ??
            readString(parsedArgs?.command) ??
            (Array.isArray(parsedArgs?.command)
              ? parsedArgs.command.map(String).join(" ")
              : null);
          const idx = collector.addCommand(rawCmd, null);
          if (idx !== null && callId) {
            pendingCommands.set(callId, {
              collector,
              commandIndex: idx,
              normalizedCommand: rawCmd
                ? normalizeSingleLine(rawCmd, MAX_COMMAND_CHARS)
                : "",
            });
          }
        }
      } else if (CODEX_READ_TOOLS.has(name)) {
        const parsedArgs = parseJsonObject(payload.arguments);
        collector.addReadFile(
          readString(parsedArgs?.path) ?? readString(parsedArgs?.file_path),
        );
      }
      continue;
    }

    if (
      current &&
      (payload.type === "function_call_output" ||
        payload.type === "custom_tool_call_output")
    ) {
      const callId = readString(payload.call_id) ?? "";
      const matched = callId ? pendingCommands.get(callId) : undefined;
      if (!matched) continue;
      pendingCommands.delete(callId);
      const rawOutput =
        typeof payload.output === "string"
          ? payload.output
          : JSON.stringify(payload.output ?? "");
      const parsedReceipt = parseJsonObject(payload.output);
      let exitCode: number | null =
        typeof parsedReceipt?.exit_code === "number" ? parsedReceipt.exit_code : null;
      const outputText =
        typeof parsedReceipt?.output === "string" ? parsedReceipt.output : rawOutput;
      if (exitCode === null) {
        const m = /Process exited with code (\d+)/u.exec(outputText);
        if (m) exitCode = Number.parseInt(m[1]!, 10);
      }
      matched.collector.updateCommandResult(matched.commandIndex, exitCode, outputText);
      continue;
    }

    if (payload.type === "message" && (payload.role === "user" || payload.role === "assistant")) {
      const text = extractCodexMessageText(payload.content);
      if (payload.role === "user" && text.trim() && isInjectedCodexContextText(text)) {
        continue;
      }
      const msgId = readString(payload.id) ?? `record:${offset}`;
      if (seenMessageIds.has(msgId)) continue;
      seenMessageIds.add(msgId);
      if (payload.role === "user") {
        if (!current || turnHasAssistant.has(current)) {
          current = {
            id: turnId ? `${turnId}:${msgId}` : msgId,
            ...(turnId ? { rawTurnId: turnId } : {}),
            messageIds: [msgId],
          };
          turns.push(current);
        } else {
          current.messageIds.push(msgId);
        }
      } else if (payload.role === "assistant") {
        if (!current) {
          current = {
            id: turnId ? `${turnId}:${msgId}` : msgId,
            ...(turnId ? { rawTurnId: turnId } : {}),
            messageIds: [],
          };
          turns.push(current);
        }
        current.messageIds.push(msgId);
        turnHasAssistant.add(current);
      }
    }
  }

  for (const turn of turns) {
    const actions = collectors.get(turn)?.toActions();
    if (actions) turn.actions = actions;
  }
  return turns;
}

export function aggregateTurnActions(turns: ParsedNativeTurn[]): CuratedTurnActions {
  const editedSet = new Set<string>();
  const readSet = new Set<string>();
  const errorSet = new Set<string>();
  const editedFiles: string[] = [];
  const readFiles: string[] = [];
  const commands: CuratedCommandAction[] = [];
  const errors: string[] = [];
  let omittedCount = 0;

  for (const turn of turns) {
    const act = turn.actions;
    if (!act) continue;
    omittedCount += act.omittedCount ?? 0;
    for (const f of act.editedFiles) {
      if (!editedSet.has(f)) {
        if (editedFiles.length < MAX_FILES) {
          editedSet.add(f);
          editedFiles.push(f);
        } else {
          omittedCount += 1;
        }
      }
    }
    for (const f of act.readFiles) {
      if (!readSet.has(f)) {
        if (readFiles.length < MAX_FILES) {
          readSet.add(f);
          readFiles.push(f);
        } else {
          omittedCount += 1;
        }
      }
    }
    for (const cmd of act.commands) {
      commands.push({ ...cmd, turnId: cmd.turnId ?? turn.rawTurnId ?? turn.id });
    }
    for (const err of act.errors ?? []) {
      if (!errorSet.has(err)) {
        if (errors.length < MAX_ERRORS) {
          errorSet.add(err);
          errors.push(err);
        } else {
          omittedCount += 1;
        }
      }
    }
  }

  const overflowCommands = Math.max(0, commands.length - MAX_COMMANDS);
  const finalCommands =
    overflowCommands > 0 ? commands.slice(-MAX_COMMANDS) : commands;
  omittedCount += overflowCommands;

  return {
    editedFiles,
    readFiles,
    commands: finalCommands,
    ...(errors.length > 0 ? { errors } : {}),
    ...(omittedCount > 0 ? { omittedCount } : {}),
  };
}

export class NativeTurnActionsCache {
  private readonly codexIndex: Map<string, string>;
  private readonly turnsCache = new Map<
    string,
    { provider: "agy" | "codex" | "unknown"; sourcePath?: string; turns: ParsedNativeTurn[] }
  >();

  constructor() {
    this.codexIndex = buildCodexSessionIndex();
  }

  loadThread(threadId: string, cwd?: string | null): {
    provider: "agy" | "codex" | "unknown";
    sourcePath?: string;
    turns: ParsedNativeTurn[];
  } {
    const cached = this.turnsCache.get(threadId);
    if (cached) return cached;

    const agyPath = locateAgyTranscript(threadId);
    if (agyPath) {
      const entry = {
        provider: "agy" as const,
        sourcePath: agyPath,
        turns: parseAgyTranscriptTurns(threadId, agyPath, cwd),
      };
      this.turnsCache.set(threadId, entry);
      return entry;
    }

    const codexPath = this.codexIndex.get(threadId);
    if (codexPath) {
      const entry = {
        provider: "codex" as const,
        sourcePath: codexPath,
        turns: parseCodexRolloutTurns(codexPath),
      };
      this.turnsCache.set(threadId, entry);
      return entry;
    }

    const empty = { provider: "unknown" as const, turns: [] };
    this.turnsCache.set(threadId, empty);
    return empty;
  }

  joinDecisionWindow(params: {
    threadId: string;
    taskStartMessageId?: string;
    currentReplyId?: string;
    rawTurnId?: string;
    cwd?: string | null;
  }): ThreadTurnActionsJoin {
    const loaded = this.loadThread(params.threadId, params.cwd);
    if (loaded.turns.length === 0) {
      return {
        provider: loaded.provider,
        sourcePath: loaded.sourcePath,
        totalTurns: 0,
        windowTurnCount: 0,
        windowActions: emptyActions(),
        lastTurnActions: emptyActions(),
        hasNonZeroCommandInWindow: false,
        hasPassingCommandInWindow: false,
      };
    }

    const matchTurnIndex = (msgOrTurnId?: string): number => {
      if (!msgOrTurnId) return -1;
      return loaded.turns.findIndex(
        (t) =>
          t.id === msgOrTurnId ||
          t.rawTurnId === msgOrTurnId ||
          t.messageIds.includes(msgOrTurnId),
      );
    };

    const endIdxRaw =
      matchTurnIndex(params.currentReplyId) >= 0
        ? matchTurnIndex(params.currentReplyId)
        : matchTurnIndex(params.rawTurnId);
    const endIdx = endIdxRaw >= 0 ? endIdxRaw : loaded.turns.length - 1;

    const startIdxRaw = matchTurnIndex(params.taskStartMessageId);
    const startIdx =
      startIdxRaw >= 0 && startIdxRaw <= endIdx ? startIdxRaw : Math.max(0, endIdx);

    const windowTurns = loaded.turns.slice(startIdx, endIdx + 1);
    const windowActions = aggregateTurnActions(windowTurns);
    const lastTurn = loaded.turns[endIdx];
    const lastTurnActions = lastTurn?.actions
      ? structuredClone(lastTurn.actions)
      : emptyActions();

    return {
      provider: loaded.provider,
      sourcePath: loaded.sourcePath,
      totalTurns: loaded.turns.length,
      windowTurnCount: windowTurns.length,
      windowActions,
      lastTurnActions,
      hasNonZeroCommandInWindow: windowActions.commands.some(
        (c) => typeof c.exitCode === "number" && c.exitCode !== 0,
      ),
      hasPassingCommandInWindow: windowActions.commands.some(
        (c) => c.exitCode === 0,
      ),
    };
  }
}
