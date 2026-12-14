import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_FIXED_AGY_SCHEDULED_MODEL, type ScheduledRun, type ScheduledTask } from "@runweave/shared/scheduled-tasks";
import { ScheduledTaskRuntime } from "../../../backend/src/scheduled-tasks/runtime";
import { agyScheduledArgs } from "../../../backend/src/scheduled-tasks/providers/agy-resume";
import { codexScheduledEnvironment } from "../../../backend/src/scheduled-tasks/providers/codex";
import { codexScheduledArgs } from "../../../backend/src/scheduled-tasks/providers/codex-options";
import type { TerminalSessionManager } from "../../../backend/src/terminal/manager/manager";
import {
  latestOccurrence,
  nextOccurrences,
  validateSchedule,
} from "../../../backend/src/scheduled-tasks/schedule";
import { ScheduledTaskStore } from "../../../backend/src/scheduled-tasks/storage/store";
import { parseRun, parseTask } from "../../../backend/src/scheduled-tasks/storage/validation";

import { verifyProjectMigration } from "./project-migration";
import { verifyProjectIndependent, verifyPreviousBlocker, verifyCrossProviderFallback } from "./project-independent";
import { verifyMaintenance } from "./maintenance";
import { verifyContinuation } from "./continuation";
import { verifyMigrations } from "./migrations";
import { verifyArchive, verifyConcurrent } from "./concurrent";
import { verifyQuickInputTerminal } from "./quick-input-terminal";
import { verifyAgyProbe } from "./agy-probe";
import { verifyRestart } from "./restart";

const selected = readSelectedCase(process.argv.slice(2));
const cases: Record<string, () => Promise<void>> = {
  projectMigration: verifyProjectMigration,
  projectIndependent: () => withStore(store => verifyProjectIndependent(store)),
  continuation: () =>
    withStore((store, directory) =>
      verifyContinuation(store, directory, taskFixture),
    ),
  migrations: verifyMigrations,
  maintenance: () => withStore(store => verifyMaintenance(store, taskFixture, runFixture)),
  time: verifyTime,
  dedupe: verifyDedupe,
  restart: () => verifyRestart(taskFixture, runFixture),
  catchUp: verifyCatchUp,
  catchUpExecution: verifyCatchUpExecution,
  previousBlocker: () => withStore((store, directory) => verifyPreviousBlocker(store, directory, taskFixture, runFixture)),
  crossProviderFallback: () => withStore((store, directory) => verifyCrossProviderFallback(store, directory, taskFixture, runFixture)),
  concurrent: () => withStore((store) => verifyConcurrent(store, taskFixture, runFixture)),
  fullAccess: verifyFullAccess,
  agyProbe: verifyAgyProbe,
  archive: () =>
    withStore((store, directory) =>
      verifyArchive(store, directory, taskFixture, runFixture),
    ),
  quickInputTerminal: () =>
    withStore((store) => verifyQuickInputTerminal(store, taskFixture)),
};

void main();

async function main(): Promise<void> {
  for (const [name, run] of Object.entries(cases)) {
    if (selected && selected !== name) continue;
    await run();
    process.stdout.write(`scheduled-tasks ${name}: ok\n`);
  }
  if (selected && !cases[selected])
    throw new Error(`unknown case: ${selected}`);
}

