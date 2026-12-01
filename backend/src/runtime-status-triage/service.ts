import type { RuntimeNodeStatusSnapshot } from "@runweave/shared/runtime-status";
import {
  RUNTIME_STATUS_TRIAGE_PROTOCOL_VERSION,
  selectRootCauseAnomalyItems,
  type RootCauseAnomalyItem,
  type RuntimeStatusTriagePolicySnapshot,
  type RuntimeStatusTriageSnapshot,
} from "@runweave/shared/runtime-status-triage";
import { serviceManagementSnapshot } from "@runweave/shared/service-management";
import type { ScheduledRun } from "@runweave/shared/scheduled-tasks";
import { logger } from "../logging/index";
import type { RuntimeStatusRegistry } from "../runtime-status/registry";
import { evaluateRuntimeStatusTriagePolicy } from "./policy";
import { buildRuntimeStatusTriagePrompt } from "./prompt";
import type { RuntimeStatusTriageStore } from "./store";
import {
  applyFinishedRunToIncident,
  applyObservationPass,
  toPublicIncident,
} from "./transitions";
import {
  RuntimeStatusTriageError,
  type RuntimeStatusTriageOptions,
  type StoredTriageIncident,
  type TriageRunDispatcher,
} from "./types";

const DEFAULT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_STARTUP_WARMUP_MS = 60_000;
const DEFAULT_RECOVERY_STABLE_MS = 60_000;
const DEFAULT_POST_RESOLVE_DEBOUNCE_MS = 5 * 60_000;
const DEFAULT_CLOCK_JUMP_RESET_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SNOOZE_ONE_HOUR_MS = 60 * 60 * 1000;
const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "stopping", "waiting"]);

export class RuntimeStatusTriageService {
  private readonly pollIntervalMs: number;
  private readonly startupWarmupMs: number;
  private readonly recoveryStableMs: number;
  private readonly postResolveDebounceMs: number;
  private readonly clockJumpResetMs: number;
  private readonly nowFn: () => number;
  private readonly policyOverride?: () => Partial<RuntimeStatusTriagePolicySnapshot>;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private startedAt: number | null = null;
  private lastTickAt: number | null = null;
  private reconciled = false;
  private disposed = false;

  constructor(
    private readonly registry: RuntimeStatusRegistry,
    private readonly store: RuntimeStatusTriageStore,
    private readonly dispatcher: TriageRunDispatcher,
    options: RuntimeStatusTriageOptions = {},
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.startupWarmupMs = options.startupWarmupMs ?? DEFAULT_STARTUP_WARMUP_MS;
    this.recoveryStableMs = options.recoveryStableMs ?? DEFAULT_RECOVERY_STABLE_MS;
    this.postResolveDebounceMs =
      options.postResolveDebounceMs ?? DEFAULT_POST_RESOLVE_DEBOUNCE_MS;
    this.clockJumpResetMs = options.clockJumpResetMs ?? DEFAULT_CLOCK_JUMP_RESET_MS;
    this.nowFn = options.now ?? (() => Date.now());
    this.policyOverride = options.policyOverride;
  }

  start(): void {
    if (this.disposed || this.timer) return;
    this.startedAt = this.nowFn();
    this.lastTickAt = this.startedAt;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    this.timer.unref();
    void this.tick();
  }

