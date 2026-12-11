import { previousBlockerPrompt } from "./previous-blocker";
import { ServerMaintenance } from "./server-maintenance";
import { taskWorkspace, validateExecutionContext } from "./execution-context";
import { continuationPrompt } from "./continuation";
import { randomUUID } from "node:crypto";
import type { ScheduledRun } from "@runweave/shared/scheduled-tasks";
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
        } else if (!this.providers.has(task.provider)) {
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

  private resolveProvider(
    initial: ScheduledRun,
  ): ScheduledProviderAdapter | undefined {
    let provider = this.providers.get(initial.snapshot.provider);
    if (!provider) return undefined;
    if (
      initial.snapshot.provider === "codex" &&
      !initial.snapshot.origin &&
      this.terminalProvider
    ) {
      provider = this.terminalProvider;
    }
    if (
      initial.snapshot.provider === "codex" &&
      initial.snapshot.origin?.kind === "quick-input" &&
      initial.snapshot.origin.backgroundRuntime === "terminal" &&
      this.quickInputTerminalProvider
    ) {
      provider = this.quickInputTerminalProvider;
    }
    return provider;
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
    try {
      const cwd = await validateExecutionContext(
        initial,
        this.terminalSessionManager,
        !initial.threadRef && !reattached,
      );
      const provider = this.resolveProvider(initial);
      if (!provider) throw new Error("provider_unavailable");
      const budget = initial.executionBudget ?? this.limits;
      const persistedOutputBytes = Number(initial.outputCursor ?? 0);
      const remainingMs = reattached
        ? Math.max(
            1,
            (initial.executionLease?.deadlineAt ??
              executionStarted + budget.timeoutMs) - executionStarted,
          )
        : budget.timeoutMs - (initial.continuation?.activeMs ?? 0);
      const remainingBytes = budget.maxOutputBytes - persistedOutputBytes;
      if (!reattached && remainingMs <= 0) throw new Error("provider_timeout");
      if (remainingBytes <= 0)
        throw new Error("provider_output_limit_exceeded");
      const resuming = Boolean(!reattached && initial.threadRef && initial.continuation);
      const previous =
        !reattached &&
        !resuming &&
        initial.trigger === "scheduled" &&
        !initial.snapshot.origin &&
        initial.snapshot.schedule.kind !== "once"
          ? await this.store.previousFinishedRun(initial.id)
          : null;
      let initialOutputText: string | undefined;
      if (
        reattached &&
        initial.executionLease?.kind === "quick-input-terminal" &&
        persistedOutputBytes > 0
      ) {
        initialOutputText = (
          await this.store.readOutput(initial.id, 0, budget.maxOutputBytes)
        ).text;
      }
      const request: ScheduledProviderRequest = {
        runId: initial.id,
        ...(initial.activeAttemptId
          ? { attemptId: initial.activeAttemptId }
          : {}),
        source: {
          type: "scheduled-task",
          taskId: initial.taskId,
          runId: initial.id,
        },
        name: initial.snapshot.name,
        projectId:
          initial.executionContext.kind === "project"
            ? initial.executionContext.projectId
            : undefined,
        prompt: resuming
          ? continuationPrompt(initial)
          : previousBlockerPrompt(initial, previous),
        ...(resuming
          ? { resumeThreadId: initial.threadRef!.threadId }
          : reattached && initial.threadRef?.threadId
            ? { resumeThreadId: initial.threadRef.threadId }
            : {}),
        workingDirectory: cwd,
        model: initial.snapshot.model,
        effort: initial.snapshot.effort,
        continuationPolicy: initial.snapshot.continuationPolicy,
        maxOutputBytes: remainingBytes,
        maxWallTimeMs: remainingMs,
        initialOutputBytes: persistedOutputBytes,
        ...(initialOutputText !== undefined ? { initialOutputText } : {}),
        signal: controller.signal,
        shutdownSignal: shutdownController.signal,
        onSpawn: async (pid) => {
          await this.store.setRunOwnerPid(initial.id, this.ownerId, pid);
        },
        onLease: async (lease) => {
          await this.store.setRunExecutionLease(initial.id, this.ownerId, lease);
          if (lease.survivesRestart && !controller.signal.aborted) {
            this.restartSafeRuns.add(initial.id);
          } else {
            this.restartSafeRuns.delete(initial.id);
          }
        },
        onOutput: (text) =>
          this.store.appendOutput(initial.id, text, budget.maxOutputBytes),
        onThread: async (threadId) => {
          await this.store.setRunThread(initial.id, this.ownerId, threadId);
        },
        onTerminalRetained: async (binding) => {
          await this.store.putBinding(initial.id, binding);
        },
      };
      const result = reattached
        ? await (async () => {
            if (!initial.executionLease || !provider.reattach) {
              throw new Error("interrupted");
            }
            return await provider.reattach(request, initial.executionLease);
          })()
        : await provider.run(request);
      if (
        (resuming || (reattached && initial.threadRef)) &&
        result.threadId !== initial.threadRef!.threadId
      )
        throw new Error("provider_thread_mismatch");
      await this.store.setRunThread(initial.id, this.ownerId, result.threadId);
      await this.store.finishExecution(initial.id, this.ownerId, {
        finishedAt: new Date().toISOString(),
        activeMs: Date.now() - executionStarted,
        outcome: result.outcome,
        summary: result.summary || null,
        recovery: result.recovery,
        ...(result.artifacts && result.artifacts.length > 0
          ? { artifacts: result.artifacts }
          : {}),
        error: controller.signal.aborted
          ? { code: "cancelled", message: "运行已停止" }
          : result.outcome === "succeeded"
            ? null
            : {
                code:
                  result.outcome === "blocked" ? "task_blocked" : "task_failed",
                message: result.reason || result.summary,
              },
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

function providerErrorMessage(code: string): string {
  switch (code) {
    case "provider_timeout":
      return "The scheduled run exceeded its time limit";
    case "provider_output_limit_exceeded":
      return "The scheduled run exceeded its output limit";
    case "context_unavailable":
      return "The scheduled project directory is unavailable";
    case "provider_unavailable":
      return "The requested provider is unavailable";
    case "provider_thread_mismatch":
      return "恢复的对话身份不匹配，已停止自动继续。";
    case "provider_thread_missing":
      return "The provider did not return a persistent thread identity";
    case "provider_completion_missing":
      return "The provider exited without a confirmed completion event";
    case "provider_terminal_taken_over":
      return "用户已接管执行终端，已停止自动管理并保留终端。";
    case "provider_terminal_changed":
      return "执行终端或对话已变化，无法确认本次任务结果。";
    case "provider_history_unavailable":
      return "无法读取执行终端的原生对话记录，未确认任务成功。";
    case "provider_result_invalid":
      return "Agent 未返回有效的任务结果，无法确认成功。请查看输出或打开对话。";
    case "provider_output_persist_failed":
      return "运行输出或对话身份保存失败，已停止执行，请检查存储状态。";
    case "provider_stdin_failed":
      return "无法向 Agent 发送任务，请检查 CLI 启动输出。";
    case "provider_exit_nonzero":
      return "Agent 异常退出，请展开输出检查认证、配置或 CLI 错误。";
    case "interrupted":
      return "Backend stopped before execution completion could be confirmed; the prompt was not replayed";
    case "cancelled":
    case "provider_cancelled":
      return "The scheduled run was cancelled";
    default:
      if (code.includes("Timed out waiting for the terminal zsh prompt")) {
        return "等待终端 Shell 初始化超时，可能被交互式启动提示阻塞（如 Oh My Zsh 更新确认）；请查看保留终端或检查 Shell 启动配置。";
      }
      return "The scheduled provider failed";
  }
}
