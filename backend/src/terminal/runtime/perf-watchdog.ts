import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import { logger } from "../../logging/index";

const WATCHDOG_RESOLUTION_MS = 20;
const WATCHDOG_INTERVAL_MS = 10_000;
const STALL_THRESHOLD_MS = 250;
const WARN_THROTTLE_MS = 60_000;
const SUSPEND_GAP_OVERRUN_MS = 15_000;
const SUSPEND_MAX_CPU_MS = 500;
const SUSPEND_MAX_CPU_RATIO = 0.05;

export interface EventLoopWatchdogSample {
  maxMs: number;
  p99Ms: number;
  wallDeltaMs: number;
  cpuMs: number;
}

export type EventLoopWatchdogVerdict = "ok" | "observer_gap" | "stalled";

export function classifyEventLoopWatchdogSample(
  sample: EventLoopWatchdogSample,
): EventLoopWatchdogVerdict {
  if (sample.maxMs < STALL_THRESHOLD_MS) {
    return "ok";
  }
  const overrunMs = Math.max(0, sample.wallDeltaMs - WATCHDOG_INTERVAL_MS);
  if (
    overrunMs >= SUSPEND_GAP_OVERRUN_MS &&
    sample.maxMs >= SUSPEND_GAP_OVERRUN_MS &&
    sample.cpuMs < SUSPEND_MAX_CPU_MS &&
    sample.cpuMs / overrunMs < SUSPEND_MAX_CPU_RATIO
  ) {
    return "observer_gap";
  }
  return "stalled";
}

export class BackendEventLoopWatchdog {
  private histogram: IntervalHistogram | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private lastWarnAt = 0;
  private lastTickWallMs = 0;
  private lastCpuUsage: NodeJS.CpuUsage | null = null;

  start(): void {
    if (this.disposed || this.timer) return;
    const histogram = monitorEventLoopDelay({
      resolution: WATCHDOG_RESOLUTION_MS,
    });
    histogram.enable();
    this.histogram = histogram;
    this.lastTickWallMs = Date.now();
    this.lastCpuUsage = process.cpuUsage();

    this.timer = setInterval(() => {
      if (this.disposed || !this.histogram) return;
      const now = Date.now();
      const wallDeltaMs = Math.max(0, now - this.lastTickWallMs);
      this.lastTickWallMs = now;
      const cpuDelta = process.cpuUsage(this.lastCpuUsage ?? undefined);
      this.lastCpuUsage = process.cpuUsage();
      const cpuMs = Math.round((cpuDelta.user + cpuDelta.system) / 1000);

      const maxMs = Math.round(Math.max(0, this.histogram.max) / 1e6);
      const p99Ms = Math.round(
        Math.max(0, this.histogram.percentile(99)) / 1e6,
      );
      this.histogram.reset();

      const verdict = classifyEventLoopWatchdogSample({
        maxMs,
        p99Ms,
        wallDeltaMs,
        cpuMs,
      });
      if (verdict === "observer_gap") {
        logger.info("backend.event_loop.observer_gap", {
          durationMs: maxMs,
          p99Ms,
          wallDeltaMs,
          cpuMs,
        });
        return;
      }
      if (verdict === "stalled") {
        if (now - this.lastWarnAt >= WARN_THROTTLE_MS) {
          this.lastWarnAt = now;
          logger.warn("backend.event_loop.stalled", {
            durationMs: maxMs,
            p99Ms,
            wallDeltaMs,
            cpuMs,
          });
        }
      }
    }, WATCHDOG_INTERVAL_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.histogram) {
      try {
        this.histogram.disable();
      } catch {
        // Ignore already-disabled histogram.
      }
      this.histogram = null;
    }
  }
}
