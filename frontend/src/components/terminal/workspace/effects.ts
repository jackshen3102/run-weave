import { useEffect, useMemo } from "react";
import { useLocation } from "react-router-dom";
import { useMemoizedFn } from "ahooks";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import { useTerminalPreviewStore } from "../../../features/terminal/preview/store";
import { takeTerminalNavigation } from "../../../features/terminal/state/navigation";
import { useGlobalShortcuts } from "../../../features/keyboard/use-global-shortcuts";
import { useRegisterCommandCenterCapabilities } from "../../../features/command-center/contributions";
import type { WorkspaceCommandTarget } from "../../../features/command-center/types";
import type { TerminalProjectListItem } from "@runweave/shared/terminal/project";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import { resolveTerminalParentProjectId } from "@runweave/shared/terminal/project-context";
import {
  loadRecentTerminalSelection,
  saveRecentTerminalSelection,
} from "../../../features/terminal/input/recent-selection";

export function applyPendingTerminalNavigation(scope: string, sessionId?: string): void {
  const selection = takeTerminalNavigation(scope, sessionId);
  if (!selection) return;
  const state = useTerminalWorkspaceStore.getState();
  state.selectProjectContext(selection.parentProjectId, selection.projectId, selection.terminalSessionId);
  if (selection.terminalSessionId && selection.panelId) {
    state.setActivePanelIdBySessionId((current) => ({ ...current, [selection.terminalSessionId!]: selection.panelId! }));
  }
}

// Effects from one render must not reconcile a selection replaced by an earlier
// effect (for example, an explicit navigation to a different project).
export function isCurrentSelection(
  parentProjectId: string | null,
  projectId: string | null,
  terminalSessionId: string | null,
): boolean {
  const current = useTerminalWorkspaceStore.getState();
  return current.activeParentProjectId === parentProjectId &&
    current.activeProjectId === projectId &&
    current.activeSessionId === terminalSessionId;
}

export function resolvePreferredSessionId(
  apiBase: string,
  projectId: string,
  projectSessions: TerminalSessionListItem[],
  preferredSessionId?: string | null,
): string | null {
  if (preferredSessionId) {
    const matchingPreferredSession = projectSessions.find(
      (session) => session.terminalSessionId === preferredSessionId,
    );
    if (matchingPreferredSession) {
      return matchingPreferredSession.terminalSessionId;
    }
  }

  const recentSelection = loadRecentTerminalSelection(apiBase);
  const recentProjectSessionId =
    recentSelection?.projectSessionIds[projectId] ?? recentSelection?.terminalSessionId;
  if (recentProjectSessionId) {
    const matchingRecentSession = projectSessions.find(
      (session) => session.terminalSessionId === recentProjectSessionId,
    );
    if (matchingRecentSession) {
      return matchingRecentSession.terminalSessionId;
    }
  }

  return projectSessions[0]?.terminalSessionId ?? null;
}

export function resolvePreferredProjectId(
  apiBase: string,
  projects: TerminalProjectListItem[],
  sessions: TerminalSessionListItem[],
  currentProjectId?: string | null,
  preferredSessionId?: string | null,
): string | null {
  const preferredSessionProjectId = preferredSessionId
    ? sessions.find(
        (session) => session.terminalSessionId === preferredSessionId,
      )?.projectId
    : null;
  const preferredSessionParentProjectId = preferredSessionProjectId
    ? resolveTerminalParentProjectId(preferredSessionProjectId)
    : null;
  if (
    preferredSessionParentProjectId &&
    projects.some(
      (project) => project.projectId === preferredSessionParentProjectId,
    )
  ) {
    return preferredSessionParentProjectId;
  }

  if (
    currentProjectId &&
    projects.some((project) => project.projectId === currentProjectId)
  ) {
    return currentProjectId;
  }

  const recentSelection = loadRecentTerminalSelection(apiBase);
  if (
    recentSelection?.projectId &&
    projects.some((project) => project.projectId === recentSelection.projectId)
  ) {
    return recentSelection.projectId;
  }

  return projects[0]?.projectId ?? null;
}

