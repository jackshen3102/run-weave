import { deepEqual, equal } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderProcessError } from "../../../backend/src/evolution/providers/output.ts";
import { TaskSupervisionClassifier } from "../../../backend/src/task-supervision/classifier.ts";
import { supervisionLogger } from "../../../backend/src/task-supervision/diagnostics.ts";
import { processSupervisionReply } from "../../../backend/src/task-supervision/reply-processing.ts";
import { beginTerminalInput, hasPendingTerminalInput, terminalInputAdmission } from "../../../backend/src/terminal/runtime/input-admission.ts";
import { emptyConfiguration, initializeConfiguration } from "../../../packages/config-node/src/index.ts";
import type { TaskWatch } from "../../../packages/shared/src/task-supervision.ts";
import type { SupervisionConversationResponse } from "../../../packages/shared/src/terminal/conversation.ts";

const fingerprint = "qw-ev:43974f1990e7f970";
const incident = "task-supervision.reply.failed";
const timestamp = "2026-01-01T00:00:00.000Z";
const target = { terminalSessionId: "terminal", panelId: "panel", threadId: "thread", executorGeneration: "executor" };
const task = { id: "request", role: "user", text: "What is two plus two?" } as const;
const reply = { id: "reply", role: "assistant", text: "Four.", rawTurnId: "turn", phase: "final" } as const;
const event = {
  ...target, kind: "reply", eventId: "completion", source: "app-server", summary: null,
  turnId: reply.rawTurnId, createdAt: timestamp,
} as const;
const conversation: SupervisionConversationResponse = {
  threadId: target.threadId, provider: "codex", readAt: timestamp, availability: "available",
  partial: false, indexing: false, turns: [{ id: reply.rawTurnId, messages: [task, reply] }],
};
const criterion = "Report the sum.";
const goal = { objective: task.text, completionCriteria: criterion, constraints: "" };
const alignment = {
  reason: "The answer was reported.",
  sourceMessageIds: [reply.id],
  coverage: "complete",
  criteria: [{
    text: criterion, required: true, minimumEvidence: "self_report", state: "verified",
    sourceMessageIds: [reply.id], evidenceIds: ["msg:reply"], note: "Answer given.",
  }],
  needsClarification: false, clarificationKind: "none", clarificationQuestions: [],
  externalBlocker: false, blockingMissingEvidence: [], advisoryNotes: [], backgroundWait: null,
  progress: null,
  guidance: { remainingWork: "", nextAction: "", authorizationMessageIds: [], blocker: "", requiredUserAction: "" },
};

type Operations = Parameters<typeof processSupervisionReply>[0];
type Failure = { stage: unknown; code: unknown };

async function processFixture(
  root: string,
  failures: Failure[],
  options: { needsGoal?: boolean; errors: string[]; cancel?: boolean; editOnCall?: number },
) {
  const watch: TaskWatch = {
    watchId: "watch", enabled: true, enabledAt: timestamp, target, taskStartMessageId: task.id,
    lastUserMessageId: task.id, task, goal: goal.objective, plans: [], status: "watching",
    outcome: null, revision: 1, contextRevision: 1, continuationLimit: 3, continuationCount: 0,
    createdAt: timestamp, updatedAt: timestamp, decisions: [], pendingReply: event,
    ...(options.needsGoal ? { goalState: "checking" } : {
      goalState: "ready", goalCheckedMessageId: task.id,
      goalDefinition: {
        ...goal, revisionId: "goal", version: 1, threadId: target.threadId, origin: "conversation",
        createdAt: timestamp, sourceMessageIds: [task.id], plans: [],
      },
    }),
  };
  const session = { id: target.terminalSessionId } as NonNullable<ReturnType<Operations["manager"]["getSession"]>>;
  const controller = new AbortController();
  const invocations: string[] = [];
  const archivedReplies: string[] = [];
  const classifier = new TaskSupervisionClassifier(root, {
    provider: "codex",
    async run(request) {
      const isGoal = request.prompt.includes("目标整理器");
      invocations.push(isGoal ? "goal" : "classify");
      equal(request.maxWallTimeMs, 90_000);
      if (invocations.length === options.editOnCall) {
        const finish = beginTerminalInput(session);
        finish();
      }
      const code = options.errors[invocations.length - 1];
      if (code) {
        if (options.cancel) controller.abort();
        throw new ProviderProcessError(code, "");
      }
      return {
        provider: "codex", durationMs: 1, events: [],
        output: isGoal
          ? { ...goal, action: "update", sourceMessageIds: [task.id], reason: "The task is clear.", plans: [], contract: null }
          : alignment,
      };
    },
  });
  failures.length = 0;
  const result = await processSupervisionReply({
    readContext: async () => conversation,
    transaction: async (operation) => operation(),
    find: () => watch, current: () => true, resolve: () => ({ root }),
    manager: { getSession: () => session, getPanel: () => undefined } as unknown as Operations["manager"],
    classifier, store: { processed: () => false, goalDetail: () => null, summary: () => undefined },
    modelOptions: () => ({ timeoutMs: 90_000 }),
    archive: (change) => {
      if ("decision" in change && "input" in change.decision) {
        archivedReplies.push(change.decision.input.currentReply.id);
      }
    },
    continuationOperations: () => { throw new Error("An answered question must not request continuation."); },
  }, watch.watchId, target, event, controller, terminalInputAdmission(session).inputWriteRevision);
  deepEqual(result, { action: "allow-stop" });
  if (options.editOnCall) equal(hasPendingTerminalInput(session, null), true);
  return { watch, invocations, archivedReplies };
}

