import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configuration } from "@runweave/config-node";
import {
  isolateLifecycle as isolate,
  configureLifecycle as configure,
  runLifecycleCase,
} from "../recovery/lifecycle-fixture.mjs";
import {
  resolveActivityStoragePaths,
  resolveStoragePaths,
} from "../../../backend/src/utils/path";
import { resolveDefaultTmuxSocketPath } from "../../../backend/src/bootstrap/tmux-paths";
import { ActivityRuntime } from "../../../backend/src/activity/runtime";
import { ActivityStore } from "../../../backend/src/activity/recording/store";
import { createRuntimeServices } from "../../../backend/src/bootstrap/runtime-services";
import { EvolutionRuntime } from "../../../backend/src/evolution/runtime";
import type { SqliteEvolutionActivationStore } from "../../../backend/src/evolution/storage/store";
import { runProviderProcess } from "../../../backend/src/evolution/providers/process-runner";
import { verifyHostedTerminalLoss } from "./hosted-terminal-loss";

// Integration verification: real SQLite workers, persistence, tmux and runtime
// owners. No HTTP product server or installed runtime is started by this script.
let root: string;
const originalEnv = { ...process.env };
const checks: string[] = [];

async function verifyActivityDrain(): Promise<void> {
  const directory = await isolate("activity-drain");
  const runtime = await ActivityRuntime.create({
    env: process.env,
    browserProfileDir: directory,
    runtimeChannel: "dev",
  });
  assert(runtime.store);
  const store = runtime.store;
  const scope = { projectId: "lifecycle-delete" };
  await store.record([
    runtime.eventFactory.create({
      eventName: "terminal.session.created",
      scope,
    }),
  ]);
  const job = await store.createDeleteJob({
    requestId: crypto.randomUUID(),
    backendInstanceId: runtime.instanceId,
    authSubjectHmac: await store.auditSubjectHmac("lifecycle-verifier"),
    scope,
    snapshot: await store.preview(scope),
  });
  const order: string[] = [];
  const runDelete = store.runDelete.bind(store);
  const close = store.close.bind(store);
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const requested = new Promise<void>((resolve) => {
    entered = resolve;
  });
  store.runDelete = async (...args) => {
    order.push("delete-request");
    const result = await runDelete(...args);
    entered();
    await barrier;
    order.push("delete-completed");
    return result;
  };
  store.close = async () => {
    order.push("store-close");
    await close();
  };
  try {
    runtime.start();
    runtime.start();
    await requested;
    const first = runtime.dispose();
    assert.equal(runtime.dispose(), first);
    assert.deepEqual(order, ["delete-request"]);
    release();
    await first;
    runtime.start();
    await runtime.dispose();
    assert.deepEqual(order, [
      "delete-request",
      "delete-completed",
      "store-close",
    ]);
  } finally {
    release();
    await runtime.dispose();
  }
  const reopened = await ActivityStore.create({
    databasePath: resolveActivityStoragePaths().activityDatabaseFile,
    env: process.env,
  });
  try {
    assert(await reopened.integrity());
    let current = await reopened.deleteStatus(job.deleteJobId);
    for (let i = 0; current?.status !== "completed" && i < 10; i++) {
      current = await reopened.runDelete(
        `${runtime.instanceId}:recovery`,
        Date.now() + 60_000,
      );
    }
    assert.equal(current?.status, "completed");
    assert.equal((await reopened.facts(scope)).facts.length, 0);
    assert(
      (await reopened.facts({ eventName: "producer.instance.started" })).facts
        .length > 0,
    );
  } finally {
    await reopened.close();
  }
  checks.push(
    "BRL-002: real maintenance drained before close; deletion durable; dispose idempotent",
  );
}