async function verifyFullAccess(): Promise<void> {
  const baseArgs = [
    "--dangerously-bypass-hook-trust",
    "--sandbox",
    "danger-full-access",
    "--config",
    'approval_policy="never"',
  ];
  assert.deepEqual(codexScheduledArgs({}), baseArgs);
  assert.deepEqual(codexScheduledArgs({ model: "gpt-5.4", effort: "high" }), [
    ...baseArgs,
    "--model",
    "gpt-5.4",
    "--config",
    'model_reasoning_effort="high"',
  ]);
  assert.deepEqual(agyScheduledArgs({}), ["--dangerously-skip-permissions", "--model", DEFAULT_FIXED_AGY_SCHEDULED_MODEL]);
  assert.deepEqual(
    agyScheduledArgs({ model: "gemini-3.8-flash-low", effort: "medium" }),
    ["--dangerously-skip-permissions", "--model", "gemini-3.8-flash-low", "--effort", "medium"],
  );

  // Legacy persisted tasks and runs normalize retired policy and triage mode values cleanly.
  const baseTask = taskFixture();
  for (const retiredPolicy of ["sandbox", "auto-review"]) {
    const parsedTask = parseTask({
      id: baseTask.id,
      revision: baseTask.revision,
      name: baseTask.name,
      enabled: 1,
      next_run_at: baseTask.nextRunAt,
      deleted_at: null,
      payload_json: JSON.stringify({
        ...baseTask,
        executionPolicy: retiredPolicy,
        origin: {
          kind: "runtime-status-triage",
          incidentId: "inc-1",
          itemId: "app-server.process",
          sourceId: "app-server",
          capabilityId: "app-server",
          attention: "error",
          mode: "read-only",
        },
      }),
    });
    assert.equal(parsedTask.executionPolicy, "full-access");
    assert.equal(parsedTask.origin?.kind === "runtime-status-triage" ? parsedTask.origin.mode : null, "safe-remediate");
    const baseRun = runFixture(baseTask, "scheduled");
    const parsedRun = parseRun({
      id: baseRun.id,
      task_id: baseRun.taskId,
      status: baseRun.status,
      trigger_kind: baseRun.trigger,
      scheduled_for: baseRun.scheduledFor,
      payload_json: JSON.stringify({
        ...baseRun,
        snapshot: { ...baseRun.snapshot, executionPolicy: retiredPolicy },
      }),
    });
    assert.equal(parsedRun.snapshot.executionPolicy, "full-access");
  }

  const source: NodeJS.ProcessEnv = {
    KEEP_ME: "yes",
    RUNWEAVE_PROJECT_ID: "inherited-project",
    RUNWEAVE_TERMINAL_SESSION_ID: "terminal",
    RUNWEAVE_TERMINAL_PANEL_ID: "panel",
    RUNWEAVE_TERMINAL_AGENT_OPERATION_ID: "operation",
    RUNWEAVE_TMUX_SESSION_NAME: "tmux-session",
    RUNWEAVE_HOOK_TOKEN: "hook",
    RUNWEAVE_APP_SERVER_TOKEN: "app-server",
    CODEX_THREAD_ID: "thread",
    CODEX_SESSION_ID: "session",
    TMUX: "tmux",
    TMUX_PANE: "pane",
    PLAYWRIGHT_MCP_CDP_ENDPOINT:
      "http://127.0.0.1:3210/devtools/browser?token=fixture&groupId=ambient",
  };
  const runId = "run-full-access";
  const environment = codexScheduledEnvironment(
    source,
    runId,
    "snapshot-project",
  );
  assert.equal(environment.KEEP_ME, "yes");
  assert.equal(environment.RUNWEAVE_SCHEDULED_TASK_RUN_ID, runId);
  assert.equal(environment.RUNWEAVE_PROJECT_ID, "snapshot-project");
  const endpoint = new URL(environment.PLAYWRIGHT_MCP_CDP_ENDPOINT!);
  assert.equal(endpoint.searchParams.get("token"), "fixture");
  assert.equal(
    endpoint.searchParams.get("groupId"),
    `browser-group-scheduled-${runId}`,
  );
  for (const key of [
    "RUNWEAVE_TERMINAL_SESSION_ID",
    "RUNWEAVE_TERMINAL_PANEL_ID",
    "RUNWEAVE_TERMINAL_AGENT_OPERATION_ID",
    "RUNWEAVE_TMUX_SESSION_NAME",
    "RUNWEAVE_HOOK_TOKEN",
    "RUNWEAVE_APP_SERVER_TOKEN",
    "CODEX_THREAD_ID",
    "CODEX_SESSION_ID",
    "TMUX",
    "TMUX_PANE",
  ])
    assert.equal(environment[key], undefined);
  assert.equal(
    codexScheduledEnvironment(
      { PLAYWRIGHT_MCP_CDP_ENDPOINT: "https://example.com:3210" },
      runId,
      "snapshot-project",
    ).PLAYWRIGHT_MCP_CDP_ENDPOINT,
    undefined,
  );
}

