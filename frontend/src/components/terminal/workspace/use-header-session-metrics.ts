import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useMemoizedFn } from "ahooks";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { formatTerminalSessionName } from "../../../features/terminal/state/session-name";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import { getTerminalConversation } from "../../../services/terminal/conversation";

const RUNNING_REFETCH_INTERVAL_MS = 10_000;
const MANUAL_REFRESH_MIN_GAP_MS = 2_000;

export function useHeaderSessionMetrics(
  session: TerminalSessionListItem | null,
  panelId: string | null | undefined,
  isMobileMonitor: boolean,
) {
  const { apiBase, token, scope } = useTerminalRuntime();
  const panel = useTerminalWorkspaceStore((state) =>
    session && panelId
      ? state.panelWorkspaceBySessionId[session.terminalSessionId]?.panels.find(
          (item) => item.panelId === panelId,
        )
      : undefined,
  );
  const owner = panel ?? ((session?.panelCount ?? 0) <= 1 ? session : null);
  const managedCodexThreadId =
    panel?.codexContext && !panel.codexContext.closed
      ? (panel.codexContext.displayedThreadId ?? undefined)
      : undefined;
  const threadId =
    managedCodexThreadId ?? owner?.threadId ?? owner?.lastThreadId;
  const provider = managedCodexThreadId
    ? "codex"
    : owner?.threadId
      ? (owner.threadProvider ?? "codex")
      : owner?.lastThreadProvider;
  const terminalState = owner?.terminalState?.state;
  const agent = owner?.terminalState?.agent;
  const lastThreadUpdatedAt = owner?.lastThreadUpdatedAt;
  const enabled = Boolean(
    !isMobileMonitor &&
      token &&
      session &&
      threadId &&
      (provider === "codex" || provider === "agy") &&
      (!agent || agent === provider),
  );
  const isRunning =
    terminalState === "agent_running" ||
    (provider === "codex" && panel?.codexContext?.displayedRunning === true);
  const query = useQuery({
    queryKey: [
      "connection",
      scope,
      "terminal",
      "session-metrics",
      session?.terminalSessionId,
      panelId,
      provider,
      threadId,
    ],
    queryFn: async ({ signal }) => {
      const conversation = await getTerminalConversation(
        apiBase,
        token,
        session!.terminalSessionId,
        { panelId, expectedThreadId: threadId, metricsOnly: true },
        signal,
      );
      return conversation.target?.provider === provider
        ? (conversation.sessionMetrics ?? null)
        : null;
    },
    enabled,
    staleTime: 15_000,
    refetchInterval: isRunning ? RUNNING_REFETCH_INTERVAL_MS : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: false,
  });

  const triggerRefetch = useMemoizedFn(() => {
    void query.refetch();
  });

  const lastSignalRef = useRef<{
    identity: string;
    running: boolean;
    updatedAt?: string;
  } | null>(null);
  const identity = `${scope}:${session?.terminalSessionId ?? ""}:${panelId ?? ""}:${provider ?? ""}:${threadId ?? ""}`;
  useEffect(() => {
    if (!enabled) {
      lastSignalRef.current = null;
      return;
    }
    const previous = lastSignalRef.current;
    lastSignalRef.current = {
      identity,
      running: isRunning,
      updatedAt: lastThreadUpdatedAt,
    };
    if (!previous || previous.identity !== identity) return;
    const turnSettled = previous.running && !isRunning;
    const threadUpdated =
      Boolean(lastThreadUpdatedAt) &&
      lastThreadUpdatedAt !== previous.updatedAt;
    if (turnSettled || threadUpdated) {
      triggerRefetch();
    }
  }, [enabled, identity, isRunning, lastThreadUpdatedAt, triggerRefetch]);

  const refresh = useMemoizedFn(() => {
    if (!enabled || query.isFetching) return;
    if (
      query.dataUpdatedAt > 0 &&
      Date.now() - query.dataUpdatedAt < MANUAL_REFRESH_MIN_GAP_MS
    ) {
      return;
    }
    void query.refetch();
  });

  const targetLabel =
    panel?.alias?.trim() || (session ? formatTerminalSessionName(session) : null);

  return {
    metrics: enabled && !query.isError ? query.data : null,
    provider,
    threadId: enabled ? threadId ?? null : null,
    targetLabel,
    refresh,
  };
}
