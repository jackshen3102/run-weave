import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import {
  findProviderSnapshot,
  useAgentProviders,
} from "../../../features/agent-providers/use-agent-providers";
import { ContextHandoffDialog } from "./context-handoff-dialog";
import { useSideChat } from "../../../features/side-chat/use-side-chat";
import { useMemoizedFn } from "ahooks";
import { useOverlayRef } from "../../../features/overlay/use-overlay-ref";
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
} from "react";
import { createPortal } from "react-dom";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import type { CloseTerminalSessionChildSummary } from "@runweave/shared/terminal/task";
import { aggregateProgramStatus } from "@runweave/shared/terminal/program-status";
import { CheckCircle2, Copy, CornerDownRight, FolderInput, GitBranch, GitFork, MessageCircle, PanelsTopLeft, Pencil, X } from "lucide-react";
import {
  EMPTY_TERMINAL_PROJECTS,
  EMPTY_TERMINAL_SESSIONS,
  useTerminalProjectsQuery,
  useTerminalSessionsQuery,
} from "../../../features/terminal/queries/workspace";
import {
  EMPTY_TERMINAL_TASKS,
  useTerminalSubtasksQuery,
} from "../../../features/terminal/queries/tasks";
import type {
  ParentSubtaskBadgeSummary,
  SubtaskChildTabMeta,
} from "../../../features/terminal/subtasks/tab-grouping";
import { SubtaskTabBadgePopover } from "../subtasks/tab-badge-popover";
import { useForkTerminalAgent } from "../../../features/terminal/use-fork-agent";
import { formatTerminalSessionName } from "../../../features/terminal/state/session-name";
import { programStatusLabels } from "../../../features/terminal/state/program-status";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import { Button } from "../../ui/button";
import { ShimmerText } from "../../ui/shimmer-text";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "../../ui/context-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";

import { TerminalTabStateCard } from "./session-tab-state-card";

export interface TerminalSessionTabSubtaskContext {
  badgeSummary?: ParentSubtaskBadgeSummary;
  childMeta?: SubtaskChildTabMeta;
  isDeliverToSourceChild: boolean;
}