async function verifyChannel(
  channel: "stable" | "dev" | "beta",
  policy?: "preserve" | "cleanup",
): Promise<void> {
  await isolate(`channel-${channel}-${policy ?? "default"}`);
  await configure({ "terminal.tmux.shutdownPolicy": policy ?? null });
  const runtime = await createRuntimeServices(`lifecycle:${channel}`);
  const socket = runtime.tmuxService.socketPath;
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8" });
  const identity = () =>
    tmux(
      "display-message",
      "-p",
      "-t",
      "lifecycle",
      "#{pid}:#{session_created}:#{pane_id}:#{pane_pid}",
    ).trim();
  const output = () => tmux("capture-pane", "-p", "-t", "lifecycle");
  let recovered: Awaited<ReturnType<typeof createRuntimeServices>> | undefined;
  try {
    execFileSync("tmux", [
      "-S",
      socket,
      "new-session",
      "-d",
      "-s",
      "lifecycle",
      "i=0; while :; do i=$((i+1)); echo lifecycle-tick-$i; sleep 0.1; done",
    ]);
    const before = identity();
    runtime.start("http://127.0.0.1:1");
    const first = runtime.dispose();
    assert.equal(runtime.dispose(), first);
    await first;
    let survived = true;
    try {
      execFileSync("tmux", ["-S", socket, "has-session", "-t", "lifecycle"], {
        stdio: "ignore",
      });
    } catch {
      survived = false;
    }
    assert.equal(
      survived,
      policy ? policy === "preserve" : channel === "stable",
    );
    if (survived) {
      assert.equal(identity(), before);
      const previousOutput = output();
      recovered = await createRuntimeServices(`lifecycle:${channel}:recovered`);
      assert.equal(recovered.tmuxService.socketPath, socket);
      assert(
        await recovered.tmuxService.hasSession({
          socketPath: socket,
          sessionName: "lifecycle",
        }),
      );
      const deadline = Date.now() + 3_000;
      while (output() === previousOutput && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 50));
      assert.notEqual(
        output(),
        previousOutput,
        "original task must continue producing output",
      );
      assert.equal(
        identity(),
        before,
        "server and pane process must not be recreated",
      );
    }
    checks.push(
      `BRL-007: ${channel}/${policy ?? "default"} owned tmux preservation=${survived}; original PID and output checked`,
    );
  } finally {
    await recovered?.dispose();
    await runtime.dispose();
    try {
      execFileSync("tmux", ["-S", socket, "kill-server"], { stdio: "ignore" });
    } catch {
      /* already stopped */
    }
  }
}

async function verifyInvalidTmuxPolicy(): Promise<void> {
  const directory = await isolate("invalid-tmux-policy");
  await assert.rejects(
    configure({ "terminal.tmux.shutdownPolicy": "presrve" }),
    /CONFIG_VALIDATION_FAILED.*terminal.tmux.shutdownPolicy/,
  );
  await assert.rejects(access(path.join(directory, "activity")), {
    code: "ENOENT",
  });
  checks.push("invalid tmux policy rejected before Activity resource creation");
}

async function verifyDefaultSocketPolicy(
  channel: "stable" | "dev" | "beta",
): Promise<void> {
  const directory = await isolate(`default-socket-${channel}`);
  delete process.env.TERMINAL_TMUX_SOCKET_PATH;
  const profileId = crypto
    .createHash("sha256")
    .update(directory)
    .digest("hex")
    .slice(0, 12);
  const expected =
    channel === "stable"
      ? path.join(os.homedir(), ".runweave", "tmux", profileId, "tmux.sock")
      : path.join(os.tmpdir(), `rw-tmux-${profileId}`, "tmux.sock");
  for (const policy of ["preserve", "cleanup"]) {
    await configure({ "terminal.tmux.shutdownPolicy": policy });
    const runtime = await createRuntimeServices(`socket:${channel}:${policy}`);
    try {
      assert.equal(runtime.tmuxService.socketPath, expected);
    } finally {
      await runtime.dispose();
    }
  }
  checks.push(
    "default socket identity is independent of shutdown policy for every channel",
  );
}

async function verifyPreserveOnAssemblyFailure(): Promise<void> {
  const directory = await isolate("tmux-assembly-failure");
  await configure({ "terminal.tmux.shutdownPolicy": "preserve" });
  await mkdir(directory, { recursive: true });
  const socket = resolveDefaultTmuxSocketPath(
    directory,
    configuration().context.kind,
  );
  await mkdir(path.dirname(socket), { recursive: true });
  execFileSync("tmux", [
    "-S",
    socket,
    "new-session",
    "-d",
    "-s",
    "lifecycle",
    "sleep 120",
  ]);
  const identity = () =>
    execFileSync(
      "tmux",
      [
        "-S",
        socket,
        "display-message",
        "-p",
        "-t",
        "lifecycle",
        "#{pid}:#{pane_pid}",
      ],
      { encoding: "utf8" },
    );
  const before = identity();
  const authStore = resolveStoragePaths().authStoreFile;
  await mkdir(authStore);
  try {
    await assert.rejects(createRuntimeServices("assembly-failure"));
    assert.equal(identity(), before);
    await rm(authStore, { recursive: true });
    const recovered = await createRuntimeServices("assembly-recovery");
    await recovered.dispose();
    assert.equal(identity(), before);
    checks.push(
      "preserve survives failed assembly and successful subsequent assembly",
    );
  } finally {
    execFileSync("tmux", ["-S", socket, "kill-server"]);
  }
}

