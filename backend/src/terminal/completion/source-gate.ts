import {
  AGENT_PROVIDER_MANIFEST_LIST,
  listAllAgentCommandNames,
  normalizeAgentProviderId,
} from "@runweave/shared/agent-providers";
import type { TerminalCompletionEvent } from "@runweave/shared/terminal/completion";

export const AI_COMPLETION_ACTIVE_COMMAND_GRACE_MS = 30_000;
export const AGENT_ACTIVITY_STARTING_MAX_AGE_MS = 5 * 60_000;

const KNOWN_AGENT_COMMANDS: ReadonlySet<string> = new Set(
  AGENT_PROVIDER_MANIFEST_LIST.flatMap((manifest) =>
    listAllAgentCommandNames(manifest.id),
  ),
);

export interface RecentAgentActivityRecord {
  terminalSessionId: string;
  panelId: string | null;
  command: string;
  source: TerminalCompletionEvent["source"];
  operationId: string | null;
  phase: "starting" | "active" | "grace";
  observedAt: number;
  clearedAt: number | null;
}

export function buildRecentAgentActivityKey(
  terminalSessionId: string,
  panelId: string | null,
): string {
  return panelId
    ? `panel\0${terminalSessionId}\0${panelId}`
    : `session\0${terminalSessionId}`;
}

function tokenizeShellCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (const character of command) {
    if (escaping) {
      current += character;
      escaping = false;
      continue;
    }
    if (character === "\\") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (character === quote) {
        quote = null;
      } else {
        current += character;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (/\s/.test(character) || character === ";") {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += character;
  }

  if (current) {
    tokens.push(current);
  }
  return tokens;
}

function isEnvironmentAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(token);
}

export function getExecutableCommandName(command: string | null): string | null {
  const normalized = command?.trim();
  if (!normalized) {
    return null;
  }

  const tokens = tokenizeShellCommand(normalized.replace(/\\+/g, "/"));
  let index = 0;
  if (tokens[index] === "env") {
    index += 1;
    while (tokens[index]?.startsWith("-")) {
      index += tokens[index] === "-u" ? 2 : 1;
    }
  }
  while (tokens[index] && isEnvironmentAssignment(tokens[index]!)) {
    index += 1;
  }

  const executable = tokens[index];
  if (!executable) {
    return null;
  }
  const basename = executable.split("/").filter(Boolean).at(-1) ?? executable;
  return process.platform === "win32"
    ? basename.replace(/\.(exe|cmd|bat)$/i, "").toLowerCase()
    : basename;
}

export function getCompletionSourceForCommand(
  command: string | null,
): TerminalCompletionEvent["source"] | null {
  const normalized = getExecutableCommandName(command);
  if (!normalized || !KNOWN_AGENT_COMMANDS.has(normalized)) {
    return null;
  }
  return normalized as TerminalCompletionEvent["source"];
}

export function isCompletionSourceAllowedForCommand(
  source: TerminalCompletionEvent["source"],
  command: string | null,
): boolean {
  const normalized = getExecutableCommandName(command);
  if (!normalized) {
    return false;
  }
  if (normalized === source && KNOWN_AGENT_COMMANDS.has(normalized)) {
    return true;
  }
  const canonicalSource = normalizeAgentProviderId(source);
  const canonicalCommand = normalizeAgentProviderId(normalized);
  return (
    canonicalSource !== null &&
    canonicalCommand === canonicalSource &&
    source === "trae"
  );
}
