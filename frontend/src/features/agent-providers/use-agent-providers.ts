import { useQuery } from "@tanstack/react-query";
import {
  normalizeAgentProviderId,
  type AgentProviderSnapshot,
  type AgentProvidersResponse,
} from "@runweave/shared/agent-providers";
import {
  buildFallbackAgentProvidersResponse,
  getAgentProviders,
} from "../../services/agent-providers";

export function useAgentProviders(
  apiBase: string | undefined,
  token: string | null | undefined,
  scope?: string,
) {
  return useQuery<AgentProvidersResponse>({
    queryKey: ["agent-providers", scope ?? apiBase ?? "same-origin"],
    queryFn: ({ signal }) =>
      getAgentProviders(apiBase ?? "", token ?? "", signal),
    enabled: Boolean(token),
    staleTime: 60_000,
    placeholderData: () => buildFallbackAgentProvidersResponse(),
  });
}

export function findProviderSnapshot(
  response: AgentProvidersResponse | undefined,
  rawProvider: string | null | undefined,
): AgentProviderSnapshot | undefined {
  const canonical = normalizeAgentProviderId(rawProvider);
  if (!canonical) return undefined;
  return response?.providers.find((entry) => entry.manifest.id === canonical);
}