export function hasValidProjectSessionSelection(
  projects: Array<{ projectId: string }>,
  sessions: TerminalSessionListItem[],
  parentProjectId: string | null,
  projectId: string | null,
  terminalSessionId: string | null,
): boolean {
  if (!parentProjectId || !projectId) {
    return false;
  }

  if (!terminalSessionId) {
    return projects.some((project) => project.projectId === parentProjectId) &&
      resolveTerminalParentProjectId(projectId) === parentProjectId &&
      !sessions.some((session) => session.projectId === projectId);
  }

  return (
    projects.some((project) => project.projectId === parentProjectId) &&
    resolveTerminalParentProjectId(projectId) === parentProjectId &&
    sessions.some(
      (session) =>
        session.projectId === projectId &&
        session.terminalSessionId === terminalSessionId,
    )
  );
}

export function selectTerminalProjectContext({
  activeParentProjectId,
  projectId,
  sessions,
  scope,
  selectProjectContext,
}: {
  activeParentProjectId: string | null;
  projectId: string;
  sessions: TerminalSessionListItem[];
  scope: string;
  selectProjectContext: (
    parentProjectId: string | null,
    projectId: string | null,
    terminalSessionId: string | null,
  ) => void;
}): void {
  if (!activeParentProjectId) {
    return;
  }

  const projectSessions = sessions.filter(
    (session) => session.projectId === projectId,
  );
  selectProjectContext(
    activeParentProjectId,
    projectId,
    resolvePreferredSessionId(scope, projectId, projectSessions),
  );
}

function cycleIndex(currentIndex: number, total: number, delta: number): number {
  if (total <= 0) {
    return -1;
  }

  const normalizedCurrentIndex = currentIndex >= 0 ? currentIndex : 0;
  return (normalizedCurrentIndex + delta + total) % total;
}

interface SessionSelectionShortcutOptions {
  enabled: boolean;
  activeProjectId: string | null;
  activeSessionId: string | null;
  visibleProjects: Array<{ projectId: string }>;
  visibleSessions: TerminalSessionListItem[];
  onSelectProject: (projectId: string) => void;
  onSelectSession: (terminalSessionId: string) => void;
}

export function useSessionSelectionShortcuts({
  enabled,
  activeProjectId,
  activeSessionId,
  visibleProjects,
  visibleSessions,
  onSelectProject,
  onSelectSession,
}: SessionSelectionShortcutOptions): void {
  const location = useLocation();
  const isWorkspaceRoute = /^\/terminal(?:\/|$)/u.test(location.pathname);

  const stepProject = useMemoizedFn((delta: -1 | 1): boolean => {
    if (visibleProjects.length <= 1) {
      return false;
    }
    const currentProjectIndex = visibleProjects.findIndex(
      (project) => project.projectId === activeProjectId,
    );
    const nextProject = visibleProjects[
      cycleIndex(currentProjectIndex, visibleProjects.length, delta)
    ];
    if (nextProject) {
      onSelectProject(nextProject.projectId);
      return true;
    }
    return false;
  });

  const stepSession = useMemoizedFn((delta: -1 | 1): boolean => {
    if (visibleSessions.length <= 1) {
      return false;
    }
    const currentSessionIndex = visibleSessions.findIndex(
      (session) => session.terminalSessionId === activeSessionId,
    );
    const nextSession = visibleSessions[
      cycleIndex(currentSessionIndex, visibleSessions.length, delta)
    ];
    if (nextSession) {
      onSelectSession(nextSession.terminalSessionId);
      return true;
    }
    return false;
  });

  useGlobalShortcuts(
    {
      "workspace.previous-project": () => stepProject(-1),
      "workspace.next-project": () => stepProject(1),
      "workspace.previous-session": () => stepSession(-1),
      "workspace.next-session": () => stepSession(1),
    },
    enabled && isWorkspaceRoute,
  );
}

interface WorkspaceCommandCenterRegistrationOptions {
  scope: string;
  activeParentProjectId: string | null;
  activeProjectId: string | null;
  activeSessionId: string | null;
  sessions: TerminalSessionListItem[];
  selectProjectContext: (
    parentProjectId: string | null,
    projectId: string | null,
    terminalSessionId: string | null,
  ) => void;
  acknowledgeCompletion: (terminalSessionId: string, revision: number) => void;
  onCreateSession: () => void;
}

