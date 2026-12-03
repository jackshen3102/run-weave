import type { AgyAgentContext } from "@runweave/shared/terminal/agy-agent";
import type { ClaudeAgentContext } from "@runweave/shared/terminal/claude-agent";
import { invalidateTerminalInput } from "../runtime/input-admission";
import type { PiAgentContext } from "@runweave/shared/terminal/pi-agent";
import type { TerminalLastThreadStatus } from "@runweave/shared/terminal/session";
import type { TerminalProgramStatus } from "@runweave/shared/terminal/program-status";
import type {
  TerminalAgentKind,
  TerminalState,
} from "@runweave/shared/terminal/state";
import type { TerminalRuntimeMetadata } from "../store/store";
import type {
  RuntimeTerminalSessionRecord,
  TerminalSessionRecord,
} from "./records";
import { isExistingDirectory } from "./path";
import { getAgentForCommand } from "../state/terminal-state-service";
import { shouldKeepNodeWrappedActiveCommand } from "../tmux/node-wrapped-command";
import { recordLifecycleTrace, snapshotTraceProjectionForManager } from "../state/terminal-state-trace";
import { TerminalManagerAgentActivityRuntime } from "./agent-activity-runtime";

const MAX_RECENTLY_DELETED_TERMINALS = 2_000;

export class TerminalManagerSessionRuntime extends TerminalManagerAgentActivityRuntime {
  private readonly recentlyDeletedTerminalProjects = new Map<string, string | null>();

  getKnownTerminalProjectId(terminalSessionId: string): string | null | undefined {
    const live = this.sessions.get(terminalSessionId);
    if (live) return live.projectId ?? null;
    return this.recentlyDeletedTerminalProjects.get(terminalSessionId);
  }

  __mutateSessionProgramStatusInternal(terminalSessionId: string, status?: Omit<TerminalProgramStatus, "source">): boolean {
    const session = this.sessions.get(terminalSessionId);
    if (!session || session.runtimeKind !== "pty" || session.status !== "running") return false;
    const previous = session.oscProgramStatus;
    if (previous?.state === status?.state && previous?.kind === status?.kind) return false;
    session.oscProgramStatus = status && { ...status, source: "osc", observedAt: status.observedAt ?? new Date().toISOString() };
    this.observer.onPanelProgramStatusChanged?.(session);
    return true;
  }

  markExited(terminalSessionId: string, exitCode?: number): void {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return;
    }

