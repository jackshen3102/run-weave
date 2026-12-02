import { isInteractiveShellLaunch } from "@runweave/shared/terminal/shell";
import { CONFIGURATION_FIELDS } from "@runweave/shared/configuration";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import { logger } from "../../logging/index";
import { INHERITED_OUTER_AGENT_ENV_KEYS } from "../runtime/env";
import type {
  TmuxLaunchCommand,
  TmuxPaneMetadata,
  TmuxPaneTarget,
  TmuxTarget,
} from "./types";

export const RUNWEAVE_TMUX_PREFIX = "runweave-";
export const TmuxCommandTimeoutMs = 5_000;
export { RebuildWindowMs, MaxRebuildAttempts } from "../runtime/recovery-policy";
export const CaptureHistoryLines = 5_000;
export const MAX_ANSI_SCROLLBACK_BYTES = 1024 * 1024;
const ANSI_RESET_PREFIX = "\x1b[0m";
const ESC_CHAR = String.fromCharCode(0x1b);

function consumeSgrTokens(rawParams: string, activeTokens: string[]): void {
  if (!rawParams) {
    activeTokens.length = 0;
    return;
  }
  const parts = rawParams.split(";");
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? "";
    if (part === "" || part === "0" || part === "00") {
      activeTokens.length = 0;
      continue;
    }
    if ((part === "38" || part === "48" || part === "58") && i + 1 < parts.length) {
      const mode = parts[i + 1];
      if (mode === "5" && i + 2 < parts.length) {
        activeTokens.push(`${part};5;${parts[i + 2]}`);
        i += 2;
        continue;
      }
      if (mode === "2" && i + 4 < parts.length) {
        activeTokens.push(`${part};2;${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}`);
        i += 4;
        continue;
      }
    }
    activeTokens.push(part);
  }
}

function scanSgrInText(text: string, activeTokens: string[]): void {
  let cursor = 0;
  while (cursor < text.length) {
    const escIndex = text.indexOf(ESC_CHAR, cursor);
    if (escIndex === -1 || escIndex + 1 >= text.length) break;
    if (text[escIndex + 1] !== "[") {
      cursor = escIndex + 1;
      continue;
    }
    let end = escIndex + 2;
    while (end < text.length && text.charCodeAt(end) >= 0x20 && text.charCodeAt(end) <= 0x3f) {
      end += 1;
    }
    if (end < text.length && text[end] === "m") {
      consumeSgrTokens(text.slice(escIndex + 2, end), activeTokens);
    }
    cursor = end + 1;
  }
}

function formatSgrPrefix(activeTokens: string[]): string {
  return activeTokens.length > 0
    ? `${ANSI_RESET_PREFIX}\x1b[${activeTokens.slice(-8).join(";")}m`
    : ANSI_RESET_PREFIX;
}

function extractTrailingSgrPrefix(lines: string[], endExclusive: number, extraPartialLine?: string): string {
  const activeTokens: string[] = [];
  for (let index = 0; index < endExclusive; index += 1) {
    scanSgrInText(lines[index]!, activeTokens);
  }
  if (extraPartialLine) {
    scanSgrInText(extraPartialLine, activeTokens);
  }
  return formatSgrPrefix(activeTokens);
}

