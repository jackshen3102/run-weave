import { realpathSync } from "node:fs";
import path from "node:path";
import { settingText } from "@runweave/config-node";
import type {
  ScheduledExecutionLease,
  ScheduledRun,
} from "@runweave/shared/scheduled-tasks";
import {
  createTerminalSession,
  type TerminalSessionCreationOptions,
} from "../../terminal/application/create-session";
import { deleteTerminalSession } from "../../terminal/application/delete-session";
import { prepareTerminalAgent } from "../../terminal/application/agent-preparation";
import { resolveConversationTarget } from "../../terminal/application/conversation";
import { buildPaneTarget } from "../../terminal/application/panel-common";
import type {
  TerminalPanelRecord,
  TerminalSessionManager,
  TerminalSessionRecord,
} from "../../terminal/manager/manager";
import { observeTerminalInput } from "../../terminal/runtime/input-admission";
import { recordTerminalSessionDeleted } from "../../terminal/runtime/activity-events";
import { AppServerHistoryGateway } from "../../work-history/app-server-history-gateway";
import { checkpointCodexResume } from "./codex-resume";
import { codexScheduledArgs } from "./codex-options";
import { observeQuickInputTerminalLoop } from "./quick-input-terminal-loop";
import {
  interruptScheduledTerminal,
  reconcileScheduledTerminalStop,
} from "./terminal-stop";
import {
  createDefaultQuickInputClassifier,
  type QuickInputTurnClassifier,
} from "./quick-input-verdict";
import {
  DetachedOnShutdownError,
  type ScheduledProviderAdapter,
  type ScheduledProviderRequest,
  type ScheduledProviderResult,
} from "./types";

export type { QuickInputTurnClassifier, QuickInputTurnVerdict } from "./quick-input-verdict";

type QuickInputTerminalLease = Extract<
  ScheduledExecutionLease,
  { kind: "quick-input-terminal" }
>;

