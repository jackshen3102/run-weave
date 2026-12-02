import { settingText } from "@runweave/config-node";
import { listAllAgentCommandNames } from "@runweave/shared/agent-providers";
import type { TerminalAgentModelOption } from "@runweave/shared/terminal/agent-settings";
import type {
  ControlRpcClient,
  TerminalAgentFacet,
  TerminalModelSelection,
} from "../../types";
import { codexControlRpcFacet } from "./control-rpc";

export function matchModelSelection(
  models: readonly TerminalAgentModelOption[],
  raw: unknown,
  effort?: unknown,
): TerminalModelSelection | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const name = raw.trim().toLowerCase().replace(/__max$/, "");
  const model = models.find((option) =>
    [option.id, option.label].some((value) => value.toLowerCase() === name),
  );
  if (!model) return null;
  return {
    model: model.id,
    reasoningEffort:
      typeof effort === "string" && model.reasoningEfforts.includes(effort)
        ? effort
        : model.reasoningEfforts.length === 1
          ? model.reasoningEfforts[0]!
          : null,
  };
}

export function withDefaultModelEffort(
  value: TerminalModelSelection,
  models: readonly TerminalAgentModelOption[],
): TerminalModelSelection {
  return {
    ...value,
    reasoningEffort:
      value.reasoningEffort ??
      models.find((model) => model.id === value.model)
        ?.defaultReasoningEffort ??
      null,
  };
}

export function readCodexFamilyScreenModel(
  screen: string,
  models: readonly TerminalAgentModelOption[],
): TerminalModelSelection | null {
  const effort = "(low|medium|high|xhigh|max|ultra)";
  const footer = new RegExp("^[ \\t]+(.+?) " + effort + "[ \\t]+·", "m");
  const reply = new RegExp(
    "^[ \\t]*[•◆] Model changed to (.+?) " +
      effort +
      "(?: for this session only)?[ \\t]*$",
    "gm",
  );
  const rows = screen.trimEnd().split("\n");
  const current = footer.exec(rows.slice(-4).join("\n"));
  if (current) {
    const visible = matchModelSelection(models, current[1], current[2]);
    if (visible) return visible;
  }
  const confirmed = Array.from(screen.matchAll(reply)).at(-1);
  return confirmed
    ? matchModelSelection(models, confirmed[1], confirmed[2])
    : null;
}

export async function readCodexFamilyCurrentModel(
  client: ControlRpcClient,
  threadId: string,
  models: readonly TerminalAgentModelOption[],
): Promise<TerminalModelSelection | null> {
  let cursor: string | null = null;
  for (let page = 0; page < 20; page += 1) {
    const value = (await client.sendRequest("thread/list", {
      limit: 100,
      ...(cursor ? { cursor } : {}),
    })) as {
      data?: { id: string; model?: string; reasoningEffort?: string }[];
      nextCursor?: string | null;
    };
    const found = value?.data?.find((thread) => thread?.id === threadId);
    if (found) {
      return matchModelSelection(models, found.model, found.reasoningEffort);
    }
    cursor = value?.nextCursor ?? null;
    if (!cursor) break;
  }
  return null;
}

export async function readCodexFamilyDefaultModel(
  client: ControlRpcClient,
  cwd: string | undefined,
  models: readonly TerminalAgentModelOption[],
): Promise<TerminalModelSelection | null> {
  const configured = (await client
    .sendRequest("config/read", { cwd, includeLayers: false })
    .catch(() => null)) as {
    config?: { model?: string; model_reasoning_effort?: string };
  } | null;
  const picked = matchModelSelection(
    models,
    configured?.config?.model,
    configured?.config?.model_reasoning_effort,
  );
  if (picked) return withDefaultModelEffort(picked, models);
  const catalog = (await client.sendRequest("model/list", {
    limit: 100,
  })) as {
    data?: { id: string; model?: string; isDefault?: boolean }[];
  };
  const nativeDefault = catalog?.data?.find((option) => option.isDefault);
  const fallback =
    matchModelSelection(models, nativeDefault?.id) ??
    matchModelSelection(models, nativeDefault?.model);
  return fallback ? withDefaultModelEffort(fallback, models) : null;
}

export const codexTerminalFacet: TerminalAgentFacet = {
  kind: "codex",
  commandNames: listAllAgentCommandNames("codex"),
  controlledLaunchKind: "codex_rpc_hooks",
  supportsFork: true,
  supportsLiveSettings: true,
  supportsSideChat: true,

  buildModelArgs({ model, effort }) {
    return [
      ...(model ? ["--model", model] : []),
      ...(effort
        ? ["--config", `model_reasoning_effort=${JSON.stringify(effort)}`]
        : []),
    ];
  },

  async resolveResumeTarget(threadId) {
    return threadId;
  },

  readScreenModel: readCodexFamilyScreenModel,

  readCurrentModel({ threadId }, models) {
    return readCodexFamilyCurrentModel(
      codexControlRpcFacet.getSingletonClient(),
      threadId,
      models,
    );
  },

  readDefaultModel({ cwd }, models) {
    return readCodexFamilyDefaultModel(
      codexControlRpcFacet.getSingletonClient(),
      cwd,
      models,
    );
  },
};

export function resolveConfiguredCodexBinary(): string | undefined {
  try {
    return settingText("agents.codex.binary")?.trim() || undefined;
  } catch {
    return undefined;
  }
}
