import { getAgentAdapter } from "../runtime/agent-adapters";
import { terminalShellName } from "@runweave/shared/terminal/shell";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  type PrepareTerminalAgentRequest,
  type PrepareTerminalAgentResponse,
  type TerminalAgentPreparationFailureDetails,
} from "@runweave/shared/terminal/agent-preparation";
import type {
  TerminalPanelRecord,
  TerminalSessionManager,
  TerminalSessionRecord,
} from "../manager/manager";
import {
  buildPaneTarget,
  TerminalPanelError,
  type TerminalPanelOptions,
  type TerminalPanelTargetResolution,
} from "./panel-common";
import { createTerminalPanelSplit } from "./panel-split";
import { resolvePanelTarget } from "./panel-targets";
import { isInteractiveShellLaunch } from "../tmux/output-watcher-helpers";
import { sendInputToSession } from "./input-dispatcher";
import { logger } from "../../logging/index";
import {
  TMUX_AGENT_PREPARE_COMMAND_OPTION,
  TMUX_AGENT_PREPARE_EXIT_OPTION,
} from "../tmux/service";
import { buildTerminalRuntimeEnvironment } from "../runtime/environment";
import { buildAgentLaunchCommand } from "./agent-launch-command";
import { withStagedAgentLaunch } from "./staged-agent-launch";
import { recordLifecycleTrace, snapshotTraceProjectionForManager } from "../state/terminal-state-trace";
import { getAgentForCommand } from "../state/terminal-state-service";

type LaunchAgent = TerminalAgentPreparationFailureDetails["provider"];
type LaunchRequest = Omit<PrepareTerminalAgentRequest, "agent"> & { agent: LaunchAgent };

const AGENT_SHELL_STARTUP_DELAY_MS = 10_000;
/** macOS PTY canonical input buffer (MAX_CANON) is 1024 bytes; stage long launches to avoid truncating Enter. */
const PTY_CANONICAL_STAGE_THRESHOLD_BYTES = 512;
const agentPreparationLogger = logger.child({
  component: "terminal-agent-preparation",
});

export interface PrepareTerminalAgentInternalOptions {
  validateLaunchTarget?: () => void | Promise<void>;
  supervisorInput?: boolean;
  validateSupervisorTarget?: () => void;
  resetPanelBeforeResume?: boolean;
  /** Respawn an existing idle tmux panel in-place and clear prior agent state before launching a new CLI. */
  resetPanelBeforeLaunch?: boolean;
  /** Invoked immediately after respawnPane succeeds so callers can track irreversible pane replacement. */
  onPanelRespawned?: () => void;
  skipInitialPrompt?: boolean;
  /** Scheduled launches can exceed the PTY line limit before shell initialization. */
  stageResumeCommand?: boolean;
  /** Launch in the fresh Worktree shell, preserving visible setup history. */
  reuseReadyShell?: boolean;
  /** The handoff CLI owns its new pane; queued input cannot fall through to a shell on exit. */
  execInNewPane?: boolean;
}

