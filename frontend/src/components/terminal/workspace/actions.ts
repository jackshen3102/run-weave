import { useMemoizedFn } from "ahooks";
import { resolveNewTerminalRuntimePreference } from "../../../features/terminal/state/runtime-preference";
import type { ClientMode } from "../../../features/client-mode";
import { HttpError } from "../../../services/http";
import {
  closeTerminalSessionWithChildren,
  createTerminalProject,
  createTerminalSession,
  deleteTerminalProject,
  deleteTerminalSession,
  reorderTerminalProjects,
  reorderTerminalSessions,
  updateTerminalSession,
  updateTerminalProject,
} from "../../../services/terminal/index";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import { terminalQueryKeys } from "../../../features/terminal/queries/keys";
import {
  fetchTerminalSubtasks,
  selectLiveChildSubtaskSnapshots,
} from "../../../features/terminal/queries/tasks";
import { parseChangedChildrenFromDetails } from "../subtasks/session-close-dialog";
import { useShallow } from "zustand/react/shallow";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import {
  EMPTY_TERMINAL_PROJECTS,
  EMPTY_TERMINAL_SESSIONS,
  updateTerminalProjects,
  updateTerminalSessions,
  useTerminalProjectsQuery,
  useTerminalSessionsQuery,
  useTerminalWorkspaceQueryClient,
} from "../../../features/terminal/queries/workspace";

interface UseTerminalWorkspaceActionsArgs {
  apiBase: string;
  token: string;
  clientMode: ClientMode;
  removeProjectPreview: (projectId: string) => void;
  loadSessions: () => Promise<void>;
  onAuthExpired?: () => void;
}

