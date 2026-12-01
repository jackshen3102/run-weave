import { randomUUID } from "node:crypto";
import type {
  RootCauseAnomalyItem,
  RuntimeStatusTriageIncident,
  RuntimeStatusTriagePolicySnapshot,
} from "@runweave/shared/runtime-status-triage";
import type { ScheduledRun } from "@runweave/shared/scheduled-tasks";
import type { StoredTriageIncident, StoredTriageState } from "./types";

export function toPublicIncident(
  item: StoredTriageIncident,
): RuntimeStatusTriageIncident {
  return {
    id: item.id,
    itemId: item.itemId,
    relatedItemIds: item.relatedItemIds,
    sourceId: item.sourceId,
    capabilityId: item.capabilityId,
    label: item.label,
    attention: item.attention,
    state: item.state,
    firstUnhealthyAt: item.firstUnhealthyAt,
    lastUnhealthyAt: item.lastUnhealthyAt,
    lastSummary: item.lastSummary,
    graceDeadlineAt: item.graceDeadlineAt,
    attempts: item.attempts,
    maxAttempts: item.maxAttempts,
    nextEligibleAt: item.nextEligibleAt,
    snoozedUntil: item.snoozedUntil,
    snoozeUntilRecovered: item.snoozeUntilRecovered,
    activeRunId: item.activeRunId,
    lastRunId: item.lastRunId,
    lastRunOutcome: item.lastRunOutcome,
    lastRunSummary: item.lastRunSummary,
    confirmation: item.confirmation,
    pendingReason: item.pendingReason,
    resolvedAt: item.resolvedAt,
    updatedAt: item.updatedAt,
  };
}

export function activeIncidentForItem(
  state: StoredTriageState,
  itemId: string,
): StoredTriageIncident | undefined {
  return Object.values(state.incidents).find(
    (entry) =>
      entry.itemId === itemId && !entry.dismissed && entry.state !== "resolved",
  );
}

export function backoffDelayMs(
  cooldownMinutes: number,
  attempts: number,
): number {
  const factor = Math.pow(2, Math.max(0, attempts - 1));
  return Math.min(cooldownMinutes * factor, 240) * 60_000;
}

function needsConfirmation(run: ScheduledRun): boolean {
  if (run.outcome !== "blocked") return false;
  const recovery = run.continuation?.recovery;
  return !recovery || recovery.action === "needs-input";
}

function confirmationText(run: ScheduledRun): string {
  return (
    run.continuation?.recovery?.confirmation?.trim() ||
    run.error?.message?.trim() ||
    run.summary?.trim() ||
    "AI 排查触发安全红线，需要人工确认后继续。"
  );
}

export function applyFinishedRunToIncident(args: {
  incident: StoredTriageIncident;
  run: ScheduledRun | null;
  currentlyHealthy: boolean;
  cooldownMinutes: number;
  recoveryStableMs: number;
  postResolveDebounceMs: number;
  now: number;
}): void {
  const {
    incident,
    run,
    currentlyHealthy,
    cooldownMinutes,
    recoveryStableMs,
    postResolveDebounceMs,
    now,
  } = args;
  incident.activeRunId = null;
  incident.lastRunFinishedAt = now;
  incident.updatedAt = now;
  if (run) {
    incident.lastRunId = run.id;
    incident.lastRunOutcome =
      run.outcome ?? (run.status === "completed" ? "succeeded" : "failed");
    incident.lastRunSummary = run.summary ?? run.error?.message ?? null;
  }

  if (run && needsConfirmation(run)) {
    incident.state = "awaiting_confirmation";
    incident.confirmation = confirmationText(run);
    incident.pendingReason = null;
    return;
  }

  if (
    currentlyHealthy &&
    (incident.recoveredDuringTriage ||
      (incident.healthySince !== null &&
        now - incident.healthySince >= recoveryStableMs))
  ) {
    incident.state = "resolved";
    incident.resolvedAt = now;
    incident.lastResolvedAt = now;
    incident.confirmation = null;
    incident.pendingReason = null;
    return;
  }

  if (
    currentlyHealthy &&
    run?.status === "completed" &&
    run.outcome === "succeeded"
  ) {
    incident.state = "cooldown";
    incident.healthySince ??= now;
    incident.nextEligibleAt = now + postResolveDebounceMs;
    incident.pendingReason = null;
    return;
  }

  if (incident.attempts >= incident.maxAttempts) {
    incident.state = "escalated";
    incident.nextEligibleAt = null;
    incident.pendingReason = null;
    return;
  }

  incident.state = "cooldown";
  incident.nextEligibleAt =
    now + backoffDelayMs(cooldownMinutes, incident.attempts);
  incident.pendingReason = null;
}

