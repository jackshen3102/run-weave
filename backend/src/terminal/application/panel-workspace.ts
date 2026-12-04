import { configuration } from "@runweave/config-node";
import { syncCodexContext } from "./codex-context-sync";
import { invalidateTerminalInput } from "../runtime/input-admission";
import { randomUUID } from "node:crypto";
import type { TerminalPanelWorkspace } from "@runweave/shared/terminal-protocol";
import type { TerminalState } from "@runweave/shared/terminal/state";
import type {
  TerminalPanelRecord,
  TerminalSessionManager,
  TerminalSessionRecord,
} from "../manager/manager";
import {
  ensureTerminalRuntime,
  isTmuxBackedSession,
  resolveTmuxTarget,
} from "../runtime/launcher";
import {
  TMUX_AGENT_PREPARE_COMMAND_OPTION,
  TMUX_AGENT_PREPARE_EXIT_OPTION,
  TMUX_FALLBACK_CWD_OPTION,
  TMUX_MISSING_CWD_OPTION,
  type TmuxPaneInfo,
  type TmuxService,
} from "../tmux/service";
import { refreshSshAuthSockBridge } from "../tmux/ssh-auth-sock";
import type { TerminalEventService } from "../state/terminal-event-service";
import { logger } from "../../logging/index";
import {
  getSessionOrThrow,
  requireTmuxSession,
  TerminalPanelError,
  type TerminalPanelOptions,
} from "./panel-common";
import {
  backfillSessionAgentMetadataToPrimaryPanel,
  buildDefaultPanel,
  buildSplitPanel,
  clearMultiPanelMetadataFromSession,
  isEnvironmentAssignmentOnlyActiveCommand,
  isStalePendingAgentPrepare,
  recordPanelEvent,
  resolveEffectivePanelActiveCommand,
  resolveReconciledPanelTerminalState,
  shouldBackfillSessionAgentMetadataToMainPanel,
  syncSinglePanelMetadataToSession,
} from "./panel-metadata";
import { toDefaultPanelWorkspace, toPanelListItem, toPanelWorkspacePayload } from "./payloads";
import {
  projectionsEqualForTrace,
  recordLifecycleTrace,
  recordSessionStateTrace,
  sanitizeTraceCommandName,
  snapshotTraceProjectionForManager,
} from "../state/terminal-state-trace";

const panelLogger = logger.child({ component: "terminal" });

/**
 * 收敛僵尸 `agent_starting`:一个 panel 报出 `agent_starting`,但已没有活跃的启动
 * operation generation(启动租约),说明它的 agent turn 早已结束、只是 codex 仍停在
 * 前台交互提示符,不会再有 hook 把它推进到 idle。此时按 `agent_idle` 收敛,避免它
 * 污染 `aggregatePanelTerminalState` 的整体折叠结果。判据只用确定性的 operation
 * generation,不看运行时长、不放松 hook 门禁。Pi / Claude 必须保留原生就绪证据门禁，
 * 缺少 Runweave 启动租约不能证明这两类原生 CLI 可输入。
 */
export function convergeStaleStartingWithoutLease(
  terminalSessionManager: Pick<
    TerminalSessionManager,
    "hasPanelAgentOperationGeneration"
  >,
  terminalSessionId: string,
  panelId: string,
  nextTerminalState: TerminalState,
): TerminalState {
  if (
    nextTerminalState.state !== "agent_starting" ||
    nextTerminalState.agent === "pi" ||
    nextTerminalState.agent === "claude" ||
    terminalSessionManager.hasPanelAgentOperationGeneration(
      terminalSessionId,
      panelId,
    )
  ) {
    return nextTerminalState;
  }
  return { state: "agent_idle", agent: nextTerminalState.agent };
}

export async function ensureTmuxPanelWorkspace(
  terminalSessionManager: TerminalSessionManager,
  session: TerminalSessionRecord,
  tmuxService: TmuxService,
  terminalEventService?: TerminalEventService,
) {
  return tmuxService.withSessionLock(session.id, () => syncTmuxPanelWorkspace(
    terminalSessionManager,
    getSessionOrThrow(terminalSessionManager, session.id),
    tmuxService,
    terminalEventService,
  ));
}

