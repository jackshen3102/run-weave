import { configuration } from "@runweave/config-node";
import { TERMINAL_TASK_CONFIG_DOMAIN } from "@runweave/shared/configuration";
import type {
  DeliverTaskDispatchNowRequest,
  DeliverTaskDispatchNowResponse,
  TaskSourceDeliveryManualReason,
  TerminalTask,
} from "@runweave/shared/terminal/task";
import { logger } from "../../logging/index";
import { AppServerHistoryGateway } from "../../work-history/app-server-history-gateway";
import type { TerminalSessionCreationOptions } from "../application/create-session";
import type { TerminalSessionManager } from "../manager/manager";
import { observeTerminalSubmittedInput } from "../runtime/input-admission";
import {
  type BoundSourceReply,
  readSourceBinding,
  rebindPersistedSourceReply,
} from "../source-reply";
import { type TaskSourceDeliveryHook, TerminalTaskError } from "./contracts";
import { TerminalTaskIdleRecycler } from "./idle-recycle";
import { executeDeliverDispatchNow } from "./manual-delivery";
import type { TerminalTaskService } from "./service";
import {
  advanceInFlightDispatch,
  advanceQueuedInitialDispatch,
  bindingKey,
  deliverPendingReceipt,
  parseTimestampMs,
  shouldStillCollectReceipt,
  type SourceDeliveryStepContext,
} from "./source-delivery-steps";
import type { TerminalTaskStore } from "./store";

const sourceDeliveryLogger = logger.child({
  component: "terminal-task-source-delivery",
});

const NOT_READY_SUPERVISION_SKIP_MAX_AGE_MS = 30 * 60_000;
const NOT_READY_SUPERVISION_SKIP_HARD_CAP_MS = 6 * 60 * 60_000;
const ACTIVE_POLL_INTERVAL_MS = 1_000;
const DEFAULT_SUBTASK_DRAFT_GRACE_MS = 90_000;

export interface PendingAutoSubtaskTarget {
  terminalSessionId: string;
  panelId: string | null;
  threadId: string;
}

export class TerminalTaskSourceDeliveryService implements TaskSourceDeliveryHook {
  private readonly bindings = new Map<string, BoundSourceReply>();
  private readonly deliveryTexts = new Map<string, string>();
  private readonly draftDeferredSince = new Map<string, number>();
  private readonly idleRecycler: TerminalTaskIdleRecycler;
  private readonly draftGraceMs: number;
  private tickTimer: ReturnType<typeof setTimeout> | null = null;
  private unlistenEvents: (() => void) | null = null;
  private unlistenSubmittedInput: (() => void) | null = null;
  private unregisterConfig: (() => void) | null = null;
  private tail: Promise<void> = Promise.resolve();
  private started = false;
  private closing = false;
  private queued = false;
  private rerunRequested = false;

  constructor(
    private readonly store: TerminalTaskStore,
    private readonly tasks: TerminalTaskService,
    private readonly manager: TerminalSessionManager,
    private readonly options: TerminalSessionCreationOptions,
    private readonly history = new AppServerHistoryGateway(),
    serviceOptions?: { draftGraceMs?: number },
  ) {
    this.draftGraceMs = serviceOptions?.draftGraceMs ?? DEFAULT_SUBTASK_DRAFT_GRACE_MS;
    this.idleRecycler = new TerminalTaskIdleRecycler(
      this.store,
      this.manager,
      this.options,
      (taskId) => this.tasks.unwatchTaskSession(taskId),
      (work) => {
        const next = this.tail.catch(() => undefined).then(work);
        this.tail = next;
      },
      () => this.started && !this.closing,
    );
    this.tasks.attachSourceDelivery(this);
  }

  start(): void {
    if (this.started || this.closing) return;
    this.started = true;
    this.unlistenEvents =
      this.options.terminalEventService?.subscribe((event) => {
        if (event.kind === "terminal_task_changed") return;
        this.wake();
      }) ?? null;
    this.unlistenSubmittedInput = observeTerminalSubmittedInput(() =>
      this.wake(),
    );
    this.unregisterConfig = configuration().register(
      TERMINAL_TASK_CONFIG_DOMAIN,
      () => this.onConfigurationChanged(),
    );
    this.wake();
  }

  stop(): void {
    this.started = false;
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    this.idleRecycler.clearTimers();
    this.unlistenEvents?.();
    this.unlistenEvents = null;
    this.unlistenSubmittedInput?.();
    this.unlistenSubmittedInput = null;
    this.unregisterConfig?.();
    this.unregisterConfig = null;
  }