async function verifyTime(): Promise<void> {
  assert.deepEqual(
    nextOccurrences(
      { kind: "daily", timezone: "Asia/Shanghai", localTime: "09:00" },
      new Date("2026-09-21T01:30:00.000Z"),
      2,
    ),
    ["2026-09-22T01:00:00.000Z", "2026-09-23T01:00:00.000Z"],
  );
  assert.deepEqual(
    nextOccurrences(
      { kind: "daily", timezone: "America/Los_Angeles", localTime: "02:30" },
      new Date("2026-03-08T00:00:00.000Z"),
      1,
    ),
    ["2026-03-09T09:30:00.000Z"],
  );
  assert.deepEqual(
    nextOccurrences(
      { kind: "daily", timezone: "America/Los_Angeles", localTime: "01:30" },
      new Date("2026-11-01T00:00:00.000Z"),
      1,
    ),
    ["2026-11-01T08:30:00.000Z"],
  );
  for (const [schedule, through, expected] of [
    [
      { kind: "weekdays", timezone: "Asia/Shanghai", localTime: "00:00" },
      "2026-09-27T01:00:00Z",
      "2026-09-24T16:00:00.000Z",
    ],
    [
      { kind: "weekly", timezone: "UTC", localTime: "09:00", weekdays: [1] },
      "2026-09-23T10:00:00Z",
      "2026-09-21T09:00:00.000Z",
    ],
    [
      { kind: "daily", timezone: "America/Los_Angeles", localTime: "02:30" },
      "2026-03-08T12:00:00Z",
      "2026-03-07T10:30:00.000Z",
    ],
    [
      { kind: "daily", timezone: "America/Los_Angeles", localTime: "01:30" },
      "2026-11-01T10:00:00Z",
      "2026-11-01T08:30:00.000Z",
    ],
  ] as const) {
    assert.equal(
      latestOccurrence(
        schedule as ScheduledTask["schedule"],
        new Date(through),
      ),
      expected,
    );
  }

  // Interval schedule validation and deterministic UTC epoch-multiple alignment.
  validateSchedule({ kind: "interval", timezone: "Asia/Shanghai", everyMinutes: 15 });
  validateSchedule({ kind: "interval", timezone: "UTC", everyMinutes: 1440 });
  for (const bad of [
    { kind: "interval" as const, timezone: "UTC", everyMinutes: 14 },
    { kind: "interval" as const, timezone: "UTC", everyMinutes: 1441 },
    { kind: "interval" as const, timezone: "UTC", everyMinutes: 30.5 },
    { kind: "interval" as const, timezone: "Invalid/Zone", everyMinutes: 60 },
  ]) assert.throws(() => validateSchedule(bad));
  const every2h = { kind: "interval" as const, timezone: "Asia/Shanghai", everyMinutes: 120 };
  assert.deepEqual(nextOccurrences(every2h, new Date("2026-09-21T01:30:00.000Z"), 3), [
    "2026-09-21T02:00:00.000Z", "2026-09-21T04:00:00.000Z", "2026-09-21T06:00:00.000Z",
  ]);
  assert.deepEqual(nextOccurrences(every2h, new Date("2026-09-21T02:00:00.000Z"), 2), [
    "2026-09-21T04:00:00.000Z", "2026-09-21T06:00:00.000Z",
  ]);
  assert.equal(latestOccurrence(every2h, new Date("2026-09-21T02:00:00.000Z")), "2026-09-21T02:00:00.000Z");
  assert.equal(latestOccurrence(every2h, new Date("2026-09-21T03:59:59.000Z")), "2026-09-21T02:00:00.000Z");
  assert.equal(
    latestOccurrence({ kind: "interval", timezone: "UTC", everyMinutes: 15 }, new Date("2026-09-21T01:22:10.000Z")),
    "2026-09-21T01:15:00.000Z",
  );

  // WP2.2 / AEL-012: Verify real UTC-aligned `everyMinutes: 240` cycle grid and `01:30` Shanghai daily stagger have zero overlap.
  const flywheelCycle = { kind: "interval" as const, timezone: "Asia/Shanghai", everyMinutes: 240 };
  const flywheelDaily = { kind: "daily" as const, timezone: "Asia/Shanghai", localTime: "01:30" };
  const windowStart = new Date("2026-12-10T15:59:00.000Z"); // 2026-12-10 23:59 Asia/Shanghai
  const cycleSlots = nextOccurrences(flywheelCycle, windowStart, 6);
  const dailySlots = nextOccurrences(flywheelDaily, windowStart, 1);
  // 00:00 / 04:00 / 08:00 / 12:00 / 16:00 / 20:00 Asia/Shanghai
  assert.deepEqual(cycleSlots, [
    "2026-12-10T16:00:00.000Z",
    "2026-12-10T20:00:00.000Z",
    "2026-12-11T00:00:00.000Z",
    "2026-12-11T04:00:00.000Z",
    "2026-12-11T08:00:00.000Z",
    "2026-12-11T12:00:00.000Z",
  ]);
  // 01:30 Asia/Shanghai = 17:30 UTC (90 min after 00:00 cycle, 150 min before 04:00 cycle)
  assert.deepEqual(dailySlots, ["2026-12-10T17:30:00.000Z"]);
  const dailyMs = Date.parse(dailySlots[0]!);
  assert.equal(dailyMs - Date.parse(cycleSlots[0]!), 90 * 60_000);
  assert.equal(Date.parse(cycleSlots[1]!) - dailyMs, 150 * 60_000);
}

