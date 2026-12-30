import type { WebSocket } from "ws";

const HEARTBEAT_INTERVAL_MS = 15_000;

export interface HeartbeatState {
  heartbeatTimer: NodeJS.Timeout | null;
  isAlive: boolean;
}

export function createHeartbeatController(
  socket: WebSocket,
  state: HeartbeatState,
  onTimeout?: () => void,
): {
  start: () => void;
  stop: () => void;
  markAlive: () => void;
} {
  const start = (): void => {
    let firstPingAt: number | undefined;
    state.heartbeatTimer = setInterval(() => {
      if (socket.readyState !== 1) {
        return;
      }

      const now = Date.now();
      // After suspend, an overdue timer can run before a queued pong.
      const skippedTick =
        firstPingAt !== undefined && now - firstPingAt >= 2 * HEARTBEAT_INTERVAL_MS;
      if (!state.isAlive && !skippedTick) {
        onTimeout?.();
        socket.terminate();
        return;
      }

      // Only the first ping after a pong gets a retry, even across repeated stalls.
      firstPingAt = state.isAlive ? now : undefined;
      state.isAlive = false;
      socket.ping();
    }, HEARTBEAT_INTERVAL_MS);
    state.heartbeatTimer.unref?.();
  };

  const stop = (): void => {
    if (!state.heartbeatTimer) {
      return;
    }
    clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = null;
  };

  const markAlive = (): void => {
    state.isAlive = true;
  };

  return { start, stop, markAlive };
}