  async dispose(): Promise<void> {
    this.closing = true;
    this.stop();
    await this.tail.catch(() => undefined);
    this.idleRecycler.dispose();
    this.bindings.clear();
    this.deliveryTexts.clear();
    this.draftDeferredSince.clear();
  }

  onConfigurationChanged(): void {
    if (this.closing || !this.started) return;
    this.idleRecycler.syncAll();
    this.wake();
  }

  registerDispatchBinding(
    taskId: string,
    dispatchId: string,
    reply: BoundSourceReply,
  ): void {
    if (this.closing) return;
    this.bindings.set(bindingKey(taskId, dispatchId), reply);
  }

  clearDispatchBinding(taskId: string, dispatchId: string): void {
    const key = bindingKey(taskId, dispatchId);
    this.bindings.delete(key);
    this.deliveryTexts.delete(key);
    this.draftDeferredSince.delete(key);
  }

  clearTaskBindings(taskId: string): void {
    const prefix = `${taskId}\u0000`;
    for (const key of this.bindings.keys()) {
      if (key.startsWith(prefix)) this.bindings.delete(key);
    }
    for (const key of this.deliveryTexts.keys()) {
      if (key.startsWith(prefix)) this.deliveryTexts.delete(key);
    }
    for (const key of this.draftDeferredSince.keys()) {
      if (key.startsWith(prefix)) this.draftDeferredSince.delete(key);
    }
  }

  cancelIdleRecycle(taskId: string): void {
    this.idleRecycler.cancel(taskId);
  }

  getProjectedIdleRecycleAt(taskId: string): string | null | undefined {
    return this.idleRecycler.getProjectedRecycleAt(taskId);
  }

  onChildHumanControl(taskId: string): void {
    this.idleRecycler.cancel(taskId);
    this.clearTaskBindings(taskId);
    this.wake();
  }

  onTaskInterrupted(taskId: string): void {
    this.clearTaskBindings(taskId);
    this.wake();
  }

  notifyTaskUpdated(taskId?: string): void {
    void taskId;
    this.wake();
  }

  reconcileTaskBoundRepliesSync(
    task: TerminalTask,
    options?: { persist?: boolean },
  ): boolean {
    if (task.deliverToSource !== true || task.phase === "creating") return false;
    let changed = false;
    const childAlive = Boolean(
      task.terminalSessionId && this.manager.getSession(task.terminalSessionId),
    );
    const parentAlive = Boolean(
      task.sourceTerminalSessionId &&
        this.manager.getSession(task.sourceTerminalSessionId),
    );

    for (const dispatch of task.dispatches) {
      const delivery = dispatch.sourceDelivery;
      if (
        !delivery ||
        (delivery.state !== "not_ready" && delivery.state !== "pending")
      ) {
        continue;
      }
      const key = bindingKey(task.taskId, dispatch.dispatchId);
      let nextReason: TaskSourceDeliveryManualReason | null = null;
      if (task.control === "human") {
        nextReason = "child_human_control";
      } else if (!childAlive) {
        nextReason = "interrupted_or_closed";
        if (dispatch.status === "queued") {
          dispatch.status = "failed_before_send";
          dispatch.sentAt = null;
        }
      } else if (!parentAlive) {
        nextReason = "parent_deleted";
      } else {
        let reply = this.bindings.get(key);
        if (!reply && task.sourceTerminalSessionId && task.sourceReplyTarget?.threadId) {
          try {
            const source = readSourceBinding(this.manager, task.sourceTerminalSessionId);
            const rebound = rebindPersistedSourceReply(
              this.manager,
              this.options,
              source,
              task.sourceReplyTarget,
              () => this.tasks.hasHumanControlHandoff(task.sourceTerminalSessionId!),
              { draftCheckMode: "post_bind_when_running" },
            );
            if (rebound) {
              this.bindings.set(key, rebound);
              reply = rebound;
            }
          } catch {
            // Fall through to parent_target_changed below.
          }
        }
        if (!reply) {
          nextReason = "parent_target_changed";
        } else {
          const replyStatus = reply.status();
          if (replyStatus === "ready" || replyStatus === "busy") {
            this.draftDeferredSince.delete(key);
          } else if (replyStatus === "draft_active") {
            const nowMs = Date.now();
            const since = this.draftDeferredSince.get(key) ?? nowMs;
            if (!this.draftDeferredSince.has(key)) this.draftDeferredSince.set(key, since);
            if (nowMs - since >= this.draftGraceMs) {
              this.draftDeferredSince.delete(key);
              nextReason = "parent_had_input";
            }
          } else if (replyStatus === "human") {
            this.draftDeferredSince.delete(key);
            nextReason = "parent_had_input";
          } else if (replyStatus === "changed") {
            this.draftDeferredSince.delete(key);
            nextReason =
              task.sourceTerminalSessionId &&
              !this.manager.getSession(task.sourceTerminalSessionId)
                ? "parent_deleted"
                : "parent_target_changed";
          }
        }
      }
      if (nextReason) {
        dispatch.sourceDelivery = {
          ...delivery,
          state: "manual_only",
          manualReason: nextReason,
        };
        this.bindings.delete(key);
        this.deliveryTexts.delete(key);
        this.draftDeferredSince.delete(key);
        changed = true;
      }
    }

    if (changed && options?.persist !== false) {
      void this.tasks
        .mutateTask(
          task.taskId,
          () => ({ changed: true, result: undefined }),
          "delivery_changed",
        )
        .catch(() => undefined);
    }
    return changed;
  }

