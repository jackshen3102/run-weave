import os from "node:os";
import type {
  AgentCapabilitiesResponse,
  AgentCapabilityName,
  AgentCapabilityState,
} from "@runweave/shared/agent-capabilities";
import type { AgentModelCatalogsResponse } from "@runweave/shared/agent-model-catalog";
import {
  normalizeAgentProviderId,
  toLegacyTraeProviderId,
  type AgentProviderId,
  type AgentProviderSnapshot,
  type AgentProvidersResponse,
} from "@runweave/shared/agent-providers";
import { CliProbeRunner } from "./probe-runner";
import {
  unavailableState,
  type BackendAgentProvider,
  type CliHealthProbeResult,
  type CliProbeContext,
  type CliToolchainInspectionResult,
} from "./types";

const HEALTH_CACHE_TTL_MS = 30_000;

type OptionalFacetKey = "modelCatalog" | "headless" | "controlRpc" | "terminal";

interface CachedHealthEntry {
  value: CliHealthProbeResult;
  expiresAt: number;
}

export interface AgentProviderRegistryOptions {
  ownsProcessSingletons?: boolean;
}

export class AgentProviderRegistry {
  private readonly providers = new Map<AgentProviderId, BackendAgentProvider>();
  private readonly probeRunner = new CliProbeRunner();
  private readonly healthCache = new Map<AgentProviderId, CachedHealthEntry>();
  private readonly healthInFlight = new Map<
    AgentProviderId,
    Promise<CliHealthProbeResult>
  >();
  private readonly forceHealthInFlight = new Map<
    AgentProviderId,
    Promise<CliHealthProbeResult>
  >();
  private readonly hostEnv: NodeJS.ProcessEnv;
  private readonly ownsProcessSingletons: boolean;
  private closed = false;
  private disposePromise: Promise<void> | null = null;

