import {
  listAllAgentCommandNames,
  type AgentProviderId,
} from "@runweave/shared/agent-providers";
import { PiSessionReader } from "../pi/session-reader.js";
import { isNewerPiContext, type PiAgentContext } from "@runweave/shared/terminal/pi-agent";
import type {
  AppServerAgentKind,
  AppServerThreadDetail,
  AppServerThreadRef,
} from "@runweave/shared/app-server-events";
import { resolveAppServerEventThreadId } from "@runweave/shared/trajectory";
import type { CodexThreadStatusReader } from "../codex/client.js";
import type { CodexRolloutLifecycleReaderLike } from "../codex/lifecycle-reader.js";
import { CodexLifecycleMonitor, type CodexLifecycleHint } from "../codex/lifecycle-monitor.js";
import type { AppServerEventCenter } from "../events/center.js";
import type { TraeThreadLifecycleReader } from "../trae/lifecycle-reader.js";

const DEFAULT_START_DELAY_MS = 10_000;
const DEFAULT_INTERVAL_MS = 30_000;
const ACTIVE_WINDOW_MS = 3 * 60 * 60 * 1000;
const MAX_CANDIDATE_THREADS = 100;
const RECONCILED_PROVIDER_IDS: readonly AgentProviderId[] = [
  "codex",
  "traex",
  "pi",
];
const RECONCILED_AGENTS = new Set<AppServerAgentKind>(
  RECONCILED_PROVIDER_IDS.flatMap(
    (id) => listAllAgentCommandNames(id) as AppServerAgentKind[],
  ),
);

interface ObservedThreadState {
  pi?: PiAgentContext;
  operationId?: string | null;
  status: "idle" | "running";
  lifecycleType: string;
  lifecycleCursor: string;
  detailStatus: AppServerThreadDetail["status"] | null;
  preview: string | null;
  turnId: string | null;
  error?: { code: string; message: string };
}

export interface AgentThreadStatusReconcilerOptions {
  eventCenter: AppServerEventCenter;
  codexStatusReader: CodexThreadStatusReader;
  codexRolloutLifecycleReader: CodexRolloutLifecycleReaderLike;
  traeLifecycleReader: TraeThreadLifecycleReader;
  piSessionReader?: PiSessionReader;
  sourceInstanceId: string;
  startDelayMs?: number;
  intervalMs?: number;
}

export class AgentThreadStatusReconciler {
  private readonly startedAt = Date.now();
  private readonly startDelayMs: number;
  private readonly intervalMs: number;
  private startTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private stopped = true;
  private running = false;
  private lastStartedAt: number | null = null;
  private lastCompletedAt: number | null = null;
  private lastFailedAt: number | null = null;
  private consecutiveFailures = 0;
  private monitor: CodexLifecycleMonitor | null = null;
  private unsubscribe: (() => void) | null = null;
  private round: Promise<void> | null = null;

