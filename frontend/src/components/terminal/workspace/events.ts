import { useDebounceFn, useMemoizedFn } from "ahooks";
import { useEffect, useMemo, useRef } from "react";
import type { RuntimeStatusItem } from "@runweave/shared/runtime-status";
import type { TerminalEventEnvelope } from "@runweave/shared/terminal/events";
import type { TerminalProgramStatus } from "@runweave/shared/terminal/program-status";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import type { TerminalState } from "@runweave/shared/terminal/state";
import { resolveTerminalParentProjectId } from "@runweave/shared/terminal/project-context";
import { createTerminalBellPlayer } from "../../../features/terminal/feedback/bell";
import { useShallow } from "zustand/react/shallow";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import { useTerminalEventsConnection } from "../../../features/terminal/connection/use-events";
import { terminalQueryKeys } from "../../../features/terminal/queries/keys";
import { useRuntimeStatusItem } from "../../../features/runtime-status/use-runtime-status";
import {
  EMPTY_TERMINAL_SESSIONS,
  updateTerminalSessions,
  useTerminalSessionsQuery,
  useTerminalWorkspaceQueryClient,
} from "../../../features/terminal/queries/workspace";

const BELL_MARKER_DURATION_MS = 2_000;
const TERMINAL_LIST_REFRESH_DEBOUNCE_MS = 50;
const TERMINAL_TASKS_REFRESH_DEBOUNCE_MS = 100;

function hookProgramStatusFromTerminalState(
  terminalState: TerminalState,
): TerminalProgramStatus | undefined {
  if (terminalState.state === "shell_idle") {
    return undefined;
  }
  const state =
    terminalState.state === "agent_running"
      ? "working"
      : terminalState.state === "agent_starting"
        ? "starting"
        : "idle";
  return { state, source: "hook" };
}

interface UseTerminalWorkspaceEventsArgs {
  apiBase: string;
  token: string;
  onAuthExpired?: () => void;
  loadSessions: () => Promise<void>;
}

function isTerminalListInvalidationEvent(
  event: TerminalEventEnvelope,
): boolean {
  return (
    event.kind === "completion_acknowledged" ||
    event.kind === "project_created" ||
    event.kind === "project_deleted" ||
    event.kind === "terminal_session_created" ||
    event.kind === "terminal_session_moved" ||
    event.kind === "terminal_session_deleted"
  );
}

function getLatestCreatedSessionEvent(
  events: TerminalEventEnvelope[],
): Extract<TerminalEventEnvelope, { kind: "terminal_session_created" }> | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.kind === "terminal_session_created") {
      return event;
    }
  }
  return null;
}

