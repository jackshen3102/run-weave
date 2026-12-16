import { deepEqual } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { logger } from "../../../backend/src/logging/logger.ts";
import { ScreenRecordingFailure } from "../../../backend/src/screen-recording/client.ts";
import { ScreenRecordingAnalysisRuntime } from "../../../backend/src/screen-recording-analysis/runtime.ts";
import { emptyConfiguration, initializeConfiguration } from "../../../packages/config-node/src/index.ts";

const fingerprint = "qw-ev:1c8e23a8d5791623";
const configRoot = await mkdtemp(join(tmpdir(), "analysis-repro-"));
const deviceID = "fixture-device";
const status = {
  deviceID, dailyScheduleVersion: 1, analysisVersion: 1, state: "ready",
  revision: 1, queueCount: 0, failedCount: 0, agentCoverage: "unknown",
};
type History = ConstructorParameters<typeof ScreenRecordingAnalysisRuntime>[0];

async function runTick(persistent: boolean) {
  const history: Pick<History, "analysisThreadsPage"> = {
    analysisThreadsPage: async () => ({ threads: [], latestEventId: null }),
  };
  const runtime = new ScreenRecordingAnalysisRuntime(history as History);
  const calls: string[] = [];
  const warnings: unknown[] = [];
  const warn = logger.warn;
  logger.warn = (event, fields) => warnings.push({ event, fields });
  let reads = 0;
  let throughMs: number | undefined;
  runtime["collector"].client.request = async (method, params) => {
    calls.push(method);
    let result: unknown = {};
    if (method === "analysisStatus") {
      // The first read of each status (before and after the claim) times out.
      if (persistent || ++reads % 2 === 1) throw new ScreenRecordingFailure(504, "TIMEOUT", true);
      result = { ...status, windowThroughMs: throughMs, windowDrained: throughMs !== undefined };
    } else if (method === "claimAnalysis") {
      throughMs = JSON.parse(String(params.input)).throughMs;
      result = null;
    } else if (method === "completeAnalysisDay") {
      deepEqual(JSON.parse(String(params.input)), { expectedDeviceID: deviceID, throughMs });
    }
    const body = Buffer.from(JSON.stringify(result));
    return {
      header: { requestId: "fixture", status: 200, code: "OK", payloadLength: body.length, contentType: "application/json", serverEpoch: "fixture" },
      body,
    };
  };
  try {
    // Run the real scheduler and its failure handler without a platform-specific service.
    runtime["schedule"](0);
    await delay(0);
    await runtime["active"];
    return { calls, warnings };
  } finally {
    logger.warn = warn;
    await runtime.dispose();
  }
}

try {
  const context = { kind: "dev" as const, instanceId: "analysis-repro", configRoot };
  const analysis = { enabled: true, deviceID, effectiveFrom: "2020-01-01T00:00:00Z", model: "fixture", effort: "low" };
  const settings = { ...emptyConfiguration(context), screenRecording: { analysis } };
  await writeFile(join(configRoot, "settings.yaml"), JSON.stringify(settings), { mode: 0o600 });
  initializeConfiguration(context);

  const recovered = await runTick(false);
  const failure = { event: "screen-analysis.tick.failed", fields: { code: "TIMEOUT", stage: "analysis_status" } };
  if (recovered.warnings.length > 0) {
    deepEqual(recovered, { calls: ["analysisStatus"], warnings: [failure] });
    console.log(`REPRO_FAILED:${fingerprint}:SCREEN_ANALYSIS_TICK_FAILED`);
    process.exitCode = 42;
  } else {
    deepEqual(recovered.calls, [
      "analysisStatus", "analysisStatus", "analysisAgentCursor", "ingestAnalysisEvents",
      "claimAnalysis", "analysisStatus", "analysisStatus", "completeAnalysisDay",
    ]);
    deepEqual(await runTick(true), { calls: ["analysisStatus", "analysisStatus"], warnings: [failure] });
    console.log(`REPRO_PASSED:${fingerprint}`);
  }
} finally {
  await rm(configRoot, { recursive: true, force: true });
}
