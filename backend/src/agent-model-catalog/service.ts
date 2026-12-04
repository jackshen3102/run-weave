import type {
  AgentCliHealthEntry,
  AgentCliHealthResponse,
  AgentModelCatalogsResponse,
  AgentModelProvider,
  AgentProviderCatalog,
} from "@runweave/shared/agent-model-catalog";
import type { AgentProviderId } from "@runweave/shared/agent-providers";
import {
  createDefaultAgentProviderRegistry,
  type AgentProviderRegistry,
  type BackendAgentProvider,
  type ModelCatalogFacet,
  type ProviderCatalogProbeResult,
} from "../agent-providers";
import { logger } from "../logging/index";
import {
  AgentModelCatalogStore,
  type PersistedAgentProviderCatalog,
} from "./store";

const catalogLogger = logger.child({ component: "agent-model-catalog" });
const CATALOG_FRESH_TTL_MS = 5 * 60_000;
const CATALOG_FAILURE_BACKOFF_MS = 5 * 60_000;
const CATALOG_MISSING_TTL_MS = 10 * 60_000;
const BACKGROUND_REFRESH_INTERVAL_MS = 30 * 60 * 1000;

type CatalogEnabledProvider = BackendAgentProvider & {
  modelCatalog: ModelCatalogFacet;
};

export class AgentModelCatalogService {
  private readonly registry: AgentProviderRegistry;
  private readonly ownsRegistry: boolean;
  private readonly inFlight = new Map<
    AgentModelProvider,
    Promise<AgentProviderCatalog>
  >();
  private readonly freshUntil = new Map<AgentModelProvider, number>();
  private readonly retryAfter = new Map<AgentModelProvider, number>();
  private readonly lastCatalogResult = new Map<
    AgentModelProvider,
    {
      value: AgentProviderCatalog;
      partitionKey: string | null;
      expiresAt: number;
    }
  >();
  private backgroundTimer: NodeJS.Timeout | null = null;
  private backgroundRun: Promise<void> | null = null;
  private disposed = false;

  constructor(
    private readonly store: AgentModelCatalogStore,
    private readonly env: NodeJS.ProcessEnv = process.env,
    registry?: AgentProviderRegistry,
  ) {
    this.registry = registry ?? createDefaultAgentProviderRegistry(env);
    this.ownsRegistry = !registry;
  }

