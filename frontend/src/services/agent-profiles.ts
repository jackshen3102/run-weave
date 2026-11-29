import type { AgentProfilesResponse } from "@runweave/shared/agent-profiles";
import { requestJson } from "./http";

export function listAgentProfiles(
  apiBase: string,
  token: string,
  signal?: AbortSignal,
): Promise<AgentProfilesResponse> {
  return requestJson(apiBase, "/api/agent-profiles", {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
}