export function applyObservationPass(args: {
  state: StoredTriageState;
  anomalies: RootCauseAnomalyItem[];
  anomalyByItemId: Map<string, RootCauseAnomalyItem>;
  policy: RuntimeStatusTriagePolicySnapshot;
  now: number;
  inWarmup: boolean;
  clockJumped: boolean;
  recoveryStableMs: number;
  postResolveDebounceMs: number;
}): void {
  const {
    state,
    anomalies,
    anomalyByItemId,
    policy,
    now,
    inWarmup,
    clockJumped,
    recoveryStableMs,
    postResolveDebounceMs,
  } = args;
  const graceMs = policy.gracePeriodSeconds * 1000;

  if (clockJumped) {
    for (const incident of Object.values(state.incidents)) {
      if (!incident.dismissed && incident.state === "observing") {
        incident.firstUnhealthyAt = now;
        incident.lastUnhealthyAt = now;
        incident.graceDeadlineAt = now + graceMs;
        incident.healthySince = null;
        incident.updatedAt = now;
      }
    }
  }

  for (const anomaly of anomalies) {
    const existing = activeIncidentForItem(state, anomaly.item.id);
    if (existing) {
      const prevState = existing.state;
      const prevHealthySince = existing.healthySince;
      const prevSummary = existing.lastSummary;
      const prevLabel = existing.label;
      const prevAttention = existing.attention;
      const prevMaxAttempts = existing.maxAttempts;
      const prevGraceDeadline = existing.graceDeadlineAt;

      existing.healthySince = null;
      existing.lastSummary = anomaly.item.summary;
      existing.label = anomaly.item.label;
      existing.attention = anomaly.attention;
      existing.maxAttempts = policy.maxAttemptsPerEpisode;
      if (existing.state === "observing") {
        existing.graceDeadlineAt = existing.firstUnhealthyAt + graceMs;
      } else if (
        existing.state === "snoozed" &&
        !existing.snoozeUntilRecovered &&
        existing.snoozedUntil !== null &&
        now >= existing.snoozedUntil
      ) {
        existing.state = "observing";
        existing.snoozedUntil = null;
        existing.graceDeadlineAt = Math.min(existing.graceDeadlineAt, now);
      } else if (
        existing.state === "cooldown" &&
        existing.nextEligibleAt !== null &&
        now >= existing.nextEligibleAt
      ) {
        existing.state = "observing";
        existing.nextEligibleAt = null;
        existing.graceDeadlineAt = now;
      }
      // Avoid bumping revision and rewriting state.json on steady 15s ticks when nothing changed.
      const changed =
        existing.state !== prevState ||
        prevHealthySince !== null ||
        existing.lastSummary !== prevSummary ||
        existing.label !== prevLabel ||
        existing.attention !== prevAttention ||
        existing.maxAttempts !== prevMaxAttempts ||
        existing.graceDeadlineAt !== prevGraceDeadline;
      if (changed) {
        existing.lastUnhealthyAt = now;
        existing.updatedAt = now;
      }
    } else if (!inWarmup) {
      const recentlyResolved = Object.values(state.incidents).find(
        (entry) =>
          entry.itemId === anomaly.item.id &&
          entry.state === "resolved" &&
          entry.lastResolvedAt !== null &&
          now - entry.lastResolvedAt < postResolveDebounceMs,
      );
      const id = `inc-${randomUUID().slice(0, 8)}`;
      const graceDeadline = recentlyResolved?.lastResolvedAt
        ? Math.max(
            now + graceMs,
            recentlyResolved.lastResolvedAt + postResolveDebounceMs,
          )
        : now + graceMs;
      state.incidents[id] = {
        id,
        itemId: anomaly.item.id,
        relatedItemIds: [],
        sourceId: anomaly.sourceId,
        capabilityId: anomaly.item.capabilityId,
        label: anomaly.item.label,
        attention: anomaly.attention,
        state: "observing",
        firstUnhealthyAt: now,
        lastUnhealthyAt: now,
        lastSummary: anomaly.item.summary,
        graceDeadlineAt: graceDeadline,
        attempts: 0,
        maxAttempts: policy.maxAttemptsPerEpisode,
        nextEligibleAt: null,
        snoozedUntil: null,
        snoozeUntilRecovered: false,
        activeRunId: null,
        lastRunId: null,
        lastRunOutcome: null,
        lastRunSummary: null,
        confirmation: null,
        pendingReason: null,
        resolvedAt: null,
        updatedAt: now,
        healthySince: null,
        dismissed: false,
        lastResolvedAt: null,
        recoveredDuringTriage: false,
        lastRunFinishedAt: null,
        coalescedWithIncidentId: null,
      };
    }
  }

  for (const incident of Object.values(state.incidents)) {
    if (
      incident.dismissed ||
      incident.state === "resolved" ||
      incident.state === "triaging"
    ) {
      continue;
    }
    if (anomalyByItemId.has(incident.itemId)) continue;
    incident.healthySince ??= now;
    if (now - incident.healthySince >= recoveryStableMs) {
      if (incident.attempts === 0 && !incident.lastRunId) {
        delete state.incidents[incident.id];
      } else {
        incident.state = "resolved";
        incident.resolvedAt = now;
        incident.lastResolvedAt = now;
        incident.snoozedUntil = null;
        incident.snoozeUntilRecovered = false;
        incident.pendingReason = null;
        incident.confirmation = null;
        incident.updatedAt = now;
      }
    }
  }
}