  private async reconcileTaskBoundReplies(
    taskId: string,
  ): Promise<TerminalTask | undefined> {
    await this.tasks.mutateTask(
      taskId,
      (live) => ({
        changed: this.reconcileTaskBoundRepliesSync(live, { persist: false }),
        result: undefined,
      }),
      "delivery_changed",
    );
    return this.store.tasks.get(taskId);
  }

  reconcileAllBoundRepliesSync(): void {
    for (const task of this.store.tasks.values()) {
      if (task.deliverToSource === true) this.reconcileTaskBoundRepliesSync(task);
    }
  }

  hasPendingAutoSubtask(target: PendingAutoSubtaskTarget): boolean {
    const nowMs = Date.now();
    for (const task of this.store.tasks.values()) {
      if (
        task.deliverToSource !== true ||
        task.sourceTerminalSessionId !== target.terminalSessionId
      ) {
        continue;
      }
      this.reconcileTaskBoundRepliesSync(task);
      if (
        !task.sourceReplyTarget ||
        task.sourceReplyTarget.threadId !== target.threadId ||
        (task.sourceReplyTarget.panelId ?? null) !== (target.panelId ?? null)
      ) {
        continue;
      }
      for (const dispatch of task.dispatches) {
        const state = dispatch.sourceDelivery?.state;
        if (state === "pending" || state === "writing") return true;
        if (state === "not_ready") {
          const createdMs = parseTimestampMs(
            dispatch.createdAt ?? dispatch.sentAt ?? task.createdAt,
            NaN,
          );
          const childSession = task.terminalSessionId
            ? this.manager.getSession(task.terminalSessionId)
            : null;
          const childPanel = task.panelId ? this.manager.getPanel(task.panelId) : null;
          const childLiveState = (childPanel ?? childSession)?.terminalState?.state;
          const childActivelyRunning =
            Boolean(childSession && childSession.status === "running") &&
            (childLiveState === "agent_running" || childLiveState === "agent_starting");
          const maxAgeMs = childActivelyRunning
            ? NOT_READY_SUPERVISION_SKIP_HARD_CAP_MS
            : NOT_READY_SUPERVISION_SKIP_MAX_AGE_MS;
          if (
            Number.isFinite(createdMs) &&
            nowMs - createdMs <= maxAgeMs
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private stepContext(): SourceDeliveryStepContext {
    return {
      store: this.store,
      tasks: this.tasks,
      manager: this.manager,
      options: this.options,
      history: this.history,
      bindings: this.bindings,
      deliveryTexts: this.deliveryTexts,
      clearDispatchBinding: (taskId, dispatchId) =>
        this.clearDispatchBinding(taskId, dispatchId),
    };
  }

  private hasActiveWorkNeedingTick(): boolean {
    for (const task of this.store.tasks.values()) {
      if (task.deliverToSource !== true || task.phase === "creating") continue;
      const childAlive = Boolean(
        task.terminalSessionId &&
          this.manager.getSession(task.terminalSessionId),
      );
      if (
        task.dispatches.some(
          (d) =>
            d.sourceDelivery?.state === "not_ready" ||
            d.sourceDelivery?.state === "pending",
        )
      ) {
        return true;
      }
      if (
        childAlive &&
        task.control === "supervisor" &&
        task.dispatches.some(
          (d) =>
            d.status === "queued" ||
            ((d.status === "written" || d.status === "received") &&
              shouldStillCollectReceipt(task, d)),
        )
      ) {
        return true;
      }
    }
    return false;
  }

  private scheduleTickIfNeeded(): void {
    if (this.closing || !this.started) return;
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    if (!this.hasActiveWorkNeedingTick()) return;
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null;
      this.wake();
    }, ACTIVE_POLL_INTERVAL_MS);
    this.tickTimer.unref();
  }

  private wake(): void {
    if (this.closing || !this.started) return;
    if (this.queued) {
      this.rerunRequested = true;
      return;
    }
    this.queued = true;
    const pass = this.tail
      .catch(() => undefined)
      .then(async () => {
        try {
          do {
            this.rerunRequested = false;
            if (this.closing || !this.started) break;
            const taskIds = [...this.store.tasks.values()]
              .filter((task) => task.deliverToSource === true)
              .map((task) => task.taskId);
            for (const taskId of taskIds) {
              if (this.closing || !this.started) break;
              try {
                await this.reconcileTask(taskId);
              } catch (error) {
                sourceDeliveryLogger.warn(
                  "terminal.task.source-delivery.reconcile-failed",
                  { taskId, error },
                );
              }
            }
          } while (this.rerunRequested && !this.closing && this.started);
        } finally {
          this.queued = false;
          this.scheduleTickIfNeeded();
        }
      });
    this.tail = pass;
  }

  private async reconcileTask(taskId: string): Promise<void> {
    const initialLookup = this.store.tasks.get(taskId);
    if (
      !initialLookup ||
      initialLookup.deliverToSource !== true ||
      initialLookup.phase === "creating"
    ) {
      return;
    }

    const initialTask = await this.reconcileTaskBoundReplies(taskId);
    if (
      !initialTask ||
      initialTask.deliverToSource !== true ||
      initialTask.phase === "creating"
    ) {
      return;
    }
    if (initialTask.control === "human") {
      this.idleRecycler.cancel(taskId);
      return;
    }

    const childSession = initialTask.terminalSessionId
      ? this.manager.getSession(initialTask.terminalSessionId)
      : null;
    if (!childSession) {
      this.tasks.unwatchTaskSession(taskId);
      this.idleRecycler.cancel(taskId);
      this.clearTaskBindings(taskId);
      await this.tasks.mutateTask(taskId, (live) => {
        let changed = false;
        if (live.idleRecycleAt != null) {
          live.idleRecycleAt = null;
          changed = true;
        }
        for (const d of live.dispatches) {
          if (d.status === "queued") {
            d.status = "failed_before_send";
            d.sentAt = null;
            changed = true;
          }
          if (
            d.sourceDelivery &&
            (d.sourceDelivery.state === "not_ready" ||
              d.sourceDelivery.state === "pending")
          ) {
            d.sourceDelivery = {
              ...d.sourceDelivery,
              state: "manual_only",
              manualReason: "interrupted_or_closed",
            };
            changed = true;
          }
        }
        return { changed, result: undefined };
      }, "delivery_changed");
      return;
    }

    const ctx = this.stepContext();
    const queued = initialTask.dispatches.find((d) => d.status === "queued");
    if (queued && shouldStillCollectReceipt(initialTask, queued)) {
      await advanceQueuedInitialDispatch(ctx, initialTask, queued);
    }

    const afterStart = await this.reconcileTaskBoundReplies(taskId);
    if (!afterStart || afterStart.control !== "supervisor") return;
    const inFlight = afterStart.dispatches.find(
      (d) =>
        (d.status === "written" || d.status === "received") &&
        shouldStillCollectReceipt(afterStart, d),
    );
    if (inFlight) {
      await advanceInFlightDispatch(ctx, afterStart, inFlight);
    }

    const forDelivery = await this.reconcileTaskBoundReplies(taskId);
    if (!forDelivery || forDelivery.control !== "supervisor") return;
    for (const d of forDelivery.dispatches) {
      if (this.closing || !this.started) return;
      if (d.sourceDelivery?.state === "pending") {
        await deliverPendingReceipt(ctx, forDelivery, d);
      }
    }

    const finalTask = this.store.tasks.get(taskId);
    if (finalTask) this.idleRecycler.syncForTask(finalTask);
  }

  private enqueueExclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.closing) {
      return Promise.reject(
        new TerminalTaskError(
          503,
          "service_closed",
          "Task source delivery service is closing",
        ),
      );
    }
    const result = this.tail.catch(() => undefined).then(work);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  deliverDispatchNow(
    taskId: string,
    dispatchId: string,
    request: DeliverTaskDispatchNowRequest,
  ): Promise<DeliverTaskDispatchNowResponse> {
    return this.enqueueExclusive(() =>
      executeDeliverDispatchNow(
        {
          store: this.store,
          tasks: this.tasks,
          manager: this.manager,
          options: this.options,
          idleRecycler: this.idleRecycler,
          clearDispatchBinding: (tid, did) => this.clearDispatchBinding(tid, did),
        },
        taskId,
        dispatchId,
        request,
      ),
    );
  }
}