export async function prepareTerminalAgent(
  terminalSessionManager: TerminalSessionManager,
  session: TerminalSessionRecord,
  options: TerminalPanelOptions,
  request: LaunchRequest,
  internalOptions?: PrepareTerminalAgentInternalOptions,
): Promise<PrepareTerminalAgentResponse> {
  const operationId = `terminal_agent_prepare_${randomUUID()}`;
  let target: TerminalPanelTargetResolution | null = null;
  let createdPanel = false;
  let preparationPanelId: string | null = null;
  let commandSubmitted = false;
  let commandSubmittedAt: string;
  const resumeThreadId = request.resumeThreadId?.trim() || null;
  const resetPanelBeforeResume =
    internalOptions?.resetPanelBeforeResume === true;
  const resetPanelBeforeLaunch =
    internalOptions?.resetPanelBeforeLaunch === true;
  if (resumeThreadId && !request.panelId) {
    throwPreparationError({
      phase: "cli_launch",
      operationId,
      session,
      panel: null,
      createdPanel: false,
      provider: request.agent,
      message: "Resuming an agent thread requires an existing panel",
    });
  }
  if (request.panelId) {
    preparationPanelId = request.panelId;
    if (
      !(await terminalSessionManager.beginPanelAgentPreparation(
        session.id,
        request.panelId,
        operationId,
        request.agent,
      ))
    ) {
      throwPreparationError({
        phase: "cli_launch",
        operationId,
        session,
        panel: terminalSessionManager.getPanel(request.panelId) ?? null,
        createdPanel: false,
        provider: request.agent,
        message:
          "Terminal agent preparation already in progress for this panel",
      });
    }
    if (resetPanelBeforeResume && !resumeThreadId) {
      throwPreparationError({
        phase: "cli_launch",
        operationId,
        session,
        panel: terminalSessionManager.getPanel(request.panelId) ?? null,
        createdPanel: false,
        provider: request.agent,
        message: "Resetting an agent panel requires a saved thread to resume",
      });
    }
  }
  const panelIdsBeforeCreate = new Set(
    terminalSessionManager.listPanels(session.id).map((panel) => panel.id),
  );
  try {
    if (request.panelId) {
      target = await resolvePanelTarget(
        terminalSessionManager,
        session,
        options,
        { panelId: request.panelId },
        "explicit-or-active",
      );
    } else {
      const created = await createTerminalPanelSplit(
        terminalSessionManager,
        session,
        options,
        {
          sourcePanelId: request.sourcePanelId,
          direction: request.direction ?? "right",
          alias: request.alias,
          role: request.role,
          cwd: request.cwd,
          focus: request.focus,
          skipPaneReadyWait: true,
        },
      );
      createdPanel = true;
      target = {
        panel: created.panel,
        paneTarget: buildPaneTarget(
          session,
          options.tmuxService!,
          created.panel,
        ),
      };
    }
  } catch (error) {
    if (preparationPanelId) {
      await terminalSessionManager.endPanelAgentPreparation(
        session.id,
        preparationPanelId,
        operationId,
      );
    }
    const partialIdentity = readPartialPanelIdentity(error);
    const partiallyCreatedPanel = request.panelId
      ? null
      : (terminalSessionManager
          .listPanels(session.id)
          .find((panel) => !panelIdsBeforeCreate.has(panel.id)) ?? null);
    throwPreparationError({
      phase: "panel_create",
      operationId,
      session,
      panel: target?.panel ?? partiallyCreatedPanel,
      panelIdentity: partialIdentity,
      createdPanel:
        createdPanel ||
        Boolean(partiallyCreatedPanel) ||
        Boolean(partialIdentity),
      provider: request.agent,
      message: "Failed to create or resolve terminal agent panel",
      cause: error,
    });
  }

  const panel = target.panel;
  const paneTarget = target.paneTarget;
  if (!preparationPanelId) {
    preparationPanelId = panel.id;
    if (
      !(await terminalSessionManager.beginPanelAgentPreparation(
        session.id,
        panel.id,
        operationId,
        request.agent,
      ))
    ) {
      throwPreparationError({
        phase: "cli_launch",
        operationId,
        session,
        panel,
        createdPanel,
        provider: request.agent,
        message:
          "Terminal agent preparation already in progress for this panel",
      });
    }
  }
  try {
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const reusingPanel = request.panelId !== undefined;
    const resumingThread = Boolean(resumeThreadId);
    if (resumeThreadId) {
      const file = await getAgentAdapter(request.agent).resolveResumeTarget(
        resumeThreadId,
        panel.pi ?? session.pi,
      );
      request = { ...request, resumeThreadId: file };
    }

    if (
      panel.status !== "running" ||
      panel.terminalState?.state === "agent_running" ||
      panel.terminalState?.state === "agent_starting"
    ) {
      throwPreparationError({
        phase: "cli_launch",
        operationId,
        session,
        panel,
        createdPanel,
        provider: request.agent,
        message: "Terminal panel is not ready to start the requested agent",
      });
    }

    if (!options.tmuxService) {
      throwPreparationError({
        phase: "cli_launch",
        operationId,
        session,
        panel,
        createdPanel,
        provider: request.agent,
        message: "Terminal tmux service unavailable",
      });
    }

    let waitForZshPrompt = false;
    try {
      if (
        reusingPanel &&
        !internalOptions?.reuseReadyShell &&
        (!resumingThread || resetPanelBeforeResume || resetPanelBeforeLaunch)
      ) {
        if (!isInteractiveShellLaunch(session.command, session.args)) {
          throw new Error(
            "Terminal session command is not a persistent interactive shell",
          );
        }
        // A login shell can echo queued PTY input long before it can execute it.
        waitForZshPrompt =
          process.platform !== "win32" &&
          internalOptions?.supervisorInput === true &&
          terminalShellName(session.command) === "zsh" &&
          session.args.every((arg) => /^-[il]+$/.test(arg) || arg === "--login" || arg === "--interactive");
        await options.tmuxService.respawnPane(paneTarget, {
          command: session.command,
          args: session.args,
          cwd: request.cwd?.trim() || panel.cwd || session.cwd,
          env: {
            ...buildTerminalRuntimeEnvironment({
              terminalSessionId: session.id,
              terminalPanelId: panel.id,
              projectId: session.projectId,
              trajectoryId: session.trajectoryId,
              parentTrajectorySpanId: session.parentTrajectorySpanId,
              source: session.source,
              tmuxSessionName:
                session.tmuxSessionName ??
                options.tmuxService.buildSessionName(session.id),
              tmuxSocketPath: paneTarget.socketPath,
            }),
            ...(waitForZshPrompt ? { RUNWEAVE_ZSH_PROMPT_OPERATION: operationId } : {}),
          },
        });
        internalOptions?.onPanelRespawned?.();
        if (resetPanelBeforeLaunch) {
          await terminalSessionManager.resetPanelAgentContextForInPlaceSwitch(
            session.id,
            panel.id,
            operationId,
          );
        } else {
          await terminalSessionManager.stateCoordinator?.setPanelTerminalState({
            terminalSessionId: session.id,
            panelId: panel.id,
            terminalState: { state: "shell_idle", agent: null },
            reason: "metadata",
            operationId,
            clearOsc: true,
          });
        }
      }
      if (waitForZshPrompt) {
        await options.tmuxService.waitForZshPrompt(paneTarget, operationId);
      } else if (resetPanelBeforeResume || resetPanelBeforeLaunch) {
        await options.tmuxService.waitForPaneReady(paneTarget);
      } else if (createdPanel || (reusingPanel && !resumingThread && !internalOptions?.reuseReadyShell)) {
        await delay(AGENT_SHELL_STARTUP_DELAY_MS);
      }
      assertPreparationTargetCurrent({
        terminalSessionManager,
        session,
        panel,
        paneTarget,
        operationId,
        provider: request.agent,
      });
      await internalOptions?.validateLaunchTarget?.();
      await options.tmuxService.setPaneOption(
        paneTarget,
        TMUX_AGENT_PREPARE_COMMAND_OPTION,
        request.agent,
      );
      await options.tmuxService.setPaneOption(
        paneTarget,
        TMUX_AGENT_PREPARE_EXIT_OPTION,
        `pending:${operationId}`,
      );
      const effectiveCwd = request.cwd?.trim() || panel.cwd || session.cwd;
      const agyTrustedWorkspaces =
        request.agent === "agy" && effectiveCwd
          ? await resolveAgyTrustedWorkspaces(effectiveCwd)
          : undefined;
      const launchCommand = buildAgentLaunchCommand(
        request,
        operationId,
        internalOptions?.skipInitialPrompt === true,
        internalOptions?.execInNewPane,
        { agyTrustedWorkspaces },
      );
      const submit = (command: string) => sendInputToSession(
        terminalSessionManager,
        { ...options, agentLaunch: true, supervisorInput: internalOptions?.supervisorInput, validateSupervisorTarget: internalOptions?.validateSupervisorTarget },
        session,
        command,
        "line",
        operationId,
        paneTarget,
      );
      const shouldStageLaunch =
        process.platform !== "win32" &&
        (internalOptions?.stageResumeCommand === true ||
          Buffer.byteLength(launchCommand, "utf8") >=
            PTY_CANONICAL_STAGE_THRESHOLD_BYTES);
      if (shouldStageLaunch) {
        await withStagedAgentLaunch(launchCommand, submit);
      } else {
        await submit(launchCommand);
      }
      commandSubmittedAt = new Date().toISOString();
      commandSubmitted = true;
    } catch (error) {
      await clearPendingAgentPrepareOptions(options.tmuxService, paneTarget);
      throwPreparationError({
        phase: "cli_launch",
        operationId,
        session,
        panel,
        createdPanel,
        provider: request.agent,
        message: "Failed to launch terminal agent",
        cause: error,
      });
    }

    try {
      let currentPanel = terminalSessionManager.getPanel(panel.id);
      if (!currentPanel) {
        throw new Error(
          "Terminal agent panel missing after command submission",
        );
      }
      if (resumingThread || !getAgentForCommand(currentPanel.activeCommand)) {
        const nextActiveCommand = request.command?.trim() || request.agent;
        await terminalSessionManager.observePanelActiveCommand(
          session.id,
          currentPanel.id,
          currentPanel.activeCommand,
          nextActiveCommand,
        );
        currentPanel.activeCommand = nextActiveCommand;
        currentPanel = await terminalSessionManager.upsertPanel(currentPanel);
      }
      if (
        !currentPanel.terminalState ||
        currentPanel.terminalState.state === "shell_idle"
      ) {
        const previousProjection = snapshotTraceProjectionForManager(terminalSessionManager, session.id);
        try {
          currentPanel =
            (await terminalSessionManager.stateCoordinator?.setPanelTerminalState({
              terminalSessionId: session.id,
              panelId: panel.id,
              terminalState: { state: "agent_starting", agent: request.agent },
              reason: "metadata",
              operationId,
            }))?.panel ?? currentPanel;
          recordLifecycleTrace(terminalSessionManager, session.id, "agent_prepare_start", previousProjection, {
            panelId: panel.id, agent: request.agent, targetState: "agent_starting", emittedEventKinds: ["terminal_panel_updated"],
          });
        } catch (error) {
          recordLifecycleTrace(terminalSessionManager, session.id, "agent_prepare_fail", previousProjection, {
            panelId: panel.id, agent: request.agent, outcome: "ignored", ignoreReason: "agent_prepare_state_persist_failed",
          });
          agentPreparationLogger.warn(
            "terminal.agent-preparation.command-submitted-state-failed",
            {
              message:
                "Agent command was submitted but starting state could not be persisted",
              terminalSessionId: session.id,
              panelId: panel.id,
              operationId,
              error,
            },
          );
        }
      }
      return {
        operationId,
        terminalSessionId: session.id,
        panelId: currentPanel.id,
        tmuxPaneId: currentPanel.tmuxPaneId,
        provider: request.agent,
        threadId: null,
        status: "starting",
        phase: "command_submitted",
        createdPanel,
        startedAt,
        commandSubmittedAt,
      };
    } catch (error) {
      if (error instanceof TerminalPanelError) {
        throw error;
      }
      throwPreparationError({
        phase: "cli_launch",
        operationId,
        session,
        panel: terminalSessionManager.getPanel(panel.id) ?? panel,
        createdPanel,
        provider: request.agent,
        message: "Failed to submit terminal agent initial prompt",
        cause: error,
      });
    }
  } finally {
    if (commandSubmitted) {
      terminalSessionManager.releasePanelAgentPreparation(
        session.id,
        preparationPanelId,
        operationId,
      );
    } else {
      const prev = snapshotTraceProjectionForManager(terminalSessionManager, session.id);
      await terminalSessionManager.endPanelAgentPreparation(session.id, preparationPanelId, operationId);
      recordLifecycleTrace(terminalSessionManager, session.id, "agent_prepare_fail", prev, {
        panelId: preparationPanelId, agent: request.agent, outcome: "ignored", ignoreReason: "agent_prepare_aborted",
      });
    }
  }
  throw new Error("Terminal agent preparation ended without a result");
}

