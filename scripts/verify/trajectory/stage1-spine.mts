import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { Express } from "express";
import type {
  AtifTrajectoryExport,
  TrajectoryDigest,
  TrajectorySpan,
  TrajectoryTree,
} from "@runweave/shared/trajectory";
import type { TaskWatch } from "@runweave/shared/task-supervision";
import type { TerminalConversationResponse } from "@runweave/shared/terminal/conversation";
import type { CodeReviewRun } from "@runweave/shared/terminal/code-review";
import type { TerminalTask } from "@runweave/shared/terminal/task";
import { ActivityQueryService } from "../../../backend/src/activity/database/service";
import { ActivityEventFactory } from "../../../backend/src/activity/recording/event-factory";
import { ActivityRecorder } from "../../../backend/src/activity/recording/recorder";
import { parseActivityEvents } from "../../../backend/src/activity/recording/registry";
import { ActivityStore } from "../../../backend/src/activity/recording/store";
import { createActivityRouter } from "../../../backend/src/routes/activity/index";
import { createInternalTerminalAgentHookRouter, resolveActivityActorAgent } from "../../../backend/src/routes/terminal/state";
import { createTrajectoryRouter } from "../../../backend/src/routes/trajectory";
import {
  buildSupervisionInput,
  INPUT_BUDGET_BYTES,
  PROCESS_EVIDENCE_BUDGET_BYTES,
} from "../../../backend/src/task-supervision/context";
import { handoffSnapshot } from "../../../backend/src/terminal/application/handoff-budgeter";
import { TerminalSessionManager } from "../../../backend/src/terminal/manager/manager";
import { TerminalEventService } from "../../../backend/src/terminal/state/terminal-event-service";
import { TerminalStateService } from "../../../backend/src/terminal/state/terminal-state-service";
import { TerminalStateStore } from "../../../backend/src/terminal/state/terminal-state-store";
import { LowDbTerminalSessionStore } from "../../../backend/src/terminal/store/lowdb-store";
import {
  buildTrajectoryDigest,
  deriveTerminalBrowserGroupId,
  exportTrajectoryAsAtif,
  formatTrajectoryDigestMarkdown,
  TrajectoryService,
} from "../../../backend/src/trajectory";

const require = createRequire(import.meta.url);
const requireFromBackend = createRequire(
  new URL("../../../backend/package.json", import.meta.url),
);
const express = requireFromBackend("express") as typeof import("express");
const hookPayload = require("../../../packages/agent-bridge/hooks/runweave-hook-payload.cjs") as {
  extractToolHook: (payload: Record<string, unknown>) => {
    toolUseId: string | null;
    toolName: string | null;
    toolStepIndex?: number;
    toolExecution?: { exitCode?: number; isError?: boolean };
  };
  readAgyLatestUserInputStepIndex: (payload: Record<string, unknown>) => number | undefined;
  toAgentHookStateEvent: (normalizedEvent: string) => string | null;
  normalizeEventName: (raw: string) => string;
  readTrajectoryContext: (env?: Record<string, string | undefined>) => {
    trajectoryId: string | null;
    parentSpanId: string | null;
  };
};