async function verifyEvolutionDrain(): Promise<void> {
  await isolate("evolution-drain");
  const runtime = await createRuntimeServices("lifecycle:evolution-drain");
  const store =
    runtime.evolutionActivationStore as SqliteEvolutionActivationStore;
  // 1) Default runtime freezes idle legacy Evolution background scheduling.
  let frozenCalls = 0;
  const origRecover = store.recoverExpiredRuns.bind(store);
  store.recoverExpiredRuns = async (...args) => {
    frozenCalls += 1;
    return origRecover(...args);
  };
  runtime.start("http://127.0.0.1:1");
  assert.equal(runtime.evolutionRuntime.getStatusSnapshot().frozen, true);
  assert.equal(runtime.evolutionRuntime.getStatusSnapshot().enabled, false);
  assert.equal(frozenCalls, 0);

  // 2) Explicitly unfrozen EvolutionRuntime still drains maintenance before store close.
  const order: string[] = [];
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const requested = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const close = store.close.bind(store);
  store.recoverExpiredRuns = async (...args) => {
    const result = await origRecover(...args);
    order.push("maintenance-request");
    entered();
    await barrier;
    order.push("maintenance-completed");
    return result;
  };
  store.close = async () => {
    order.push("store-close");
    await close();
  };
  const explicitRuntime = new EvolutionRuntime(
    store,
    runtime.evolutionService,
    null,
    () => {},
    null,
    { frozen: false },
  );
  try {
    explicitRuntime.start("http://127.0.0.1:1");
    await requested;
    const draining = explicitRuntime.dispose();
    assert.deepEqual(order, ["maintenance-request"]);
    release();
    await draining;
    explicitRuntime.start("http://127.0.0.1:1");
    await runtime.dispose();
    assert.deepEqual(order, [
      "maintenance-request",
      "maintenance-completed",
      "store-close",
    ]);
    checks.push(
      "BRL-005: default EvolutionRuntime is frozen (zero background polling); explicit EvolutionRuntime drains maintenance before storage close",
    );
  } finally {
    release();
    await explicitRuntime.dispose();
    await runtime.dispose();
  }
}

async function verifyCleanupFailure(): Promise<void> {
  await isolate("cleanup-failure");
  const runtime = await createRuntimeServices("lifecycle:cleanup-failure");
  const order: string[] = [];
  const workspaceDispose = runtime.workspaceServiceManager.dispose.bind(
    runtime.workspaceServiceManager,
  );
  runtime.workspaceServiceManager.dispose = async () => {
    await workspaceDispose();
    order.push("workspace-disposed");
    throw new Error("lifecycle injected post-dispose failure");
  };
  assert(runtime.activityStore);
  const storeClose = runtime.activityStore.close.bind(runtime.activityStore);
  runtime.activityStore.close = async () => {
    await storeClose();
    order.push("activity-closed");
  };
  runtime.start("http://127.0.0.1:1");
  const first = runtime.dispose();
  assert.equal(runtime.dispose(), first);
  await assert.rejects(first, (error: unknown) => {
    assert(error instanceof AggregateError);
    assert(
      error.errors.some((entry: Error) =>
        entry.message.includes("workspace-services"),
      ),
    );
    return true;
  });
  assert.deepEqual(order, ["workspace-disposed", "activity-closed"]);
  checks.push(
    "BRL-005: real cleanup continues after failure; concurrent dispose shares completion",
  );
}