export function TerminalSessionTab({
  session,
  isDragging,
  isMobileMonitor,
  panelCount,
  subtask,
  onSelectSession,
  onRequestCloseSession,
  onRequestEditAlias,
  onMoveSession,
  onPanelSplitEnabledChange,
  onToggleDone,
}: {
  session: TerminalSessionListItem;
  isDragging: boolean;
  isMobileMonitor: boolean;
  panelCount: number;
  subtask?: TerminalSessionTabSubtaskContext;
  onSelectSession: (terminalSessionId: string) => void;
  onRequestCloseSession: (terminalSessionId: string) => void;
  onRequestEditAlias: (session: TerminalSessionListItem) => void;
  onMoveSession: (terminalSessionId: string, projectId: string) => Promise<void>;
  onPanelSplitEnabledChange: (enabled: boolean) => void;
  onToggleDone: (done: boolean) => void;
}) {
  const { apiBase, token, scope } = useTerminalRuntime();
  const agentProviders = useAgentProviders(apiBase, token, scope);
  const [handoff, setHandoff] = useState(false);
  const projects = useTerminalProjectsQuery().data ?? EMPTY_TERMINAL_PROJECTS;
  const allSessions = useTerminalSessionsQuery().data ?? EMPTY_TERMINAL_SESSIONS;
  const allSubtasks =
    useTerminalSubtasksQuery(!isMobileMonitor).data ?? EMPTY_TERMINAL_TASKS;
  const moveTargets = projects.filter((project) => project.projectId !== session.projectId);
  const activeSessionId = useTerminalWorkspaceStore(
    (state) => state.activeSessionId,
  );
  const { fork, pending: forking } = useForkTerminalAgent(session.terminalSessionId);
  const mutationLoading = useTerminalWorkspaceStore((state) => state.loading);
  const workspace = useTerminalWorkspaceStore(state => state.panelWorkspaceBySessionId[session.terminalSessionId]);
  const activePanel = workspace?.panels.find(panel => panel.panelId === workspace.activePanelId);
  const programStatus = session.status === "running"
    ? workspace ? aggregateProgramStatus(workspace.panels) : session.programStatus
    : undefined;
  const hasBellMarker = useTerminalWorkspaceStore(
    (state) => state.bellMarkers[session.terminalSessionId],
  );
  const hasCompletion = useTerminalWorkspaceStore(
    (state) => state.completionMarkers[session.terminalSessionId],
  );
  const terminalState = useTerminalWorkspaceStore(
    (state) => state.terminalStateBySessionId[session.terminalSessionId],
  ) ?? session.terminalState;
  const forkState = panelCount <= 1
    ? terminalState ?? activePanel?.terminalState ?? session.terminalState
    : activePanel?.terminalState;
  const forkProviderSnapshot = findProviderSnapshot(
    agentProviders.data,
    forkState?.agent,
  );
  const canFork =
    session.status === "running" &&
    forkState?.state === "agent_idle" &&
    (forkProviderSnapshot
      ? forkProviderSnapshot.capabilities.fork?.status === "available"
      : forkState?.agent === "codex");
  const isActive = session.terminalSessionId === activeSessionId;
  const isDone = Boolean(session.doneAt);
  const hasBell = !isActive && Boolean(hasBellMarker);
  const panelSplitEnabled = session.panelSplitEnabled;
  const tabRef = useRef<HTMLDivElement | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailsPosition, setDetailsPosition] = useState<{
    left: number;
    top: number;
  } | null>(null);
  const sideChatPanelId = useTerminalWorkspaceStore((state) =>
    state.activePanelIdBySessionId[session.terminalSessionId]
    ?? state.panelWorkspaceBySessionId[session.terminalSessionId]?.activePanelId
    ?? session.activePanelId ?? null,
  );
  const sideChat = useSideChat(session.terminalSessionId, sideChatPanelId);
  const copyTerminalId = useMemoizedFn(async () => {
    try {
      await navigator.clipboard.writeText(session.terminalSessionId);
    } catch {
      useTerminalWorkspaceStore.getState().setRequestError("复制终端 ID 失败，请重试。");
    }
  });
  const openSideChat = useMemoizedFn(async () => {
    onSelectSession(session.terminalSessionId);
    await sideChat.model.open();
    if (!sideChat.model.navigation.visible && sideChat.model.state.error) {
      useTerminalWorkspaceStore.getState().setRequestError(sideChat.model.state.error);
    }
  });
  const originalDisplayName = formatTerminalSessionName({
    alias: session.alias,
    cwd: session.cwd,
    activeCommand: session.activeCommand,
  });
  const displayName = sideChat.visible ? `旁聊 · ${originalDisplayName}` : originalDisplayName;
  const isReviewerSession =
    session.source?.type === "terminal" &&
    session.source.relation === "code-review";
  const isDeliverToSourceChild = Boolean(subtask?.isDeliverToSourceChild);
  const subtaskLaunchDisabledReason = isDeliverToSourceChild
    ? "受控子任务终端内禁止再次派发二级子任务"
    : isReviewerSession
      ? "独立代码 Review 终端不支持派发子任务"
      : session.status !== "running"
        ? "仅运行中的终端可派发子任务"
        : null;
  const handleCloseButtonClick = useMemoizedFn(async () => {
    await sideChat.model.discover();
    const hasActiveSideChat = Boolean(
      (sideChat.model.navigation.chatId &&
        sideChat.state.snapshot?.sideChat.status !== "ended") ||
        sideChat.model.state.capabilities?.activeSideChatId,
    );
    const liveSessionIds = new Set(allSessions.map((item) => item.terminalSessionId));
    const liveChildren: CloseTerminalSessionChildSummary[] = allSubtasks
      .filter(
        (task) =>
          task.deliverToSource === true &&
          task.sourceTerminalSessionId === session.terminalSessionId &&
          Boolean(task.terminalSessionId && liveSessionIds.has(task.terminalSessionId)),
      )
      .map((task) => ({
        taskId: task.taskId,
        terminalSessionId: task.terminalSessionId!,
        control: task.control,
        goal: task.goal,
        phase: task.phase,
      }));
    if (!hasActiveSideChat && liveChildren.length === 0) {
      onRequestCloseSession(session.terminalSessionId);
      return;
    }
    useTerminalWorkspaceStore.getState().setSessionPendingClose({
      terminalSessionId: session.terminalSessionId,
      hasActiveSideChat,
      children: liveChildren,
      changeWarning: null,
    });
  });
  const isWorking =
    programStatus?.source === "osc"
      ? programStatus.state === "working"
      : terminalState?.state === "agent_running";
  const reportStatus = programStatus?.source === "osc" ? programStatus : undefined;
  const outcome = reportStatus && (reportStatus.state === "blocked" || reportStatus.state === "done" || reportStatus.state === "error")
    ? reportStatus.state : undefined;
  const disablePanelSplitToggle = panelSplitEnabled && panelCount > 1;
  const showStateDetails =
    !isMobileMonitor && (Boolean(programStatus || terminalState) || session.status === "exited");
  const openDetails = (): void => {
    if (showStateDetails) {
      const rect = tabRef.current?.getBoundingClientRect();
      if (rect) {
        setDetailsPosition({
          left: Math.min(rect.left, window.innerWidth - 272),
          top: rect.bottom + 4,
        });
      }
      setDetailsOpen(true);
    }
  };
  const closeDetailsOnBlur = (event: FocusEvent<HTMLDivElement>): void => {
    const relatedTarget = event.relatedTarget;
    if (
      relatedTarget instanceof Node &&
      event.currentTarget.contains(relatedTarget)
    ) {
      return;
    }
    setDetailsOpen(false);
  };

  const tab = (
    <div
      ref={tabRef}
      onMouseEnter={openDetails}
      onPointerEnter={openDetails}
      onMouseLeave={() => {
        setDetailsOpen(false);
      }}
      onPointerLeave={() => {
        setDetailsOpen(false);
      }}
      onFocusCapture={openDetails}
      onBlurCapture={closeDetailsOnBlur}
      data-terminal-done={isDone ? "true" : undefined}
      data-subtask-child={subtask?.childMeta ? "true" : undefined}
      data-subtask-temp-active={subtask?.childMeta?.isTemporaryActive ? "true" : undefined}
      className={[
        "relative flex h-full shrink-0 items-center gap-1.5 border-r border-slate-800 pl-2 pr-2.5 transition-opacity",
        subtask?.childMeta ? "bg-slate-900/25 pl-2.5" : "",
        isDragging
          ? "bg-sky-500/20 text-slate-50 opacity-90"
          : isActive
            ? "overflow-hidden bg-slate-900/35 text-slate-50 before:absolute before:inset-x-0 before:bottom-0 before:h-0.5 before:bg-sky-500"
            : isDone
              ? "text-slate-500 opacity-70 hover:bg-slate-900/45 hover:text-slate-300 hover:opacity-100"
              : "text-slate-300 hover:bg-slate-900/45 hover:text-slate-100",
      ].join(" ")}
    >
      <button
        type="button"
        aria-label={isDone ? `${displayName}（已完成）` : displayName}
        aria-description={reportStatus && programStatusLabels[reportStatus.state]}
        data-terminal-session-id={session.terminalSessionId}
        className={[
          "inline-flex h-full min-w-0 max-w-[220px] items-center gap-1.5 py-0 text-xs",
          isActive
            ? isDone
              ? "text-slate-200"
              : "text-slate-50"
            : isDone
              ? "text-slate-500"
              : "text-slate-200",
        ].join(" ")}
        onMouseEnter={openDetails}
        onPointerEnter={openDetails}
        onFocus={openDetails}
        onClick={() => {
          onSelectSession(session.terminalSessionId);
        }}
      >
        {subtask?.childMeta ? (
          <CornerDownRight
            aria-label="同工作区子任务终端"
            className="size-3 shrink-0 text-sky-400/80"
          />
        ) : null}
        {isDone ? (
          <CheckCircle2
            aria-label="已标记完成"
            className="size-3 shrink-0 text-emerald-500/80"
          />
        ) : null}
        {isWorking ? (
          <ShimmerText
            className="truncate shimmer-invert"
            style={
              {
                "--shimmer-duration": "4000",
                "--shimmer-repeat-delay": "300",
              } as CSSProperties
            }
          >
            {displayName}
          </ShimmerText>
        ) : (
          <span className="truncate">{displayName}</span>
        )}
        {outcome ? (
          <span className={`shrink-0 text-[10px] ${outcome === "error" ? "text-rose-400" : outcome === "blocked" ? "text-amber-400" : "text-emerald-400"}`}>
            {programStatusLabels[outcome]}
          </span>
        ) : null}
        <span
          aria-hidden="true"
          className={[
            "h-1.5 w-1.5 shrink-0 rounded-full",
            hasBell
              ? "bg-amber-400"
              : hasCompletion
                ? "bg-emerald-400"
                : "bg-transparent",
          ].join(" ")}
        />
        {sideChat.state.unread ? <span aria-label="旁聊有新回复" className="size-1.5 shrink-0 rounded-full bg-primary" /> : null}
      </button>
      {!isMobileMonitor && subtask?.badgeSummary ? (
        <SubtaskTabBadgePopover
          summary={subtask.badgeSummary}
          onSelectSession={onSelectSession}
        />
      ) : null}
      {!isMobileMonitor ? (
        <button
          type="button"
          className={[
            "flex h-4 w-4 items-center justify-center rounded-sm transition-colors",
            isActive
              ? "text-slate-400 hover:text-slate-100"
              : "text-slate-500 hover:text-slate-200",
          ].join(" ")}
          aria-label={`Close terminal ${displayName}`}
          onClick={() => {
            void handleCloseButtonClick();
          }}
        >
          <X className="h-3 w-3" />
        </button>
      ) : null}
    </div>
  );

  const detailsOverlayRef = useOverlayRef<HTMLDivElement>();
  const detailsCard =
    showStateDetails && detailsOpen && detailsPosition
      ? createPortal(
          <div
            ref={detailsOverlayRef}
            className="pointer-events-none z-50 w-64 rounded-md border border-slate-700 bg-slate-950/95 p-3 text-slate-100 shadow-xl"
            style={{
              position: "fixed",
              left: detailsPosition.left,
              top: detailsPosition.top,
            }}
          >
            <TerminalTabStateCard
              session={session}
              terminalState={
                panelCount > 1 && activePanel && activePanel.panelId !== "default"
                  ? activePanel.terminalState ?? terminalState
                  : terminalState ?? activePanel?.terminalState
              }
              programStatus={activePanel ? activePanel.programStatus : programStatus}
            />
          </div>,
          document.body,
        )
      : null;

  if (isMobileMonitor) {
    return tab;
  }

  return (
    <>
      {handoff && <ContextHandoffDialog key={scope + session.terminalSessionId} id={session.terminalSessionId} close={() => setHandoff(false)} />}
      <ContextMenu>
        <ContextMenuTrigger asChild>{tab}</ContextMenuTrigger>
        <ContextMenuContent className="w-56">
          <ContextMenuItem
            className="gap-2"
            disabled={mutationLoading}
            onSelect={() => {
              onToggleDone(!isDone);
            }}
          >
            <CheckCircle2
              className={isDone ? "h-4 w-4 text-emerald-400" : "h-4 w-4"}
            />
            {isDone ? "取消已完成标记" : "标记为已完成"}
          </ContextMenuItem>
          <ContextMenuItem
            className="gap-2"
            onSelect={() => { void copyTerminalId(); }}
          >
            <Copy className="h-4 w-4" />
            复制终端 ID
          </ContextMenuItem>
          <ContextMenuItem className="gap-2" disabled={sideChat.state.loading}
            title={sideChat.state.capabilities?.reason ?? "独立消息旁聊"}
            onSelect={() => { void openSideChat(); }}>
            <MessageCircle className="size-4" />
            旁聊{sideChat.state.unread ? " · 新回复" : ""}
          </ContextMenuItem>
          <ContextMenuItem disabled={mutationLoading} onSelect={() => setHandoff(true)}>换 Agent / 交接…</ContextMenuItem>
          <ContextMenuItem
            className="gap-2"
            data-testid="tab-context-dispatch-subtask"
            disabled={mutationLoading || Boolean(subtaskLaunchDisabledReason)}
            title={subtaskLaunchDisabledReason ?? "在当前同工作区下派发自动回传子任务"}
            onSelect={() => {
              if (subtaskLaunchDisabledReason) return;
              useTerminalWorkspaceStore
                .getState()
                .openSubtaskLaunch(session.terminalSessionId);
            }}
          >
            <GitBranch className="h-4 w-4" />
            派发子任务…
          </ContextMenuItem>
          {(session.tmuxSessionName || forkState?.agent === "codex") && <ContextMenuItem className="gap-2" disabled={!canFork || forking || mutationLoading}
            title={canFork ? undefined : "请等待当前 Codex 会话空闲后再 Fork"}
            onSelect={() => { void fork(); }}>
            <GitFork className="h-4 w-4" />
            {forking ? "正在 Fork Codex…" : "Fork Thread"}
          </ContextMenuItem>}
          <ContextMenuItem
            className="gap-2"
            onSelect={() => {
              onRequestEditAlias(session);
            }}
          >
            <Pencil className="h-4 w-4" />
            Rename Alias
          </ContextMenuItem>
          <ContextMenuSub>
            <ContextMenuSubTrigger className="gap-2" disabled={mutationLoading || moveTargets.length === 0}>
              <FolderInput className="h-4 w-4" />
              移动到项目
            </ContextMenuSubTrigger>
            <ContextMenuSubContent className="max-h-80 overflow-y-auto">
              <ContextMenuGroup>
              <ContextMenuLabel>保留进程、对话和当前目录</ContextMenuLabel>
              {moveTargets.map((project) => (
                <ContextMenuItem key={project.projectId} onSelect={() => {
                  void onMoveSession(session.terminalSessionId, project.projectId);
                }}>
                  {project.name}
                </ContextMenuItem>
              ))}
              </ContextMenuGroup>
            </ContextMenuSubContent>
          </ContextMenuSub>
          {session.tmuxSessionName && <ContextMenuItem
            aria-disabled={disablePanelSplitToggle ? true : undefined}
            className={[
              "gap-2",
              disablePanelSplitToggle
                ? "text-muted-foreground opacity-50 focus:bg-transparent focus:text-muted-foreground"
                : "",
            ].join(" ")}
            title={
              disablePanelSplitToggle
                ? "Close extra panels before disabling panel split."
                : undefined
            }
            onSelect={(event) => {
              if (disablePanelSplitToggle) {
                event.preventDefault();
                return;
              }
              onPanelSplitEnabledChange(!panelSplitEnabled);
            }}
          >
            <PanelsTopLeft className="h-4 w-4" />
            {panelSplitEnabled ? "Disable Panel Split" : "Enable Panel Split"}
          </ContextMenuItem>}
        </ContextMenuContent>
      </ContextMenu>
      {detailsCard}
    </>
  );
}

