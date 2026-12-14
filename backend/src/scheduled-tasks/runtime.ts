import { previousBlockerPrompt } from "./previous-blocker";
import { ServerMaintenance } from "./server-maintenance";
import { taskWorkspace, validateExecutionContext } from "./execution-context";
import { continuationPrompt } from "./continuation";
import {
  resolveScheduledFallbackTarget,
  type ResolvedScheduledFallbackTarget,
} from "./fallback";
import {
  executeProviderWithFallback,
  mergeFallbackArtifacts,
  providerErrorMessage,
} from "./fallback-runner";
import { randomUUID } from "node:crypto";
import type {
  ScheduledFallbackExecution,
  ScheduledRun,
  ScheduledTaskProvider,
} from "@runweave/shared/scheduled-tasks";
import type { TerminalSessionManager } from "../terminal/manager/manager";
import { logger } from "../logging/index";
import { createScheduledRunRecord } from "./run-record";
import { latestOccurrence, nextOccurrences } from "./schedule";
import {
  isDetachedOnShutdownError,
  type ScheduledProviderAdapter,
  type ScheduledProviderRequest,
} from "./providers/types";
import type { ScheduledTaskStore } from "./storage/store";
import { ScheduledStopReconciler } from "./stop-reconciliation";

const TICK_MS = 5_000;
const LATE_WINDOW_MS = 60_000;

export interface ScheduledTaskRuntimeLimits {
  maxConcurrentRuns?: number;
  timeoutMs: number;
  maxOutputBytes: number;
}

export class ScheduledTaskRuntime {
  private readonly ownerId = `scheduled:${process.pid}:${randomUUID()}`;
  private readonly active = new Map<string, AbortController>();
  private readonly shutdownControllers = new Map<string, AbortController>();
  private readonly restartSafeRuns = new Set<string>();
  private readonly executions = new Map<string, Promise<void>>();
  private readonly stopReconciler: ScheduledStopReconciler;
  private timer: NodeJS.Timeout | null = null;
  private pass: Promise<void> | null = null;
  private disposed = false;
  readonly maintenance = new ServerMaintenance(
    async () => {
      await this.pass;
    },
    () =>
      [...this.executions.keys()]
        .filter((runId) => !this.restartSafeRuns.has(runId))
        .map((runId) => ({ runId, reason: "service-owned execution" })),
    () => this.wake(),
  );

  constructor(
    private readonly store: ScheduledTaskStore,
    private readonly terminalSessionManager: TerminalSessionManager,
    private readonly providers: Map<string, ScheduledProviderAdapter>,
    private readonly enabled: boolean,
    private readonly limits: ScheduledTaskRuntimeLimits,
    private readonly terminalProvider?: ScheduledProviderAdapter,
    private readonly quickInputTerminalProvider?: ScheduledProviderAdapter,
  ) {
    this.stopReconciler = new ScheduledStopReconciler(
      store,
      terminalSessionManager,
      this.ownerId,
      (run) => this.resolveProvider(run),
      (runId) => this.executions.has(runId),
      () => this.disposed,
      () => this.wake(),
    );
  }

  async initialize(): Promise<void> {
    await this.store.recoverInterruptedRuns(
      new Date().toISOString(),
      this.ownerId,
      this.enabled,
    );
  }

  start(): void {
    if (this.timer || this.disposed) return;
    this.timer = setInterval(() => this.wake(), TICK_MS);
    this.timer.unref();
    this.wake();
  }

  wake(): void {
    if (this.disposed || this.pass) return;
    this.pass = this.runPass()
      .catch((error) => {
        logger.warn("scheduled-tasks.runtime.pass.failed", {
          component: "scheduled-tasks",
          message: "Scheduled task runtime pass failed",
          error,
        });
      })
      .finally(() => {
        this.pass = null;
      });
  }

