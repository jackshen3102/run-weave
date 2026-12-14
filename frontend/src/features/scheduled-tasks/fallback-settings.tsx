import {
  AGENT_PROVIDER_MANIFESTS,
  normalizeAgentProviderId,
} from "@runweave/shared/agent-providers";
import {
  DEFAULT_FIXED_AGY_SCHEDULED_MODEL,
  DEFAULT_FIXED_CODEX_FALLBACK_MODEL,
  defaultScheduledFallbackTarget,
  scheduledProviderRequiresExplicitModel,
  type ScheduledFallbackPolicy,
  type ScheduledTaskCapabilities,
  type ScheduledTaskConfig,
  type ScheduledTaskProvider,
} from "@runweave/shared/scheduled-tasks";
import { TaskModelSettings } from "./model-settings";
import { fieldClass } from "./presentation";

export function fallbackPolicySummary(
  config: Pick<ScheduledTaskConfig, "provider" | "fallback">,
): string {
  if (config.fallback?.mode === "disabled") {
    return "已关闭自动回退";
  }
  if (config.fallback?.mode === "custom") {
    const model = config.fallback.model || "默认";
    const effort = config.fallback.effort ? ` (${config.fallback.effort})` : "";
    return `自定义：${config.fallback.provider} · ${model}${effort}`;
  }
  const target = defaultScheduledFallbackTarget(config.provider);
  if (!target) return "无默认备选";
  return `默认互备：${target.provider} · ${target.model}`;
}

export function TaskFallbackSettings({
  primaryProvider,
  fallback,
  capabilities,
  onChange,
}: {
  primaryProvider: ScheduledTaskProvider;
  fallback: ScheduledFallbackPolicy | undefined;
  capabilities: ScheduledTaskCapabilities;
  onChange: (next: ScheduledFallbackPolicy | undefined) => void;
}) {
  const mode = !fallback ? "default" : fallback.mode;
  const defaultTarget = defaultScheduledFallbackTarget(primaryProvider);
  const pickInitialCustom = (): Extract<
    ScheduledFallbackPolicy,
    { mode: "custom" }
  > => {
    const opposite: ScheduledTaskProvider =
      primaryProvider === "agy" ? "codex" : "agy";
    const oppositeAvailable = capabilities.providers.find(
      (item) => item.provider === opposite && item.available,
    );
    const chosenProvider =
      oppositeAvailable?.provider ??
      capabilities.providers.find((item) => item.available)?.provider ??
      opposite;
    return {
      mode: "custom",
      provider: chosenProvider,
      model: scheduledProviderRequiresExplicitModel(chosenProvider)
        ? DEFAULT_FIXED_AGY_SCHEDULED_MODEL
        : chosenProvider === "codex"
          ? DEFAULT_FIXED_CODEX_FALLBACK_MODEL
          : "",
    };
  };

  return (
    <section
      className="grid gap-3 rounded-lg border p-3"
      aria-label="故障备选模型"
    >
      <label className="grid gap-1 text-sm">
        故障备选回退（Fallback）
        <select
          className={fieldClass}
          value={mode}
          onChange={(e) => {
            const nextMode = e.target.value;
            if (nextMode === "default") onChange(undefined);
            else if (nextMode === "disabled") onChange({ mode: "disabled" });
            else onChange(pickInitialCustom());
          }}
        >
          <option value="default">
            默认异构互备
            {defaultTarget
              ? `（回退至 ${defaultTarget.provider} · ${defaultTarget.model}）`
              : ""}
          </option>
          <option value="custom">自定义备选模型</option>
          <option value="disabled">关闭自动回退</option>
        </select>
      </label>
      {fallback?.mode === "custom" ? (
        <div className="grid gap-3">
          <label className="grid gap-1 text-sm">
            备选 Agent
            <select
              className={fieldClass}
              value={fallback.provider}
              onChange={(e) => {
                const nextProvider = e.target.value as ScheduledTaskProvider;
                onChange({
                  mode: "custom",
                  provider: nextProvider,
                  model: scheduledProviderRequiresExplicitModel(nextProvider)
                    ? DEFAULT_FIXED_AGY_SCHEDULED_MODEL
                    : "",
                  effort: "",
                });
              }}
            >
              {capabilities.providers.map((item) => {
                const canonical = normalizeAgentProviderId(item.provider);
                const label = canonical
                  ? AGENT_PROVIDER_MANIFESTS[canonical].displayName
                  : item.provider;
                return (
                  <option
                    key={item.provider}
                    value={item.provider}
                    disabled={!item.available}
                  >
                    {label}
                    {item.available ? "" : ` · ${item.reason ?? "暂不可用"}`}
                  </option>
                );
              })}
            </select>
          </label>
          <TaskModelSettings
            key={`fallback-${fallback.provider}`}
            provider={fallback.provider}
            model={fallback.model ?? ""}
            effort={fallback.effort ?? ""}
            onChange={(model, effort) =>
              onChange({
                mode: "custom",
                provider: fallback.provider,
                ...(model ? { model } : {}),
                ...(effort ? { effort } : {}),
              })
            }
          />
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {mode === "disabled"
          ? "主模型遇到配额耗尽、不可用或启动异常时直接结束并报告错误，不切换备选模型。"
          : "仅在主模型不可用、429 配额耗尽/限流、鉴权或启动异常时自动切换备选模型；若中途中断会附带前序进度提示交由备选模型核对现场后继续。"}
      </p>
    </section>
  );
}
