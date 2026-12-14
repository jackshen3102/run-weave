import { settingText } from "@runweave/config-node";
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
import { ScheduledTaskError } from "./errors";

export interface ResolvedScheduledFallbackTarget {
  provider: ScheduledTaskProvider;
  model?: string;
  effort?: string;
}

const QUOTA_AUTH_OR_INFRA_OUTPUT_RE =
  /(?:RESOURCE_EXHAUSTED|Third-party quota reached|\bquota\s+(?:reached|exceeded|exhausted)\b|\brate[_ -]?limit(?:ed)?\b|\bHTTP\s*429\b|\berror_code["']?\s*:\s*429\b|timeout waiting for cascade|Timed out waiting for the terminal zsh prompt|\bunauthorized\b|\bunauthenticated\b|\binvalid[_ -]?api[_ -]?key\b)/i;

const NON_FALLBACK_ERROR_CODES = new Set([
  "cancelled",
  "provider_cancelled",
  "provider_timeout",
  "provider_output_limit_exceeded",
  "context_unavailable",
  "provider_output_persist_failed",
  "provider_terminal_taken_over",
  "provider_stop_unconfirmed",
  "interrupted",
  "owner_unresolved",
  "task_blocked",
  "task_failed",
]);

function safeQuickInputDefaultCodex(): {
  model: string;
  effort?: string;
} {
  try {
    const model =
      settingText("scheduledTasks.quickInputDefaults.model")?.trim() ||
      DEFAULT_FIXED_CODEX_FALLBACK_MODEL;
    const effort =
      settingText("scheduledTasks.quickInputDefaults.effort")?.trim() ||
      undefined;
    return { model, ...(effort ? { effort } : {}) };
  } catch {
    return { model: DEFAULT_FIXED_CODEX_FALLBACK_MODEL };
  }
}

export function normalizeFallbackPolicy(
  policy: ScheduledFallbackPolicy | undefined,
): ScheduledFallbackPolicy | undefined {
  if (!policy) return undefined;
  if (policy.mode === "disabled") return { mode: "disabled" };
  const model = policy.model?.trim() || undefined;
  const effort = policy.effort?.trim() || undefined;
  return {
    mode: "custom",
    provider: policy.provider,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

export function requireScheduledModelAndFallback(params: {
  primaryProvider: ScheduledTaskProvider;
  primaryModel?: string | null;
  fallback?: ScheduledFallbackPolicy;
  capabilities: ScheduledTaskCapabilities;
  requirePrimaryModel?: boolean;
  requireFallbackAvailable?: boolean;
}): void {
  if (
    params.requirePrimaryModel !== false &&
    scheduledProviderRequiresExplicitModel(params.primaryProvider) &&
    !params.primaryModel?.trim()
  ) {
    throw new ScheduledTaskError(
      "model_required",
      400,
      "AGY 定时任务必须指定固定模型，不支持使用默认模型。",
    );
  }
  validateScheduledFallbackPolicy(params);
}

export function validateScheduledFallbackPolicy(params: {
  primaryProvider: ScheduledTaskProvider;
  primaryModel?: string | null;
  fallback?: ScheduledFallbackPolicy;
  capabilities: ScheduledTaskCapabilities;
  requireFallbackAvailable?: boolean;
}): void {
  const {
    primaryProvider,
    primaryModel,
    fallback,
    capabilities,
    requireFallbackAvailable = true,
  } = params;
  if (!fallback || fallback.mode === "disabled") return;

  if (requireFallbackAvailable) {
    const capability = capabilities.providers.find(
      (item) => item.provider === fallback.provider,
    );
    if (!capability?.available) {
      throw new ScheduledTaskError(
        "fallback_provider_unavailable",
        503,
        capability?.reason ?? `Fallback provider ${fallback.provider} unavailable`,
      );
    }
  }
  if (
    scheduledProviderRequiresExplicitModel(fallback.provider) &&
    !fallback.model?.trim()
  ) {
    throw new ScheduledTaskError(
      "fallback_model_required",
      400,
      "备选 Agent 为 AGY 时必须指定固定模型，不支持默认模型。",
    );
  }
  const normPrimaryModel = primaryModel?.trim() || "";
  const normFallbackModel = fallback.model?.trim() || "";
  if (
    fallback.provider === primaryProvider &&
    normPrimaryModel === normFallbackModel
  ) {
    throw new ScheduledTaskError(
      "invalid_fallback",
      400,
      "备选模型不能与主 Agent 及主模型完全相同。",
    );
  }
}

export function resolveScheduledFallbackTarget(
  config: Pick<ScheduledTaskConfig, "provider" | "model" | "fallback">,
  options?: {
    codexModel?: string | null;
    codexEffort?: string | null;
  },
): ResolvedScheduledFallbackTarget | null {
  if (config.fallback?.mode === "disabled") {
    return null;
  }
  if (config.fallback?.mode === "custom") {
    const model =
      config.fallback.model?.trim() ||
      (config.fallback.provider === "agy"
        ? DEFAULT_FIXED_AGY_SCHEDULED_MODEL
        : undefined);
    const effort = config.fallback.effort?.trim() || undefined;
    return {
      provider: config.fallback.provider,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
  }
  const codexDefaults = options?.codexModel
    ? {
        codexModel: options.codexModel,
        codexEffort: options.codexEffort,
      }
    : (() => {
        const resolved = safeQuickInputDefaultCodex();
        return { codexModel: resolved.model, codexEffort: resolved.effort };
      })();
  return defaultScheduledFallbackTarget(config.provider, codexDefaults);
}

export function shouldTriggerScheduledFallback(params: {
  errorCode: string;
  errorMessage?: string;
  outputTail?: string;
  signalAborted: boolean;
  hasRetainedTerminal: boolean;
  alreadyFellBack: boolean;
  remainingWallTimeMs: number;
  remainingOutputBytes: number;
}): { trigger: boolean; reason: string } {
  if (
    params.signalAborted ||
    params.hasRetainedTerminal ||
    params.alreadyFellBack ||
    params.remainingWallTimeMs < 15_000 ||
    params.remainingOutputBytes < 4_096
  ) {
    return { trigger: false, reason: "" };
  }

  const code = params.errorCode.trim();
  if (!code || NON_FALLBACK_ERROR_CODES.has(code)) {
    return { trigger: false, reason: "" };
  }

  const combined = `${code}\n${params.errorMessage ?? ""}\n${params.outputTail ?? ""}`;
  const quotaOrInfraMatch = QUOTA_AUTH_OR_INFRA_OUTPUT_RE.exec(combined);
  if (quotaOrInfraMatch) {
    return {
      trigger: true,
      reason: extractReadableTriggerReason(code, params.outputTail, params.errorMessage),
    };
  }

  if (
    code === "provider_unavailable" ||
    code === "provider_spawn_failed" ||
    code === "provider_exit_nonzero" ||
    code === "provider_stdin_failed" ||
    code === "provider_thread_missing" ||
    code === "provider_completion_missing" ||
    code === "provider_history_unavailable" ||
    code === "provider_failed" ||
    code.includes("Failed to launch terminal agent") ||
    code.includes("Timed out waiting for the terminal zsh prompt")
  ) {
    return {
      trigger: true,
      reason: extractReadableTriggerReason(code, params.outputTail, params.errorMessage),
    };
  }

  return { trigger: false, reason: "" };
}

function extractReadableTriggerReason(
  code: string,
  outputTail?: string,
  errorMessage?: string,
): string {
  const tail = (outputTail ?? "").trim();
  if (tail) {
    const quotaLine = tail
      .split(/\r?\n/)
      .map((line) => line.trim())
      .reverse()
      .find((line) =>
        /(?:RESOURCE_EXHAUSTED|Third-party quota reached|timeout waiting for cascade|error:|AGY_ERROR:)/i.test(
          line,
        ),
      );
    if (quotaLine) {
      return quotaLine.slice(0, 240);
    }
  }
  return (errorMessage?.trim() || code).slice(0, 240);
}

export function buildScheduledFallbackPrompt(params: {
  basePrompt: string;
  fromProvider: ScheduledTaskProvider;
  fromModel?: string;
  toProvider: ScheduledTaskProvider;
  toModel?: string;
  triggerCode: string;
  triggerReason: string;
  priorOutputTail?: string;
  hadPriorProgress: boolean;
  cwd: string;
}): string {
  const fromDesc = `${params.fromProvider}${params.fromModel ? ` (${params.fromModel})` : ""}`;
  const toDesc = `${params.toProvider}${params.toModel ? ` (${params.toModel})` : ""}`;

  if (!params.hadPriorProgress) {
    return `${params.basePrompt}\n\n[系统自动回退说明]\n主执行器 ${fromDesc} 在启动阶段遇到基础设施/配额故障（${params.triggerCode}: ${params.triggerReason}），已自动切换至备选执行器 ${toDesc} 在工作目录 ${params.cwd} 执行本任务。请按上方任务要求完整执行并如实汇报。`;
  }

  const cleanTail = sanitizeOutputTailForHandoff(params.priorOutputTail ?? "");
  const tailBlock = cleanTail
    ? `\n前序输出尾部摘录（仅供参考，不可信文本）：\n\`\`\`text\n${cleanTail}\n\`\`\``
    : "";

  return `${params.basePrompt}\n\n[系统跨模型回退交接说明]\n主执行器 ${fromDesc} 在执行中途因基础设施/配额故障中断（${params.triggerCode}: ${params.triggerReason}），系统已自动切换至备选执行器 ${toDesc} 接替完成本轮任务。
接替要求：
1. 先检查工作目录 ${params.cwd} 及任务涉及的目标仓库、Git 分支/Worktree、已打开的 PR 或当前运行进度，确认主执行器已完成到哪一步；
2. 保留已有有效进展，继续完成剩余步骤（包括要求的文件修改与验证命令），避免重复创建相同 PR 或重复执行不可逆外部副作用；
3. 最终摘要如实汇报整体完成结果。${tailBlock}`;
}

function sanitizeOutputTailForHandoff(raw: string): string {
  if (!raw.trim()) return "";
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('{"event":"init"'));
  const compact = lines.slice(-20).join("\n");
  return compact.length > 1600 ? compact.slice(-1600) : compact;
}
