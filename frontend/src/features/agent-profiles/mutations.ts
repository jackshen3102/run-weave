import type { AgentModelCatalogsResponse } from "@runweave/shared/agent-model-catalog";
import {
  listProfileEligibleAgentProviders,
  type AgentProvidersResponse,
} from "@runweave/shared/agent-providers";
import {
  AGENT_PROFILE_ID_PATTERN,
  AGENT_PROFILE_LABEL_MAX_LENGTH,
  AGENT_PROFILE_NOTES_MAX_LENGTH,
  AGENT_PROFILES_MAX_COUNT,
  type AgentProfileProvider,
  type ConfiguredAgentProfile,
} from "@runweave/shared/agent-profiles";
import type {
  ConfigurationObject,
  ConfigurationValue,
  PublicConfigurationStatus,
} from "@runweave/shared/configuration";
import { getAgentModelCatalogs } from "../../services/agent-model-catalog";
import { getLatestAgentProvidersSnapshot } from "../../services/agent-providers";
import { requestConfiguration } from "../../services/configuration";

const catalogCacheByApiBase = new Map<string, AgentModelCatalogsResponse>();

function normalizeCacheKey(apiBase: string): string {
  return apiBase.trim().replace(/\/+$/, "") || "same-origin";
}

export function getCachedAgentModelCatalogs(
  apiBase: string,
): AgentModelCatalogsResponse | null {
  return catalogCacheByApiBase.get(normalizeCacheKey(apiBase)) ?? null;
}

export async function fetchAgentModelCatalogsCached(
  apiBase: string,
  token: string,
  signal?: AbortSignal,
): Promise<AgentModelCatalogsResponse> {
  const next = await getAgentModelCatalogs(apiBase, token, signal);
  catalogCacheByApiBase.set(normalizeCacheKey(apiBase), next);
  return next;
}

export function toConfiguredAgentProfile(
  profile: ConfiguredAgentProfile,
): ConfiguredAgentProfile {
  return {
    id: profile.id.trim(),
    label: profile.label.trim(),
    provider: profile.provider,
    model: profile.model?.trim() || null,
    reasoningEffort: profile.reasoningEffort?.trim() || null,
    notes: profile.notes?.trim() ? profile.notes : null,
  };
}

export function serializeAgentProfilesForConfig(
  profiles: ConfiguredAgentProfile[],
): ConfigurationObject[] {
  return profiles.map((raw) => {
    const profile = toConfiguredAgentProfile(raw);
    const entry: ConfigurationObject = {
      id: profile.id,
      label: profile.label,
      provider: profile.provider,
    };
    if (profile.model) entry.model = profile.model;
    if (profile.reasoningEffort) entry.reasoningEffort = profile.reasoningEffort;
    if (profile.notes) entry.notes = profile.notes;
    return entry;
  });
}

export function slugifyAgentProfileId(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/[-_]+$/, "");
  return normalized.slice(0, 36) || "profile";
}

export function generateUniqueAgentProfileId(
  base: string,
  existingIds: Iterable<string>,
): string {
  const taken = new Set(existingIds);
  const root = slugifyAgentProfileId(base);
  if (!taken.has(root) && AGENT_PROFILE_ID_PATTERN.test(root)) {
    return root;
  }
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const suffixText = `-${suffix}`;
    const candidate = `${root.slice(0, Math.max(1, 40 - suffixText.length))}${suffixText}`;
    if (!taken.has(candidate) && AGENT_PROFILE_ID_PATTERN.test(candidate)) {
      return candidate;
    }
  }
  return `${root.slice(0, 31)}-${Date.now().toString(36).slice(-8)}`;
}

export function validateAgentProfileDraft(
  draft: ConfiguredAgentProfile,
  existingIds: Set<string>,
  originalId?: string | null,
  providersSnapshot?: AgentProvidersResponse | null,
): string | null {
  const id = draft.id.trim();
  const label = draft.label.trim();
  if (!id) return "请填写预设 ID。";
  if (!AGENT_PROFILE_ID_PATTERN.test(id)) {
    return "预设 ID 须以小写字母或数字开头，仅含小写字母、数字、-、_，最多 40 位。";
  }
  if (id !== originalId && existingIds.has(id)) {
    return `预设 ID「${id}」已存在，请换一个唯一标识。`;
  }
  if (!label) return "请填写预设展示名称。";
  if (label.length > AGENT_PROFILE_LABEL_MAX_LENGTH) {
    return `展示名称不能超过 ${AGENT_PROFILE_LABEL_MAX_LENGTH} 个字符。`;
  }
  const activeSnapshot = providersSnapshot ?? getLatestAgentProvidersSnapshot();
  const eligibleProviders: readonly string[] = activeSnapshot?.providers.length
    ? activeSnapshot.providers
        .map((entry) => entry.manifest)
        .filter((manifest) => manifest.profileEligible)
        .map((manifest) => manifest.id)
    : listProfileEligibleAgentProviders();
  if (!eligibleProviders.includes(draft.provider)) {
    return `请选择支持的 Provider（${eligibleProviders.join(" / ")}）。`;
  }
  if (draft.notes && [...draft.notes].length > AGENT_PROFILE_NOTES_MAX_LENGTH) {
    return `适用场景说明不能超过 ${AGENT_PROFILE_NOTES_MAX_LENGTH} 个字符。`;
  }
  return null;
}

export async function saveAgentProfilesConfiguration(input: {
  apiBase: string;
  token: string;
  signal: AbortSignal;
  status?: PublicConfigurationStatus | null;
  profiles?: ConfiguredAgentProfile[];
  defaultCodeReviewProfileId?: string | null;
  codeReviewHeterogeneous?: boolean;
}): Promise<PublicConfigurationStatus> {
  if (input.profiles && input.profiles.length > AGENT_PROFILES_MAX_COUNT) {
    throw new Error(`最多支持配置 ${AGENT_PROFILES_MAX_COUNT} 个 Agent 预设。`);
  }
  const current =
    input.status ??
    (await requestConfiguration(input.apiBase, input.token, input.signal));
  if (current.savedRevision == null || !current.digest || current.diskError) {
    throw new Error("当前配置不可写入，请先检查配置状态（rw config doctor）。");
  }
  const changes: Record<string, ConfigurationValue> = {
    ...(input.profiles !== undefined
      ? { "agents.profiles": serializeAgentProfilesForConfig(input.profiles) }
      : {}),
    ...(input.defaultCodeReviewProfileId !== undefined
      ? { "agents.defaults.codeReviewProfileId": input.defaultCodeReviewProfileId }
      : {}),
    ...(input.codeReviewHeterogeneous !== undefined
      ? { "agents.defaults.codeReviewHeterogeneous": input.codeReviewHeterogeneous }
      : {}),
  };
  return requestConfiguration(input.apiBase, input.token, input.signal, {
    expectedRevision: current.savedRevision,
    expectedDigest: current.digest,
    expectedEnvironment: current.environment,
    changes,
  });
}

export function buildQuickPresetLabel(
  provider: AgentProfileProvider,
  model?: string | null,
  reasoningEffort?: string | null,
): string {
  const parts: string[] = [provider];
  if (model?.trim()) parts.push(model.trim());
  if (reasoningEffort?.trim()) parts.push(reasoningEffort.trim());
  return parts.join(" · ").slice(0, AGENT_PROFILE_LABEL_MAX_LENGTH);
}