async function syncTmuxPanelWorkspace(
  terminalSessionManager: TerminalSessionManager,
  session: TerminalSessionRecord,
  tmuxService: TmuxService,
  terminalEventService?: TerminalEventService,
) {
  void refreshSshAuthSockBridge(configuration().context.configRoot).catch(
    () => undefined,
  );
  const target = resolveTmuxTarget(session, tmuxService);
  const panes = await tmuxService.listPanes(target).catch(async (error) => {
    if (!(await tmuxService.hasSession(target))) {
      throw new TerminalPanelError(409, "Terminal tmux session is unavailable");
    }
    throw error;
  });
  if (panes.length === 0) {
    throw new TerminalPanelError(409, "Terminal tmux session has no panes");
  }

  const paneIds = new Set(panes.map((pane) => pane.paneId));
  const existingPanels = terminalSessionManager.listPanels(session.id);
  const panelsById = new Map(existingPanels.map((panel) => [panel.id, panel]));
  let workspace = terminalSessionManager.getPanelWorkspace(session.id);
  let changed = false;
  const panelsByPaneId = new Map<string, TerminalPanelRecord>();
  for (const pane of panes) {
    if (!pane.runweavePanelId) continue;
    const bound = panelsById.get(pane.runweavePanelId);
    if (bound && bound.status === "running" && bound.tmuxPaneId !== pane.paneId) {
      bound.tmuxPaneId = pane.paneId;
      await terminalSessionManager.upsertPanel(bound);
      changed = true;
    }
  }
  for (const panel of existingPanels) {
    const previous = panelsByPaneId.get(panel.tmuxPaneId);
    if (!previous) {
      panelsByPaneId.set(panel.tmuxPaneId, panel);
      continue;
    }
    const keepPanel =
      panel.alias || panel.role || previous.status !== "running"
        ? panel
        : previous;
    const dropPanel = keepPanel === panel ? previous : panel;
    await terminalSessionManager.markPanelExited(dropPanel.id);
    await terminalSessionManager.removePanelFromWorkspace(
      session.id,
      dropPanel.id,
      keepPanel.id,
    );
    panelsByPaneId.set(panel.tmuxPaneId, keepPanel);
    recordPanelEvent(
      terminalSessionManager,
      terminalEventService,
      session,
      "terminal_panel_deleted",
      { panelId: dropPanel.id },
    );
    changed = true;
  }
  for (const panel of existingPanels) {
    if (!paneIds.has(panel.tmuxPaneId) && panel.status === "running") {
      const prev = snapshotTraceProjectionForManager(terminalSessionManager, session.id);
      await terminalSessionManager.markPanelExited(panel.id);
      await terminalSessionManager.removePanelFromWorkspace(session.id, panel.id);
      recordPanelEvent(terminalSessionManager, terminalEventService, session, "terminal_panel_deleted", { panelId: panel.id });
      recordLifecycleTrace(terminalSessionManager, session.id, "panel_exited", prev, {
        panelId: panel.id, agent: panel.terminalState?.agent ?? null, targetState: "shell_idle", emittedEventKinds: ["terminal_panel_updated"],
      });
      changed = true;
    }
  }

  const livePanelIds: string[] = [];
  for (const pane of panes) {
    if (
      pane.missingCwd &&
      pane.fallbackCwd &&
      pane.liveCwd &&
      pane.liveCwd !== pane.fallbackCwd
    ) {
      await Promise.all([
        tmuxService
          .unsetPaneOption(
            { ...target, paneId: pane.paneId },
            TMUX_MISSING_CWD_OPTION,
          )
          .catch(() => undefined),
        tmuxService
          .unsetPaneOption(
            { ...target, paneId: pane.paneId },
            TMUX_FALLBACK_CWD_OPTION,
          )
          .catch(() => undefined),
      ]);
      pane.missingCwd = null;
      pane.fallbackCwd = null;
    }
    const existingPanel = panelsByPaneId.get(pane.paneId);
    if (existingPanel) {
      if (isStalePendingAgentPrepare(pane)) {
        await Promise.all([
          tmuxService
            .unsetPaneOption(
              { ...target, paneId: pane.paneId },
              TMUX_AGENT_PREPARE_COMMAND_OPTION,
            )
            .catch(() => undefined),
          tmuxService
            .unsetPaneOption(
              { ...target, paneId: pane.paneId },
              TMUX_AGENT_PREPARE_EXIT_OPTION,
            )
            .catch(() => undefined),
        ]);
        pane.agentPrepareCommand = null;
        pane.agentPrepareExit = null;
      }
      const effectiveActiveCommand = resolveEffectivePanelActiveCommand(
        pane,
        existingPanel.activeCommand,
      );
      const previousActiveCommand = existingPanel.activeCommand;
      const nextTerminalState = convergeStaleStartingWithoutLease(
        terminalSessionManager,
        session.id,
        existingPanel.id,
        resolveReconciledPanelTerminalState(
          pane,
          effectiveActiveCommand,
          existingPanel.terminalState,
        ),
      );
      const storedThreadProvider =
        existingPanel.threadProvider ??
        (existingPanel.threadId ? "codex" : undefined);
      const shouldClearAgentThreadMetadata =
        Boolean(existingPanel.threadId || existingPanel.preview) &&
        nextTerminalState.agent !== storedThreadProvider &&
        !isEnvironmentAssignmentOnlyActiveCommand(effectiveActiveCommand);
      const shouldBackfillSessionAgentMetadata =
        shouldBackfillSessionAgentMetadataToMainPanel(
          session,
          existingPanel,
          nextTerminalState,
          existingPanels,
        );
      const terminalStateChanged =
        existingPanel.terminalState?.state !== nextTerminalState.state ||
        existingPanel.terminalState.agent !== nextTerminalState.agent;
      const nextCwd = pane.cwd || existingPanel.cwd;
      if (
        existingPanel.cwd !== nextCwd ||
        existingPanel.activeCommand !== effectiveActiveCommand ||
        existingPanel.status !== "running" ||
        terminalStateChanged ||
        shouldClearAgentThreadMetadata ||
        shouldBackfillSessionAgentMetadata
      ) {
        const previousProjection = snapshotTraceProjectionForManager(
          terminalSessionManager,
          session.id,
        );
        invalidateTerminalInput(session);
        const updatedAt = new Date();
        if (previousActiveCommand !== effectiveActiveCommand) {
          await terminalSessionManager.observePanelActiveCommand(
            session.id,
            existingPanel.id,
            previousActiveCommand,
            effectiveActiveCommand,
          );
        } else if (
          nextTerminalState.agent === null &&
          !terminalSessionManager.hasPanelAgentPreparation(
            session.id,
            existingPanel.id,
          ) &&
          terminalSessionManager.getRecentAgentActivity(
            session.id,
            existingPanel.id,
          )?.phase === "starting"
        ) {
          await terminalSessionManager.clearRecentAgentActivity(
            session.id,
            existingPanel.id,
          );
          terminalSessionManager.clearPanelAgentOperationGeneration(
            session.id,
            existingPanel.id,
          );
        }
        existingPanel.cwd = pane.cwd || existingPanel.cwd;
        existingPanel.activeCommand = effectiveActiveCommand;
        existingPanel.terminalState = nextTerminalState;
        if (existingPanel.oscProgramStatus && nextTerminalState.agent !== "codex") {
          delete existingPanel.oscProgramStatus;
        }
        if (shouldClearAgentThreadMetadata) {
          if (existingPanel.threadId) {
            existingPanel.lastThreadId = existingPanel.threadId;
            existingPanel.lastThreadProvider = storedThreadProvider;
            existingPanel.lastThreadStatus = "idle";
            existingPanel.lastThreadUpdatedAt = updatedAt;
          }
          delete existingPanel.threadId;
          delete existingPanel.threadProvider;
          delete existingPanel.preview;
        } else if (shouldBackfillSessionAgentMetadata) {
          await backfillSessionAgentMetadataToPrimaryPanel(
            terminalSessionManager,
            session,
            existingPanel,
          );
        }
        existingPanel.status = "running";
        existingPanel.lastActivityAt = updatedAt;
        await terminalSessionManager.upsertPanel(existingPanel);
        const nextProjection = snapshotTraceProjectionForManager(terminalSessionManager, session.id);
        const projectionChanged = !projectionsEqualForTrace(previousProjection, nextProjection);
        recordSessionStateTrace({
          manager: terminalSessionManager, terminalSessionId: session.id,
          input: {
            kind: "metadata_sync", panelId: existingPanel.id,
            activeCommandName: sanitizeTraceCommandName(effectiveActiveCommand),
            activeCommandSource: pane.activeCommandSource ?? null,
            paneCommandName: sanitizeTraceCommandName(pane.paneCommand),
            agentPrepareCommandName: sanitizeTraceCommandName(pane.agentPrepareCommand),
            agentPreparePending: Boolean(pane.agentPrepareExit?.startsWith("pending:")),
          },
          env: { nowMs: updatedAt.getTime(), paneLookup: { resolvedPanelId: existingPanel.id, runningPanelCount: terminalSessionManager.listPanels(session.id).filter((c) => c.status === "running").length } },
          outcome: projectionChanged ? "applied" : "noop",
          previousProjection, nextProjection,
          emittedEventKinds: projectionChanged ? ["terminal_panel_updated"] : [],
        });
        changed = true;
      }
      await syncTmuxPanePanelId(
        tmuxService,
        target,
        pane,
        existingPanel.id,
      );
      livePanelIds.push(existingPanel.id);
      continue;
    }

    const panel =
      livePanelIds.length === 0 &&
      !existingPanels.some(
        (existingPanel) => existingPanel.status === "running",
      )
        ? buildDefaultPanel(session, pane)
        : buildSplitPanel(session, pane.paneId, {
            panelId: randomUUID(),
            alias: null,
            role: null,
            cwd: pane.cwd || session.cwd,
            activeCommand: resolveEffectivePanelActiveCommand(
              pane,
              session.activeCommand,
            ),
          });
    const prevCreate = snapshotTraceProjectionForManager(terminalSessionManager, session.id);
    await terminalSessionManager.upsertPanel(panel);
    await terminalSessionManager.observePanelActiveCommand(session.id, panel.id, null, panel.activeCommand);
    recordLifecycleTrace(terminalSessionManager, session.id, "panel_created", prevCreate, {
      panelId: panel.id, agent: panel.terminalState?.agent ?? null, targetState: panel.terminalState?.state, emittedEventKinds: ["terminal_panel_updated"],
    });
    await syncTmuxPanePanelId(tmuxService, target, pane, panel.id);
    livePanelIds.push(panel.id);
    changed = true;
  }

  for (const panel of terminalSessionManager.listPanels(session.id)) {
    changed = (await syncCodexContext(terminalSessionManager, panel)) || changed;
  }

  const runningPanels = terminalSessionManager
    .listPanels(session.id)
    .filter((panel) => panel.status === "running");
  if (runningPanels.length === 1) {
    changed =
      (await syncSinglePanelMetadataToSession(
        terminalSessionManager,
        session,
        runningPanels[0]!,
      )) || changed;
  } else if (runningPanels.length > 1) {
    changed =
      (await clearMultiPanelMetadataFromSession(
        terminalSessionManager,
        session,
        runningPanels,
      )) || changed;
  }

  const activePane = panes.find((pane) => pane.active) ?? panes[0]!;
  const activePanelId =
    terminalSessionManager
      .listPanels(session.id)
      .find((panel) => panel.tmuxPaneId === activePane.paneId)?.id ??
    livePanelIds[0]!;
  const tmuxWindowLayout =
    livePanelIds.length > 1
      ? ((await tmuxService.readWindowLayout(target)) ??
        workspace?.tmuxWindowLayout)
      : undefined;

  if (
    !workspace ||
    workspace.activePanelId !== activePanelId ||
    workspace.panelIds.join("\0") !== livePanelIds.join("\0") ||
    workspace.tmuxWindowLayout !== tmuxWindowLayout
  ) {
    workspace = await terminalSessionManager.upsertPanelWorkspace({
      terminalSessionId: session.id,
      activePanelId,
      panelIds: livePanelIds,
      renderMode: "tmux-native",
      ...(tmuxWindowLayout ? { tmuxWindowLayout } : {}),
    });
    changed = true;
  }

  if (changed) {
    terminalSessionManager.stateCoordinator?.syncSessionFromMetadata(
      session.id,
      session,
      "metadata",
    );
    const activePanel = terminalSessionManager.getPanel(
      workspace.activePanelId,
    );
    if (activePanel) {
      recordPanelEvent(
        terminalSessionManager,
        terminalEventService,
        session,
        "terminal_panel_updated",
        {
          panel: toPanelListItem(activePanel, workspace.activePanelId),
        },
      );
    }
  }

  return workspace;
}

