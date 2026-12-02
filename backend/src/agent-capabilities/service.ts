import {
  AGENT_CAPABILITY_NAMES,
  type AgentCapabilitiesResponse,
  type AgentCapabilityName,
  type AgentCapabilityProvider,
  type AgentCapabilityReason,
  type AgentCapabilityState,
  type AgentProviderCapabilities,
} from "@runweave/shared/agent-capabilities";
import {
  normalizeAgentProviderId,
  toLegacyTraeProviderId,
} from "@runweave/shared/agent-providers";
import type { ScheduledTaskCapabilities } from "@runweave/shared/scheduled-tasks";
import {
  availableState,
  createDefaultAgentProviderRegistry,
  unavailableState,
  type AgentProviderRegistry,
  type BackendAgentProvider,
} from "../agent-providers";

const CACHE_MS = 30_000;

export class AgentCapabilitiesService {
  private readonly registry: AgentProviderRegistry;
  private readonly ownsRegistry: boolean;
  private closed = false;
  private cached?: { value: AgentCapabilitiesResponse; expires: number };
  private pending?: Promise<AgentCapabilitiesResponse>;

  constructor(
    private readonly background: () => ScheduledTaskCapabilities,
    env: NodeJS.ProcessEnv = process.env,
    registry?: AgentProviderRegistry,
  ) {
    this.registry = registry ?? createDefaultAgentProviderRegistry(env);
    this.ownsRegistry = !registry;
  }

  invalidate(): void {
    this.cached = undefined;
  }

  async getCapabilities(options?: {
    forceProbe?: boolean;
  }): Promise<AgentCapabilitiesResponse> {
    if (this.closed) {
      return {
        providers: this.registry
          .list()
          .map((provider) =>
            this.describe(provider, null, unavailableState("service_closed")),
          ),
      };
    }
    if (!options?.forceProbe && this.cached && this.cached.expires > Date.now()) {
      return structuredClone(this.cached.value);
    }
    if (!this.pending || options?.forceProbe) {
      const task = this.readProviders(options?.forceProbe)
        .then((value) => {
          if (!this.closed) {
            this.cached = { value, expires: Date.now() + CACHE_MS };
          }
          return value;
        })
        .finally(() => {
          if (this.pending === task) {
            this.pending = undefined;
          }
        });
      this.pending = task;
    }
    return structuredClone(await this.pending);
  }

  async dispose(): Promise<void> {
    this.closed = true;
    this.cached = undefined;
    const cleanups: Promise<unknown>[] = [
      ...(this.pending ? [this.pending] : []),
    ];
    if (this.ownsRegistry) {
      cleanups.push(this.registry.dispose());
    }
    const settled = await Promise.allSettled(cleanups);
    const failures = settled.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failures.length) {
      throw new AggregateError(
        failures.map((result) => result.reason),
        "agent_capabilities_cleanup_failed",
      );
    }
  }

  private async readProviders(
    forceProbe = false,
  ): Promise<AgentCapabilitiesResponse> {
    const providers = await Promise.all(
      this.registry.list().map(async (provider) => {
        const health = await this.registry.probeHealth(provider.id, {
          forceProbe,
        });
        return this.describe(provider, health.version, health.availability);
      }),
    );
    return { providers };
  }

  private describe(
    provider: BackendAgentProvider,
    version: string | null,
    availability: AgentCapabilityState,
  ): AgentProviderCapabilities {
    const wireProvider = toLegacyTraeProviderId(
      provider.id,
    ) as AgentCapabilityProvider;
    const declared = new Set<AgentCapabilityName>(provider.declaredCapabilities);
    const capabilities = Object.fromEntries(
      AGENT_CAPABILITY_NAMES.map((name) => [
        name,
        !provider.manifest.integrationVerified
          ? unavailableState("integration_unverified")
          : !declared.has(name)
            ? unavailableState("integration_unavailable")
            : name === "conversation"
              ? this.closed
                ? unavailableState("service_closed")
                : availableState()
              : availability.status === "available"
                ? availableState()
                : availability,
      ]),
    ) as Record<AgentCapabilityName, AgentCapabilityState>;

    if (provider.manifest.integrationVerified && declared.has("background")) {
      const background = this.background();
      const matched = background.providers.some(
        (item) =>
          normalizeAgentProviderId(item.provider) === provider.id &&
          item.available,
      );
      capabilities.background =
        !this.closed && background.enabled && matched
          ? availableState()
          : unavailableState("background_unavailable");
    }

    if (
      provider.manifest.integrationVerified &&
      declared.has("sideChat") &&
      process.platform !== "darwin" &&
      process.platform !== "linux"
    ) {
      capabilities.sideChat = {
        status: "unsupported",
        reason: "platform_unsupported" as AgentCapabilityReason,
      };
    }

    return { provider: wireProvider, version, availability, capabilities };
  }
}
