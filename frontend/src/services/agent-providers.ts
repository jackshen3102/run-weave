import {
  AGENT_CAPABILITY_NAMES,
  type AgentCapabilitiesResponse,
  type AgentCapabilityName,
  type AgentCapabilityState,
} from "@runweave/shared/agent-capabilities";
import {
  AGENT_PROVIDER_MANIFEST_LIST,
  normalizeAgentProviderId,
  type AgentProviderSnapshot,
  type AgentProvidersResponse,
} from "@runweave/shared/agent-providers";
import { HttpError, requestJson } from "./http";

function buildFallbackCapabilities(
  manifest: AgentProviderSnapshot["manifest"],
  fromLegacy?: AgentCapabilitiesResponse["providers"][number],
): Record<AgentCapabilityName, AgentCapabilityState> {
  if (fromLegacy) return fromLegacy.capabilities;
  return Object.fromEntries(
    AGENT_CAPABILITY_NAMES.map((name) => [
      name,
      !manifest.integrationVerified
        ? { status: "unavailable", reason: "integration_unverified" }
        : name === "fork" && manifest.id !== "codex"
          ? { status: "unavailable", reason: "integration_unavailable" }
          : { status: "available", reason: null },
    ]),
  ) as Record<AgentCapabilityName, AgentCapabilityState>;
}

export function buildFallbackAgentProvidersResponse(
  legacyCapabilities?: AgentCapabilitiesResponse | null,
): AgentProvidersResponse {
  const byId = new Map(
    (legacyCapabilities?.providers ?? []).map((entry) => [
      normalizeAgentProviderId(entry.provider) ?? entry.provider,
      entry,
    ]),
  );
  return {
    schemaVersion: 1,
    checkedAt: new Date().toISOString(),
    providers: AGENT_PROVIDER_MANIFEST_LIST.map((manifest) => {
      const legacy = byId.get(manifest.id);
      return {
        manifest,
        availability: legacy?.availability ?? {
          status: "available",
          reason: null,
        },
        version: legacy?.version ?? null,
        binaryPath: null,
        capabilities: buildFallbackCapabilities(manifest, legacy),
        features: {
          hasModelCatalog:
            manifest.id === "codex" ||
            manifest.id === "agy" ||
            manifest.id === "traex",
          hasHeadless:
            manifest.id === "codex" ||
            manifest.id === "agy" ||
            manifest.id === "traex",
          hasControlRpc: manifest.id === "codex" || manifest.id === "traex",
          hasQuota: manifest.id === "codex" || manifest.id === "agy",
          supportsImages: manifest.id === "codex",
          supportsMcp: manifest.id === "codex" || manifest.id === "traex",
          supportsHeadlessResume:
            manifest.id === "codex" || manifest.id === "agy",
        },
        catalogSummary: {
          source: null,
          modelCount: null,
          refreshedAt: null,
        },
      };
    }),
  };
}

let latestAgentProvidersSnapshot: AgentProvidersResponse | null = null;

export function getLatestAgentProvidersSnapshot(): AgentProvidersResponse | null {
  return latestAgentProvidersSnapshot;
}

export function setLatestAgentProvidersSnapshot(
  snapshot: AgentProvidersResponse | null,
): void {
  latestAgentProvidersSnapshot = snapshot;
}

export async function getAgentProviders(
  apiBase: string,
  token: string,
  signal?: AbortSignal,
  options?: { refresh?: boolean },
): Promise<AgentProvidersResponse> {
  const path = options?.refresh
    ? "/api/agent-providers?refresh=1"
    : "/api/agent-providers";
  try {
    const response = await requestJson<AgentProvidersResponse>(apiBase, path, {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    });
    latestAgentProvidersSnapshot = response;
    return response;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      const legacy = await requestJson<AgentCapabilitiesResponse>(
        apiBase,
        "/api/agent-capabilities",
        { headers: { Authorization: `Bearer ${token}` }, signal },
      ).catch(() => null);
      const fallback = buildFallbackAgentProvidersResponse(legacy);
      latestAgentProvidersSnapshot = fallback;
      return fallback;
    }
    throw error;
  }
}