  constructor(
    initialProviders: readonly BackendAgentProvider[],
    hostEnv: NodeJS.ProcessEnv = process.env,
    options?: AgentProviderRegistryOptions,
  ) {
    this.hostEnv = { ...hostEnv };
    this.ownsProcessSingletons = Boolean(options?.ownsProcessSingletons);
    for (const provider of initialProviders) {
      this.providers.set(provider.id, provider);
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  getEnv(): NodeJS.ProcessEnv {
    return this.hostEnv;
  }

  get(id: AgentProviderId): BackendAgentProvider | undefined {
    return this.providers.get(id);
  }

  resolve(raw: string | null | undefined): BackendAgentProvider | undefined {
    const id = normalizeAgentProviderId(raw);
    return id ? this.providers.get(id) : undefined;
  }

  list(): BackendAgentProvider[] {
    return Array.from(this.providers.values());
  }

  listWithFacet<K extends OptionalFacetKey>(
    facet: K,
  ): Array<
    BackendAgentProvider & Required<Pick<BackendAgentProvider, K>>
  > {
    return this.list().filter(
      (
        provider,
      ): provider is BackendAgentProvider &
        Required<Pick<BackendAgentProvider, K>> =>
        provider[facet] !== undefined,
    );
  }

  createProbeContext(options?: {
    env?: NodeJS.ProcessEnv;
    forceProbe?: boolean;
  }): CliProbeContext {
    return {
      env: options?.env ?? this.hostEnv,
      probeRunner: this.probeRunner,
      homedir: os.userInfo().homedir,
      forceProbe: options?.forceProbe,
    };
  }

  invalidate(providerId?: AgentProviderId): void {
    if (providerId) {
      this.healthCache.delete(providerId);
      return;
    }
    this.healthCache.clear();
  }

  async probeHealth(
    providerId: AgentProviderId,
    options?: { forceProbe?: boolean; env?: NodeJS.ProcessEnv },
  ): Promise<CliHealthProbeResult> {
    const provider = this.providers.get(providerId);
    if (!provider) {
      return {
        provider: providerId,
        command: providerId,
        binaryPath: null,
        installed: false,
        version: null,
        availability: unavailableState("integration_unavailable"),
        packageManager: "unknown",
        upgradeCommand: null,
      };
    }
    if (this.closed) {
      return {
        provider: providerId,
        command: provider.manifest.defaultBinary,
        binaryPath: null,
        installed: false,
        version: null,
        availability: unavailableState("service_closed"),
        packageManager: "unknown",
        upgradeCommand: null,
      };
    }
    const hasCustomEnv = Boolean(options?.env);
    const forceProbe = Boolean(options?.forceProbe);
    if (!hasCustomEnv) {
      if (forceProbe) {
        const existingForce = this.forceHealthInFlight.get(providerId);
        if (existingForce) {
          return structuredClone(await existingForce);
        }
      } else {
        const cached = this.healthCache.get(providerId);
        if (cached && cached.expiresAt > Date.now()) {
          return structuredClone(cached.value);
        }
        const existing = this.healthInFlight.get(providerId);
        if (existing) {
          return structuredClone(await existing);
        }
      }
    }
    const flight = provider.cliRuntime
      .probeHealth(
        this.createProbeContext({
          env: options?.env,
          forceProbe,
        }),
      )
      .then((value) => {
        if (!this.closed && !hasCustomEnv) {
          this.healthCache.set(providerId, {
            value,
            expiresAt: Date.now() + HEALTH_CACHE_TTL_MS,
          });
        }
        return value;
      })
      .finally(() => {
        if (this.healthInFlight.get(providerId) === flight) {
          this.healthInFlight.delete(providerId);
        }
        if (this.forceHealthInFlight.get(providerId) === flight) {
          this.forceHealthInFlight.delete(providerId);
        }
      });
    if (!hasCustomEnv) {
      this.healthInFlight.set(providerId, flight);
      if (forceProbe) {
        this.forceHealthInFlight.set(providerId, flight);
      }
    }
    return structuredClone(await flight);
  }

  async probeAllHealth(options?: {
    forceProbe?: boolean;
  }): Promise<CliHealthProbeResult[]> {
    return Promise.all(
      this.list().map((provider) => this.probeHealth(provider.id, options)),
    );
  }

  async inspectToolchain(
    providerId?: AgentProviderId,
  ): Promise<CliToolchainInspectionResult[]> {
    const targets = providerId
      ? [this.providers.get(providerId)].filter(
          (item): item is BackendAgentProvider => Boolean(item),
        )
      : this.list();
    const ctx = this.createProbeContext();
    const groups = await Promise.all(
      targets.map((provider) =>
        provider.cliRuntime.inspectToolchain
          ? provider.cliRuntime.inspectToolchain(ctx)
          : Promise.resolve([]),
      ),
    );
    return groups.flat();
  }

  async buildSnapshotResponse(sources: {
    capabilities: AgentCapabilitiesResponse;
    catalogs?: AgentModelCatalogsResponse | null;
    forceProbe?: boolean;
  }): Promise<AgentProvidersResponse> {
    const healthList = await this.probeAllHealth({
      forceProbe: sources.forceProbe,
    });
    const healthById = new Map(healthList.map((item) => [item.provider, item]));
    const capabilitiesById = new Map(
      sources.capabilities.providers.map((item) => [
        normalizeAgentProviderId(item.provider) ??
          (item.provider as AgentProviderId),
        item,
      ]),
    );
    const providers: AgentProviderSnapshot[] = this.list().map((provider) => {
      const health = healthById.get(provider.id);
      const capability =
        capabilitiesById.get(provider.id) ??
        sources.capabilities.providers.find(
          (item) => item.provider === toLegacyTraeProviderId(provider.id),
        );
      const catalog = sources.catalogs?.catalogs[provider.id];
      const emptyCapabilities = Object.fromEntries(
        (capability
          ? Object.entries(capability.capabilities)
          : []) as Array<[AgentCapabilityName, AgentCapabilityState]>,
      ) as Record<AgentCapabilityName, AgentCapabilityState>;
      const headlessCaps = provider.headless?.capabilities;
      return {
        manifest: structuredClone(provider.manifest),
        availability:
          capability?.availability ??
          health?.availability ??
          unavailableState("probe_failed"),
        version: capability?.version ?? health?.version ?? null,
        binaryPath: health?.binaryPath ?? catalog?.binaryPath ?? null,
        capabilities: capability
          ? structuredClone(capability.capabilities)
          : emptyCapabilities,
        features: {
          hasModelCatalog: Boolean(provider.modelCatalog),
          hasHeadless: Boolean(provider.headless),
          hasControlRpc: Boolean(provider.controlRpc),
          hasQuota: Boolean(provider.supportsQuota),
          supportsImages: Boolean(headlessCaps?.supportsImages),
          supportsMcp: Boolean(headlessCaps?.supportsMcp),
          supportsHeadlessResume: Boolean(headlessCaps?.supportsResume),
        },
        catalogSummary: {
          source: provider.modelCatalog ? (catalog?.source ?? "none") : null,
          modelCount: provider.modelCatalog
            ? (catalog?.models.length ?? 0)
            : null,
          refreshedAt: provider.modelCatalog
            ? (catalog?.capturedAt ?? null)
            : null,
        },
      };
    });

    return {
      schemaVersion: 1,
      checkedAt: new Date().toISOString(),
      providers,
    };
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.closed = true;
    this.healthCache.clear();
    const cleanups: Promise<unknown>[] = [
      this.probeRunner.dispose(),
      ...this.healthInFlight.values(),
      ...this.forceHealthInFlight.values(),
    ];
    if (this.ownsProcessSingletons) {
      for (const provider of this.providers.values()) {
        const shutdownSingleton = provider.controlRpc?.shutdownSingletonIfActive;
        if (shutdownSingleton) {
          cleanups.push(
            Promise.resolve().then(() => {
              shutdownSingleton();
            }),
          );
        }
      }
    }
    this.disposePromise = Promise.allSettled(cleanups).then((settled) => {
      const failures = settled.filter(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      );
      if (failures.length > 0) {
        throw new AggregateError(
          failures.map((item) => item.reason),
          "agent_provider_registry_cleanup_failed",
        );
      }
    });
    return this.disposePromise;
  }
}
