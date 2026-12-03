import { resolveConfiguredAgentProfiles } from "@runweave/config-node/agent-profiles";
import type { AgentProviderCatalog } from "@runweave/shared/agent-model-catalog";
import type {
  AgentProfileProvider,
  AgentProfilesResponse,
  ConfiguredAgentProfile,
  ResolvedAgentProfile,
} from "@runweave/shared/agent-profiles";
import type { AgentModelCatalogService } from "../agent-model-catalog/service";

export class AgentProfileResolutionError extends Error {
  constructor(
    readonly status: 400 | 409,
    readonly code:
      | "profile_not_found"
      | "profile_provider_conflict"
      | "provider_unavailable"
      | "model_unavailable",
    message: string,
  ) {
    super(message);
    this.name = "AgentProfileResolutionError";
  }
}

export interface ResolvedExecutionSelection {
  provider: AgentProfileProvider;
  profileId: string | null;
  model: string | null;
  reasoningEffort: string | null;
  profile: ResolvedAgentProfile | null;
}

export class AgentProfilesService {
  constructor(private readonly modelCatalog: AgentModelCatalogService) {}

  async listProfiles(options?: {
    forceProbe?: boolean;
  }): Promise<AgentProfilesResponse> {
    const { profiles, defaultCodeReviewProfileId, codeReviewHeterogeneous } =
      resolveConfiguredAgentProfiles();
    if (profiles.length === 0) {
      return {
        profiles: [],
        defaultCodeReviewProfileId: null,
        codeReviewHeterogeneous,
      };
    }
    const providers = [
      ...new Set(profiles.map((profile) => profile.provider)),
    ];
    const catalogEntries = await Promise.all(
      providers.map(
        async (provider) =>
          [
            provider,
            await this.modelCatalog.getProviderCatalogCachedFirst(provider, {
              forceProbe: options?.forceProbe,
            }),
          ] as const,
      ),
    );
    const catalogs = new Map<AgentProfileProvider, AgentProviderCatalog>(
      catalogEntries,
    );
    return {
      profiles: profiles.map((profile) =>
        this.evaluateProfile(
          profile,
          catalogs.get(profile.provider)!,
          defaultCodeReviewProfileId,
        ),
      ),
      defaultCodeReviewProfileId,
      codeReviewHeterogeneous,
    };
  }

  async resolveExecutionSelection(input: {
    profileId?: string | null;
    provider?: AgentProfileProvider | null;
    model?: string | null;
    reasoningEffort?: string | null;
    useDefaultCodeReviewProfile?: boolean;
  }): Promise<ResolvedExecutionSelection> {
    const { profiles, defaultCodeReviewProfileId } =
      resolveConfiguredAgentProfiles();
    const explicitProfileId = input.profileId?.trim() || null;
    const explicitProvider = input.provider ?? null;
    const explicitModel = input.model?.trim() || null;
    const explicitEffort = input.reasoningEffort?.trim() || null;

    let selectedProfile: ConfiguredAgentProfile | null = null;
    if (explicitProfileId) {
      selectedProfile =
        profiles.find((item) => item.id === explicitProfileId) ?? null;
      if (!selectedProfile) {
        throw new AgentProfileResolutionError(
          400,
          "profile_not_found",
          `未找到指定的 Agent 预设：${explicitProfileId}`,
        );
      }
      if (explicitProvider && explicitProvider !== selectedProfile.provider) {
        throw new AgentProfileResolutionError(
          400,
          "profile_provider_conflict",
          `预设 ${explicitProfileId} 的 provider (${selectedProfile.provider}) 与请求参数 (${explicitProvider}) 冲突`,
        );
      }
    } else if (!explicitProvider && input.useDefaultCodeReviewProfile && defaultCodeReviewProfileId) {
      selectedProfile =
        profiles.find((item) => item.id === defaultCodeReviewProfileId) ?? null;
      if (!selectedProfile) {
        throw new AgentProfileResolutionError(
          400,
          "profile_not_found",
          `默认代码 Review 预设不存在：${defaultCodeReviewProfileId}`,
        );
      }
    }

    const provider: AgentProfileProvider =
      selectedProfile?.provider ?? explicitProvider ?? "codex";
    const model = explicitModel ?? selectedProfile?.model ?? null;
    const reasoningEffort =
      explicitEffort ?? selectedProfile?.reasoningEffort ?? null;

    if (selectedProfile || model || reasoningEffort) {
      const catalog = await this.modelCatalog.getProviderCatalogCachedFirst(
        provider,
      );
      if (selectedProfile) {
        const effectiveProfile: ConfiguredAgentProfile = {
          ...selectedProfile,
          model,
          reasoningEffort,
        };
        const resolved = this.evaluateProfile(
          effectiveProfile,
          catalog,
          defaultCodeReviewProfileId,
        );
        if (resolved.availability === "provider_unavailable") {
          throw new AgentProfileResolutionError(
            409,
            "provider_unavailable",
            resolved.availabilityReason ?? `${provider} 当前不可用`,
          );
        }
        if (resolved.availability === "model_unavailable") {
          throw new AgentProfileResolutionError(
            409,
            "model_unavailable",
            resolved.availabilityReason ?? `预设模型 ${model ?? ""} 当前不可用`,
          );
        }
        return {
          provider,
          profileId: selectedProfile.id,
          model,
          reasoningEffort,
          profile: resolved,
        };
      }

      // Explicit model/effort without profileId
      if (catalog.availability !== "available") {
        throw new AgentProfileResolutionError(
          409,
          catalog.errorCode === "cli_missing"
            ? "provider_unavailable"
            : model
              ? "model_unavailable"
              : "provider_unavailable",
          catalog.errorCode === "cli_missing"
            ? `${provider} CLI 未安装或不可执行`
            : `${provider} 模型目录暂不可用，无法核验指定模型`,
        );
      }
      if (model) {
        const matched = catalog.models.find((entry) => entry.id === model);
        if (!matched) {
          throw new AgentProfileResolutionError(
            409,
            "model_unavailable",
            `当前 ${provider} 账号模型目录不包含模型 ${model}`,
          );
        }
        if (
          reasoningEffort &&
          matched.reasoningEfforts.length > 0 &&
          !matched.reasoningEfforts.includes(reasoningEffort)
        ) {
          throw new AgentProfileResolutionError(
            409,
            "model_unavailable",
            `模型 ${model} 不支持推理强度 ${reasoningEffort}`,
          );
        }
      }
    }

    return {
      provider,
      profileId: null,
      model,
      reasoningEffort,
      profile: null,
    };
  }

