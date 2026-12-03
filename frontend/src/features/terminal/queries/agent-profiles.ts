import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AgentProfilesResponse } from "@runweave/shared/agent-profiles";
import { listAgentProfiles } from "../../../services/agent-profiles";
import { HttpError } from "../../../services/http";
import { useTerminalRuntime } from "./provider";
import { terminalQueryKeys } from "./keys";

const EMPTY_PROFILES: AgentProfilesResponse = {
  profiles: [],
  defaultCodeReviewProfileId: null,
  codeReviewHeterogeneous: false,
};

export function useAgentProfiles() {
  const { scope, apiBase, token, onAuthExpired } = useTerminalRuntime();
  const query = useQuery({
    queryKey: [...terminalQueryKeys.all(scope), "agent-profiles"],
    queryFn: async ({ signal }) => {
      try {
        return await listAgentProfiles(apiBase, token, signal);
      } catch (error) {
        if (error instanceof HttpError && [404, 501].includes(error.status)) {
          return EMPTY_PROFILES;
        }
        throw error;
      }
    },
    staleTime: 15_000,
    retry: false,
  });
  useEffect(() => {
    if (query.error instanceof HttpError && query.error.status === 401) {
      onAuthExpired?.();
    }
  }, [query.error, onAuthExpired]);
  return query;
}