function stripLeadingOrphanCsiTail(tail: string): string {
  const firstEsc = tail.indexOf(ESC_CHAR);
  const candidate = firstEsc === -1 ? tail : tail.slice(0, firstEsc);
  const match = /^(?:\[[0-9;:?<>! "$-/]*[@-~]|[0-9;:]+[mHJKfABCDGsu])/.exec(candidate);
  return match ? tail.slice(match[0].length) : tail;
}

export function truncateAnsiScrollbackToLimit(
  raw: string,
  maxBytes = MAX_ANSI_SCROLLBACK_BYTES,
  maxLines = CaptureHistoryLines,
): { data: string; lineCount: number } {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\n$/, "");
  if (!normalized) return { data: "", lineCount: 0 };
  const allLines = normalized.split("\n");
  const lineStart = maxLines > 0 && allLines.length > maxLines ? allLines.length - maxLines : 0;
  const lines = lineStart > 0 ? allLines.slice(lineStart) : allLines;
  const lineBounded = lineStart > 0 ? lines.join("\n") : normalized;
  if (lineStart === 0 && Buffer.byteLength(lineBounded, "utf8") <= maxBytes) {
    return { data: lineBounded, lineCount: lines.length };
  }
  if (lineStart > 0) {
    const initialPrefix = extractTrailingSgrPrefix(allLines, lineStart);
    const prefixed = initialPrefix && !lineBounded.startsWith(ANSI_RESET_PREFIX) ? `${initialPrefix}${lineBounded}` : lineBounded;
    if (Buffer.byteLength(prefixed, "utf8") <= maxBytes) {
      return { data: prefixed, lineCount: lines.length };
    }
  }
  let accumulatedBytes = 0;
  let startIndex = lines.length;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const lineBytes = Buffer.byteLength(lines[index]!, "utf8");
    const separatorBytes = index < lines.length - 1 ? 1 : 0;
    if (accumulatedBytes + lineBytes + separatorBytes > maxBytes) break;
    accumulatedBytes += lineBytes + separatorBytes;
    startIndex = index;
  }
  while (startIndex < lines.length) {
    const prefix = extractTrailingSgrPrefix(allLines, lineStart + startIndex);
    const prefixBytes = Buffer.byteLength(prefix, "utf8");
    if (accumulatedBytes + prefixBytes <= maxBytes) {
      const sliced = lines.slice(startIndex).join("\n");
      const data = sliced.startsWith(ANSI_RESET_PREFIX) ? sliced : `${prefix}${sliced}`;
      if (Buffer.byteLength(data, "utf8") <= maxBytes) {
        return { data, lineCount: lines.length - startIndex };
      }
    }
    const droppedLineBytes = Buffer.byteLength(lines[startIndex]!, "utf8");
    const droppedSeparatorBytes = startIndex < lines.length - 1 ? 1 : 0;
    accumulatedBytes = Math.max(0, accumulatedBytes - droppedLineBytes - droppedSeparatorBytes);
    startIndex += 1;
  }
  const lastLine = lines[lines.length - 1] ?? "";
  const lastLineBuffer = Buffer.from(lastLine, "utf8");
  const roughCutOffset = Math.min(lastLineBuffer.length, Math.max(0, lastLineBuffer.length - maxBytes) + 64);
  const droppedHead = lastLineBuffer.subarray(0, roughCutOffset).toString("utf8");
  const prefix = extractTrailingSgrPrefix(allLines, allLines.length - 1, droppedHead);
  const tailBudget = Math.max(0, maxBytes - Buffer.byteLength(prefix, "utf8"));
  const cutOffset = Math.max(0, lastLineBuffer.length - tailBudget);
  const rawTail = lastLineBuffer
    .subarray(cutOffset)
    .toString("utf8")
    .replace(/^\uFFFD+/, "");
  const cleanTail = stripLeadingOrphanCsiTail(rawTail);
  const strippedFragmentBytes = Buffer.byteLength(rawTail, "utf8") - Buffer.byteLength(cleanTail, "utf8");
  const exactDroppedHead = lastLineBuffer
    .subarray(0, Math.min(lastLineBuffer.length, cutOffset + Math.max(0, strippedFragmentBytes)))
    .toString("utf8");
  const finalPrefix = extractTrailingSgrPrefix(allLines, allLines.length - 1, exactDroppedHead);
  let finalCleanTail = cleanTail;
  const finalBudget = Math.max(0, maxBytes - Buffer.byteLength(finalPrefix, "utf8"));
  if (Buffer.byteLength(finalCleanTail, "utf8") > finalBudget) {
    finalCleanTail = stripLeadingOrphanCsiTail(
      lastLineBuffer
        .subarray(Math.max(0, lastLineBuffer.length - finalBudget))
        .toString("utf8")
        .replace(/^\uFFFD+/, ""),
    );
  }
  const data = finalCleanTail.startsWith(ANSI_RESET_PREFIX) ? finalCleanTail : `${finalPrefix}${finalCleanTail}`;
  return { data, lineCount: 1 };
}
export const InteractivePaneReadyMinWaitMs = 1_000;
export const InteractivePaneReadyStableMs = 200;
export const InteractivePaneReadyTimeoutMs = 2_500;
export const InteractivePaneReadyShellTimeoutMs = 15_000;
export const DEFAULT_UTF8_LOCALE = "en_US.UTF-8";
export const TMUX_RUNTIME_OPTION_ARGS = [
  "set-option", "-g", "mouse", "on", ";",
  // Keep ordinary wheel bindings unchanged for older Web and native iOS clients.
  "bind-key", "-n", "C-WheelUpPane", "if-shell", "-F", "-t", "=",
  "#{pane_in_mode}", "send-keys -M",
  "copy-mode -e -t = ; send-keys -X -N 1 -t = scroll-up", ";",
  "bind-key", "-n", "C-WheelDownPane", "if-shell", "-F", "-t", "=",
  "#{pane_in_mode}", "send-keys -M", ";",
  ...["copy-mode", "copy-mode-vi"].flatMap((table) =>
    ([["C-WheelUpPane", "scroll-up"], ["C-WheelDownPane", "scroll-down"]] as const).flatMap(
      ([key, action]) => [
        "bind-key", "-T", table, key,
        "send-keys", "-X", "-N", "1", "-t", "=", action, ";",
      ],
    ),
  ),
].slice(0, -1);
export const TMUX_SANITIZE_ENV_ARGS = [
  ...CONFIGURATION_FIELDS.filter((field) => field.sensitive).flatMap((field) => field.environmentKeys),
  ...INHERITED_OUTER_AGENT_ENV_KEYS,
  "RUNWEAVE_ACCESS_TOKEN",
  "RUNWEAVE_CONFIG_FILE",
  "npm_config_prefix",
  "NPM_CONFIG_PREFIX",
  "npm_config_registry",
  "npm_lifecycle_event",
  "npm_package_name",
  "NO_COLOR",
  "FORCE_COLOR",
  "CLICOLOR",
  "ELECTRON_RUN_AS_NODE",
  "FRONTEND_DIST_DIR",
].flatMap((name) => ["set-environment", "-g", "-u", name, ";"]);
export const TMUX_METADATA_FIELD_SEPARATOR = "__RUNWEAVE_METADATA_FIELD__";
// Keep literal send-keys arguments below tmux's command parser limit. The
// limit is byte-based, so this must be applied to UTF-8 bytes rather than JS
// string length.
export const TMUX_SEND_KEYS_MAX_CHUNK_BYTES = 8 * 1024;
export const SHELL_INTEGRATION_ENV_KEYS = [
  "RUNWEAVE_LAST_COMMAND",
  "RUNWEAVE_ORIGINAL_ZDOTDIR",
  "BROWSER_VIEWER_LAST_COMMAND",
  "BROWSER_VIEWER_ORIGINAL_ZDOTDIR",
  "PROMPT_COMMAND",
  "ZDOTDIR",
];
export const tmuxLogger = logger.child({ component: "terminal" });

export function isExecutablePath(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isUnsetEnvValue(value: string | undefined): boolean {
  if (value === undefined) {
    return true;
  }
  const normalized = value.trim().toLowerCase();
  return (
    normalized === "" || normalized === "undefined" || normalized === "null"
  );
}

export function isUtf8Locale(value: string | undefined): boolean {
  const normalized = value?.trim();
  if (!normalized) {
    return false;
  }
  const lowerValue = normalized.toLowerCase();
  if (lowerValue === "undefined" || lowerValue === "null") {
    return false;
  }
  return /utf-?8/i.test(normalized);
}

export function resolveUtf8Locale(env: NodeJS.ProcessEnv): string {
  return (
    [env.LC_ALL, env.LC_CTYPE, env.LANG].find(isUtf8Locale)?.trim() ??
    DEFAULT_UTF8_LOCALE
  );
}

export function resolveExecutableFromPath(
  command: string,
  env: NodeJS.ProcessEnv,
): string {
  if (command.includes(path.sep)) {
    return command;
  }

  for (const entry of (env.PATH ?? "").split(path.delimiter)) {
    const directory = entry.trim();
    if (!directory) {
      continue;
    }
    const candidate = path.join(directory, command);
    if (isExecutablePath(candidate)) {
      return candidate;
    }
  }

  return command;
}

export function describeTmuxInputChunk(
  chunk: ReturnType<typeof splitInputForSendKeys>[number],
) {
  if (chunk.type === "enter") {
    return { type: "enter" };
  }

  return {
    type: "literal",
    byteLength: Buffer.byteLength(chunk.value, "utf8"),
    charLength: chunk.value.length,
    firstCodePoints: Array.from(chunk.value.slice(0, 8)).map((char) =>
      char.codePointAt(0),
    ),
  };
}

export function resolveTmuxTargetName(
  target: TmuxTarget | TmuxPaneTarget,
): string {
  return "paneId" in target ? target.paneId : target.sessionName;
}

export function parsePositiveInteger(value: string): number {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function parseNonNegativeInteger(value: string): number {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export function splitInputForSendKeys(
  data: string,
): Array<{ type: "text"; value: string } | { type: "enter" }> {
  const chunks: Array<{ type: "text"; value: string } | { type: "enter" }> = [];
  let start = 0;

  for (let index = 0; index < data.length; index += 1) {
    const char = data[index];
    if (char !== "\r" && char !== "\n") {
      continue;
    }
    if (index > start) {
      appendTextChunks(chunks, data.slice(start, index));
    }
    chunks.push({ type: "enter" });
    if (char === "\r" && data[index + 1] === "\n") {
      index += 1;
    }
    start = index + 1;
  }

  if (start < data.length) {
    appendTextChunks(chunks, data.slice(start));
  }

  return chunks;
}

function appendTextChunks(
  chunks: Array<{ type: "text"; value: string } | { type: "enter" }>,
  value: string,
): void {
  let start = 0;
  let bytes = 0;
  for (let index = 0; index < value.length; ) {
    const codePoint = value.codePointAt(index)!;
    const char = String.fromCodePoint(codePoint);
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes > 0 && bytes + charBytes > TMUX_SEND_KEYS_MAX_CHUNK_BYTES) {
      chunks.push({ type: "text", value: value.slice(start, index) });
      start = index;
      bytes = 0;
    }
    bytes += charBytes;
    index += char.length;
  }
  if (start < value.length) {
    chunks.push({ type: "text", value: value.slice(start) });
  }
}

export async function delayAfterTmuxKey(
  delayAfterMs: number | undefined,
): Promise<void> {
  if (!delayAfterMs) {
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, delayAfterMs));
}

export function isProcessExitCode(error: unknown, exitCode: number): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === exitCode
  );
}

