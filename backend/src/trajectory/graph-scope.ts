import type { ActivityFactDto } from "@runweave/shared/activity";
import type { TaskWatch } from "@runweave/shared/task-supervision";
import type { TerminalTask } from "@runweave/shared/terminal/task";
import type { TrajectorySpan } from "@runweave/shared/trajectory";
import type { TerminalSessionRecord } from "../terminal/manager/manager";
import type { TrajectoryReviewSnapshotItem } from "./span-mappers";

const EXPLICIT_START_CLOCK_SKEW_MS = 60_000;
const RETROACTIVE_SESSION_GAP_MS = 10 * 60_000;

export function parseIsoMs(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export interface TrajectoryGraphScopeResult {
  isExplicitTrajectory: boolean;
  effectiveSinceMs: number | null;
  truncatedTerminals: boolean;
  relatedTasks: TerminalTask[];
  relatedReviews: TrajectoryReviewSnapshotItem[];
  relatedWatches: TaskWatch[];
}

export function sessionOwnsTrajectory(
  session: TerminalSessionRecord | undefined,
  discoveredTrajectoryIds: ReadonlySet<string>,
): boolean {
  if (!session) return false;
  if (session.trajectoryId && discoveredTrajectoryIds.has(session.trajectoryId)) {
    return true;
  }
  if (session.trajectoryHistoryByThread) {
    for (const trajId of Object.values(session.trajectoryHistoryByThread)) {
      if (discoveredTrajectoryIds.has(trajId)) {
        return true;
      }
    }
  }
  return false;
}

export function resolveTrajectoryGraphScope(params: {
  seedTerminalId?: string;
  terminalIds: Set<string>;
  discoveredTrajectoryIds: Set<string>;
  maxRelatedTerminals: number;
  requestedSinceMs: number | null;
  allSessions: readonly TerminalSessionRecord[];
  sessionsById: ReadonlyMap<string, TerminalSessionRecord>;
  allTasks: readonly TerminalTask[];
  allReviews: readonly TrajectoryReviewSnapshotItem[];
  allWatches: readonly TaskWatch[];
  correlationFacts: readonly ActivityFactDto[];
}): TrajectoryGraphScopeResult {
  const {
    seedTerminalId,
    terminalIds,
    discoveredTrajectoryIds,
    maxRelatedTerminals,
    requestedSinceMs,
    allSessions,
    sessionsById,
    allTasks,
    allReviews,
    allWatches,
    correlationFacts,
  } = params;

  const isExplicitTrajectory = discoveredTrajectoryIds.size > 0;
  let explicitStartMs: number | null = null;
  if (isExplicitTrajectory) {
    let earliestTaggedEventMs: number | null = null;
    const trackTagged = (ms: number | null) => {
      if (ms !== null && (earliestTaggedEventMs === null || ms < earliestTaggedEventMs)) {
        earliestTaggedEventMs = ms;
      }
    };
    for (const t of allTasks) {
      if (t.trajectoryId && discoveredTrajectoryIds.has(t.trajectoryId)) {
        trackTagged(parseIsoMs(t.createdAt));
      }
    }
    for (const r of allReviews) {
      if (r.trajectoryId && discoveredTrajectoryIds.has(r.trajectoryId)) {
        trackTagged(parseIsoMs(r.run.createdAt));
      }
    }
    for (const f of correlationFacts) {
      trackTagged(parseIsoMs(f.occurredAt));
    }
    for (const s of allSessions) {
      if (
        s.trajectoryId &&
        discoveredTrajectoryIds.has(s.trajectoryId) &&
        s.source?.type === "terminal"
      ) {
        trackTagged(s.createdAt.getTime());
      }
    }
    let earliestTaggedSessionMs: number | null = null;
    for (const s of allSessions) {
      if (s.trajectoryId && discoveredTrajectoryIds.has(s.trajectoryId)) {
        const ms = (s.trajectoryStartedAt ?? s.createdAt).getTime();
        if (earliestTaggedSessionMs === null || ms < earliestTaggedSessionMs) {
          earliestTaggedSessionMs = ms;
        }
      }
    }
    if (
      earliestTaggedEventMs !== null &&
      (earliestTaggedSessionMs === null ||
        earliestTaggedEventMs - earliestTaggedSessionMs > RETROACTIVE_SESSION_GAP_MS)
    ) {
      explicitStartMs = earliestTaggedEventMs - EXPLICIT_START_CLOCK_SKEW_MS;
    } else if (earliestTaggedSessionMs !== null) {
      explicitStartMs = earliestTaggedSessionMs - EXPLICIT_START_CLOCK_SKEW_MS;
    } else if (earliestTaggedEventMs !== null) {
      explicitStartMs = earliestTaggedEventMs - EXPLICIT_START_CLOCK_SKEW_MS;
    }
  }

  const effectiveSinceMs =
    requestedSinceMs !== null && explicitStartMs !== null
      ? Math.max(requestedSinceMs, explicitStartMs)
      : requestedSinceMs ?? explicitStartMs;

  const allowsItem = (
    itemTrajectoryId: string | undefined,
    createdMs: number | null,
    activityMs: number | null,
  ): boolean => {
    if (itemTrajectoryId) {
      if (isExplicitTrajectory) {
        if (!discoveredTrajectoryIds.has(itemTrajectoryId)) return false;
        if (requestedSinceMs !== null && activityMs !== null && activityMs < requestedSinceMs) {
          return false;
        }
        return true;
      }
      return false;
    }
    if (isExplicitTrajectory && explicitStartMs !== null && createdMs !== null && createdMs < explicitStartMs) {
      return false;
    }
    if (requestedSinceMs !== null && activityMs !== null && activityMs < requestedSinceMs) {
      return false;
    }
    return true;
  };

  let truncatedTerminals = false;
  let expanded = true;
  while (expanded) {
    expanded = false;
    const beforeSize = terminalIds.size;
    const tryAdd = (id: string | null | undefined) => {
      if (!id || terminalIds.has(id)) return;
      const s = sessionsById.get(id);
      if (s?.trajectoryId) {
        if (isExplicitTrajectory && !sessionOwnsTrajectory(s, discoveredTrajectoryIds)) return;
        if (!isExplicitTrajectory && seedTerminalId !== id) return;
      }
      if (terminalIds.size >= maxRelatedTerminals) {
        truncatedTerminals = true;
        return;
      }
      terminalIds.add(id);
      if (!isExplicitTrajectory && s?.trajectoryId) discoveredTrajectoryIds.add(s.trajectoryId);
    };
    for (const tid of [...terminalIds]) {
      const s = sessionsById.get(tid);
      if (
        s?.source?.type === "terminal" &&
        allowsItem(s.trajectoryId, s.createdAt.getTime(), s.lastActivityAt.getTime())
      ) {
        tryAdd(s.source.terminalSessionId);
      }
    }
    for (const s of allSessions) {
      if (
        s.source?.type === "terminal" &&
        terminalIds.has(s.source.terminalSessionId) &&
        allowsItem(s.trajectoryId, s.createdAt.getTime(), s.lastActivityAt.getTime())
      ) {
        tryAdd(s.id);
      }
      if (sessionOwnsTrajectory(s, discoveredTrajectoryIds)) tryAdd(s.id);
    }
    for (const t of allTasks) {
      if (
        (t.sourceTerminalSessionId && terminalIds.has(t.sourceTerminalSessionId)) ||
        (t.terminalSessionId && terminalIds.has(t.terminalSessionId))
      ) {
        const createdMs = parseIsoMs(t.createdAt);
        const updatedMs = parseIsoMs(t.updatedAt) ?? createdMs;
        if (!allowsItem(t.trajectoryId, createdMs, updatedMs)) continue;
        if (t.trajectoryId) discoveredTrajectoryIds.add(t.trajectoryId);
        tryAdd(t.sourceTerminalSessionId);
        tryAdd(t.terminalSessionId);
      }
    }
    for (const r of allReviews) {
      if (
        terminalIds.has(r.sourceTerminalId) ||
        (r.run.reviewerTerminalId && terminalIds.has(r.run.reviewerTerminalId))
      ) {
        const createdMs = parseIsoMs(r.run.createdAt);
        const updatedMs = parseIsoMs(r.run.updatedAt) ?? createdMs;
        if (!allowsItem(r.trajectoryId, createdMs, updatedMs)) continue;
        if (r.trajectoryId) discoveredTrajectoryIds.add(r.trajectoryId);
        tryAdd(r.sourceTerminalId);
        tryAdd(r.run.reviewerTerminalId);
      }
    }
    if (terminalIds.size > beforeSize) expanded = true;
  }

  const relatedTasks = allTasks.filter((t) => {
    const connected =
      (t.sourceTerminalSessionId && terminalIds.has(t.sourceTerminalSessionId)) ||
      (t.terminalSessionId && terminalIds.has(t.terminalSessionId)) ||
      (t.trajectoryId && discoveredTrajectoryIds.has(t.trajectoryId));
    if (!connected) return false;
    const createdMs = parseIsoMs(t.createdAt);
    const updatedMs = parseIsoMs(t.updatedAt) ?? createdMs;
    return allowsItem(t.trajectoryId, createdMs, updatedMs);
  });
  const relatedReviews = allReviews.filter((r) => {
    const connected =
      terminalIds.has(r.sourceTerminalId) ||
      (r.run.reviewerTerminalId && terminalIds.has(r.run.reviewerTerminalId)) ||
      (r.trajectoryId && discoveredTrajectoryIds.has(r.trajectoryId));
    if (!connected) return false;
    const createdMs = parseIsoMs(r.run.createdAt);
    const updatedMs = parseIsoMs(r.run.updatedAt) ?? createdMs;
    return allowsItem(r.trajectoryId, createdMs, updatedMs);
  });
  const relatedWatches = allWatches.filter((w) => {
    if (!terminalIds.has(w.target.terminalSessionId)) return false;
    const watchActivityMs = parseIsoMs(w.updatedAt) ?? parseIsoMs(w.createdAt);
    if (requestedSinceMs !== null && watchActivityMs !== null && watchActivityMs < requestedSinceMs) {
      return false;
    }
    if (isExplicitTrajectory) {
      const session = sessionsById.get(w.target.terminalSessionId);
      const watchThreadId = w.target.threadId?.trim();
      const mappedTrajId =
        watchThreadId && session?.trajectoryHistoryByThread
          ? session.trajectoryHistoryByThread[watchThreadId]
          : undefined;
      if (mappedTrajId && !discoveredTrajectoryIds.has(mappedTrajId)) {
        return false;
      }
      if (
        !mappedTrajId &&
        effectiveSinceMs !== null &&
        watchActivityMs !== null &&
        watchActivityMs < effectiveSinceMs
      ) {
        return false;
      }
    }
    return true;
  });

  return {
    isExplicitTrajectory,
    effectiveSinceMs,
    truncatedTerminals,
    relatedTasks,
    relatedReviews,
    relatedWatches,
  };
}

export interface TrajectoryThreadOwnership {
  threadToTrajectory: Map<string, string>;
  ownedThreads: Set<string>;
  rotatedTerminalIds: Set<string>;
}

export function resolveTrajectoryThreadOwnership(params: {
  terminalIds: ReadonlySet<string>;
  discoveredTrajectoryIds: ReadonlySet<string>;
  allSessions: readonly TerminalSessionRecord[];
  relatedTasks: readonly TerminalTask[];
  correlationFacts: readonly ActivityFactDto[];
}): TrajectoryThreadOwnership {
  const threadToTrajectory = new Map<string, string>();
  const ownedThreads = new Set<string>();
  const rotatedTerminalIds = new Set<string>();

  for (const s of params.allSessions) {
    const historyTrajs = new Set<string>();
    if (s.trajectoryHistoryByThread) {
      for (const [thId, trId] of Object.entries(s.trajectoryHistoryByThread)) {
        const trimmedTh = thId.trim();
        const trimmedTr = trId.trim();
        if (!trimmedTh || !trimmedTr) continue;
        threadToTrajectory.set(trimmedTh, trimmedTr);
        historyTrajs.add(trimmedTr);
        if (params.discoveredTrajectoryIds.has(trimmedTr)) {
          ownedThreads.add(trimmedTh);
        }
      }
    }
    if (s.trajectoryThreadId?.trim() && s.trajectoryId?.trim()) {
      const thId = s.trajectoryThreadId.trim();
      const trId = s.trajectoryId.trim();
      threadToTrajectory.set(thId, trId);
      historyTrajs.add(trId);
      if (params.discoveredTrajectoryIds.has(trId)) {
        ownedThreads.add(thId);
      }
    }
    if (
      params.terminalIds.has(s.id) &&
      ((s.trajectoryId && !params.discoveredTrajectoryIds.has(s.trajectoryId)) ||
        historyTrajs.size > 1)
    ) {
      rotatedTerminalIds.add(s.id);
    }
  }
  for (const t of params.relatedTasks) {
    if (t.threadId?.trim()) ownedThreads.add(t.threadId.trim());
  }
  for (const f of params.correlationFacts) {
    if (f.scope.threadId?.trim()) ownedThreads.add(f.scope.threadId.trim());
  }
  return { threadToTrajectory, ownedThreads, rotatedTerminalIds };
}

export function isFactExcludedByThreadOwnership(
  fact: ActivityFactDto,
  discoveredTrajectoryIds: ReadonlySet<string>,
  ownership: TrajectoryThreadOwnership,
): boolean {
  const explicitMatch = Boolean(
    fact.correlationId && discoveredTrajectoryIds.has(fact.correlationId),
  );
  if (explicitMatch) return false;
  const factThreadId = fact.scope.threadId?.trim();
  if (factThreadId) {
    const mapped = ownership.threadToTrajectory.get(factThreadId);
    if (mapped && !discoveredTrajectoryIds.has(mapped)) {
      return true;
    }
    if (
      !fact.correlationId &&
      fact.scope.terminalSessionId &&
      ownership.rotatedTerminalIds.has(fact.scope.terminalSessionId) &&
      ownership.ownedThreads.size > 0 &&
      !ownership.ownedThreads.has(factThreadId)
    ) {
      return true;
    }
  }
  const corr = fact.correlationId?.trim();
  if (corr) {
    const mappedFromCorr = ownership.threadToTrajectory.get(corr);
    if (mappedFromCorr && !discoveredTrajectoryIds.has(mappedFromCorr)) {
      return true;
    }
  }
  return false;
}

export function clampTrajectorySpansToWindow(
  rawSpans: readonly TrajectorySpan[],
  rootStartedAt: string,
): TrajectorySpan[] {
  const rootStartedAtMs = parseIsoMs(rootStartedAt);
  return rawSpans
    .map((span): TrajectorySpan => {
      const next: TrajectorySpan = { ...span };
      const spanStartMs = parseIsoMs(next.startedAt);
      if (
        next.kind !== "root_terminal" &&
        rootStartedAtMs !== null &&
        spanStartMs !== null &&
        spanStartMs < rootStartedAtMs
      ) {
        next.details = {
          ...(next.details ?? {}),
          originStartedAt: next.details?.originStartedAt ?? next.startedAt,
        };
        next.startedAt = rootStartedAt;
      }
      const effectiveStartMs = parseIsoMs(next.startedAt);
      if (next.endedAt) {
        const endMs = parseIsoMs(next.endedAt);
        if (effectiveStartMs !== null && endMs !== null && endMs < effectiveStartMs) {
          next.endedAt = next.startedAt;
          if (next.durationMs !== undefined) next.durationMs = 0;
        } else if (effectiveStartMs !== null && endMs !== null && next.durationMs !== undefined) {
          next.durationMs = Math.max(0, endMs - effectiveStartMs);
        }
      }
      return next;
    })
    .sort((a, b) => {
      if (a.kind === "root_terminal" && b.kind !== "root_terminal") return -1;
      if (b.kind === "root_terminal" && a.kind !== "root_terminal") return 1;
      return a.startedAt.localeCompare(b.startedAt);
    });
}
