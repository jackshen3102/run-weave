import { logger } from "../logging/index";
import type { SideChatService } from "../side-chat/service";
import type { PrWatchService } from "../pr-watch/service";
import type { TerminalTextAttachmentService } from "../terminal/attachments/text-attachment-service";
import { publishCodexPanelStatus } from "../terminal/application/codex-context-sync";
import type { TerminalSessionManagerObserver } from "../terminal/manager/base";
import type { TerminalSessionManager } from "../terminal/manager/manager";
import { observeTerminalSubmittedInput } from "../terminal/runtime/input-admission";
import type { TerminalEventService } from "../terminal/state/terminal-event-service";
import type { TerminalStateService } from "../terminal/state/terminal-state-service";
import {
  projectionsEqualForTrace,
  recordSessionStateTrace,
  sanitizeTraceCommandName,
  snapshotTraceProjectionForManager,
} from "../terminal/state/terminal-state-trace";

export function clearSessionDoneOnTrigger(
  terminalSessionManager: TerminalSessionManager,
  terminalSessionId: string,
  eventName: string,
): void {
  void terminalSessionManager.setSessionDone(terminalSessionId, false).catch((error) => {
    logger.warn(eventName, { terminalSessionId, error });
  });
}

export function registerTerminalDoneInputObserver(
  terminalSessionManager: TerminalSessionManager,
): () => void {
  return observeTerminalSubmittedInput((session) => {
    if (!session.doneAt) return;
    clearSessionDoneOnTrigger(
      terminalSessionManager,
      session.id,
      "terminal.session.done.clear_on_input_failed",
    );
  });
}

export function createTerminalSessionManagerObserver(deps: {
  getTerminalSessionManager: () => TerminalSessionManager;
  getTerminalStateService: () => TerminalStateService | null;
  getTextAttachmentFiles: () => TerminalTextAttachmentService | null;
  getPrWatchOwner: () => PrWatchService | null;
  getSideChatService: () => SideChatService | null;
  getQualityRuntime?: () => import("../quality-workflow/runtime").QualityRuntime | null;
  terminalEventService: TerminalEventService;
}): TerminalSessionManagerObserver {
  const { terminalEventService } = deps;
  return {
    onPanelProgramStatusChanged: (session, panel) => {
      const terminalSessionManager = deps.getTerminalSessionManager();
      publishCodexPanelStatus(terminalSessionManager, terminalEventService, session, panel);
      const status = panel ? panel.oscProgramStatus : session.oscProgramStatus;
      if (status?.state === "working" && session.doneAt) {
        clearSessionDoneOnTrigger(
          terminalSessionManager,
          session.id,
          "terminal.session.done.clear_on_working_failed",
        );
      }
      if (status?.state === "blocked") {
        const kind = status.kind;
        const actionKind = kind ?? "agent_prompt";
        const title = kind === "permission" ? "终端请求权限确认"
          : kind === "question" ? "终端等你回答"
            : kind === "auth" ? "终端需要认证" : "Agent 等你确认";
        const body = kind === "permission" ? "打开 Runweave 回到原终端确认权限。"
          : kind === "question" ? "打开 Runweave 回到原终端确认选项。"
            : kind === "auth" ? "打开 Runweave 回到原终端完成认证。"
              : "打开 Runweave 回到原终端继续处理。";
        terminalSessionManager.mobilePrompts?.observePrompt({
          terminalId: session.id,
          panelId: panel?.id ?? null,
          source: "osc",
          actionKind,
          dedupeKey: `osc:${panel?.id ?? "session"}:${kind ?? "generic"}:${status.observedAt ?? Date.now()}`,
          title,
          body,
          specificity: 200,
          settleMs: 500,
        });
      } else {
        terminalSessionManager.mobilePrompts?.resolvePrompt(
          session.id,
          panel?.id ?? null,
          status?.state === "working" || status?.state === "done" ? "resolved" : "closed",
          { onlySource: "osc" },
        );
      }
    },
    onConversationChanged: (session, panel) =>
      publishCodexPanelStatus(deps.getTerminalSessionManager(), terminalEventService, session, panel),
    onCompletionAcknowledged: (session) =>
      terminalEventService.record({
        kind: "completion_acknowledged",
        terminalSessionId: session.id,
        projectId: session.projectId,
        payload: {
          completionRevision: session.completionRevision,
          acknowledgedCompletionRevision: session.acknowledgedCompletionRevision,
        },
      }),
    onSessionDoneChanged: ({ terminalSessionId, projectId, doneAt }) =>
      terminalEventService.record({
        kind: "terminal_session_done_changed",
        terminalSessionId,
        projectId,
        payload: { doneAt },
      }),
    onSessionExited: (id) => {
      deps.getPrWatchOwner()?.remove(id);
      deps.getTerminalSessionManager().mobilePrompts?.closeTerminal(id);
    },
    onSessionDeleted: async (id) => {
      const terminalSessionManager = deps.getTerminalSessionManager();
      deps.getPrWatchOwner()?.remove(id);
      terminalSessionManager.mobilePrompts?.closeTerminal(id);
      const deletedProjectId = terminalSessionManager.getKnownTerminalProjectId(id);
      await Promise.all([
        deps.getTextAttachmentFiles()?.deleted(id),
        deps.getSideChatService()?.deleted(id),
        deletedProjectId !== undefined
          ? deps.getQualityRuntime?.()?.recordKnownTerminals([{ terminalSessionId: id, projectId: deletedProjectId }])
          : undefined,
      ]);
    },
    onBell: ({ terminalSessionId, projectId, count }) => {
      terminalEventService.record({
        kind: "terminal_bell",
        terminalSessionId,
        projectId,
        payload: { count },
      });
    },
    onMetadataChanged: ({ terminalSessionId, projectId, session, previous, next }) => {
      const terminalSessionManager = deps.getTerminalSessionManager();
      const previousProjection = snapshotTraceProjectionForManager(
        terminalSessionManager,
        terminalSessionId,
      );
      const synced = terminalSessionManager.stateCoordinator?.syncSessionFromMetadata(
        terminalSessionId,
        session,
        session.status === "exited" ? "exit" : "metadata",
      );
      const nextState = synced?.sessionState ?? deps.getTerminalStateService()?.getCurrent(terminalSessionId, session);
      terminalEventService.record({
        kind: "terminal_session_metadata_changed",
        terminalSessionId,
        projectId,
        payload: {
          previous,
          next,
          ...(synced?.projection ? { sessionProjection: synced.projection } : {}),
        },
      });
      const nextProjection = snapshotTraceProjectionForManager(
        terminalSessionManager,
        terminalSessionId,
        nextState,
      );
      const changed = !projectionsEqualForTrace(previousProjection, nextProjection);
      recordSessionStateTrace({
        manager: terminalSessionManager,
        terminalSessionId,
        input: {
          kind: "metadata_sync",
          panelId: null,
          activeCommandName: sanitizeTraceCommandName(next.activeCommand),
          activeCommandSource: null,
          paneCommandName: null,
          agentPrepareCommandName: null,
          agentPreparePending: false,
        },
        env: { nowMs: Date.now() },
        outcome: changed ? "applied" : "noop",
        previousProjection,
        nextProjection,
        emittedEventKinds: changed
          ? ["terminal_session_metadata_changed", "terminal_state_changed"]
          : ["terminal_session_metadata_changed"],
      });
    },
  };
}