  constructor(private readonly options: AgentThreadStatusReconcilerOptions) {
    this.startDelayMs = options.startDelayMs ?? DEFAULT_START_DELAY_MS;
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  start(): void {
    if (this.startTimer || this.intervalTimer) {
      return;
    }
    this.stopped = false;
    if (this.options.codexRolloutLifecycleReader.findThreadPath) {
      this.monitor = new CodexLifecycleMonitor(this.options.codexRolloutLifecycleReader,
        (hint) => this.reconcileNativeHint(hint));
      this.unsubscribe = this.options.eventCenter.subscribe((event) => {
        const id = resolveAppServerEventThreadId(event);
        if (!id || this.stopped) return;
        const thread = this.options.eventCenter.getStateStore().getThread(id);
        if (!thread || thread.agent !== "codex") return;
        const payload = event.payload as Record<string, unknown> | null;
        const hook = event.kind === "agent.hook"
          ? String(payload?.stateHookEvent ?? payload?.normalizedEvent ?? payload?.rawHookEvent ?? "").replaceAll("_", "").toLowerCase()
          : "";
        if (event.kind === "thread.state.changed" || hook === "sessionstart" || hook === "userpromptsubmit")
          this.monitor?.track(thread, hook === "userpromptsubmit" || hook === "sessionstart");
        if (hook === "interrupt") this.monitor?.request(id);
      });
      this.monitor.sync(this.collectCandidates());
    }
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      if (this.stopped) {
        return;
      }
      this.scheduleTick();
      this.intervalTimer = setInterval(() => {
        this.scheduleTick();
      }, this.intervalMs);
      this.intervalTimer.unref?.();
    }, this.startDelayMs);
    this.startTimer.unref?.();
    logInfo("agent-thread-status-reconciler.started", {
      message: "Agent thread status reconciler scheduled",
      startDelayMs: this.startDelayMs,
      intervalMs: this.intervalMs,
      providers: [...RECONCILED_AGENTS],
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    this.unsubscribe?.();
    this.unsubscribe = null;
    await this.monitor?.stop();
    await this.round;
    this.monitor = null;
    this.options.codexStatusReader.shutdown();
    this.options.codexRolloutLifecycleReader.shutdown();
    this.options.traeLifecycleReader.shutdown();
  }

  getStatusSnapshot() {
    return {
      startedAt: this.startedAt,
      startDelayMs: this.startDelayMs,
      intervalMs: this.intervalMs,
      running: this.running,
      lastStartedAt: this.lastStartedAt,
      lastCompletedAt: this.lastCompletedAt,
      lastFailedAt: this.lastFailedAt,
      consecutiveFailures: this.consecutiveFailures,
      nativeMonitor: this.monitor?.getStatusSnapshot() ?? null,
    };
  }

  private scheduleTick(): void {
    if (this.stopped || this.round) return;
    this.round = this.tick().finally(() => { this.round = null; });
  }

  private async reconcileNativeHint(hint: CodexLifecycleHint): Promise<void> {
    const monitor = this.monitor;
    if (!monitor?.isCurrent(hint)) return;
    const thread = this.options.eventCenter.getStateStore().getThread(hint.threadId);
    if (!thread || thread.agent !== "codex" || !["running", "starting"].includes(thread.status)) return;
    const lifecycle = await this.options.codexRolloutLifecycleReader.readLatestLifecycle(hint.threadId);
    if (!lifecycle || lifecycle.status !== "idle" || lifecycle.cursor !== hint.lifecycle.cursor ||
      lifecycle.turnId !== hint.lifecycle.turnId || isOlderThanThreadProjection(lifecycle.timestamp, thread)) return;
    const observed: ObservedThreadState = {
      status: "idle", lifecycleType: `rollout:${lifecycle.type}`, lifecycleCursor: lifecycle.cursor,
      detailStatus: null, preview: null, turnId: lifecycle.turnId, error: lifecycle.error,
    };
    if (this.isAlreadyProjected(thread, observed)) return;
    await this.recordObservation(thread, observed, () => !this.stopped && monitor.isCurrent(hint) &&
      this.options.eventCenter.getStateStore().getThread(thread.threadId)?.lastEventId === thread.lastEventId);
  }

  private async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    this.lastStartedAt = Date.now();
    try {
      await this.reconcileOnce();
      this.lastCompletedAt = Date.now();
      this.consecutiveFailures = 0;
    } catch (error) {
      this.lastFailedAt = Date.now();
      this.consecutiveFailures += 1;
      logWarn("agent-thread-status-reconciler.failed", {
        message: "Agent thread status reconciliation round failed",
        error: serializeError(error),
      });
    } finally {
      this.running = false;
    }
  }

  private async reconcileOnce(): Promise<void> {
    const candidates = this.collectCandidates();
    this.monitor?.sync(candidates);
    for (const thread of candidates) {
      let observed: ObservedThreadState | null = null;
      try {
        observed = await this.readObservedState(thread);
      } catch (error) {
        logWarn("agent-thread-status-reconciler.read-failed", {
          message: "Failed to read agent thread status",
          provider: thread.agent,
          threadId: thread.threadId,
          terminalSessionId: thread.terminalSessionId,
          error: serializeError(error),
        });
        continue;
      }
      if (!observed) {
        continue;
      }
      if (this.stopped) return;
      const currentThread = this.options.eventCenter
        .getStateStore()
        .getThread(thread.threadId);
      if (
        !currentThread ||
        currentThread.lastEventId !== thread.lastEventId ||
        this.isAlreadyProjected(currentThread, observed) ||
        this.shouldDeferCodexMismatch(currentThread, observed)
      ) {
        continue;
      }
      await this.recordObservation(currentThread, observed);
    }
  }

  private collectCandidates(): AppServerThreadRef[] {
    const cutoff = Date.now() - ACTIVE_WINDOW_MS;
    return this.options.eventCenter
      .getStateStore()
      .listThreads({ limit: 10_000 })
      .filter((thread) => RECONCILED_AGENTS.has(thread.agent))
      .filter((thread) => !thread.threadId.startsWith("unknown-thread:"))
      .filter((thread) => {
        // A lost Stop hook must remain recoverable even after a long turn.
        if (thread.status === "running") return true;
        const lastActivityAtMs = Date.parse(thread.lastActivityAt);
        return !Number.isFinite(lastActivityAtMs) || lastActivityAtMs >= cutoff;
      })
      .sort(
        (left, right) =>
          Date.parse(right.lastActivityAt) - Date.parse(left.lastActivityAt),
      )
      .slice(0, MAX_CANDIDATE_THREADS);
  }

