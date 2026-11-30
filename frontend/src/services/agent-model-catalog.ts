import type {
  AgentCliHealthResponse,
  AgentModelCatalogsResponse,
} from "@runweave/shared/agent-model-catalog";
import { requestJson } from "./http";

export function getAgentModelCatalogs(
  apiBase: string,
  token: string,
  signal?: AbortSignal,
): Promise<AgentModelCatalogsResponse> {
  return requestJson<AgentModelCatalogsResponse>(
    apiBase,
    "/api/agent-model-catalogs",
    { headers: { Authorization: `Bearer ${token}` }, signal },
  );
}

export function getAgentCliHealth(
  apiBase: string,
  token: string,
  options?: { refresh?: boolean; signal?: AbortSignal },
): Promise<AgentCliHealthResponse> {
  const query = options?.refresh ? "?refresh=1" : "";
  return requestJson<AgentCliHealthResponse>(
    apiBase,
    `/api/agent-model-catalogs/cli-health${query}`,
    { headers: { Authorization: `Bearer ${token}` }, signal: options?.signal },
  );
}