  private evaluateProfile(
    profile: ConfiguredAgentProfile,
    catalog: AgentProviderCatalog,
    defaultCodeReviewProfileId: string | null,
  ): ResolvedAgentProfile {
    const isDefaultCodeReview = profile.id === defaultCodeReviewProfileId;
    if (catalog.availability !== "available") {
      if (profile.model && catalog.errorCode !== "cli_missing") {
        return {
          ...profile,
          model: profile.model ?? null,
          reasoningEffort: profile.reasoningEffort ?? null,
          notes: profile.notes ?? null,
          availability: "provider_unavailable",
          availabilityReason: `${profile.provider} 模型目录暂不可用`,
          isDefaultCodeReview,
        };
      }
      return {
        ...profile,
        model: profile.model ?? null,
        reasoningEffort: profile.reasoningEffort ?? null,
        notes: profile.notes ?? null,
        availability: "provider_unavailable",
        availabilityReason:
          catalog.errorCode === "cli_missing"
            ? `${profile.provider} CLI 未安装或不可执行`
            : `${profile.provider} 模型目录暂不可用`,
        isDefaultCodeReview,
      };
    }

    if (profile.model) {
      const matched = catalog.models.find((entry) => entry.id === profile.model);
      if (!matched) {
        return {
          ...profile,
          model: profile.model,
          reasoningEffort: profile.reasoningEffort ?? null,
          notes: profile.notes ?? null,
          availability: "model_unavailable",
          availabilityReason: `当前 ${profile.provider} 账号模型目录不包含模型 ${profile.model}`,
          isDefaultCodeReview,
        };
      }
      if (
        profile.reasoningEffort &&
        matched.reasoningEfforts.length > 0 &&
        !matched.reasoningEfforts.includes(profile.reasoningEffort)
      ) {
        return {
          ...profile,
          model: profile.model,
          reasoningEffort: profile.reasoningEffort,
          notes: profile.notes ?? null,
          availability: "model_unavailable",
          availabilityReason: `模型 ${profile.model} 不支持推理强度 ${profile.reasoningEffort}`,
          isDefaultCodeReview,
        };
      }
    }

    return {
      ...profile,
      model: profile.model ?? null,
      reasoningEffort: profile.reasoningEffort ?? null,
      notes: profile.notes ?? null,
      availability: "available",
      availabilityReason: null,
      isDefaultCodeReview,
    };
  }
}
