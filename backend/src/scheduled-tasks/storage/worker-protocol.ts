import type { ScheduledExecutionResult } from "./execution";
import type { DailyAbnormalTaskItem } from "@runweave/shared/daily-overview";
import type {
  ScheduledExecutionLease,
  ScheduledRun,
  ScheduledRunAttempt,
  ScheduledRunStatus,
  ScheduledTask,
  ScheduledTaskOutcome,
  ScheduledTaskProvider,
  ScheduledTerminalBinding,
} from "@runweave/shared/scheduled-tasks";

export interface ScheduledDailyBaselineRun {
  taskId: string;
  taskName: string;
  provider: ScheduledTaskProvider;
  runId: string;
  scheduledFor: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  latenessMs: number | null;
  status: ScheduledRunStatus;
  outcome: ScheduledTaskOutcome | null;
  summaryExcerpt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface ScheduledDailyOverviewRunsResult {
  totalEnabledTaskCount: number;
  succeededTaskCount: number;
  abnormalTasks: DailyAbnormalTaskItem[];
  baselineRuns: ScheduledDailyBaselineRun[];
}

export type ScheduledTaskWorkerCommand =
  | { id: number; op: "replay-create"; requestHash: string; key: string }
  | { id: number; op: "list-attempts"; runId: string }
  | {
      id: number;
      op: "set-run-thread";
      runId: string;
      ownerId: string;
      threadId: string;
      provider?: ScheduledTaskProvider;
      replace?: boolean;
    }
  | {
      id: number;
      op: "set-run-execution-lease";
      runId: string;
      ownerId: string;
      executionLease: ScheduledExecutionLease | null;
    }
  | {
      id: number;
      op: "adopt-restartable-runs";
      currentOwnerId: string;
    }
  | {
      id: number;
      op: "list-unconfirmed-stopped-runs";
      currentOwnerId: string;
      activeRunIds: string[];
    }
  | {
      id: number;
      op: "finish-execution";
      runId: string;
      ownerId: string;
      result: ScheduledExecutionResult;
    }
  | { id: number; op: "advance-continuations"; now: string }
  | {
      id: number;
      op: "continue-run";
      reply?: string;
      runId: string;
      revision: number;
      key: string;
      now: string;
    }
  | { id: number; op: "integrity" }
  | { id: number; op: "close" }
  | {
      id: number;
      op: "create-task";
      task: ScheduledTask;
      idempotencyKey: string;
      requestHash: string;
    }
  | { id: number; op: "get-task"; taskId: string }
  | { id: number; op: "list-tasks" }
  | {
      id: number;
      op: "update-task";
      task: ScheduledTask;
      expectedRevision: number;
    }
  | { id: number; op: "list-due-tasks"; through: string }
  | {
      id: number;
      op: "materialize-scheduled-run";
      run: ScheduledRun;
      occurrenceKey: string;
      nextRunAt: string | null;
      taskRevision: number;
      expectedNextRunAt: string;
    }
  | {
      id: number;
      op: "create-manual-run";
      run: ScheduledRun;
      idempotencyKey: string;
      requestHash: string;
    }
  | {
      id: number;
      op: "find-quick-input-run";
      quickInputId: string;
      projectId: string;
      idempotencyKey: string;
      requestHash: string;
    }
  | {
      id: number;
      op: "create-quick-input-run";
      task: ScheduledTask;
      cwd: string;
      idempotencyKey: string;
      requestHash: string;
    }
  | {
      id: number;
      op: "create-triage-run";
      task: ScheduledTask;
      idempotencyKey: string;
      requestHash: string;
    }
  | { id: number; op: "previous-finished-run"; runId: string }
  | { id: number; op: "get-run"; runId: string }
  | { id: number; op: "list-runs"; taskId: string }
  | {
      id: number;
      op: "list-quick-input-runs";
      projectId?: string;
      finishedSince?: string;
      unfinishedOnly?: boolean;
    }
  | { id: number; op: "list-recently-finished-runs"; since: string }
  | {
      id: number;
      op: "claim-next-run";
      ownerId: string;
      now: string;
      budget?: ScheduledRun["executionBudget"];
    }
  | { id: number; op: "archive-quick-input-run"; runId: string; now: string }
  | { id: number; op: "put-run"; run: ScheduledRun }
  | {
      id: number;
      op: "set-run-owner-pid";
      runId: string;
      ownerId: string;
      ownerPid: number;
    }
  | {
      id: number;
      op: "recover-interrupted-runs";
      now: string;
      currentOwnerId: string;
      preserveRestartable?: boolean;
      activeRunIds?: string[];
    }
  | { id: number; op: "request-run-stop"; runId: string; now: string }
  | {
      id: number;
      op: "append-output";
      runId: string;
      text: string;
      maxBytes: number;
    }
  | {
      id: number;
      op: "read-output";
      runId: string;
      offset: number;
      maxBytes: number;
    }
  | {
      id: number;
      op: "put-binding";
      runId: string;
      binding: ScheduledTerminalBinding;
    }
  | {
      id: number;
      op: "daily-overview-runs";
      windowSince: string;
      baselineSince: string;
    };

export type ScheduledTaskWorkerRequest =
  ScheduledTaskWorkerCommand extends infer Command
    ? Command extends { id: number }
      ? Omit<Command, "id">
      : never
    : never;

export interface ScheduledOutputChunk {
  text: string;
  nextOffset: number;
  totalBytes: number;
}

export type ScheduledTaskWorkerResult =
  | ScheduledTask
  | ScheduledTask[]
  | ScheduledRun
  | ScheduledRun[]
  | ScheduledRunAttempt[]
  | ScheduledOutputChunk
  | ScheduledDailyOverviewRunsResult
  | boolean
  | null;

export type ScheduledTaskWorkerResponse =
  | { id: number; ok: true; result: ScheduledTaskWorkerResult }
  | { id: number; ok: false; error: string };
