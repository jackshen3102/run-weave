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

const NODE_WRAPPED_ACTIVE_COMMANDS = new Set([
  "agy",
  "claude",
  "codex",
  "npm",
  "npx",
  "pnpm",
  "trae",
  "traecli",
  "traex",
  "pi",
  "yarn",
]);

export function shouldKeepNodeWrappedActiveCommand(
  existingActiveCommand: string | null,
  pane: Pick<TmuxPaneMetadata, "activeCommand" | "activeCommandSource">,
): boolean {
  return (
    pane.activeCommandSource === "pane_current_command" &&
    getCommandBasename(pane.activeCommand) === "node" &&
    NODE_WRAPPED_ACTIVE_COMMANDS.has(
      getCommandBasename(existingActiveCommand) ?? "",
    )
  );
}
