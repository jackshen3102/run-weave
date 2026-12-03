import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { DiagnosticLogEntry } from "../../diagnostic-log-entry";
import { StatusNotice } from "../../status-notice";
import { TerminalHistoryDrawer } from "../session/history-drawer";
import { TerminalProjectDialog } from "../session/project-dialog";
import { TerminalSessionAliasDialog } from "../session/session-tab";
import { SubtaskLaunchDialog } from "../subtasks/launch-dialog";
import { TerminalSessionCloseDialog } from "../subtasks/session-close-dialog";
import { TerminalStatusLookupDialog } from "./status-lookup-dialog";
import { useShallow } from "zustand/react/shallow";
import { useSubtaskUiStore } from "../../../features/terminal/state/subtask-ui-store";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import {
  EMPTY_TERMINAL_PROJECTS,
  EMPTY_TERMINAL_SESSIONS,
  useTerminalProjectsQuery,
  useTerminalSessionsQuery,
} from "../../../features/terminal/queries/workspace";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { LOCAL_DEV_CONNECTION_ID } from "../../../features/connection/system-connection";
import { formatTerminalSessionName } from "../../../features/terminal/state/session-name";
import {
  formatHistoryPanelLabel,
  resolveHistoryPanelId,
} from "./utils";

interface TerminalWorkspaceOverlaysProps {
  isMobileMonitor: boolean;
  onCloseProjectDialog: () => void;
  onSubmitProjectDialog: (name: string, projectPath: string, mainBranch: string) => Promise<void>;
  onConfirmDeleteProject: () => void;
  onSubmitSessionAlias: (
    terminalSessionId: string,
    alias: string,
  ) => Promise<void>;
}

