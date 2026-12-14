import { parentPort, workerData } from "node:worker_threads";
import { ScheduledTaskDatabase } from "./database";
import type {
  ScheduledTaskWorkerCommand,
  ScheduledTaskWorkerResponse,
} from "./worker-protocol";

const port = parentPort;
if (!port) throw new Error("scheduled_tasks_worker_requires_parent_port");
const database = new ScheduledTaskDatabase(
  (workerData as { databasePath: string }).databasePath,
);

function execute(command: ScheduledTaskWorkerCommand) {
  switch (command.op) {
    case "replay-create": return database.replayCreate(command.requestHash, command.key);
    case "list-attempts":
      return database.listAttempts(command.runId);
    case "set-run-thread":
      return database.setRunThread(
        command.runId,
        command.ownerId,
        command.threadId,
        command.provider || command.replace
          ? { provider: command.provider, replace: command.replace }
          : undefined,
      );
    case "set-run-execution-lease":
      return database.setRunExecutionLease(
        command.runId,
        command.ownerId,
        command.executionLease,
      );
    case "adopt-restartable-runs":
      return database.adoptRestartableRuns(command.currentOwnerId);
    case "list-unconfirmed-stopped-runs":
      return database.listUnconfirmedStoppedRuns(
        command.currentOwnerId,
        command.activeRunIds,
      );
    case "finish-execution":
      return database.finishExecution(
        command.runId,
        command.ownerId,
        command.result,
      );
    case "advance-continuations":
      return database.advanceContinuations(command.now);
    case "continue-run":
      return database.continueRun(
        command.runId,
        command.revision,
        command.key,
        command.now,
        command.reply,
      );
    case "integrity":
      return database.integrity();
    case "close":
      database.close();
      return true;
    case "create-task":
      return database.createTask(
        command.task,
        command.idempotencyKey,
        command.requestHash,
      );
    case "get-task":
      return database.getTask(command.taskId);
    case "list-tasks":
      return database.listTasks();
    case "update-task":
      return database.updateTask(
        command.task,
        command.expectedRevision,
      );
    case "list-due-tasks":
      return database.listDueTasks(command.through);
    case "materialize-scheduled-run":
      return database.materializeScheduledRun(
        command.run,
        command.occurrenceKey,
        command.nextRunAt,
        command.taskRevision,
        command.expectedNextRunAt,
      );
    case "create-manual-run":
      return database.createManualRun(
        command.run,
        command.idempotencyKey,
        command.requestHash,
      );
    case "find-quick-input-run":
      return database.findQuickInputRun(
        command.quickInputId,
        command.projectId,
        command.idempotencyKey,
        command.requestHash,
      );
    case "create-quick-input-run":
      return database.createQuickInputRun(
        command.task,
        command.cwd,
        command.idempotencyKey,
        command.requestHash,
      );
    case "create-triage-run":
      return database.createRuntimeStatusTriageRun(
        command.task,
        command.idempotencyKey,
        command.requestHash,
      );
    case "previous-finished-run":
      return database.previousFinishedRun(command.runId);
    case "get-run":
      return database.getRun(command.runId);
    case "list-runs":
      return database.listRuns(command.taskId);
    case "list-quick-input-runs":
      return database.listQuickInputRuns(
        command.projectId,
        command.finishedSince,
        command.unfinishedOnly,
      );
    case "list-recently-finished-runs":
      return database.listRecentlyFinishedRuns(command.since);
    case "claim-next-run":
      return database.claimNextRun(
        command.ownerId,
        command.now,
        command.budget,
      );
    case "archive-quick-input-run":
      return database.archiveQuickInputRun(command.runId, command.now);
    case "put-run":
      return database.putRun(command.run);
    case "set-run-owner-pid":
      return database.setRunOwnerPid(
        command.runId,
        command.ownerId,
        command.ownerPid,
      );
    case "recover-interrupted-runs":
      return database.recoverInterruptedRuns(
        command.now,
        command.currentOwnerId,
        command.preserveRestartable,
        command.activeRunIds,
      );
    case "request-run-stop":
      return database.requestRunStop(command.runId, command.now);
    case "append-output":
      return database.appendOutput(
        command.runId,
        command.text,
        command.maxBytes,
      );
    case "read-output":
      return database.readOutput(
        command.runId,
        command.offset,
        command.maxBytes,
      );
    case "put-binding":
      return database.putBinding(command.runId, command.binding);
    case "daily-overview-runs":
      return database.dailyOverviewRuns(
        command.windowSince,
        command.baselineSince,
      );
  }
}

port.on("message", (command: ScheduledTaskWorkerCommand) => {
  let response: ScheduledTaskWorkerResponse;
  try {
    response = { id: command.id, ok: true, result: execute(command) };
  } catch (error) {
    response = {
      id: command.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  port.postMessage(response);
  if (command.op === "close") port.close();
});
