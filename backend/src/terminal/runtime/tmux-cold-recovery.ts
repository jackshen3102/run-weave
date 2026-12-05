import os from "node:os";
import { isInteractiveShellLaunch as isShellLaunch } from "@runweave/shared/terminal/shell";
import { logger } from "../../logging/index";
import type {
  TerminalPanelRecord,
  TerminalSessionManager,
  TerminalSessionRecord,
} from "../manager/manager";
import { isExistingDirectory } from "../manager/path";
import { isCodexActiveCommand } from "../state/terminal-state-service";
import { delay } from "../tmux/internals";
import type { TmuxOutputWatcher } from "../tmux/output-watcher";
import {
  TMUX_FALLBACK_CWD_OPTION,
  TMUX_MISSING_CWD_OPTION,
  type TmuxPaneTarget,
  type TmuxService,
  type TmuxTarget,
} from "../tmux/service";
import { buildAgentResumeCommand, getAgentAdapter } from "./agent-adapters";
import { buildTerminalRuntimeEnvironment } from "./environment";
import { resolveAgentThreadToResume } from "./recovery-policy";
import {
  recordSessionStateTrace,
  snapshotTraceProjectionForManager,
} from "../state/terminal-state-trace";

const recoveryLogger = logger.child({ component: "terminal" });
const PANEL_RESUME_STAGGER_MS = 100;

export function resolveFallbackLaunchDirectory(): string {
  const home = os.homedir();
  if (isExistingDirectory(home)) return home;
  const tmp = os.tmpdir();
  if (isExistingDirectory(tmp)) return tmp;
  return "/";
}

export function resolveSafeTmuxLaunchCwd(desiredCwd: string): {
  launchCwd: string;
  missingCwd: string | null;
} {
  if (isExistingDirectory(desiredCwd)) {
    return { launchCwd: desiredCwd, missingCwd: null };
  }
  return {
    launchCwd: resolveFallbackLaunchDirectory(),
    missingCwd: desiredCwd,
  };
}

export async function markPaneMissingCwdIfNeeded(
  tmuxService: TmuxService,
  paneTarget: TmuxPaneTarget,
  cwdResolution: { launchCwd: string; missingCwd: string | null },
): Promise<void> {
  if (!cwdResolution.missingCwd) return;
  await Promise.all([
    tmuxService
      .setPaneOption(
        paneTarget,
        TMUX_MISSING_CWD_OPTION,
        cwdResolution.missingCwd,
      )
      .catch(() => undefined),
    tmuxService
      .setPaneOption(
        paneTarget,
        TMUX_FALLBACK_CWD_OPTION,
        cwdResolution.launchCwd,
      )
      .catch(() => undefined),
  ]);
}

export function listOrderedSavedRunningPanels(
  terminalSessionManager: TerminalSessionManager,
  terminalSessionId: string,
): TerminalPanelRecord[] {
  const runningPanels = terminalSessionManager
    .listPanels(terminalSessionId)
    .filter((panel) => panel.status === "running");
  if (runningPanels.length <= 1) {
    return runningPanels;
  }
  const workspace = terminalSessionManager.getPanelWorkspace(terminalSessionId);
  if (!workspace?.panelIds.length) {
    return runningPanels;
  }
  const byId = new Map(runningPanels.map((panel) => [panel.id, panel]));
  const ordered: TerminalPanelRecord[] = [];
  for (const id of workspace.panelIds) {
    const match = byId.get(id);
    if (match) {
      ordered.push(match);
      byId.delete(id);
    }
  }
  for (const remaining of byId.values()) {
    ordered.push(remaining);
  }
  return ordered;
}

