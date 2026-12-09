import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { Worker } from "node:worker_threads";
import type { QualityBatch } from "@runweave/shared/quality-workflow";
import { QualityDatabase, QualityError } from "../../backend/src/quality-workflow/database";
import { QualityRuntime } from "../../backend/src/quality-workflow/runtime";
import { QualityStore, QualityStoreError } from "../../backend/src/quality-workflow/store";

const requireFromBackend = createRequire(new URL("../../backend/package.json", import.meta.url));
const Database = requireFromBackend("better-sqlite3") as typeof import("better-sqlite3");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function busyBlockMainLoop(ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // Intentionally stall the main thread event loop to emulate wake-from-sleep / stall gaps.
  }
}

function makeBatch(sourceId: string, streamId: string, seq: number, detail = "ok"): QualityBatch {
  return {
    schemaVersion: 1,
    sourceId,
    streamId,
    client: "backend",
    droppedRanges: [],
    events: [
      {
        seq,
        at: new Date().toISOString(),
        launchId: "launch-1",
        action: "terminal_send",
        operationId: `op-${seq}`,
        stage: "confirmed",
        appVersion: "0.1.0",
        buildId: "b1",
        sourceRevision: "rev1",
        sourceState: "clean",
        elapsedMs: 12,
        detail,
      } as unknown as QualityBatch["events"][number],
    ],
  };
}

class FakeWorker extends EventEmitter {
  terminated = false;
  messages: Array<{ id: number; command: { op: string } }> = [];
  constructor(
    private readonly handler: (
      worker: FakeWorker,
      message: { id: number; command: { op: string } },
    ) => void,
    private readonly onTerminate?: (worker: FakeWorker) => Promise<number>,
  ) {
    super();
  }
  postMessage(message: { id: number; command: { op: string } }) {
    this.messages.push(message);
    this.handler(this, message);
  }
  async terminate(): Promise<number> {
    this.terminated = true;
    if (this.onTerminate) return this.onTerminate(this);
    queueMicrotask(() => this.emit("exit", 0));
    return 0;
  }
}

