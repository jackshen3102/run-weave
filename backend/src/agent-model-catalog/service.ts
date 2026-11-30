import { resolveAgyAuthEnvironment } from "@runweave/config-node/agy";
import type {
  AgentCliHealthEntry,
  AgentCliHealthResponse,
  AgentCliId,
  AgentModelProvider,
  AgentModelCatalogsResponse,
  AgentProviderCatalog,
} from "@runweave/shared/agent-model-catalog";
import { logger } from "../logging/index";
import {
  AGENT_CLI_SPECS,
  detectCliPackageManager,
  probeCliVersion,
  resolveExecutablePath,
} from "./cli-health";
import {
  AgentModelCatalogStore,
  type PersistedAgentProviderCatalog,
} from "./store";
import { probeAgyCatalog } from "./agy";
import { probeCodexCatalog } from "./codex";
import { probeTraexCatalog } from "./traex";
import type { AgentCatalogProbe } from "./types";

const catalogLogger = logger.child({ component: "agent-model-catalog" });
const PROVIDERS: readonly AgentModelProvider[] = ["codex", "traex", "agy"];
const CATALOG_FRESH_TTL_MS = 30_000;
const BACKGROUND_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const CLI_VERSION_CACHE_TTL_MS = 60_000;

export class AgentModelCatalogService {
  private readonly inFlight = new Map<
    AgentModelProvider,
    Promise<AgentProviderCatalog>
  >();
  private readonly freshUntil = new Map<AgentModelProvider, number>();
  private readonly missingProviders = new Set<AgentModelProvider>();
  private readonly cliVersionCache = new Map<
    AgentCliId,
    { version: string | null; binaryPath: string | null; expiresAt: number }
  >();
  private backgroundTimer: NodeJS.Timeout | null = null;
  private backgroundRun: Promise<void> | null = null;
  private disposed = false;

  constructor(
    private readonly store: AgentModelCatalogStore,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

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
    await Promise.allSettled([
      ...this.inFlight.values(),
      ...(this.backgroundRun ? [this.backgroundRun] : []),
    ]);
  }

