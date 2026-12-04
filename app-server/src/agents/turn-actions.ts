import path from "node:path";
import type {
  ConversationTurnActions,
  ConversationTurnCommandAction,
} from "@runweave/shared/terminal/conversation";

const MAX_FILES = 24;
const MAX_COMMANDS = 12;
const MAX_ERRORS = 4;
const MAX_COMMAND_CHARS = 240;
const MAX_ERROR_CHARS = 240;
const MAX_FAILED_EXCERPT_BYTES = 512;
const MAX_SUCCESS_EXCERPT_BYTES = 384;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });

export function tailUtf8(text: string, maxBytes: number): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const encoded = encoder.encode(trimmed);
  if (encoded.length <= maxBytes) return trimmed;
  let start = encoded.length - maxBytes;
  while (start < encoded.length && (encoded[start]! & 0xc0) === 0x80) start += 1;
  return decoder.decode(encoded.subarray(start)).trim();
}

export function normalizeSingleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function normalizeActionPath(
  rawPath: string | null | undefined,
  cwd?: string | null,
): string | null {
  if (!rawPath) return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  if (cwd && path.isAbsolute(trimmed)) {
    const resolvedCwd = path.resolve(cwd);
    const resolvedTarget = path.resolve(trimmed);
    const rel = path.relative(resolvedCwd, resolvedTarget);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel;
    }
  }
  return trimmed;
}

export function decodeAgyArgValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Fall back to raw string.
    }
  }
  return trimmed;
}

export function extractPatchFilePaths(patchText: string): string[] {
  const results: string[] = [];
  const pattern = /^\*\*\* (?:Update|Add|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gmu;
  for (const match of patchText.matchAll(pattern)) {
    const candidate = (match[1] ?? match[2] ?? "").trim();
    if (candidate) results.push(candidate);
  }
  return results;
}

export class TurnActionsCollector {
  private readonly editedSet = new Set<string>();
  private readonly readSet = new Set<string>();
  private readonly errorSet = new Set<string>();
  private readonly editedFiles: string[] = [];
  private readonly readFiles: string[] = [];
  private readonly commands: ConversationTurnCommandAction[] = [];
  private readonly errors: string[] = [];
  private omittedCount = 0;

  constructor(private readonly cwd?: string | null) {}

  addEditedFile(rawPath: string | null | undefined): void {
    const normalized = normalizeActionPath(rawPath, this.cwd);
    if (!normalized || this.editedSet.has(normalized)) return;
    if (this.editedFiles.length >= MAX_FILES) {
      this.omittedCount += 1;
      return;
    }
    this.editedSet.add(normalized);
    this.editedFiles.push(normalized);
  }

  addReadFile(rawPath: string | null | undefined): void {
    const normalized = normalizeActionPath(rawPath, this.cwd);
    if (!normalized || this.readSet.has(normalized)) return;
    if (this.readFiles.length >= MAX_FILES) {
      this.omittedCount += 1;
      return;
    }
    this.readSet.add(normalized);
    this.readFiles.push(normalized);
  }

  addCommand(
    rawCommand: string | null | undefined,
    exitCode?: number | null,
    failedOutput?: string,
  ): number | null {
    if (!rawCommand) return null;
    const command = normalizeSingleLine(rawCommand, MAX_COMMAND_CHARS);
    if (!command) return null;
    const entry: ConversationTurnCommandAction = { command };
    if (exitCode !== undefined) entry.exitCode = exitCode;
    if (failedOutput && exitCode !== 0) {
      const excerpt = tailUtf8(failedOutput, MAX_FAILED_EXCERPT_BYTES);
      if (excerpt) entry.failedExcerpt = excerpt;
    } else if (failedOutput && exitCode === 0) {
      const excerpt = tailUtf8(failedOutput, MAX_SUCCESS_EXCERPT_BYTES);
      if (excerpt) entry.outputExcerpt = excerpt;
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
      const excerpt = tailUtf8(output, MAX_FAILED_EXCERPT_BYTES);
      if (excerpt) entry.failedExcerpt = excerpt;
    } else if (!failed && exitCode === 0 && output) {
      const excerpt = tailUtf8(output, MAX_SUCCESS_EXCERPT_BYTES);
      if (excerpt) entry.outputExcerpt = excerpt;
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

  toActions(): ConversationTurnActions | undefined {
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
      overflowCommands > 0
        ? this.commands.slice(-MAX_COMMANDS)
        : this.commands;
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