export class QuickInputTerminalScheduledTaskProvider
  implements ScheduledProviderAdapter
{
  readonly provider = "codex" as const;
  private readonly classify: QuickInputTurnClassifier;

  constructor(
    private readonly manager: TerminalSessionManager,
    private readonly options: TerminalSessionCreationOptions,
    classifierDirectory: string,
    private readonly history = new AppServerHistoryGateway(),
    classifier?: QuickInputTurnClassifier,
    private readonly codexBinary?: string,
    private readonly preserveAcrossShutdown = false,
  ) {
    this.classify =
      classifier ?? createDefaultQuickInputClassifier(classifierDirectory);
  }

  async run(
    request: ScheduledProviderRequest,
  ): Promise<ScheduledProviderResult> {
    const deadlineAt = Date.now() + request.maxWallTimeMs;
    const signal = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(request.maxWallTimeMs),
    ]);
    const checkCancelled = (): void => {
      if (
        this.preserveAcrossShutdown &&
        request.shutdownSignal?.aborted &&
        !request.signal.aborted
      ) {
        throw new DetachedOnShutdownError();
      }
      if (signal.aborted) {
        throw new Error(
          request.signal.aborted ? "provider_cancelled" : "provider_timeout",
        );
      }
    };
    checkCancelled();
    if (!request.source || !this.options.tmuxService) {
      throw new Error("provider_unavailable");
    }
    const initialTurnCount = await this.prepareInitialTurnCount(request);
    checkCancelled();

    const session = await createTerminalSession(
      this.manager,
      {
        ...(request.projectId ? { projectId: request.projectId } : {}),
        cwd: request.workingDirectory,
        runtimePreference: "tmux",
      },
      { ...this.options, strictDefaultPanel: true, activate: false },
      request.source,
    );

    const panel = this.manager.listPanels(session.id)[0];
    if (!panel || session.runtimeKind !== "tmux") {
      await deleteTerminalSession(session.id, {
        ...this.options,
        terminalSessionManager: this.manager,
      }).catch(() => undefined);
      throw new Error("provider_terminal_changed");
    }

    return await this.superviseSession({
      request,
      session,
      panel,
      initialTurnCount,
      deadlineAt,
      reattached: false,
      presetOperationId: undefined,
      initialThreadId: request.resumeThreadId ?? "",
    });
  }

  async reattach(
    request: ScheduledProviderRequest,
    lease: ScheduledExecutionLease,
  ): Promise<ScheduledProviderResult> {
    if (
      lease.kind !== "quick-input-terminal" ||
      !request.source ||
      !this.options.tmuxService
    ) {
      throw new Error("interrupted");
    }
    const session = this.manager.getSession(lease.terminalSessionId);
    const panel = this.manager.getPanel(lease.panelId);
    if (!session || !panel || session.runtimeKind !== "tmux") {
      throw new Error("interrupted");
    }
    const target = buildPaneTarget(session, this.options.tmuxService, panel);
    const panes = await this.options.tmuxService
      .listPanes(target)
      .catch(() => []);
    if (!panes.some((item) => item.paneId === target.paneId)) {
      throw new Error("interrupted");
    }
    return await this.superviseSession({
      request,
      session,
      panel,
      initialTurnCount: lease.initialTurnCount,
      deadlineAt: lease.deadlineAt,
      reattached: true,
      presetOperationId: lease.operationId,
      initialThreadId: request.resumeThreadId ?? panel.threadId ?? "",
    });
  }

  async reconcileStopped(
    run: ScheduledRun,
    options?: { forceStop?: boolean },
  ): Promise<"stopped" | "taken_over" | "still_running"> {
    return reconcileScheduledTerminalStop({
      manager: this.manager,
      options: this.options,
      run,
      forceStop: options?.forceStop,
    });
  }

  private async superviseSession(params: {
    request: ScheduledProviderRequest;
    session: TerminalSessionRecord;
    panel: TerminalPanelRecord;
    initialTurnCount: number;
    deadlineAt: number;
    reattached: boolean;
    presetOperationId: string | undefined;
    initialThreadId: string;
  }): Promise<ScheduledProviderResult> {
    const { request, session, panel, initialTurnCount, deadlineAt, reattached } =
      params;
    const signal = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(Math.max(1, deadlineAt - Date.now())),
    ]);
    let detachedForShutdown = false;
    const checkCancelled = (): void => {
      if (
        this.preserveAcrossShutdown &&
        request.shutdownSignal?.aborted &&
        !request.signal.aborted
      ) {
        detachedForShutdown = true;
        throw new DetachedOnShutdownError();
      }
      if (signal.aborted || Date.now() >= deadlineAt) {
        throw new Error(
          request.signal.aborted ? "provider_cancelled" : "provider_timeout",
        );
      }
    };

    let takenOver = false;
    let retainTerminal = false;
    let unwatch = (): void => {};
    let operationId = params.presetOperationId;
    let threadId = params.initialThreadId;
    let result: ScheduledProviderResult | undefined;
    let failure: unknown;
    let failed = false;
    let stopUnconfirmed = false;
    const target = buildPaneTarget(session, this.options.tmuxService!, panel);

    try {
      if (!reattached) {
        await this.manager.updateSessionAlias(
          session.id,
          `快捷指令 · ${request.name ?? request.runId}`,
        );
      }
      unwatch = observeTerminalInput(session, () => {
        takenOver = true;
      });
      const assertOwned = (): void => {
        checkCancelled();
        if (takenOver) throw new Error("provider_terminal_taken_over");
        if (
          this.manager.getSession(session.id)?.status !== "running" ||
          this.manager.getPanel(panel.id)?.tmuxPaneId !== panel.tmuxPaneId
        ) {
          throw new Error("provider_terminal_changed");
        }
        if (
          operationId &&
          !this.manager.matchesPanelAgentOperationGeneration(
            session.id,
            panel.id,
            operationId,
            "codex",
          )
        ) {
          takenOver = true;
          throw new Error("provider_terminal_changed");
        }
        const current = resolveConversationTarget(
          this.manager,
          session.id,
          panel.id,
        ).target;
        if (
          threadId &&
          current &&
          (current.threadId !== threadId || current.provider !== "codex")
        ) {
          takenOver = true;
          throw new Error("provider_thread_mismatch");
        }
      };

      if (reattached) {
        const pane = (
          await this.options.tmuxService!.listPanes(target)
        ).find((item) => item.paneId === target.paneId);
        if (!pane) throw new Error("interrupted");
        if (
          operationId &&
          ((pane.agentPrepareExit &&
            pane.agentPrepareExit !== `pending:${operationId}` &&
            !pane.agentPrepareExit.startsWith(`exit:${operationId}:`)) ||
            !this.manager.restorePanelAgentOperationGeneration(
              session.id,
              panel.id,
              operationId,
              "codex",
            ))
        ) {
          takenOver = true;
          throw new Error("provider_terminal_changed");
        }
        await request.onSpawn(
          await this.options.tmuxService!.readPaneProcessId(target),
        );
      } else {
        operationId = await this.launchCodexAgent({
          assertOwned,
          panel,
          request,
          session,
          target,
        });
        const lease: QuickInputTerminalLease = {
          kind: "quick-input-terminal",
          survivesRestart: this.preserveAcrossShutdown,
          terminalSessionId: session.id,
          panelId: panel.id,
          operationId,
          initialTurnCount,
          deadlineAt,
        };
        await request.onLease?.(lease);
      }

      if (threadId) await request.onThread(threadId);
      const loopOut = await observeQuickInputTerminalLoop({
        classify: this.classify,
        history: this.history,
        manager: this.manager,
        options: this.options,
        preserveAcrossShutdown: this.preserveAcrossShutdown,
        tmuxService: this.options.tmuxService!,
        request,
        sessionId: session.id,
        panelId: panel.id,
        operationId: operationId!,
        target,
        initialTurnCount,
        initialThreadId: threadId,
        deadlineAt,
        reattached,
        signal,
        checkCancelled,
        assertOwned,
        markTakenOver: () => {
          takenOver = true;
        },
      });
      threadId = loopOut.threadId;
      retainTerminal = loopOut.retainTerminal;
      result = loopOut.result;
    } catch (error) {
      if (error instanceof DetachedOnShutdownError) detachedForShutdown = true;
      failed = true;
      failure = error;
      if (!detachedForShutdown && !request.signal.aborted) retainTerminal = true;
    } finally {
      try {
        if (!detachedForShutdown) {
          if (!takenOver && !result && operationId) {
            try {
              takenOver = !(await interruptScheduledTerminal({
                manager: this.manager,
                options: this.options,
                tmuxService: this.options.tmuxService,
                sessionId: session.id,
                panelId: panel.id,
                operationId,
                threadId,
                target,
                takenOver: () => takenOver,
              }));
            } catch {
              stopUnconfirmed = true;
            }
          }
          await this.finalizeSession({
            panelId: panel.id,
            request,
            retain: retainTerminal || takenOver || stopUnconfirmed,
            session,
            stopUnconfirmed,
          });
        }
      } finally {
        unwatch();
      }
    }
    if (detachedForShutdown) throw new DetachedOnShutdownError();
    if (stopUnconfirmed) throw new Error("provider_stop_unconfirmed");
    if (failed) throw failure;
    return result!;
  }

  private async launchCodexAgent(params: {
    assertOwned: () => void;
    panel: TerminalPanelRecord;
    request: ScheduledProviderRequest;
    session: TerminalSessionRecord;
    target: ReturnType<typeof buildPaneTarget>;
  }): Promise<string> {
    const { assertOwned, panel, request, session, target } = params;
    const resolvedWorkingDirectory = resolveRealWorkingDirectory(
      request.workingDirectory,
    );
    const prepared = await prepareTerminalAgent(
      this.manager,
      session,
      this.options,
      {
        agent: "codex",
        command:
          this.codexBinary?.trim() ||
          settingText("agents.codex.binary")?.trim() ||
          "codex",
        panelId: panel.id,
        cwd: request.workingDirectory,
        prompt: request.prompt,
        ...(request.resumeThreadId
          ? { resumeThreadId: request.resumeThreadId }
          : {}),
        args: [
          ...codexScheduledArgs(request),
          "-c",
          'tui.resume_cwd="current"',
          "-c",
          `projects={${JSON.stringify(resolvedWorkingDirectory)}={trust_level="trusted"}}`,
        ],
      },
      {
        supervisorInput: true,
        stageResumeCommand: true,
        validateLaunchTarget: async () => {
          assertOwned();
          await request.onSpawn(
            await this.options.tmuxService!.readPaneProcessId(target),
          );
          assertOwned();
        },
        validateSupervisorTarget: assertOwned,
      },
    );
    return prepared.operationId;
  }

  private async finalizeSession(params: {
    panelId: string;
    request: ScheduledProviderRequest;
    retain: boolean;
    session: TerminalSessionRecord;
    stopUnconfirmed: boolean;
  }): Promise<void> {
    const { panelId, request, retain, session, stopUnconfirmed } = params;
    if (retain) {
      if (this.manager.getSession(session.id)) {
        await request.onTerminalRetained?.({
          terminalSessionId: session.id,
          panelId,
          attachmentState: stopUnconfirmed ? "failed" : "ready",
          ...(stopUnconfirmed ? { error: "provider_stop_unconfirmed" } : {}),
        });
      }
      return;
    }
    const deleted = await deleteTerminalSession(session.id, {
      ...this.options,
      terminalSessionManager: this.manager,
    });
    if (deleted) {
      this.options.terminalEventService?.record({
        kind: "terminal_session_deleted",
        terminalSessionId: session.id,
        projectId: session.projectId,
        payload: {
          terminalSessionId: session.id,
          projectId: session.projectId,
        },
      });
      recordTerminalSessionDeleted(this.options.activity, session);
    }
  }

  private async prepareInitialTurnCount(
    request: ScheduledProviderRequest,
  ): Promise<number> {
    if (!request.resumeThreadId) return 0;
    await checkpointCodexResume(
      request.resumeThreadId,
      request.workingDirectory,
    );
    const existing = await this.history
      .getThreadDetail(request.resumeThreadId)
      .catch(() => null);
    return existing?.availability === "available" &&
      existing.detail &&
      "turns" in existing.detail &&
      existing.detail.provider === "codex"
      ? existing.detail.turns.length
      : 0;
  }
}

function resolveRealWorkingDirectory(workingDirectory: string): string {
  try {
    return realpathSync(workingDirectory);
  } catch {
    return path.resolve(workingDirectory);
  }
}
