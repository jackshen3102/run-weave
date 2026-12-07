import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import { logger } from "../../logging/index";

const WATCHDOG_RESOLUTION_MS = 20;
const WATCHDOG_INTERVAL_MS = 10_000;
const STALL_THRESHOLD_MS = 250;
const WARN_THROTTLE_MS = 60_000;

export class BackendEventLoopWatchdog {
  private histogram: IntervalHistogram | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private lastWarnAt = 0;

  start(): void {
    if (this.disposed || this.timer) return;
    const histogram = monitorEventLoopDelay({
      resolution: WATCHDOG_RESOLUTION_MS,
    });
    histogram.enable();
    this.histogram = histogram;

    this.timer = setInterval(() => {
      if (this.disposed || !this.histogram) return;
      const maxMs = Math.round(Math.max(0, this.histogram.max) / 1e6);
      const p99Ms = Math.round(
        Math.max(0, this.histogram.percentile(99)) / 1e6,
      );
      this.histogram.reset();

      if (maxMs >= STALL_THRESHOLD_MS) {
        const now = Date.now();
        if (now - this.lastWarnAt >= WARN_THROTTLE_MS) {
          this.lastWarnAt = now;
          logger.warn("backend.event_loop.stalled", {
            durationMs: maxMs,
            p99Ms,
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