export function TerminalWorkspaceOverlays({
  isMobileMonitor,
  onCloseProjectDialog,
  onSubmitProjectDialog,
  onConfirmDeleteProject,
  onSubmitSessionAlias,
}: TerminalWorkspaceOverlaysProps) {
  const { activeConnectionId, apiBase, scope, token } = useTerminalRuntime();
  const projectsQuery = useTerminalProjectsQuery();
  const sessionsQuery = useTerminalSessionsQuery();
  const projects = projectsQuery.data ?? EMPTY_TERMINAL_PROJECTS;
  const sessions = sessionsQuery.data ?? EMPTY_TERMINAL_SESSIONS;
  const {
    activeProjectId,
    activeParentProjectId,
    activeSessionId,
    mutationLoading,
    projectDialogMode,
    projectDialogError,
    projectPendingDeletion,
    historyDrawerOpen,
    historyTerminalSessionId,
    historyTerminalPanelId,
    aliasTargetSessionId,
    subtaskLaunchTargetSessionId,
    sessionPendingClose,
    diagnosticLogOpen,
    statusLookupOpen,
    panelWorkspaceBySessionId,
    activePanelIdBySessionId,
    setProjectPendingDeletion,
    setHistoryDrawerOpen,
    setHistoryTerminalSessionId,
    setHistoryTerminalPanelId,
    closeSessionAlias,
    closeSubtaskLaunch,
    setDiagnosticLogOpen,
    setStatusLookupOpen,
  } = useTerminalWorkspaceStore(
    useShallow((state) => ({
      activeProjectId: state.activeProjectId,
      activeParentProjectId: state.activeParentProjectId,
      activeSessionId: state.activeSessionId,
      mutationLoading: state.loading,
      projectDialogMode: state.projectDialogMode,
      projectDialogError: state.projectDialogError,
      projectPendingDeletion: state.projectPendingDeletion,
      historyDrawerOpen: state.historyDrawerOpen,
      historyTerminalSessionId: state.historyTerminalSessionId,
      historyTerminalPanelId: state.historyTerminalPanelId,
      aliasTargetSessionId: state.aliasTargetSessionId,
      subtaskLaunchTargetSessionId: state.subtaskLaunchTargetSessionId,
      sessionPendingClose: state.sessionPendingClose,
      diagnosticLogOpen: state.diagnosticLogOpen,
      statusLookupOpen: state.statusLookupOpen,
      panelWorkspaceBySessionId: state.panelWorkspaceBySessionId,
      activePanelIdBySessionId: state.activePanelIdBySessionId,
      setProjectPendingDeletion: state.setProjectPendingDeletion,
      setHistoryDrawerOpen: state.setHistoryDrawerOpen,
      setHistoryTerminalSessionId: state.setHistoryTerminalSessionId,
      setHistoryTerminalPanelId: state.setHistoryTerminalPanelId,
      closeSessionAlias: state.closeSessionAlias,
      closeSubtaskLaunch: state.closeSubtaskLaunch,
      setDiagnosticLogOpen: state.setDiagnosticLogOpen,
      setStatusLookupOpen: state.setStatusLookupOpen,
    })),
  );
  const { subtaskNotice, clearSubtaskNotice } = useSubtaskUiStore(
    useShallow((state) => ({
      subtaskNotice: state.notice,
      clearSubtaskNotice: state.clearNotice,
    })),
  );
  const loading =
    mutationLoading || projectsQuery.isPending || sessionsQuery.isPending;
  const activeProject =
    projects.find(
      (project) => project.projectId === activeParentProjectId,
    ) ?? null;
  const activeSession =
    sessions.find((session) => session.terminalSessionId === activeSessionId) ??
    null;
  const activeWorkspace = activeSession
    ? panelWorkspaceBySessionId[activeSession.terminalSessionId]
    : null;
  const activeStatusLookupPanelId =
    activeSession && activeWorkspace
      ? resolveHistoryPanelId(
          activeWorkspace,
          activePanelIdBySessionId[activeSession.terminalSessionId] ?? null,
        )
      : (activeSession?.activePanelId ?? null);
  const historySession =
    sessions.find(
      (session) => session.terminalSessionId === historyTerminalSessionId,
    ) ?? null;
  const historyPanel = historyTerminalSessionId
    ? (panelWorkspaceBySessionId[historyTerminalSessionId]?.panels.find(
        (panel) => panel.panelId === historyTerminalPanelId,
      ) ?? null)
    : null;
  const historyTerminalName = historySession
    ? [
        formatTerminalSessionName({
          alias: historySession.alias,
          cwd: historySession.cwd,
          activeCommand: historySession.activeCommand,
        }),
        historyPanel ? formatHistoryPanelLabel(historyPanel) : null,
      ]
        .filter(Boolean)
        .join(" / ")
    : undefined;
  const aliasTarget =
    sessions.find(
      (session) => session.terminalSessionId === aliasTargetSessionId,
    ) ?? null;
  const subtaskLaunchTarget =
    sessions.find(
      (session) => session.terminalSessionId === subtaskLaunchTargetSessionId,
    ) ?? null;
  const subtaskLaunchPanelId = subtaskLaunchTarget
    ? (activePanelIdBySessionId[subtaskLaunchTarget.terminalSessionId] ??
      panelWorkspaceBySessionId[subtaskLaunchTarget.terminalSessionId]
        ?.activePanelId ??
      subtaskLaunchTarget.activePanelId ??
      null)
    : null;
  const pendingCloseSession = sessionPendingClose
    ? (sessions.find(
        (session) =>
          session.terminalSessionId === sessionPendingClose.terminalSessionId,
      ) ?? null)
    : null;

  return (
    <>
      <TerminalProjectDialog
        key={scope}
        canSelectDirectory={activeConnectionId === LOCAL_DEV_CONNECTION_ID}
        open={projectDialogMode !== null}
        mode={projectDialogMode ?? "create"}
        loading={loading}
        error={projectDialogError}
        initialName={
          projectDialogMode === "edit" ? (activeProject?.name ?? "") : ""
        }
        initialPath={
          projectDialogMode === "edit" ? (activeProject?.path ?? "") : ""
        }
        initialMainBranch={projectDialogMode === "edit" ? activeProject?.mainBranch : null}
        onClose={onCloseProjectDialog}
        onSubmit={onSubmitProjectDialog}
      />
      <TerminalHistoryDrawer
        open={historyDrawerOpen}
        target={{
          lastThreadId: historySession?.lastThreadId ?? null,
          lastThreadProvider: historySession?.lastThreadProvider ?? null,
          lastThreadStatus: historySession?.lastThreadStatus ?? null,
          panelId: historyTerminalPanelId,
          panelLastThreadId: historyPanel?.lastThreadId ?? null,
          panelLastThreadProvider: historyPanel?.lastThreadProvider ?? null,
          panelLastThreadStatus: historyPanel?.lastThreadStatus ?? null,
          panelThreadId: historyPanel?.threadId ?? null,
          panelThreadProvider: historyPanel?.threadProvider ?? null,
          projectId: historySession?.projectId ?? null,
          sessionId: historyTerminalSessionId,
          threadId: historySession?.threadId ?? null,
          threadProvider: historySession?.threadProvider ?? null,
        }}
        title={historyTerminalName}
        onOpenChange={(open) => {
          setHistoryDrawerOpen(open);
          if (!open) {
            setHistoryTerminalSessionId(null);
            setHistoryTerminalPanelId(null);
          }
        }}
      />
      <TerminalSessionAliasDialog
        open={aliasTarget !== null}
        loading={loading}
        session={aliasTarget}
        onClose={() => {
          if (!loading) {
            closeSessionAlias();
          }
        }}
        onSubmit={async (alias) => {
          if (!aliasTarget) {
            return;
          }
          await onSubmitSessionAlias(aliasTarget.terminalSessionId, alias);
          closeSessionAlias();
        }}
      />
      {!isMobileMonitor ? (
        <DiagnosticLogEntry
          apiBase={apiBase}
          token={token}
          open={diagnosticLogOpen}
          onOpenChange={setDiagnosticLogOpen}
        />
      ) : null}
      {!isMobileMonitor ? (
        <TerminalStatusLookupDialog
          apiBase={apiBase}
          token={token}
          open={statusLookupOpen}
          onOpenChange={setStatusLookupOpen}
          activeProjectId={activeProjectId}
          activeSessionId={activeSession?.terminalSessionId ?? null}
          activePanelId={activeStatusLookupPanelId}
        />
      ) : null}
      {!isMobileMonitor ? (
        <SubtaskLaunchDialog
          open={subtaskLaunchTarget !== null}
          session={subtaskLaunchTarget}
          activePanelId={subtaskLaunchPanelId}
          onClose={closeSubtaskLaunch}
        />
      ) : null}
      {!isMobileMonitor ? (
        <TerminalSessionCloseDialog
          pendingClose={sessionPendingClose}
          session={pendingCloseSession}
        />
      ) : null}
      {!isMobileMonitor && subtaskNotice ? (
        <StatusNotice
          kind="subtask"
          noticeKey={subtaskNotice.id}
          role={subtaskNotice.tone === "error" || subtaskNotice.tone === "warning" ? "alert" : "status"}
          onDismiss={clearSubtaskNotice}
          className={[
            "rounded-lg border px-3.5 py-2.5 text-xs shadow-xl backdrop-blur",
            subtaskNotice.tone === "error"
              ? "border-rose-700 bg-rose-950/95 text-rose-100"
              : subtaskNotice.tone === "warning"
                ? "border-amber-600/80 bg-amber-950/95 text-amber-100"
                : subtaskNotice.tone === "success"
                  ? "border-emerald-700/80 bg-slate-950/95 text-emerald-100"
                  : "border-slate-700 bg-slate-950/95 text-slate-100",
          ].join(" ")}
        >
          <div className="font-medium">{subtaskNotice.title}</div>
          {subtaskNotice.message ? (
            <div className="mt-0.5 text-[11px] opacity-85">
              {subtaskNotice.message}
            </div>
          ) : null}
        </StatusNotice>
      ) : null}
      <AlertDialog
        open={projectPendingDeletion !== null}
        onOpenChange={(open) => {
          if (!open && !loading) {
            setProjectPendingDeletion(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Project</AlertDialogTitle>
            <AlertDialogDescription>
              Delete "{projectPendingDeletion?.name}" and all terminal tabs
              inside it. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={loading}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={loading}
              className="bg-rose-500 text-white hover:bg-rose-500/90 hover:shadow-[0_22px_50px_-24px_rgba(244,63,94,0.82)]"
              onClick={(event) => {
                event.preventDefault();
                onConfirmDeleteProject();
              }}
            >
              {loading ? "Deleting..." : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