export async function rebuildMissingTmuxSessionRuntime(params: {
  session: TerminalSessionRecord;
  target: TmuxTarget;
  terminalSessionManager: TerminalSessionManager;
  tmuxService: TmuxService;
  tmuxOutputWatcher?: TmuxOutputWatcher;
  singleAgentToResume: ReturnType<typeof resolveAgentThreadToResume>;
}): Promise<{
  session: TerminalSessionRecord;
  launchCwd: string;
  extraWarnings: string[];
}> {
  const { target, terminalSessionManager, tmuxService, tmuxOutputWatcher } =
    params;
  let currentSession = params.session;
  const extraWarnings: string[] = [];
  const isShell = isShellLaunch({
    command: currentSession.command,
    args: currentSession.args,
  });
  const savedPanels = isShell
    ? listOrderedSavedRunningPanels(terminalSessionManager, currentSession.id)
    : [];
  const savedWorkspace = terminalSessionManager.getPanelWorkspace(
    currentSession.id,
  );

  const rootPanel = savedPanels[0] ?? null;
  const desiredRootCwd = rootPanel?.cwd || currentSession.cwd;
  const rootCwd = resolveSafeTmuxLaunchCwd(desiredRootCwd);
  if (rootCwd.missingCwd) {
    extraWarnings.push(
      `Original working directory "${rootCwd.missingCwd}" is unavailable; opened fallback shell in "${rootCwd.launchCwd}".`,
    );
  }

  const rootEnv = buildTerminalRuntimeEnvironment({
    terminalSessionId: currentSession.id,
    terminalPanelId: rootPanel?.id,
    projectId: currentSession.projectId,
    trajectoryId: currentSession.trajectoryId,
    parentTrajectorySpanId: currentSession.parentTrajectorySpanId,
    source: currentSession.source,
    tmuxSessionName: target.sessionName,
    tmuxSocketPath: target.socketPath,
  });

  const startingSession = currentSession;
  const actualLaunch = await tmuxService.createDetachedSession(
    target,
    rootCwd.launchCwd,
    {
      command: currentSession.command,
      args: currentSession.args,
      env: rootEnv,
    },
    tmuxOutputWatcher && isCodexActiveCommand(currentSession.command)
      ? () => tmuxOutputWatcher.watchSession(startingSession)
      : undefined,
  );
  if (actualLaunch.fallbackReason) {
    currentSession =
      (await terminalSessionManager.updateSessionLaunch(
        currentSession.id,
        actualLaunch,
      )) ?? currentSession;
    extraWarnings.push(actualLaunch.fallbackReason);
  }

  const rootPaneId = await tmuxService.readSelectedPane(target);
  const rootPaneTarget: TmuxPaneTarget | null = rootPaneId
    ? { ...target, paneId: rootPaneId }
    : null;
  if (rootPaneTarget) {
    await markPaneMissingCwdIfNeeded(tmuxService, rootPaneTarget, rootCwd);
  }

  if (savedPanels.length > 0 && rootPaneTarget) {
    const rebuiltEntries: Array<{
      panel: TerminalPanelRecord;
      paneTarget: TmuxPaneTarget;
      missingCwd: string | null;
    }> = [];

    await tmuxService.setPanePanelId(rootPaneTarget, rootPanel!.id);
    rootPanel!.tmuxPaneId = rootPaneTarget.paneId;
    await terminalSessionManager.upsertPanel(rootPanel!);
    rebuiltEntries.push({
      panel: rootPanel!,
      paneTarget: rootPaneTarget,
      missingCwd: rootCwd.missingCwd,
    });

    for (const panel of savedPanels.slice(1)) {
      const desiredCwd = panel.cwd || currentSession.cwd;
      const splitCwd = resolveSafeTmuxLaunchCwd(desiredCwd);
      if (splitCwd.missingCwd) {
        extraWarnings.push(
          `Panel "${panel.alias || panel.id.slice(0, 8)}" directory "${splitCwd.missingCwd}" is unavailable; opened fallback shell in "${splitCwd.launchCwd}".`,
        );
      }
      const splitTarget = await tmuxService.splitPane(rootPaneTarget, {
        direction: "right",
        cwd: splitCwd.launchCwd,
        command: currentSession.command,
        args: currentSession.args,
        env: buildTerminalRuntimeEnvironment({
          terminalSessionId: currentSession.id,
          terminalPanelId: panel.id,
          projectId: currentSession.projectId,
          trajectoryId: currentSession.trajectoryId,
          parentTrajectorySpanId: currentSession.parentTrajectorySpanId,
          source: currentSession.source,
          tmuxSessionName: target.sessionName,
          tmuxSocketPath: target.socketPath,
        }),
      });
      await tmuxService.setPanePanelId(splitTarget, panel.id);
      await markPaneMissingCwdIfNeeded(tmuxService, splitTarget, splitCwd);
      panel.tmuxPaneId = splitTarget.paneId;
      await terminalSessionManager.upsertPanel(panel);
      rebuiltEntries.push({
        panel,
        paneTarget: splitTarget,
        missingCwd: splitCwd.missingCwd,
      });
    }

    if (rebuiltEntries.length > 1) {
      if (savedWorkspace?.tmuxWindowLayout) {
        await tmuxService.applyWindowLayout(
          target,
          savedWorkspace.tmuxWindowLayout,
        );
      } else {
        await tmuxService.applyMainVerticalLayout(target);
      }
      const activeEntry =
        rebuiltEntries.find(
          (entry) => entry.panel.id === savedWorkspace?.activePanelId,
        ) ?? rebuiltEntries[0]!;
      await tmuxService.selectPane(activeEntry.paneTarget).catch(() => undefined);
    }

    const hasResumablePanels = rebuiltEntries.some(
      (entry) =>
        !entry.missingCwd &&
        Boolean(
          resolveAgentThreadToResume(entry.panel) ??
            (rebuiltEntries.length === 1 ? params.singleAgentToResume : null),
        ),
    );
    if (isShell && hasResumablePanels) {
      await tmuxService.waitForPaneReady(target);
    }
    await tmuxOutputWatcher?.watchSession(currentSession);

    const resumedThreads = new Set<string>();
    let resumedCount = 0;
    for (const entry of rebuiltEntries) {
      if (entry.missingCwd) continue;
      const candidate =
        resolveAgentThreadToResume(entry.panel) ??
        (rebuiltEntries.length === 1 ? params.singleAgentToResume : null);
      if (!candidate) continue;
      const dedupeKey = `${candidate.provider}:${candidate.threadId}`;
      if (resumedThreads.has(dedupeKey)) continue;

      let sessionFile: string;
      try {
        sessionFile = await getAgentAdapter(
          candidate.provider,
        ).resolveResumeTarget(
          candidate.threadId,
          entry.panel.pi ?? currentSession.pi,
        );
      } catch (error) {
        recoveryLogger.warn("terminal.tmux.panel-resume.skipped", {
          message: "Skipped panel agent resume because saved transcript is unavailable",
          terminalSessionId: currentSession.id,
          panelId: entry.panel.id,
          provider: candidate.provider,
          threadId: candidate.threadId,
          error,
        });
        continue;
      }

      resumedThreads.add(dedupeKey);
      if (resumedCount > 0) {
        await delay(PANEL_RESUME_STAGGER_MS);
      }
      // The restored panel still gates hooks on the operation that owns this thread.
      const generation = terminalSessionManager.getPanelAgentOperationGeneration(
        currentSession.id, entry.panel.id,
      );
      await tmuxService.sendInput(
        entry.paneTarget,
        buildAgentResumeCommand({
          ...candidate,
          operationId: generation?.provider === candidate.provider ? generation.operationId : undefined,
          executable:
            candidate.provider === "codex"
              ? rootEnv.RUNWEAVE_CODEX_BINARY
              : undefined,
          sessionFile,
          shell: currentSession.command,
        }),
      );
      resumedCount += 1;
      recordSessionStateTrace({
        manager: terminalSessionManager,
        terminalSessionId: currentSession.id,
        input: {
          kind: "lifecycle_control",
          action: "tmux_cold_recovery",
          panelId: entry.panel.id,
          agent: candidate.provider,
          targetState: entry.panel.terminalState?.state,
        },
        env: { nowMs: Date.now() },
        outcome: "applied",
        previousProjection: snapshotTraceProjectionForManager(
          terminalSessionManager,
          currentSession.id,
        ),
        emittedEventKinds: [],
      });
      if (rebuiltEntries.length === 1) {
        currentSession =
          (await terminalSessionManager.updateSessionThreadId(
            currentSession.id,
            candidate.threadId,
            candidate.provider,
          )) ?? currentSession;
      }
    }

    return {
      session: currentSession,
      launchCwd: rootCwd.launchCwd,
      extraWarnings,
    };
  }

  if (isShell && params.singleAgentToResume && !rootCwd.missingCwd) {
    await tmuxService.waitForPaneReady(target);
  }
  if (params.singleAgentToResume && !rootCwd.missingCwd) {
    try {
      const sessionFile = await getAgentAdapter(
        params.singleAgentToResume.provider,
      ).resolveResumeTarget(
        params.singleAgentToResume.threadId,
        currentSession.pi,
      );
      await tmuxOutputWatcher?.watchSession(currentSession);
      await tmuxService.sendInput(
        target,
        buildAgentResumeCommand({
          ...params.singleAgentToResume,
          executable:
            params.singleAgentToResume.provider === "codex"
              ? rootEnv.RUNWEAVE_CODEX_BINARY
              : undefined,
          sessionFile,
          shell: currentSession.command,
        }),
      );
      currentSession =
        (await terminalSessionManager.updateSessionThreadId(
          currentSession.id,
          params.singleAgentToResume.threadId,
          params.singleAgentToResume.provider,
        )) ?? currentSession;
    } catch (error) {
      recoveryLogger.warn("terminal.tmux.session-resume.skipped", {
        message: "Skipped session agent resume because saved transcript is unavailable",
        terminalSessionId: currentSession.id,
        provider: params.singleAgentToResume.provider,
        threadId: params.singleAgentToResume.threadId,
        error,
      });
    }
  }

  return {
    session: currentSession,
    launchCwd: rootCwd.launchCwd,
    extraWarnings,
  };
}
