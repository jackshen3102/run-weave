import { readFile } from "node:fs/promises";
import path from "node:path";
import { resolveAgyConfiguration } from "@runweave/config-node/agy";
import type { TerminalPromptSubmitKey } from "@runweave/shared/terminal/input";
import type {
  TerminalPanelRecord,
  TerminalSessionRecord,
} from "../manager/records";

export type AgyQueuedMessagesMode = "queue" | "send-immediately";

export async function readAgyQueuedMessagesMode(
  env: NodeJS.ProcessEnv = process.env,
): Promise<AgyQueuedMessagesMode> {
  try {
    const { configDirectory } = resolveAgyConfiguration(env);
    const parsed = JSON.parse(
      await readFile(path.join(configDirectory, "settings.json"), "utf8"),
    ) as { queuedMessages?: unknown };
    return parsed.queuedMessages === "send-immediately"
      ? "send-immediately"
      : "queue";
  } catch {
    return "queue";
  }
}

export function hasBlockingAgyPrompt(
  owner: TerminalPanelRecord | TerminalSessionRecord | undefined,
  panel?: TerminalPanelRecord,
): boolean {
  return Boolean(
    owner?.oscProgramStatus?.state === "blocked" ||
      panel?.pendingPermissionRequest ||
      panel?.pendingAgyQuestion,
  );
}

/**
 * AGY's Enter follows `queuedMessages` (default `"queue"`), while `Alt+M` (`M-m`)
 * sends one message the opposite way (`prompt.submit_alternate`).
 * Resolve caller intent ("immediate" default send vs "queue" explicit queue) into
 * the physical key that achieves that outcome under the host's current AGY config.
 */
export function resolveAgySubmitKey(params: {
  intent: "immediate" | "queue";
  queuedMessages: AgyQueuedMessagesMode;
  blockingPrompt?: boolean;
}): Extract<TerminalPromptSubmitKey, "Enter" | "M-m"> {
  if (params.intent === "immediate" && params.blockingPrompt) {
    return "Enter";
  }
  if (params.intent === "queue") {
    return params.queuedMessages === "send-immediately" ? "M-m" : "Enter";
  }
  return params.queuedMessages === "send-immediately" ? "Enter" : "M-m";
}
