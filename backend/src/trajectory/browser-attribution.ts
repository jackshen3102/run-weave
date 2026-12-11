import crypto from "node:crypto";
import { scheduledBrowserGroupId } from "@runweave/shared/scheduled-tasks";
import type { TerminalSessionRecord } from "../terminal/manager/records";

export interface BrowserAttributionSessionReader {
  getSession(terminalSessionId: string): TerminalSessionRecord | undefined;
  listSessions(): TerminalSessionRecord[];
}

const TERMINAL_BROWSER_GROUP_PREFIX = "browser-group-terminal-";
const SCHEDULED_BROWSER_GROUP_PREFIX = "browser-group-scheduled-";
const MAX_TRACKED_BROWSER_GROUPS = 512;
const MAX_INTERVALS_PER_GROUP = 32;
const CLOSED_TERMINAL_GRACE_MS = 10_000;
const BINDING_CLOCK_SKEW_MS = 1_000;

export interface BrowserGroupBindingInterval {
  browserGroupId: string;
  terminalSessionId: string;
  projectId?: string;
  trajectoryId?: string;
  boundAtMs: number;
  unboundAtMs: number | null;
}

export interface BrowserEventAttributionMatch {
  terminalSessionId: string;
  projectId?: string;
  trajectoryId?: string;
  session?: TerminalSessionRecord;
}

const intervalRegistryByManager = new WeakMap<
  object,
  Map<string, BrowserGroupBindingInterval[]>
>();

function getRegistry(manager: object): Map<string, BrowserGroupBindingInterval[]> {
  let map = intervalRegistryByManager.get(manager);
  if (!map) {
    map = new Map();
    intervalRegistryByManager.set(manager, map);
  }
  return map;
}

export function deriveTerminalBrowserGroupId(terminalSessionId: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(terminalSessionId)
    .digest("hex")
    .slice(0, 16);
  return `${TERMINAL_BROWSER_GROUP_PREFIX}${digest}`;
}

export function resolveTerminalBrowserGroupIds(
  terminalSessionId: string,
  session?: Pick<TerminalSessionRecord, "source">,
): string[] {
  const groups = [deriveTerminalBrowserGroupId(terminalSessionId)];
  if (session?.source?.type === "scheduled-task" && session.source.runId) {
    const scheduled = scheduledBrowserGroupId(session.source.runId);
    if (!groups.includes(scheduled)) {
      groups.push(scheduled);
    }
  }
  return groups;
}

export function recordBrowserGroupBindingInterval(
  manager: object,
  interval: BrowserGroupBindingInterval,
): void {
  const registry = getRegistry(manager);
  const existing = registry.get(interval.browserGroupId) ?? [];
  const idx = existing.findIndex(
    (entry) =>
      entry.terminalSessionId === interval.terminalSessionId &&
      entry.boundAtMs === interval.boundAtMs,
  );
  if (idx >= 0) {
    existing[idx] = {
      ...existing[idx]!,
      ...interval,
      trajectoryId: interval.trajectoryId ?? existing[idx]!.trajectoryId,
      projectId: interval.projectId ?? existing[idx]!.projectId,
    };
  } else {
    // Close any earlier still-open interval on the same browserGroupId
    // so re-binding or trajectory rotation never leaves overlapping open windows.
    for (const prev of existing) {
      if (
        prev.unboundAtMs === null &&
        (prev.terminalSessionId !== interval.terminalSessionId ||
          interval.unboundAtMs === null)
      ) {
        prev.unboundAtMs = Math.max(prev.boundAtMs, interval.boundAtMs);
      }
    }
    existing.push({ ...interval });
    existing.sort((a, b) => a.boundAtMs - b.boundAtMs);
    if (existing.length > MAX_INTERVALS_PER_GROUP) {
      existing.splice(0, existing.length - MAX_INTERVALS_PER_GROUP);
    }
  }
  registry.delete(interval.browserGroupId);
  registry.set(interval.browserGroupId, existing);
  while (registry.size > MAX_TRACKED_BROWSER_GROUPS) {
    const oldestKey = registry.keys().next().value;
    if (oldestKey === undefined) break;
    registry.delete(oldestKey);
  }
}