async function listenExpress(app: Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind ephemeral port");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function main() {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "runweave-traj-stage1-"));
  const activityHome = path.join(tempDir, "activity");
  const databasePath = path.join(activityHome, "activity.sqlite");
  const sessionStorePath = path.join(tempDir, "terminal-sessions.json");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RUNWEAVE_ACTIVITY_TEST_MODE: "true",
    RUNWEAVE_ACTIVITY_HOME: activityHome,
  };

  let activityStore: ActivityStore | null = null;
  let activityRecorder: ActivityRecorder | null = null;
  let terminalManager: TerminalSessionManager | null = null;
  let closeServer: (() => Promise<void>) | null = null;

  try {
    // 1. Verify hook payload extraction rules (PostToolUseFailure, camelCase, no text guessing).
    assert.equal(
      hookPayload.toAgentHookStateEvent(hookPayload.normalizeEventName("PostToolUseFailure")),
      "ToolCompleted",
    );
    const failureHook = hookPayload.extractToolHook({
      hook_event_name: "PostToolUseFailure",
      tool_use_id: "tu-fail-1",
      tool_name: "Bash",
      tool_response: "command failed",
    });
    assert.deepEqual(failureHook.toolExecution, { isError: true });

    // Real AGY transcript-based tool outcome & USER_INPUT step_index extraction
    const agyStage1TranscriptPath = path.join(tempDir, "agy-stage1-transcript.jsonl");
    await writeFile(
      agyStage1TranscriptPath,
      [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nVerify\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", content: "Created At: 2026-12-07T17:00:00+08:00\nCompleted At: 2026-12-07T17:00:01+08:00\nShowing lines 1-5 of 5" }),
        JSON.stringify({ step_index: 4, source: "MODEL", type: "GENERIC", status: "DONE", content: "Created At: 2026-12-07T17:00:02+08:00\nCompleted At: 2026-12-07T17:00:03+08:00\nCommand exited with code 2.\n\nCommand output:\nfailed" }),
        JSON.stringify({ step_index: 5, source: "MODEL", type: "GENERIC", status: "ERROR", error: "file does not exist", content: "Created At: 2026-12-07T17:00:04+08:00\nEncountered error in step execution: file does not exist" }),
      ].join("\n") + "\n",
      "utf8",
    );
    const agyReadOk = hookPayload.extractToolHook({
      hookEventName: "PostToolUse",
      toolCall: { id: "tu-agy-read-ok", name: "read_file" },
      stepIdx: 3,
      transcriptPath: agyStage1TranscriptPath,
    });
    assert.deepEqual(agyReadOk.toolExecution, { isError: false });

    const agyCmdFail = hookPayload.extractToolHook({
      hookEventName: "PostToolUse",
      toolCall: { id: "tu-agy-cmd-fail", name: "run_command" },
      stepIdx: 4,
      transcriptPath: agyStage1TranscriptPath,
    });
    assert.deepEqual(agyCmdFail.toolExecution, { exitCode: 2, isError: true });

    const agyReadErr = hookPayload.extractToolHook({
      hookEventName: "PostToolUse",
      toolCall: { id: "tu-agy-read-err", name: "read_file" },
      stepIdx: 5,
      transcriptPath: agyStage1TranscriptPath,
    });
    assert.deepEqual(agyReadErr.toolExecution, { isError: true });

    assert.equal(
      hookPayload.readAgyLatestUserInputStepIndex({ transcriptPath: agyStage1TranscriptPath }),
      0,
    );

    const claudeInterruptedFalse = hookPayload.extractToolHook({
      hook_event_name: "PostToolUse",
      tool_use_id: "tu-claude-ok",
      tool_name: "Bash",
      tool_response: { stdout: "done", interrupted: false },
    });
    assert.deepEqual(claudeInterruptedFalse.toolExecution, { isError: false });

    const untrustedTextOnly = hookPayload.extractToolHook({
      hook_event_name: "PostToolUse",
      tool_use_id: "tu-text-only",
      tool_name: "Read",
      tool_response: "Error: fatal exception in sample text (NOT a tool failure)",
    });
    assert.equal(
      untrustedTextOnly.toolExecution,
      undefined,
      "Untrusted text output must never be guessed as tool failure",
    );

    const trajCtx = hookPayload.readTrajectoryContext({
      RUNWEAVE_TRAJECTORY_ID: "traj_env_123",
      RUNWEAVE_PARENT_SPAN_ID: "span_env_456",
    });
    assert.deepEqual(trajCtx, {
      trajectoryId: "traj_env_123",
      parentSpanId: "span_env_456",
    });

    // 2. Verify resolveActivityActorAgent & ActivityStore persistence for claude / agy / pi.
    assert.equal(resolveActivityActorAgent("claude"), "claude");
    assert.equal(resolveActivityActorAgent("agy"), "agy");
    assert.equal(resolveActivityActorAgent("pi"), "pi");
    assert.equal(resolveActivityActorAgent("codex"), "codex");
    assert.equal(resolveActivityActorAgent("traex"), "trae");

    activityStore = await ActivityStore.create({ databasePath, env });
    const eventFactory = new ActivityEventFactory({
      producerName: "stage1-verify",
      producerVersion: "1.0.0",
      producerInstanceId: "stage1-verify:1",
      runtimeChannel: "dev",
      runtimeSurface: "backend",
    });
    const pendingActivityWrites: Promise<unknown>[] = [];
    activityRecorder = new ActivityRecorder(activityStore);
    const originalRecordBatch = activityRecorder.recordBatch.bind(activityRecorder);
    activityRecorder.recordBatch = (events) => {
      const work = originalRecordBatch(events);
      pendingActivityWrites.push(work);
      return work;
    };
    const flushActivity = () => Promise.all(pendingActivityWrites);
    const activityQueryService = new ActivityQueryService(activityStore);

    // Validate registry schema accepts agy & pi directly.
    const parsedDirect = parseActivityEvents(
      {
        events: [
          eventFactory.create({
            eventName: "agent.tool.completed",
            actorType: "agent",
            actorAgent: "agy",
            scope: { terminalSessionId: "schema-check" },
            result: { status: "succeeded", code: "exit_code:0" },
          }),
          eventFactory.create({
            eventName: "agent.tool.completed",
            actorType: "agent",
            actorAgent: "pi",
            scope: { terminalSessionId: "schema-check" },
            result: { status: "failed", code: "exit_code:1" },
          }),
        ],
      },
      "internal",
    );
    assert.equal(parsedDirect.length, 2);

    const sessionStore = new LowDbTerminalSessionStore(sessionStorePath);
    terminalManager = new TerminalSessionManager(sessionStore);
    await terminalManager.initialize();
    const project = await terminalManager.createProject("Stage1 Test Project", tempDir);

    const rootSession = await terminalManager.createSession({
      projectId: project.id,
      command: "claude",
      args: [],
      cwd: tempDir,
    });
    assert.ok(
      rootSession.trajectoryId?.startsWith("traj_"),
      "New root terminal must auto-generate traj_<uuid>",
    );
    const trajectoryId = rootSession.trajectoryId!;

    // Simulate child terminals sharing trajectoryId (subtask, reviewer, handoff).
    const subtaskSpanId = `span_${crypto.randomUUID()}`;
    const subtaskSession = await terminalManager.createSession({
      projectId: project.id,
      command: "pi",
      args: [],
      cwd: tempDir,
      trajectoryId,
      parentTrajectorySpanId: subtaskSpanId,
      source: {
        type: "terminal",
        terminalSessionId: rootSession.id,
        relation: "task",
      },
    });

    const reviewSpanId = `span_${crypto.randomUUID()}`;
    const reviewerSession = await terminalManager.createSession({
      projectId: project.id,
      command: "agy",
      args: [],
      cwd: tempDir,
      trajectoryId,
      parentTrajectorySpanId: reviewSpanId,
      source: {
        type: "terminal",
        terminalSessionId: rootSession.id,
        relation: "code-review",
      },
    });

    const handoffSpanId = `span_${crypto.randomUUID()}`;
    const handoffSession = await terminalManager.createSession({
      projectId: project.id,
      command: "/bin/zsh",
      args: [],
      cwd: tempDir,
      trajectoryId,
      parentTrajectorySpanId: handoffSpanId,
      source: {
        type: "terminal",
        terminalSessionId: rootSession.id,
        relation: "context-handoff",
      },
    });

    // Simulate legacy pre-trajectoryId sessions (no trajectoryId on either).
    const legacyParent = await terminalManager.createSession({
      projectId: project.id,
      command: "/bin/zsh",
      args: [],
      cwd: tempDir,
    });
    delete legacyParent.trajectoryId;
    const legacyChild = await terminalManager.createSession({
      projectId: project.id,
      command: "/bin/zsh",
      args: [],
      cwd: tempDir,
      source: {
        type: "terminal",
        terminalSessionId: legacyParent.id,
        relation: "task",
      },
    });
    delete legacyChild.trajectoryId;

    const eventService = new TerminalEventService();
    const stateService = new TerminalStateService(new TerminalStateStore(), eventService);

    // Mount Hook router & Trajectory router on an Express app.
    const hookToken = "verify-stage1-token";
    const app = express();
    app.use(express.json({ limit: "2mb" }));
    app.use(
      "/internal/terminal/agent-hook",
      createInternalTerminalAgentHookRouter({
        terminalSessionManager: terminalManager,
        terminalStateService: stateService,
        hookToken,
        activity: { recorder: activityRecorder, eventFactory },
      }),
    );

    const mockTasks: TerminalTask[] = [
      {
        taskId: "subtask-build-fix",
        projectId: project.id,
        cwd: tempDir,
        goal: "Fix trajectory serializer edge case",
        sourceTerminalSessionId: rootSession.id,
        trajectoryId,
        parentSpanId: subtaskSpanId,
        terminalSessionId: subtaskSession.id,
        panelId: null,
        provider: "codex",
        threadId: "thread-sub-1",
        launchOperationId: null,
        phase: "ready",
        control: "supervisor",
        controlReason: "created",
        revision: 1,
        createdAt: new Date(Date.now() - 12_000).toISOString(),
        updatedAt: new Date(Date.now() - 4_000).toISOString(),
        dispatches: [
          {
            dispatchId: "disp-1",
            text: "Fix serializer",
            wireText: "Fix serializer",
            delivery: "when_idle",
            status: "received",
            sentAt: new Date(Date.now() - 11_000).toISOString(),
            turnId: "turn-1",
            turnStatus: "completed",
            sourceDelivery: {
              state: "delivered",
              receipt: {
                outcome: "completed",
                git: { branch: "main", headCommit: "abc123", workspaceDirtyFilesCount: 1 },
                actions: {
                  editedFiles: ["backend/src/trajectory/digest.ts"],
                  commands: [
                    { command: "pnpm --filter @runweave/backend typecheck", exitCode: 0 },
                  ],
                },
                needsDecision: false,
                finalSummary: "Fixed serializer and passed backend typecheck",
                receiptPath: "/tmp/receipt.json",
                completedAt: new Date(Date.now() - 4_000).toISOString(),
              },
            },
          },
        ],
        reviews: [],
      },
      {
        taskId: "legacy-subtask",
        projectId: project.id,
        cwd: tempDir,
        goal: "Legacy subtask without trajectoryId",
        sourceTerminalSessionId: legacyParent.id,
        terminalSessionId: legacyChild.id,
        panelId: null,
        provider: "codex",
        threadId: null,
        launchOperationId: null,
        phase: "ready",
        control: "supervisor",
        controlReason: "created",
        revision: 1,
        createdAt: new Date(Date.now() - 8_000).toISOString(),
        updatedAt: new Date(Date.now() - 2_000).toISOString(),
        dispatches: [],
        reviews: [],
      },
    ];

    const mockReviews: Array<{
      sourceTerminalId: string;
      trajectoryId?: string;
      parentSpanId?: string;
      run: CodeReviewRun;
    }> = [
      {
        sourceTerminalId: rootSession.id,
        trajectoryId,
        parentSpanId: reviewSpanId,
        run: {
          kind: "code",
          reviewId: "11111111-1111-4111-8111-111111111111",
          trajectoryId,
          parentSpanId: reviewSpanId,
          caseId: "11111111-1111-4111-8111-111111111111",
          caseStatus: "open",
          round: 1,
          requestId: "req-1",
          projectId: project.id,
          phase: "blocked",
          createdAt: new Date(Date.now() - 5_000).toISOString(),
          updatedAt: new Date(Date.now() - 1_000).toISOString(),
          reviewerTerminalId: reviewerSession.id,
          reviewerPanelId: null,
          reviewerProvider: "agy",
          reportId: null,
          stale: false,
          delivery: "pending",
          error: { code: "review_incomplete", message: "Missing redaction check for PEM key" },
          deliveryError: null,
          summary: "Found 1 P1 redaction gap",
          findingCount: 1,
        },
      },
    ];

    const mockWatches: TaskWatch[] = [
      {
        watchId: "watch-1",
        target: {
          terminalSessionId: rootSession.id,
          panelId: "default",
          threadId: "thread-root-1",
        },
        taskStartMessageId: "msg-1",
        goal: "Ship Stage 1 trajectory tracing",
        status: "watching",
        enabled: true,
        enabledAt: new Date(Date.now() - 15_000).toISOString(),
        createdAt: new Date(Date.now() - 15_000).toISOString(),
        updatedAt: new Date(Date.now() - 1_000).toISOString(),
        revision: 2,
        contextRevision: 1,
        continuationCount: 1,
        maxContinuations: 3,
        verdictStatus: "partial",
        loopAction: "continue",
        plans: [],
      } as TaskWatch,
    ];

    const trajectoryService = new TrajectoryService({
      terminalSessionManager: terminalManager,
      activityQueryService,
      terminalTaskService: { list: () => mockTasks },
      codeReviewService: { listRunsSnapshot: () => mockReviews },
      taskSupervisionService: { listWatchesSnapshot: () => mockWatches },
      experienceService: {
        listLookups: async () => [
          {
            repositoryId: "repo-stage1",
            namespace: "default",
            query: "trajectory redaction",
            at: new Date(Date.now() - 6_000).toISOString(),
            matches: [{ id: "exp-redaction-01", revision: "rev-1" }],
            excluded: [],
            terminalSessionId: rootSession.id,
            trajectoryId,
          },
        ],
      },
    });

    app.use("/api/trajectory", createTrajectoryRouter(trajectoryService));
    app.use(
      "/api/activity",
      createActivityRouter({
        queryService: activityQueryService,
        store: activityStore,
        authService: {
          verifyAccessToken: () => ({ sub: "stage1-verify" }),
        } as unknown as import("../../../backend/src/auth/service").AuthService,
        backendInstanceId: "stage1-verify",
        terminalSessionManager: terminalManager,
      }),
    );
    const server = await listenExpress(app);
    closeServer = server.close;

    const postHook = async (body: Record<string, unknown>) => {
      const res = await fetch(`${server.baseUrl}/internal/terminal/agent-hook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Runweave-Hook-Token": hookToken,
        },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 202, `Hook failed: ${await res.text()}`);
    };

    // Simulate recent client terminal input operationId -> UserPromptSubmit should capture it!
    rootSession.lastInputOperation = {
      operationId: "op-user-input-42",
      recordedAt: Date.now(),
    };
    const claudeInstanceId = "claude-inst-1";
    const claudeStartedAt = Date.now() - 20_000;
    await postHook({
      terminalSessionId: rootSession.id,
      projectId: project.id,
      agent: "claude",
      hookEvent: "UserPromptSubmit",
      threadId: "thread-root-1",
      query: "Please fix trajectory tracing",
      trajectoryId,
      claude: {
        version: 1,
        instanceId: claudeInstanceId,
        startedAt: claudeStartedAt,
        observedAt: Date.now() - 500,
        event: "userpromptsubmit",
        eventId: crypto.randomUUID(),
        sessionId: "thread-root-1",
      },
    });

    // Claude tool failure (PostToolUseFailure -> isError: true)
    await postHook({
      terminalSessionId: rootSession.id,
      projectId: project.id,
      agent: "claude",
      hookEvent: "ToolCompleted",
      rawHookEvent: "PostToolUseFailure",
      threadId: "thread-root-1",
      toolUseId: "tool-claude-fail",
      toolName: "Bash",
      toolExecution: { isError: true, exitCode: 1 },
      trajectoryId,
      claude: {
        version: 1,
        instanceId: claudeInstanceId,
        startedAt: claudeStartedAt,
        observedAt: Date.now(),
        event: "posttoolusefailure",
        eventId: crypto.randomUUID(),
        sessionId: "thread-root-1",
      },
    });

    // AGY tool success (authoritative DONE transcript outcome -> isError: false) on reviewer terminal
    const agyInstanceId = "agy-inst-1";
    await postHook({
      terminalSessionId: reviewerSession.id,
      projectId: project.id,
      agent: "agy",
      hookEvent: "ToolCompleted",
      rawHookEvent: "PostToolUse",
      threadId: "thread-agy-1",
      toolUseId: "tool-agy-ok",
      toolName: "read_file",
      toolStepIndex: 3,
      toolExecution: agyReadOk.toolExecution,
      trajectoryId,
      parentSpanId: reviewSpanId,
      agy: {
        version: 1,
        instanceId: agyInstanceId,
        startedAt: claudeStartedAt,
        observedAt: Date.now(),
        event: "posttooluse",
        eventId: crypto.randomUUID(),
        conversationId: "thread-agy-1",
      },
    });

    // Pi tool with untrusted error-looking text and NO toolExecution -> result must remain undefined!
    await postHook({
      terminalSessionId: subtaskSession.id,
      projectId: project.id,
      agent: "pi",
      hookEvent: "ToolCompleted",
      rawHookEvent: "PostToolUse",
      threadId: "thread-pi-1",
      toolUseId: "tool-pi-text",
      toolName: "Read",
      toolResult: "Error: this text must NOT be guessed as failed",
      trajectoryId,
      parentSpanId: subtaskSpanId,
      pi: {
        version: 1,
        sessionId: "thread-pi-1",
        sessionFile: null,
        instanceId: "pi-inst-1",
        startedAt: new Date(claudeStartedAt).toISOString(),
        sequence: 1,
        runId: null,
        leafId: null,
        event: "tool_end",
        outcome: null,
      },
    });

    await flushActivity();

    // Assert facts in SQLite!
    const rootFacts = (await activityQueryService.facts({ terminalSessionId: rootSession.id, limit: 50 })).facts;
    const promptFact = rootFacts.find((f) => f.eventName === "user.query.submit_requested");
    assert.ok(promptFact, "Expected user.query.submit_requested fact");
    assert.equal(promptFact.actor.agent, "claude");
    assert.equal(promptFact.scope.operationId, "op-user-input-42");
    assert.equal(promptFact.correlationId, trajectoryId);

    const claudeFailFact = rootFacts.find((f) => f.scope.operationId === "tool-claude-fail");
    assert.ok(claudeFailFact, "Expected claude failed tool fact");
    assert.equal(claudeFailFact.actor.agent, "claude");
    assert.equal(claudeFailFact.result?.status, "failed");
    assert.equal(claudeFailFact.result?.code, "exit_code:1");

    const agyFacts = (await activityQueryService.facts({ terminalSessionId: reviewerSession.id, limit: 50 })).facts;
    const agyOkFact = agyFacts.find((f) => f.scope.operationId === "tool-agy-ok");
    assert.ok(agyOkFact, "Expected agy tool fact");
    assert.equal(agyOkFact.actor.agent, "agy");
    assert.equal(agyOkFact.result?.status, "succeeded");
    assert.equal(agyOkFact.correlationId, trajectoryId);
    assert.equal(agyOkFact.parentEventId, reviewSpanId);

    const piFacts = (await activityQueryService.facts({ terminalSessionId: subtaskSession.id, limit: 50 })).facts;
    const piTextFact = piFacts.find((f) => f.scope.operationId === "tool-pi-text");
    assert.ok(piTextFact, "Expected pi tool fact");
    assert.equal(piTextFact.actor.agent, "pi");
    assert.equal(
      piTextFact.result,
      undefined,
      "Plain-text error output without structured toolExecution must stay NULL/undefined",
    );

    // 3. Verify HTTP endpoints: tree, digest, export, 400/404 handling.
    const treeRes = await fetch(
      `${server.baseUrl}/api/trajectory/by-terminal/${encodeURIComponent(rootSession.id)}`,
    );
    assert.equal(treeRes.status, 200);
    const tree = (await treeRes.json()) as TrajectoryTree;
    assert.equal(tree.trajectoryId, trajectoryId);
    assert.equal(tree.rootTerminalSessionId, rootSession.id);
    assert.ok(tree.spans.some((s) => s.kind === "root_terminal"));
    assert.ok(tree.spans.some((s) => s.kind === "subtask"));
    assert.ok(tree.spans.some((s) => s.kind === "code_review"));
    assert.ok(tree.spans.some((s) => s.kind === "handoff" && s.terminalSessionId === handoffSession.id));
    assert.ok(tree.spans.some((s) => s.kind === "supervision"));
    assert.ok(tree.spans.some((s) => s.kind === "experience_inject"));
    assert.equal(tree.sourceStatus.activity, "available");

    // Child terminal lookup should resolve to the exact same root trajectory tree!
    const childTreeRes = await fetch(
      `${server.baseUrl}/api/trajectory/by-terminal/${encodeURIComponent(subtaskSession.id)}`,
    );
    assert.equal(childTreeRes.status, 200);
    const childTree = (await childTreeRes.json()) as TrajectoryTree;
    assert.equal(childTree.trajectoryId, trajectoryId);
    assert.equal(childTree.rootTerminalSessionId, rootSession.id);

    // Digest HTTP endpoint
    const digestRes = await fetch(
      `${server.baseUrl}/api/trajectory/${encodeURIComponent(trajectoryId)}/digest`,
    );
    assert.equal(digestRes.status, 200);
    const digest = (await digestRes.json()) as TrajectoryDigest;
    assert.ok(digest.byteLength <= 4096);
    assert.equal(digest.byteLength, Buffer.byteLength(JSON.stringify(digest), "utf8"));
    assert.ok(digest.subtasks.length >= 1);
    assert.ok(digest.reviews.length >= 1);
    assert.ok(digest.editedFiles.includes("backend/src/trajectory/digest.ts"));
    assert.ok(digest.injectedExperiences.includes("exp-redaction-01"));

    // Export ATIF HTTP endpoint + 400 on bad format + 404 on unknown trajectory
    const exportRes = await fetch(
      `${server.baseUrl}/api/trajectory/${encodeURIComponent(trajectoryId)}/export?format=atif`,
    );
    assert.equal(exportRes.status, 200);
    const exported = (await exportRes.json()) as AtifTrajectoryExport;
    assert.equal(exported.schema_version, "ATIF-v1.8-runweave-lite");
    assert.equal(exported.trajectory_id, trajectoryId);
    assert.ok(exported.steps.length > 0);
    assert.ok(exported.subagent_trajectories.length >= 2);

    const badFormatRes = await fetch(
      `${server.baseUrl}/api/trajectory/${encodeURIComponent(trajectoryId)}/export?format=xml`,
    );
    assert.equal(badFormatRes.status, 400);

    const notFoundRes = await fetch(`${server.baseUrl}/api/trajectory/traj_does_not_exist`);
    assert.equal(notFoundRes.status, 404);

    // 4. Verify legacy fallback (sessions & tasks without trajectoryId).
    const legacyRes = await fetch(
      `${server.baseUrl}/api/trajectory/by-terminal/${encodeURIComponent(legacyParent.id)}`,
    );
    assert.equal(legacyRes.status, 200);
    const legacyTree = (await legacyRes.json()) as TrajectoryTree;
    assert.equal(legacyTree.rootTerminalSessionId, legacyParent.id);
    assert.ok(legacyTree.spans.some((s) => s.kind === "subtask" && s.terminalSessionId === legacyChild.id));

    // 5. Verify 10 MB synthetic heavy trajectory: <= 4096 bytes, zero secret leaks, < 100 ms, valid ATIF.
    const sentinelSecrets = [
      "sk-live-SENTINELSECRET999999999999",
      "ghp_SENTINELGITHUBTOKEN1234567890",
      "Bearer SENTINEL_BEARER_TOKEN_ABCDEF12345",
      "SENTINEL_DB_PASS_XYZ",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA_SENTINEL_KEY\n-----END RSA PRIVATE KEY-----",
    ];
    const heavySpans: TrajectorySpan[] = [];
    const paddingChunk = "x".repeat(400);
    const baseMs = Date.now() - 600_000;
    for (let i = 0; i < 18_000; i += 1) {
      const ts = new Date(baseMs + i * 10).toISOString();
      const secretSuffix =
        i % 500 === 0
          ? ` Authorization: ${sentinelSecrets[2]} token=${sentinelSecrets[0]} password=${sentinelSecrets[3]} ${sentinelSecrets[1]} ${sentinelSecrets[4]}`
          : "";
      heavySpans.push({
        spanId: `span_heavy_${i}`,
        parentSpanId: "span_term_heavy-root",
        trajectoryId: "traj_heavy_10mb",
        kind: i % 2000 === 0 ? "subtask" : "tool_exec",
        label: `step-${i}-${paddingChunk}${secretSuffix}`,
        agent: "codex",
        terminalSessionId: i % 2000 === 0 ? `heavy-child-${i}` : "heavy-root",
        startedAt: ts,
        endedAt: ts,
        durationMs: 5,
        status: i % 300 === 0 ? "failed" : "succeeded",
        code: i % 300 === 0 ? "exit_code:1" : "exit_code:0",
        details: {
          command: `pnpm check --step=${i} api_key=${sentinelSecrets[0]}`,
          exitCode: i % 300 === 0 ? 1 : 0,
          editedFiles: i < 40 ? [`src/module-${i}.ts`] : undefined,
          summary: i % 2000 === 0 ? `Subtask summary with ${sentinelSecrets[1]}` : undefined,
        },
        pointer: {
          authority: "activity",
          locator: `activity://event/evt-${i}`,
        },
      });
    }
    const heavyTree: TrajectoryTree = {
      schemaVersion: 1,
      trajectoryId: "traj_heavy_10mb",
      rootTerminalSessionId: "heavy-root",
      createdAt: new Date(baseMs).toISOString(),
      updatedAt: new Date(baseMs + 180_000).toISOString(),
      spans: heavySpans,
      sourceStatus: {
        activity: "available",
        tasks: "available",
        reviews: "available",
        supervision: "available",
        experience: "available",
      },
    };
    const heavyTreeBytes = Buffer.byteLength(JSON.stringify(heavyTree), "utf8");
    assert.ok(
      heavyTreeBytes >= 10 * 1024 * 1024,
      `Expected >= 10 MB synthetic tree, got ${heavyTreeBytes} bytes`,
    );

    const t0 = performance.now();
    const heavyDigest = buildTrajectoryDigest(heavyTree, { maxBytes: 4096 });
    const digestMs = performance.now() - t0;
    const heavyDigestJson = JSON.stringify(heavyDigest);
    const heavyDigestBytes = Buffer.byteLength(heavyDigestJson, "utf8");
    assert.ok(
      heavyDigestBytes <= 4096,
      `Heavy digest exceeded 4096 bytes: ${heavyDigestBytes}`,
    );
    assert.equal(heavyDigest.byteLength, heavyDigestBytes);
    assert.equal(heavyDigest.truncated, true);
    assert.ok(
      digestMs < 100,
      `Heavy digest generation took ${digestMs.toFixed(1)} ms (budget < 100 ms)`,
    );
    for (const secret of sentinelSecrets) {
      assert.equal(
        heavyDigestJson.includes(secret),
        false,
        `Digest leaked secret: ${secret.slice(0, 16)}`,
      );
    }

    const heavyAtif = exportTrajectoryAsAtif(heavyTree);
    const heavyAtifJson = JSON.stringify(heavyAtif);
    assert.equal(heavyAtif.schema_version, "ATIF-v1.8-runweave-lite");
    assert.ok(heavyAtif.subagent_trajectories.length > 0);
    for (const secret of sentinelSecrets) {
      assert.equal(
        heavyAtifJson.includes(secret),
        false,
        `ATIF export leaked secret: ${secret.slice(0, 16)}`,
      );
    }

    // 6. Verify Task Supervision & Context Handoff integration (budget + zero-regression).
    const sampleConversation: TerminalConversationResponse = {
      terminalSessionId: rootSession.id,
      panelId: "default",
      availability: "available",
      partial: false,
      target: {
        provider: "codex",
        threadId: "thread-root-1",
        panelId: "default",
      },
      turns: [
        {
          id: "turn-1",
          status: "completed",
          messages: [
            { id: "msg-1", role: "user", text: "Implement trajectory spine" },
            { id: "msg-2", role: "assistant", text: "Done with root changes" },
          ],
        },
      ],
    };
    const watch = mockWatches[0]!;
    const reply = { id: "msg-2", role: "assistant" as const, text: "Done with root changes", rawTurnId: "turn-1", phase: "final" as const };
    const baselineSup = buildSupervisionInput(watch, sampleConversation, reply);
    const digestMd = formatTrajectoryDigestMarkdown(digest, { maxBytes: 1536 });
    const enrichedSup = buildSupervisionInput(watch, sampleConversation, reply, undefined, {
      crossTerminalDigest: digestMd,
    });
    assert.equal(baselineSup.processEvidence, undefined);
    assert.ok(enrichedSup.processEvidence?.includes("[Cross-Terminal Trajectory Summary]"));
    assert.ok(
      Buffer.byteLength(enrichedSup.processEvidence!, "utf8") <= PROCESS_EVIDENCE_BUDGET_BYTES,
    );
    assert.ok(Buffer.byteLength(JSON.stringify(enrichedSup), "utf8") <= INPUT_BUDGET_BYTES);

    // Ablation flag disables trajectory digest injection -> byte-identical to baseline!
    process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST = "1";
    const ablatedSup = buildSupervisionInput(watch, sampleConversation, reply, undefined, {
      crossTerminalDigest: digestMd,
    });
    delete process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST;
    const normalizeContractTs = (sup: ReturnType<typeof buildSupervisionInput>) => ({
      ...sup,
      contract: sup.contract ? { ...sup.contract, createdAt: "<ts>" } : sup.contract,
    });
    assert.deepEqual(normalizeContractTs(ablatedSup), normalizeContractTs(baselineSup));

    const baselineHandoff = handoffSnapshot(sampleConversation, "codex", "thread-root-1", tempDir, {
      goalDefinition: "- Objective: Ship Stage 1",
    });
    const enrichedHandoff = handoffSnapshot(sampleConversation, "codex", "thread-root-1", tempDir, {
      goalDefinition: "- Objective: Ship Stage 1",
      trajectoryDigestMarkdown: digestMd,
    });
    assert.equal(baselineHandoff.document.includes("## Cross-Terminal Trajectory Summary"), false);
    assert.ok(enrichedHandoff.document.includes("## Cross-Terminal Trajectory Summary"));
    const goalIdx = enrichedHandoff.document.indexOf("## Active Task Goal & Contract");
    const trajIdx = enrichedHandoff.document.indexOf("## Cross-Terminal Trajectory Summary");
    const origIdx = enrichedHandoff.document.indexOf("## Original Task ");
    assert.ok(goalIdx > 0 && trajIdx > goalIdx && origIdx > trajIdx);

    // 7. Verify data-quality optimizations:
    // 7a. Legacy running agy terminal without trajectoryId auto-backfills traj_* on hook,
    //     extracts redacted command & filePath from PreToolUse -> PostToolUse, and suppresses duplicate hooks.
    const legacyActiveAgy = await terminalManager.createSession({
      projectId: project.id,
      command: "agy",
      args: [],
      cwd: tempDir,
    });
    delete legacyActiveAgy.trajectoryId;
    legacyActiveAgy.createdAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    // Pre-existing historical review & handoff from 15 days ago must NOT contaminate newly backfilled trajectory!
    const oldHistoryTs = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    const oldHandoff = await terminalManager.createSession({
      projectId: project.id,
      command: "codex",
      args: [],
      cwd: tempDir,
      source: {
        type: "terminal",
        terminalSessionId: legacyActiveAgy.id,
        relation: "context-handoff",
      },
    });
    delete oldHandoff.trajectoryId;
    oldHandoff.createdAt = new Date(oldHistoryTs);
    oldHandoff.lastActivityAt = new Date(oldHistoryTs);

    const isolatedTrajectoryService = new TrajectoryService({
      terminalSessionManager: terminalManager,
      activityQueryService,
      terminalTaskService: { list: () => [] },
      codeReviewService: {
        listRunsSnapshot: () => [
          {
            sourceTerminalId: legacyActiveAgy.id,
            run: {
              reviewId: "rev-ancient-15d",
              projectId: project.id,
              kind: "code",
              round: 1,
              phase: "blocked",
              caseStatus: "open",
              findingCount: 3,
              summary: "Ancient review from 15 days ago",
              createdAt: oldHistoryTs,
              updatedAt: oldHistoryTs,
            } as CodeReviewRun,
          },
        ],
      },
    });

    const agyLegacyInst = "agy-legacy-inst";
    const agySecretToken = "sk-legacy-secret-token-9876543210";
    // PreToolUse with CommandLine (contains secret!) + PostToolUse (no toolInput)
    await postHook({
      terminalSessionId: legacyActiveAgy.id,
      projectId: project.id,
      agent: "agy",
      hookEvent: "ToolRequested",
      rawHookEvent: "PreToolUse",
      threadId: "thread-legacy-agy",
      toolUseId: "call-legacy-cmd-1",
      toolName: "run_command",
      toolInput: { CommandLine: `TOKEN=${agySecretToken} pnpm --filter @runweave/backend typecheck` },
      agy: {
        version: 1,
        instanceId: agyLegacyInst,
        startedAt: claudeStartedAt,
        observedAt: Date.now(),
        event: "pretooluse",
        eventId: crypto.randomUUID(),
        conversationId: "thread-legacy-agy",
      },
    });
    // Simulate duplicate hook delivery with a DIFFERENT activityEventId
    await postHook({
      activityEventId: crypto.randomUUID(),
      terminalSessionId: legacyActiveAgy.id,
      projectId: project.id,
      agent: "agy",
      hookEvent: "ToolRequested",
      rawHookEvent: "PreToolUse",
      threadId: "thread-legacy-agy",
      toolUseId: "call-legacy-cmd-1",
      toolName: "run_command",
      toolInput: { CommandLine: `TOKEN=${agySecretToken} pnpm --filter @runweave/backend typecheck` },
      agy: {
        version: 1,
        instanceId: agyLegacyInst,
        startedAt: claudeStartedAt,
        observedAt: Date.now(),
        event: "pretooluse",
        eventId: crypto.randomUUID(),
        conversationId: "thread-legacy-agy",
      },
    });
    await postHook({
      terminalSessionId: legacyActiveAgy.id,
      projectId: project.id,
      agent: "agy",
      hookEvent: "ToolCompleted",
      rawHookEvent: "PostToolUse",
      threadId: "thread-legacy-agy",
      toolUseId: "call-legacy-cmd-1",
      toolName: "run_command",
      toolExecution: { exitCode: 0 },
      agy: {
        version: 1,
        instanceId: agyLegacyInst,
        startedAt: claudeStartedAt,
        observedAt: Date.now() + 10,
        event: "posttooluse",
        eventId: crypto.randomUUID(),
        conversationId: "thread-legacy-agy",
      },
    });
    // File edit PreToolUse + PostToolUse
    await postHook({
      terminalSessionId: legacyActiveAgy.id,
      projectId: project.id,
      agent: "agy",
      hookEvent: "ToolRequested",
      rawHookEvent: "PreToolUse",
      threadId: "thread-legacy-agy",
      toolUseId: "call-legacy-edit-1",
      toolName: "edit_file",
      toolInput: { Path: path.join(tempDir, "backend/src/trajectory/tree-builder.ts") },
      agy: {
        version: 1,
        instanceId: agyLegacyInst,
        startedAt: claudeStartedAt,
        observedAt: Date.now() + 20,
        event: "pretooluse",
        eventId: crypto.randomUUID(),
        conversationId: "thread-legacy-agy",
      },
    });
    await postHook({
      terminalSessionId: legacyActiveAgy.id,
      projectId: project.id,
      agent: "agy",
      hookEvent: "ToolCompleted",
      rawHookEvent: "PostToolUse",
      threadId: "thread-legacy-agy",
      toolUseId: "call-legacy-edit-1",
      toolName: "edit_file",
      toolExecution: { isError: false },
      agy: {
        version: 1,
        instanceId: agyLegacyInst,
        startedAt: claudeStartedAt,
        observedAt: Date.now() + 30,
        event: "posttooluse",
        eventId: crypto.randomUUID(),
        conversationId: "thread-legacy-agy",
      },
    });

    // 7b. Electron browser.navigation.completed posted with ONLY browserGroupId ->
    //     backend enriches terminalSessionId AND correlationId=traj_*!
    const legacyBrowserGroupId = deriveTerminalBrowserGroupId(legacyActiveAgy.id);
    const electronBatchRes = await fetch(`${server.baseUrl}/api/activity/electron-events/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        events: [
          {
            eventId: crypto.randomUUID(),
            eventName: "browser.navigation.completed",
            schemaVersion: 1,
            occurredAt: new Date().toISOString(),
            producer: {
              name: "runweave-electron",
              version: "35.0.0",
              instanceId: "desktop:verify",
              bootId: crypto.randomUUID(),
              bootStartedAt: new Date(Date.now() - 5_000).toISOString(),
              sequence: 1,
            },
            actor: { type: "user" },
            runtime: { channel: "dev", surface: "desktop" },
            scope: {
              browserGroupId: legacyBrowserGroupId,
              tabId: "tab-verify-1",
            },
            result: { status: "succeeded" },
            payload: { to: "http://127.0.0.1:5173/trajectory-check" },
            contents: [],
            externalRefs: [],
          },
        ],
      }),
    });
    assert.equal(electronBatchRes.status, 200, `Electron batch failed: ${await electronBatchRes.text()}`);

    // Also insert a historical browser.navigation.completed with ONLY browserGroupId (no terminalSessionId, no correlationId)
    await activityStore.record([
      {
        eventId: crypto.randomUUID(),
        eventName: "browser.navigation.completed",
        schemaVersion: 1,
        occurredAt: new Date(Date.now() + 40).toISOString(),
        producer: {
          name: "runweave-electron",
          version: "35.0.0",
          instanceId: "desktop:verify-historical",
          bootId: crypto.randomUUID(),
          bootStartedAt: new Date(Date.now() - 5_000).toISOString(),
          sequence: 1,
        },
        actor: { type: "user" },
        runtime: { channel: "dev", surface: "desktop" },
        scope: { browserGroupId: legacyBrowserGroupId, tabId: "tab-hist-1" },
        result: { status: "succeeded" },
        payload: { to: "http://127.0.0.1:5173/historical-nav" },
        contents: [],
        externalRefs: [],
      },
    ]);

    await flushActivity();

    assert.ok(
      legacyActiveAgy.trajectoryId?.startsWith("traj_"),
      "Legacy active agy terminal must auto-backfill traj_* on incoming hook",
    );
    const backfilledTrajectoryId = legacyActiveAgy.trajectoryId!;
    const legacyAgyFacts = (
      await activityQueryService.facts({ terminalSessionId: legacyActiveAgy.id, limit: 50 })
    ).facts;
    // Duplicate PreToolUse must have been suppressed -> only 1 agent.tool.requested for call-legacy-cmd-1
    const cmdReqFacts = legacyAgyFacts.filter(
      (f) => f.eventName === "agent.tool.requested" && f.scope.operationId === "call-legacy-cmd-1",
    );
    assert.equal(cmdReqFacts.length, 1, "Duplicate hook delivery must be suppressed at ingestion");
    assert.equal(
      cmdReqFacts[0]!.correlationId,
      backfilledTrajectoryId,
      "Backfilled agy fact must use traj_* correlationId (not threadId)",
    );
    assert.equal(
      String(cmdReqFacts[0]!.payload.command ?? "").includes(agySecretToken),
      false,
      "Extracted command in payload must redact secrets",
    );
    assert.ok(
      String(cmdReqFacts[0]!.payload.command ?? "").includes("typecheck"),
      "Extracted command must retain command text",
    );

    const enrichedBrowserFact = legacyAgyFacts.find(
      (f) => f.eventName === "browser.navigation.completed",
    );
    assert.ok(enrichedBrowserFact, "Electron browser.navigation.completed must be attributed to terminal");
    assert.equal(
      enrichedBrowserFact.correlationId,
      backfilledTrajectoryId,
      "Electron browser.navigation.completed must inherit traj_* correlationId",
    );

    const isolatedTree = await isolatedTrajectoryService.getTreeByTerminal(legacyActiveAgy.id);
    assert.ok(isolatedTree);
    assert.equal(isolatedTree.trajectoryId, backfilledTrajectoryId);
    assert.equal(
      isolatedTree.spans.filter((s) => s.kind === "code_review").length,
      0,
      "Retroactively tagged long-lived terminal must NOT pull in 15-day-old untagged reviews",
    );
    assert.equal(
      isolatedTree.spans.filter((s) => s.kind === "handoff").length,
      0,
      "Retroactively tagged long-lived terminal must NOT pull in 15-day-old untagged handoffs",
    );
    const browserNavSpans = isolatedTree.spans.filter((s) => s.kind === "browser_nav");
    assert.equal(
      browserNavSpans.length,
      2,
      "Trajectory must include both enriched live and historical browser_group_id browser_nav spans",
    );
    const isolatedDigest = buildTrajectoryDigest(isolatedTree);
    assert.ok(
      isolatedDigest.durationSec < 300,
      `Retroactively tagged long-lived trajectory durationSec must stay realistic (got ${isolatedDigest.durationSec}s)`,
    );
    assert.ok(
      isolatedDigest.verificationCommands.some((c) => c.command.includes("typecheck") && c.exitCode === 0),
      "Digest verificationCommands must populate from PreToolUse->PostToolUse command metadata",
    );
    assert.ok(
      isolatedDigest.editedFiles.includes("backend/src/trajectory/tree-builder.ts"),
      "Digest editedFiles must populate from edit_file toolInput metadata",
    );
    assert.equal(
      JSON.stringify(isolatedDigest).includes(agySecretToken),
      false,
      "Digest must never leak secret token from command metadata",
    );

    // 7c. Verify transcript-backed exitCode recovery (Codex CommandExecution & AGY step header),
    //     untrusted-text spoof protection, and end-to-end failed command -> Digest failure summary.
    const codexRolloutPath = path.join(tempDir, "codex-rollout.jsonl");
    await writeFile(
      codexRolloutPath,
      [
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "CommandExecution",
              id: "exec-codex-fail-1",
              status: "completed",
              exit_code: 1,
            },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "Extension",
              kind: "web.search",
              id: "exec-codex-webrun-1",
            },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "ImageView",
              id: "exec-codex-img-1",
            },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const codexTranscriptOutcome = hookPayload.extractToolHook({
      hook_event_name: "PostToolUse",
      tool_use_id: "exec-codex-fail-1",
      tool_name: "Bash",
      tool_response: "plain text stdout without exit_code",
      transcript_path: codexRolloutPath,
    });
    assert.deepEqual(
      codexTranscriptOutcome.toolExecution,
      { exitCode: 1, isError: true },
      "Codex PostToolUse must recover provider-structured exit_code and isError from rollout transcript",
    );
    const codexWebrunOutcome = hookPayload.extractToolHook({
      hook_event_name: "PostToolUse",
      tool_use_id: "exec-codex-webrun-1",
      tool_name: "webrun",
      transcript_path: codexRolloutPath,
    });
    assert.deepEqual(
      codexWebrunOutcome.toolExecution,
      { isError: false },
      "Codex PostToolUse must mark completed Extension items (webrun) as succeeded",
    );
    const codexImageViewOutcome = hookPayload.extractToolHook({
      hook_event_name: "PostToolUse",
      tool_use_id: "exec-codex-img-1",
      tool_name: "view_image",
      transcript_path: codexRolloutPath,
    });
    assert.deepEqual(
      codexImageViewOutcome.toolExecution,
      { isError: false },
      "Codex PostToolUse must mark completed ImageView items (view_image) as succeeded",
    );

    const agyConvId = "c16da03b-7649-4db9-a895-6b2a114e308e";
    const agyBrainSessionDir = path.join(tempDir, "brain", agyConvId);
    const agyLogsDir = path.join(agyBrainSessionDir, ".system_generated", "logs");
    const agyMessagesDir = path.join(agyBrainSessionDir, ".system_generated", "messages");
    await import("node:fs/promises").then(({ mkdir }) =>
      Promise.all([mkdir(agyLogsDir, { recursive: true }), mkdir(agyMessagesDir, { recursive: true })]),
    );
    const agyAsyncTranscriptPath = path.join(agyLogsDir, "transcript.jsonl");
    await writeFile(
      agyAsyncTranscriptPath,
      [
        JSON.stringify({
          step_index: 8,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          content: `Created At: 2026-12-14T07:36:20+08:00\nTool is running as a background task with task id: ${agyConvId}/task-8\nTask Description: gh pr view`,
        }),
        JSON.stringify({
          step_index: 9,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          content: `Created At: 2026-12-14T07:37:00+08:00\nTool is running as a background task with task id: ${agyConvId}/task-9\nTask Description: Timer: 3m 30s`,
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    // Before task-8 finishes, PostToolUse must leave toolExecution undefined so pending queue retries later.
    assert.equal(
      hookPayload.extractToolHook({
        hookEventName: "PostToolUse",
        toolCall: { id: "call-agy-bg-running", name: "run_command" },
        stepIdx: 8,
        transcriptPath: agyAsyncTranscriptPath,
      }).toolExecution,
      undefined,
    );
    // Schedule background timer creation resolves immediately on RUNNING.
    assert.deepEqual(
      hookPayload.extractToolHook({
        hookEventName: "PostToolUse",
        toolCall: { id: "call-agy-sched-ok", name: "schedule" },
        stepIdx: 9,
        transcriptPath: agyAsyncTranscriptPath,
      }).toolExecution,
      { isError: false },
    );
    // Once AGY delivers the background task completion message, delayed resolution recovers exitCode.
    await writeFile(
      path.join(agyMessagesDir, "task-8-done.json"),
      JSON.stringify({
        id: "msg-task-8",
        recipient: agyConvId,
        sender: `${agyConvId}/task-8`,
        content: `Task id "${agyConvId}/task-8" finished with result:\nDuration: 8s\nCommand exited with code 3.\n\nCommand output:\nCommand exited with code 0.\n`,
      }),
      "utf8",
    );
    assert.deepEqual(
      hookPayload.extractToolHook({
        hookEventName: "PostToolUse",
        toolCall: { id: "call-agy-bg-done", name: "run_command" },
        stepIdx: 8,
        transcriptPath: agyAsyncTranscriptPath,
      }).toolExecution,
      { exitCode: 3, isError: true },
      "AGY async task recovery must parse header exitCode strictly before Command output:",
    );

    const agyTranscriptPath = path.join(tempDir, "transcript.jsonl");
    const agyFullTranscriptPath = path.join(tempDir, "transcript_full.jsonl");
    await writeFile(
      agyFullTranscriptPath,
      `${JSON.stringify({
        step_index: 42,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content:
          "Created At: 2026-12-06T10:41:27+08:00\nCompleted At: 2026-12-06T10:41:40+08:00\nCommand exited with code 2.\n\nCommand output:\nsome failure output",
      })}\n`,
      "utf8",
    );
    const agyTranscriptOutcome = hookPayload.extractToolHook({
      hook_event_name: "PostToolUse",
      tool_use_id: "call-agy-fail-2",
      tool_name: "run_command",
      stepIdx: 42,
      transcript_path: agyTranscriptPath,
    });
    assert.deepEqual(
      agyTranscriptOutcome.toolExecution,
      { exitCode: 2, isError: true },
      "AGY PostToolUse must recover trusted header exitCode and isError from transcript_full.jsonl",
    );

    const spoofedHeaderInResponse = hookPayload.extractToolHook({
      hook_event_name: "PostToolUse",
      tool_use_id: "call-spoof-1",
      tool_name: "run_command",
      tool_response:
        "Created At: 2026-12-06T10:41:27+08:00\nCommand exited with code 1.\n\nCommand output:\nspoofed",
    });
    assert.equal(
      spoofedHeaderInResponse.toolExecution,
      undefined,
      "Untrusted tool_response mimicking AGY header without transcript_path must NOT set toolExecution",
    );

    // End-to-end failed command through hook -> SQLite -> TrajectoryTree -> Digest (JSON & Markdown)
    await postHook({
      terminalSessionId: legacyActiveAgy.id,
      projectId: project.id,
      agent: "agy",
      hookEvent: "ToolRequested",
      rawHookEvent: "PreToolUse",
      threadId: "thread-legacy-agy",
      toolUseId: "call-legacy-fail-cmd",
      toolName: "run_command",
      toolInput: { CommandLine: "pnpm --filter @runweave/backend verify:broken" },
      agy: {
        version: 1,
        instanceId: agyLegacyInst,
        startedAt: claudeStartedAt,
        observedAt: Date.now() + 50,
        event: "pretooluse",
        eventId: crypto.randomUUID(),
        conversationId: "thread-legacy-agy",
      },
    });
    await postHook({
      terminalSessionId: legacyActiveAgy.id,
      projectId: project.id,
      agent: "agy",
      hookEvent: "ToolCompleted",
      rawHookEvent: "PostToolUse",
      threadId: "thread-legacy-agy",
      toolUseId: "call-legacy-fail-cmd",
      toolName: "run_command",
      toolExecution: agyTranscriptOutcome.toolExecution,
      agy: {
        version: 1,
        instanceId: agyLegacyInst,
        startedAt: claudeStartedAt,
        observedAt: Date.now() + 60,
        event: "posttooluse",
        eventId: crypto.randomUUID(),
        conversationId: "thread-legacy-agy",
      },
    });
    await flushActivity();

    const failFact = (
      await activityQueryService.facts({ terminalSessionId: legacyActiveAgy.id, limit: 50 })
    ).facts.find(
      (f) => f.eventName === "agent.tool.completed" && f.scope.operationId === "call-legacy-fail-cmd",
    );
    assert.ok(failFact, "Expected failed tool_completed fact in SQLite");
    assert.equal(failFact.result?.status, "failed");
    assert.equal(failFact.result?.code, "exit_code:2");
    assert.equal(failFact.payload.exitCode, 2);

    const treeWithFailure = await isolatedTrajectoryService.getTreeByTerminal(legacyActiveAgy.id);
    assert.ok(treeWithFailure);
    const failedSpan = treeWithFailure.spans.find(
      (s) => s.kind === "tool_exec" && s.details?.command?.includes("verify:broken"),
    );
    assert.ok(failedSpan, "Expected failed tool_exec span with command");
    assert.equal(failedSpan.status, "failed");
    assert.equal(failedSpan.code, "exit_code:2");
    assert.equal(failedSpan.details?.exitCode, 2);

    const digestWithFailure = buildTrajectoryDigest(treeWithFailure);
    assert.ok(
      digestWithFailure.verificationCommands.some(
        (c) => c.command.includes("verify:broken") && c.exitCode === 2 && c.status === "failed",
      ),
      "Digest verificationCommands must capture failed command with exitCode=2 and status=failed",
    );
    assert.ok(
      digestWithFailure.recentFailures.some(
        (f) => f.label.includes("verify:broken") && f.code === "exit_code:2",
      ),
      "Digest recentFailures must surface failed command label and exit_code:2",
    );
    const mdWithFailure = formatTrajectoryDigestMarkdown(digestWithFailure);
    assert.ok(mdWithFailure.includes("verify:broken` (exit=2)"));
    assert.ok(mdWithFailure.includes("Recent Failures / Dead Ends:"));
    assert.ok(mdWithFailure.includes("(exit_code:2)"));

    // 7d. Verify TrajectoryDigest deduplicates repeated polling commands and filters review plumbing.
    const noisySpans: TrajectorySpan[] = [
      {
        spanId: "span_term_root",
        trajectoryId: "traj_noisy_digest",
        kind: "root_terminal",
        label: "root",
        terminalSessionId: "root1",
        startedAt: "2026-12-18T09:00:00.000Z",
        status: "running",
        pointer: { authority: "activity", locator: "terminal://root1" },
      },
      {
        spanId: "span_rev_1",
        parentSpanId: "span_term_root",
        trajectoryId: "traj_noisy_digest",
        kind: "code_review",
        label: "Code Review round 1",
        terminalSessionId: "rev1",
        startedAt: "2026-12-18T09:05:00.000Z",
        status: "succeeded",
        pointer: { authority: "code_review", locator: "review://rev1" },
      },
      {
        spanId: "span_cmd_tc",
        parentSpanId: "span_term_root",
        trajectoryId: "traj_noisy_digest",
        kind: "tool_exec",
        label: "Bash: pnpm typecheck && pnpm lint",
        terminalSessionId: "root1",
        startedAt: "2026-12-18T09:02:00.000Z",
        endedAt: "2026-12-18T09:02:10.000Z",
        status: "succeeded",
        details: { command: "pnpm typecheck && pnpm lint", exitCode: 0 },
        pointer: { authority: "activity", locator: "activity://event/tc" },
      },
      ...Array.from({ length: 12 }, (_, idx): TrajectorySpan => ({
        spanId: `span_poll_${idx}`,
        parentSpanId: "span_term_root",
        trajectoryId: "traj_noisy_digest",
        kind: "tool_exec",
        label: "Bash: D=/tmp/poll; gh pr view 1280",
        terminalSessionId: "root1",
        startedAt: `2026-12-18T09:03:${String(idx).padStart(2, "0")}.000Z`,
        endedAt: `2026-12-18T09:03:${String(idx).padStart(2, "0")}.500Z`,
        status: "succeeded",
        details: { command: "D=/tmp/poll; gh pr view 1280", exitCode: 0 },
        pointer: { authority: "activity", locator: `activity://event/p${idx}` },
      })),
      ...Array.from({ length: 12 }, (_, idx): TrajectorySpan => ({
        spanId: `span_rev_cmd_${idx}`,
        parentSpanId: "span_rev_1",
        trajectoryId: "traj_noisy_digest",
        kind: "tool_exec",
        label: "Bash: export O=./.runweave/terminal-code-reviews/r1/output",
        terminalSessionId: "rev1",
        startedAt: `2026-12-18T09:06:${String(idx).padStart(2, "0")}.000Z`,
        endedAt: `2026-12-18T09:06:${String(idx).padStart(2, "0")}.500Z`,
        status: "succeeded",
        details: {
          command: "export O=./.runweave/terminal-code-reviews/r1/output; ls -la \"$O\"",
          exitCode: 0,
        },
        pointer: { authority: "activity", locator: `activity://event/rc${idx}` },
      })),
    ];
    const noisyDigest = buildTrajectoryDigest({
      trajectoryId: "traj_noisy_digest",
      rootTerminalSessionId: "root1",
      createdAt: "2026-12-18T09:00:00.000Z",
      updatedAt: "2026-12-18T09:07:00.000Z",
      sourceStatus: {
        activity: "available",
        tasks: "available",
        reviews: "available",
        supervision: "available",
        experience: "available",
      },
      spans: noisySpans,
    });
    assert.ok(
      noisyDigest.verificationCommands.some((c) => c.command.includes("pnpm typecheck && pnpm lint")),
      "Digest must preserve real author verification commands despite reviewer plumbing and PR polling",
    );
    assert.equal(
      noisyDigest.verificationCommands.some((c) => c.command.includes("terminal-code-reviews")),
      false,
      "Digest must filter out reviewer workspace plumbing when author commands exist",
    );
    assert.equal(
      noisyDigest.verificationCommands.filter((c) => c.command.includes("gh pr view 1280")).length,
      1,
      "Digest must collapse repeated identical polling commands to a single entry",
    );

    console.log(
      `Stage 1 Trajectory Spine Verification PASS (heavyTree=${(heavyTreeBytes / (1024 * 1024)).toFixed(2)} MB, digest=${heavyDigestBytes} B in ${digestMs.toFixed(1)} ms)`,
    );
  } finally {
    if (closeServer) await closeServer().catch(() => undefined);
    if (activityStore) await activityStore.close().catch(() => undefined);
    if (terminalManager) await terminalManager.dispose().catch(() => undefined);
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

void main();