async function clearPendingAgentPrepareOptions(
  tmuxService: NonNullable<TerminalPanelOptions["tmuxService"]>,
  paneTarget: TerminalPanelTargetResolution["paneTarget"],
): Promise<void> {
  await Promise.all([
    tmuxService
      .unsetPaneOption(paneTarget, TMUX_AGENT_PREPARE_COMMAND_OPTION)
      .catch(() => undefined),
    tmuxService
      .unsetPaneOption(paneTarget, TMUX_AGENT_PREPARE_EXIT_OPTION)
      .catch(() => undefined),
  ]);
}

function assertPreparationTargetCurrent(input: {
  terminalSessionManager: TerminalSessionManager;
  session: TerminalSessionRecord;
  panel: TerminalPanelRecord;
  paneTarget: TerminalPanelTargetResolution["paneTarget"];
  operationId: string;
  provider: LaunchAgent;
}): void {
  const currentSession = input.terminalSessionManager.getSession(
    input.session.id,
  );
  const currentPanel = input.terminalSessionManager.getPanel(input.panel.id);
  if (
    currentSession?.status !== "running" ||
    currentPanel?.status !== "running" ||
    currentPanel.terminalSessionId !== input.session.id ||
    currentPanel.tmuxPaneId !== input.paneTarget.paneId ||
    !input.terminalSessionManager.matchesPanelAgentOperationGeneration(
      input.session.id,
      input.panel.id,
      input.operationId,
      input.provider,
    )
  ) {
    throw new Error(
      "Terminal agent preparation was cancelled or its panel disappeared",
    );
  }
}

