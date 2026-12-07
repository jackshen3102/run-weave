import { useEffect, useMemo, useRef } from "react";
import { useMemoizedFn } from "ahooks";
import { QUALITY_PERF_LIMITS } from "@runweave/shared/quality-workflow";
import type { TerminalProjectListItem } from "@runweave/shared/terminal/project";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import { recordPerfTelemetry } from "../../../features/diagnostic-logs/quality-uploader";
import type { ConnectionConfig } from "../../../features/connection/types";
import { useShallow } from "zustand/react/shallow";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import {
  EMPTY_TERMINAL_SESSIONS,
  updateTerminalSessions,
  useTerminalProjectsQuery,
  useTerminalSessionsQuery,
  useTerminalWorkspaceQueryClient,
} from "../../../features/terminal/queries/workspace";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import type { ClientMode } from "../../../features/client-mode";
import {
  listTerminalPanels,
  resizeTerminalPanel,
  updateTerminalSession,
} from "../../../services/terminal/index";
import { HttpError } from "../../../services/http";
import { TerminalWorkspaceHeader } from "./header";
import { TerminalSessionTabStrip } from "../session/session-tab-strip";
import { TerminalWorkspaceStage } from "./stage";
import { TerminalWorkspaceOverlays } from "./overlays";
import { TerminalWorktreeRail } from "./worktree-rail";

interface WorkspaceConnectionNavigation {
  connections?: ConnectionConfig[];
  activeConnectionId?: string | null;
  connectionName?: string;
  onSelect?: (connectionId: string) => void;
  onOpenManager?: () => void;
}

interface WorkspaceProjectCommands {
  onSelect: (projectId: string) => void;
  onSelectContext: (projectId: string) => void;
  onCloseDialog: () => void;
  onSubmitDialog: (name: string, projectPath: string, mainBranch: string) => Promise<void>;
  onConfirmDelete: () => void;
  onReorder: (fromIndex: number, toIndex: number) => void;
}

interface WorkspaceSessionCommands {
  onSelect: (terminalSessionId: string) => void;
  onRequestCreate: () => void;
  onRequestClose: (terminalSessionId: string) => void;
  onSubmitAlias: (terminalSessionId: string, alias: string) => Promise<void>;
  onMove: (terminalSessionId: string, projectId: string) => Promise<void>;
  onReorder: (orderedIds: string[]) => void;
}

interface TerminalWorkspaceShellProps {
  clientMode: ClientMode;
  className?: string;
  connection: WorkspaceConnectionNavigation;
  projects: WorkspaceProjectCommands;
  sessions: WorkspaceSessionCommands;
}