export function rotateTerminalBrowserGroupTrajectory(
  manager: object,
  session: Pick<
    TerminalSessionRecord,
    "id" | "projectId" | "trajectoryId" | "trajectoryStartedAt" | "source" | "createdAt"
  >,
  nextTrajectoryId: string,
  rotatedAtMs = Date.now(),
): void {
  const normalizedNext = nextTrajectoryId.trim();
  if (!normalizedNext) return;
  const registry = getRegistry(manager);
  const prevBoundAtMs = (session.trajectoryStartedAt ?? session.createdAt).getTime();
  for (const browserGroupId of resolveTerminalBrowserGroupIds(session.id, session)) {
    const intervals = registry.get(browserGroupId);
    let open: BrowserGroupBindingInterval | undefined;
    if (intervals) {
      for (let i = intervals.length - 1; i >= 0; i -= 1) {
        const entry = intervals[i]!;
        if (entry.terminalSessionId === session.id && entry.unboundAtMs === null) {
          open = entry;
          break;
        }
      }
    }
    if (open) {
      if (open.trajectoryId === normalizedNext) continue;
      if (!open.trajectoryId) {
        open.trajectoryId = normalizedNext;
        continue;
      }
      const boundaryMs = Math.max(open.boundAtMs, rotatedAtMs);
      open.unboundAtMs = boundaryMs;
      recordBrowserGroupBindingInterval(manager, {
        browserGroupId,
        terminalSessionId: session.id,
        projectId: session.projectId,
        trajectoryId: normalizedNext,
        boundAtMs: boundaryMs,
        unboundAtMs: null,
      });
      continue;
    }
    if (session.trajectoryId && session.trajectoryId !== normalizedNext) {
      const boundaryMs = Math.max(prevBoundAtMs, rotatedAtMs);
      recordBrowserGroupBindingInterval(manager, {
        browserGroupId,
        terminalSessionId: session.id,
        projectId: session.projectId,
        trajectoryId: session.trajectoryId,
        boundAtMs: prevBoundAtMs,
        unboundAtMs: boundaryMs,
      });
      recordBrowserGroupBindingInterval(manager, {
        browserGroupId,
        terminalSessionId: session.id,
        projectId: session.projectId,
        trajectoryId: normalizedNext,
        boundAtMs: boundaryMs,
        unboundAtMs: null,
      });
    } else {
      recordBrowserGroupBindingInterval(manager, {
        browserGroupId,
        terminalSessionId: session.id,
        projectId: session.projectId,
        trajectoryId: normalizedNext,
        boundAtMs: rotatedAtMs,
        unboundAtMs: null,
      });
    }
  }
}

export function markTerminalBrowserGroupsUnbound(
  manager: object,
  session: Pick<
    TerminalSessionRecord,
    "id" | "projectId" | "trajectoryId" | "trajectoryStartedAt" | "source" | "createdAt"
  >,
  unboundAtMs = Date.now(),
): void {
  const registry = getRegistry(manager);
  const boundAtMs = (session.trajectoryStartedAt ?? session.createdAt).getTime();
  for (const browserGroupId of resolveTerminalBrowserGroupIds(session.id, session)) {
    const intervals = registry.get(browserGroupId);
    let closedOpen = false;
    if (intervals) {
      for (let i = intervals.length - 1; i >= 0; i -= 1) {
        const entry = intervals[i]!;
        if (entry.terminalSessionId === session.id && entry.unboundAtMs === null) {
          entry.unboundAtMs = Math.max(entry.boundAtMs, unboundAtMs);
          if (session.trajectoryId && !entry.trajectoryId) {
            entry.trajectoryId = session.trajectoryId;
          }
          closedOpen = true;
          break;
        }
      }
    }
    if (!closedOpen) {
      recordBrowserGroupBindingInterval(manager, {
        browserGroupId,
        terminalSessionId: session.id,
        projectId: session.projectId,
        trajectoryId: session.trajectoryId,
        boundAtMs,
        unboundAtMs: Math.max(boundAtMs, unboundAtMs),
      });
    }
  }
}

function syncActiveSessionsIntoRegistry(
  manager: Pick<BrowserAttributionSessionReader, "listSessions">,
): Map<string, BrowserGroupBindingInterval[]> {
  const registry = getRegistry(manager as object);
  for (const session of manager.listSessions()) {
    const boundAtMs = (session.trajectoryStartedAt ?? session.createdAt).getTime();
    const unboundAtMs =
      session.status === "exited"
        ? Math.max(boundAtMs, session.lastActivityAt.getTime())
        : null;
    for (const browserGroupId of resolveTerminalBrowserGroupIds(session.id, session)) {
      const intervals = registry.get(browserGroupId);
      let existing: BrowserGroupBindingInterval | undefined;
      if (intervals) {
        for (let i = intervals.length - 1; i >= 0; i -= 1) {
          const entry = intervals[i]!;
          if (entry.terminalSessionId === session.id && entry.unboundAtMs === null) {
            existing = entry;
            break;
          }
        }
        if (!existing) {
          for (let i = intervals.length - 1; i >= 0; i -= 1) {
            const entry = intervals[i]!;
            if (entry.terminalSessionId === session.id) {
              existing = entry;
              break;
            }
          }
        }
      }
      if (existing) {
        if (session.trajectoryId && !existing.trajectoryId) {
          existing.trajectoryId = session.trajectoryId;
        } else if (
          session.trajectoryId &&
          existing.unboundAtMs === null &&
          existing.trajectoryId !== session.trajectoryId
        ) {
          const boundaryMs = Math.max(existing.boundAtMs, boundAtMs);
          existing.unboundAtMs = boundaryMs;
          recordBrowserGroupBindingInterval(manager as object, {
            browserGroupId,
            terminalSessionId: session.id,
            projectId: session.projectId,
            trajectoryId: session.trajectoryId,
            boundAtMs: boundaryMs,
            unboundAtMs,
          });
          continue;
        }
        if (session.projectId && !existing.projectId) {
          existing.projectId = session.projectId;
        }
        if (unboundAtMs !== null && existing.unboundAtMs === null) {
          existing.unboundAtMs = unboundAtMs;
        }
      } else {
        recordBrowserGroupBindingInterval(manager as object, {
          browserGroupId,
          terminalSessionId: session.id,
          projectId: session.projectId,
          trajectoryId: session.trajectoryId,
          boundAtMs,
          unboundAtMs,
        });
      }
    }
  }
  return registry;
}

