import { readTerminalTaskIdleRecycleMinutes } from "@runweave/config-node";
import type { TerminalTask } from "@runweave/shared/terminal/task";
import { logger } from "../../logging/index";
import type { TerminalSessionCreationOptions } from "../application/create-session";
import { deleteTerminalSession } from "../application/delete-session";
import { resolveEffectiveTerminalState } from "../application/terminal-state-projection";
import type { TerminalSessionManager } from "../manager/manager";
import { recordTerminalSessionDeleted } from "../runtime/activity-events";
import type { TerminalTaskStore } from "./store";

const recycleLogger = logger.child({
  component: "terminal-task-idle-recycle",
});

export class TerminalTaskIdleRecycler {
  private readonly idleSinceMs = new Map<string, number>();
  private readonly idleTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; fireAtMs: number }
  >();

  constructor(
    private readonly store: TerminalTaskStore,
    private readonly manager: TerminalSessionManager,
    private readonly options: TerminalSessionCreationOptions,
    private readonly unwatchTaskSession: (taskId: string) => void,
    private readonly enqueueSerial: (work: () => Promise<void>) => void,
    private readonly isActive: () => boolean,
  ) {}

  clearTimers(): void {
    for (const entry of this.idleTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.idleTimers.clear();
  }

  dispose(): void {
    this.clearTimers();
    this.idleSinceMs.clear();
  }

  cancel(taskId: string): void {
    const existing = this.idleTimers.get(taskId);
    if (existing) {
      clearTimeout(existing.timer);
      this.idleTimers.delete(taskId);
    }
    this.idleSinceMs.delete(taskId);
  }

  getProjectedRecycleAt(taskId: string): string | null | undefined {
    const task = this.store.tasks.get(taskId);
    if (!task || task.deliverToSource !== true) return undefined;
    const entry = this.idleTimers.get(taskId);
    if (!entry) return null;
    return new Date(entry.fireAtMs).toISOString();
  }

  isEligible(task: TerminalTask): boolean {
    if (
      task.deliverToSource !== true ||
      task.control !== "supervisor" ||
      !task.terminalSessionId ||
      task.dispatches.length === 0
    ) {
      return false;
    }
    const childSession = this.manager.getSession(task.terminalSessionId);
    if (!childSession) return false;
    const allDispatchesSettled = task.dispatches.every((d) => {
      const state = d.sourceDelivery?.state;
      return state === "delivered" || state === "manual_only";
    });
    if (!allDispatchesSettled) return false;
    const effectiveState = resolveEffectiveTerminalState(
      this.manager,
      this.options.terminalStateService,
      childSession,
    )?.state;
    return effectiveState === "agent_idle" || effectiveState === "shell_idle";
  }

  syncAll(): void {
    for (const task of this.store.tasks.values()) {
      if (task.deliverToSource === true) {
        this.syncForTask(task);
      }
    }
  }

  syncForTask(task: TerminalTask): void {
    if (!this.isActive()) return;
    const idleMinutes = readTerminalTaskIdleRecycleMinutes();
    const eligible = this.isEligible(task);
    if (idleMinutes <= 0 || !eligible) {
      const existing = this.idleTimers.get(task.taskId);
      if (existing) {
        clearTimeout(existing.timer);
        this.idleTimers.delete(task.taskId);
      }
      if (!eligible) {
        this.idleSinceMs.delete(task.taskId);
      }
      return;
    }

    let sinceMs = this.idleSinceMs.get(task.taskId);
    if (sinceMs === undefined) {
      sinceMs = Date.now();
      this.idleSinceMs.set(task.taskId, sinceMs);
    }
    const fireAtMs = sinceMs + idleMinutes * 60_000;
    const existing = this.idleTimers.get(task.taskId);
    if (existing && existing.fireAtMs === fireAtMs) return;
    if (existing) {
      clearTimeout(existing.timer);
      this.idleTimers.delete(task.taskId);
    }
    const delayMs = Math.max(0, fireAtMs - Date.now());
    const timer = setTimeout(() => {
      this.idleTimers.delete(task.taskId);
      if (!this.isActive()) return;
      this.enqueueSerial(() => this.executeRecycle(task.taskId));
    }, delayMs);
    timer.unref();
    this.idleTimers.set(task.taskId, { timer, fireAtMs });
  }

  private async executeRecycle(taskId: string): Promise<void> {
    if (!this.isActive()) return;
    const task = this.store.tasks.get(taskId);
    if (!task) return;
    const idleMinutes = readTerminalTaskIdleRecycleMinutes();
    if (idleMinutes <= 0 || !this.isEligible(task)) {
      this.syncForTask(task);
      return;
    }
    const sinceMs = this.idleSinceMs.get(taskId);
    if (sinceMs !== undefined && Date.now() < sinceMs + idleMinutes * 60_000) {
      this.syncForTask(task);
      return;
    }
    const childSessionId = task.terminalSessionId;
    if (!childSessionId) return;
    const childSession = this.manager.getSession(childSessionId);
    if (!childSession) return;

    this.cancel(taskId);
    this.unwatchTaskSession(taskId);
    try {
      const deleted = await deleteTerminalSession(childSessionId, {
        ...this.options,
        terminalSessionManager: this.manager,
      });
      if (deleted) {
        this.options.terminalEventService?.record({
          kind: "terminal_session_deleted",
          terminalSessionId: childSessionId,
          projectId: childSession.projectId,
          payload: {
            terminalSessionId: childSessionId,
            projectId: childSession.projectId,
          },
        });
        this.options.terminalEventService?.record({
          kind: "terminal_task_changed",
          terminalSessionId: childSessionId,
          projectId: childSession.projectId,
          payload: {
            taskId,
            sourceTerminalSessionId: task.sourceTerminalSessionId ?? null,
            terminalSessionId: childSessionId,
            reason: "deleted",
          },
        });
        recordTerminalSessionDeleted(this.options.activity, childSession);
        recycleLogger.info("terminal.task.idle-recycled", {
          taskId,
          terminalSessionId: childSessionId,
          idleMinutes,
        });
      }
    } catch (error) {
      recycleLogger.warn("terminal.task.idle-recycle-failed", {
        taskId,
        terminalSessionId: childSessionId,
        error,
      });
    }
  }
}
