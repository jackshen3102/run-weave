import type { TerminalPanelRecord, TerminalSessionRecord } from "./records";
import type { TerminalSessionStore } from "../store/store";

export const MAX_TRAJECTORY_HISTORY_BY_THREAD = 64;

export function recordThreadTrajectoryMapping(
  session: TerminalSessionRecord,
  threadId: string,
  trajectoryId: string,
): Record<string, string> {
  const next: Record<string, string> = {};
  if (session.trajectoryHistoryByThread) {
    for (const [key, value] of Object.entries(session.trajectoryHistoryByThread)) {
      if (key !== threadId) {
        next[key] = value;
      }
    }
  }
  next[threadId] = trajectoryId;
  const keys = Object.keys(next);
  if (keys.length > MAX_TRAJECTORY_HISTORY_BY_THREAD) {
    for (const staleKey of keys.slice(0, keys.length - MAX_TRAJECTORY_HISTORY_BY_THREAD)) {
      delete next[staleKey];
    }
  }
  session.trajectoryHistoryByThread = next;
  return next;
}

/**
 * Before clearing conversation fields (`threadId` / `lastThreadId`), ensure any
 * pre-upgrade terminal's prior thread ownership is captured on `trajectoryThreadId`
 * and `trajectoryHistoryByThread` so the next brand-new thread rotates cleanly.
 */
export async function backfillLegacySessionTrajectoryBeforeClear(
  sessionStore: TerminalSessionStore,
  session: TerminalSessionRecord,
  candidateThreadId?: string | null,
): Promise<void> {
  const trajId = session.trajectoryId?.trim();
  if (!trajId) return;
  const priorThreadId =
    session.trajectoryThreadId?.trim() ||
    candidateThreadId?.trim() ||
    session.threadId?.trim() ||
    session.lastThreadId?.trim() ||
    undefined;
  if (!priorThreadId) return;
  session.trajectoryThreadId = priorThreadId;
  const startedAt = session.trajectoryStartedAt ?? session.createdAt;
  session.trajectoryStartedAt = startedAt;
  const history = recordThreadTrajectoryMapping(session, priorThreadId, trajId);
  await sessionStore
    .updateSessionTrajectory?.(session.id, trajId, session.parentTrajectorySpanId, {
      trajectoryThreadId: priorThreadId,
      trajectoryStartedAt: startedAt.toISOString(),
      trajectoryHistoryByThread: history,
    })
    .catch(() => undefined);
}

/**
 * Decide whether a thread transition on `panel` should rotate/restore the parent
 * terminal session's active `trajectoryId`.
 *
 * - Single-panel or non-panel sessions always sync.
 * - Split terminals where no other running panel holds an agent conversation
 *   (e.g. an extra plain shell pane) always sync for the sole agent pane.
 * - Split terminals with multiple agent panes only sync for the active/primary pane
 *   so background panes do not thrash the session-level trajectory.
 */
export function shouldSyncPanelSessionTrajectory(
  manager: {
    listPanels(terminalSessionId: string): TerminalPanelRecord[];
    getPanelWorkspace?(
      terminalSessionId: string,
    ): { activePanelId: string; panelIds: string[] } | undefined;
  },
  sessionId: string,
  panel: TerminalPanelRecord | null | undefined,
): boolean {
  if (!panel) return true;
  const runningPanels = manager
    .listPanels(sessionId)
    .filter((candidate) => candidate.status === "running");
  if (runningPanels.length <= 1) return true;
  const otherPanelsWithThread = runningPanels.filter(
    (candidate) =>
      candidate.id !== panel.id &&
      Boolean(candidate.threadId?.trim() || candidate.lastThreadId?.trim()),
  );
  if (otherPanelsWithThread.length === 0) return true;
  const workspace = manager.getPanelWorkspace?.(sessionId);
  const primaryPanelId = workspace?.activePanelId ?? workspace?.panelIds[0];
  return primaryPanelId === panel.id;
}
