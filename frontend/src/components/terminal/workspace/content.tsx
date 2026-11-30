import { useMemoizedFn } from "ahooks";
import { useEffect, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import type { TerminalState } from "@runweave/shared/terminal/state";
import { resolveTerminalParentProjectId } from "@runweave/shared/terminal/project-context";
import { useTerminalPreviewStore } from "../../../features/terminal/preview/store";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import {
  EMPTY_TERMINAL_PROJECTS,
  EMPTY_TERMINAL_PROJECT_CONTEXTS,
  EMPTY_TERMINAL_SESSIONS,
  useTerminalProjectsQuery,
  useTerminalProjectContextsQuery,
  useTerminalSessionsQuery,
} from "../../../features/terminal/queries/workspace";
import { loadRecentTerminalSelection } from "../../../features/terminal/input/recent-selection";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { resolveCachedTerminalSurfaceIds } from "../../../features/terminal/state/surface-cache";
import {
  applyPendingTerminalNavigation,
  hasValidProjectSessionSelection,
  isCurrentSelection,
  resolvePreferredProjectId,
  resolvePreferredSessionId,
  selectTerminalProjectContext,
  usePersistRecentSelection,
  useSessionMarkerCleanup,
  useSessionSelectionShortcuts,
  useWorkspaceCommandCenterRegistration,
} from "./effects";
import { useTerminalWorkspaceActions } from "./actions";
import { useTerminalWorkspaceEvents } from "./events";
import { TerminalWorkspaceShell } from "./shell";
import { useTerminalCompletionRead } from "./use-terminal-completion-read";
import type { TerminalWorkspaceProps } from "./types";

const SESSION_RETRY_DELAY_MS = 2_000;

export type { TerminalWorkspaceProps } from "./types";

export function TerminalWorkspaceContent({
  apiBase,
  token,
  clientMode = "desktop",
  connection,
  initialTerminalSessionId,
  onActiveSessionChange,
  onNoSessionAvailable,
  onAuthExpired,
  className,
}: TerminalWorkspaceProps) {
  const {
    activeConnectionId,
    connectionName,
    connections,
    onOpenConnectionManager,
    onSelectConnection,
  } = connection ?? {};
  const { scope } = useTerminalRuntime();
  const projectsQuery = useTerminalProjectsQuery();
  const sessionsQuery = useTerminalSessionsQuery();
  const projects = projectsQuery.data ?? EMPTY_TERMINAL_PROJECTS;
  const sessions = sessionsQuery.data ?? EMPTY_TERMINAL_SESSIONS;
  const hasLoadedSessions = projectsQuery.isFetched && sessionsQuery.isFetched;
  const {
    activeParentProjectId,
    activeProjectId,
    activeSessionId,
    projectDialogMode,
    projectPendingDeletion,
    historyTerminalSessionId,
    setActiveParentProjectId,
    selectProjectContext,
    setActiveSessionId,
    setTerminalStateBySessionId,
    setCompletionMarkers,
    setBellMarkers,
    setCachedSurfaceSessionIds,
    setHistoryDrawerOpen,
    setHistoryTerminalSessionId,
    setHistoryTerminalPanelId,
    selectActiveSession,
    resetWorkspaceForConnection,
    reconcileProjectNavigationHistory,
    recordProjectNavigationSelection,
  } = useTerminalWorkspaceStore(
    useShallow((state) => ({
      activeParentProjectId: state.activeParentProjectId,
      activeProjectId: state.activeProjectId,
      activeSessionId: state.activeSessionId,
      projectDialogMode: state.projectDialogMode,
      projectPendingDeletion: state.projectPendingDeletion,
      historyTerminalSessionId: state.historyTerminalSessionId,
      setActiveParentProjectId: state.setActiveParentProjectId,
      selectProjectContext: state.selectProjectContext,
      setActiveSessionId: state.setActiveSessionId,
      setTerminalStateBySessionId: state.setTerminalStateBySessionId,
      setCompletionMarkers: state.setCompletionMarkers,
      setBellMarkers: state.setBellMarkers,
      setCachedSurfaceSessionIds: state.setCachedSurfaceSessionIds,
      setHistoryDrawerOpen: state.setHistoryDrawerOpen,
      setHistoryTerminalSessionId: state.setHistoryTerminalSessionId,
      setHistoryTerminalPanelId: state.setHistoryTerminalPanelId,
      selectActiveSession: state.selectActiveSession,
      resetWorkspaceForConnection: state.resetForConnection,
      reconcileProjectNavigationHistory: state.reconcileProjectNavigationHistory,
      recordProjectNavigationSelection: state.recordProjectNavigationSelection,
    })),
  );
  const contextsQuery = useTerminalProjectContextsQuery(activeParentProjectId);
  const contexts =
    contextsQuery.data ?? EMPTY_TERMINAL_PROJECT_CONTEXTS;
  const loading =
    projectsQuery.isPending ||
    sessionsQuery.isPending ||
    Boolean(activeParentProjectId && contextsQuery.isPending);
  const queryError =
    projectsQuery.error ?? sessionsQuery.error ?? contextsQuery.error;
  const requestError = queryError ? String(queryError) : null;
  const initialTerminalSessionIdRef = useRef(initialTerminalSessionId);
  const removeProjectPreview = useTerminalPreviewStore(
    (state) => state.removeProjectPreview,
  );
  const selectActiveProject = useMemoizedFn((projectId: string) => {
    const recentSelection = loadRecentTerminalSelection(scope);
    const storedContextId =
      recentSelection?.contextProjectIdByParentProjectId[projectId];
    const effectiveProjectId =
      storedContextId &&
      resolveTerminalParentProjectId(storedContextId) === projectId
        ? storedContextId
        : projectId;
    const projectSessions = sessions.filter(
      (session) => session.projectId === effectiveProjectId,
    );
    const currentSessionId =
      useTerminalWorkspaceStore.getState().activeSessionId;
    if (
      currentSessionId &&
      projectSessions.some(
        (session) => session.terminalSessionId === currentSessionId,
      )
    ) {
      selectProjectContext(projectId, effectiveProjectId, currentSessionId);
      return;
    }
    const nextSessionId = resolvePreferredSessionId(scope, effectiveProjectId, projectSessions);
    if (!nextSessionId && initialTerminalSessionId) onActiveSessionChange?.(null);
    selectProjectContext(projectId, effectiveProjectId, nextSessionId);
  });
  const selectActiveContext = useMemoizedFn((projectId: string) => {
    if (initialTerminalSessionId && !sessions.some((session) => session.projectId === projectId)) {
      onActiveSessionChange?.(null);
    }
    selectTerminalProjectContext({
      activeParentProjectId,
      projectId,
      sessions,
      scope,
      selectProjectContext,
    });
  });
  const visibleProjects = projects;
  const visibleSessions = useMemo(() => {
    if (!activeProjectId) {
      return [];
    }
    return sessions.filter((session) => session.projectId === activeProjectId);
  }, [activeProjectId, sessions]);
  const sessionIds = useMemo(
    () => sessions.map((session) => session.terminalSessionId),
    [sessions],
  );
  const activeSession = activeSessionId
    ? (visibleSessions.find(
        (session) => session.terminalSessionId === activeSessionId,
      ) ?? null)
    : null;
  const loadSessions = useMemoizedFn(async (): Promise<void> => {
    const [projectsResult, sessionsResult] = await Promise.all([
      projectsQuery.refetch(),
      sessionsQuery.refetch(),
    ]);
    const error = projectsResult.error ?? sessionsResult.error;
    if (error) {
      throw error;
    }
  });
  const { resetTerminalEventCursor } = useTerminalWorkspaceEvents({
    apiBase,
    token,
    onAuthExpired,
    loadSessions,
  });
  useEffect(() => {
    initialTerminalSessionIdRef.current = initialTerminalSessionId;
  }, [initialTerminalSessionId, setActiveSessionId]);
  useEffect(() => {
    resetWorkspaceForConnection(initialTerminalSessionIdRef.current);
    resetTerminalEventCursor();
  }, [resetTerminalEventCursor, resetWorkspaceForConnection, scope]);
  useEffect(() => {
    applyPendingTerminalNavigation(scope, initialTerminalSessionId);
  }, [initialTerminalSessionId, scope]);
  useEffect(() => {
    if (hasLoadedSessions && !projectsQuery.error && !sessionsQuery.error) {
      reconcileProjectNavigationHistory(projects.map((project) => project.projectId), sessions);
    }
  }, [projects, sessions, hasLoadedSessions, projectsQuery.error, sessionsQuery.error, reconcileProjectNavigationHistory]);
  useEffect(() => {
    if (!requestError || loading || projectsQuery.isFetching || sessionsQuery.isFetching) {
      return;
    }
    const retryTimer = window.setTimeout(() => {
      void loadSessions().catch(() => {
        // Query state keeps the refresh error visible; background work must not reject globally.
      });
    }, SESSION_RETRY_DELAY_MS);
    return () => window.clearTimeout(retryTimer);
  }, [
    loadSessions,
    loading,
    requestError,
    projectsQuery.errorUpdatedAt,
    projectsQuery.isFetching,
    sessionsQuery.errorUpdatedAt,
    sessionsQuery.isFetching,
  ]);
  useEffect(() => {
    if (!initialTerminalSessionId) {
      return;
    }
    setActiveSessionId(initialTerminalSessionId);
  }, [initialTerminalSessionId, setActiveSessionId]);
  useEffect(() => {
    if (!isCurrentSelection(activeParentProjectId, activeProjectId, activeSessionId)) return;
    if (visibleProjects.length === 0) {
      return;
    }
    const activeSelectionIsValid = hasValidProjectSessionSelection(
      visibleProjects,
      sessions,
      activeParentProjectId,
      activeProjectId,
      activeSessionId,
    );
    const desiredProjectId = resolvePreferredProjectId(
      scope,
      visibleProjects,
      sessions,
      activeParentProjectId,
      activeSelectionIsValid ? null : initialTerminalSessionId,
    );
    if (desiredProjectId) {
      setActiveParentProjectId(desiredProjectId);
      return;
    }
    selectProjectContext(null, null, null);
  }, [
    activeParentProjectId,
    activeProjectId,
    activeSessionId,
    initialTerminalSessionId,
    scope,
    sessions,
    setActiveParentProjectId,
    selectProjectContext,
    visibleProjects,
  ]);
  useEffect(() => {
    if (!isCurrentSelection(activeParentProjectId, activeProjectId, activeSessionId)) return;
    if (!activeParentProjectId || contextsQuery.isPending) {
      return;
    }
    const recentSelection = loadRecentTerminalSelection(scope);
    const initialSessionProjectId = initialTerminalSessionId
      ? sessions.find(
          (session) => session.terminalSessionId === initialTerminalSessionId,
        )?.projectId
      : null;
    const activeSessionProjectId = activeSessionId
      ? sessions.find(
          (session) => session.terminalSessionId === activeSessionId,
        )?.projectId
      : null;
    const storedContextId =
      recentSelection?.contextProjectIdByParentProjectId[
        activeParentProjectId
      ];
    const isKnownContext = (projectId: string | null | undefined): projectId is string =>
      Boolean(
        projectId &&
          resolveTerminalParentProjectId(projectId) === activeParentProjectId &&
          (projectId === activeParentProjectId ||
            contexts.some((context) => context.projectId === projectId) ||
            sessions.some((session) => session.projectId === projectId)),
      );
    const desiredContextId = [
      activeSessionProjectId,
      activeProjectId,
      initialSessionProjectId,
      storedContextId,
      activeParentProjectId,
    ].find(isKnownContext);
    if (!desiredContextId) {
      return;
    }
    const projectSessions = sessions.filter(
      (session) => session.projectId === desiredContextId,
    );
    const desiredSessionId = resolvePreferredSessionId(
      scope,
      desiredContextId,
      projectSessions,
      activeSessionId ?? initialTerminalSessionId,
    );
    if (
      activeProjectId === desiredContextId &&
      activeSessionId === desiredSessionId
    ) {
      return;
    }
    selectProjectContext(
      activeParentProjectId,
      desiredContextId,
      desiredSessionId,
    );
  }, [
    activeParentProjectId,
    activeProjectId,
    activeSessionId,
    contexts,
    contextsQuery.isPending,
    initialTerminalSessionId,
    scope,
    selectProjectContext,
    sessions,
  ]);
  useEffect(() => {
    if (!isCurrentSelection(activeParentProjectId, activeProjectId, activeSessionId)) return;
    if (visibleSessions.length === 0) {
      if (!hasLoadedSessions) {
        return;
      }
      selectActiveSession(null);
      return;
    }
    if (
      activeSessionId &&
      visibleSessions.some(
        (session) => session.terminalSessionId === activeSessionId,
      )
    ) {
      return;
    }
    selectActiveSession(
      resolvePreferredSessionId(
        scope,
        activeProjectId ?? visibleSessions[0]!.projectId,
        visibleSessions,
        initialTerminalSessionId,
      ),
    );
  }, [
    activeParentProjectId,
    activeProjectId,
    activeSessionId,
    hasLoadedSessions,
    initialTerminalSessionId,
    selectActiveSession,
    scope,
    visibleSessions,
  ]);
  useEffect(() => {
    if (!hasLoadedSessions || requestError) {
      return;
    }
    // An earlier effect can apply an incoming navigation before this render's
    // route notification runs. Do not publish the superseded selection.
    if (
      activeSession?.terminalSessionId &&
      activeSession.terminalSessionId ===
        useTerminalWorkspaceStore.getState().activeSessionId
    ) {
      onActiveSessionChange?.(activeSession.terminalSessionId);
    }
  }, [
    activeSession?.terminalSessionId,
    hasLoadedSessions,
    onActiveSessionChange,
    requestError,
  ]);
  useEffect(() => {
    setCachedSurfaceSessionIds((current) =>
      resolveCachedTerminalSurfaceIds({
        activeSessionId: activeSession?.terminalSessionId ?? null,
        cachedSessionIds: current,
        sessionIds,
      }),
    );
  }, [
    activeSession?.terminalSessionId,
    sessionIds,
    setCachedSurfaceSessionIds,
  ]);
  const activeProjectLoaded = Boolean(
    activeParentProjectId &&
    activeProjectId &&
    projects.some(
      (project) => project.projectId === activeParentProjectId,
    ) &&
    (activeProjectId === activeParentProjectId ||
      contexts.some((context) => context.projectId === activeProjectId)),
  );
  const canPersistRecentSelection =
    hasLoadedSessions &&
    contextsQuery.isFetched &&
    !requestError &&
    activeProjectLoaded &&
    (visibleSessions.length === 0 || activeSession !== null);
  useEffect(() => {
    // Record only the resolved destination. Incoming routes can temporarily pair
    // the new terminal with the previous project while selection effects run.
    if (canPersistRecentSelection &&
        isCurrentSelection(activeParentProjectId, activeProjectId, activeSessionId)) {
      recordProjectNavigationSelection();
    }
  }, [activeParentProjectId, activeProjectId, activeSessionId, canPersistRecentSelection, recordProjectNavigationSelection]);
  useEffect(() => {
    if (initialTerminalSessionId && canPersistRecentSelection && visibleSessions.length === 0) {
      onActiveSessionChange?.(null);
    }
  }, [canPersistRecentSelection, initialTerminalSessionId, onActiveSessionChange, visibleSessions.length]);
  const acknowledgeCompletion = useTerminalCompletionRead({
    apiBase, token, scope, initialTerminalSessionId, activeSession,
    ready: hasLoadedSessions && activeProjectLoaded && !requestError,
    onAuthExpired,
  });
  const handleSelectSessionTab = useMemoizedFn((terminalSessionId: string) => {
    const completionRevision =
      useTerminalWorkspaceStore.getState().completionMarkers[terminalSessionId];
    selectActiveSession(terminalSessionId);
    acknowledgeCompletion(terminalSessionId, completionRevision ?? 0);
  });
  usePersistRecentSelection({
    apiBase: scope,
    activeParentProjectId,
    activeProjectId,
    activeSessionId: activeSession?.terminalSessionId ?? null,
    canPersist: canPersistRecentSelection,
    requestError,
  });
  useSessionSelectionShortcuts({
    enabled: !projectDialogMode && !projectPendingDeletion,
    activeProjectId: activeParentProjectId,
    activeSessionId: activeSession?.terminalSessionId ?? null,
    visibleProjects,
    visibleSessions,
    onSelectProject: selectActiveProject,
    onSelectSession: handleSelectSessionTab,
  });
  useEffect(() => {
    if (!hasLoadedSessions || requestError || sessions.length > 0) {
      return;
    }
    onNoSessionAvailable?.();
  }, [hasLoadedSessions, onNoSessionAvailable, requestError, sessions.length]);
  useEffect(() => {
    setCompletionMarkers((current) => {
      let changed = false;
      const next = { ...current };
      for (const session of sessions) {
        const currentRevision = next[session.terminalSessionId] ?? 0;
        if (
          currentRevision > 0 &&
          currentRevision <= session.acknowledgedCompletionRevision
        ) {
          delete next[session.terminalSessionId];
          changed = true;
        }
        if (
          session.completionRevision <=
            session.acknowledgedCompletionRevision ||
          currentRevision >= session.completionRevision
        ) {
          continue;
        }
        next[session.terminalSessionId] = session.completionRevision;
        changed = true;
      }
      return changed ? next : current;
    });
  }, [sessions, setCompletionMarkers]);
  useEffect(() => {
    if (!activeSession?.terminalSessionId) {
      return;
    }
    setBellMarkers((current) => {
      if (!current[activeSession.terminalSessionId]) {
        return current;
      }
      const next = { ...current };
      delete next[activeSession.terminalSessionId];
      return next;
    });
  }, [activeSession?.terminalSessionId, setBellMarkers]);
  useSessionMarkerCleanup({
    sessions,
    historyTerminalSessionId,
    setCompletionMarkers,
    setBellMarkers,
    setHistoryDrawerOpen,
    setHistoryTerminalSessionId,
    setHistoryTerminalPanelId,
  });
  useEffect(() => {
    setTerminalStateBySessionId((current) => {
      const knownSessionIds = new Set(sessionIds);
      let changed = false;
      const next: Record<string, TerminalState> = {};
      for (const session of sessions) {
        const terminalSessionId = session.terminalSessionId;
        const terminalState =
          session.terminalState ?? current[terminalSessionId];
        if (!terminalState) {
          continue;
        }
        next[terminalSessionId] = terminalState;
        const previous = current[terminalSessionId];
        if (
          previous?.state !== terminalState.state ||
          previous.agent !== terminalState.agent
        ) {
          changed = true;
        }
      }
      if (Object.keys(current).some((id) => !knownSessionIds.has(id))) {
        changed = true;
      }
      return changed ? next : current;
    });
  }, [sessionIds, sessions, setTerminalStateBySessionId]);
  const {
    createSession,
    closeSession,
    updateSessionAlias,
    moveSession,
    closeProjectDialog,
    submitProjectDialog,
    removeProject,
    handleProjectReorder,
    handleSessionReorder,
  } = useTerminalWorkspaceActions({
    apiBase,
    token,
    clientMode,
    removeProjectPreview,
    loadSessions,
    onAuthExpired,
  });
  useWorkspaceCommandCenterRegistration({
    scope, activeParentProjectId, activeProjectId,
    activeSessionId: activeSession?.terminalSessionId ?? null,
    sessions, selectProjectContext, acknowledgeCompletion,
    onCreateSession: () => void createSession(),
  });
  return (
    <TerminalWorkspaceShell
      clientMode={clientMode}
      className={className}
      connection={{
        activeConnectionId,
        connectionName,
        connections,
        onOpenManager: onOpenConnectionManager,
        onSelect: onSelectConnection,
      }}
      projects={{
        onCloseDialog: closeProjectDialog,
        onConfirmDelete: () => void removeProject(),
        onReorder: handleProjectReorder,
        onSelect: selectActiveProject,
        onSelectContext: selectActiveContext,
        onSubmitDialog: submitProjectDialog,
      }}
      sessions={{
        onReorder: handleSessionReorder,
        onRequestClose: (terminalSessionId) =>
          void closeSession(terminalSessionId),
        onRequestCreate: () => void createSession(),
        onSelect: handleSelectSessionTab,
        onSubmitAlias: updateSessionAlias,
        onMove: moveSession,
      }}
    />
  );
}
