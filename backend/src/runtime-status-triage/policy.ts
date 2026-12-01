import { configuration } from "@runweave/config-node";
import type {
  RuntimeStatusTriageMode,
  RuntimeStatusTriagePolicySnapshot,
} from "@runweave/shared/runtime-status-triage";
import type {
  RuntimeStatusTriagePolicyEvaluation,
  TriageRunDispatcher,
} from "./types";

function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function readMode(value: unknown): RuntimeStatusTriageMode {
  return value === "read-only" ? "read-only" : "safe-remediate";
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(
    new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  );
}

export function readRuntimeStatusTriagePolicy(
  override?: () => Partial<RuntimeStatusTriagePolicySnapshot>,
): RuntimeStatusTriagePolicySnapshot {
  const cfg = configuration();
  const base: RuntimeStatusTriagePolicySnapshot = {
    enabled: cfg.get("runtimeStatusTriage.enabled") === true,
    mode: readMode(cfg.get("runtimeStatusTriage.mode")),
    includeWarnings: cfg.get("runtimeStatusTriage.includeWarnings") === true,
    gracePeriodSeconds: clampInt(
      cfg.get("runtimeStatusTriage.gracePeriodSeconds"),
      600,
      60,
      3600,
    ),
    cooldownMinutes: clampInt(
      cfg.get("runtimeStatusTriage.cooldownMinutes"),
      30,
      5,
      1440,
    ),
    maxAttemptsPerEpisode: clampInt(
      cfg.get("runtimeStatusTriage.maxAttemptsPerEpisode"),
      2,
      1,
      5,
    ),
    maxRunsPer24Hours: clampInt(
      cfg.get("runtimeStatusTriage.maxRunsPer24Hours"),
      6,
      1,
      24,
    ),
    model:
      typeof cfg.get("runtimeStatusTriage.model") === "string" &&
      String(cfg.get("runtimeStatusTriage.model")).trim()
        ? String(cfg.get("runtimeStatusTriage.model")).trim()
        : null,
    effort:
      typeof cfg.get("runtimeStatusTriage.effort") === "string" &&
      String(cfg.get("runtimeStatusTriage.effort")).trim()
        ? String(cfg.get("runtimeStatusTriage.effort")).trim()
        : null,
    ignoredItemIds: readStringArray(
      cfg.get("runtimeStatusTriage.ignoredItemIds"),
    ),
  };

  if (!override) return base;
  const patch = override();
  return {
    ...base,
    ...patch,
    ignoredItemIds: patch.ignoredItemIds ?? base.ignoredItemIds,
  };
}

export function evaluateRuntimeStatusTriagePolicy(
  dispatcher: TriageRunDispatcher,
  override?: () => Partial<RuntimeStatusTriagePolicySnapshot>,
): RuntimeStatusTriagePolicyEvaluation {
  const policy = readRuntimeStatusTriagePolicy(override);
  if (!policy.enabled) {
    return {
      policy,
      readiness: "disabled",
      readinessMessage: "运行异常 AI 自动排查尚未开启。",
    };
  }
  if (!policy.model) {
    return {
      policy,
      readiness: "model_required",
      readinessMessage: "请先在设置中为运行异常自动排查选择有效的 Codex 模型。",
    };
  }
  const capabilities = dispatcher.getCapabilities();
  if (!capabilities.enabled || !capabilities.codexAvailable) {
    return {
      policy,
      readiness: "provider_unavailable",
      readinessMessage:
        capabilities.reason ?? "后台 Codex 执行能力当前不可用，无法自动排查。",
    };
  }
  if (policy.mode === "safe-remediate" && !capabilities.supportsFullAccess) {
    return {
      policy,
      readiness: "policy_unavailable",
      readinessMessage:
        "当前本机 Codex 不支持 safe-remediate 所需的执行权限，请升级 Codex 或切换为 read-only 模式。",
    };
  }
  return {
    policy,
    readiness: "ready",
    readinessMessage: null,
  };
}
