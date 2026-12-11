import type { ScheduledRun } from "@runweave/shared/scheduled-tasks";
import type { TerminalSessionManager } from "../terminal/manager/manager";
import type { ScheduledProviderAdapter } from "./providers/types";
import type { ScheduledTaskStore } from "./storage/store";

export class ScheduledStopReconciler {
  private readonly pending = new Map<string, Promise<ScheduledRun>>();

  constructor(
    private readonly store: ScheduledTaskStore,
    private readonly terminalSessionManager: TerminalSessionManager,
    private readonly ownerId: string,
    private readonly resolveProvider: (
      run: ScheduledRun,
    ) => ScheduledProviderAdapter | undefined,
    private readonly isBusy: (runId: string) => boolean,
    private readonly isDisposed: () => boolean,
    private readonly wake: () => void,
  ) {}

  async reconcile(run: ScheduledRun, forceStop: boolean): Promise<ScheduledRun> {
    if (this.isDisposed() || this.isBusy(run.id)) return run;
    const existing = this.pending.get(run.id);
    if (existing) {
      const settled = await existing;
      if (
        !forceStop ||
        this.isDisposed() ||
        this.isBusy(run.id) ||
        settled.status !== "stopping" ||
        settled.terminalBinding?.error !== "provider_stop_unconfirmed"
      ) {
        return settled;
      }
      run = settled;
    }
    const task = this.execute(run, forceStop).finally(() => {
      if (this.pending.get(run.id) === task) {
        this.pending.delete(run.id);
      }
    });
    this.pending.set(run.id, task);
    return await task;
  }

  async waitForAll(): Promise<void> {
    await Promise.allSettled(this.pending.values());
  }

  private async execute(
    run: ScheduledRun,
    forceStop: boolean,
  ): Promise<ScheduledRun> {
    const provider = this.resolveProvider(run);
    if (!provider?.reconcileStopped) return run;
    const outcome = await provider.reconcileStopped(run, { forceStop });
    if (outcome === "still_running") {
      return (await this.store.getRun(run.id)) ?? run;
    }
    const binding = run.terminalBinding;
    if (
      binding &&
      binding.error === "provider_stop_unconfirmed" &&
      this.terminalSessionManager.getSession(binding.terminalSessionId)
    ) {
      await this.store
        .putBinding(run.id, {
          terminalSessionId: binding.terminalSessionId,
          panelId: binding.panelId,
          attachmentState: "ready",
        })
        .catch(() => undefined);
    }
    try {
      return await this.store.finishExecution(run.id, this.ownerId, {
        finishedAt: new Date().toISOString(),
        activeMs: 0,
        summary: null,
        error: { code: "cancelled", message: "运行已停止" },
      });
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "scheduled_run_not_owned"
      ) {
        this.wake();
        return (await this.store.getRun(run.id)) ?? run;
      }
      throw error;
    }
  }
}
