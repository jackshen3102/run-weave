import { useQuery } from "@tanstack/react-query";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import type { useTerminalSessionsQuery } from "../../../features/terminal/queries/workspace";
import { getTerminalConversation } from "../../../services/terminal/conversation";

type TerminalSession = NonNullable<ReturnType<typeof useTerminalSessionsQuery>["data"]>[number];

export function useHeaderAgySessionMetrics(
  activeSession: TerminalSession | null,
  activePanelId: string | null | undefined,
  isMobileMonitor: boolean,
) {
  const { apiBase, token, scope } = useTerminalRuntime();
  const activeAgyThreadId =
    !isMobileMonitor &&
    activeSession &&
    (activeSession.threadProvider === "agy" ||
      activeSession.lastThreadProvider === "agy" ||
      activeSession.terminalState?.agent === "agy")
      ? (activeSession.threadId ?? activeSession.lastThreadId ?? null)
      : null;
  const agySessionMetricsQuery = useQuery({
    queryKey: [
      "connection",
      scope,
      "terminal",
      "agy-session-metrics",
      activeSession?.terminalSessionId ?? "",
      activePanelId ?? "",
      activeAgyThreadId ?? "",
    ],
    queryFn: ({ signal }) =>
      getTerminalConversation(
        apiBase,
        token,
        activeSession!.terminalSessionId,
        { panelId: activePanelId, expectedThreadId: activeAgyThreadId ?? undefined },
        signal,
      ),
    enabled: Boolean(activeSession?.terminalSessionId && activeAgyThreadId && token),
    staleTime: 15_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
  return agySessionMetricsQuery.data?.sessionMetrics ?? null;
}
