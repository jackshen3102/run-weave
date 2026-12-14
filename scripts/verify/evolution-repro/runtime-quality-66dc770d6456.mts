import { deepEqual, equal, ok } from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TerminalStateTraceRecorder } from "../../../backend/src/terminal/state/terminal-state-trace.ts";

const fingerprint = "be-log:66dc770d64567668";
const directory = await mkdtemp(join(tmpdir(), "trace-flush-"));
const snapshotFilePath = join(directory, "snapshot.json");
const maxSnapshotBytes = 2 * 1024 * 1024;
const recorder = new TerminalStateTraceRecorder({
  snapshotFilePath,
  maxSnapshotBytes,
});
const projection = {
  revision: 1,
  status: "running",
  terminalState: { state: "shell_idle", agent: null },
  displayStatus: "idle",
  displayStatusLabel: "Idle",
} as const;
const ids = Array.from(
  { length: 88 },
  (_, i) => `会话-${String(i).padStart(2, "0")}`,
);
let visits = 0;

try {
  // Count visits to the newest entry during flush. Re-encoding it for every
  // evicted session blocks a single event-loop turn regardless of disk speed.
  for (const id of ids) {
    for (let i = 0; i < 100; i++) {
      recorder.record(id, {
        input: {
          kind: "lifecycle_control",
          action: "starting_reconcile",
          panelId: id,
        },
        env:
          id === ids.at(-1) && i === 99
            ? {
                get nowMs() {
                  visits++;
                  return 1_099;
                },
              }
            : { nowMs: 1_000 + i },
        outcome: "noop",
        previousProjection: projection,
        nextProjection: projection,
        emittedEventKinds: [],
      });
    }
  }
  visits = 0;
  await recorder.flush();
  const flushVisits = visits;
  const raw = await readFile(snapshotFilePath, "utf8");
  const snapshot = JSON.parse(raw);
  const retained = Object.keys(snapshot.sessions);
  ok(retained.length > 1 && retained.length < ids.length);
  deepEqual(retained, ids.slice(-retained.length));
  equal(snapshot.maxSeq, ids.length * 100);
  ok(Buffer.byteLength(raw) <= maxSnapshotBytes);
  const omitted = ids[ids.length - retained.length - 1]!;
  const extra = JSON.stringify({ [omitted]: recorder.getTrace(omitted) });
  ok(Buffer.byteLength(raw) + Buffer.byteLength(extra) - 1 > maxSnapshotBytes);
  const restored = new TerminalStateTraceRecorder({ snapshotFilePath });
  deepEqual(restored.getTrace(omitted), []);
  for (const id of retained)
    deepEqual(restored.getTrace(id), recorder.getTrace(id));
  await restored.dispose();

  if (flushVisits > 2) {
    console.log(`REPRO_FAILED:${fingerprint}:backend.event_loop.stalled`);
    process.exitCode = 42;
  } else {
    ok(flushVisits > 0);
    console.log(`REPRO_PASSED:${fingerprint}`);
  }
} finally {
  await recorder.dispose();
  await rm(directory, { recursive: true, force: true });
}