export function useWorkspaceCommandCenterRegistration({
  scope,
  activeParentProjectId,
  activeProjectId,
  activeSessionId,
  sessions,
  selectProjectContext,
  acknowledgeCompletion,
  onCreateSession,
}: WorkspaceCommandCenterRegistrationOptions): void {
  const handleSelectWorkspaceTarget = useMemoizedFn(
    (target: WorkspaceCommandTarget) => {
      if (target.terminalSessionId) {
        const completionRevision =
          useTerminalWorkspaceStore.getState().completionMarkers[
            target.terminalSessionId
          ];
        selectProjectContext(
          target.parentProjectId,
          target.projectId,
          target.terminalSessionId,
        );
        acknowledgeCompletion(
          target.terminalSessionId,
          completionRevision ?? 0,
        );
        return;
      }
      selectTerminalProjectContext({
        activeParentProjectId: target.parentProjectId,
        projectId: target.projectId,
        sessions,
        scope,
        selectProjectContext,
      });
    },
  );
  const handleCreateSession = useMemoizedFn(onCreateSession);
  const handleOpenDiff = useMemoizedFn(() => {
    if (!activeProjectId) return;
    useTerminalPreviewStore.getState().openPreview(activeProjectId, "changes");
  });
  const handleOpenFile = useMemoizedFn((filePath: string) => {
    if (!activeProjectId) return;
    useTerminalPreviewStore.getState().openFile(activeProjectId, filePath, "file");
  });

  const capabilities = useMemo(
    () => ({
      scope,
      activeParentProjectId,
      activeProjectId,
      activeSessionId,
      onSelectWorkspaceTarget: handleSelectWorkspaceTarget,
      onCreateSession: handleCreateSession,
      onOpenDiff: handleOpenDiff,
      onOpenFile: handleOpenFile,
    }),
    [
      activeParentProjectId,
      activeProjectId,
      activeSessionId,
      handleCreateSession,
      handleOpenDiff,
      handleOpenFile,
      handleSelectWorkspaceTarget,
      scope,
    ],
  );
  useRegisterCommandCenterCapabilities("workspace-content", capabilities);
}

interface HeaderCommandCenterRegistrationOptions {
  isMobileMonitor: boolean;
  loading: boolean;
  activeProjectName: string | null;
  activeProjectPath: string | null;
  activeBranchName: string | null;
  activeSessionId: string | null;
  canStartCodeReview: boolean;
  reviewAgain: boolean;
  canStartPlanReview: boolean;
  planReviewAgain: boolean;
  canDispatchSubtask: boolean;
  onStartCodeReview: () => void;
  onStartPlanReview: () => void;
  onOpenSubtaskLaunch: () => void;
  onOpenContextHandoff: () => void;
}

export function useHeaderCommandCenterRegistration(
  options: HeaderCommandCenterRegistrationOptions,
): void {
  const location = useLocation();
  const isWorkspaceRoute = /^\/terminal(?:\/|$)/u.test(location.pathname);
  const {
    isMobileMonitor,
    loading,
    activeProjectName,
    activeProjectPath,
    activeBranchName,
    activeSessionId,
    canStartCodeReview,
    reviewAgain,
    canStartPlanReview,
    planReviewAgain,
    canDispatchSubtask,
    onStartCodeReview,
    onStartPlanReview,
    onOpenSubtaskLaunch,
    onOpenContextHandoff,
  } = options;
  const capabilities = useMemo(
    () =>
      isWorkspaceRoute
        ? {
            activeProjectName,
            activeProjectPath,
            activeBranchName,
            hasActiveSession: Boolean(activeSessionId),
            canStartCodeReview,
            reviewAgain,
            canStartPlanReview,
            planReviewAgain,
            canDispatchSubtask,
            onStartCodeReview,
            onStartPlanReview,
            onOpenSubtaskLaunch,
            onOpenContextHandoff,
          }
        : null,
    [
      activeBranchName,
      activeProjectName,
      activeProjectPath,
      activeSessionId,
      canDispatchSubtask,
      canStartCodeReview,
      canStartPlanReview,
      isWorkspaceRoute,
      onOpenContextHandoff,
      onOpenSubtaskLaunch,
      onStartCodeReview,
      onStartPlanReview,
      planReviewAgain,
      reviewAgain,
    ],
  );
  useRegisterCommandCenterCapabilities("workspace-header", capabilities);
  useGlobalShortcuts(
    {
      "workspace.start-code-review": () => {
        if (!canStartCodeReview) return false;
        onStartCodeReview();
        return true;
      },
      "workspace.context-handoff": () => {
        if (loading || !activeSessionId) return false;
        onOpenContextHandoff();
        return true;
      },
    },
    isWorkspaceRoute && !isMobileMonitor,
  );
}