async function verifyScenario1LargeDbAndAuthoritativeFingerprints(root: string) {
  // 1A: 45,000 events + 45,000 fingerprints + ~700KB state.body -> ingest()+prune() < 500ms
  const perfFile = path.join(root, "large.sqlite");
  const dbInit = new QualityDatabase(perfFile, "backend-perf", 200 * 1024 * 1024, 30);
  dbInit.close();

  const raw = new Database(perfFile);
  const nowIso = new Date().toISOString();
  const stateRow = raw.prepare("SELECT body FROM state WHERE id=1").get() as { body: string };
  const parsedState = JSON.parse(stateRow.body) as Record<string, unknown>;
  // Inflate state.body to ~720 KB (matching production 734 KB) via gaps/offsets
  const padText = "x".repeat(680);
  parsedState.gaps = Array.from({ length: 1000 }, (_, i) => ({
    kind: `pad_${i}_${padText}`,
    at: nowIso,
  }));
  raw.prepare("UPDATE state SET body=? WHERE id=1").run(JSON.stringify(parsedState));
  const stateSize = Buffer.byteLength(
    (raw.prepare("SELECT body FROM state WHERE id=1").get() as { body: string }).body,
  );
  assert.ok(stateSize >= 650_000, `Expected ~700KB state.body, got ${stateSize}`);

  const insertEvent = raw.prepare(
    "INSERT INTO events(sourceId,streamId,seq,receivedAt,hash,bytes,body) VALUES(?,?,?,?,?,?,?)",
  );
  const insertFp = raw.prepare("INSERT INTO fingerprints(key,hash,at) VALUES(?,?,?)");
  const sampleBody = JSON.stringify({
    seq: 1,
    at: nowIso,
    launchId: "l1",
    action: "terminal_send",
    operationId: "op",
    stage: "confirmed",
    appVersion: "0.1.0",
    buildId: "b1",
    sourceRevision: "r1",
    sourceState: "clean",
    elapsedMs: 10,
    receivedAt: nowIso,
    backendId: "backend-perf",
    sourceId: "src-bulk",
    streamId: "stream-bulk",
    client: "backend",
    projectId: null,
  });
  const sampleBytes = Buffer.byteLength(sampleBody);
  const sampleHash = "a".repeat(64);
  raw.transaction(() => {
    for (let i = 1; i <= 45_000; i++) {
      insertEvent.run("src-bulk", "stream-bulk", i, nowIso, sampleHash, sampleBytes, sampleBody);
      insertFp.run(`src-bulk:stream-bulk:${i}`, sampleHash, nowIso);
    }
  })();
  raw.close();

  const perfDb = new QualityDatabase(perfFile, "backend-perf", 200 * 1024 * 1024, 30);
  const t0 = performance.now();
  const receipt = perfDb.ingest(makeBatch("src-live", "stream-live", 1), {});
  const elapsedMs = performance.now() - t0;
  assert.equal(receipt.acceptedCount, 1);
  assert.ok(elapsedMs < 500, `Expected 45k-row ingest()+prune() < 500ms, got ${elapsedMs.toFixed(1)}ms`);
  perfDb.close();

  // 1B: Unexpired capacity eviction preserves authoritative fingerprints, pinned evidence, and advances cleanedThrough
  const capFile = path.join(root, "capacity.sqlite");
  const capDb = new QualityDatabase(capFile, "backend-cap", 18_000, 30);
  const b1 = makeBatch("src-cap", "s1", 1, "a".repeat(1200));
  const b2 = makeBatch("src-cap", "s1", 2, "b".repeat(1200));
  const b3 = makeBatch("src-cap", "s1", 3, "c".repeat(1200));
  const b5 = makeBatch("src-cap", "s1", 5, "e".repeat(1200)); // out-of-order seq=5 (gap at 4)
  capDb.ingest(b1, {});
  capDb.ingest(b2, {});
  capDb.ingest(b3, {});
  capDb.ingest(b5, {});

  // Pin receiveId=1 in an open issue via state update so receiveId=1 must survive eviction
  const capRaw = new Database(capFile);
  const st = JSON.parse((capRaw.prepare("SELECT body FROM state WHERE id=1").get() as { body: string }).body);
  st.ledger.issues.push({
    issueId: "iss-pin-1",
    groupKey: "g-pin-1",
    status: "open",
    attribution: "confirmed",
    firstAt: nowIso,
    lastAt: nowIso,
    evidenceIds: [1],
    verification: [],
  });
  capRaw.prepare("UPDATE state SET body=? WHERE id=1").run(JSON.stringify(st));
  capRaw.close();

  // Reopen and ingest enough larger events to force capacity eviction of unexpired events (seq 2, 3, 5)
  const capDb2 = new QualityDatabase(capFile, "backend-cap", 18_000, 30);
  for (let seq = 6; seq <= 20; seq++) {
    capDb2.ingest(makeBatch("src-cap", "s1", seq, "z".repeat(1200)), {});
  }
  const capCheckRaw = new Database(capFile, { readonly: true });
  const pinnedRow = capCheckRaw.prepare("SELECT receiveId FROM events WHERE receiveId=1").get();
  const evictedRow = capCheckRaw.prepare("SELECT receiveId FROM events WHERE seq=2").get();
  const evictedFp = capCheckRaw.prepare("SELECT key FROM fingerprints WHERE key='src-cap:s1:2'").get();
  const outOfOrderFp = capCheckRaw.prepare("SELECT key FROM fingerprints WHERE key='src-cap:s1:5'").get();
  capCheckRaw.close();
  assert.ok(pinnedRow, "Pinned receiveId=1 must survive capacity eviction");
  assert.equal(evictedRow, undefined, "Unpinned seq=2 should be evicted by capacity budget");
  assert.ok(evictedFp, "Authoritative fingerprint for unexpired evicted seq=2 must be preserved");
  assert.ok(outOfOrderFp, "Authoritative fingerprint for out-of-order seq=5 must be preserved");

  const cov = capDb2.coverage();
  assert.ok(cov.cleanedThrough >= 2, `Expected cleanedThrough >= 2, got ${cov.cleanedThrough}`);

  // Retransmit evicted seq=2 with identical payload -> duplicateCount === 1 (NOT sequence_dropped!)
  const dupReceipt = capDb2.ingest(b2, {});
  assert.equal(dupReceipt.duplicateCount, 1);
  assert.equal(dupReceipt.acceptedCount, 0);

  // Retransmit out-of-order seq=5 with identical payload -> duplicateCount === 1 (no re-insert)
  const dupOoh = capDb2.ingest(b5, {});
  assert.equal(dupOoh.duplicateCount, 1);
  assert.equal(dupOoh.acceptedCount, 0);

  // Retransmit evicted seq=2 with conflicting payload -> 409 sequence_conflict
  let conflictCode = "";
  try {
    capDb2.ingest(makeBatch("src-cap", "s1", 2, "CONFLICTING_PAYLOAD"), {});
  } catch (err) {
    conflictCode = err instanceof QualityError ? err.code : "";
  }
  assert.equal(conflictCode, "sequence_conflict", `Expected sequence_conflict, got ${conflictCode}`);
  capDb2.close();

  // 1C: 1,000 expired pinned fingerprints + 1,001st expired orphan fingerprint -> single prune deletes #1001 & keeps 1..1000
  const pageFile = path.join(root, "pagination.sqlite");
  const pInit = new QualityDatabase(pageFile, "backend-page", 50 * 1024 * 1024, 7);
  pInit.close();
  const pageRaw = new Database(pageFile);
  const oldIso = new Date(Date.now() - 10 * 86_400_000).toISOString();
  const pinnedIds: number[] = [];
  pageRaw.transaction(() => {
    const insE = pageRaw.prepare(
      "INSERT INTO events(sourceId,streamId,seq,receivedAt,hash,bytes,body) VALUES(?,?,?,?,?,?,?)",
    );
    const insF = pageRaw.prepare("INSERT INTO fingerprints(key,hash,at) VALUES(?,?,?)");
    for (let i = 1; i <= 1000; i++) {
      const info = insE.run("src-p", "s-p", i, oldIso, sampleHash, sampleBytes, sampleBody);
      pinnedIds.push(Number(info.lastInsertRowid));
      insF.run(`src-p:s-p:${i}`, sampleHash, oldIso);
    }
    // 1,001st expired fingerprint ordered AFTER the 1,000 pinned rows, with NO event body
    const orphanIso = new Date(Date.now() - 9 * 86_400_000).toISOString();
    insF.run("src-p:s-p:999999", sampleHash, orphanIso);
  })();
  const pState = JSON.parse((pageRaw.prepare("SELECT body FROM state WHERE id=1").get() as { body: string }).body);
  pState.ledger.issues.push({
    issueId: "iss-1000-pinned",
    groupKey: "g-1000",
    status: "open",
    attribution: "confirmed",
    firstAt: oldIso,
    lastAt: oldIso,
    evidenceIds: pinnedIds,
    verification: [],
  });
  pageRaw.prepare("UPDATE state SET body=? WHERE id=1").run(JSON.stringify(pState));
  pageRaw.close();

  const pDb = new QualityDatabase(pageFile, "backend-page", 50 * 1024 * 1024, 7);
  // Trigger a single prune cycle via events()
  pDb.events(undefined, 10);
  pDb.close();

  const verifyPageRaw = new Database(pageFile, { readonly: true });
  const pinnedFpCount = (
    verifyPageRaw.prepare("SELECT count(*) AS n FROM fingerprints WHERE key LIKE 'src-p:s-p:%'").get() as { n: number }
  ).n;
  const orphanLeft = verifyPageRaw.prepare("SELECT key FROM fingerprints WHERE key='src-p:s-p:999999'").get();
  verifyPageRaw.close();
  assert.equal(pinnedFpCount, 1000, `Expected all 1,000 pinned fingerprints preserved, got ${pinnedFpCount}`);
  assert.equal(orphanLeft, undefined, "Expected 1,001st expired orphan fingerprint deleted in single prune cycle");

  return { largeIngestPruneMs: Math.round(elapsedMs) };
}

