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
    // Close any earlier still-open interval for a DIFFERENT terminal on the same browserGroupId
    // so re-binding never leaves overlapping open windows.
    for (const prev of existing) {
      if (prev.unboundAtMs === null && prev.terminalSessionId !== interval.terminalSessionId) {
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

export function markTerminalBrowserGroupsUnbound(
  manager: object,
  session: Pick<
    TerminalSessionRecord,
    "id" | "projectId" | "trajectoryId" | "source" | "createdAt"
  >,
  unboundAtMs = Date.now(),
): void {
  const boundAtMs = session.createdAt.getTime();
  for (const browserGroupId of resolveTerminalBrowserGroupIds(session.id, session)) {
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

function syncActiveSessionsIntoRegistry(
  manager: Pick<BrowserAttributionSessionReader, "listSessions">,
): Map<string, BrowserGroupBindingInterval[]> {
  const registry = getRegistry(manager as object);
  for (const session of manager.listSessions()) {
    const boundAtMs = session.createdAt.getTime();
    const unboundAtMs =
      session.status === "exited"
        ? Math.max(boundAtMs, session.lastActivityAt.getTime())
        : null;
    for (const browserGroupId of resolveTerminalBrowserGroupIds(session.id, session)) {
      const intervals = registry.get(browserGroupId);
      const existing = intervals?.find(
        (entry) => entry.terminalSessionId === session.id,
      );
      if (existing) {
        if (session.trajectoryId && !existing.trajectoryId) {
          existing.trajectoryId = session.trajectoryId;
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
      return {
        terminalSessionId: direct.id,
        projectId: direct.projectId,
        trajectoryId: direct.trajectoryId,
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
        trajectoryId: liveSession?.trajectoryId ?? iv.trajectoryId,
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
        trajectoryId: liveSession?.trajectoryId ?? iv.trajectoryId,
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