    const previousProjection = snapshotTraceProjectionForManager(this, terminalSessionId);
    invalidateTerminalInput(session);
    session.status = "exited";
    this.observer.onSessionExited?.(session.id);
    this.stateCoordinator?.handleSessionExited(session.id);
    session.exitCode = exitCode;
    const lastActivityAt = this.touchSessionActivity(session, "immediate");
    void this.sessionStore.updateSessionExit({
      terminalSessionId,
      status: "exited",
      lastActivityAt: lastActivityAt.toISOString(),
      exitCode,
    });
    recordLifecycleTrace(this, terminalSessionId, "session_exit", previousProjection, {
      agent: null, targetState: "shell_idle", nowMs: lastActivityAt.getTime(), emittedEventKinds: ["terminal_state_changed"],
    });
  }

  markRunning(terminalSessionId: string): void {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return;
    }

    invalidateTerminalInput(session);
    session.status = "running";
    session.exitCode = undefined;
    const lastActivityAt = this.touchSessionActivity(session, "immediate");
    void this.sessionStore.updateSessionStatus({
      terminalSessionId,
      status: "running",
      lastActivityAt: lastActivityAt.toISOString(),
      exitCode: undefined,
    });
  }

  async updateSessionMetadata(
    terminalSessionId: string,
    metadata: {
      cwd: string;
      activeCommand: string | null;
    },
  ): Promise<TerminalSessionRecord | undefined> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return undefined;
    }

    if (metadata.cwd !== session.cwd && !isExistingDirectory(metadata.cwd)) {
      return session;
    }

    const runningPanels = this.listPanels(terminalSessionId).filter((panel) => panel.status === "running");
    const runningPanelCount = runningPanels.length;
    const baseExistingCommand = (runningPanelCount === 1 ? runningPanels[0]!.activeCommand : null) ?? session.activeCommand;
    const guardedActiveCommand = shouldKeepNodeWrappedActiveCommand(baseExistingCommand, { activeCommand: metadata.activeCommand, activeCommandSource: "pane_current_command" }) ? baseExistingCommand : metadata.activeCommand;
    const nextActiveCommand = runningPanelCount > 1 ? null : guardedActiveCommand;

    if (
      session.cwd === metadata.cwd &&
      session.activeCommand === nextActiveCommand
    ) {
      return session;
    }

    const previous = {
      cwd: session.cwd,
      activeCommand: session.activeCommand,
    };

    if (runningPanelCount === 0) {
      await this.observeActiveCommand(
        terminalSessionId,
        session.activeCommand,
        nextActiveCommand,
      );
    }
    session.cwd = metadata.cwd;
    invalidateTerminalInput(session);
    session.activeCommand = nextActiveCommand;
    const storedThreadProvider =
      session.threadProvider ?? (session.threadId ? "codex" : undefined);
    const shouldClearAgentThreadMetadata =
      Boolean(session.threadId || session.preview) &&
      getAgentForCommand(nextActiveCommand) !== storedThreadProvider;
    const clearedThreadId = shouldClearAgentThreadMetadata
      ? session.threadId
      : undefined;
    if (shouldClearAgentThreadMetadata) {
      this.clearAgentThreadMetadata(session);
    }
    const lastActivityAt = this.touchSessionActivity(session, "immediate");
    await this.sessionStore.updateSessionMetadata({
      terminalSessionId,
      cwd: metadata.cwd,
      activeCommand: nextActiveCommand,
      lastActivityAt: lastActivityAt.toISOString(),
    });
    if (shouldClearAgentThreadMetadata) {
      if (clearedThreadId) {
        await this.updateSessionLastThread(
          terminalSessionId,
          clearedThreadId,
          "idle",
          new Date(),
          storedThreadProvider,
        );
      }
      await this.persistClearedAgentThreadMetadata(terminalSessionId);
    }
    this.observer.onMetadataChanged?.({
      terminalSessionId,
      projectId: session.projectId,
      session,
      previous,
      next: {
        cwd: session.cwd,
        activeCommand: session.activeCommand,
      },
    });
    return session;
  }

  async updateSessionLaunch(
    terminalSessionId: string,
    launch: {
      command: string;
      args: string[];
    },
  ): Promise<TerminalSessionRecord | undefined> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return undefined;
    }

    const nextArgs = [...launch.args];
    const commandUnchanged = session.command === launch.command;
    const argsUnchanged =
      session.args.length === nextArgs.length &&
      session.args.every((arg, index) => arg === nextArgs[index]);
    if (commandUnchanged && argsUnchanged) {
      return session;
    }

    session.command = launch.command;
    session.args = nextArgs;
    const storedThreadProvider =
      session.threadProvider ?? (session.threadId ? "codex" : undefined);
    const shouldClearAgentThreadMetadata =
      Boolean(session.threadId || session.preview) &&
      getAgentForCommand(launch.command) !== storedThreadProvider;
    const clearedThreadId = shouldClearAgentThreadMetadata
      ? session.threadId
      : undefined;
    if (shouldClearAgentThreadMetadata) {
      this.clearAgentThreadMetadata(session);
    }
    await this.sessionStore.updateSessionLaunch({
      terminalSessionId,
      command: launch.command,
      args: nextArgs,
    });
    if (shouldClearAgentThreadMetadata) {
      if (clearedThreadId) {
        await this.updateSessionLastThread(
          terminalSessionId,
          clearedThreadId,
          "idle",
          new Date(),
          storedThreadProvider,
        );
      }
      await this.persistClearedAgentThreadMetadata(terminalSessionId);
    }
    return session;
  }

  private clearAgentThreadMetadata(
    session: RuntimeTerminalSessionRecord,
  ): void {
    delete session.threadId;
    delete session.threadProvider;
    delete session.preview;
  }

  private async persistClearedAgentThreadMetadata(
    terminalSessionId: string,
  ): Promise<void> {
    await this.sessionStore.updateSessionThreadId({
      terminalSessionId,
      threadId: null,
      provider: null,
    });
    await this.sessionStore.updateSessionPreview({
      terminalSessionId,
      preview: null,
    });
  }

  async updateSessionAlias(
    terminalSessionId: string,
    alias: string | null,
  ): Promise<TerminalSessionRecord | undefined> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return undefined;
    }

    const nextAlias = alias?.trim() || null;
    await this.sessionStore.updateSessionAlias({
      terminalSessionId,
      alias: nextAlias,
    });
    session.alias = nextAlias;
    return session;
  }

  async clearSessionSource(
    terminalSessionId: string,
  ): Promise<TerminalSessionRecord | undefined> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return undefined;
    }
    if (session.source === undefined) {
      return session;
    }
    await this.sessionStore.clearSessionSource(terminalSessionId);
    delete session.source;
    return session;
  }

  async setSessionPinned(
    terminalSessionId: string,
    pinned: boolean,
  ): Promise<TerminalSessionRecord | undefined> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) return undefined;
    session.pinnedAt = await this.sessionStore.setSessionPinned(terminalSessionId, pinned);
    return session;
  }

  async setSessionDone(terminalSessionId: string, done: boolean): Promise<TerminalSessionRecord | undefined> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) return undefined;
    const nextDoneAt = done ? (session.doneAt ?? new Date().toISOString()) : null;
    if ((session.doneAt ?? null) !== nextDoneAt) {
      session.doneAt = nextDoneAt;
      await this.sessionStore.setSessionDone(terminalSessionId, nextDoneAt);
      this.observer.onSessionDoneChanged?.({ terminalSessionId: session.id, projectId: session.projectId, doneAt: nextDoneAt });
    }
    if (done) await this.acknowledgeSessionCompletion(terminalSessionId, session.completionRevision);
    return session;
  }

  async updateSessionPanelSplitEnabled(
    terminalSessionId: string,
    panelSplitEnabled: boolean,
  ): Promise<TerminalSessionRecord | undefined> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return undefined;
    }
    if (session.panelSplitEnabled === panelSplitEnabled) {
      return session;
    }
    session.panelSplitEnabled = panelSplitEnabled;
    await this.sessionStore.updateSessionPanelSplitEnabled({
      terminalSessionId,
      panelSplitEnabled,
    });
    return session;
  }

  async updateSessionThreadId(
    terminalSessionId: string,
    threadId: string | null,
    provider: TerminalAgentKind | null = null,
    pi?: PiAgentContext,
    claude?: ClaudeAgentContext,
    agy?: AgyAgentContext,
  ): Promise<TerminalSessionRecord | undefined> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return undefined;
    }

    const nextThreadId = threadId?.trim() || undefined;
    const nextProvider = nextThreadId
      ? (provider ??
        session.threadProvider ??
        (session.threadId === nextThreadId ? "codex" : undefined))
      : undefined;
    if (
      !pi && !claude && !agy && session.threadId === nextThreadId &&
      session.threadProvider === nextProvider
    ) {
      return session;
    }

    if (pi) session.pi = pi;
    if (claude) session.claude = claude;
    if (agy) session.agy = agy;
    invalidateTerminalInput(session);
    if (nextThreadId) {
      session.threadId = nextThreadId;
      session.threadProvider = nextProvider;
    } else {
      delete session.threadId;
      delete session.threadProvider;
    }
    await this.sessionStore.updateSessionThreadId({
      terminalSessionId,
      threadId: nextThreadId ?? null,
      provider: nextProvider ?? null,
      ...(pi ? { pi } : {}),
      ...(claude ? { claude } : {}),
      ...(agy ? { agy } : {}),
    });
    return session;
  }

  async updateSessionPreview(
    terminalSessionId: string,
    preview: string | null,
  ): Promise<TerminalSessionRecord | undefined> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return undefined;
    }

    const nextPreview = preview?.trim() || undefined;
    if (session.preview === nextPreview) {
      return session;
    }

    if (nextPreview) {
      session.preview = nextPreview;
    } else {
      delete session.preview;
    }
    await this.sessionStore.updateSessionPreview({
      terminalSessionId,
      preview: nextPreview ?? null,
    });
    return session;
  }

  async updateSessionLastThread(
    terminalSessionId: string,
    threadId: string,
    status: TerminalLastThreadStatus,
    updatedAt = new Date(),
    provider?: TerminalAgentKind,
  ): Promise<TerminalSessionRecord | undefined> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return undefined;
    }

    const nextThreadId = threadId.trim();
    if (!nextThreadId) {
      return session;
    }

    const nextProvider =
      provider ??
      session.threadProvider ??
      (session.threadId === nextThreadId ? "codex" : undefined);
    if (!nextProvider) {
      return session;
    }

    if (
      session.lastThreadId === nextThreadId &&
      session.lastThreadProvider === nextProvider &&
      session.lastThreadStatus === status &&
      session.lastThreadUpdatedAt?.getTime() === updatedAt.getTime()
    ) {
      return session;
    }

    session.lastThreadId = nextThreadId;
    session.lastThreadProvider = nextProvider;
    session.lastThreadStatus = status;
    session.lastThreadUpdatedAt = updatedAt;
    await this.sessionStore.updateSessionLastThread({
      terminalSessionId,
      threadId: nextThreadId,
      provider: nextProvider,
      status,
      updatedAt: updatedAt.toISOString(),
    });
    return session;
  }

  async clearSessionConversation(terminalSessionId: string): Promise<boolean> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return false;
    }
    const hasConversation = Boolean(
      session.threadId ||
      session.threadProvider ||
      session.preview ||
      session.lastThreadId ||
      session.lastThreadProvider ||
      session.lastThreadStatus ||
      session.lastThreadUpdatedAt ||
      session.latestReply,
    );
    if (!hasConversation) {
      return false;
    }
    invalidateTerminalInput(session);
    delete session.threadId;
    delete session.threadProvider;
    delete session.preview;
    delete session.lastThreadId;
    delete session.lastThreadProvider;
    delete session.lastThreadStatus;
    delete session.lastThreadUpdatedAt;
    delete session.latestReply;
    await this.sessionStore.clearSessionConversation(terminalSessionId);
    return true;
  }

  async updateRuntimeMetadata(
    terminalSessionId: string,
    metadata: TerminalRuntimeMetadata,
  ): Promise<TerminalSessionRecord | undefined> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return undefined;
    }

    session.ptyHost = metadata.ptyHost;
    session.runtimeKind = metadata.runtimeKind;
    session.tmuxSessionName = metadata.tmuxSessionName;
    session.tmuxSocketPath = metadata.tmuxSocketPath;
    session.tmuxUnavailableReason = metadata.tmuxUnavailableReason;
    session.recoverable = metadata.recoverable;
    await this.sessionStore.updateSessionRuntimeMetadata({
      terminalSessionId,
      ptyHost: metadata.ptyHost,
      runtimeKind: metadata.runtimeKind,
      tmuxSessionName: metadata.tmuxSessionName,
      tmuxSocketPath: metadata.tmuxSocketPath,
      tmuxUnavailableReason: metadata.tmuxUnavailableReason,
      recoverable: metadata.recoverable,
    });
    return session;
  }

  async updateSessionTerminalState(
    terminalSessionId: string,
    terminalState: TerminalState,
  ): Promise<TerminalSessionRecord | undefined> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return undefined;
    }

    const previousState = session.terminalState?.state;
    if (previousState === terminalState.state && session.terminalState?.agent === terminalState.agent) return session;
    invalidateTerminalInput(session);
    session.terminalState = terminalState;
    await this.sessionStore.updateSessionTerminalState({ terminalSessionId, terminalState });
    if (previousState !== "agent_running" && terminalState.state === "agent_running" && session.doneAt) {
      await this.setSessionDone(terminalSessionId, false);
    }
    return session;
  }

  async recordSessionCompletion(
    terminalSessionId: string,
  ): Promise<number | null> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return null;
    }

    const completionRevision = session.completionRevision + 1;
    session.completionRevision = completionRevision;
    await this.sessionStore.updateSessionCompletion({
      terminalSessionId,
      completionRevision,
      acknowledgedCompletionRevision: session.acknowledgedCompletionRevision,
    });
    return completionRevision;
  }

  async acknowledgeSessionCompletion(
    terminalSessionId: string,
    completionRevision: number,
  ): Promise<TerminalSessionRecord | undefined> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return undefined;
    }

    const acknowledgedCompletionRevision = Math.min(
      completionRevision,
      session.completionRevision,
    );
    if (
      acknowledgedCompletionRevision <= session.acknowledgedCompletionRevision
    ) {
      return session;
    }

    session.acknowledgedCompletionRevision = acknowledgedCompletionRevision;
    await this.sessionStore.updateSessionCompletion({
      terminalSessionId,
      completionRevision: session.completionRevision,
      acknowledgedCompletionRevision,
    });
    this.observer.onCompletionAcknowledged?.(session);
    return session;
  }

  async destroySession(terminalSessionId: string): Promise<boolean> {
    const session = this.sessions.get(terminalSessionId);
    if (!session) {
      return false;
    }

    this.clearPendingScrollbackFlush(terminalSessionId);
    this.pendingScrollbackChunks.delete(terminalSessionId);
    this.bellScanners.delete(terminalSessionId);
    this.clearPendingActivityFlush(terminalSessionId);
    this.pendingActivityUpdates.delete(terminalSessionId);
    this.clearRecentAgentActivitiesForSession(terminalSessionId);
    this.clearPanelAgentOperationState(terminalSessionId);
    invalidateTerminalInput(session);
    this.recentlyDeletedTerminalProjects.delete(terminalSessionId);
    this.recentlyDeletedTerminalProjects.set(terminalSessionId, session.projectId ?? null);
    while (this.recentlyDeletedTerminalProjects.size > MAX_RECENTLY_DELETED_TERMINALS) {
      const oldest = this.recentlyDeletedTerminalProjects.keys().next().value;
      if (oldest === undefined) break;
      this.recentlyDeletedTerminalProjects.delete(oldest);
    }
    this.sessions.delete(terminalSessionId);
    for (const panel of this.panels.values()) {
      if (panel.terminalSessionId === terminalSessionId) {
        this.panels.delete(panel.id);
      }
    }
    this.panelWorkspaces.delete(terminalSessionId);
    await this.sessionStore.deletePanelsForSession(terminalSessionId);
    await this.sessionStore.deleteSession(terminalSessionId);
    await this.observer.onSessionDeleted?.(terminalSessionId);
    return true;
  }
}