const directory = await mkdtemp(join(tmpdir(), "supervision-repro-"));
const failures: Failure[] = [];
const originalWarn = supervisionLogger.warn;
supervisionLogger.warn = (name, fields) => {
  if (name === incident) {
    failures.push({ stage: fields?.stage, code: (fields?.error as Error)?.message });
  }
};
try {
  const context = { kind: "dev" as const, instanceId: "supervision-repro", configRoot: directory };
  await writeFile(join(directory, "settings.yaml"), JSON.stringify(emptyConfiguration(context)), { mode: 0o600 });
  initializeConfiguration(context);

  // A terminal edit invalidates the in-flight reply without canceling the provider.
  const stale = await processFixture(directory, failures, { errors: ["provider_timeout"], editOnCall: 1 });
  deepEqual(stale.invocations, ["classify"]);
  deepEqual(stale.archivedReplies, []);
  if (failures.length > 0) {
    deepEqual(failures, [{ stage: "classify", code: "provider_timeout" }]);
    equal(stale.watch.status, "error");
    equal(stale.watch.error, "provider_timeout");
    console.log(`REPRO_FAILED:${fingerprint}:TASK_SUPERVISION_REPLY_FAILED`);
    process.exitCode = 42;
  } else {
    equal(stale.watch.status, "watching");
    equal(stale.watch.error, undefined);
    equal(stale.watch.pendingReply, undefined);
    equal(stale.watch.lastFinalMessageId, undefined);

    // An edit during the retry invalidates either outcome of goal resolution.
    for (const errors of [["provider_timeout"], ["provider_timeout", "provider_timeout"]]) {
      const staleGoal = await processFixture(directory, failures, { needsGoal: true, errors, editOnCall: 2 });
      deepEqual(staleGoal.invocations, ["goal", "goal"]);
      deepEqual(staleGoal.archivedReplies, []);
      equal(staleGoal.watch.status, "watching");
      equal(staleGoal.watch.goalState, "checking");
      equal(staleGoal.watch.goalDefinition, undefined);
      equal(staleGoal.watch.pendingReply, undefined);
      deepEqual(failures, []);
    }

    const recovered = await processFixture(directory, failures, { errors: ["provider_timeout"] });
    deepEqual(failures, []);
    deepEqual(recovered.invocations, ["classify", "classify"]);
    deepEqual(recovered.archivedReplies, [reply.id]);
    equal(recovered.watch.verdictStatus, "succeeded");
    equal(recovered.watch.lastFinalMessageId, `${target.threadId}:${reply.id}`);
    equal(recovered.watch.pendingReply, undefined);

    const goalRecovery = await processFixture(directory, failures, { needsGoal: true, errors: ["provider_timeout"] });
    deepEqual(goalRecovery.invocations, ["goal", "goal", "classify"]);
    deepEqual(goalRecovery.archivedReplies, [reply.id]);
    equal(goalRecovery.watch.verdictStatus, "succeeded");
    deepEqual(failures, []);

    const exhausted = await processFixture(directory, failures, {
      needsGoal: true, errors: ["provider_timeout", "", "provider_timeout"],
    });
    deepEqual(exhausted.invocations, ["goal", "goal", "classify"]);
    equal(exhausted.watch.status, "error");
    deepEqual(exhausted.archivedReplies, []);
    deepEqual(failures, [{ stage: "classify", code: "provider_timeout" }]);

    const permanent = await processFixture(directory, failures, { errors: ["provider_output_schema_rejected"] });
    deepEqual(permanent.invocations, ["classify"]);
    equal(permanent.watch.status, "error");
    deepEqual(failures, [{ stage: "classify", code: "provider_output_schema_rejected" }]);

    const canceled = await processFixture(directory, failures, { errors: ["provider_timeout"], cancel: true });
    deepEqual(canceled.invocations, ["classify"]);
    deepEqual(canceled.archivedReplies, []);
    deepEqual(failures, []);
    console.log(`REPRO_PASSED:${fingerprint}`);
  }
} finally {
  supervisionLogger.warn = originalWarn;
  await rm(directory, { recursive: true, force: true });
}