export function TerminalWorkspaceShell({
  clientMode,
  className,
  connection,
  projects: projectCommands,
  sessions: sessionCommands,
}: TerminalWorkspaceShellProps) {
  const { apiBase, onAuthExpired, token } = useTerminalRuntime();
  const {
    activeConnectionId,
    connectionName,
    connections,
    onOpenManager: onOpenConnectionManager,
    onSelect: onSelectConnection,
  } = connection;
  const {
    onCloseDialog: onCloseProjectDialog,
    onConfirmDelete: onConfirmDeleteProject,
    onReorder: onReorderProjects,
    onSelect: onSelectProject,
    onSelectContext,
    onSubmitDialog: onSubmitProjectDialog,
  } = projectCommands;
  const {
    onReorder: onReorderSessions,
    onRequestClose: onRequestCloseSession,
    onRequestCreate: onRequestCreateSession,
    onSelect: onSelectSession,
    onSubmitAlias: onSubmitSessionAlias,
  } = sessionCommands;
  const isMobileMonitor = clientMode === "mobile";
  const projectsQuery = useTerminalProjectsQuery();
  const sessionsQuery = useTerminalSessionsQuery();
  const sessions = sessionsQuery.data ?? EMPTY_TERMINAL_SESSIONS;
  const { queryClient, scope } = useTerminalWorkspaceQueryClient();
  const { activeProjectId, activeParentProjectId } = useTerminalWorkspaceStore(
    useShallow((state) => ({
      activeProjectId: state.activeProjectId,
      activeParentProjectId: state.activeParentProjectId,
    })),
  );
  const {
    activeSessionId,
    mutationLoading,
    setRequestError,
    setPanelWorkspaceBySessionId,
    setActivePanelIdBySessionId,
    setProjectDialogMode,
    setProjectDialogError,
    setProjectPendingDeletion,
    openSessionAlias,
  } = useTerminalWorkspaceStore(
    useShallow((state) => ({
      activeSessionId: state.activeSessionId,
      mutationLoading: state.loading,
      setRequestError: state.setRequestError,
      setPanelWorkspaceBySessionId: state.setPanelWorkspaceBySessionId,
      setActivePanelIdBySessionId: state.setActivePanelIdBySessionId,
      setProjectDialogMode: state.setProjectDialogMode,
      setProjectDialogError: state.setProjectDialogError,
      setProjectPendingDeletion: state.setProjectPendingDeletion,
      openSessionAlias: state.openSessionAlias,
    })),
  );
  const loading =
    mutationLoading || projectsQuery.isPending || sessionsQuery.isPending;
  const visibleSessions = useMemo(() => {
    if (!activeProjectId) {
      return [];
    }
    return sessions.filter((session) => session.projectId === activeProjectId);
  }, [activeProjectId, sessions]);
  const activeSession = activeSessionId
    ? (visibleSessions.find(
        (session) => session.terminalSessionId === activeSessionId,
      ) ?? null)
    : null;
  const panelSplitEnabled = activeSession?.panelSplitEnabled ?? false;
  const activePanelWorkspace = useTerminalWorkspaceStore((state) =>
    activeSession ? state.panelWorkspaceBySessionId[activeSession.terminalSessionId] : undefined,
  );
  const panelCount = activePanelWorkspace?.panels.length ?? activeSession?.panelCount ?? 1;
  const hasMultiplePanels = panelCount > 1;
  const missingPaneGeometry = !activePanelWorkspace || activePanelWorkspace.panels.some((panel) => !panel.geometry);
  const requestCreateProject = useMemoizedFn(() => {
    setProjectDialogError(null);
    setProjectDialogMode("create");
  });
  const requestEditProject = useMemoizedFn((projectId?: string) => {
    if (projectId) {
      onSelectProject(projectId);
    }
    setProjectDialogError(null);
    setProjectDialogMode("edit");
  });
  const requestDeleteProject = useMemoizedFn(
    (project: TerminalProjectListItem) => {
      setProjectPendingDeletion(project);
    },
  );
  const selectProjectFromTabBar = useMemoizedFn(onSelectProject);
  const reorderProjectsFromTabBar = useMemoizedFn(onReorderProjects);
  const setPanelSplitEnabled = useMemoizedFn(
    async (
      terminalSessionId: string,
      enabled: boolean,
    ): Promise<TerminalSessionListItem | null> => {
      try {
        const updatedSession = await updateTerminalSession(
          apiBase,
          token,
          terminalSessionId,
          { panelSplitEnabled: enabled },
        );
        setRequestError(null);
        updateTerminalSessions(queryClient, scope, (currentSessions) =>
          currentSessions.map((session) =>
            session.terminalSessionId === terminalSessionId
              ? updatedSession
              : session,
          ),
        );
        return updatedSession;
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) {
          onAuthExpired?.();
          return null;
        }
        setRequestError(String(error));
        return null;
      }
    },
  );
  const setSessionDone = useMemoizedFn(
    async (
      terminalSessionId: string,
      done: boolean,
    ): Promise<TerminalSessionListItem | null> => {
      try {
        const updatedSession = await updateTerminalSession(
          apiBase,
          token,
          terminalSessionId,
          { done },
        );
        setRequestError(null);
        updateTerminalSessions(queryClient, scope, (currentSessions) =>
          currentSessions.map((session) =>
            session.terminalSessionId === terminalSessionId
              ? updatedSession
              : session,
          ),
        );
        if (done) {
          useTerminalWorkspaceStore
            .getState()
            .setCompletionMarkers((current) => {
              if (!(terminalSessionId in current)) return current;
              const next = { ...current };
              delete next[terminalSessionId];
              return next;
            });
        }
        return updatedSession;
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) {
          onAuthExpired?.();
          return null;
        }
        setRequestError(String(error));
        return null;
      }
    },
  );
  const resizePanel = useMemoizedFn(
    async (
      terminalSessionId: string,
      panelId: string,
      direction: "left" | "right" | "up" | "down",
      cells: number,
    ): Promise<void> => {
      try {
        const workspace = await resizeTerminalPanel(
          apiBase,
          token,
          terminalSessionId,
          panelId,
          { direction, cells },
        );
        setRequestError(null);
        setPanelWorkspaceBySessionId((current) => ({
          ...current,
          [workspace.terminalSessionId]: workspace,
        }));
        setActivePanelIdBySessionId((current) => ({
          ...current,
          [workspace.terminalSessionId]: workspace.activePanelId,
        }));
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) {
          onAuthExpired?.();
          return;
        }
        setRequestError(String(error));
      }
    },
  );
  const refreshPanelWorkspace = useMemoizedFn(
    async (terminalSessionId: string): Promise<void> => {
      // Let the backend apply the tmux window refit that the WS resize just
      // triggered before we read back pane geometry, otherwise the handles
      // reposition against the pre-resize columns.
      await new Promise((resolve) => setTimeout(resolve, 150));
      try {
        const workspace = await listTerminalPanels(
          apiBase,
          token,
          terminalSessionId,
        );
        setPanelWorkspaceBySessionId((current) => ({
          ...current,
          [workspace.terminalSessionId]: workspace,
        }));
      } catch {
        // Geometry refresh is best-effort; a stale handle simply repositions on
        // the next successful fetch.
      }
    },
  );
  useEffect(() => {
    if (
      !activeSession?.terminalSessionId ||
      isMobileMonitor ||
      !(panelSplitEnabled || hasMultiplePanels) ||
      !missingPaneGeometry
    ) {
      return;
    }
    let cancelled = false;
    void listTerminalPanels(apiBase, token, activeSession.terminalSessionId)
      .then((workspace) => {
        if (cancelled) {
          return;
        }
        setPanelWorkspaceBySessionId((current) => ({
          ...current,
          [workspace.terminalSessionId]: workspace,
        }));
        setActivePanelIdBySessionId((current) => ({
          ...current,
          [workspace.terminalSessionId]: workspace.activePanelId,
        }));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [
    activeSession?.terminalSessionId,
    panelCount,
    missingPaneGeometry,
    apiBase,
    isMobileMonitor,
    hasMultiplePanels,
    panelSplitEnabled,
    setActivePanelIdBySessionId,
    setPanelWorkspaceBySessionId,
    token,
  ]);
  const activeJankSessionRef = useRef<string | undefined>(activeSession?.terminalSessionId);
  activeJankSessionRef.current = activeSession?.terminalSessionId;
  useEffect(() => {
    if (typeof PerformanceObserver === "undefined") return;
    let countInWindow = 0;
    let maxLongTaskMs = 0;
    const flushJankWindow = () => {
      if (countInWindow < 1 || maxLongTaskMs < QUALITY_PERF_LIMITS.minJankDurationMs) {
        countInWindow = 0;
        maxLongTaskMs = 0;
        return;
      }
      const maxMs = Math.round(maxLongTaskMs);
      const count = countInWindow;
      countInWindow = 0;
      maxLongTaskMs = 0;
      recordPerfTelemetry(apiBase, {
        kind: "terminal_render_jank",
        terminalSessionId: activeJankSessionRef.current,
        maxLongTaskMs: maxMs,
        countInWindow: count,
      });
    };
    let observer: PerformanceObserver | null = null;
    try {
      observer = new PerformanceObserver((list) => {
        if (document.visibilityState !== "visible") return;
        for (const entry of list.getEntries()) {
          if (entry.duration >= QUALITY_PERF_LIMITS.minJankDurationMs) {
            countInWindow += 1;
            if (entry.duration > maxLongTaskMs) maxLongTaskMs = entry.duration;
          }
        }
      });
      observer.observe({ type: "longtask" });
    } catch {
      return;
    }
    const timer = window.setInterval(flushJankWindow, 60_000);
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flushJankWindow();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      observer?.disconnect();
    };
  }, [apiBase]);

  return (
    <section
      className={[
        "flex h-full min-h-0 flex-col overflow-hidden bg-slate-950 text-slate-100",
        "dark",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <TerminalWorkspaceHeader
        loading={loading}
        isMobileMonitor={isMobileMonitor}
        onCreateSession={onRequestCreateSession}
        connection={{
          activeConnectionId,
          connectionName,
          connections,
          onOpenManager: onOpenConnectionManager,
          onSelect: onSelectConnection,
        }}
        projects={{
          onReorderProjects: reorderProjectsFromTabBar,
          onSelectProject: selectProjectFromTabBar,
          requestCreateProject,
          requestDeleteProject,
          requestEditProject,
        }}
      />
      <div className="flex min-h-0 flex-1">
        {!isMobileMonitor ? (
          <TerminalWorktreeRail
            parentProjectId={activeParentProjectId}
            onSelectContext={onSelectContext}
          />
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col">
          <TerminalSessionTabStrip
            visibleSessions={visibleSessions}
            isMobileMonitor={isMobileMonitor}
            loading={loading}
            onReorderSessions={onReorderSessions}
            onSelectSession={onSelectSession}
            onRequestCloseSession={onRequestCloseSession}
            onRequestEditAlias={(session) =>
              openSessionAlias(session.terminalSessionId)
            }
            onPanelSplitEnabledChange={(terminalSessionId, enabled) => {
              void setPanelSplitEnabled(terminalSessionId, enabled);
            }}
            onToggleSessionDone={(terminalSessionId, done) => {
              void setSessionDone(terminalSessionId, done);
            }}
            onRequestCreateSession={onRequestCreateSession}
            onMoveSession={sessionCommands.onMove}
          />
          <TerminalWorkspaceStage
            clientMode={clientMode}
            loading={loading}
            onCreateSession={onRequestCreateSession}
            onEditProject={() => requestEditProject()}
            panels={{
          onPanelWorkspaceChange: (workspace) => {
            setPanelWorkspaceBySessionId((current) => ({
              ...current,
              [workspace.terminalSessionId]: workspace,
            }));
            setActivePanelIdBySessionId((current) => ({
              ...current,
              [workspace.terminalSessionId]: workspace.activePanelId,
            }));
          },
          onRefreshPanelWorkspace: (terminalSessionId) =>
            void refreshPanelWorkspace(terminalSessionId),
          onResizePanel: (terminalSessionId, panelId, direction, cells) => {
            void resizePanel(terminalSessionId, panelId, direction, cells);
          },
            }}
          />
        </div>
      </div>
      <TerminalWorkspaceOverlays
        isMobileMonitor={isMobileMonitor}
        onCloseProjectDialog={onCloseProjectDialog}
        onSubmitProjectDialog={onSubmitProjectDialog}
        onConfirmDeleteProject={onConfirmDeleteProject}
        onSubmitSessionAlias={onSubmitSessionAlias}
      />
    </section>
  );
}