async function verifyScenario2GenerationIsolationAndFatalSchemas(root: string) {
  // 2A: Real worker auto-rebuild after timeout + concurrent read recovery
  let spawnCount = 0;
  let releaseLateExit: (() => void) | null = null;
  let blockGen1Exit = false;
  const storeA = await QualityStore.create(
    path.join(root, "gen-iso.sqlite"),
    "b-iso",
    undefined,
    {
      requestTimeoutMs: 120,
      stallGraceMs: 120,
      heartbeatIntervalMs: 500,
      wakeGapThresholdMs: 5_000,
      retireTimeoutMs: 250,
      workerFactory: (_data, gen) => {
        spawnCount++;
        const fw = new FakeWorker(
          (w, msg) => {
            if (msg.command.op === "ready") {
              setTimeout(() => w.emit("message", { id: msg.id, result: true }), 10);
              return;
            }
            if (gen === 1 && msg.command.op === "coverage") {
              // Hang gen 1 so timeout recycles it
              return;
            }
            setTimeout(() => w.emit("message", { id: msg.id, result: { gen, ok: true } }), 10);
          },
          async (w) => {
            if (gen === 1 && blockGen1Exit) {
              await new Promise<void>((resolve) => {
                releaseLateExit = () => {
                  w.emit("exit", 0);
                  resolve();
                };
              });
              return 0;
            }
            queueMicrotask(() => w.emit("exit", 0));
            return 0;
          },
        );
        return fw as unknown as Worker;
      },
    },
  );
  // Concurrent reads on hung gen 1 both fail with timeout, recycling gen 1 cleanly
  blockGen1Exit = true;
  const [r1, r2] = await Promise.allSettled([storeA.coverage(), storeA.coverage()]);
  assert.equal(r1.status, "rejected");
  assert.equal(r2.status, "rejected");
  assert.equal((r1.reason as QualityStoreError).code, "quality_store_timeout");

  // While gen 1 refuses to exit beyond retireTimeoutMs (250ms), ensureWorker refuses dual worker!
  await assert.rejects(
    () => storeA.coverage(),
    (err: unknown) => err instanceof QualityStoreError && err.code === "quality_store_unavailable",
  );
  assert.equal(spawnCount, 1, "Must NOT spawn gen 2 while retiring gen 1 has not exited");

  // Release gen 1 exit -> next call auto-rebuilds gen 2 and succeeds
  releaseLateExit?.();
  await sleep(20);
  const recovered = (await storeA.coverage()) as unknown as { gen: number; ok: boolean };
  assert.equal(recovered.gen, 2);
  assert.equal(recovered.ok, true);
  await storeA.dispose();

  // 2B: Late exit from old generation cannot disturb new generation's ready or requests
  let oldWorkerRef: FakeWorker | null = null;
  const storeB = await QualityStore.create(
    path.join(root, "late-exit.sqlite"),
    "b-late",
    undefined,
    {
      requestTimeoutMs: 200,
      retireTimeoutMs: 500,
      workerFactory: (_data, gen) => {
        const fw = new FakeWorker(
          (w, msg) => {
            if (msg.command.op === "ready") {
              setTimeout(() => w.emit("message", { id: msg.id, result: true }), 10);
              return;
            }
            if (gen === 1) {
              // Emit worker error immediately (without exit yet)
              oldWorkerRef = w;
              setTimeout(() => w.emit("error", new Error("transient_crash")), 5);
              return;
            }
            setTimeout(() => w.emit("message", { id: msg.id, result: { gen } }), 10);
          },
          async (w) => {
            // Emit first exit to let gen 2 spawn, then fire a stray delayed error/exit later
            setTimeout(() => w.emit("exit", 1), 15);
            return 1;
          },
        );
        return fw as unknown as Worker;
      },
    },
  );
  await assert.rejects(() => storeB.coverage());
  const g2 = (await storeB.coverage()) as unknown as { gen: number };
  assert.equal(g2.gen, 2);
  // Stray late error/exit on gen 1 must not hurt gen 2
  oldWorkerRef?.emit("error", new Error("late_stray_error"));
  oldWorkerRef?.emit("exit", 1);
  const g2After = (await storeB.coverage()) as unknown as { gen: number };
  assert.equal(g2After.gen, 2, "Late exit/error from gen 1 must not disrupt gen 2");
  await storeB.dispose();

  // 2C: dispose() racing with spawning does not leak orphan Worker
  let spawnedDuringDispose: FakeWorker | null = null;
  let releaseReady: (() => void) | null = null;
  const storeC = await QualityStore.create(
    path.join(root, "dispose-race.sqlite"),
    "b-race",
    undefined,
    {
      requestTimeoutMs: 1_000,
      workerFactory: (_data, gen) => {
        const fw = new FakeWorker((w, msg) => {
          if (msg.command.op === "ready") {
            if (gen === 1) {
              setTimeout(() => w.emit("message", { id: msg.id, result: true }), 5);
            } else {
              spawnedDuringDispose = w;
              releaseReady = () => w.emit("message", { id: msg.id, result: true });
            }
            return;
          }
          if (gen === 1) {
            setTimeout(() => w.emit("error", new Error("boom")), 5);
            return;
          }
          setTimeout(() => w.emit("message", { id: msg.id, result: true }), 5);
        });
        return fw as unknown as Worker;
      },
    },
  );
  await assert.rejects(() => storeC.coverage());
  const pendingRebuild = storeC.coverage();
  await sleep(30);
  const disposePromise = storeC.dispose();
  releaseReady?.();
  await assert.rejects(
    () => pendingRebuild,
    (err: unknown) => err instanceof QualityStoreError && err.code === "quality_store_closed",
  );
  await disposePromise;
  const spawnedWorker = spawnedDuringDispose as FakeWorker | null;
  assert.ok(spawnedWorker && spawnedWorker.terminated, "Worker spawned during dispose() must be terminated");

  // 2D: Dual-DB fatal schema errors (evidence.sqlite user_version=99 AND perf-telemetry.sqlite user_version=99)
  const badEvidenceDir = path.join(root, "bad-evidence");
  const badEvidenceFile = path.join(badEvidenceDir, "evidence.sqlite");
  new QualityDatabase(badEvidenceFile, "b-bad").close();
  const evDb = new Database(badEvidenceFile);
  evDb.pragma("user_version = 99");
  evDb.close();
  await assert.rejects(
    () => QualityStore.create(badEvidenceFile, "b-bad"),
    (err: unknown) => err instanceof QualityStoreError && err.code === "unsupported_quality_schema",
  );

  const badPerfDir = path.join(root, "bad-perf");
  const badPerfEvidence = path.join(badPerfDir, "evidence.sqlite");
  new QualityDatabase(badPerfEvidence, "b-perf-bad").close();
  const perfSqlite = new Database(path.join(badPerfDir, "perf-telemetry.sqlite"));
  perfSqlite.pragma("user_version = 99");
  perfSqlite.close();
  await assert.rejects(
    () => QualityStore.create(badPerfEvidence, "b-perf-bad"),
    (err: unknown) => err instanceof QualityStoreError && err.code === "unsupported_perf_telemetry_schema",
  );

  // 2E: Sliding-window circuit breaker (3 restarts in window -> open cooldown -> half-open recovery)
  let cbSpawns = 0;
  let shouldCrash = true;
  const storeCb = await QualityStore.create(
    path.join(root, "circuit.sqlite"),
    "b-cb",
    undefined,
    {
      maxRestartsInWindow: 3,
      restartWindowMs: 10_000,
      circuitCooldownMs: 220,
      requestTimeoutMs: 500,
      workerFactory: (_data, gen) => {
        cbSpawns++;
        return new FakeWorker((w, msg) => {
          if (msg.command.op === "ready") {
            setTimeout(() => w.emit("message", { id: msg.id, result: true }), 5);
            return;
          }
          if (shouldCrash) {
            setTimeout(() => w.emit("error", new Error(`crash-${gen}`)), 5);
            return;
          }
          setTimeout(() => w.emit("message", { id: msg.id, result: { recoveredGen: gen } }), 5);
        }) as unknown as Worker;
      },
    },
  );
  // Gen 1 crashes -> rebuild #1 (gen 2) crashes -> rebuild #2 (gen 3) crashes -> rebuild #3 (gen 4) crashes
  for (let i = 0; i < 4; i++) {
    await assert.rejects(() => storeCb.coverage());
    await sleep(15);
  }
  const spawnsBeforeOpen = cbSpawns;
  assert.equal(spawnsBeforeOpen, 4, `Expected 1 initial + 3 restarts = 4 spawns, got ${spawnsBeforeOpen}`);
  // Now circuit MUST be open: next call fails immediately with 503 and ZERO new spawns
  await assert.rejects(
    () => storeCb.coverage(),
    (err: unknown) => err instanceof QualityStoreError && err.code === "quality_store_unavailable",
  );
  assert.equal(cbSpawns, spawnsBeforeOpen, "Circuit breaker must block spawning during cooldown");
  assert.equal(storeCb.getDiagnostics().circuitOpen, true);

  // Wait for cooldown to expire -> half-open probe recovers cleanly
  shouldCrash = false;
  await sleep(260);
  const afterCooldown = (await storeCb.coverage()) as unknown as { recoveredGen: number };
  assert.equal(afterCooldown.recoveredGen, 5);
  assert.equal(storeCb.getDiagnostics().circuitOpen, false);
  await storeCb.dispose();
}