  private async readObservedState(
    thread: AppServerThreadRef,
  ): Promise<ObservedThreadState | null> {
    if (thread.agent === "pi") {
      const result = await (this.options.piSessionReader ?? new PiSessionReader()).read(thread);
      const fact = result?.latest;
      if (!fact || !thread.pi || fact.instanceId !== thread.pi.instanceId ||
          !isNewerPiContext(fact, thread.pi) || fact.terminalSessionId !== thread.terminalSessionId ||
          fact.tmuxPaneId !== this.options.eventCenter.getStateStore().getThreadTmuxPaneId(thread.threadId) ||
          (fact.hook !== "UserPromptSubmit" && fact.event !== "agent_settled")) return null;
      return { pi: fact, operationId: fact.operationId, status: fact.event === "agent_settled" ? "idle" : "running",
        lifecycleType: fact.event, lifecycleCursor: `${fact.instanceId}:${fact.sequence}`,
        detailStatus: result!.summary.status, preview: result!.summary.preview, turnId: fact.runId };
    }
    if (thread.agent === "codex") {
      const lifecycle =
        await this.options.codexRolloutLifecycleReader.readLatestLifecycle(thread.threadId);
      // Local running facts need no auxiliary executor round trip.
      if (lifecycle?.status === "running" &&
          (thread.status === "running" || !isOlderThanThreadProjection(lifecycle.timestamp, thread))) {
        return {
          status: "running", lifecycleType: `rollout:${lifecycle.type}`, lifecycleCursor: lifecycle.cursor,
          detailStatus: null, preview: null, turnId: lifecycle.turnId,
        };
      }
      let status: Awaited<
        ReturnType<CodexThreadStatusReader["readThreadStatus"]>
      > = null;
      let statusReadError: unknown = null;
      try {
        status = await this.options.codexStatusReader.readThreadStatus(
          thread.threadId,
        );
      } catch (error) {
        statusReadError = error;
      }
      const sameObservedFailure = lifecycle?.error && thread.status === "idle" &&
        thread.lastLifecycleType === `rollout:${lifecycle.type}` &&
        thread.lastLifecycleCursor === lifecycle.cursor;
      const followsObservedStart = lifecycle && thread.lastLifecycleType === "rollout:task_started" &&
        newerRolloutCursor(lifecycle.cursor, thread.lastLifecycleCursor);
      if (
        lifecycle?.status === "idle" &&
        (!isOlderThanThreadProjection(lifecycle.timestamp, thread) || sameObservedFailure || followsObservedStart) &&
        // A terminal error is a fact even if a Hook already marked the thread
        // idle, or thread/read still reports active. Never adopt an old turn.
        (lifecycle.error || (thread.status === "running" && status !== "active"))
      ) {
        return {
          status: lifecycle.status,
          lifecycleType: `rollout:${lifecycle.type}`,
          lifecycleCursor: lifecycle.cursor,
          detailStatus: null,
          preview: null,
          turnId: lifecycle.turnId,
          error: lifecycle.error,
        };
      }
      if (status === "active") {
        return {
          status: "running",
          lifecycleType: `thread/read:${status}`,
          lifecycleCursor: `thread/read:${status}`,
          detailStatus: null,
          preview: null,
          turnId: null,
        };
      }
      if (statusReadError) {
        throw statusReadError;
      }
      return null;
    }

    const detail = await this.options.traeLifecycleReader.readThread(
      thread.threadId,
      thread.agent,
    );
    const lifecycle = detail?.lifecycle.at(-1);
    if (!detail || !lifecycle) {
      return null;
    }
    const observedStatus =
      lifecycle.type === "task_started"
        ? "running"
        : lifecycle.type === "task_complete" ||
            lifecycle.type === "turn_aborted"
          ? "idle"
          : null;
    if (!observedStatus) {
      return null;
    }
    return {
      status: observedStatus,
      lifecycleType: lifecycle.type,
      lifecycleCursor: lifecycle.cursor,
      detailStatus: detail.status,
      preview: detail.preview,
      turnId: lifecycle.turnId,
    };
  }

