import { CodeReviewStatus } from "../code-review/status";
import { SubtaskReceiptStatusStrip } from "../subtasks/receipt-status-strip";
import { useSideChat } from "../../../features/side-chat/use-side-chat";
import { SideChatView } from "../side-chat/view";
import { formatTerminalSessionName } from "../../../features/terminal/state/session-name";
import type { TerminalPreviewFileLinkIntent } from "../preview/panel/file-link";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type { TerminalPanelWorkspace } from "@runweave/shared/terminal/panel";
import type { ClientMode } from "../../../features/client-mode";
import {
  DEFAULT_TERMINAL_SIDECAR_WIDTH,
  useTerminalPreviewStore,
} from "../../../features/terminal/preview/store";
import { useShallow } from "zustand/react/shallow";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import {
  EMPTY_TERMINAL_PROJECTS,
  EMPTY_TERMINAL_PROJECT_CONTEXTS,
  EMPTY_TERMINAL_SESSIONS,
  useTerminalProjectsQuery,
  useTerminalProjectContextsQuery,
  useTerminalSessionsQuery,
} from "../../../features/terminal/queries/workspace";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { TerminalPanelTargetBar } from "../input/panel-target-bar";
import { TerminalSurface } from "../surface/surface";
import { TerminalPrWatch } from "../pr-watch";
import { TerminalTaskSupervisionStatusStrip } from "../task-supervision/status-strip";
import { TerminalBrowserAssistance } from "../browser/assistance";
import { Button } from "../../ui/button";

const TerminalPreviewPanel = lazy(() =>
  import("../preview/panel/index").then((module) => ({
    default: module.TerminalPreviewPanel,
  })),
);

interface StagePanelCommands {
  onPanelWorkspaceChange: (workspace: TerminalPanelWorkspace) => void;
  onResizePanel: (
    terminalSessionId: string,
    panelId: string,
    direction: "left" | "right" | "up" | "down",
    cells: number,
  ) => void;
  onRefreshPanelWorkspace: (terminalSessionId: string) => void;
}

interface TerminalWorkspaceStageProps {
  clientMode: ClientMode;
  loading: boolean;
  panels: StagePanelCommands;
  onEditProject: () => void;
  onCreateSession: () => void;
}

