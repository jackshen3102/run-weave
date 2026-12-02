import { normalizeAgentProviderId } from "@runweave/shared/agent-providers";
import type {
  TerminalAgentModelOption,
  TerminalAgentSettingsProvider,
} from "@runweave/shared/terminal/agent-settings";
import {
  agyModelReplies,
  DEFAULT_BACKEND_AGENT_PROVIDERS,
  type TerminalAgentFacet,
  type TerminalModelSelection,
} from "../../agent-providers";
import type { TerminalAgentTarget } from "./terminal-agent-target";

export { agyModelReplies };
export type ModelSelection = TerminalModelSelection;
type Options = TerminalAgentModelOption[];

function resolveTerminalFacet(
  provider: TerminalAgentSettingsProvider,
): TerminalAgentFacet | undefined {
  const canonical = normalizeAgentProviderId(provider);
  if (!canonical) return undefined;
  return DEFAULT_BACKEND_AGENT_PROVIDERS.find(
    (entry) => entry.id === canonical,
  )?.terminal;
}

export function readScreenModel(
  provider: TerminalAgentSettingsProvider,
  screen: string,
  models: Options,
): ModelSelection | null {
  return resolveTerminalFacet(provider)?.readScreenModel?.(screen, models) ?? null;
}

export async function readCurrentModel(
  target: TerminalAgentTarget,
  models: Options,
): Promise<ModelSelection | null> {
  const { provider, threadId, cwd } = target;
  const screen = await target.terminal.capture().catch(() => "");
  const live = readScreenModel(provider, screen, models);
  if (live || !threadId) return live;
  try {
    return (
      (await resolveTerminalFacet(provider)?.readCurrentModel?.(
        { threadId, cwd },
        models,
      )) ?? null
    );
  } catch {
    /* The catalog is available even when conversation metadata is not. */
    return null;
  }
}

export async function readDefaultModel(
  target: TerminalAgentTarget,
  models: Options,
): Promise<ModelSelection | null> {
  try {
    return (
      (await resolveTerminalFacet(target.provider)?.readDefaultModel?.(
        { cwd: target.cwd },
        models,
      )) ?? null
    );
  } catch {
    return null;
  }
}