export function useTerminalWorkspaceActions({
  apiBase,
  token,
  clientMode,
  removeProjectPreview,
  loadSessions,
  onAuthExpired,
}: UseTerminalWorkspaceActionsArgs) {
  const projects = useTerminalProjectsQuery().data ?? EMPTY_TERMINAL_PROJECTS;
  const sessions = useTerminalSessionsQuery().data ?? EMPTY_TERMINAL_SESSIONS;
  const { queryClient, scope } = useTerminalWorkspaceQueryClient();
  const { loading, activeProjectId, activeParentProjectId, activeSessionId } =
    useTerminalWorkspaceStore(
      useShallow((state) => ({
        loading: state.loading,
        activeProjectId: state.activeProjectId,
        activeParentProjectId: state.activeParentProjectId,
        activeSessionId: state.activeSessionId,
      })),
    );
  const activeProject =
    projects.find(
      (project) => project.projectId === activeParentProjectId,
    ) ?? null;
  const visibleSessions = activeProjectId
    ? sessions.filter((session) => session.projectId === activeProjectId)
    : sessions;
  const activeSession =
    visibleSessions.find(
      (session) => session.terminalSessionId === activeSessionId,
    ) ??
    visibleSessions[0] ??
    null;
  const {
    projectDialogMode,
    projectPendingDeletion,
    setLoading,
    setRequestError,
    setProjectDialogMode,
    setProjectDialogError,
    setProjectPendingDeletion,
    setHistoryDrawerOpen,
    setHistoryTerminalSessionId,
    setHistoryTerminalPanelId,
    selectProjectContext,
    setActiveSessionId,
  } = useTerminalWorkspaceStore(
    useShallow((state) => ({
      projectDialogMode: state.projectDialogMode,
      projectPendingDeletion: state.projectPendingDeletion,
      setLoading: state.setLoading,
      setRequestError: state.setRequestError,
      setProjectDialogMode: state.setProjectDialogMode,
      setProjectDialogError: state.setProjectDialogError,
      setProjectPendingDeletion: state.setProjectPendingDeletion,
      setHistoryDrawerOpen: state.setHistoryDrawerOpen,
      setHistoryTerminalSessionId: state.setHistoryTerminalSessionId,
      setHistoryTerminalPanelId: state.setHistoryTerminalPanelId,
      selectProjectContext: state.selectProjectContext,
      setActiveSessionId: state.setActiveSessionId,
    })),
  );
  const createSession = useMemoizedFn(async (): Promise<void> => {
    setLoading(true);
    try {
      const created = await createTerminalSession(apiBase, token, {
        projectId: activeProjectId ?? undefined,
        inheritFromTerminalSessionId: activeSession?.terminalSessionId,
        runtimePreference: resolveNewTerminalRuntimePreference(clientMode),
      });
      setRequestError(null);
      await loadSessions();
      setActiveSessionId(created.terminalSessionId);
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        onAuthExpired?.();
        return;
      }
      setRequestError(String(error));
    } finally {
      setLoading(false);
    }
  });

  const closeSession = useMemoizedFn(
    async (terminalSessionId: string): Promise<void> => {
      setLoading(true);
      try {
        if (clientMode === "mobile") {
          await deleteTerminalSession(apiBase, token, terminalSessionId);
        } else {
          try {
            await closeTerminalSessionWithChildren(
              apiBase,
              token,
              terminalSessionId,
              {
                childSubtasks: "unbind",
                expectedChildren: [],
              },
            );
          } catch (error) {
            if (error instanceof HttpError) {
              if (error.status === 409 && error.code === "child_subtasks_changed") {
                const latestChildren =
                  parseChangedChildrenFromDetails(error.details) ?? [];
                useTerminalWorkspaceStore.getState().setSessionPendingClose({
                  terminalSessionId,
                  hasActiveSideChat: false,
                  children: latestChildren,
                  changeWarning: null,
                });
                void queryClient.invalidateQueries({
                  queryKey: terminalQueryKeys.tasks(scope),
                });
                void queryClient.invalidateQueries({
                  queryKey: terminalQueryKeys.sessions(scope),
                });
                setRequestError(null);
                return;
              }
              if (
                (error.status === 404 && error.code !== "session_not_found") ||
                error.status === 405 ||
                error.status === 501 ||
                (error.status === 503 && error.code === "terminal_task_unavailable")
              ) {
                const liveTasks = await fetchTerminalSubtasks(
                  queryClient,
                  scope,
                  apiBase,
                  token,
                );
                await loadSessions();
                const latestSessions =
                  queryClient.getQueryData<TerminalSessionListItem[]>(
                    terminalQueryKeys.sessions(scope),
                  ) ?? sessions;
                const liveChildren = selectLiveChildSubtaskSnapshots(
                  liveTasks,
                  latestSessions,
                  terminalSessionId,
                );
                if (liveChildren.length > 0) {
                  useTerminalWorkspaceStore.getState().setSessionPendingClose({
                    terminalSessionId,
                    hasActiveSideChat: false,
                    children: liveChildren,
                    changeWarning: null,
                  });
                  setRequestError(null);
                  return;
                }
                try {
                  await deleteTerminalSession(apiBase, token, terminalSessionId);
                } catch (fallbackError) {
                  if (!(fallbackError instanceof HttpError && fallbackError.status === 404)) {
                    throw fallbackError;
                  }
                }
              } else if (error.status === 404 && error.code === "session_not_found") {
                setRequestError(null);
                await loadSessions();
                return;
              } else {
                throw error;
              }
            } else {
              throw error;
            }
          }
        }
        setRequestError(null);
        await loadSessions();
        void queryClient.invalidateQueries({
          queryKey: terminalQueryKeys.tasks(scope),
        });
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) {
          onAuthExpired?.();
          return;
        }
        setRequestError(String(error));
      } finally {
        setLoading(false);
      }
    },
  );

  const updateSessionAlias = useMemoizedFn(
    async (terminalSessionId: string, alias: string): Promise<void> => {
      setLoading(true);
      try {
        const updatedSession = await updateTerminalSession(
          apiBase,
          token,
          terminalSessionId,
          { alias: alias.trim() || null },
        );
        updateTerminalSessions(queryClient, scope, (currentSessions) =>
          currentSessions.map((session) =>
            session.terminalSessionId === updatedSession.terminalSessionId
              ? updatedSession
              : session,
          ),
        );
        setRequestError(null);
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) {
          onAuthExpired?.();
          return;
        }
        setRequestError(String(error));
      } finally {
        setLoading(false);
      }
    },
  );

  const moveSession = useMemoizedFn(async (terminalSessionId: string, projectId: string): Promise<void> => {
    setLoading(true);
    try {
      await updateTerminalSession(apiBase, token, terminalSessionId, { projectId });
      // Cancel a list read started before the write, then obtain the durable target order.
      await loadSessions();
      selectProjectContext(projectId, projectId, terminalSessionId);
      setRequestError(null);
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        onAuthExpired?.();
        return;
      }
      setRequestError(String(error));
    } finally {
      setLoading(false);
    }
  });

  const closeProjectDialog = useMemoizedFn(() => {
    if (loading) {
      return;
    }
    setProjectDialogError(null);
    setProjectDialogMode(null);
  });

  const submitProjectDialog = useMemoizedFn(
    async (name: string, projectPath: string, mainBranch: string): Promise<void> => {
      const trimmedName = name.trim();
      if (!trimmedName) {
        setProjectDialogError("Project name is required.");
        return;
      }
      const trimmedPath = projectPath.trim();
      setLoading(true);
      setProjectDialogError(null);
      try {
        if (projectDialogMode === "edit" && activeProject) {
          const updatedProject = await updateTerminalProject(
            apiBase,
            token,
            activeProject.projectId,
            { name: trimmedName, path: trimmedPath || null, mainBranch: mainBranch.trim() || null },
          );
          updateTerminalProjects(queryClient, scope, (currentProjects) =>
            currentProjects.map((project) =>
              project.projectId === updatedProject.projectId
                ? updatedProject
                : project,
            ),
          );
        } else {
          const createdProject = await createTerminalProject(apiBase, token, {
            name: trimmedName,
            path: trimmedPath || null,
          });
          const createdSession = await createTerminalSession(apiBase, token, {
            projectId: createdProject.projectId,
            runtimePreference: resolveNewTerminalRuntimePreference(clientMode),
          });
          updateTerminalProjects(queryClient, scope, (currentProjects) => [
            ...currentProjects.filter(
              (project) => project.projectId !== createdProject.projectId,
            ),
            createdProject,
          ]);
          selectProjectContext(
            createdProject.projectId,
            createdProject.projectId,
            createdSession.terminalSessionId,
          );
          const createdAt = new Date().toISOString();
          updateTerminalSessions(queryClient, scope, (currentSessions) => [
            ...currentSessions.filter(
              (session) =>
                session.terminalSessionId !== createdSession.terminalSessionId,
            ),
            {
              terminalSessionId: createdSession.terminalSessionId,
              projectId: createdProject.projectId,
              command: "",
              args: [],
              cwd: "",
              activeCommand: null,
              completionRevision: 0,
              acknowledgedCompletionRevision: 0,
              status: "running",
              createdAt,
              lastActivityAt: createdAt,
              panelSplitEnabled: false,
            },
          ]);
          await loadSessions();
        }
        setProjectDialogMode(null);
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) {
          onAuthExpired?.();
          return;
        }
        setProjectDialogError(String(error));
      } finally {
        setLoading(false);
      }
    },
  );

  const removeProject = useMemoizedFn(async (): Promise<void> => {
    const targetProject = projectPendingDeletion ?? activeProject;
    if (!targetProject) {
      return;
    }
    setLoading(true);
    try {
      await deleteTerminalProject(apiBase, token, targetProject.projectId);
      setRequestError(null);
      setProjectDialogError(null);
      selectProjectContext(null, null, null);
      removeProjectPreview(targetProject.projectId);
      setProjectPendingDeletion(null);
      await loadSessions();
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        onAuthExpired?.();
        return;
      }
      setRequestError(String(error));
    } finally {
      setLoading(false);
    }
  });

  const handleProjectReorder = useMemoizedFn(
    (fromIndex: number, toIndex: number) => {
      updateTerminalProjects(queryClient, scope, (current) => {
        const reordered = [...current];
        const [moved] = reordered.splice(fromIndex, 1);
        if (moved) {
          reordered.splice(toIndex, 0, moved);
        }
        const orderedIds = reordered.map((p) => p.projectId);
        void reorderTerminalProjects(apiBase, token, orderedIds).catch(() => {
          void loadSessions().catch(() => {
            // Query state reports a failed rollback refresh without rejecting globally.
          });
        });
        return reordered;
      });
    },
  );

  const handleSessionReorder = useMemoizedFn(
    (orderedIds: string[]) => {
      if (!activeProjectId || orderedIds.length === 0) {
        return;
      }
      updateTerminalSessions(queryClient, scope, (current) => {
        const projectSessions = current.filter(
          (s) => s.projectId === activeProjectId,
        );
        const byId = new Map(
          projectSessions.map((session) => [session.terminalSessionId, session]),
        );
        const reordered: typeof projectSessions = [];
        const seen = new Set<string>();
        for (const id of orderedIds) {
          const match = byId.get(id);
          if (match && !seen.has(id)) {
            reordered.push(match);
            seen.add(id);
          }
        }
        for (const session of projectSessions) {
          if (!seen.has(session.terminalSessionId)) {
            reordered.push(session);
            seen.add(session.terminalSessionId);
          }
        }
        const finalOrderedIds = reordered.map((s) => s.terminalSessionId);
        void reorderTerminalSessions(
          apiBase,
          token,
          activeProjectId,
          finalOrderedIds,
        ).catch(() => {
          void loadSessions().catch(() => {
            // Query state reports a failed rollback refresh without rejecting globally.
          });
        });
        let ri = 0;
        return current.map((s) =>
          s.projectId === activeProjectId ? reordered[ri++]! : s,
        );
      });
    },
  );

  const openHistoryDrawer = useMemoizedFn((terminalSessionId: string) => {
    setHistoryTerminalSessionId(terminalSessionId);
    setHistoryTerminalPanelId(null);
    setHistoryDrawerOpen(true);
  });

  return {
    createSession,
    closeSession,
    updateSessionAlias,
    moveSession,
    closeProjectDialog,
    submitProjectDialog,
    removeProject,
    handleProjectReorder,
    handleSessionReorder,
    openHistoryDrawer,
  };
}