function throwPreparationError(input: {
  phase: TerminalAgentPreparationFailureDetails["phase"];
  operationId: string;
  session: TerminalSessionRecord;
  panel: TerminalPanelRecord | null;
  createdPanel: boolean;
  provider: LaunchAgent;
  message: string;
  cause?: unknown;
  exitCode?: number;
  panelIdentity?: { panelId: string; tmuxPaneId: string } | null;
}): never {
  const details: TerminalAgentPreparationFailureDetails = {
    phase: input.phase,
    operationId: input.operationId,
    terminalSessionId: input.session.id,
    panelId: input.panel?.id ?? input.panelIdentity?.panelId ?? null,
    tmuxPaneId:
      input.panel?.tmuxPaneId ?? input.panelIdentity?.tmuxPaneId ?? null,
    createdPanel: input.createdPanel,
    provider: input.provider,
    ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
  };
  const causeMessage =
    input.cause instanceof Error ? `: ${input.cause.message}` : "";
  throw new TerminalPanelError(
    input.phase === "lifecycle_timeout" ? 504 : 409,
    `${input.message}${causeMessage}`,
    details,
  );
}

function readPartialPanelIdentity(
  error: unknown,
): { panelId: string; tmuxPaneId: string } | null {
  if (!(error instanceof TerminalPanelError)) {
    return null;
  }
  const partialPanel = (
    error.details as
      | {
          partialPanel?: { panelId?: unknown; tmuxPaneId?: unknown };
        }
      | undefined
  )?.partialPanel;
  return typeof partialPanel?.panelId === "string" &&
    typeof partialPanel.tmuxPaneId === "string"
    ? { panelId: partialPanel.panelId, tmuxPaneId: partialPanel.tmuxPaneId }
    : null;
}

async function resolveAgyTrustedWorkspaces(cwd: string): Promise<string[]> {
  const normalized = path.resolve(cwd);
  const resolved = await realpath(normalized).catch(() => normalized);
  return Array.from(new Set([resolved, normalized]));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
