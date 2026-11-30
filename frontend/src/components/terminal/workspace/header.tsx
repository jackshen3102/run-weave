import { ContextHandoffDialog } from "../session/context-handoff-dialog";
import { CodeReviewLaunchDialog } from "../code-review/launch-dialog";
import { useSideChat } from "../../../features/side-chat/use-side-chat";
import { useAgentProfiles } from "../../../features/terminal/queries/agent-profiles";
import { useStartCodeReview, useCodeReviewActionState, useCodeReviews } from "../../../features/terminal/queries/code-review";
import { useTerminalBrowserTunnelBinding } from "../../../features/tunnels/terminal-binding";
import { useTunnelStore } from "../../../features/tunnels/store";
import { useOpenCodexQuota } from "../../../features/codex-quota/context";
import { useSuijiDrawer } from "../../../features/suiji/drawer-state";
import { useEnterScheduledTasks } from "../../../features/scheduled-tasks/navigation";
import { TerminalSourceLink } from "../session/source-link";
import type { TerminalProjectListItem } from "@runweave/shared/terminal/project";
import { parseTerminalChildProjectId } from "@runweave/shared/terminal/project-context";
import {
  Activity,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  BookOpen,
  CalendarClock,
  ClipboardList,
  Copy,
  ExternalLink,
  Eye,
  MessageCircle,
  MoreHorizontal,
  NotebookPen,
  RefreshCw,
  Search,
  Share2,
} from "lucide-react";
import { useMemoizedFn } from "ahooks";
import { useState } from "react";
import { formatShortcutForAction } from "../../../features/keyboard/bindings";
import { useCommandCenterStore } from "../../../features/command-center/contributions";
import { useHeaderCommandCenterRegistration } from "./effects";
import { useQuery } from "@tanstack/react-query";
import { getTerminalConversation } from "../../../services/terminal/conversation";
import { ConversationSessionMetricsPill } from "../conversation/session-metrics-pill";
import { useSnapshotShareStore } from "../../../features/terminal/state/snapshot-share-store";
import type { ConnectionConfig } from "../../../features/connection/types";
import { useTerminalPreviewStore } from "../../../features/terminal/preview/store";
import { useShallow } from "zustand/react/shallow";
import { useTerminalWorkspaceStore, type ProjectNavigationEntry } from "../../../features/terminal/state/workspace-store";
import { formatTerminalSessionName } from "../../../features/terminal/state/session-name";
import {
  EMPTY_TERMINAL_PROJECTS,
  EMPTY_TERMINAL_PROJECT_CONTEXTS,
  EMPTY_TERMINAL_SESSIONS,
  useTerminalProjectsQuery,
  useTerminalProjectContextsQuery,
  useTerminalSessionsQuery,
} from "../../../features/terminal/queries/workspace";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { recoverTerminalAgent } from "../../../services/terminal/index";
import { Button } from "../../ui/button";
import { ConnectionSwitcher } from "../../connection-switcher";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../ui/dropdown-menu";
import { TerminalProjectTabBar } from "../session/project-tab-bar";
import { TerminalQuickInputPopover } from "../input/quick-input-popover";
import { TerminalWorkspaceServicesPopover } from "./workspace-services-popover";
import { RuntimeStatusEntry } from "../../runtime-status-entry";
import { Tooltip } from "../../ui/tooltip";
import { TerminalAppMenu } from "./app-menu";

interface HeaderConnectionNavigation {
  connections?: ConnectionConfig[];
  activeConnectionId?: string | null;
  connectionName?: string;
  onSelect?: (connectionId: string) => void;
  onOpenManager?: () => void;
}

interface HeaderProjectCommands {
  onReorderProjects: (fromIndex: number, toIndex: number) => void;
  onSelectProject: (projectId: string) => void;
  requestEditProject: (projectId?: string) => void;
  requestDeleteProject: (project: TerminalProjectListItem) => void;
  requestCreateProject: () => void;
}