  private runBackgroundSilentRefresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.backgroundRun) return this.backgroundRun;
    const task = (async () => {
      for (const provider of PROVIDERS) {
        if (this.disposed) break;
        if (this.missingProviders.has(provider)) continue;
        const spec = AGENT_CLI_SPECS.find((item) => item.id === provider);
        const binary = spec ? spec.resolveBinary(this.env) : provider;
        const binaryPath = await resolveExecutablePath(binary, this.env);
        if (!binaryPath) {
          this.missingProviders.add(provider);
          continue;
        }
        if (this.disposed) break;
        try {
          await this.probeProvider(provider);
        } catch (error) {
          catalogLogger.debug("agent.model-catalog.background-refresh-failed", {
            message: `${provider} silent background catalog refresh failed`,
            provider,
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
      this.missingProviders.clear();
      this.cliVersionCache.clear();
      await this.getCatalogs({ forceProbe: true });
    }
    const now = Date.now();
    const clis = await Promise.all(
      AGENT_CLI_SPECS.map(async (spec): Promise<AgentCliHealthEntry> => {
        const command = spec.resolveBinary(this.env);
        const binaryPath = await resolveExecutablePath(command, this.env);
        const installed = binaryPath !== null;
        const isCatalogProvider = PROVIDERS.includes(
          spec.id as AgentModelProvider,
        );
        const providerId = isCatalogProvider
          ? (spec.id as AgentModelProvider)
          : null;
        const authMeta = providerId
          ? this.readProviderAuthMeta(providerId)
          : null;
        const cachedCatalog = providerId
          ? this.getCompatibleCachedCatalog(providerId, authMeta)
          : null;

        let version: string | null = cachedCatalog?.version ?? null;
        if (installed && (!version || forceRefresh || !isCatalogProvider)) {
          const cachedVersion = this.cliVersionCache.get(spec.id);
          if (
            !forceRefresh &&
            cachedVersion &&
            cachedVersion.binaryPath === binaryPath &&
            cachedVersion.expiresAt > now
          ) {
            version = cachedVersion.version;
          } else {
            const probed = await probeCliVersion(binaryPath, this.env);
            version = probed ?? version;
            this.cliVersionCache.set(spec.id, {
              version,
              binaryPath,
              expiresAt: Date.now() + CLI_VERSION_CACHE_TTL_MS,
            });
          }
        }
        if (!installed) {
          version = null;
        }

        const { packageManager, upgradeCommand } =
          await detectCliPackageManager(binaryPath, spec.knownNpmPackages);
        const isFresh =
          providerId !== null && (this.freshUntil.get(providerId) ?? 0) > now;
        const catalogSource = providerId
          ? cachedCatalog
            ? isFresh
              ? "fresh"
              : "cache"
            : "none"
          : null;

        return {
          id: spec.id,
          label: spec.label,
          command,
          installed,
          binaryPath,
          version,
          packageManager,
          upgradeCommand,
          docsUrl: spec.docsUrl,
          catalogRefreshedAt: cachedCatalog?.capturedAt ?? null,
          catalogSource,
          modelCount: providerId ? (cachedCatalog?.models.length ?? 0) : null,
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
    if (!this.disposed) {
      await this.store.deleteCatalog(provider);
    }
  }

  async getCatalogs(options?: {
    forceProbe?: boolean;
  }): Promise<AgentModelCatalogsResponse> {
    if (options?.forceProbe) {
      for (const provider of PROVIDERS) {
        this.freshUntil.delete(provider);
      }
    }
    const catalogs = await this.probeProviders(PROVIDERS);
    return {
      catalogs,
    };
  }

  async getProviderCatalogCachedFirst(
    provider: AgentModelProvider,
    options?: { requireFresh?: boolean; forceProbe?: boolean },
  ): Promise<AgentProviderCatalog> {
    const authMeta = this.readProviderAuthMeta(provider);
    if (!options?.forceProbe) {
      const cached = this.getCompatibleCachedCatalog(provider, authMeta);
      const isFresh = (this.freshUntil.get(provider) ?? 0) > Date.now();
      if (cached && cached.models.length > 0) {
        if (isFresh) {
          return this.catalogFromCache(provider, cached, {
            availability: "available",
            errorCode: null,
          }, authMeta);
        }
        if (!options?.requireFresh) {
          if (!this.disposed) {
            void this.probeProvider(provider);
          }
          return this.catalogFromCache(provider, cached, {
            availability: "available",
            errorCode: null,
          }, authMeta);
        }
      }
    }
    return this.probeProvider(provider);
  }

  private async probeProviders(
    providers: readonly AgentModelProvider[],
  ): Promise<Record<AgentModelProvider, AgentProviderCatalog>> {
    const entries = await Promise.all(
      providers.map(
        async (provider) =>
          [provider, await this.probeProvider(provider)] as const,
      ),
    );
    return Object.fromEntries(entries) as Record<
      AgentModelProvider,
      AgentProviderCatalog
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

  private readProviderAuthMeta(provider: AgentModelProvider): {
    authMode: "inherit" | "keychain" | "ssh-token" | null;
    effectiveAuthSource: "keychain" | "ssh-token" | null;
  } | null {
    if (provider !== "agy") return null;
    try {
      const { authMode, effectiveAuthSource } = resolveAgyAuthEnvironment(
        this.env,
      );
      return { authMode, effectiveAuthSource };
    } catch {
      return null;
    }
  }

  private getCompatibleCachedCatalog(
    provider: AgentModelProvider,
    authMeta: {
      authMode: "inherit" | "keychain" | "ssh-token" | null;
      effectiveAuthSource: "keychain" | "ssh-token" | null;
    } | null,
  ): PersistedAgentProviderCatalog | null {
    const cached = this.disposed ? null : this.store.getCatalog(provider);
    if (!cached) return null;
    if (
      provider === "agy" &&
      authMeta?.effectiveAuthSource &&
      cached.effectiveAuthSource &&
      cached.effectiveAuthSource !== authMeta.effectiveAuthSource
    ) {
      return null;
    }
    return cached;
  }

  private async runProbeProvider(
    provider: AgentModelProvider,
  ): Promise<AgentProviderCatalog> {
    const authMeta = this.readProviderAuthMeta(provider);
    try {
      const result =
        provider === "codex"
          ? await probeCodexCatalog(this.env)
          : provider === "agy"
            ? await probeAgyCatalog(this.env)
            : await probeTraexCatalog(this.env);
      const effectiveAuthSource =
        result.effectiveAuthSource ?? authMeta?.effectiveAuthSource ?? null;
      const authMode = result.authMode ?? authMeta?.authMode ?? null;
      const previous = this.disposed ? null : this.store.getCatalog(provider);
      const unchanged =
        previous !== null &&
        previous.version === result.version &&
        (previous.effectiveAuthSource ?? null) === effectiveAuthSource &&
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
          capturedAt,
          models: result.models,
          ...(effectiveAuthSource ? { effectiveAuthSource } : {}),
        };
        await this.store.saveCatalog(persisted);
      }
      this.freshUntil.set(provider, Date.now() + CATALOG_FRESH_TTL_MS);
      this.missingProviders.delete(provider);
      this.logWarnings(provider, result);
      return {
        provider,
        command: provider,
        availability: "available",
        source: "fresh",
        version: result.version,
        capturedAt,
        models: structuredClone(result.models),
        errorCode: null,
        ...(provider === "agy"
          ? { authMode, effectiveAuthSource }
          : {}),
      };
    } catch (error) {
      const cached = this.getCompatibleCachedCatalog(provider, authMeta);
      const cliMissing = isCommandMissing(error);
      catalogLogger.warn("agent.model-catalog.probe-failed", {
        message: `${provider} model catalog probe failed`,
        provider,
        errorCode: cliMissing ? "cli_missing" : "catalog_unavailable",
        ...(authMeta
          ? {
              authMode: authMeta.authMode,
              effectiveAuthSource: authMeta.effectiveAuthSource,
            }
          : {}),
        failure: summarizeCatalogFailure(error),
      });
      if (cliMissing) {
        this.missingProviders.add(provider);
        return this.catalogFromCache(
          provider,
          cached,
          {
            availability: "unavailable",
            errorCode: "cli_missing",
          },
          authMeta,
        );
      }
      if (cached) {
        return this.catalogFromCache(
          provider,
          cached,
          {
            availability: "available",
            errorCode: "catalog_unavailable",
          },
          authMeta,
        );
      }
      return {
        provider,
        command: provider,
        availability: "unavailable",
        source: "none",
        version: null,
        capturedAt: null,
        models: [],
        errorCode: "catalog_unavailable",
        ...(provider === "agy" && authMeta
          ? {
              authMode: authMeta.authMode,
              effectiveAuthSource: authMeta.effectiveAuthSource,
            }
          : {}),
      };
    }
  }

  private catalogFromCache(
    provider: AgentModelProvider,
    cached: PersistedAgentProviderCatalog | null,
    state: Pick<AgentProviderCatalog, "availability" | "errorCode">,
    authMeta?: {
      authMode: "inherit" | "keychain" | "ssh-token" | null;
      effectiveAuthSource: "keychain" | "ssh-token" | null;
    } | null,
  ): AgentProviderCatalog {
    return {
      provider,
      command: provider,
      availability: state.availability,
      source: cached ? "cache" : "none",
      version: cached?.version ?? null,
      capturedAt: cached?.capturedAt ?? null,
      models: structuredClone(cached?.models ?? []),
      errorCode: state.errorCode,
      ...(provider === "agy" && authMeta
        ? {
            authMode: authMeta.authMode,
            effectiveAuthSource: authMeta.effectiveAuthSource,
          }
        : {}),
    };
  }

  private logWarnings(
    provider: AgentModelProvider,
    result: AgentCatalogProbe,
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
  };
}