async function syncTmuxPanePanelId(
  tmuxService: TmuxService,
  target: ReturnType<TmuxService["buildTarget"]>,
  pane: TmuxPaneInfo,
  panelId: string,
): Promise<void> {
  if (pane.runweavePanelId === panelId) {
    return;
  }
  await tmuxService.setPanePanelId(
    { ...target, paneId: pane.paneId },
    panelId,
  );
}

export async function ensureTerminalPanelWorkspace(
  terminalSessionManager: TerminalSessionManager,
  session: TerminalSessionRecord,
  options: Pick<
    TerminalPanelOptions,
    | "ptyService"
    | "runtimeRegistry"
    | "tmuxService"
    | "tmuxOutputWatcher"
    | "terminalEventService"
  >,
) {
  if (!isTmuxBackedSession(session)) {
    return toDefaultPanelWorkspace(session);
  }

  const tmuxService = requireTmuxSession(session, options.tmuxService);
  const currentSession = getSessionOrThrow(terminalSessionManager, session.id);
  const hadTmuxSession = await tmuxService.hasSession(
    resolveTmuxTarget(currentSession, tmuxService),
  );
  if (!hadTmuxSession && options.runtimeRegistry && options.ptyService) {
    await options.runtimeRegistry.disposeSessionRuntimes(currentSession.id);
    await ensureTerminalRuntime({
      session: currentSession,
      terminalSessionManager,
      runtimeRegistry: options.runtimeRegistry,
      ptyService: options.ptyService,
      tmuxService,
      tmuxOutputWatcher: options.tmuxOutputWatcher,
    }).catch((error: unknown) => {
      getSessionOrThrow(terminalSessionManager, session.id);
      throw error;
    });
  }
  await ensureTmuxPanelWorkspace(
    terminalSessionManager,
    currentSession,
    tmuxService,
    options.terminalEventService,
  );
  const workspace = toPanelWorkspacePayload(
    terminalSessionManager,
    currentSession.id,
  );
  if (!workspace) {
    getSessionOrThrow(terminalSessionManager, session.id);
    throw new TerminalPanelError(500, "Terminal panel workspace missing");
  }
  return workspace;
}

