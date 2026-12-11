import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ScheduledRun,
  ScheduledTask,
} from "@runweave/shared/scheduled-tasks";
import { ScheduledTaskStore } from "../../../backend/src/scheduled-tasks/storage/store";

export async function verifyRestart(
  taskFixture: () => ScheduledTask,
  runFixture: (
    task: ScheduledTask,
    trigger: ScheduledRun["trigger"],
  ) => ScheduledRun,
): Promise<void> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "runweave-scheduled-"),
  );
  const databasePath = path.join(directory, "scheduled-tasks.sqlite");
  try {
    let store = await ScheduledTaskStore.create({ databasePath });
    const task = taskFixture();
    await store.createTask(task, "create-key", "create-hash");
    const run = await store.createManualRun(
      runFixture(task, "manual"),
      "run-key",
      "run-hash",
    );
    await store.claimNextRun("fixture-owner", new Date().toISOString());
    await store.setRunOwnerPid(run.id, "fixture-owner", 2_147_483_647);
    await store.dispose();
    store = await ScheduledTaskStore.create({ databasePath });
    const recovered = await store.recoverInterruptedRuns(
      new Date().toISOString(),
      "new-owner",
    );
    assert.equal(recovered[0]?.id, run.id);
    assert.equal(recovered[0]?.status, "failed");
    assert.equal(recovered[0]?.error?.code, "interrupted");

    const stoppedRun = await store.createManualRun(
      runFixture(task, "manual"),
      "stopped-run",
      "stopped-run",
    );
    const now = new Date().toISOString();
    await store.claimNextRun("new-owner", now);
    await store.setRunOwnerPid(stoppedRun.id, "new-owner", 2_147_483_647);
    await store.putBinding(stoppedRun.id, {
      terminalSessionId: "gone-session",
      panelId: "gone-panel",
      attachmentState: "failed",
      error: "provider_stop_unconfirmed",
    });
    await store.requestRunStop(stoppedRun.id, now);
    const executing = await store.recoverInterruptedRuns(now, "new-owner", false, [stoppedRun.id]);
    assert.deepEqual(executing, []);
    const settled = await store.recoverInterruptedRuns(now, "new-owner", false, []);
    assert.equal(settled[0]?.id, stoppedRun.id);
    assert.equal(settled[0]?.status, "failed");
    assert.equal(settled[0]?.error?.code, "interrupted");
    assert.ok((await store.listAttempts(stoppedRun.id))[0]?.finishedAt);

    const restartableStoppedRun = await store.createManualRun(
      runFixture(task, "manual"),
      "restartable-stopped-run",
      "restartable-stopped-run",
    );
    await store.claimNextRun("new-owner", now);
    await store.setRunOwnerPid(restartableStoppedRun.id, "new-owner", 2_147_483_647);
    await store.setRunExecutionLease(restartableStoppedRun.id, "new-owner", {
      kind: "quick-input-terminal",
      survivesRestart: true,
      terminalSessionId: "gone-qi-session",
      panelId: "gone-qi-panel",
      operationId: "op-gone-qi",
      initialTurnCount: 0,
      deadlineAt: Date.now() + 60_000,
    });
    await store.putBinding(restartableStoppedRun.id, {
      terminalSessionId: "gone-qi-session",
      panelId: "gone-qi-panel",
      attachmentState: "failed",
      error: "provider_stop_unconfirmed",
    });
    await store.requestRunStop(restartableStoppedRun.id, now);
    const restartableSettled = await store.recoverInterruptedRuns(now, "new-owner", false, []);
    assert.equal(restartableSettled[0]?.id, restartableStoppedRun.id);
    assert.equal(restartableSettled[0]?.status, "failed");
    assert.equal(restartableSettled[0]?.error?.code, "interrupted");
    assert.equal(restartableSettled[0]?.executionLease, null);

    const liveTask = { ...taskFixture(), id: crypto.randomUUID() };
    await store.createTask(
      liveTask,
      "live-create",
      "live-hash",
    );
    const liveRun = await store.createManualRun(
      runFixture(liveTask, "manual"),
      "live-run",
      "live-run-hash",
    );
    await store.claimNextRun("live-owner", new Date().toISOString());
    await store.setRunOwnerPid(liveRun.id, "live-owner", process.pid);
    const unresolved = await store.recoverInterruptedRuns(
      new Date().toISOString(),
      "new-owner",
    );
    assert.equal(
      unresolved.find((item) => item.id === liveRun.id)?.status,
      "waiting",
    );
    assert.equal(
      unresolved.find((item) => item.id === liveRun.id)?.error?.code,
      "owner_unresolved",
    );
    await store.dispose();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