  startBackgroundRefresh(): void {
    if (this.disposed || this.backgroundTimer) return;
    this.backgroundTimer = setInterval(() => {
      void this.runBackgroundSilentRefresh();
    }, BACKGROUND_REFRESH_INTERVAL_MS);
    this.backgroundTimer.unref();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.backgroundTimer) {
      clearInterval(this.backgroundTimer);
      this.backgroundTimer = null;
    }
    const cleanups: Promise<unknown>[] = [
      ...this.inFlight.values(),
      ...(this.backgroundRun ? [this.backgroundRun] : []),
    ];
    if (this.ownsRegistry) {
      cleanups.push(this.registry.dispose());
    }
    await Promise.allSettled(cleanups);
  }

  private listCatalogProviders(): CatalogEnabledProvider[] {
    return this.registry.listWithFacet("modelCatalog");
  }

  private runBackgroundSilentRefresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.backgroundRun) return this.backgroundRun;
    const task = (async () => {
      for (const provider of this.listCatalogProviders()) {
        if (this.disposed) break;
        const spec = await provider.cliRuntime.resolveLaunchSpec(this.env, {
          mode: "probe",
        });
        if (!spec.resolvedPath) {
          continue;
        }
        if (this.disposed) break;
        try {
          await this.probeProvider(provider.id);
        } catch (error) {
          catalogLogger.debug("agent.model-catalog.background-refresh-failed", {
            message: `${provider.id} silent background catalog refresh failed`,
            provider: provider.id,
            failure: summarizeCatalogFailure(error),
          });
        }
      }
    })().finally(() => {
      if (this.backgroundRun === task) {
        this.backgroundRun = null;
      }
    });
    this.backgroundRun = task;
    return task;
  }

  async getCliHealth(options?: {
    forceRefresh?: boolean;
  }): Promise<AgentCliHealthResponse> {
    const forceRefresh = options?.forceRefresh === true;
    if (forceRefresh) {
      this.retryAfter.clear();
      this.registry.invalidate();
      await this.getCatalogs({ forceProbe: true });
    }
    const now = Date.now();
    const clis = await Promise.all(
      this.registry.list().map(async (provider): Promise<AgentCliHealthEntry> => {
        const health = await this.registry.probeHealth(provider.id, {
          forceProbe: forceRefresh,
        });
        const catalogFacet = provider.modelCatalog;
        const partitionKey = catalogFacet?.getCachePartitionKey?.(this.env) ?? null;
        const cachedCatalog = catalogFacet
          ? this.getCompatibleCachedCatalog(provider.id, partitionKey)
          : null;
        const isFresh =
          Boolean(catalogFacet) && (this.freshUntil.get(provider.id) ?? 0) > now;
        const catalogSource = catalogFacet
          ? cachedCatalog
            ? isFresh
              ? "fresh"
              : "cache"
            : "none"
          : null;
        const version = health.installed
          ? (health.version ?? cachedCatalog?.version ?? null)
          : null;

        return {
          id: provider.id,
          label: provider.manifest.cliLabel,
          command: health.command,
          installed: health.installed,
          binaryPath: health.binaryPath,
          version,
          packageManager: health.packageManager,
          upgradeCommand: health.upgradeCommand,
          docsUrl: provider.manifest.docsUrl,
          catalogRefreshedAt: cachedCatalog?.capturedAt ?? null,
          catalogSource,
          modelCount: catalogFacet ? (cachedCatalog?.models.length ?? 0) : null,
        };
      }),
    );

    return {
      checkedAt: new Date().toISOString(),
      backgroundRefreshIntervalMs: BACKGROUND_REFRESH_INTERVAL_MS,
      clis,
    };
  }

  async invalidateProvider(provider: AgentModelProvider): Promise<void> {
    this.freshUntil.delete(provider);
    this.lastCatalogResult.delete(provider);
    this.retryAfter.delete(provider);
    this.registry.invalidate(provider);
    if (!this.disposed) {
      await this.store.deleteCatalog(provider);
    }
  }

  async getCatalogs(options?: {
    forceProbe?: boolean;
  }): Promise<AgentModelCatalogsResponse> {
    const providers = this.listCatalogProviders().map((item) => item.id);
    if (options?.forceProbe) {
      for (const provider of providers) {
        this.freshUntil.delete(provider);
        this.lastCatalogResult.delete(provider);
      }
      const catalogs = await this.probeProviders(providers);
      return { catalogs };
    }
    const entries = await Promise.all(
      providers.map(async (provider) => {
        const hot = this.getFreshCatalogResult(provider);
        if (hot) {
          return [provider, hot] as const;
        }
        return [
          provider,
          await this.getProviderCatalogCachedFirst(provider),
        ] as const;
      }),
    );
    return {
      catalogs: Object.fromEntries(entries) as Partial<
        Record<AgentModelProvider, AgentProviderCatalog>
      >,
    };
  }

  private getFreshCatalogResult(
    provider: AgentModelProvider,
  ): AgentProviderCatalog | null {
    const cached = this.lastCatalogResult.get(provider);
    if (!cached || cached.expiresAt <= Date.now()) {
      return null;
    }
    const facet = this.registry.get(provider)?.modelCatalog;
    const partitionKey = facet?.getCachePartitionKey?.(this.env) ?? null;
    if (partitionKey !== cached.partitionKey) {
      return null;
    }
    return structuredClone(cached.value);
  }

  async getProviderCatalogCachedFirst(
    provider: AgentModelProvider,
    options?: { requireFresh?: boolean; forceProbe?: boolean },
  ): Promise<AgentProviderCatalog> {
    const entry = this.registry.get(provider);
    const facet = entry?.modelCatalog;
    if (!facet) {
      return this.unsupportedCatalog(provider);
    }
    const partitionKey = facet.getCachePartitionKey?.(this.env) ?? null;
    const meta = facet.getCatalogMetadata?.(this.env) ?? {};
    if (!options?.forceProbe) {
      const cached = this.getCompatibleCachedCatalog(provider, partitionKey);
      const now = Date.now();
      const isFresh = (this.freshUntil.get(provider) ?? 0) > now;
      if (cached && cached.models.length > 0) {
        if (isFresh) {
          return this.catalogFromCache(
            provider,
            cached,
            { availability: "available", errorCode: null },
            meta,
          );
        }
        if (!options?.requireFresh) {
          const inBackoff = (this.retryAfter.get(provider) ?? 0) > now;
          if (!this.disposed && !inBackoff) {
            void this.probeProvider(provider);
          }
          return this.catalogFromCache(
            provider,
            cached,
            { availability: "available", errorCode: null },
            meta,
          );
        }
      } else if (!options?.requireFresh) {
        const recent = this.getFreshCatalogResult(provider);
        if (recent) {
          return recent;
        }
      }
    }
    return this.probeProvider(provider);
  }

  private async probeProviders(
    providers: readonly AgentProviderId[],
  ): Promise<Partial<Record<AgentModelProvider, AgentProviderCatalog>>> {
    const entries = await Promise.all(
      providers.map(
        async (provider) =>
          [provider, await this.probeProvider(provider)] as const,
      ),
    );
    return Object.fromEntries(entries) as Partial<
      Record<AgentModelProvider, AgentProviderCatalog>
    >;
  }

  private probeProvider(
    provider: AgentModelProvider,
  ): Promise<AgentProviderCatalog> {
    const existingFlight = this.inFlight.get(provider);
    if (existingFlight) {
      return existingFlight;
    }
    const flight = this.runProbeProvider(provider).finally(() => {
      if (this.inFlight.get(provider) === flight) {
        this.inFlight.delete(provider);
      }
    });
    this.inFlight.set(provider, flight);
    return flight;
  }

  private getCompatibleCachedCatalog(
    provider: AgentModelProvider,
    partitionKey: string | null,
  ): PersistedAgentProviderCatalog | null {
    const cached = this.disposed ? null : this.store.getCatalog(provider);
    if (!cached) return null;
    const cachedPartition =
      cached.cachePartitionKey ?? cached.effectiveAuthSource ?? null;
    if (partitionKey && cachedPartition && cachedPartition !== partitionKey) {
      return null;
    }
    return cached;
  }

  private async runProbeProvider(
    provider: AgentModelProvider,
  ): Promise<AgentProviderCatalog> {
    const entry = this.registry.get(provider);
    const facet = entry?.modelCatalog;
    if (!entry || !facet) {
      return this.unsupportedCatalog(provider);
    }
    const partitionKey = facet.getCachePartitionKey?.(this.env) ?? null;
    const meta = facet.getCatalogMetadata?.(this.env) ?? {};
    try {
      const spec = await entry.cliRuntime.resolveLaunchSpec(this.env, {
        mode: "probe",
      });
      if (!spec.resolvedPath) {
        const missingErr = new Error(
          `spawn ${spec.binary} ENOENT`,
        ) as NodeJS.ErrnoException;
        missingErr.code = "ENOENT";
        throw missingErr;
      }
      const result = await facet.probeCatalog(
        this.registry.createProbeContext({ env: this.env }),
      );
      const effectiveAuthSource =
        result.effectiveAuthSource ?? meta.effectiveAuthSource ?? null;
      const authMode = result.authMode ?? meta.authMode ?? null;
      const effectivePartition = partitionKey ?? effectiveAuthSource ?? null;
      const providerMeta = result.providerMeta ?? meta.providerMeta;
      const previous = this.disposed ? null : this.store.getCatalog(provider);
      const unchanged =
        previous !== null &&
        previous.version === result.version &&
        (previous.binaryPath ?? null) === (result.binaryPath ?? null) &&
        (previous.cachePartitionKey ?? previous.effectiveAuthSource ?? null) ===
          effectivePartition &&
        JSON.stringify(previous.models) === JSON.stringify(result.models);
      const capturedAt = unchanged
        ? previous.capturedAt
        : new Date().toISOString();
      if (!this.disposed && !unchanged) {
        const persisted: PersistedAgentProviderCatalog = {
          schemaVersion: 1,
          provider,
          command: provider,
          version: result.version,
          binaryPath: result.binaryPath ?? null,
          capturedAt,
          models: result.models,
          ...(effectiveAuthSource ? { effectiveAuthSource } : {}),
          ...(effectivePartition ? { cachePartitionKey: effectivePartition } : {}),
        };
        await this.store.saveCatalog(persisted);
      }
      this.freshUntil.set(provider, Date.now() + CATALOG_FRESH_TTL_MS);
      this.retryAfter.delete(provider);
      this.logWarnings(provider, result);
      const freshCatalog: AgentProviderCatalog = {
        provider,
        command: provider,
        availability: "available",
        source: "fresh",
        version: result.version,
        binaryPath: result.binaryPath ?? null,
        capturedAt,
        models: structuredClone(result.models),
        errorCode: null,
        ...(authMode !== null || effectiveAuthSource !== null
          ? { authMode, effectiveAuthSource }
          : {}),
        ...(providerMeta ? { providerMeta } : {}),
      };
      if (!this.disposed) {
        this.lastCatalogResult.set(provider, {
          value: structuredClone(freshCatalog),
          partitionKey,
          expiresAt: Date.now() + CATALOG_FRESH_TTL_MS,
        });
      }
      return freshCatalog;
    } catch (error) {
      const cached = this.getCompatibleCachedCatalog(provider, partitionKey);
      const cliMissing = isCommandMissing(error);
      const logPayload = {
        message: `${provider} model catalog probe failed`,
        provider,
        errorCode: cliMissing ? "cli_missing" : "catalog_unavailable",
        ...(meta.providerMeta ? { providerMeta: meta.providerMeta } : {}),
        failure: summarizeCatalogFailure(error),
      };
      if (cliMissing) {
        catalogLogger.debug("agent.model-catalog.probe-failed", logPayload);
      } else {
        catalogLogger.warn("agent.model-catalog.probe-failed", logPayload);
      }
      const backoffMs = cliMissing
        ? CATALOG_MISSING_TTL_MS
        : CATALOG_FAILURE_BACKOFF_MS;
      this.retryAfter.set(provider, Date.now() + backoffMs);
      const fallbackCatalog: AgentProviderCatalog = cliMissing
        ? this.catalogFromCache(
            provider,
            cached,
            { availability: "unavailable", errorCode: "cli_missing" },
            meta,
          )
        : cached
          ? this.catalogFromCache(
              provider,
              cached,
              { availability: "available", errorCode: "catalog_unavailable" },
              meta,
            )
          : {
              provider,
              command: provider,
              availability: "unavailable",
              source: "none",
              version: null,
              binaryPath: null,
              capturedAt: null,
              models: [],
              errorCode: "catalog_unavailable",
              ...(meta.authMode !== undefined ||
              meta.effectiveAuthSource !== undefined
                ? {
                    authMode: meta.authMode ?? null,
                    effectiveAuthSource: meta.effectiveAuthSource ?? null,
                  }
                : {}),
              ...(meta.providerMeta ? { providerMeta: meta.providerMeta } : {}),
            };
      if (!this.disposed) {
        this.lastCatalogResult.set(provider, {
          value: structuredClone(fallbackCatalog),
          partitionKey,
          expiresAt: Date.now() + backoffMs,
        });
      }
      return fallbackCatalog;
    }
  }

  private catalogFromCache(
    provider: AgentModelProvider,
    cached: PersistedAgentProviderCatalog | null,
    state: Pick<AgentProviderCatalog, "availability" | "errorCode">,
    meta?: {
      authMode?: "inherit" | "keychain" | "ssh-token" | null;
      effectiveAuthSource?: "keychain" | "ssh-token" | null;
      providerMeta?: Record<string, string | null>;
    },
  ): AgentProviderCatalog {
    return {
      provider,
      command: provider,
      availability: state.availability,
      source: cached ? "cache" : "none",
      version: cached?.version ?? null,
      binaryPath: cached?.binaryPath ?? null,
      capturedAt: cached?.capturedAt ?? null,
      models: structuredClone(cached?.models ?? []),
      errorCode: state.errorCode,
      ...(meta &&
      (meta.authMode !== undefined || meta.effectiveAuthSource !== undefined)
        ? {
            authMode: meta.authMode ?? null,
            effectiveAuthSource: meta.effectiveAuthSource ?? null,
          }
        : {}),
      ...(meta?.providerMeta ? { providerMeta: meta.providerMeta } : {}),
    };
  }

  private unsupportedCatalog(provider: AgentModelProvider): AgentProviderCatalog {
    return {
      provider,
      command: provider,
      availability: "unavailable",
      source: "none",
      version: null,
      binaryPath: null,
      capturedAt: null,
      models: [],
      errorCode: "catalog_unavailable",
    };
  }

  private logWarnings(
    provider: AgentModelProvider,
    result: ProviderCatalogProbeResult,
  ): void {
    for (const warning of result.warnings) {
      catalogLogger.warn("agent.model-catalog.entry-dropped", {
        message: warning,
        provider,
      });
    }
  }
}

function isCommandMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function summarizeCatalogFailure(error: unknown): Record<string, unknown> {
  if (typeof error !== "object" || error === null) {
    return { kind: typeof error };
  }
  const exitCode =
    "exitCode" in error && typeof error.exitCode === "number"
      ? error.exitCode
      : null;
  const stderr =
    "stderr" in error && typeof error.stderr === "string" && error.stderr.trim()
      ? error.stderr.trim().slice(0, 240)
      : undefined;
  return {
    kind:
      "name" in error && typeof error.name === "string"
        ? error.name
        : "external_command_error",
    code:
      "code" in error &&
      (typeof error.code === "string" || typeof error.code === "number")
        ? error.code
        : null,
    signal:
      "signal" in error && typeof error.signal === "string"
        ? error.signal
        : null,
    killed: "killed" in error && error.killed === true,
    ...(exitCode !== null ? { exitCode } : {}),
    ...(stderr ? { stderr } : {}),
  };
}