export function resolveBrowserAttributionForEvent(
  manager: BrowserAttributionSessionReader,
  scope: { terminalSessionId?: string; browserGroupId?: string },
  occurredAtMs?: number,
): BrowserEventAttributionMatch | undefined {
  if (scope.terminalSessionId) {
    const direct = manager.getSession(scope.terminalSessionId);
    if (direct) {
      let resolvedTrajectoryId = direct.trajectoryId;
      if (typeof occurredAtMs === "number" && Number.isFinite(occurredAtMs)) {
        const registry = getRegistry(manager as object);
        const candidateGroupIds = scope.browserGroupId?.trim()
          ? [scope.browserGroupId.trim()]
          : resolveTerminalBrowserGroupIds(direct.id, direct);
        for (const groupId of candidateGroupIds) {
          const groupIntervals = registry.get(groupId);
          if (!groupIntervals?.length) continue;
          for (let i = groupIntervals.length - 1; i >= 0; i -= 1) {
            const iv = groupIntervals[i]!;
            if (iv.terminalSessionId !== direct.id) continue;
            const lowerOk = occurredAtMs >= iv.boundAtMs - BINDING_CLOCK_SKEW_MS;
            const upperOk = iv.unboundAtMs === null || occurredAtMs <= iv.unboundAtMs;
            if (lowerOk && upperOk) {
              if (iv.trajectoryId) resolvedTrajectoryId = iv.trajectoryId;
              break;
            }
          }
        }
      }
      return {
        terminalSessionId: direct.id,
        projectId: direct.projectId,
        trajectoryId: resolvedTrajectoryId,
        session: direct,
      };
    }
  }

  const browserGroupId = scope.browserGroupId?.trim();
  if (!browserGroupId) return undefined;
  // Global / unrelated browser groups stay unattributed.
  if (
    !browserGroupId.startsWith(TERMINAL_BROWSER_GROUP_PREFIX) &&
    !browserGroupId.startsWith(SCHEDULED_BROWSER_GROUP_PREFIX)
  ) {
    return undefined;
  }

  const registry = syncActiveSessionsIntoRegistry(manager);
  const intervals = registry.get(browserGroupId);
  if (!intervals || intervals.length === 0) {
    // Headless scheduled tasks without a terminal session never enter the registry -> unattributed.
    return undefined;
  }

  const eventMs =
    typeof occurredAtMs === "number" && Number.isFinite(occurredAtMs)
      ? occurredAtMs
      : Date.now();

  // 1. Exact containment match (latest boundAtMs wins if boundaries touch).
  for (let i = intervals.length - 1; i >= 0; i -= 1) {
    const iv = intervals[i]!;
    const lowerOk = eventMs >= iv.boundAtMs - BINDING_CLOCK_SKEW_MS;
    const upperOk = iv.unboundAtMs === null || eventMs <= iv.unboundAtMs;
    if (lowerOk && upperOk) {
      const liveSession = manager.getSession(iv.terminalSessionId);
      return {
        terminalSessionId: iv.terminalSessionId,
        projectId: liveSession?.projectId ?? iv.projectId,
        trajectoryId: iv.trajectoryId ?? liveSession?.trajectoryId,
        ...(liveSession ? { session: liveSession } : {}),
      };
    }
  }

  // 2. Trailing navigation grace match for recently closed terminal, ONLY if no
  //    subsequent binding interval started at or before eventMs (prevents stealing
  //    rebound terminal events or misattributing old events to a newer terminal).
  for (let i = intervals.length - 1; i >= 0; i -= 1) {
    const iv = intervals[i]!;
    if (iv.unboundAtMs === null) continue;
    if (eventMs > iv.unboundAtMs && eventMs <= iv.unboundAtMs + CLOSED_TERMINAL_GRACE_MS) {
      const next = intervals[i + 1];
      if (next && eventMs >= next.boundAtMs - BINDING_CLOCK_SKEW_MS) {
        continue;
      }
      const liveSession = manager.getSession(iv.terminalSessionId);
      return {
        terminalSessionId: iv.terminalSessionId,
        projectId: liveSession?.projectId ?? iv.projectId,
        trajectoryId: iv.trajectoryId ?? liveSession?.trajectoryId,
        ...(liveSession ? { session: liveSession } : {}),
      };
    }
  }

  return undefined;
}

export function resolveTerminalSessionForBrowserEvent(
  manager: BrowserAttributionSessionReader,
  scope: { terminalSessionId?: string; browserGroupId?: string },
  occurredAtMs?: number,
): TerminalSessionRecord | undefined {
  return resolveBrowserAttributionForEvent(manager, scope, occurredAtMs)?.session;
}