  async tick(): Promise<void> {
    if (this.disposed) return;
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.runPass()
      .catch((error) => {
        logger.warn("runtime-status-triage.tick.failed", {
          component: "runtime-status-triage",
          message: "Runtime status triage pass failed",
          error,
        });
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.inFlight;
    await this.store.close();
  }

  getSnapshot(): RuntimeStatusTriageSnapshot {
    const now = this.nowFn();
    const evaluation = evaluateRuntimeStatusTriagePolicy(
      this.dispatcher,
      this.policyOverride,
    );
    const data = this.store.snapshot();
    const usedInLast24Hours = data.recentRunTimestamps.filter(
      (ts) => now - ts < DAY_MS,
    ).length;
    const stateOrder: Record<StoredTriageIncident["state"], number> = {
      awaiting_confirmation: 0,
      triaging: 1,
      observing: 2,
      escalated: 3,
      cooldown: 4,
      snoozed: 5,
      resolved: 6,
    };
    const incidents = Object.values(data.incidents)
      .filter((entry) => !entry.dismissed)
      .sort(
        (a, b) =>
          stateOrder[a.state] - stateOrder[b.state] ||
          b.updatedAt - a.updatedAt,
      )
      .map(toPublicIncident);
    const activeTriageCount = new Set(
      incidents
        .filter((item) => item.state === "triaging" && item.activeRunId)
        .map((item) => item.activeRunId!),
    ).size;

    return {
      protocolVersion: RUNTIME_STATUS_TRIAGE_PROTOCOL_VERSION,
      revision: data.revision,
      generatedAt: now,
      readiness: evaluation.readiness,
      readinessMessage: evaluation.readinessMessage,
      policy: evaluation.policy,
      quota: {
        usedInLast24Hours,
        limitPer24Hours: evaluation.policy.maxRunsPer24Hours,
        activeTriageCount,
      },
      incidents,
    };
  }

  async snoozeIncident(
    incidentId: string,
    mode: "1h" | "until-recovered",
    expectedRevision: number,
  ): Promise<RuntimeStatusTriageSnapshot> {
    const now = this.nowFn();
    await this.store.update((state) => {
      if (state.revision !== expectedRevision) {
        throw new RuntimeStatusTriageError("revision_conflict", 409, "自动排查状态已变化，请刷新后重试。");
      }
      const incident = state.incidents[incidentId];
      if (!incident || incident.dismissed || incident.state === "resolved") {
        throw new RuntimeStatusTriageError("incident_not_found", 404, "未找到对应的活跃异常事件。");
      }
      if (incident.state === "triaging") {
        throw new RuntimeStatusTriageError("triage_busy", 409, "当前异常正在排查中，无法静默。");
      }
      incident.state = "snoozed";
      incident.snoozeUntilRecovered = mode === "until-recovered";
      incident.snoozedUntil = mode === "1h" ? now + SNOOZE_ONE_HOUR_MS : null;
      incident.pendingReason = null;
      incident.updatedAt = now;
    });
    return this.getSnapshot();
  }

  async unsnoozeIncident(
    incidentId: string,
    expectedRevision: number,
  ): Promise<RuntimeStatusTriageSnapshot> {
    const now = this.nowFn();
    await this.store.update((state) => {
      if (state.revision !== expectedRevision) {
        throw new RuntimeStatusTriageError("revision_conflict", 409, "自动排查状态已变化，请刷新后重试。");
      }
      const incident = state.incidents[incidentId];
      if (!incident || incident.dismissed || incident.state !== "snoozed") {
        throw new RuntimeStatusTriageError("incident_not_found", 404, "未找到已静默的异常事件。");
      }
      incident.state =
        incident.nextEligibleAt !== null && now < incident.nextEligibleAt
          ? "cooldown"
          : "observing";
      incident.snoozedUntil = null;
      incident.snoozeUntilRecovered = false;
      incident.updatedAt = now;
    });
    return this.getSnapshot();
  }

  async dismissIncident(
    incidentId: string,
    expectedRevision: number,
  ): Promise<RuntimeStatusTriageSnapshot> {
    const now = this.nowFn();
    await this.store.update((state) => {
      if (state.revision !== expectedRevision) {
        throw new RuntimeStatusTriageError("revision_conflict", 409, "自动排查状态已变化，请刷新后重试。");
      }
      const incident = state.incidents[incidentId];
      if (!incident || incident.dismissed) {
        throw new RuntimeStatusTriageError("incident_not_found", 404, "未找到对应的异常事件。");
      }
      if (incident.state !== "resolved" && incident.state !== "escalated") {
        throw new RuntimeStatusTriageError("invalid_state", 409, "仅已解决或已升级的异常事件可以归档。");
      }
      incident.dismissed = true;
      incident.updatedAt = now;
    });
    return this.getSnapshot();
  }

  async triggerIncident(
    incidentId: string,
    expectedRevision: number,
    idempotencyKey: string,
  ): Promise<RuntimeStatusTriageSnapshot> {
    const now = this.nowFn();
    const current = this.store.snapshot();
    const prior = current.manualTriggers[idempotencyKey];
    if (prior) {
      if (prior.incidentId !== incidentId) {
        throw new RuntimeStatusTriageError("idempotency_conflict", 409, "幂等键已被其他异常事件使用。");
      }
      return this.getSnapshot();
    }
    if (current.revision !== expectedRevision) {
      throw new RuntimeStatusTriageError("revision_conflict", 409, "自动排查状态已变化，请刷新后重试。");
    }
    const evaluation = evaluateRuntimeStatusTriagePolicy(this.dispatcher, this.policyOverride);
    if (evaluation.readiness !== "ready") {
      throw new RuntimeStatusTriageError("triage_not_ready", 409, evaluation.readinessMessage ?? "自动排查能力当前未就绪。");
    }
    const incident = current.incidents[incidentId];
    if (!incident || incident.dismissed || incident.state === "resolved") {
      throw new RuntimeStatusTriageError("incident_not_found", 404, "未找到对应的活跃异常事件。");
    }
    if (Object.values(current.incidents).some((item) => !item.dismissed && item.state === "triaging")) {
      throw new RuntimeStatusTriageError("triage_busy", 409, "当前已有运行中的异常排查任务，请等待完成后重试。");
    }
    const statusSnapshot = await this.registry.getSnapshot(now);
    await this.dispatchForIncident(incident, statusSnapshot, evaluation.policy, now, idempotencyKey, true);
    return this.getSnapshot();
  }

  private async runPass(): Promise<void> {
    const now = this.nowFn();
    if (!this.reconciled) {
      await this.reconcileAfterRestart(now);
      this.reconciled = true;
    }
    const clockJumped =
      this.lastTickAt !== null && now - this.lastTickAt > this.clockJumpResetMs;
    this.lastTickAt = now;

    const evaluation = evaluateRuntimeStatusTriagePolicy(
      this.dispatcher,
      this.policyOverride,
    );
    const { policy } = evaluation;
    if (!policy.enabled) return;

    const statusSnapshot = await this.registry.getSnapshot(now);
    const anomalies = selectRootCauseAnomalyItems(
      statusSnapshot,
      policy.includeWarnings,
      policy.ignoredItemIds,
    );
    const anomalyByItemId = new Map(
      anomalies.map((entry) => [entry.item.id, entry]),
    );

    await this.reconcileRuns(anomalyByItemId, policy, now);
    const inWarmup =
      this.startedAt !== null && now - this.startedAt < this.startupWarmupMs;
    await this.store.update((state) => {
      applyObservationPass({
        state,
        anomalies,
        anomalyByItemId,
        policy,
        now,
        inWarmup,
        clockJumped,
        recoveryStableMs: this.recoveryStableMs,
        postResolveDebounceMs: this.postResolveDebounceMs,
      });
    });

    if (evaluation.readiness !== "ready") return;
    await this.maybeAutoDispatch(statusSnapshot, policy, now);
  }

  private async reconcileAfterRestart(now: number): Promise<void> {
    const snapshot = this.store.snapshot();
    const triagingRuns = new Map<string, ScheduledRun | null>();
    for (const incident of Object.values(snapshot.incidents)) {
      if (incident.state === "triaging" && incident.activeRunId && !triagingRuns.has(incident.activeRunId)) {
        triagingRuns.set(incident.activeRunId, await this.dispatcher.getRun(incident.activeRunId));
      }
    }
    await this.store.update((state) => {
      for (const [id, incident] of Object.entries(state.incidents)) {
        if (incident.dismissed) continue;
        if (incident.state === "observing") {
          delete state.incidents[id];
          continue;
        }
        if (incident.state === "triaging" && incident.activeRunId) {
          const run = triagingRuns.get(incident.activeRunId) ?? null;
          if (!run || !ACTIVE_RUN_STATUSES.has(run.status)) {
            applyFinishedRunToIncident({
              incident,
              run,
              currentlyHealthy: false,
              cooldownMinutes: 30,
              recoveryStableMs: this.recoveryStableMs,
              postResolveDebounceMs: this.postResolveDebounceMs,
              now,
            });
          }
        }
      }
    });
  }

  private async reconcileRuns(
    anomalyByItemId: Map<string, RootCauseAnomalyItem>,
    policy: RuntimeStatusTriagePolicySnapshot,
    now: number,
  ): Promise<void> {
    const snapshot = this.store.snapshot();
    const runIds = new Set<string>();
    for (const incident of Object.values(snapshot.incidents)) {
      if (incident.dismissed) continue;
      if (incident.state === "triaging" && incident.activeRunId) runIds.add(incident.activeRunId);
      else if (incident.state === "awaiting_confirmation" && incident.lastRunId) runIds.add(incident.lastRunId);
    }
    if (runIds.size === 0) return;

    const runs = new Map<string, ScheduledRun | null>();
    for (const runId of runIds) runs.set(runId, await this.dispatcher.getRun(runId));

    await this.store.update((state) => {
      for (const incident of Object.values(state.incidents)) {
        if (incident.dismissed) continue;
        const stillUnhealthy = anomalyByItemId.has(incident.itemId);
        if (incident.state === "triaging" && incident.activeRunId) {
          if (!stillUnhealthy) {
            incident.healthySince ??= now;
            if (now - incident.healthySince >= this.recoveryStableMs) {
              incident.recoveredDuringTriage = true;
            }
          } else {
            incident.healthySince = null;
          }
          const run = runs.get(incident.activeRunId) ?? null;
          if (!run || !ACTIVE_RUN_STATUSES.has(run.status)) {
            applyFinishedRunToIncident({
              incident,
              run,
              currentlyHealthy: !stillUnhealthy,
              cooldownMinutes: policy.cooldownMinutes,
              recoveryStableMs: this.recoveryStableMs,
              postResolveDebounceMs: this.postResolveDebounceMs,
              now,
            });
          }
        } else if (incident.state === "awaiting_confirmation" && incident.lastRunId) {
          const run = runs.get(incident.lastRunId) ?? null;
          if (run && ACTIVE_RUN_STATUSES.has(run.status)) {
            incident.state = "triaging";
            incident.activeRunId = run.id;
            incident.confirmation = null;
            incident.updatedAt = now;
          }
        }
      }
    });
  }

  private async maybeAutoDispatch(
    statusSnapshot: RuntimeNodeStatusSnapshot,
    policy: RuntimeStatusTriagePolicySnapshot,
    now: number,
  ): Promise<void> {
    const state = this.store.snapshot();
    const activeIncidents = Object.values(state.incidents).filter(
      (item) => !item.dismissed && item.state !== "resolved",
    );
    const eligible = activeIncidents
      .filter(
        (item) =>
          item.state === "observing" &&
          item.healthySince === null &&
          now >= item.graceDeadlineAt &&
          item.attempts < policy.maxAttemptsPerEpisode,
      )
      .sort((a, b) => a.firstUnhealthyAt - b.firstUnhealthyAt);
    if (eligible.length === 0) return;

    if (activeIncidents.some((item) => item.state === "triaging")) {
      await this.markPending(eligible, "concurrency_busy", now);
      return;
    }
    const recentCount = state.recentRunTimestamps.filter((ts) => now - ts < DAY_MS).length;
    if (recentCount >= policy.maxRunsPer24Hours) {
      await this.markPending(eligible, "rate_limited", now);
      return;
    }

    const primary = eligible[0]!;
    await this.dispatchForIncident(
      primary,
      statusSnapshot,
      policy,
      now,
      `auto:${primary.id}:attempt:${primary.attempts + 1}`,
      false,
    );
  }

  private async markPending(
    incidents: StoredTriageIncident[],
    reason: "concurrency_busy" | "rate_limited",
    now: number,
  ): Promise<void> {
    await this.store.update((draft) => {
      for (const item of incidents) {
        const target = draft.incidents[item.id];
        if (target && target.state === "observing") {
          target.pendingReason = reason;
          target.updatedAt = now;
        }
      }
    });
  }

  private async dispatchForIncident(
    primary: StoredTriageIncident,
    statusSnapshot: RuntimeNodeStatusSnapshot,
    policy: RuntimeStatusTriagePolicySnapshot,
    now: number,
    idempotencyKey: string,
    manual: boolean,
  ): Promise<void> {
    const current = this.store.snapshot();
    const sameSourcePeers = Object.values(current.incidents).filter(
      (candidate) =>
        candidate.id !== primary.id &&
        !candidate.dismissed &&
        candidate.sourceId === primary.sourceId &&
        (candidate.state === "observing" || candidate.state === "cooldown") &&
        candidate.healthySince === null,
    );
    const managed = serviceManagementSnapshot(statusSnapshot);
    const allItems = statusSnapshot.reports.flatMap((report) => report.items);
    const primaryItem = allItems.find((item) => item.id === primary.itemId) ?? null;
    const relatedItemIds = sameSourcePeers.map((peer) => peer.itemId);
    const relatedItems = relatedItemIds
      .map((id) => allItems.find((item) => item.id === id))
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    const itemIdSet = new Set([primary.itemId, ...relatedItemIds]);
    const diagnostics = managed.management.diagnostics.filter((entry) =>
      itemIdSet.has(entry.itemId),
    );

    const prompt = buildRuntimeStatusTriagePrompt({
      nodeId: statusSnapshot.node.serviceInstanceId,
      incident: primary,
      primaryItem,
      relatedItems,
      diagnostics,
      mode: policy.mode,
      now,
    });

    const run = await this.dispatcher.startTriageRun({
      name: `异常排查：${primary.label}`,
      prompt,
      model: policy.model!,
      effort: policy.effort,
      executionPolicy: policy.mode === "safe-remediate" ? "full-access" : "sandbox",
      origin: {
        kind: "runtime-status-triage",
        incidentId: primary.id,
        itemId: primary.itemId,
        sourceId: primary.sourceId,
        capabilityId: primary.capabilityId,
        attention: primary.attention,
        mode: policy.mode,
      },
      idempotencyKey,
    });

    await this.store.update((draft) => {
      const applyRunning = (entry: StoredTriageIncident | undefined, peerOf: string | null) => {
        if (!entry) return;
        entry.state = "triaging";
        entry.activeRunId = run.id;
        entry.lastRunId = run.id;
        entry.attempts += 1;
        if (!peerOf) entry.relatedItemIds = relatedItemIds;
        else entry.coalescedWithIncidentId = peerOf;
        entry.pendingReason = null;
        entry.confirmation = null;
        entry.recoveredDuringTriage = false;
        entry.updatedAt = now;
      };
      applyRunning(draft.incidents[primary.id], null);
      for (const peer of sameSourcePeers) applyRunning(draft.incidents[peer.id], primary.id);
      if (!manual) draft.recentRunTimestamps.push(now);
      else draft.manualTriggers[idempotencyKey] = { incidentId: primary.id, runId: run.id, createdAt: now };
    });
  }
}