async function verifyDedupe(): Promise<void> {
  await withStore(async (store) => {
    const task = taskFixture();
    const created = await store.createTask(
      task,
      "create-key",
      "create-hash",
    );
    assert.equal(
      (
        await store.createTask(
          { ...task, id: crypto.randomUUID() },
          "create-key",
          "create-hash",
        )
      ).id,
      created.id,
    );
    await assert.rejects(
      () =>
        store.createTask(
          { ...task, id: crypto.randomUUID() },
          "create-key",
          "different",
        ),
      /idempotency_conflict/u,
    );
    const run = runFixture(task, "manual");
    assert.equal(
      (await store.createManualRun(run, "run-key", "run-hash")).id,
      run.id,
    );
    assert.equal(
      (
        await store.createManualRun(
          { ...run, id: crypto.randomUUID() },
          "run-key",
          "run-hash",
        )
      ).id,
      run.id,
    );
    await assert.rejects(
      () =>
        store.createManualRun(
          { ...run, id: crypto.randomUUID() },
          "other-key",
          "run-hash",
        ),
      /run_busy/u,
    );
  });
}

async function verifyCatchUp(): Promise<void> {
  await withStore(async (store) => {
    const runtime = new ScheduledTaskRuntime(
      store,
      {
        getProject: () => ({ path: os.tmpdir() }),
      } as unknown as TerminalSessionManager,
      new Map([
        [
          "codex",
          {
            provider: "codex",
            run: async () => {
              throw new Error("materialization must not execute a provider");
            },
          },
        ],
      ]),
      true,
      { timeoutMs: 1000, maxOutputBytes: 1000 },
    );
    const now = new Date("2026-09-23T09:00:00.000Z");
    try {
      for (const [index, delay] of [
        60_000,
        9 * 3600_000,
        86400_000,
        86400_001,
      ].entries()) {
        const at = new Date(now.getTime() - delay).toISOString();
        const task: ScheduledTask = {
          ...taskFixture(),
          schedule: { kind: "once", timezone: "UTC", runAt: at },
          nextRunAt: at,
          misfirePolicy: { mode: "catch-up-latest", maxDelaySeconds: 86400 },
        };
        await store.createTask(
          task,
          `boundary-${index}`,
          "hash",
        );
        await runtime["materializeDue"](now);
        const runs = await store.listRuns(task.id);
        assert.equal(runs.length, 1);
        assert.equal(runs[0]?.status, delay > 86400_000 ? "skipped" : "queued");
        assert.equal(runs[0]?.dispatch?.latenessMs, delay);
        assert.equal((await store.getTask(task.id))?.enabled, false);
      }
      const task: ScheduledTask = {
        ...taskFixture(),
        nextRunAt: "2020-01-01T09:00:00.000Z",
        misfirePolicy: { mode: "catch-up-latest", maxDelaySeconds: 86400 },
      };
      await store.createTask(task, "backlog", "hash");
      await runtime["materializeDue"](now);
      await runtime["materializeDue"](now);
      const runs = await store.listRuns(task.id);
      assert.equal(runs.length, 1);
      const run = runs[0]!;
      assert.equal(run.scheduledFor, now.toISOString());
      assert.equal(run.dispatch?.coalescedFrom, task.nextRunAt);
      assert.equal(
        (await store.getTask(task.id))?.nextRunAt,
        "2026-09-24T09:00:00.000Z",
      );
      assert.equal(
        await store.materializeScheduledRun(
          {
            ...run,
            id: crypto.randomUUID(),
            scheduledFor: "2026-09-22T09:00:00.000Z",
          },
          "stale-occurrence",
          "2026-09-24T09:00:00.000Z",
          task.revision,
          task.nextRunAt!,
        ),
        null,
      );
      // Admission is durable: a new runtime must not duplicate or expire queued work.
      const recovered = new ScheduledTaskRuntime(
        store,
        {} as TerminalSessionManager,
        new Map(),
        false,
        { timeoutMs: 1000, maxOutputBytes: 1000 },
      );
      await recovered.initialize();
      assert.equal((await store.getRun(run.id))?.status, "queued");
      await recovered.dispose();
      await runtime["materializeDue"](new Date("2026-09-24T10:00:00.000Z"));
      const busy = (await store.listRuns(task.id)).find(
        (item) => item.id !== run.id,
      )!;
      assert.equal(busy.error?.code, "busy");
      assert.equal(busy.finishedAt, "2026-09-24T10:00:00.000Z");
      const legacy = {
        ...taskFixture(),
        nextRunAt: "2026-09-22T09:00:00.000Z",
      };
      await store.createTask(legacy, "legacy", "hash");
      await runtime["materializeDue"](now);
      assert.equal((await store.listRuns(legacy.id))[0]?.error?.code, "missed");
    } finally {
      await runtime.dispose();
    }
  });
}