export function TerminalSessionAliasDialog({
  open,
  loading,
  session,
  onClose,
  onSubmit,
}: {
  open: boolean;
  loading: boolean;
  session: TerminalSessionListItem | null;
  onClose: () => void;
  onSubmit: (alias: string) => Promise<void>;
}) {
  const [alias, setAlias] = useState("");

  useEffect(() => {
    if (!open) {
      return;
    }
    setAlias(session?.alias ?? "");
  }, [open, session?.alias]);

  if (!open || !session) {
    return null;
  }

  const fallbackName = formatTerminalSessionName({
    cwd: session.cwd,
    activeCommand: session.activeCommand,
  });
  const submit = async (): Promise<void> => {
    await onSubmit(alias);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !loading) {
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Rename Terminal</DialogTitle>
          <DialogDescription className="truncate">
            {fallbackName}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <Label htmlFor="terminal-alias">Alias</Label>
          <Input
            id="terminal-alias"
            value={alias}
            maxLength={80}
            autoFocus
            placeholder="coder"
            onChange={(event) => setAlias(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void submit();
              }
            }}
          />
          <p className="text-xs text-muted-foreground">
            Leave empty to use the default terminal name.
          </p>
        </div>
        <DialogFooter>
          <Button
            type="button"
            disabled={loading}
            onClick={() => {
              void submit();
            }}
          >
            {loading ? "Saving..." : "Save Alias"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
