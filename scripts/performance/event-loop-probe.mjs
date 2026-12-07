/**
 * Preload probe (`node --import`) for measuring real Node.js event loop lag
 * inside an isolated Runweave Backend benchmark process without adding any
 * production HTTP endpoint or altering business logic.
 */
import { writeFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";

const outputPath = process.env.RUNWEAVE_PERF_EVENT_LOOP_FILE;
if (outputPath) {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();

  const toMs = (ns) => Number((Math.max(0, ns) / 1e6).toFixed(2));
  const flush = () => {
    try {
      const snapshot = {
        updatedAt: new Date().toISOString(),
        p50Ms: toMs(histogram.percentile(50)),
        p95Ms: toMs(histogram.percentile(95)),
        p99Ms: toMs(histogram.percentile(99)),
        maxMs: toMs(histogram.max),
        meanMs: toMs(histogram.mean),
        count: histogram.count,
      };
      writeFileSync(outputPath, `${JSON.stringify(snapshot)}\n`, "utf8");
    } catch {
      // Best-effort flush during shutdown.
    }
  };

  const timer = setInterval(flush, 500);
  timer.unref();
  process.on("exit", flush);
}