async function verifyCatchUpExecution(): Promise<void> {
  await withStore(async (store) => {
    const at = new Date(Date.now() - 9 * 3600_000).toISOString();
    const task: ScheduledTask = {
      ...taskFixture(),
      nextRunAt: at,
      schedule: { kind: "once", timezone: "UTC", runAt: at },
      misfirePolicy: { mode: "catch-up-latest", maxDelaySeconds: 86400 },
    };
    await store.createTask(task, "execute-catch-up", "hash");
    let invocations = 0;
    const runtime = new ScheduledTaskRuntime(
      store,
      {
        getProject: () => ({ path: os.tmpdir() }),
      } as unknown as TerminalSessionManager,
      new Map([
        [
          "codex",
          {
            provider: "codex",
            run: async (request) => {
              assert.equal(request.projectId, undefined);
              invocations += 1;
              return {
                provider: "codex",
                threadId: "controlled-fixture-thread",
                summary: "verified",
                outcome: "succeeded",
                reason: "",
              };
            },
          },
        ],
      ]),
      true,
      { timeoutMs: 1000, maxOutputBytes: 1000 },
    );
    try {
      await runtime.initialize();
      runtime.start();
      const deadline = Date.now() + 5000;
      while (
        (await store.listRuns(task.id))[0]?.status !== "completed" &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const runs = await store.listRuns(task.id);
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.status, "completed");
      assert.equal(runs[0]?.dispatch?.catchUp, true);
      await runtime.dispose();
      await store.recoverInterruptedRuns(
        new Date().toISOString(),
        "restarted-fixture",
      );
      assert.equal(
        await store.claimNextRun("restarted-fixture", new Date().toISOString()),
        null,
      );
      assert.equal(invocations, 1);
    } finally {
      await runtime.dispose();
    }
  });
}


async function withStore(
  run: (store: ScheduledTaskStore, directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "runweave-scheduled-"),
  );
  const store = await ScheduledTaskStore.create({
    databasePath: path.join(directory, "scheduled-tasks.sqlite"),
    env: { RUNWEAVE_SCHEDULED_TASKS_WORKER_ENTRY: undefined },
  });
  try {
    await run(store, directory);
  } finally {
    await store.dispose();
    await rm(directory, { recursive: true, force: true });
  }
}

function taskFixture(): ScheduledTask {
  return {
    id: crypto.randomUUID(),
    revision: 1,
    name: "fixture",
    provider: "codex",
    prompt: "fixture",
    misfirePolicy: { mode: "skip" },
    schedule: { kind: "daily", timezone: "UTC", localTime: "09:00" },
    enabled: true,
    nextRunAt: "2026-09-22T09:00:00.000Z",
    createdAt: "2026-09-21T00:00:00.000Z",
    updatedAt: "2026-09-21T00:00:00.000Z",
    deletedAt: null,
  };
}
function runFixture(
  task: ScheduledTask,
  trigger: ScheduledRun["trigger"],
): ScheduledRun {
  return {
    id: crypto.randomUUID(),
    taskId: task.id,
    taskRevision: task.revision,
    snapshot: {
      name: task.name,
      provider: task.provider,
      prompt: task.prompt,
      ...(task.model ? { model: task.model } : {}),
      ...(task.effort ? { effort: task.effort } : {}),
      ...(task.fallback ? { fallback: task.fallback } : {}),
      schedule: task.schedule,
      misfirePolicy: task.misfirePolicy,
    },
    trigger,
    scheduledFor: "2026-09-21T00:00:00.000Z",
    dispatch: null,
    status: "queued",
    startedAt: null,
    finishedAt: null,
    summary: null,
    error: null,
    artifacts: [],
    outputCursor: "0",
    executionContext: { kind: "project", projectId: "fixture-project", cwd: os.tmpdir() },
    threadRef: null,
    recoverable: false,
    terminalBinding: null,
  };
}
function readSelectedCase(args: string[]): string | null {
  const index = args.indexOf("--case");
  return index >= 0 ? (args[index + 1] ?? null) : null;
}
