import { useQuery } from "@tanstack/react-query";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import { getTerminalConversation } from "../../../services/terminal/conversation";

export function useHeaderSessionMetrics(
  session: TerminalSessionListItem | null,
  panelId: string | null | undefined,
  isMobileMonitor: boolean,
) {
  const { apiBase, token, scope } = useTerminalRuntime();
  const panel = useTerminalWorkspaceStore(state => session && panelId
    ? state.panelWorkspaceBySessionId[session.terminalSessionId]?.panels.find(item => item.panelId === panelId)
    : undefined);
  const owner = panel ?? ((session?.panelCount ?? 0) <= 1 ? session : null);
  const threadId = owner?.threadId ?? owner?.lastThreadId;
  const provider = owner?.threadId ? owner.threadProvider ?? "codex" : owner?.lastThreadProvider;
  const agent = owner?.terminalState?.agent;
  const enabled = Boolean(!isMobileMonitor && token && session && threadId &&
    (provider === "codex" || provider === "agy") && (!agent || agent === provider));
  const query = useQuery({
    queryKey: ["connection", scope, "terminal", "session-metrics", session?.terminalSessionId, panelId, provider, threadId],
    queryFn: async ({ signal }) => {
      const conversation = await getTerminalConversation(apiBase, token, session!.terminalSessionId,
        { panelId, expectedThreadId: threadId, metricsOnly: provider === "codex" }, signal);
      return conversation.target?.provider === provider ? conversation.sessionMetrics ?? null : null;
    },
    enabled,
    staleTime: 15_000,
    refetchInterval: provider === "codex" ? 5_000 : false,
    refetchOnWindowFocus: true,
    retry: false,
  });
  return { metrics: enabled && !query.isError ? query.data : null, provider };
}