  async stop(runId: string): Promise<ScheduledRun> {
    const result = await this.store.requestRunStop(
      runId,
      new Date().toISOString(),
    );
    if (result.status === "stopping") {
      this.restartSafeRuns.delete(runId);
      const controller = this.active.get(runId);
      if (controller) {
        controller.abort();
      } else if (
        !this.executions.has(runId) &&
        result.terminalBinding?.error === "provider_stop_unconfirmed"
      ) {
        return await this.stopReconciler.reconcile(result, true);
      }
    }
    return result;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.maintenance.dispose();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.pass;
    for (const [runId, shutdownController] of this.shutdownControllers) {
      shutdownController.abort();
      if (!this.restartSafeRuns.has(runId)) {
        this.active.get(runId)?.abort();
      }
    }
    for (const [runId, controller] of this.active) {
      if (!this.restartSafeRuns.has(runId)) {
        controller.abort();
      }
    }
    await Promise.allSettled([
      ...this.executions.values(),
      this.stopReconciler.waitForAll(),
    ]);
  }

  private launchExecution(run: ScheduledRun, reattached = false): void {
    const execution = this.execute(run, reattached)
      .catch((error) => {
        logger.warn("scheduled-tasks.execution.failed", {
          component: "scheduled-tasks",
          runId: run.id,
          error,
        });
      })
      .finally(() => {
        this.executions.delete(run.id);
        this.wake();
      });
    this.executions.set(run.id, execution);
  }

  private async runPass(): Promise<void> {
    if (!this.enabled || this.maintenance.paused) return;
    await this.recoverAbandonedRuns();
    // A competing Backend or terminal takeover can persist a stop request.
    for (const [runId, controller] of this.active) {
      if ((await this.store.getRun(runId))?.status === "stopping") {
        this.restartSafeRuns.delete(runId);
        controller.abort();
      }
    }
    await this.store.advanceContinuations(new Date().toISOString());
    await this.materializeDue(new Date());
    const limit = this.limits.maxConcurrentRuns ?? 4;
    while (
      !this.disposed &&
      !this.maintenance.paused &&
      this.executions.size < limit
    ) {
      const run = await this.store.claimNextRun(
        this.ownerId,
        new Date().toISOString(),
        {
          timeoutMs: this.limits.timeoutMs,
          maxOutputBytes: this.limits.maxOutputBytes,
        },
      );
      if (!run) return;
      if (this.disposed) {
        await this.store.finishExecution(run.id, this.ownerId, {
          finishedAt: new Date().toISOString(),
          activeMs: 0,
          summary: null,
          error: { code: "cancelled", message: "Backend 已停止" },
        });
        return;
      }
      this.launchExecution(run, false);
    }
  }

  private async recoverAbandonedRuns(): Promise<void> {
    if (!this.disposed && this.enabled) {
      const adopted = await this.store.adoptRestartableRuns(this.ownerId);
      for (const run of adopted) {
        if (this.disposed) return;
        if (this.executions.has(run.id)) continue;
        this.launchExecution(run, true);
      }
    }
    await this.store.recoverInterruptedRuns(
      new Date().toISOString(),
      this.ownerId,
      false,
      [...this.executions.keys()],
    );
    if (!this.disposed && this.enabled) {
      const unconfirmed = await this.store.listUnconfirmedStoppedRuns(
        this.ownerId,
        [...this.executions.keys()],
      );
      for (const run of unconfirmed) {
        if (this.disposed) return;
        if (this.executions.has(run.id)) continue;
        await this.stopReconciler.reconcile(run, false).catch((error) => {
          logger.warn("scheduled-tasks.stop-reconcile.failed", {
            component: "scheduled-tasks",
            runId: run.id,
            error,
          });
        });
      }
    }
  }