/**
 * Attach live tmux pane geometry (cell units) to a workspace payload so the
 * frontend can position resize handles. Best-effort: on any tmux failure the
 * workspace is returned unchanged (panels simply lack `geometry`).
 */
export async function withPaneGeometry(
  session: TerminalSessionRecord,
  tmuxService: TmuxService | undefined,
  workspace: TerminalPanelWorkspace | null,
): Promise<TerminalPanelWorkspace | null> {
  if (!workspace || !tmuxService || !isTmuxBackedSession(session)) {
    return workspace;
  }
  let panes: TmuxPaneInfo[];
  try {
    panes = await tmuxService.listPanes(
      resolveTmuxTarget(session, tmuxService),
    );
  } catch (error) {
    panelLogger.warn("terminal.panel.geometry.failed", {
      message: "Could not read tmux pane geometry",
      terminalSessionId: session.id,
      error,
    });
    return workspace;
  }
  const geometryByPaneId = new Map(panes.map((pane) => [pane.paneId, pane]));
  return {
    ...workspace,
    panels: workspace.panels.map((panel) => {
      const pane = panel.tmuxPaneId
        ? geometryByPaneId.get(panel.tmuxPaneId)
        : undefined;
      if (!pane) {
        return panel;
      }
      return {
        ...panel,
        geometry: {
          paneLeft: pane.paneLeft,
          paneTop: pane.paneTop,
          paneWidth: pane.paneWidth,
          paneHeight: pane.paneHeight,
          windowWidth: pane.windowWidth,
          windowHeight: pane.windowHeight,
        },
      };
    }),
  };
}