export function useTerminalWorkspaceEvents({
  apiBase,
  token,
  onAuthExpired,
  loadSessions,
}: UseTerminalWorkspaceEventsArgs) {
  const sessions = useTerminalSessionsQuery().data ?? EMPTY_TERMINAL_SESSIONS;
  const { queryClient, scope } = useTerminalWorkspaceQueryClient();
  const {
    setTerminalStateBySessionId,
    setPanelWorkspaceBySessionId,
    setActivePanelIdBySessionId,
    setCompletionMarkers,
    selectProjectContext,
    setBellMarkers,
  } = useTerminalWorkspaceStore(
    useShallow((state) => ({
      setTerminalStateBySessionId: state.setTerminalStateBySessionId,
      setPanelWorkspaceBySessionId: state.setPanelWorkspaceBySessionId,
      setActivePanelIdBySessionId: state.setActivePanelIdBySessionId,
      setCompletionMarkers: state.setCompletionMarkers,
      selectProjectContext: state.selectProjectContext,
      setBellMarkers: state.setBellMarkers,
    })),
  );
  const terminalEventCursorRef = useRef<string | null>(null);
  const pendingCreatedSessionRef = useRef<Extract<
    TerminalEventEnvelope,
    { kind: "terminal_session_created" }
  > | null>(null);
  const pendingActivationRef = useRef(false);
  const completionBellPlayerRef = useRef<ReturnType<
    typeof createTerminalBellPlayer
  > | null>(null);
  const bellMarkerTimersRef = useRef(new Map<string, number>());

  const resetTerminalEventCursor = useMemoizedFn(() => {
    terminalEventCursorRef.current = null;
  });

  const {
    run: scheduleTerminalListRefresh,
    cancel: cancelTerminalListRefresh,
  } = useDebounceFn(
    () => {
      const latestCreatedSession = pendingCreatedSessionRef.current;
      const activate = pendingActivationRef.current;
      pendingCreatedSessionRef.current = null;
      pendingActivationRef.current = false;
      void loadSessions().then(() => {
        if (
          !latestCreatedSession ||
          (!activate && useTerminalWorkspaceStore.getState().activeSessionId)
        ) {
          return;
        }
        if (activate && !queryClient.getQueryData<TerminalSessionListItem[]>(terminalQueryKeys.sessions(scope))
          ?.some(session => session.terminalSessionId === latestCreatedSession.terminalSessionId)) return;
        selectProjectContext(
          resolveTerminalParentProjectId(latestCreatedSession.projectId),
          latestCreatedSession.projectId,
          latestCreatedSession.terminalSessionId,
        );
      }, () => {
        // Query state reports refresh failures; do not navigate using stale session data.
      });
    },
    { wait: TERMINAL_LIST_REFRESH_DEBOUNCE_MS },
  );

  const {
    run: scheduleTerminalTasksRefresh,
    cancel: cancelTerminalTasksRefresh,
  } = useDebounceFn(
    () => {
      void queryClient.invalidateQueries({
        queryKey: terminalQueryKeys.tasks(scope),
      });
    },
    { wait: TERMINAL_TASKS_REFRESH_DEBOUNCE_MS },
  );

  useEffect(
    () => () => {
      cancelTerminalListRefresh();
      cancelTerminalTasksRefresh();
      for (const timerId of bellMarkerTimersRef.current.values()) {
        window.clearTimeout(timerId);
      }
      bellMarkerTimersRef.current.clear();
    },
    [cancelTerminalListRefresh, cancelTerminalTasksRefresh],
  );

  const applyTerminalEvents = useMemoizedFn(
    (events: TerminalEventEnvelope[], delivery: "catchup" | "live"): void => {
      const latestEvent = events[events.length - 1];
      if (latestEvent) {
        terminalEventCursorRef.current = latestEvent.id;
      }

      const stateEvents = events.filter(
        (event) => event.kind === "terminal_state_changed",
      );
      if (stateEvents.length > 0) {
        const latestStateBySessionId = new Map<string, TerminalState>();
        for (const event of stateEvents) {
          if (event.kind === "terminal_state_changed") {
            latestStateBySessionId.set(
              event.terminalSessionId,
              event.payload.next,
            );
          }
        }
        setTerminalStateBySessionId((current) => {
          let changed = false;
          const next = { ...current };
          for (const [
            terminalSessionId,
            terminalState,
          ] of latestStateBySessionId) {
            const currentState = next[terminalSessionId];
            if (
              currentState?.state === terminalState.state &&
              currentState.agent === terminalState.agent
            ) {
              continue;
            }
            next[terminalSessionId] = terminalState;
            changed = true;
          }
          return changed ? next : current;
        });
        updateTerminalSessions(queryClient, scope, (currentSessions) => {
          let changed = false;
          const nextSessions = currentSessions.map((session) => {
            const nextState = latestStateBySessionId.get(
              session.terminalSessionId,
            );
            if (!nextState) {
              return session;
            }
            const nextProgramStatus =
              session.programStatus?.source === "osc"
                ? session.programStatus
                : session.status === "running"
                  ? hookProgramStatusFromTerminalState(nextState)
                  : undefined;
            const stateSame =
              session.terminalState?.state === nextState.state &&
              session.terminalState?.agent === nextState.agent;
            const programStatusSame =
              session.programStatus?.state === nextProgramStatus?.state &&
              session.programStatus?.source === nextProgramStatus?.source;
            if (stateSame && programStatusSame) {
              return session;
            }
            changed = true;
            const updated: TerminalSessionListItem = {
              ...session,
              terminalState: nextState,
            };
            if (nextProgramStatus) {
              updated.programStatus = nextProgramStatus;
            } else {
              delete updated.programStatus;
            }
            return updated;
          });
          return changed ? nextSessions : currentSessions;
        });
        // A session going back to agent_running means the user re-engaged that
        // terminal (e.g. submitted a new prompt), so retire its pending
        // "completion" green dot immediately. The backend also acknowledges the
        // completion on UserPromptSubmit; this clears the local marker without
        // waiting for a session list refresh.
        const rerunSessionIds = stateEvents
          .filter(
            (event) =>
              event.kind === "terminal_state_changed" &&
              event.payload.next.state === "agent_running",
          )
          .map((event) => event.terminalSessionId);
        if (rerunSessionIds.length > 0) {
          setCompletionMarkers((current) => {
            let changed = false;
            const next = { ...current };
            for (const terminalSessionId of rerunSessionIds) {
              if (next[terminalSessionId] !== undefined) {
                delete next[terminalSessionId];
                changed = true;
              }
            }
            return changed ? next : current;
          });
        }
      }

      const panelEvents = events.filter(
        (event) =>
          event.kind === "terminal_panel_created" ||
          event.kind === "terminal_panel_updated" ||
          event.kind === "terminal_panel_deleted" ||
          event.kind === "terminal_panel_focused" ||
          event.kind === "terminal_panel_input_sent",
      );
      if (panelEvents.length > 0) {
        setPanelWorkspaceBySessionId((current) => {
          let changed = false;
          const next = { ...current };
          for (const event of panelEvents) {
            const workspace = event.payload.workspace;
            const previous = next[event.terminalSessionId];
            const samePanels = previous?.panels.length === workspace.panels.length &&
              workspace.panels.every((panel) => previous.panels.some((item) => item.panelId === panel.panelId));
            // Focus events carry no tmux geometry. Retain the last measured layout
            // only while panel membership is unchanged; structural changes refetch it.
            const updated = samePanels ? {
              ...workspace,
              panels: workspace.panels.map((panel) => ({
                ...panel,
                geometry: panel.geometry ?? previous.panels.find((item) => item.panelId === panel.panelId)?.geometry,
              })),
            } : workspace;
            // Membership can stay fixed while the native displayed thread or
            // input revision changes. Consumers must receive that metadata too.
            if (JSON.stringify(previous) === JSON.stringify(updated)) continue;
            next[event.terminalSessionId] = updated;
            changed = true;
          }
          return changed ? next : current;
        });
        setActivePanelIdBySessionId((current) => {
          let changed = false;
          const next = { ...current };
          for (const event of panelEvents) {
            const activePanelId = event.payload.workspace.activePanelId;
            if (next[event.terminalSessionId] === activePanelId) {
              continue;
            }
            next[event.terminalSessionId] = activePanelId;
            changed = true;
          }
          return changed ? next : current;
        });
      }

      const metadataBySessionId = new Map<
        string,
        { cwd: string; activeCommand: string | null }
      >();
      for (const event of events) {
        if (event.kind === "terminal_session_metadata_changed") {
          metadataBySessionId.set(event.terminalSessionId, event.payload.next);
        }
      }
      if (metadataBySessionId.size > 0) {
        updateTerminalSessions(queryClient, scope, (currentSessions) => {
          let changed = false;
          const nextSessions = currentSessions.map((session) => {
            const metadata = metadataBySessionId.get(session.terminalSessionId);
            if (
              !metadata ||
              (session.cwd === metadata.cwd &&
                session.activeCommand === metadata.activeCommand)
            ) {
              return session;
            }
            changed = true;
            return {
              ...session,
              cwd: metadata.cwd,
              activeCommand: metadata.activeCommand,
            };
          });
          return changed ? nextSessions : currentSessions;
        });
      }

      const doneBySessionId = new Map<string, string | null>();
      for (const event of events) {
        if (event.kind === "terminal_session_done_changed") {
          doneBySessionId.set(event.terminalSessionId, event.payload.doneAt);
        }
      }
      if (doneBySessionId.size > 0) {
        updateTerminalSessions(queryClient, scope, (currentSessions) => {
          let changed = false;
          const nextSessions = currentSessions.map((session) => {
            if (!doneBySessionId.has(session.terminalSessionId)) {
              return session;
            }
            const nextDoneAt =
              doneBySessionId.get(session.terminalSessionId) ?? null;
            if ((session.doneAt ?? null) === nextDoneAt) {
              return session;
            }
            changed = true;
            return {
              ...session,
              doneAt: nextDoneAt,
            };
          });
          return changed ? nextSessions : currentSessions;
        });
      }

      if (
        events.some(
          (event) =>
            event.kind === "terminal_task_changed" ||
            event.kind === "terminal_session_deleted",
        )
      ) {
        scheduleTerminalTasksRefresh();
      }

      if (
        events.some(isTerminalListInvalidationEvent) ||
        events.some(
          (event) =>
            event.kind === "terminal_task_changed" &&
            event.payload.reason === "detached",
        )
      ) {
        const latestCreatedSession = getLatestCreatedSessionEvent(events);
        if (latestCreatedSession) {
          pendingCreatedSessionRef.current = latestCreatedSession;
          pendingActivationRef.current = delivery === "live" && latestCreatedSession.payload.activate === true;
        }
        scheduleTerminalListRefresh();
      }

      const knownSessionIds = new Set(
        sessions.map((session) => session.terminalSessionId),
      );
      if (delivery === "live") {
        const activeSessionId =
          useTerminalWorkspaceStore.getState().activeSessionId;
        const bellSessionIds = new Set(
          events
            .filter((event) => event.kind === "terminal_bell")
            .map((event) => event.terminalSessionId)
            .filter(
              (terminalSessionId) =>
                terminalSessionId !== activeSessionId &&
                knownSessionIds.has(terminalSessionId),
            ),
        );
        if (bellSessionIds.size > 0) {
          setBellMarkers((current) => {
            let changed = false;
            const next = { ...current };
            for (const terminalSessionId of bellSessionIds) {
              if (!next[terminalSessionId]) {
                next[terminalSessionId] = true;
                changed = true;
              }
            }
            return changed ? next : current;
          });
          for (const terminalSessionId of bellSessionIds) {
            const existingTimer = bellMarkerTimersRef.current.get(terminalSessionId);
            if (existingTimer !== undefined) {
              window.clearTimeout(existingTimer);
            }
            const timerId = window.setTimeout(() => {
              bellMarkerTimersRef.current.delete(terminalSessionId);
              setBellMarkers((current) => {
                if (!current[terminalSessionId]) {
                  return current;
                }
                const next = { ...current };
                delete next[terminalSessionId];
                return next;
              });
            }, BELL_MARKER_DURATION_MS);
            bellMarkerTimersRef.current.set(terminalSessionId, timerId);
          }
        }
      }
      const acknowledgements = events.filter((event) => event.kind === "completion_acknowledged");
      if (acknowledgements.length) {
        setCompletionMarkers((current) => {
          const next = { ...current };
          for (const event of acknowledgements) {
            if ((next[event.terminalSessionId] ?? 0) <= event.payload.acknowledgedCompletionRevision) {
              delete next[event.terminalSessionId];
            }
          }
          return next;
        });
      }
      const markerSessionIds = events
        .filter((event) => event.kind === "completion")
        .filter((event) => knownSessionIds.has(event.terminalSessionId))
        .filter((event) => !acknowledgements.some((ack) => ack.terminalSessionId === event.terminalSessionId && ack.payload.acknowledgedCompletionRevision >= event.payload.completionRevision));
      if (markerSessionIds.length === 0) {
        return;
      }

      setCompletionMarkers((current) => {
        let changed = false;
        const next = { ...current };
        for (const event of markerSessionIds) {
          const currentRevision = next[event.terminalSessionId] ?? 0;
          if (event.payload.completionRevision <= currentRevision) {
            continue;
          }
          next[event.terminalSessionId] = event.payload.completionRevision;
          changed = true;
        }
        return changed ? next : current;
      });

      if (delivery === "live" && window.electronAPI?.isElectron === true) {
        completionBellPlayerRef.current ??= createTerminalBellPlayer();
        void completionBellPlayerRef.current.play();
      }
    },
  );

  const getCompletionEventCursor = useMemoizedFn(
    () => terminalEventCursorRef.current,
  );
  const setCompletionEventCursor = useMemoizedFn((cursor: string | null) => {
    terminalEventCursorRef.current = cursor;
  });

  const resyncTerminalWorkspace = useMemoizedFn(() => {
    void loadSessions().catch(() => {
      // Query state keeps the refresh error visible; background work must not reject globally.
    });
    void queryClient.invalidateQueries({
      queryKey: terminalQueryKeys.tasks(scope),
    });
  });

  const terminalEventsConnection = useTerminalEventsConnection({
    apiBase,
    token,
    getCursor: getCompletionEventCursor,
    setCursor: setCompletionEventCursor,
    onAuthExpired,
    onResyncRequired: resyncTerminalWorkspace,
    onTerminalEvents: applyTerminalEvents,
  });
  const runtimeStatusItem = useMemo<RuntimeStatusItem>(() => {
    const observedAt = Date.now();
    const state =
      terminalEventsConnection.connectionStatus === "connected"
        ? "healthy"
        : terminalEventsConnection.failureExpired
          ? "unhealthy"
          : terminalEventsConnection.failureSince === null
            ? "checking"
            : "recovering";
    return {
      id: "frontend.terminal-events.websocket",
      capabilityId: "terminal",
      label: "Terminal events",
      state,
      summary:
        state === "healthy"
          ? "Terminal 事件流已收到服务端 connected"
          : state === "unhealthy"
            ? terminalEventsConnection.error || "Terminal 事件流持续未连接"
            : "等待 Terminal 事件流服务端确认",
      observedAt,
      dependsOn: ["frontend.node.http", "frontend.node.auth"],
      recovery:
        state === "recovering" || state === "unhealthy"
          ? {
              startedAt: terminalEventsConnection.failureSince ?? observedAt,
              attempt: terminalEventsConnection.reconnectAttempt,
              maxAttempts: null,
              nextAttemptAt: null,
              deadlineAt:
                (terminalEventsConnection.failureSince ?? observedAt) + 30_000,
            }
          : null,
      facts: [],
      navigation: null,
    };
  }, [
    terminalEventsConnection.connectionStatus,
    terminalEventsConnection.error,
    terminalEventsConnection.failureExpired,
    terminalEventsConnection.failureSince,
    terminalEventsConnection.reconnectAttempt,
  ]);
  useRuntimeStatusItem(runtimeStatusItem, runtimeStatusItem.id);

  return { resetTerminalEventCursor };
}
