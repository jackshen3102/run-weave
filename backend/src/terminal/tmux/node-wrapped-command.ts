import type { TmuxPaneMetadata } from "./types";

export function getCommandBasename(activeCommand: string | null): string | null {
  let normalized = activeCommand?.trim();
  if (!normalized) {
    return null;
  }
  if (
    normalized.length >= 2 &&
    ((normalized.startsWith("'") && normalized.endsWith("'")) ||
      (normalized.startsWith('"') && normalized.endsWith('"')))
  ) {
    normalized = normalized.slice(1, -1);
  }
  return normalized.split(/[\\/]/).filter(Boolean).at(-1) ?? normalized;
}

const SUPPORTED_AGENT_ACTIVE_COMMANDS = new Set([
  "agy",
  "claude",
  "codex",
  "trae",
  "traecli",
  "traex",
  "pi",
]);

const NODE_WRAPPED_ACTIVE_COMMANDS = new Set([
  ...SUPPORTED_AGENT_ACTIVE_COMMANDS,
  "npm",
  "npx",
  "pnpm",
  "yarn",
]);

const STAGED_LAUNCH_WRAPPER_COMMANDS = new Set([".", "source", "env"]);

export function isWrapperActiveCommand(activeCommand: string | null): boolean {
  const basename = getCommandBasename(activeCommand);
  return Boolean(
    basename &&
      (basename === "node" || STAGED_LAUNCH_WRAPPER_COMMANDS.has(basename)),
  );
}

export function shouldKeepNodeWrappedActiveCommand(
  existingActiveCommand: string | null,
  pane: Pick<TmuxPaneMetadata, "activeCommand" | "activeCommandSource">,
): boolean {
  const existingBase = getCommandBasename(existingActiveCommand) ?? "";
  const incomingBase = getCommandBasename(pane.activeCommand);
  if (!existingBase || !incomingBase) {
    return false;
  }
  if (
    STAGED_LAUNCH_WRAPPER_COMMANDS.has(incomingBase) &&
    SUPPORTED_AGENT_ACTIVE_COMMANDS.has(existingBase)
  ) {
    return true;
  }
  return (
    pane.activeCommandSource === "pane_current_command" &&
    incomingBase === "node" &&
    NODE_WRAPPED_ACTIVE_COMMANDS.has(existingBase)
  );
}
