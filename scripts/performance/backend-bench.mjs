#!/usr/bin/env node
/**
 * Core P0/P1 Backend Performance Benchmark (real isolated Backend + real tmux/PTY).
 *
 * Benchmarks:
 * 1. HTTP structured input latency & tmux subprocess spawn amplification (32B vs 10KB)
 * 2. Steady-state tmux spawn rate under open WS viewers on active sessions
 * 3. Concurrent WS snapshot reconnect storm across 6 DISTINCT sessions/screens
 *    (avoids same-screen snapshotFlight coalescing so cross-screen pendingSnapshots >= 2 is tested)
 * 4. Backend Node.js event loop lag (p50/p95/p99/max) across the benchmark run
 */
import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { startIsolatedBackend, summarizeMs } from "./harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SESSION_COUNT = 6;
const SHORT_INPUT_RUNS = 5;
const LARGE_INPUT_RUNS = 3;

export async function runBackendBench() {
  const harness = await startIsolatedBackend();
  const openSockets = [];
  try {
    // Create isolated project + 6 independent terminal sessions (6 distinct TerminalOutputScreen instances)
    const projRes = await harness.api("POST", "/api/terminal/project", {
      name: "perf-bench-project",
      path: harness.workspaceDir,
    });
    if (!projRes.ok || !projRes.json?.projectId) {
      throw new Error(
        `Failed to create project: ${projRes.status} ${JSON.stringify(projRes.json)}`,
      );
    }
    const projectId = projRes.json.projectId;

    const sessionIds = [];
    for (let i = 0; i < SESSION_COUNT; i += 1) {
      const sessRes = await harness.api("POST", "/api/terminal/session", {
        projectId,
      });
      if (!sessRes.ok || !sessRes.json?.terminalSessionId) {
        throw new Error(
          `Failed to create session ${i}: ${sessRes.status} ${JSON.stringify(sessRes.json)}`,
        );
      }
      sessionIds.push(sessRes.json.terminalSessionId);
    }

    // Warm up shells + seed a modest amount of output so snapshots aren't empty
    for (const sid of sessionIds) {
      await harness.api("POST", `/api/terminal/session/${sid}/input`, {
        data: "seq 1 400 | sed 's/^/PERF_SEED_LINE_/'",
        mode: "line",
      });
    }
    await sleep(1_000);

    // ------------------------------------------------------------------
    // Bench 1: HTTP structured input latency & tmux spawn cost (32B vs 10KB)
    // ------------------------------------------------------------------
    const primarySid = sessionIds[0];
    const shortLatencies = [];
    await harness.resetTmuxSpawns();
    for (let i = 0; i < SHORT_INPUT_RUNS; i += 1) {
      const res = await harness.api(
        "POST",
        `/api/terminal/session/${primarySid}/input`,
        {
          data: `echo PERF_SHORT_${i}_1234567890`,
          mode: "prompt_paste",
        },
      );
      if (!res.ok) {
        throw new Error(
          `Short input ${i} failed (${res.status}): ${JSON.stringify(res.json)}`,
        );
      }
      shortLatencies.push(res.durationMs);
    }
    const shortSpawns = await harness.readTmuxSpawns();

    // Large 10 KiB prompt_paste (commented so shell ignores safely without massive echo)
    const largePayload = `# ${"A".repeat(10_238)}`;
    const largeLatencies = [];
    await harness.resetTmuxSpawns();
    for (let i = 0; i < LARGE_INPUT_RUNS; i += 1) {
      const res = await harness.api(
        "POST",
        `/api/terminal/session/${primarySid}/input`,
        {
          data: largePayload,
          mode: "prompt_paste",
        },
      );
      if (!res.ok) {
        throw new Error(
          `Large input ${i} failed (${res.status}): ${JSON.stringify(res.json)}`,
        );
      }
      largeLatencies.push(res.durationMs);
    }
    const largeSpawns = await harness.readTmuxSpawns();

    // ------------------------------------------------------------------
    // Bench 2: Steady-state tmux spawn rate across 6 open WS viewers
    // Start a foreground process (`sleep 30`) so activeCommand !== null
    // (matches real-world running agent TUIs where metadata sync loops).
    // ------------------------------------------------------------------
    for (const sid of sessionIds) {
      await harness.api("POST", `/api/terminal/session/${sid}/input`, {
        data: "sleep 30",
        mode: "line",
      });
    }
    await sleep(600);

    for (const sid of sessionIds) {
      const conn = await harness.openTerminalWs(sid, { includeSnapshot: true });
      openSockets.push(conn.ws);
    }
    await sleep(800); // settle initial attach

    await harness.resetTmuxSpawns();
    const steadyWindowMs = 6_000;
    await sleep(steadyWindowMs);
    const steadySpawns = await harness.readTmuxSpawns();
    const steadyTmuxSpawnsPerSec = Number(
      (steadySpawns.total / (steadyWindowMs / 1000)).toFixed(2),
    );
    const steadyTmuxSpawnsPerSecPerViewer = Number(
      (steadyTmuxSpawnsPerSec / sessionIds.length).toFixed(2),
    );

    // Close steady sockets before reconnect storm
    while (openSockets.length) {
      try {
        openSockets.pop().close();
      } catch {
        /* ignore */
      }
    }
    await sleep(500);

    // ------------------------------------------------------------------
    // Bench 3: Concurrent WS snapshot reconnect storm across 6 DISTINCT sessions/screens
    // ------------------------------------------------------------------
    const stormTargets = [...sessionIds];
    const stormResults = await Promise.allSettled(
      stormTargets.map((sid) =>
        harness.openTerminalWs(sid, { includeSnapshot: true, timeoutMs: 10_000 }),
      ),
    );
    const stormSuccessMs = [];
    const stormErrors = [];
    for (const r of stormResults) {
      if (r.status === "fulfilled") {
        stormSuccessMs.push(r.value.readyMs);
        openSockets.push(r.value.ws);
      } else {
        stormErrors.push(r.reason?.message ?? String(r.reason));
      }
    }
    const stormSuccessRatePct = Number(
      ((stormSuccessMs.length / stormTargets.length) * 100).toFixed(1),
    );

    // Wait briefly for event loop probe flush
    await sleep(600);
    const eventLoopLag = (await harness.readEventLoopLag()) ?? {
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      meanMs: 0,
      count: 0,
    };

    const metrics = {
      httpInputShortP50Ms: summarizeMs(shortLatencies).p50,
      httpInputShortP95Ms: summarizeMs(shortLatencies).p95,
      tmuxSpawnsPerShortInput: Number(
        (shortSpawns.total / SHORT_INPUT_RUNS).toFixed(2),
      ),
      httpInput10kbP50Ms: summarizeMs(largeLatencies).p50,
      httpInput10kbP95Ms: summarizeMs(largeLatencies).p95,
      tmuxSpawnsPer10kbInput: Number(
        (largeSpawns.total / LARGE_INPUT_RUNS).toFixed(2),
      ),
      steadyTmuxSpawnsPerSec,
      steadyTmuxSpawnsPerSecPerViewer,
      concurrentReconnect6SuccessRatePct: stormSuccessRatePct,
      concurrentReconnect6P95Ms: summarizeMs(stormSuccessMs).p95,
      eventLoopLagP95Ms: eventLoopLag.p95Ms,
      eventLoopLagMaxMs: eventLoopLag.maxMs,
    };

    const preconditions = {
      hasTmux: harness.hasTmux,
      shortInputSamples: shortLatencies.length,
      largeInputSamples: largeLatencies.length,
      concurrentReconnectDistinctScreens: new Set(stormTargets).size,
      concurrentReconnectSuccessCount: stormSuccessMs.length,
      eventLoopLagSamples: eventLoopLag.count,
    };

    return {
      suite: "backend",
      hasTmux: harness.hasTmux,
      preconditions,
      metrics,
      details: {
        shortSpawnsBySubcommand: shortSpawns.bySubcommand,
        largeSpawnsBySubcommand: largeSpawns.bySubcommand,
        steadySpawnsBySubcommand: steadySpawns.bySubcommand,
        stormErrors,
        eventLoopLag,
      },
    };
  } finally {
    for (const ws of openSockets) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    await harness.dispose();
  }
}

async function main() {
  const outArg = process.argv.find((a) => a.startsWith("--out="));
  const result = await runBackendBench();
  if (outArg) {
    const outPath = path.resolve(outArg.slice("--out=".length));
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(result, null, 2));
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  await main();
}