async function verifyScenario3SleepGraceBothCallbackOrders(root: string) {
  // Ordering A: Heartbeat fires BEFORE request timeout
  const storeOrderA = await QualityStore.create(
    path.join(root, "grace-a.sqlite"),
    "b-grace-a",
    undefined,
    {
      heartbeatIntervalMs: 35,
      wakeGapThresholdMs: 90,
      requestTimeoutMs: 160,
      stallGraceMs: 180,
      workerFactory: () =>
        new FakeWorker((w, msg) => {
          if (msg.command.op === "ready") {
            setTimeout(() => w.emit("message", { id: msg.id, result: true }), 5);
            return;
          }
          // Respond at 220ms (> 160ms requestTimeoutMs, < 160 + 180ms grace)
          setTimeout(() => w.emit("message", { id: msg.id, result: { ok: "order-a" } }), 220);
        }) as unknown as Worker,
    },
  );
  const reqA = storeOrderA.coverage();
  // Block main loop 115ms (> 90ms wakeGapThresholdMs, < 160ms requestTimeoutMs) -> heartbeat fires at ~115ms BEFORE timeout at 160ms
  busyBlockMainLoop(115);
  const resA = (await reqA) as unknown as { ok: string };
  assert.equal(resA.ok, "order-a", "Order A (heartbeat before timeout) must grant 1 grace extension");
  await storeOrderA.dispose();

  // Ordering B: Request timeout callback fires BEFORE heartbeat
  const storeOrderB = await QualityStore.create(
    path.join(root, "grace-b.sqlite"),
    "b-grace-b",
    undefined,
    {
      heartbeatIntervalMs: 300, // heartbeat won't fire until 300ms
      wakeGapThresholdMs: 80,
      requestTimeoutMs: 110,    // request timeout fires at 110ms (BEFORE 300ms heartbeat!)
      stallGraceMs: 220,
      workerFactory: () =>
        new FakeWorker((w, msg) => {
          if (msg.command.op === "ready") {
            setTimeout(() => w.emit("message", { id: msg.id, result: true }), 5);
            return;
          }
          // Respond at 200ms (> 110ms timeout, < 110+220ms grace, and BEFORE 300ms heartbeat!)
          setTimeout(() => w.emit("message", { id: msg.id, result: { ok: "order-b" } }), 200);
        }) as unknown as Worker,
    },
  );
  const reqB = storeOrderB.coverage();
  // Stall 125ms (> 110ms timeout AND > 80ms wakeGapThresholdMs, < 300ms heartbeat)
  // Timeout callback fires first, invokes detectWakeGap(now) itself, and grants 1 grace extension!
  busyBlockMainLoop(125);
  const resB = (await reqB) as unknown as { ok: string };
  assert.equal(resB.ok, "order-b", "Order B (timeout before heartbeat) must still grant 1 grace extension");
  await storeOrderB.dispose();

  // Ordering C: Truly hung request gets AT MOST 1 grace extension and then times out & recycles
  const storeHung = await QualityStore.create(
    path.join(root, "grace-hung.sqlite"),
    "b-grace-hung",
    undefined,
    {
      heartbeatIntervalMs: 300,
      wakeGapThresholdMs: 80,
      requestTimeoutMs: 100,
      stallGraceMs: 120,
      workerFactory: () =>
        new FakeWorker((w, msg) => {
          if (msg.command.op === "ready") {
            setTimeout(() => w.emit("message", { id: msg.id, result: true }), 5);
            return;
          }
          // Never respond!
        }) as unknown as Worker,
    },
  );
  const tStart = performance.now();
  const hungReq = storeHung.coverage();
  busyBlockMainLoop(110);
  await assert.rejects(
    () => hungReq,
    (err: unknown) => err instanceof QualityStoreError && err.code === "quality_store_timeout",
  );
  const hungElapsed = performance.now() - tStart;
  assert.ok(
    hungElapsed >= 200 && hungElapsed < 1500,
    `Expected single grace extension then timeout (~220ms), got ${hungElapsed.toFixed(0)}ms`,
  );
  await storeHung.dispose();
}

