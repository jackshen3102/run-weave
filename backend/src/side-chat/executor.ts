import type {
  SideChatExecutorMode,
  SideChatExecutorOption,
  SideChatExecutorProvider,
  SideChatSourceProvider,
} from "@runweave/shared/side-chat";
import { probeCodexCatalog } from "../agent-model-catalog/codex";
import { SideChatError } from "./error";

const CATALOG_TTL_MS = 60_000;
let cachedCodexOption: { expires: number; option: SideChatExecutorOption } | null =
  null;

const AGY_UNAVAILABLE_REASON =
  "当前环境尚未通过 AGY 只读沙箱写隔离实测，默认由 Codex 只读沙箱执行器承载（绝不降级为无沙箱运行）";

export async function listSideChatExecutors(
  env: NodeJS.ProcessEnv = process.env,
): Promise<SideChatExecutorOption[]> {
  let codexOption: SideChatExecutorOption;
  if (cachedCodexOption && cachedCodexOption.expires > Date.now()) {
    codexOption = cachedCodexOption.option;
  } else {
    try {
      const catalog = await probeCodexCatalog(env);
      const models = catalog.models.map((item) => ({
        id: item.id,
        label: item.label || item.id,
      }));
      codexOption = {
        provider: "codex",
        available: true,
        reason: null,
        defaultModel: models[0]?.id ?? null,
        models,
      };
      cachedCodexOption = {
        expires: Date.now() + CATALOG_TTL_MS,
        option: codexOption,
      };
    } catch {
      codexOption = {
        provider: "codex",
        available: true,
        reason: null,
        defaultModel: null,
        models: [],
      };
    }
  }

  const agyOption: SideChatExecutorOption = {
    provider: "agy",
    available: false,
    reason: AGY_UNAVAILABLE_REASON,
    defaultModel: null,
    models: [],
  };

  return [codexOption, agyOption];
}

export function resolveSideChatExecutionPlan(input: {
  sourceProvider: SideChatSourceProvider;
  hasCompletedTurn: boolean;
  sourceModel: string | null;
  requestedExecutor?: SideChatExecutorProvider;
  requestedModel?: string;
  executors: readonly SideChatExecutorOption[];
}): {
  executorProvider: SideChatExecutorProvider;
  executorMode: SideChatExecutorMode;
  model: string | null;
} {
  const provider: SideChatExecutorProvider = input.requestedExecutor ?? "codex";
  const option = input.executors.find((item) => item.provider === provider);
  if (!option || !option.available) {
    throw new SideChatError(
      422,
      "EXECUTOR_UNAVAILABLE",
      option?.reason ?? `旁聊执行器 ${provider} 当前不可用`,
    );
  }
  const requestedModel = input.requestedModel?.trim() || null;
  const sameModel =
    !requestedModel ||
    (input.sourceModel != null && requestedModel === input.sourceModel);
  if (
    input.sourceProvider === "codex" &&
    provider === "codex" &&
    input.hasCompletedTurn &&
    sameModel
  ) {
    return {
      executorProvider: "codex",
      executorMode: "native_fork",
      model: input.sourceModel ?? option.defaultModel,
    };
  }
  return {
    executorProvider: provider,
    executorMode: "portable_snapshot",
    model: requestedModel ?? option.defaultModel ?? input.sourceModel,
  };
}