export function isTimeoutError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const errorWithDetails = error as {
    signal?: unknown;
    killed?: unknown;
    code?: unknown;
  };
  return (
    errorWithDetails.killed === true ||
    errorWithDetails.signal === "SIGTERM" ||
    errorWithDetails.code === "ETIMEDOUT"
  );
}

export function categorizeTmuxCommand(args: string[]): string {
  const firstCommand = args.find((arg) => !arg.startsWith("-")) ?? "unknown";
  return firstCommand === ";" ? "compound" : firstCommand;
}

export async function delay(delayMs: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

export function formatShellCommand(launchCommand: TmuxLaunchCommand): string {
  const envParts = Object.entries(launchCommand.env ?? {}).flatMap(
    ([key, value]) => (value ? [`${key}=${value}`] : []),
  );
  const commandParts = isInteractiveShellLaunchCommand(launchCommand)
    ? [
        "env",
        "-u",
        "npm_config_prefix",
        "-u",
        "NPM_CONFIG_PREFIX",
        ...envParts,
        launchCommand.command,
        ...launchCommand.args,
      ]
    : envParts.length > 0
      ? ["env", ...envParts, launchCommand.command, ...launchCommand.args]
      : [launchCommand.command, ...launchCommand.args];
  return commandParts.map((part) => shellQuote(part)).join(" ");
}

export function isInteractiveShellLaunchCommand(
  launchCommand: TmuxLaunchCommand,
): boolean {
  return isInteractiveShellLaunch(launchCommand);
}

export function normalizePaneCommand(
  paneCommand: string,
  shellCommand?: string,
): string | null {
  const command = paneCommand.trim();
  if (!command) {
    return null;
  }

  const shellName = shellCommand ? path.basename(shellCommand) : null;
  if (shellName && isInteractiveShellName(shellName) && command === shellName) {
    return null;
  }

  return command;
}

export function resolvePaneActiveCommand(
  rawRunweaveCommand: string,
  rawCommand: string,
  shellCommand?: string,
): {
  command: string | null;
  source: TmuxPaneMetadata["activeCommandSource"];
} {
  const runweaveCommand = normalizePaneCommand(rawRunweaveCommand);
  if (runweaveCommand) {
    return { command: runweaveCommand, source: "runweave_command" };
  }

  const paneCommand = normalizePaneCommand(rawCommand, shellCommand);
  if (paneCommand) {
    return { command: paneCommand, source: "pane_current_command" };
  }

  return { command: null, source: null };
}

export function isInteractiveShellName(command: string): boolean {
  return ["bash", "zsh", "sh", "fish"].includes(command);
}

export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}
