import {
  runtimeStatusItemAttention,
  type RuntimeNodeStatusSnapshot,
  type RuntimeStatusAttention,
  type RuntimeStatusCapabilityId,
  type RuntimeStatusItem,
  type RuntimeStatusState,
} from "./runtime-status";

export const RUNTIME_STATUS_TRIAGE_PROTOCOL_VERSION = 1 as const;

export type RuntimeStatusTriageMode = "read-only" | "safe-remediate";

export type RuntimeStatusTriageIncidentState =
  | "observing"
  | "triaging"
  | "awaiting_confirmation"
  | "cooldown"
  | "escalated"
  | "resolved"
  | "snoozed";

export type RuntimeStatusTriageReadiness =
  | "ready"
  | "disabled"
  | "model_required"
  | "provider_unavailable"
  | "policy_unavailable";

export interface RuntimeStatusTriagePolicySnapshot {
  enabled: boolean;
  mode: RuntimeStatusTriageMode;
  includeWarnings: boolean;
  gracePeriodSeconds: number;
  cooldownMinutes: number;
  maxAttemptsPerEpisode: number;
  maxRunsPer24Hours: number;
  model: string | null;
  effort: string | null;
  ignoredItemIds: string[];
}

export interface RuntimeStatusTriageIncident {
  id: string;
  itemId: string;
  relatedItemIds: string[];
  sourceId: string;
  capabilityId: RuntimeStatusCapabilityId;
  label: string;
  attention: Exclude<RuntimeStatusAttention, "none">;
  state: RuntimeStatusTriageIncidentState;
  firstUnhealthyAt: number;
  lastUnhealthyAt: number;
  lastSummary: string;
  graceDeadlineAt: number;
  attempts: number;
  maxAttempts: number;
  nextEligibleAt: number | null;
  snoozedUntil: number | null;
  snoozeUntilRecovered: boolean;
  activeRunId: string | null;
  lastRunId: string | null;
  lastRunOutcome: "succeeded" | "blocked" | "failed" | null;
  lastRunSummary: string | null;
  confirmation: string | null;
  pendingReason: "concurrency_busy" | "rate_limited" | null;
  resolvedAt: number | null;
  updatedAt: number;
}

export interface RuntimeStatusTriageSnapshot {
  protocolVersion: typeof RUNTIME_STATUS_TRIAGE_PROTOCOL_VERSION;
  revision: number;
  generatedAt: number;
  readiness: RuntimeStatusTriageReadiness;
  readinessMessage: string | null;
  policy: RuntimeStatusTriagePolicySnapshot;
  quota: {
    usedInLast24Hours: number;
    limitPer24Hours: number;
    activeTriageCount: number;
  };
  incidents: RuntimeStatusTriageIncident[];
}

export interface RootCauseAnomalyItem {
  item: RuntimeStatusItem;
  sourceId: string;
  attention: Exclude<RuntimeStatusAttention, "none">;
}

/**
 * Selects root-cause anomaly items from a node status snapshot.
 * Downstream blocked items whose upstream dependency is already unhealthy or blocked
 * are excluded so cascading failures do not spawn duplicate triage incidents.
 */
export function selectRootCauseAnomalyItems(
  snapshot: RuntimeNodeStatusSnapshot,
  includeWarnings: boolean,
  ignoredItemIds: readonly string[],
): RootCauseAnomalyItem[] {
  const ignored = new Set(ignoredItemIds);
  const entries: Array<{ item: RuntimeStatusItem; sourceId: string }> = [];
  for (const report of snapshot.reports) {
    for (const item of report.items) {
      entries.push({ item, sourceId: report.source.id });
    }
  }
  const byId = new Map(entries.map((entry) => [entry.item.id, entry.item]));
  const result: RootCauseAnomalyItem[] = [];

  for (const { item, sourceId } of entries) {
    if (ignored.has(item.id)) continue;
    if (
      item.state === "disabled" ||
      item.state === "healthy" ||
      item.state === "checking"
    ) {
      continue;
    }
    const attention = runtimeStatusItemAttention(item.capabilityId, item.state);
    if (attention === "none") continue;
    if (attention === "warning" && !includeWarnings) continue;
    if (
      item.state === "blocked" &&
      item.dependsOn.some((depId) => {
        const upstream = byId.get(depId);
        return (
          upstream !== undefined &&
          (upstream.state === "unhealthy" || upstream.state === "blocked")
        );
      })
    ) {
      continue;
    }
    result.push({ item, sourceId, attention });
  }

  const stateRank: Record<RuntimeStatusState, number> = {
    unhealthy: 0,
    recovering: 1,
    blocked: 2,
    unconfigured: 3,
    unsupported: 4,
    checking: 5,
    healthy: 6,
    disabled: 7,
  };

  return result.sort((a, b) => {
    if (a.attention !== b.attention) return a.attention === "error" ? -1 : 1;
    const rankDiff = stateRank[a.item.state] - stateRank[b.item.state];
    if (rankDiff !== 0) return rankDiff;
    return a.item.id.localeCompare(b.item.id);
  });
}
