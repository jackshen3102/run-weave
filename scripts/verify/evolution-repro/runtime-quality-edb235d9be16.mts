import { equal, ok } from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeConfiguration } from "../../../packages/config-node/src/runtime.ts";
import {
  readLocalRuntimeStatusReport,
  startLocalRuntimeStatusReporter,
} from "../../../packages/config-node/src/runtime-status.ts";
import {
  ConfigurationStore,
  emptyConfiguration,
} from "../../../packages/config-node/src/store.ts";
import type { RuntimeStatusReport } from "../../../packages/shared/src/monitoring/runtime-status.ts";

const fingerprint = "qw-ev:edb235d9be168f49";
const configRoot = await mkdtemp(join(tmpdir(), "rw-runtime-status-repro-"));
await chmod(configRoot, 0o700);

function buildElectronReport(observedAt: number): RuntimeStatusReport {
  return {
    protocolVersion: 1,
    target: { kind: "local-host" },
    source: {
      id: "electron",
      runtime: "electron",
      instanceId: "electron:repro:1",
      capabilityId: "desktop",
    },
    observedAt,
    validForMs: 15_000,
    items: [
      {
        id: "electron.process",
        capabilityId: "desktop",
        label: "Electron process",
        state: "healthy",
        summary: "Electron 主进程可响应",
        observedAt,
        dependsOn: [],
        recovery: null,
        facts: [],
        navigation: null,
      },
    ],
  };
}

async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(filePath)) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for local runtime status publication");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

let stopReporter: (() => Promise<void>) | null = null;
let asyncFsOps = 0;
const fsHook = createHook({
  init(_asyncId, type) {
    if (type === "FSREQCALLBACK" || type === "FSREQPROMISE") {
      asyncFsOps += 1;
    }
  },
});

try {
  const context = {
    kind: "dev" as const,
    instanceId: "repro-desktop-instance",
    configRoot,
  };
  new ConfigurationStore(context).initialize(emptyConfiguration(context));
  initializeConfiguration(context);

  const statusDir = join(configRoot, "runtime-status");
  const statusFile = join(statusDir, "electron.json");

  let resolveFirstReport!: (report: RuntimeStatusReport) => void;
  const firstReportPromise = new Promise<RuntimeStatusReport>((resolve) => {
    resolveFirstReport = resolve;
  });

  let reportCalls = 0;
  stopReporter = startLocalRuntimeStatusReporter("electron", () => {
    reportCalls += 1;
    if (reportCalls === 1) return firstReportPromise;
    return buildElectronReport(Date.now());
  });

  // Allow the initial Promise.resolve().then(report) microtask to subscribe to firstReportPromise.
  await Promise.resolve();
  equal(reportCalls, 1, "reporter must invoke the initial report provider");

  asyncFsOps = 0;
  fsHook.enable();

  const observedAt = Date.now();
  resolveFirstReport(buildElectronReport(observedAt));

  // Drain microtasks without turning the libuv poll phase. If publication uses synchronous
  // filesystem calls on the main thread, the status file is already written before any
  // async libuv I/O callback can run, and zero async filesystem requests are dispatched.
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  const wroteSynchronouslyInMicrotask = existsSync(statusFile);
  const asyncOpsAtMicrotask = asyncFsOps;

  if (wroteSynchronouslyInMicrotask || asyncOpsAtMicrotask === 0) {
    fsHook.disable();
    await stopReporter();
    stopReporter = null;
    console.log(`REPRO_FAILED:${fingerprint}:MAIN_STALLED`);
    process.exitCode = 42;
  } else {
    await waitForFile(statusFile);
    const published = readLocalRuntimeStatusReport("electron");
    ok(published, "published runtime status report must be readable");
    equal(published.stopped, false);
    equal(published.report.observedAt, observedAt);
    equal(published.report.items[0]?.state, "healthy");
    ok(asyncFsOps >= 4, "publication must perform filesystem I/O asynchronously");

    asyncFsOps = 0;
    await stopReporter();
    stopReporter = null;
    fsHook.disable();

    ok(asyncFsOps >= 4, "shutdown publication must also perform filesystem I/O asynchronously");
    const stoppedSnapshot = readLocalRuntimeStatusReport("electron");
    ok(stoppedSnapshot, "stopped runtime status report must remain readable");
    equal(stoppedSnapshot.stopped, true);
    equal(stoppedSnapshot.report.items[0]?.state, "disabled");

    const entries = await readdir(statusDir);
    equal(
      entries.some((name) => name.endsWith(".tmp")),
      false,
      "temporary files must be cleaned up after atomic publication",
    );
    console.log(`REPRO_PASSED:${fingerprint}`);
  }
} finally {
  fsHook.disable();
  if (stopReporter) {
    await stopReporter();
  }
  await rm(configRoot, { recursive: true, force: true });
}
