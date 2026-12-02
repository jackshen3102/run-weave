import type { EvolutionProviderAvailability } from "@runweave/shared/evolution";
import { toLegacyTraeProviderId } from "@runweave/shared/agent-providers";
import {
  createDefaultAgentProviderRegistry,
  type AgentProviderRegistry,
} from "../../agent-providers";

const CACHE_TTL_MS = 30_000;
const AUTH_PROBE_TIMEOUT_MS = 5_000;

export class EvolutionProviderAvailabilityService {
  private readonly registry: AgentProviderRegistry;
  private cached:
    | { expiresAt: number; value: EvolutionProviderAvailability[] }
    | undefined;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    registry?: AgentProviderRegistry,
  ) {
    this.registry = registry ?? createDefaultAgentProviderRegistry(env);
  }

  async list(): Promise<EvolutionProviderAvailability[]> {
    const now = Date.now();
    if (this.cached && this.cached.expiresAt > now) {
      return this.cached.value.map((item) => ({ ...item }));
    }
    const headlessProviders = this.registry.listWithFacet("headless");
    const value = await Promise.all(
      headlessProviders.map(async (provider): Promise<EvolutionProviderAvailability> => {
        const checkedAt = new Date().toISOString();
        const wireProvider = toLegacyTraeProviderId(
          provider.id,
        ) as EvolutionProviderAvailability["provider"];
        const health = await this.registry.probeHealth(provider.id, {
          env: this.env,
        });
        if (health.availability.status !== "available") {
          return {
            provider: wireProvider,
            available: false,
            binaryAvailable: health.installed,
            authenticated: false,
            version: health.version,
            reason:
              health.availability.reason === "cli_missing"
                ? "provider_binary_not_found"
                : health.availability.reason === "probe_timeout"
                  ? "provider_status_timeout"
                  : "provider_not_authenticated",
            checkedAt,
          };
        }
        if (provider.id === "agy") {
          return {
            provider: wireProvider,
            available: true,
            binaryAvailable: true,
            authenticated: true,
            version: health.version,
            reason: null,
            checkedAt,
          };
        }
        const spec = await provider.cliRuntime.resolveLaunchSpec(this.env, {
          mode: "probe",
        });
        const ctx = this.registry.createProbeContext({ env: this.env });
        const auth = await ctx.probeRunner.run(
          spec.binary,
          ["login", "status"],
          spec.env,
          { timeoutMs: AUTH_PROBE_TIMEOUT_MS },
        );
        const ok = auth.reason === null;
        return {
          provider: wireProvider,
          available: ok,
          binaryAvailable: true,
          authenticated: ok,
          version: health.version,
          reason: ok
            ? null
            : auth.reason === "probe_timeout"
              ? "provider_status_timeout"
              : "provider_not_authenticated",
          checkedAt,
        };
      }),
    );
    this.cached = { expiresAt: now + CACHE_TTL_MS, value };
    return value.map((item) => ({ ...item }));
  }
}