  private async materializeDue(now: Date): Promise<void> {
    const due = await this.store.listDueTasks(now.toISOString());
    for (const task of due) {
      try {
        const expectedNextRunAt = task.nextRunAt;
        if (!expectedNextRunAt) continue;
        const policy = task.misfirePolicy;
        const latest =
          policy.mode === "catch-up-latest"
            ? latestOccurrence(task.schedule, now)
            : null;
        const scheduledFor =
          latest && Date.parse(latest) >= Date.parse(expectedNextRunAt)
            ? latest
            : expectedNextRunAt;
        const latenessMs = now.getTime() - Date.parse(scheduledFor);
        const maxDelayMs =
          policy.mode === "catch-up-latest"
            ? policy.maxDelaySeconds * 1000
            : LATE_WINDOW_MS;
        const nextRunAt =
          task.schedule.kind === "once"
            ? null
            : (nextOccurrences(task.schedule, now, 1)[0] ?? null);
        const run = createScheduledRunRecord(
          task,
          "scheduled",
          scheduledFor,
          (id) => taskWorkspace(this.store.databasePath, id),
        );
        run.dispatch = {
          evaluatedAt: now.toISOString(),
          latenessMs,
          catchUp:
            policy.mode === "catch-up-latest" &&
            latenessMs > LATE_WINDOW_MS &&
            latenessMs <= maxDelayMs,
          ...(scheduledFor !== expectedNextRunAt
            ? { coalescedFrom: expectedNextRunAt }
            : {}),
        };
        if (latenessMs > maxDelayMs) {
          run.status = "skipped";
          run.finishedAt = now.toISOString();
          run.error = {
            code: "missed",
            message: "The schedule exceeded its allowed delay and was skipped",
          };
        } else if (
          !this.providers.has(task.provider) &&
          !this.resolveFallbackAdapter(task)
        ) {
          run.status = "failed";
          run.finishedAt = now.toISOString();
          run.error = {
            code: "provider_unavailable",
            message: `Provider ${task.provider} is unavailable`,
          };
        }
        const stored = await this.store.materializeScheduledRun(
          run,
          `${task.id}:${task.revision}:${scheduledFor}`,
          nextRunAt,
          task.revision,
          expectedNextRunAt,
        );
        if (stored)
          logger.info("scheduled-tasks.dispatch", {
            component: "scheduled-tasks",
            message: "Scheduled task dispatch evaluated",
            taskId: task.id,
            runId: stored.id,
            revision: task.revision,
            scheduledFor,
            evaluatedAt: now.toISOString(),
            latenessMs,
            decision:
              stored.error?.code ??
              (run.dispatch.catchUp ? "catch-up" : "queued"),
          });
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !error.message.startsWith("scheduled_record_invalid:")
        )
          throw error;
        logger.warn("scheduled-tasks.dispatch.record.invalid", {
          component: "scheduled-tasks",
          message: "Task dispatch blocked by invalid persisted record",
          taskId: task.id,
          error,
        });
      }
    }
  }

  private resolveAdapterForProvider(
    initial: ScheduledRun,
    providerId: ScheduledTaskProvider,
    isCrossProviderFallback: boolean,
  ): ScheduledProviderAdapter | undefined {
    let provider = this.providers.get(providerId);
    if (!provider) return undefined;
    if (!isCrossProviderFallback) {
      if (
        providerId === "codex" &&
        !initial.snapshot.origin &&
        this.terminalProvider
      ) {
        provider = this.terminalProvider;
      }
      if (
        providerId === "codex" &&
        initial.snapshot.origin?.kind === "quick-input" &&
        initial.snapshot.origin.backgroundRuntime === "terminal" &&
        this.quickInputTerminalProvider
      ) {
        provider = this.quickInputTerminalProvider;
      }
    }
    return provider;
  }

  private resolveFallbackAdapter(
    config: ScheduledRun["snapshot"],
  ): {
    target: ResolvedScheduledFallbackTarget;
    adapter: ScheduledProviderAdapter;
  } | null {
    const target = resolveScheduledFallbackTarget(config);
    if (!target) return null;
    const adapter = this.providers.get(target.provider);
    if (!adapter) return null;
    return { target, adapter };
  }

  private resolveProvider(
    initial: ScheduledRun,
  ): ScheduledProviderAdapter | undefined {
    const activeProviderId =
      initial.threadRef?.provider ??
      initial.fallbackExecution?.toProvider ??
      initial.snapshot.provider;
    const isCrossProviderFallback =
      activeProviderId !== initial.snapshot.provider;
    return this.resolveAdapterForProvider(
      initial,
      activeProviderId,
      isCrossProviderFallback,
    );
  }

  private async execute(
    initial: ScheduledRun,
    reattached = false,
  ): Promise<void> {
    const controller = new AbortController();
    const shutdownController = new AbortController();
    this.active.set(initial.id, controller);
    this.shutdownControllers.set(initial.id, shutdownController);
    if (
      reattached &&
      initial.executionLease?.survivesRestart &&
      initial.status !== "stopping"
    ) {
      this.restartSafeRuns.add(initial.id);
    }
    if (reattached && initial.status === "stopping") {
      controller.abort();
    }
    if (this.disposed) {
      shutdownController.abort();
      if (!this.restartSafeRuns.has(initial.id)) {
        controller.abort();
      }
    }
    const executionStarted = Date.now();
    let activeFallbackExecution: ScheduledFallbackExecution | null | undefined =
      initial.fallbackExecution;
    try {
      const cwd = await validateExecutionContext(
        initial,
        this.terminalSessionManager,
        !initial.threadRef && !reattached,
      );
      const activeProviderId =
        initial.threadRef?.provider ?? initial.fallbackExecution?.toProvider ?? initial.snapshot.provider;
      const usingFallbackProvider =
        Boolean(initial.fallbackExecution) &&
        activeProviderId === initial.fallbackExecution?.toProvider &&
        activeProviderId !== initial.snapshot.provider;
      const alreadyFellBack =
        Boolean(initial.fallbackExecution) ||
        activeProviderId !== initial.snapshot.provider;
      const provider = this.resolveAdapterForProvider(
        initial,
        activeProviderId,
        activeProviderId !== initial.snapshot.provider,
      );
      const budget = initial.executionBudget ?? this.limits;
      const persistedOutputBytes = Number(initial.outputCursor ?? 0);
      const remainingMs = reattached
        ? Math.max(1, (initial.executionLease?.deadlineAt ?? executionStarted + budget.timeoutMs) - executionStarted)
        : budget.timeoutMs - (initial.continuation?.activeMs ?? 0);
      const remainingBytes = budget.maxOutputBytes - persistedOutputBytes;
      if (!reattached && remainingMs <= 0) throw new Error("provider_timeout");
      if (remainingBytes <= 0) throw new Error("provider_output_limit_exceeded");
      const resuming = Boolean(!reattached && initial.threadRef && initial.continuation);
      const previous =
        !reattached && !resuming && initial.trigger === "scheduled" && !initial.snapshot.origin && initial.snapshot.schedule.kind !== "once"
          ? await this.store.previousFinishedRun(initial.id)
          : null;
      const initialOutputText =
        reattached && initial.executionLease?.kind === "quick-input-terminal" && persistedOutputBytes > 0
          ? (await this.store.readOutput(initial.id, 0, budget.maxOutputBytes)).text
          : undefined;
      let capturedOutputTail = "";
      let emittedPrimaryBytes = 0;
      let sawPrimaryThread = false;
      const request: ScheduledProviderRequest = {
        runId: initial.id,
        ...(initial.activeAttemptId ? { attemptId: initial.activeAttemptId } : {}),
        source: { type: "scheduled-task", taskId: initial.taskId, runId: initial.id },
        name: initial.snapshot.name,
        projectId: initial.executionContext.kind === "project" ? initial.executionContext.projectId : undefined,
        prompt: resuming ? continuationPrompt(initial) : previousBlockerPrompt(initial, previous),
        verificationPrompt: initial.continuationInput
          ? `${initial.snapshot.prompt}\n\n${initial.continuationInput}`
          : initial.snapshot.prompt,
        ...(resuming
          ? { resumeThreadId: initial.threadRef!.threadId }
          : reattached && initial.threadRef?.threadId
            ? { resumeThreadId: initial.threadRef.threadId }
            : {}),
        workingDirectory: cwd,
        model: usingFallbackProvider ? initial.fallbackExecution?.toModel : initial.snapshot.model,
        effort: usingFallbackProvider ? initial.fallbackExecution?.toEffort : initial.snapshot.effort,
        continuationPolicy: initial.snapshot.continuationPolicy,
        maxOutputBytes: remainingBytes,
        maxWallTimeMs: remainingMs,
        initialOutputBytes: persistedOutputBytes,
        ...(initialOutputText !== undefined ? { initialOutputText } : {}),
        signal: controller.signal,
        shutdownSignal: shutdownController.signal,
        onSpawn: async (pid) => { await this.store.setRunOwnerPid(initial.id, this.ownerId, pid); },
        onLease: async (lease) => {
          await this.store.setRunExecutionLease(initial.id, this.ownerId, lease);
          if (lease.survivesRestart && !controller.signal.aborted) this.restartSafeRuns.add(initial.id);
          else this.restartSafeRuns.delete(initial.id);
        },
        onOutput: (text) => {
          emittedPrimaryBytes += Buffer.byteLength(text, "utf8");
          capturedOutputTail = (capturedOutputTail + text).slice(-4096);
          return this.store.appendOutput(initial.id, text, budget.maxOutputBytes);
        },
        onThread: async (threadId) => {
          sawPrimaryThread = true;
          await this.store.setRunThread(initial.id, this.ownerId, threadId, { provider: activeProviderId });
        },
        onTerminalRetained: async (binding) => { await this.store.putBinding(initial.id, binding); },
      };

      const { result, switchedViaFallback, finalProviderId } = await executeProviderWithFallback({
        initial, previous, provider, activeProviderId, alreadyFellBack, reattached, resuming, cwd,
        request, executionStarted, remainingMs, persistedOutputBytes, maxOutputBytes: budget.maxOutputBytes,
        ownerId: this.ownerId, store: this.store,
        getCapturedOutput: () => ({ tail: capturedOutputTail, emittedBytes: emittedPrimaryBytes, sawThread: sawPrimaryThread }),
        resolveFallbackAdapter: (cfg) => this.resolveFallbackAdapter(cfg),
        onFallbackActivated: (fb) => { activeFallbackExecution = fb; },
      });

      if (!switchedViaFallback && (resuming || (reattached && initial.threadRef)) && result.threadId !== initial.threadRef!.threadId)
        throw new Error("provider_thread_mismatch");
      await this.store.setRunThread(initial.id, this.ownerId, result.threadId, {
        provider: finalProviderId,
        ...(switchedViaFallback ? { replace: true } : {}),
      });
      const mergedArtifacts = mergeFallbackArtifacts(switchedViaFallback, activeFallbackExecution, result.artifacts);
      await this.store.finishExecution(initial.id, this.ownerId, {
        finishedAt: new Date().toISOString(),
        activeMs: Date.now() - executionStarted,
        outcome: result.outcome,
        summary: result.summary || null,
        recovery: result.recovery,
        ...(activeFallbackExecution !== undefined ? { fallbackExecution: activeFallbackExecution } : {}),
        ...(mergedArtifacts.length > 0 ? { artifacts: mergedArtifacts } : {}),
        error: controller.signal.aborted
          ? { code: "cancelled", message: "运行已停止" }
          : result.outcome === "succeeded"
            ? null
            : { code: result.outcome === "blocked" ? "task_blocked" : "task_failed", message: result.reason || result.summary },
      });
    } catch (error) {
      if (isDetachedOnShutdownError(error)) {
        return;
      }
      if (
        error instanceof Error &&
        error.message === "provider_stop_unconfirmed"
      ) {
        // The original terminal still owns live work. Keep this task busy and
        // stopping; neither report cancellation nor admit another execution.
        await this.store.requestRunStop(initial.id, new Date().toISOString());
        logger.warn("scheduled-tasks.execution.stop-unconfirmed", {
          component: "scheduled-tasks",
          runId: initial.id,
          error,
        });
        return;
      }
      const code = controller.signal.aborted
        ? "cancelled"
        : error instanceof Error
          ? "code" in error
            ? String(error.code)
            : error.message
          : "provider_failed";
      await this.store.finishExecution(initial.id, this.ownerId, {
        finishedAt: new Date().toISOString(),
        activeMs: Date.now() - executionStarted,
        ...(activeFallbackExecution !== undefined
          ? { fallbackExecution: activeFallbackExecution }
          : {}),
        ...(code === "provider_terminal_taken_over"
          ? { outcome: "blocked" as const }
          : {}),
        summary: null,
        error: {
          code: code === "provider_cancelled" ? "cancelled" : code,
          message: providerErrorMessage(code),
        },
      });
    } finally {
      this.active.delete(initial.id);
      this.shutdownControllers.delete(initial.id);
      this.restartSafeRuns.delete(initial.id);
    }
  }
}