export function TerminalWorkspaceStage({
  clientMode,
  loading,
  panels,
  onEditProject,
  onCreateSession,
}: TerminalWorkspaceStageProps) {
  const { apiBase, token, scope } = useTerminalRuntime();
  const [fileLinkIntent, setFileLinkIntent] = useState<TerminalPreviewFileLinkIntent | null>(null);
  const fileLinkSequence = useRef(0);
  const projectsQuery = useTerminalProjectsQuery();
  const sessionsQuery = useTerminalSessionsQuery();
  const projects = projectsQuery.data ?? EMPTY_TERMINAL_PROJECTS;
  const sessions = sessionsQuery.data ?? EMPTY_TERMINAL_SESSIONS;
  const { activeProjectId, activeParentProjectId } = useTerminalWorkspaceStore(
    useShallow((state) => ({
      activeProjectId: state.activeProjectId,
      activeParentProjectId: state.activeParentProjectId,
    })),
  );
  const contexts =
    useTerminalProjectContextsQuery(activeParentProjectId).data ??
    EMPTY_TERMINAL_PROJECT_CONTEXTS;
  const {
    activeSessionId,
    requestError,
    cachedSurfaceSessionIds,
    agentRecoveryRevisionBySessionId,
    terminalStateBySessionId,
    panelWorkspaceBySessionId,
    activePanelIdBySessionId,
  } = useTerminalWorkspaceStore(
    useShallow((state) => ({
      activeSessionId: state.activeSessionId,
      requestError: state.requestError,
      cachedSurfaceSessionIds: state.cachedSurfaceSessionIds,
      agentRecoveryRevisionBySessionId: state.agentRecoveryRevisionBySessionId,
      terminalStateBySessionId: state.terminalStateBySessionId,
      panelWorkspaceBySessionId: state.panelWorkspaceBySessionId,
      activePanelIdBySessionId: state.activePanelIdBySessionId,
    })),
  );
  const { previewOpen, previewWidthPx, previewExpanded } =
    useTerminalPreviewStore(
      useShallow((state) => ({
        previewOpen: state.ui.open,
        previewWidthPx: state.ui.widthPx,
        previewExpanded: state.ui.expanded,
      })),
    );
  const automationConnectionCountRef = useRef(0);
  useEffect(() => {
    if (window.electronAPI?.isElectron !== true) {
      return;
    }
    const applyConnectionCount = (connectionCount: number) => {
      const previousCount = automationConnectionCountRef.current;
      automationConnectionCountRef.current = connectionCount;
      if (previousCount === 0 && connectionCount > 0) {
        const previewState = useTerminalPreviewStore.getState();
        if (!previewState.ui.open) {
          previewState.openAutomation();
        }
      }
    };
    void window.electronAPI
      .terminalBrowserAutomationGetSnapshot?.()
      .then((snapshot) => applyConnectionCount(snapshot.connections.length));
    return window.electronAPI.onTerminalBrowserAutomationStateChanged?.(
      (snapshot) => applyConnectionCount(snapshot.connections.length),
    );
  }, []);
  const isMobileMonitor = clientMode === "mobile";
  const visibleSessions = useMemo(
    () =>
      activeProjectId
        ? sessions.filter((session) => session.projectId === activeProjectId)
        : [],
    [activeProjectId, sessions],
  );
  const activeSession =
    visibleSessions.find(
      (session) => session.terminalSessionId === activeSessionId,
    ) ?? null;
  const surfaceSessions = useMemo(() => {
    const ids = new Set(cachedSurfaceSessionIds);
    if (activeSession) ids.add(activeSession.terminalSessionId);
    return sessions.filter((session) => ids.has(session.terminalSessionId));
  }, [activeSession, cachedSurfaceSessionIds, sessions]);
  const activeParentProject =
    projects.find((project) => project.projectId === activeParentProjectId) ??
    null;
  const activeContext =
    contexts.find((context) => context.projectId === activeProjectId) ?? null;
  const activeProject =
    activeParentProject && activeContext
      ? {
          ...activeParentProject,
          projectId: activeContext.projectId,
          name: activeContext.name,
          path: activeContext.path,
        }
      : activeParentProject?.projectId === activeProjectId
        ? activeParentProject
        : null;
  const pendingFileLink = fileLinkIntent?.scope === scope &&
    fileLinkIntent.projectId === activeProject?.projectId &&
    fileLinkIntent.terminalSessionId === activeSession?.terminalSessionId
    ? fileLinkIntent : null;
  useEffect(() => {
    setFileLinkIntent(null);
  }, [scope, activeProjectId, activeSessionId]);
  const panelSplitEnabled = activeSession?.panelSplitEnabled ?? false;
  const activePanelWorkspace = activeSession
    ? (panelWorkspaceBySessionId[activeSession.terminalSessionId] ?? null)
    : null;
  const activePanelId = activeSession
    ? activePanelIdBySessionId[activeSession.terminalSessionId] ?? activePanelWorkspace?.activePanelId ?? activeSession.activePanelId ?? null
    : null;
  const conversationSessionId = activeSession?.terminalSessionId ?? null;
  useEffect(() => {
    const store = useTerminalPreviewStore.getState();
    if (store.ui.activeTool !== "conversation") return;
    // Follow the selection without changing the user's sidecar layout or open state.
    store.setConversationTarget(conversationSessionId
      ? { scope, sessionId: conversationSessionId, panelId: activePanelId }
      : null);
  }, [scope, conversationSessionId, activePanelId]);
  const sideChat = useSideChat(activeSessionId, activePanelId, !isMobileMonitor);
  const sideVisible = sideChat.visible && !isMobileMonitor;
  const sourceStatus = sideChat.state.snapshot?.sourceStatus;
  const mainStatus = sourceStatus === "running" ? "执行中" : sourceStatus === "idle" ? "等待输入" : sourceStatus === "unavailable" ? "原主会话不可用" : "状态待确认";
  const previewReservedWidth = previewWidthPx
    ? `${previewWidthPx}px`
    : DEFAULT_TERMINAL_SIDECAR_WIDTH;
  const terminalLayoutVersion = isMobileMonitor
    ? "mobile"
    : `desktop:${previewOpen ? previewReservedWidth : "full"}:${panelSplitEnabled ? "panel-split" : "single"}`;
  const effectiveRequestError =
    requestError ??
    ((projectsQuery.error ?? sessionsQuery.error)
      ? String(projectsQuery.error ?? sessionsQuery.error)
      : null);
  const {
    onPanelWorkspaceChange,
    onRefreshPanelWorkspace,
    onResizePanel,
  } = panels;
  return (
    <div className="min-h-0 min-w-0 flex-1">
      {effectiveRequestError ? (
        <p className="border-b border-rose-900/60 bg-rose-950/30 px-3 py-1.5 text-xs text-rose-300">
          {effectiveRequestError}
        </p>
      ) : null}
      <div className="relative flex h-full min-h-0">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {!isMobileMonitor ? <CodeReviewStatus sessionId={activeSession?.terminalSessionId ?? null} /> : null}
          {!isMobileMonitor ? <SubtaskReceiptStatusStrip sessionId={activeSession?.terminalSessionId ?? null} /> : null}
          {!isMobileMonitor && activeSession && <TerminalPrWatch key={activeSession.terminalSessionId} sessionId={activeSession.terminalSessionId} />}
          {!isMobileMonitor ? <TerminalTaskSupervisionStatusStrip sessionId={activeSession?.terminalSessionId ?? null} /> : null}
          {!isMobileMonitor ? <TerminalBrowserAssistance sessionId={activeSessionId} /> : null}
          {activeSession?.tmuxSessionName && !isMobileMonitor && panelSplitEnabled ? (
            <TerminalPanelTargetBar
              apiBase={apiBase}
              token={token}
              activeSession={activeSession}
              workspace={activePanelWorkspace}
              onWorkspaceChange={onPanelWorkspaceChange}
            />
          ) : null}
          <div className="relative isolate min-h-0 flex-1">
            {visibleSessions.length > 0 ? (
              <>
                {surfaceSessions.map((session) => {
                  const isActive =
                    session.terminalSessionId ===
                    activeSession?.terminalSessionId;

                  return (
                    <div
                      aria-hidden={!isActive || sideVisible}
                      inert={!isActive || sideVisible ? true : undefined}
                      className={[
                        "absolute inset-0 h-full w-full isolate",
                        isActive
                          ? "visible z-10"
                          : "invisible pointer-events-none z-0",
                      ].join(" ")}
                      key={`${apiBase}:${session.terminalSessionId}:surface:${agentRecoveryRevisionBySessionId[session.terminalSessionId] ?? 0}`}
                    >
                      <TerminalSurface
                        onOpenFileLink={(reference, panelId) => {
                          if (!isActive || !activeProject) return;
                          setFileLinkIntent({ ...reference, panelId,
                            id: ++fileLinkSequence.current, scope,
                            projectId: activeProject.projectId,
                            terminalSessionId: session.terminalSessionId,
                          });
                          useTerminalPreviewStore.getState().openPreview(activeProject.projectId);
                        }}
                        active={isActive}
                        obscured={isActive && sideVisible}
                        activeCommand={session.activeCommand}
                        clientMode={clientMode}
                        layoutVersion={terminalLayoutVersion}
                        sessionStatus={session.status}
                        terminalSessionId={session.terminalSessionId}
                        terminalState={
                          terminalStateBySessionId[session.terminalSessionId] ??
                          session.terminalState
                        }
                        paneWorkspace={
                          panelWorkspaceBySessionId[session.terminalSessionId] ?? null
                        }
                        activePanelId={activePanelIdBySessionId[session.terminalSessionId] ?? session.activePanelId ?? null}
                        onResizePane={
                          !isMobileMonitor && session.panelSplitEnabled
                            ? (panelId, direction, cells) => {
                                onResizePanel(
                                  session.terminalSessionId,
                                  panelId,
                                  direction,
                                  cells,
                                );
                              }
                            : undefined
                        }
                        onViewportResize={
                          (session.panelSplitEnabled || (panelWorkspaceBySessionId[session.terminalSessionId]?.panels.length ?? session.panelCount ?? 1) > 1)
                            ? () => {
                                onRefreshPanelWorkspace(
                                  session.terminalSessionId,
                                );
                              }
                            : undefined
                        }
                      />
                    </div>
                  );
                })}
              </>
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-sm text-slate-400">
                <p>No terminal tab yet. Create one to start.</p>
                {isMobileMonitor ? (
                  <Button type="button" onClick={onCreateSession} disabled={loading}>
                    新建终端
                  </Button>
                ) : null}
              </div>
            )}
          </div>
          {sideVisible && activeSession ? <SideChatView model={sideChat.model}
            title={formatTerminalSessionName({ alias: activeSession.alias, cwd: activeSession.cwd, activeCommand: activeSession.activeCommand })}
            mainStatus={mainStatus} /> : null}
        </div>
        {previewOpen && !isMobileMonitor ? <>
          {previewExpanded ? <div aria-hidden="true" className="min-h-0 shrink-0" style={{ width: previewReservedWidth }} /> : null}
          <div className={previewExpanded ? "absolute inset-0 z-40" : "h-full min-h-0 shrink-0"}>
            <Suspense fallback={<aside className="flex h-full items-center justify-center bg-slate-950 text-sm text-slate-400" style={{ width: previewReservedWidth }}>Loading preview...</aside>}>
              <TerminalPreviewPanel fileLinkIntent={pendingFileLink} onFileLinkDone={() => setFileLinkIntent(null)}
                activeProject={activeProject} activeSession={activeSession} activePanelId={activePanelId}
                widthPx={previewWidthPx}
                onEditProject={onEditProject} />
            </Suspense>
          </div>
        </> : null}
      </div>
    </div>
  );
}