interface SessionMarkerCleanupOptions {
  sessions: TerminalSessionListItem[];
  historyTerminalSessionId: string | null;
  setCompletionMarkers: React.Dispatch<React.SetStateAction<Record<string, number>>>;
  setBellMarkers: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setHistoryDrawerOpen: (open: boolean) => void;
  setHistoryTerminalSessionId: (terminalSessionId: string | null) => void;
  setHistoryTerminalPanelId: (terminalPanelId: string | null) => void;
}

export function useSessionMarkerCleanup({
  sessions,
  historyTerminalSessionId,
  setCompletionMarkers,
  setBellMarkers,
  setHistoryDrawerOpen,
  setHistoryTerminalSessionId,
  setHistoryTerminalPanelId,
}: SessionMarkerCleanupOptions): void {
  useEffect(() => {
    const sessionIds = new Set(sessions.map((session) => session.terminalSessionId));
    setCompletionMarkers((current) => {
      let changed = false;
      const nextEntries = Object.entries(current).filter(([terminalSessionId, active]) => {
        const keep = active && sessionIds.has(terminalSessionId);
        if (!keep) {
          changed = true;
        }
        return keep;
      });

      if (!changed) {
        return current;
      }

      return Object.fromEntries(nextEntries);
    });
  }, [sessions, setCompletionMarkers]);

  useEffect(() => {
    const sessionIds = new Set(sessions.map((session) => session.terminalSessionId));
    setBellMarkers((current) => {
      let changed = false;
      const nextEntries = Object.entries(current).filter(([terminalSessionId, active]) => {
        const keep = active && sessionIds.has(terminalSessionId);
        if (!keep) {
          changed = true;
        }
        return keep;
      });

      if (!changed) {
        return current;
      }

      return Object.fromEntries(nextEntries);
    });
  }, [sessions, setBellMarkers]);

  useEffect(() => {
    if (!historyTerminalSessionId) {
      return;
    }

    if (
      sessions.some(
        (session) => session.terminalSessionId === historyTerminalSessionId,
      )
    ) {
      return;
    }

    setHistoryDrawerOpen(false);
    setHistoryTerminalSessionId(null);
    setHistoryTerminalPanelId(null);
  }, [
    historyTerminalSessionId,
    sessions,
    setHistoryDrawerOpen,
    setHistoryTerminalPanelId,
    setHistoryTerminalSessionId,
  ]);
}

interface PersistRecentSelectionOptions {
  apiBase: string;
  activeParentProjectId: string | null;
  activeProjectId: string | null;
  activeSessionId: string | null;
  canPersist: boolean;
  requestError: string | null;
}

export function usePersistRecentSelection({
  apiBase,
  activeParentProjectId,
  activeProjectId,
  activeSessionId,
  canPersist,
  requestError,
}: PersistRecentSelectionOptions): void {
  useEffect(() => {
    if (
      !canPersist ||
      requestError ||
      !activeParentProjectId ||
      !activeProjectId
    ) {
      return;
    }

    saveRecentTerminalSelection(apiBase, {
      parentProjectId: activeParentProjectId,
      projectId: activeProjectId,
      terminalSessionId: activeSessionId,
    });
  }, [
    activeParentProjectId,
    activeProjectId,
    activeSessionId,
    apiBase,
    canPersist,
    requestError,
  ]);
}