interface TerminalWorkspaceHeaderProps {
  connection: HeaderConnectionNavigation;
  loading: boolean;
  isMobileMonitor: boolean;
  onCreateSession: () => void;
  projects: HeaderProjectCommands;
}

export function TerminalWorkspaceHeader({
  connection,
  loading,
  isMobileMonitor,
  onCreateSession,
  projects: projectCommands,
}: TerminalWorkspaceHeaderProps) {
  const { apiBase, token, scope } = useTerminalRuntime();
  const enterScheduledTasks = useEnterScheduledTasks();
  const openCodexQuota = useOpenCodexQuota();
  const {
    activeConnectionId,
    connectionName,
    connections,
    onOpenManager: onOpenConnectionManager,
    onSelect: onSelectConnection,
  } = connection;
  const {
    onReorderProjects,
    onSelectProject,
    requestEditProject,
    requestDeleteProject,
    requestCreateProject,
  } = projectCommands;
  const projects = useTerminalProjectsQuery().data ?? EMPTY_TERMINAL_PROJECTS;
  const sessions = useTerminalSessionsQuery().data ?? EMPTY_TERMINAL_SESSIONS;
  const {
    activeProjectId,
    activeParentProjectId,
    activeSessionId,
    activePanelIdBySessionId,
    projectNavigationHistory,
    projectNavigationIndex,
    navigateProjectHistory,
    setHistoryDrawerOpen,
    setHistoryTerminalSessionId,
    setHistoryTerminalPanelId,
    setDiagnosticLogOpen,
    setStatusLookupOpen,
    setRequestError,
    bumpAgentRecoveryRevision,
  } = useTerminalWorkspaceStore(
    useShallow((state) => ({
      activeProjectId: state.activeProjectId,
      activeParentProjectId: state.activeParentProjectId,
      activeSessionId: state.activeSessionId,
      activePanelIdBySessionId: state.activePanelIdBySessionId,
      projectNavigationHistory: state.projectNavigationHistory,
      projectNavigationIndex: state.projectNavigationIndex,
      navigateProjectHistory: state.navigateProjectHistory,
      setHistoryDrawerOpen: state.setHistoryDrawerOpen,
      setHistoryTerminalSessionId: state.setHistoryTerminalSessionId,
      setHistoryTerminalPanelId: state.setHistoryTerminalPanelId,
      setDiagnosticLogOpen: state.setDiagnosticLogOpen,
      setStatusLookupOpen: state.setStatusLookupOpen,
      setRequestError: state.setRequestError,
      bumpAgentRecoveryRevision: state.bumpAgentRecoveryRevision,
    })),
  );
  const tunnelBindingItems = useTerminalBrowserTunnelBinding({apiBase,token,terminalId:activeSessionId});
  const contexts =
    useTerminalProjectContextsQuery(activeParentProjectId).data ??
    EMPTY_TERMINAL_PROJECT_CONTEXTS;
  const [handoff, setHandoff] = useState<string | null>(null);
  const [recoveringAgent, setRecoveringAgent] = useState(false);
  const sharing = useSnapshotShareStore((state) => state.pending);
  const createShare = useSnapshotShareStore((state) => state.createShare);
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
  const activeSession =
    sessions.find((session) => session.terminalSessionId === activeSessionId) ??
    null;
  const activePanelId = activeSession
    ? (activePanelIdBySessionId[activeSession.terminalSessionId] ??
      activeSession.activePanelId)
    : null;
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
  const agySessionMetrics = agySessionMetricsQuery.data?.sessionMetrics ?? null;
  const sideChat = useSideChat(
    activeSession?.terminalSessionId ?? null,
    activePanelId ?? null,
  );
  const toggleHeaderSideChat = useMemoizedFn(async (): Promise<void> => {
    if (!activeSession) return;
    if (sideChat.visible) {
      sideChat.model.view(false);
      return;
    }
    await sideChat.model.open();
    if (!sideChat.model.navigation.visible && sideChat.model.state.error) {
      setRequestError(sideChat.model.state.error);
    }
  });
  const hostedRecovery = activeSession?.agentRecovery;
  const canRecoverAgent = hostedRecovery
    ? ["shell_idle", "agent_idle"].includes(activeSession?.terminalState?.state ?? "")
    : !!activeSession?.tmuxSessionName && activeSession.terminalState?.state === "agent_idle" &&
      ["codex", "pi"].includes(activeSession.terminalState.agent ?? "");
  const startCodeReview = useStartCodeReview(activeSession);
  const agentProfilesQuery = useAgentProfiles();
  const agentProfiles = agentProfilesQuery.data?.profiles ?? [];
  const defaultCodeReviewProfileId = agentProfilesQuery.data?.defaultCodeReviewProfileId ?? null;
  const [reviewDialogOpen, setReviewDialogOpen] = useState(false);
  const codeReviewAction = useCodeReviewActionState(activeSessionId);
  const codeReviews = useCodeReviews(activeSessionId);
  const latestReview = codeReviews.data?.runs[0];
  const reviewAgain = latestReview?.caseStatus === "open" && Boolean(latestReview.reportId);
  const reviewBusy = !!latestReview && (["preparing", "starting", "reviewing"].includes(latestReview.phase) || ["pending", "writing"].includes(latestReview.delivery));
  const handleSelectCodeReview = useMemoizedFn(() => {
    if (agentProfiles.length > 0) {
      setReviewDialogOpen(true);
      return;
    }
    void startCodeReview();
  });
  const canStartCodeReview = Boolean(
    !loading && activeSession && !codeReviewAction?.pending && !reviewBusy,
  );
  const openContextHandoff = useMemoizedFn(() => {
    if (activeSessionId) setHandoff(activeSessionId);
  });
  const commandCenterShortcut = formatShortcutForAction("command-center.toggle") ?? "⌘K";
  useHeaderCommandCenterRegistration({
    isMobileMonitor, loading,
    activeProjectName: activeProject?.name ?? null,
    activeProjectPath: activeProject?.path ?? null,
    activeBranchName: activeContext?.branch ?? null,
    activeSessionId, canStartCodeReview, reviewAgain,
    onStartCodeReview: handleSelectCodeReview,
    onOpenContextHandoff: openContextHandoff,
  });
  const previousProject = projectNavigationHistory[projectNavigationIndex - 1];
  const nextProject = projectNavigationHistory[projectNavigationIndex + 1];
  const projectHistoryLabel = (entry: ProjectNavigationEntry): string => {
    const projectName = projects.find((project) => project.projectId === entry.parentProjectId)?.name ?? "项目";
    const worktreeName = parseTerminalChildProjectId(entry.projectId)?.worktreeName;
    const session = sessions.find((item) => item.terminalSessionId === entry.terminalSessionId);
    return [projectName, worktreeName, session ? formatTerminalSessionName(session) : null].filter(Boolean).join(" / ");
  };
  const shareActivePanel = useMemoizedFn(async (): Promise<void> => {
    if (!activeSession || !activePanelId) return;
    await createShare(
      apiBase,
      token,
      activeSession.terminalSessionId,
      activePanelId,
    );
  });
  const openHistoryDrawer = (): void => {
    if (!activeSession) return;
    setHistoryTerminalSessionId(activeSession.terminalSessionId);
    setHistoryTerminalPanelId(
      activePanelIdBySessionId[activeSession.terminalSessionId] ??
        activeSession.activePanelId ??
        null,
    );
    setHistoryDrawerOpen(true);
  };
  const recoverActiveAgent = useMemoizedFn(async (): Promise<void> => {
    if (!activeSession || !canRecoverAgent || recoveringAgent) {
      return;
    }
    if (
      !window.confirm(
        "Restart this terminal and resume its saved agent conversation? Unsaved prompt text will be discarded.",
      )
    ) {
      return;
    }
    setRecoveringAgent(true);
    try {
      await recoverTerminalAgent(
        apiBase,
        token,
        activeSession.terminalSessionId,
        { panelId: hostedRecovery ? "default" : activeSession.activePanelId,
          ...(hostedRecovery ? { expectedThreadId: hostedRecovery.threadId } : {}) },
      );
      bumpAgentRecoveryRevision(activeSession.terminalSessionId);
      setRequestError(null);
    } catch (error) {
      setRequestError(String(error));
    } finally {
      setRecoveringAgent(false);
    }
  });
  return (
    <div className="flex h-8 items-center gap-1.5 border-b border-slate-800 px-2">
      {handoff && <ContextHandoffDialog key={scope + handoff} id={handoff} close={() => setHandoff(null)} />}
      <TerminalAppMenu
        isMobileMonitor={isMobileMonitor}
        loading={loading}
        onCreateSession={onCreateSession}
      />
      {connections?.length &&
      activeConnectionId &&
      onSelectConnection &&
      onOpenConnectionManager ? (
        <ConnectionSwitcher
          connections={connections ?? []}
          activeConnectionId={activeConnectionId ?? null}
          activeConnectionName={connectionName}
          onSelectConnection={onSelectConnection}
          onOpenConnectionManager={onOpenConnectionManager}
          className="h-6 shrink-0 rounded-full border border-slate-800 bg-slate-900 px-2 text-[11px] text-slate-300 hover:bg-slate-800 hover:text-slate-100"
        />
      ) : null}
      {!isMobileMonitor ? (
        <div className="flex shrink-0 items-center gap-0.5" aria-label="访问历史">
          <Tooltip content={previousProject ? `返回 ${projectHistoryLabel(previousProject)}` : "没有上一项"}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="返回上一个位置"
              disabled={loading || !previousProject}
              className="h-6 w-6 rounded-md px-0 text-slate-300 hover:bg-slate-800 hover:text-slate-100"
              onClick={() => navigateProjectHistory(-1)}
            ><ArrowLeft className="h-3.5 w-3.5" /></Button>
          </Tooltip>
          <Tooltip content={nextProject ? `前进 ${projectHistoryLabel(nextProject)}` : "没有下一项"}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="前进下一个位置"
              disabled={loading || !nextProject}
              className="h-6 w-6 rounded-md px-0 text-slate-300 hover:bg-slate-800 hover:text-slate-100"
              onClick={() => navigateProjectHistory(1)}
            ><ArrowRight className="h-3.5 w-3.5" /></Button>
          </Tooltip>
        </div>
      ) : null}
      <TerminalProjectTabBar
        isMobileMonitor={isMobileMonitor}
        loading={loading}
        onReorderProjects={onReorderProjects}
        onRequestCreateProject={requestCreateProject}
        onRequestDeleteProject={requestDeleteProject}
        onRequestEditProject={requestEditProject}
        onSelectProject={onSelectProject}
      />
      {activeSession?.source ? (
        <TerminalSourceLink source={activeSession.source} />
      ) : null}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {!isMobileMonitor && activeSession ? (
          <ConversationSessionMetricsPill
            compact
            metrics={agySessionMetrics}
            onHandoff={() => setHandoff(activeSession.terminalSessionId)}
          />
        ) : null}
        {!isMobileMonitor ? (
          <Tooltip content={`全局命令中心 (${commandCenterShortcut})`}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="全局命令中心"
              data-testid="terminal-header-command-center-button"
              className="h-6 shrink-0 gap-1.5 rounded-md border border-slate-800 bg-slate-900/80 px-2 text-[11px] text-slate-300 hover:border-slate-700 hover:bg-slate-800 hover:text-slate-100"
              onClick={() => useCommandCenterStore.getState().openCommandCenter()}
            >
              <Search className="h-3 w-3 text-slate-400" />
              <kbd className="font-mono text-[10px] text-slate-400">
                {commandCenterShortcut}
              </kbd>
            </Button>
          </Tooltip>
        ) : null}
        {!isMobileMonitor ? (
          <TerminalQuickInputPopover
            key={scope}
            apiBase={apiBase}
            token={token}
            connectionName={connectionName}
            activeProject={activeProject}
            activeSession={activeSession}
            disabled={loading}
          />
        ) : null}
        {!isMobileMonitor ? (
          <TerminalWorkspaceServicesPopover
            contextAvailable={Boolean(activeProject?.path)}
            parentProjectId={activeParentProjectId}
            projectId={activeProjectId}
            disabled={loading}
          />
        ) : null}
        {!isMobileMonitor ? <Tooltip content="阅读会话">
          <Button variant="ghost" size="sm" aria-label="阅读会话" disabled={!activeSession}
            className="h-6 shrink-0 gap-1.5 px-2 text-emerald-200"
            onClick={() => { if (activeSession) useTerminalPreviewStore.getState().openConversation({
              scope, sessionId: activeSession.terminalSessionId, panelId: activePanelId ?? null,
            }); }}><BookOpen className="h-3.5 w-3.5" />阅读会话</Button>
        </Tooltip> : null}
        {!isMobileMonitor ? <Tooltip content={sideChat.state.capabilities?.reason ?? "独立只读旁聊（不打断主终端）"}>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="旁聊"
            data-testid="terminal-header-side-chat-button"
            disabled={loading || !activeSession || sideChat.state.loading}
            className={[
              "h-6 shrink-0 gap-1.5 px-2 hover:bg-slate-800",
              sideChat.visible
                ? "bg-slate-800 text-sky-200"
                : "text-violet-200 hover:text-violet-100",
            ].join(" ")}
            onClick={() => { void toggleHeaderSideChat(); }}
          >
            <MessageCircle className="h-3.5 w-3.5" />
            旁聊
            {sideChat.state.unread ? (
              <span aria-label="旁聊有新回复" className="h-1.5 w-1.5 rounded-full bg-sky-400" />
            ) : null}
          </Button>
        </Tooltip> : null}
        {!isMobileMonitor ? <Tooltip content="换 Agent / 交接执行">
          <Button variant="ghost" size="sm" aria-label="换 Agent" disabled={loading || !activeSessionId}
            className="h-6 shrink-0 gap-1.5 px-2 text-sky-200 hover:bg-slate-800 hover:text-sky-100"
            onClick={() => { if (activeSessionId) setHandoff(activeSessionId); }}>
            <ArrowLeftRight className="h-3.5 w-3.5" />换 Agent</Button>
        </Tooltip> : null}
        <Tooltip content="随记">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="随记"
            className="h-6 w-6 shrink-0 rounded-md px-0 text-slate-300 hover:bg-slate-800 hover:text-slate-100"
            onClick={() => useSuijiDrawer.getState().setOpen(true)}
          >
            <NotebookPen className="h-3.5 w-3.5" />
          </Button>
        </Tooltip>
        <Tooltip content="定时任务">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="定时任务"
            className="h-6 w-6 shrink-0 rounded-md px-0 text-slate-300 hover:bg-slate-800 hover:text-slate-100"
            onClick={() => enterScheduledTasks()}
          >
            <CalendarClock className="h-3.5 w-3.5" />
          </Button>
        </Tooltip>
        <RuntimeStatusEntry
          iconOnly
          className="h-6 w-6 border-slate-700 bg-slate-900 text-slate-300"
        />
        {!isMobileMonitor ? (
          <DropdownMenu>
            <Tooltip align="end" content="更多操作">
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="More actions"
                  className="h-6 w-6 shrink-0 rounded-md px-0 text-slate-300 hover:bg-slate-800 hover:text-slate-100"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </Button>
              </DropdownMenuTrigger>
            </Tooltip>
            <DropdownMenuContent align="end" className="min-w-40">
              <DropdownMenuItem disabled={loading || !activeSessionId} onSelect={() => setHandoff(activeSessionId)}>换 Agent / 交接…</DropdownMenuItem>
              <DropdownMenuGroup>
                <DropdownMenuItem data-testid="menu-start-code-review" disabled={loading || !activeSession || codeReviewAction?.pending || reviewBusy} onSelect={handleSelectCodeReview}>
                  {reviewAgain ? "重新 Review" : "代码 Review"}
                </DropdownMenuItem>
                {latestReview ? <DropdownMenuItem onSelect={() => useTerminalPreviewStore.getState().openCodeReview({ scope, reviewId: latestReview.reviewId })}>审查报告</DropdownMenuItem> : null}
              </DropdownMenuGroup>
              {tunnelBindingItems}
              {window.electronAPI?.isElectron && <DropdownMenuItem onSelect={() => useTunnelStore.getState().setOpen(true)}>端口与隧道</DropdownMenuItem>}
              {openCodexQuota ? (
                <DropdownMenuItem onSelect={openCodexQuota}>
                  订阅额度
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem
                disabled={loading || !activeProjectId}
                onSelect={() => {
                  if (activeProjectId) {
                    useTerminalPreviewStore
                      .getState()
                      .openPreview(activeProjectId);
                  }
                }}
              >
                <Eye className="h-4 w-4" />
                Preview
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => {
                  const browserBaseUrl = ["http:", "https:"].includes(
                    window.location.protocol,
                  )
                    ? window.location.origin
                    : apiBase;
                  const url = new URL(
                    "/prototypes",
                    browserBaseUrl || window.location.origin,
                  );
                  if (activeProjectId) {
                    url.searchParams.set("project", activeProjectId);
                  }
                  if (window.electronAPI?.openExternal) {
                    void window.electronAPI.openExternal(url.toString());
                    return;
                  }
                  window.open(url.toString(), "_blank", "noopener,noreferrer");
                }}
              >
                <ExternalLink className="h-4 w-4" />
                Open Prototypes
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!activeSession?.terminalSessionId}
                onSelect={() => {
                  if (activeSession?.terminalSessionId) {
                    openHistoryDrawer();
                  }
                }}
              >
                <Copy className="h-4 w-4" />
                Copy terminal output…
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={loading || sharing || !activePanelId}
                onSelect={() => {
                  void shareActivePanel();
                }}
              >
                <Share2 className="h-4 w-4" />
                {sharing ? "正在创建快照…" : "分享终端快照"}
              </DropdownMenuItem>
              {(activeSession?.tmuxSessionName || hostedRecovery) && <DropdownMenuItem
                disabled={
                  recoveringAgent || !canRecoverAgent
                }
                onSelect={() => {
                  void recoverActiveAgent();
                }}
              >
                <RefreshCw className="h-4 w-4" />
                {recoveringAgent ? "Recovering agent…" : "Recover agent"}
              </DropdownMenuItem>}
              <DropdownMenuItem
                onSelect={() => {
                  setDiagnosticLogOpen(true);
                }}
              >
                <ClipboardList className="h-4 w-4" />
                日志上报
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => {
                  setStatusLookupOpen(true);
                }}
              >
                <Activity className="h-4 w-4" />
                状态查询
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
      {agentProfiles.length > 0 ? (
        <CodeReviewLaunchDialog
          open={reviewDialogOpen}
          onOpenChange={setReviewDialogOpen}
          profiles={agentProfiles}
          defaultProfileId={defaultCodeReviewProfileId}
          reviewAgain={reviewAgain}
          pending={Boolean(codeReviewAction?.pending)}
          onConfirm={startCodeReview}
        />
      ) : null}
    </div>
  );
}