  private isAlreadyProjected(
    thread: AppServerThreadRef,
    observed: ObservedThreadState,
  ): boolean {
    const lifecycleAlreadyProjected =
      thread.lifecycleStatus === "available" &&
      thread.lastLifecycleCursor === observed.lifecycleCursor &&
      thread.lastLifecycleType === observed.lifecycleType;
    return (
      lifecycleAlreadyProjected &&
      (thread.agent !== "codex" || thread.status === observed.status)
    );
  }

  private shouldDeferCodexMismatch(
    thread: AppServerThreadRef,
    observed: ObservedThreadState,
  ): boolean {
    if (thread.agent !== "codex" || thread.status === observed.status) {
      return false;
    }
    const updatedAtMs = Date.parse(thread.updatedAt);
    return (
      Number.isFinite(updatedAtMs) && Date.now() - updatedAtMs < this.intervalMs
    );
  }

  private async recordObservation(
    thread: AppServerThreadRef,
    observed: ObservedThreadState,
    isCurrent?: () => boolean,
  ): Promise<void> {
    const compensation = observed.status !== thread.status;
    const input = {
      kind: "agent.lifecycle.observed",
      source: {
        app: "app-server" as const,
        instanceId: this.options.sourceInstanceId,
        pid: process.pid,
      },
      scope: {
        projectId: thread.projectId,
        terminalSessionId: thread.terminalSessionId,
        terminalPanelId: thread.terminalPanelId,
        terminalTmuxPaneId: this.options.eventCenter
          .getStateStore()
          .getThreadTmuxPaneId(thread.threadId),
        runId: thread.runId,
        cwd: thread.cwd,
      },
      correlationId: thread.threadId,
      dedupeKey: [
        "agent-thread-lifecycle",
        thread.agent,
        thread.threadId,
        thread.lastEventId,
        observed.lifecycleType,
        observed.lifecycleCursor,
      ].join(":"),
      payload: {
        source: thread.agent,
        ...(observed.pi ? { pi: observed.pi, operationId: observed.operationId } : {}),
        threadId: thread.threadId,
        observedStatus: observed.status,
        lifecycleStatus: "available",
        observedLifecycle: observed.lifecycleType,
        lifecycleCursor: observed.lifecycleCursor,
        detailStatus: observed.detailStatus,
        preview: observed.preview,
        turnId: observed.turnId,
        ...(observed.error ? { errorCode: observed.error.code, errorMessage: observed.error.message } : {}),
        compensation,
        compensationReason: compensation
          ? `${thread.agent}_thread_status_mismatch`
          : null,
        previousAppServerStatus: thread.status,
        lastProjectedEventId: thread.lastEventId,
      },
    };
    const result = isCurrent
      ? await this.options.eventCenter.recordIfCurrent(input, isCurrent)
      : await this.options.eventCenter.record(input);
    if (!result?.created) {
      return;
    }
    logInfo("agent-thread-status-reconciler.observed", {
      message: "Agent thread lifecycle observed",
      provider: thread.agent,
      threadId: thread.threadId,
      terminalSessionId: thread.terminalSessionId,
      observedLifecycle: observed.lifecycleType,
      observedStatus: observed.status,
      compensation,
      eventId: result.event.id,
    });
  }
}

function newerRolloutCursor(current: string, previous: string | null | undefined): boolean {
  const currentOrdinal = current.match(/^rollout:(\d+)$/)?.[1];
  const previousOrdinal = previous?.match(/^rollout:(\d+)$/)?.[1];
  // New prompt/start hooks clear lifecycle cursors, so this comparison cannot
  // carry a terminal record across a newer user turn.
  return Boolean(currentOrdinal && previousOrdinal && BigInt(currentOrdinal) > BigInt(previousOrdinal));
}

function isOlderThanThreadProjection(
  observedAt: string,
  thread: AppServerThreadRef,
): boolean {
  const observedAtMs = Date.parse(observedAt);
  const projectedAtMs = Date.parse(thread.updatedAt);
  return (
    Number.isFinite(observedAtMs) &&
    Number.isFinite(projectedAtMs) &&
    observedAtMs < projectedAtMs
  );
}

export function parseOptionalPositiveInteger(
  value: string | undefined,
): number | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function logInfo(message: string, fields: Record<string, unknown>): void {
  console.log(formatLogEntry("info", message, fields));
}

function logWarn(message: string, fields: Record<string, unknown>): void {
  console.warn(formatLogEntry("warn", message, fields));
}

function formatLogEntry(
  level: "info" | "warn",
  message: string,
  fields: Record<string, unknown>,
): string {
  return JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    service: "runweave-app-server",
    message,
    ...fields,
  });
}

function serializeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      errorName: error.name,
      errorMessage: error.message,
      stack: error.stack,
    };
  }
  return { error: String(error) };
}