async function verifyScenario4TransientStartupLockRecovery(root: string) {
  const dir = path.join(root, "startup-lock");
  mkdirSync(dir, { recursive: true });
  const logDir = path.join(root, "startup-lock-logs");
  mkdirSync(logDir, { recursive: true });
  const dbPath = path.join(dir, "evidence.sqlite");

  // Hold an EXCLUSIVE lock so initial worker ready() fails with SQLITE_BUSY.
  const locker = new Database(dbPath);
  locker.pragma("journal_mode = DELETE");
  locker.exec("CREATE TABLE IF NOT EXISTS lock_probe (id INTEGER PRIMARY KEY);");
  locker.exec("BEGIN EXCLUSIVE;");

  const runtime = await QualityRuntime.create(dir, logDir, "b-startup-lock", () => null);
  try {
    // Release the exclusive lock; subsequent start() and coverage() calls must auto-rebuild and succeed.
    locker.exec("ROLLBACK;");
    locker.close();

    runtime.start();
    for (let i = 0; i < 3; i++) {
      const cov = await runtime.service.coverage();
      assert.equal(cov.backendId, "b-startup-lock", `Expected coverage call #${i + 1} to succeed after unlock`);
    }
  } finally {
    try { locker.close(); } catch { /* already closed */ }
    await runtime.dispose();
  }
}

const root = mkdtempSync(path.join(tmpdir(), "rw-quality-resilience-"));
try {
  const perfStats = await verifyScenario1LargeDbAndAuthoritativeFingerprints(root);
  await verifyScenario2GenerationIsolationAndFatalSchemas(root);
  await verifyScenario3SleepGraceBothCallbackOrders(root);
  await verifyScenario4TransientStartupLockRecovery(root);
  console.log(
    JSON.stringify({
      ok: true,
      scenario1: { ...perfStats, authoritativeFingerprints: true, pagination1001: true },
      scenario2: {
        generationIsolation: true,
        retireGate: true,
        lateExitIsolated: true,
        disposeRaceSafe: true,
        dualDbFatalSchemas: true,
        circuitBreakerHalfOpenRecovery: true,
      },
      scenario3: {
        heartbeatBeforeTimeoutGrace: true,
        timeoutBeforeHeartbeatGrace: true,
        hungRequestSingleGraceCap: true,
      },
      scenario4: {
        transientStartupLockRecovery: true,
      },
    }),
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
