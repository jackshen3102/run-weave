import {
  normalizeAgentProviderId,
  type AgentProviderId,
} from "@runweave/shared/agent-providers";
import type { AgentProviderRegistry } from "../registry";

export interface HeadlessProfileResolver {
  resolveExecutionSelection(input: {
    profileId?: string | null;
    model?: string | null;
    reasoningEffort?: string | null;
  }): Promise<{
    provider: AgentProviderId;
    model: string | null;
    reasoningEffort: string | null;
  }>;
}

export interface HeadlessProviderSelectionRequest {
  mode: "explicit" | "profile" | "auto" | "mixed";
  provider?: string | null;
  profileId?: string | null;
  model?: string | null;
  effort?: string | null;
  priority?: readonly AgentProviderId[];
  count?: number;
  requireNativeSchema?: boolean;
  requireMcp?: boolean;
  requireImages?: boolean;
}

export interface HeadlessProviderSelection {
  provider: AgentProviderId;
  model?: string;
  effort?: string;
  selectionReason:
    | "explicit_policy"
    | "profile_policy"
    | "cross_provider"
    | "fallback_single_provider";
}

export class HeadlessProviderSelector {
  constructor(
    private readonly registry: AgentProviderRegistry,
    private readonly profiles?: HeadlessProfileResolver,
  ) {}

  async select(
    request: HeadlessProviderSelectionRequest,
  ): Promise<HeadlessProviderSelection[]> {
    const count = Math.max(1, request.count ?? 1);
    if (request.mode === "profile" && request.profileId && this.profiles) {
      const resolved = await this.profiles.resolveExecutionSelection({
        profileId: request.profileId,
        model: request.model,
        reasoningEffort: request.effort,
      });
      return Array.from({ length: count }, () => ({
        provider: resolved.provider,
        model: resolved.model ?? undefined,
        effort: resolved.reasoningEffort ?? undefined,
        selectionReason: "profile_policy" as const,
      }));
    }

    if (request.mode === "explicit") {
      const canonical = normalizeAgentProviderId(request.provider);
      if (!canonical) {
        throw new Error(`headless_provider_unknown:${request.provider ?? ""}`);
      }
      const entry = this.registry.get(canonical);
      if (!entry?.headless) {
        throw new Error(`headless_provider_unsupported:${canonical}`);
      }
      return Array.from({ length: count }, () => ({
        provider: canonical,
        model: request.model ?? undefined,
        effort: request.effort ?? undefined,
        selectionReason: "explicit_policy" as const,
      }));
    }

    const candidates = (
      request.priority ??
      this.registry.listWithFacet("headless").map((item) => item.id)
    ).filter((id) => {
      const facet = this.registry.get(id)?.headless;
      if (!facet) return false;
      if (request.requireMcp && !facet.capabilities.supportsMcp) return false;
      if (request.requireImages && !facet.capabilities.supportsImages) return false;
      if (request.requireNativeSchema && !facet.capabilities.supportsNativeSchema) {
        return false;
      }
      return true;
    });

    const available: AgentProviderId[] = [];
    for (const id of candidates) {
      const health = await this.registry.probeHealth(id);
      if (health.availability.status === "available") {
        available.push(id);
      }
    }

    if (request.mode === "mixed") {
      if (available.length < Math.min(2, count)) {
        throw new Error("headless_provider_mixed_unavailable");
      }
      return available.slice(0, count).map((provider) => ({
        provider,
        model: request.model ?? undefined,
        effort: request.effort ?? undefined,
        selectionReason: "cross_provider" as const,
      }));
    }

    if (available.length === 0) {
      throw new Error("headless_provider_unavailable");
    }
    if (count > 1 && available.length >= 2) {
      return available.slice(0, count).map((provider) => ({
        provider,
        model: request.model ?? undefined,
        effort: request.effort ?? undefined,
        selectionReason: "cross_provider" as const,
      }));
    }
    const primary = available[0]!;
    return Array.from({ length: count }, () => ({
      provider: primary,
      model: request.model ?? undefined,
      effort: request.effort ?? undefined,
      selectionReason: "fallback_single_provider" as const,
    }));
  }
}