async function verifyProviderCancellation(): Promise<void> {
  const directory = await mkdtemp(path.join(root, "provider-cancel-"));
  const marker = path.join(directory, "started");
  const fixture = path.join(directory, "provider.cjs");
  await writeFile(
    fixture,
    `
    const fs = require("node:fs");
    process.on("SIGTERM", () => process.exit(143));
    process.stdin.resume();
    fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));
    setInterval(() => {}, 1000);
  `,
  );
  const request = {
    prompt: "local cancellation fixture",
    workingDirectory: directory,
    outputSchemaPath: path.join(directory, "schema.json"),
    maxWallTimeMs: 10_000,
    maxOutputBytes: 4_096,
  };
  const run = (signal: AbortSignal) =>
    runProviderProcess({
      provider: "codex",
      binary: process.execPath,
      args: [fixture],
      request: { ...request, signal },
    });
  const cancelled = new AbortController();
  cancelled.abort("evolution_runtime_shutdown");
  await assert.rejects(run(cancelled.signal), /provider_cancelled/);
  assert.equal(await readFile(marker, "utf8").catch(() => null), null);

  const active = new AbortController();
  const running = run(active.signal).catch((error: unknown) => error);
  try {
    const deadline = Date.now() + 5_000;
    while (!(await readFile(marker, "utf8").catch(() => null))) {
      assert(Date.now() < deadline, "real Provider fixture did not start");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    active.abort("evolution_runtime_shutdown");
    const error = await running;
    assert(error instanceof Error);
    assert.equal(error.message, "provider_cancelled");
    const pid = Number(await readFile(marker, "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    active.abort();
    await running;
  }
  checks.push(
    "IPS-003: pre-cancelled request does not spawn; running real Provider exits on abort",
  );
}

async function main(): Promise<void> {
  if (process.argv[2] === "--case") {
    root = configuration().context.configRoot;
    const [, , , name, channel, policy] = process.argv;
    switch (name) {
      case "activity":
        await verifyActivityDrain();
        break;
      case "channel":
        await verifyChannel(
          channel as "stable" | "dev" | "beta",
          policy === "default" ? undefined : (policy as "preserve" | "cleanup"),
        );
        break;
      case "socket":
        await verifyDefaultSocketPolicy(channel as "stable" | "dev" | "beta");
        break;
      case "invalid":
        await verifyInvalidTmuxPolicy();
        break;
      case "assembly":
        await verifyPreserveOnAssemblyFailure();
        break;
      case "evolution":
        await verifyEvolutionDrain();
        break;
      case "cleanup":
        await verifyCleanupFailure();
        break;
      case "provider":
        await verifyProviderCancellation();
        break;
      case "hosted-terminal":
        checks.push(await verifyHostedTerminalLoss());
        break;
      default:
        throw new Error("unknown lifecycle verification case");
    }
    console.log(JSON.stringify({ ok: true, checks }));
    return;
  }
  root = await mkdtemp(
    path.join(process.platform === "darwin" ? "/tmp" : os.tmpdir(), "rw-lc-"),
  );
  const unrelatedSocket = path.join(root, "unrelated.sock");
  execFileSync("tmux", [
    "-S",
    unrelatedSocket,
    "new-session",
    "-d",
    "-s",
    "unrelated",
    "sleep 120",
  ]);
  const unrelatedIdentity = () =>
    execFileSync(
      "tmux",
      [
        "-S",
        unrelatedSocket,
        "display-message",
        "-p",
        "-t",
        "unrelated",
        "#{pid}:#{pane_pid}",
      ],
      { encoding: "utf8" },
    );
  const originalUnrelatedIdentity = unrelatedIdentity();
  try {
    await runCase("activity");
    for (const channel of ["stable", "dev", "beta"] as const) {
      for (const policy of [undefined, "preserve", "cleanup"] as const) {
        await runCase("channel", channel, policy ?? "default");
        assert.equal(unrelatedIdentity(), originalUnrelatedIdentity);
      }
    }
    for (const channel of ["stable", "dev", "beta"] as const)
      await runCase("socket", channel);
    await runCase("invalid");
    await runCase("assembly");
    await runCase("evolution");
    await runCase("cleanup");
    await runCase("provider");
    await runCase("hosted-terminal");
    console.log(JSON.stringify({ ok: true, checks }, null, 2));
  } finally {
    execFileSync("tmux", ["-S", unrelatedSocket, "kill-server"]);
    for (const key of Object.keys(process.env))
      if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    await rm(root, { recursive: true, force: true });
  }
}

async function runCase(
  name: string,
  channel = "dev",
  policy = "default",
): Promise<void> {
  checks.push(
    ...(await runLifecycleCase(
      root,
      fileURLToPath(import.meta.url),
      name,
      channel,
      policy,
    )),
  );
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
