import { deepEqual, equal, ok } from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TerminalStateTraceRecorder } from "../../../backend/src/terminal/state/terminal-state-trace.ts";

const directory = await mkdtemp(join(tmpdir(), "trace-flush-"));
const snapshotFilePath = join(directory, "trace.json");
const recorder = new TerminalStateTraceRecorder({ snapshotFilePath });
const sessions = Array.from({ length: 96 }, (_, i) => `终端-"${100 + i}"`);
const perSession = 80;
const budget = 2 * 1024 * 1024;
const projection = {
  revision: 1,
  status: "running",
  terminalState: { state: "agent_idle", agent: "codex" },
  displayStatus: "agent-idle",
  displayStatusLabel: "Agent Idle",
} as const;

try {
  // Count visits to a persisted field during flush, independent of CPU speed.
  let visits = 0;
  for (const id of sessions) {
    for (let i = 0; i < perSession; i++) {
      recorder.record(id, {
        input: {
          kind: "lifecycle_control",
          action: "rollout_compensation",
          panelId: null,
          agent: "codex",
          targetState: "agent_idle",
        },
        env: {
          get nowMs() {
            visits++;
            return 1_700_000_000_000 + i;
          },
        },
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
  const bytes = await readFile(snapshotFilePath);
  const snapshot = JSON.parse(bytes.toString("utf8"));
  const retained = Object.keys(snapshot.sessions);
  equal(snapshot.version, 1);
  equal(snapshot.maxSeq, sessions.length * perSession);
  ok(bytes.length <= budget);
  ok(retained.length > 1 && retained.length < sessions.length);
  deepEqual(retained, sessions.slice(-retained.length));
  for (const id of retained)
    deepEqual(snapshot.sessions[id], recorder.getTrace(id));
  const next = sessions[sessions.length - retained.length - 1]!;
  const expanded = {
    ...snapshot,
    sessions: { [next]: recorder.getTrace(next), ...snapshot.sessions },
  };
  ok(Buffer.byteLength(JSON.stringify(expanded)) > budget);

  // Allow a sizing pass and a final write, but no repeated full-history scans.
  if (flushVisits > 2 * sessions.length * perSession) {
    console.log(
      "REPRO_FAILED:qw-ev:cbaff6487fd25815:BACKEND_EVENT_LOOP_STALLED",
    );
    process.exitCode = 42;
  } else {
    console.log("REPRO_PASSED:qw-ev:cbaff6487fd25815");
  }
} finally {
  await recorder.dispose();
  await rm(directory, { recursive: true, force: true });
}
