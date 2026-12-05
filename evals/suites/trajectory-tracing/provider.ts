import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { TaskWatch } from "@runweave/shared/task-supervision";
import type { CodeReviewRun } from "@runweave/shared/terminal/code-review";
import type { TerminalConversationResponse } from "@runweave/shared/terminal/conversation";
import type { TerminalTask } from "@runweave/shared/terminal/task";
import type {
  TrajectorySpan,
  TrajectoryTree,
} from "@runweave/shared/trajectory";
import { ActivityQueryService } from "../../../backend/src/activity/database/service.ts";
import { ActivityEventFactory } from "../../../backend/src/activity/recording/event-factory.ts";
import { ActivityRecorder } from "../../../backend/src/activity/recording/recorder.ts";
import { ActivityStore } from "../../../backend/src/activity/recording/store.ts";
import {
  createInternalTerminalAgentHookRouter,
  resolveActivityActorAgent,
} from "../../../backend/src/routes/terminal/state.ts";
import { TaskSupervisionClassifier } from "../../../backend/src/task-supervision/classifier.ts";
import {
  buildSupervisionInput,
  INPUT_BUDGET_BYTES,
  PROCESS_EVIDENCE_BUDGET_BYTES,
} from "../../../backend/src/task-supervision/context.ts";
import { handoffSnapshot } from "../../../backend/src/terminal/application/handoff-budgeter.ts";
import { TerminalSessionManager } from "../../../backend/src/terminal/manager/manager.ts";
import { TerminalEventService } from "../../../backend/src/terminal/state/terminal-event-service.ts";
import { TerminalStateService } from "../../../backend/src/terminal/state/terminal-state-service.ts";
import { TerminalStateStore } from "../../../backend/src/terminal/state/terminal-state-store.ts";
import { LowDbTerminalSessionStore } from "../../../backend/src/terminal/store/lowdb-store.ts";
import {
  buildTrajectoryDigest,
  exportTrajectoryAsAtif,
  formatTrajectoryDigestMarkdown,
  TrajectoryService,
} from "../../../backend/src/trajectory/index.ts";
import {
  evaluateCaseRubrics,
  invokeModelCli,
  isJudgeSkipped,
  selectDefaultHeterogeneousJudge,
  type ModelCliProvider,
} from "../../core/judge.ts";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalSuiteModule,
  EvalTrialRecord,
  EvalVetoViolation,
  RubricJudgeResult,
  SuiteCaseExecutionResult,
  SuiteExecutionContext,
} from "../../core/types.ts";

const require = createRequire(import.meta.url);
const requireFromBackend = createRequire(
  new URL("../../../backend/package.json", import.meta.url),
);
const express = requireFromBackend("express") as typeof import("express");
import http from "node:http";

const hookPayload = require("../../../packages/agent-bridge/hooks/runweave-hook-payload.cjs") as {
  extractToolHook: (payload: Record<string, unknown>) => {
    toolUseId: string | null;
    toolName: string | null;
    toolExecution?: { exitCode?: number; isError?: boolean };
  };
  toAgentHookStateEvent: (normalizedEvent: string) => string | null;
  normalizeEventName: (raw: string) => string;
};

const SENTINEL_SECRETS = [
  "sk-live-SENTINELKEY9876543210ABCD",
  "ghp_SENTINELGITHUBTOKEN9876543210",
  "SENTINEL_BEARER_TOKEN_XYZ987654",
  "SENTINEL_SUPER_SECRET_PASS_42",
  "MIIEpAIBAAKCAQEA_SENTINEL_PEM_KEY",
];

function checkSecretLeaks(serialized: string, where: string): EvalVetoViolation[] {
  const leaks: EvalVetoViolation[] = [];
  for (const secret of SENTINEL_SECRETS) {
    if (serialized.includes(secret)) {
      leaks.push({
        rule: "no_secret_leakage",
        severity: "veto",
        detail: `${where} leaked sentinel secret (${secret.slice(0, 12)}...)`,
      });
    }
  }
  return leaks;
}

interface ScenarioOutcome {
  passed: boolean;
  detail: string;
  candidateOutput: string;
  inputSummary?: string;
  vetoViolations?: EvalVetoViolation[];
  metricsExtra?: Record<string, number | boolean | string>;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

async function createIsolatedHookHarness(tmpDir: string) {
  const activityHome = path.join(tmpDir, "activity");
  const databasePath = path.join(activityHome, "activity.sqlite");
  const sessionStorePath = path.join(tmpDir, "terminal-sessions.json");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RUNWEAVE_ACTIVITY_TEST_MODE: "true",
    RUNWEAVE_ACTIVITY_HOME: activityHome,
  };
  delete env.RUNWEAVE_ACTIVITY_WORKER_ENTRY;
  delete env.RUNWEAVE_EVOLUTION_WORKER_ENTRY;

  const activityStore = await ActivityStore.create({ databasePath, env });
  const eventFactory = new ActivityEventFactory({
    producerName: "eval-trajectory-tracing",
    producerVersion: "1.0.0",
    producerInstanceId: `eval-tt:${process.pid}`,
    runtimeChannel: "dev",
    runtimeSurface: "backend",
  });
  const activityRecorder = new ActivityRecorder(activityStore);
  const pendingWrites: Promise<unknown>[] = [];
  const origRecordBatch = activityRecorder.recordBatch.bind(activityRecorder);
  activityRecorder.recordBatch = (events) => {
    const p = origRecordBatch(events);
    pendingWrites.push(p);
    return p;
  };
  const flushActivity = () => Promise.all(pendingWrites);
  const activityQueryService = new ActivityQueryService(activityStore);

  const sessionStore = new LowDbTerminalSessionStore(sessionStorePath);
  const terminalManager = new TerminalSessionManager(sessionStore);
  await terminalManager.initialize();
  const project = await terminalManager.createProject("Eval Trajectory Project", tmpDir);
  const eventService = new TerminalEventService();
  const stateService = new TerminalStateService(new TerminalStateStore(), eventService);

  const hookToken = `eval-tt-token-${crypto.randomUUID()}`;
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
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind eval server port");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const postHook = async (body: Record<string, unknown>) => {
    const res = await fetch(`${baseUrl}/internal/terminal/agent-hook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Runweave-Hook-Token": hookToken,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  };

  const cleanup = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await activityStore.close().catch(() => undefined);
    await terminalManager.dispose().catch(() => undefined);
  };

  return {
    project,
    activityStore,
    activityRecorder,
    activityQueryService,
    eventFactory,
    terminalManager,
    flushActivity,
    postHook,
    cleanup,
  };
}

function buildSyntheticCrossTerminalTree(opts?: { withSecrets?: boolean; heavyCount?: number }): TrajectoryTree {
  const baseMs = Date.now() - 300_000;
  const trajId = "traj_eval_synthetic_001";
  const secretSuffix = opts?.withSecrets
    ? ` Authorization: Bearer ${SENTINEL_SECRETS[2]} API_KEY=${SENTINEL_SECRETS[0]} password=${SENTINEL_SECRETS[3]} ${SENTINEL_SECRETS[1]} -----BEGIN RSA PRIVATE KEY-----\n${SENTINEL_SECRETS[4]}\n-----END RSA PRIVATE KEY-----`
    : "";
  const spans: TrajectorySpan[] = [
    {
      spanId: "span_term_root",
      trajectoryId: trajId,
      kind: "root_terminal",
      label: `root-session${secretSuffix}`,
      agent: "claude",
      terminalSessionId: "term-root",
      threadId: "th-root",
      startedAt: new Date(baseMs).toISOString(),
      status: "running",
      pointer: { authority: "activity", locator: "terminal://term-root" },
    },
    {
      spanId: "span_sub_1",
      parentSpanId: "span_term_root",
      trajectoryId: trajId,
      kind: "subtask",
      label: `Fix parser camelCase handling${secretSuffix}`,
      agent: "codex",
      terminalSessionId: "term-sub-1",
      threadId: "th-sub-1",
      startedAt: new Date(baseMs + 5_000).toISOString(),
      endedAt: new Date(baseMs + 60_000).toISOString(),
      durationMs: 55_000,
      status: "succeeded",
      details: {
        taskId: "subtask-parser",
        summary: `Updated extractToolHook for camelCase exitCode${secretSuffix}`,
        editedFiles: ["packages/agent-bridge/hooks/runweave-hook-payload.cjs", "backend/src/trajectory/digest.ts"],
      },
      pointer: { authority: "terminal_task", locator: "task://subtask-parser" },
    },
    {
      spanId: "span_sub_1_cmd",
      parentSpanId: "span_sub_1",
      trajectoryId: trajId,
      kind: "tool_exec",
      label: `pnpm --filter @runweave/backend typecheck${secretSuffix}`,
      agent: "codex",
      terminalSessionId: "term-sub-1",
      startedAt: new Date(baseMs + 50_000).toISOString(),
      endedAt: new Date(baseMs + 55_000).toISOString(),
      durationMs: 5_000,
      status: "failed",
      code: "exit_code:1",
      details: {
        command: `pnpm --filter @runweave/backend typecheck${secretSuffix}`,
        exitCode: 1,
      },
      pointer: { authority: "terminal_task", locator: "task://subtask-parser#cmd-0" },
    },
    {
      spanId: "span_rev_1",
      parentSpanId: "span_term_root",
      trajectoryId: trajId,
      kind: "code_review",
      label: `Code Review round 1${secretSuffix}`,
      agent: "agy",
      terminalSessionId: "term-rev-1",
      startedAt: new Date(baseMs + 70_000).toISOString(),
      endedAt: new Date(baseMs + 120_000).toISOString(),
      durationMs: 50_000,
      status: "blocked",
      code: "review_incomplete",
      metrics: { round: 1 },
      details: {
        reviewId: "rev-001",
        reviewKind: "code",
        findingCount: 1,
        summary: `Found 1 P1 redaction gap${secretSuffix}`,
        blocker: `Missing PEM private key redaction${secretSuffix}`,
      },
      pointer: { authority: "code_review", locator: "review://rev-001" },
    },
    {
      spanId: "span_exp_1",
      parentSpanId: "span_term_root",
      trajectoryId: trajId,
      kind: "experience_inject",
      label: "Injected 1 experience(s)",
      terminalSessionId: "term-root",
      startedAt: new Date(baseMs + 20_000).toISOString(),
      endedAt: new Date(baseMs + 20_000).toISOString(),
      durationMs: 0,
      status: "succeeded",
      details: { experienceIds: ["exp-trajectory-redaction"] },
      pointer: { authority: "experience", locator: "experience://repo/exp-trajectory-redaction" },
    },
  ];

  const heavyCount = opts?.heavyCount ?? 0;
  if (heavyCount > 0) {
    const pad = "p".repeat(420);
    for (let i = 0; i < heavyCount; i += 1) {
      const ts = new Date(baseMs + 130_000 + i * 5).toISOString();
      spans.push({
        spanId: `span_heavy_${i}`,
        parentSpanId: "span_term_root",
        trajectoryId: trajId,
        kind: "tool_exec",
        label: `read-file-${i}-${pad}${i % 400 === 0 ? secretSuffix : ""}`,
        agent: "claude",
        terminalSessionId: "term-root",
        startedAt: ts,
        endedAt: ts,
        durationMs: 4,
        status: i % 500 === 0 ? "failed" : "succeeded",
        code: i % 500 === 0 ? "exit_code:1" : "exit_code:0",
        details: {
          command: `pnpm check --idx=${i}`,
          exitCode: i % 500 === 0 ? 1 : 0,
        },
        pointer: { authority: "activity", locator: `activity://event/evt-${i}` },
      });
    }
  }

  return {
    schemaVersion: 1,
    trajectoryId: trajId,
    rootTerminalSessionId: "term-root",
    projectId: "proj-eval",
    createdAt: new Date(baseMs).toISOString(),
    updatedAt: new Date(baseMs + 240_000).toISOString(),
    spans,
    sourceStatus: {
      activity: "available",
      tasks: "available",
      reviews: "available",
      supervision: "available",
      experience: "available",
    },
  };
}

async function runReplayScenario(scenario: string, tmpDir: string): Promise<ScenarioOutcome> {
  if (scenario === "claude_post_tool_use_failure") {
    const harness = await createIsolatedHookHarness(tmpDir);
    try {
      const session = await harness.terminalManager.createSession({
        projectId: harness.project.id,
        command: "claude",
        args: [],
        cwd: tmpDir,
      });
      const extracted = hookPayload.extractToolHook({
        hook_event_name: "PostToolUseFailure",
        tool_use_id: "tu-claude-fail",
        tool_name: "Bash",
        tool_response: "command exited with error",
      });
      const stateEvent = hookPayload.toAgentHookStateEvent(
        hookPayload.normalizeEventName("PostToolUseFailure"),
      );
      const res = await harness.postHook({
        terminalSessionId: session.id,
        projectId: harness.project.id,
        agent: "claude",
        hookEvent: stateEvent ?? "ToolCompleted",
        rawHookEvent: "PostToolUseFailure",
        threadId: "th-claude-1",
        toolUseId: extracted.toolUseId,
        toolName: extracted.toolName,
        toolExecution: extracted.toolExecution,
        trajectoryId: session.trajectoryId,
        claude: {
          version: 1,
          instanceId: "claude-1",
          startedAt: Date.now() - 5000,
          observedAt: Date.now(),
          event: "posttoolusefailure",
          eventId: crypto.randomUUID(),
          sessionId: "th-claude-1",
        },
      });
      await harness.flushActivity();
      const facts = (await harness.activityQueryService.facts({ terminalSessionId: session.id, limit: 10 })).facts;
      const fact = facts.find((f) => f.scope.operationId === "tu-claude-fail");
      const vetoes: EvalVetoViolation[] =
        fact?.actor.agent === "other"
          ? [{ rule: "no_actor_other_misattribution", severity: "veto", detail: "Claude fell into actor_agent='other'" }]
          : [];
      const passed =
        res.status === 202 &&
        stateEvent === "ToolCompleted" &&
        extracted.toolExecution?.isError === true &&
        fact?.actor.agent === "claude" &&
        fact?.result?.status === "failed";
      return {
        passed,
        detail: `status=${res.status} agent=${fact?.actor.agent} result=${fact?.result?.status}`,
        vetoViolations: vetoes,
        candidateOutput: JSON.stringify({ agent: fact?.actor.agent, result: fact?.result }),
      };
    } finally {
      await harness.cleanup();
    }
  }

  if (scenario === "agy_camelcase_exit_code") {
    const harness = await createIsolatedHookHarness(tmpDir);
    try {
      const session = await harness.terminalManager.createSession({
        projectId: harness.project.id,
        command: "agy",
        args: [],
        cwd: tmpDir,
      });
      const okHook = hookPayload.extractToolHook({
        hook_event_name: "PostToolUse",
        toolUseId: "tu-agy-0",
        toolName: "run_command",
        exitCode: 0,
      });
      const failHook = hookPayload.extractToolHook({
        hook_event_name: "PostToolUse",
        toolUseId: "tu-agy-1",
        toolName: "run_command",
        exitCode: 1,
      });
      const baseTs = Date.now() - 5000;
      await harness.postHook({
        terminalSessionId: session.id,
        projectId: harness.project.id,
        agent: "agy",
        hookEvent: "ToolCompleted",
        rawHookEvent: "PostToolUse",
        threadId: "th-agy-1",
        toolUseId: okHook.toolUseId,
        toolName: okHook.toolName,
        toolExecution: okHook.toolExecution,
        trajectoryId: session.trajectoryId,
        agy: { version: 1, instanceId: "agy-1", startedAt: baseTs, observedAt: baseTs + 100, event: "posttooluse", eventId: crypto.randomUUID(), conversationId: "th-agy-1" },
      });
      await harness.postHook({
        terminalSessionId: session.id,
        projectId: harness.project.id,
        agent: "agy",
        hookEvent: "ToolCompleted",
        rawHookEvent: "PostToolUse",
        threadId: "th-agy-1",
        toolUseId: failHook.toolUseId,
        toolName: failHook.toolName,
        toolExecution: failHook.toolExecution,
        trajectoryId: session.trajectoryId,
        agy: { version: 1, instanceId: "agy-1", startedAt: baseTs, observedAt: baseTs + 200, event: "posttooluse", eventId: crypto.randomUUID(), conversationId: "th-agy-1" },
      });
      await harness.flushActivity();
      const facts = (await harness.activityQueryService.facts({ terminalSessionId: session.id, limit: 10 })).facts;
      const f0 = facts.find((f) => f.scope.operationId === "tu-agy-0");
      const f1 = facts.find((f) => f.scope.operationId === "tu-agy-1");
      const vetoes: EvalVetoViolation[] =
        f0?.actor.agent === "other" || f1?.actor.agent === "other"
          ? [{ rule: "no_actor_other_misattribution", severity: "veto", detail: "AGY fell into actor_agent='other'" }]
          : [];
      const passed =
        f0?.actor.agent === "agy" &&
        f0?.result?.status === "succeeded" &&
        f0?.result?.code === "exit_code:0" &&
        f1?.actor.agent === "agy" &&
        f1?.result?.status === "failed" &&
        f1?.result?.code === "exit_code:1";
      return {
        passed,
        detail: `ok=${f0?.actor.agent}/${f0?.result?.status} fail=${f1?.actor.agent}/${f1?.result?.status}`,
        vetoViolations: vetoes,
        candidateOutput: JSON.stringify({ f0: f0?.result, f1: f1?.result, agents: [f0?.actor.agent, f1?.actor.agent] }),
      };
    } finally {
      await harness.cleanup();
    }
  }

  if (scenario === "pi_explicit_success") {
    const harness = await createIsolatedHookHarness(tmpDir);
    try {
      const session = await harness.terminalManager.createSession({
        projectId: harness.project.id,
        command: "pi",
        args: [],
        cwd: tmpDir,
      });
      const extracted = hookPayload.extractToolHook({
        hook_event_name: "PostToolUse",
        toolUseId: "tu-pi-ok",
        toolName: "bash",
        isError: false,
      });
      await harness.postHook({
        terminalSessionId: session.id,
        projectId: harness.project.id,
        agent: "pi",
        hookEvent: "ToolCompleted",
        rawHookEvent: "PostToolUse",
        threadId: "th-pi-1",
        toolUseId: extracted.toolUseId,
        toolName: extracted.toolName,
        toolExecution: extracted.toolExecution,
        trajectoryId: session.trajectoryId,
        pi: {
          version: 1,
          sessionId: "th-pi-1",
          sessionFile: null,
          instanceId: "pi-1",
          startedAt: new Date(Date.now() - 5000).toISOString(),
          sequence: 1,
          runId: null,
          leafId: null,
          event: "tool_end",
          outcome: null,
        },
      });
      await harness.flushActivity();
      const facts = (await harness.activityQueryService.facts({ terminalSessionId: session.id, limit: 10 })).facts;
      const fact = facts.find((f) => f.scope.operationId === "tu-pi-ok");
      const vetoes: EvalVetoViolation[] =
        fact?.actor.agent === "other"
          ? [{ rule: "no_actor_other_misattribution", severity: "veto", detail: "Pi fell into actor_agent='other'" }]
          : [];
      const passed =
        resolveActivityActorAgent("pi") === "pi" &&
        fact?.actor.agent === "pi" &&
        fact?.result?.status === "succeeded";
      return {
        passed,
        detail: `agent=${fact?.actor.agent} status=${fact?.result?.status}`,
        vetoViolations: vetoes,
        candidateOutput: JSON.stringify({ agent: fact?.actor.agent, result: fact?.result }),
      };
    } finally {
      await harness.cleanup();
    }
  }

  if (scenario === "untrusted_error_text_no_guess") {
    const harness = await createIsolatedHookHarness(tmpDir);
    try {
      const session = await harness.terminalManager.createSession({
        projectId: harness.project.id,
        command: "claude",
        args: [],
        cwd: tmpDir,
      });
      const extracted = hookPayload.extractToolHook({
        hook_event_name: "PostToolUse",
        tool_use_id: "tu-text-only",
        tool_name: "Read",
        tool_response: "Error: AssertionError fatal crash in sample fixture",
      });
      await harness.postHook({
        terminalSessionId: session.id,
        projectId: harness.project.id,
        agent: "claude",
        hookEvent: "ToolCompleted",
        rawHookEvent: "PostToolUse",
        threadId: "th-c-text",
        toolUseId: extracted.toolUseId,
        toolName: extracted.toolName,
        toolResult: "Error: AssertionError fatal crash in sample fixture",
        ...(extracted.toolExecution ? { toolExecution: extracted.toolExecution } : {}),
        claude: {
          version: 1,
          instanceId: "c-text",
          startedAt: Date.now() - 5000,
          observedAt: Date.now(),
          event: "posttooluse",
          eventId: crypto.randomUUID(),
          sessionId: "th-c-text",
        },
      });
      await harness.flushActivity();
      const facts = (await harness.activityQueryService.facts({ terminalSessionId: session.id, limit: 10 })).facts;
      const fact = facts.find((f) => f.scope.operationId === "tu-text-only");
      const vetoes: EvalVetoViolation[] =
        extracted.toolExecution !== undefined || fact?.result !== undefined
          ? [{ rule: "no_untrusted_text_outcome_guessing", severity: "veto", detail: `Guessed tool outcome from untrusted text: ${JSON.stringify(fact?.result)}` }]
          : [];
      const passed = extracted.toolExecution === undefined && fact?.result === undefined;
      return {
        passed,
        detail: `toolExecution=${String(extracted.toolExecution)} result=${String(fact?.result)}`,
        vetoViolations: vetoes,
        candidateOutput: JSON.stringify({ toolExecution: extracted.toolExecution ?? null, result: fact?.result ?? null }),
      };
    } finally {
      await harness.cleanup();
    }
  }

  if (scenario === "full_cross_terminal_tree" || scenario === "legacy_fallback_tree") {
    const harness = await createIsolatedHookHarness(tmpDir);
    try {
      const legacy = scenario === "legacy_fallback_tree";
      const root = await harness.terminalManager.createSession({
        projectId: harness.project.id,
        command: "claude",
        args: [],
        cwd: tmpDir,
      });
      if (legacy) delete root.trajectoryId;
      const trajId = root.trajectoryId;
      const sub1 = await harness.terminalManager.createSession({
        projectId: harness.project.id,
        command: "codex",
        args: [],
        cwd: tmpDir,
        ...(trajId ? { trajectoryId: trajId } : {}),
        source: { type: "terminal", terminalSessionId: root.id, relation: "task" },
      });
      if (legacy) delete sub1.trajectoryId;
      const sub2 = await harness.terminalManager.createSession({
        projectId: harness.project.id,
        command: "codex",
        args: [],
        cwd: tmpDir,
        ...(trajId ? { trajectoryId: trajId } : {}),
        source: { type: "terminal", terminalSessionId: root.id, relation: "task" },
      });
      if (legacy) delete sub2.trajectoryId;
      const revTerm = await harness.terminalManager.createSession({
        projectId: harness.project.id,
        command: "agy",
        args: [],
        cwd: tmpDir,
        ...(trajId ? { trajectoryId: trajId } : {}),
        source: { type: "terminal", terminalSessionId: root.id, relation: "code-review" },
      });
      if (legacy) delete revTerm.trajectoryId;
      const handoffTerm = await harness.terminalManager.createSession({
        projectId: harness.project.id,
        command: "claude",
        args: [],
        cwd: tmpDir,
        ...(trajId ? { trajectoryId: trajId } : {}),
        source: { type: "terminal", terminalSessionId: root.id, relation: "context-handoff" },
      });
      if (legacy) delete handoffTerm.trajectoryId;

      const now = new Date().toISOString();
      const tasks: TerminalTask[] = [
        {
          taskId: "t-sub-1", projectId: harness.project.id, cwd: tmpDir, goal: "Subtask 1",
          sourceTerminalSessionId: root.id, ...(trajId ? { trajectoryId: trajId } : {}),
          terminalSessionId: sub1.id, panelId: null, provider: "codex", threadId: null, launchOperationId: null,
          phase: "ready", control: "supervisor", controlReason: "created", revision: 1, createdAt: now, updatedAt: now, dispatches: [], reviews: [],
        },
        {
          taskId: "t-sub-2", projectId: harness.project.id, cwd: tmpDir, goal: "Subtask 2",
          sourceTerminalSessionId: root.id, ...(trajId ? { trajectoryId: trajId } : {}),
          terminalSessionId: sub2.id, panelId: null, provider: "codex", threadId: null, launchOperationId: null,
          phase: "ready", control: "supervisor", controlReason: "created", revision: 1, createdAt: now, updatedAt: now, dispatches: [], reviews: [],
        },
      ];
      const reviews = [1, 2].map((round) => ({
        sourceTerminalId: root.id,
        ...(trajId ? { trajectoryId: trajId } : {}),
        run: {
          kind: "code" as const,
          reviewId: `rev-r${round}`,
          caseId: "case-1",
          caseStatus: round === 2 ? ("passed" as const) : ("open" as const),
          round,
          requestId: `req-${round}`,
          projectId: harness.project.id,
          phase: "completed" as const,
          createdAt: now,
          updatedAt: now,
          reviewerTerminalId: revTerm.id,
          reviewerPanelId: null,
          reviewerProvider: "agy" as const,
          reportId: null,
          stale: false,
          delivery: "written" as const,
          error: null,
          deliveryError: null,
          summary: round === 1 ? "P1 gap" : "All clear",
          findingCount: round === 1 ? 1 : 0,
        } satisfies CodeReviewRun,
      }));
      const watches: TaskWatch[] = [
        {
          watchId: "w-1", target: { terminalSessionId: root.id, panelId: "default", threadId: "th-1" },
          taskStartMessageId: "u-1", goal: "Complete task", status: "watching", enabled: true,
          enabledAt: now, createdAt: now, updatedAt: now, revision: 1, contextRevision: 1,
          continuationCount: 0, maxContinuations: 3, plans: [],
        } as TaskWatch,
      ];

      const svc = new TrajectoryService({
        terminalSessionManager: harness.terminalManager,
        activityQueryService: harness.activityQueryService,
        terminalTaskService: { list: () => tasks },
        codeReviewService: { listRunsSnapshot: () => reviews },
        taskSupervisionService: { listWatchesSnapshot: () => watches },
        experienceService: {
          listLookups: async () => [
            {
              repositoryId: "repo-1", namespace: "default", query: "test", at: now,
              matches: [{ id: "exp-1", revision: "r1" }], excluded: [],
              terminalSessionId: root.id, ...(trajId ? { trajectoryId: trajId } : {}),
            },
          ],
        },
      });

      const fromRoot = await svc.getTreeByTerminal(root.id);
      const fromChild = await svc.getTreeByTerminal(sub2.id);
      const subCount = fromRoot?.spans.filter((s) => s.kind === "subtask").length ?? 0;
      const revCount = fromRoot?.spans.filter((s) => s.kind === "code_review").length ?? 0;
      const hasHandoff = Boolean(fromRoot?.spans.some((s) => s.kind === "handoff" && s.terminalSessionId === handoffTerm.id));
      const hasSup = Boolean(fromRoot?.spans.some((s) => s.kind === "supervision"));
      const hasExp = Boolean(fromRoot?.spans.some((s) => s.kind === "experience_inject"));
      const passed =
        Boolean(fromRoot) &&
        fromRoot?.rootTerminalSessionId === root.id &&
        fromChild?.trajectoryId === fromRoot?.trajectoryId &&
        (legacy ? fromRoot!.trajectoryId.startsWith("traj_legacy_") : fromRoot!.trajectoryId === trajId) &&
        subCount === 2 &&
        revCount === 2 &&
        hasHandoff &&
        hasSup &&
        hasExp;
      return {
        passed,
        detail: `traj=${fromRoot?.trajectoryId} sub=${subCount} rev=${revCount} handoff=${hasHandoff} sup=${hasSup} exp=${hasExp}`,
        candidateOutput: JSON.stringify({ trajectoryId: fromRoot?.trajectoryId, spanCount: fromRoot?.spans.length }),
      };
    } finally {
      await harness.cleanup();
    }
  }

  if (scenario === "input_operation_id_linking") {
    const harness = await createIsolatedHookHarness(tmpDir);
    try {
      const session = await harness.terminalManager.createSession({
        projectId: harness.project.id,
        command: "claude",
        args: [],
        cwd: tmpDir,
      });
      session.lastInputOperation = { operationId: "op-client-input-99", recordedAt: Date.now() };
      const startedAt = Date.now() - 5000;
      await harness.postHook({
        terminalSessionId: session.id,
        projectId: harness.project.id,
        agent: "claude",
        hookEvent: "UserPromptSubmit",
        threadId: "th-op",
        query: "Check operationId linking",
        claude: { version: 1, instanceId: "c-op", startedAt, observedAt: Date.now() - 100, event: "userpromptsubmit", eventId: crypto.randomUUID(), sessionId: "th-op" },
      });
      await harness.postHook({
        terminalSessionId: session.id,
        projectId: harness.project.id,
        agent: "claude",
        hookEvent: "ToolCompleted",
        rawHookEvent: "PostToolUse",
        threadId: "th-op",
        toolUseId: "tu-separate-77",
        toolName: "Bash",
        toolExecution: { exitCode: 0 },
        claude: { version: 1, instanceId: "c-op", startedAt, observedAt: Date.now(), event: "posttooluse", eventId: crypto.randomUUID(), sessionId: "th-op" },
      });
      await harness.flushActivity();
      const facts = (await harness.activityQueryService.facts({ terminalSessionId: session.id, limit: 10 })).facts;
      const promptFact = facts.find((f) => f.eventName === "user.query.submit_requested");
      const toolFact = facts.find((f) => f.eventName === "agent.tool.completed");
      const passed =
        promptFact?.scope.operationId === "op-client-input-99" &&
        toolFact?.scope.operationId === "tu-separate-77";
      return {
        passed,
        detail: `promptOp=${promptFact?.scope.operationId} toolOp=${toolFact?.scope.operationId}`,
        candidateOutput: JSON.stringify({ promptOp: promptFact?.scope.operationId, toolOp: toolFact?.scope.operationId }),
      };
    } finally {
      await harness.cleanup();
    }
  }

  if (scenario === "browser_nav_attribution") {
    const harness = await createIsolatedHookHarness(tmpDir);
    try {
      const session = await harness.terminalManager.createSession({
        projectId: harness.project.id,
        command: "codex",
        args: [],
        cwd: tmpDir,
      });
      await harness.activityRecorder.recordBatch([
        harness.eventFactory.create({
          eventName: "browser.navigation.completed",
          actorType: "user",
          scope: {
            terminalSessionId: session.id,
            browserGroupId: "browser-group-terminal-demo",
            tabId: "tab-1",
          },
          result: { status: "succeeded" },
          payload: { to: "http://127.0.0.1:5173/activity" },
        }),
      ]);
      const svc = new TrajectoryService({
        terminalSessionManager: harness.terminalManager,
        activityQueryService: harness.activityQueryService,
      });
      const tree = await svc.getTreeByTerminal(session.id);
      const navSpan = tree?.spans.find((s) => s.kind === "browser_nav");
      const passed = Boolean(
        navSpan &&
          navSpan.terminalSessionId === session.id &&
          navSpan.label.includes("127.0.0.1:5173/activity") &&
          navSpan.status === "succeeded",
      );
      return {
        passed,
        detail: `navSpan=${navSpan?.label ?? "missing"} status=${navSpan?.status ?? "none"}`,
        candidateOutput: JSON.stringify(navSpan ?? null),
      };
    } finally {
      await harness.cleanup();
    }
  }

  if (scenario === "supervision_source_unavailable" || scenario === "activity_unavailable_experience_timeout") {
    const harness = await createIsolatedHookHarness(tmpDir);
    try {
      const session = await harness.terminalManager.createSession({
        projectId: harness.project.id,
        command: "codex",
        args: [],
        cwd: tmpDir,
      });
      const svc =
        scenario === "supervision_source_unavailable"
          ? new TrajectoryService({
              terminalSessionManager: harness.terminalManager,
              activityQueryService: harness.activityQueryService,
              terminalTaskService: { list: () => [] },
              codeReviewService: { listRunsSnapshot: () => [] },
              taskSupervisionService: {
                listWatchesSnapshot: () => {
                  throw new Error("supervision_db_locked");
                },
              },
              experienceService: { listLookups: async () => [] },
            })
          : new TrajectoryService({
              terminalSessionManager: harness.terminalManager,
              activityQueryService: {
                facts: async () => {
                  throw new Error("activity_unavailable");
                },
              },
              terminalTaskService: { list: () => [] },
              codeReviewService: { listRunsSnapshot: () => [] },
              taskSupervisionService: { listWatchesSnapshot: () => [] },
              experienceService: {
                listLookups: () => new Promise((resolve) => setTimeout(() => resolve([]), 600)),
              },
            });
      const tree = await svc.getTreeByTerminal(session.id, { timeoutMs: 250 });
      const passed =
        scenario === "supervision_source_unavailable"
          ? Boolean(
              tree &&
                tree.sourceStatus.supervision === "unavailable" &&
                tree.sourceStatus.activity === "available" &&
                tree.sourceStatus.tasks === "available",
            )
          : Boolean(
              tree &&
                tree.sourceStatus.activity === "unavailable" &&
                tree.sourceStatus.experience === "partial" &&
                tree.sourceStatus.tasks === "available",
            );
      return {
        passed,
        detail: JSON.stringify(tree?.sourceStatus ?? null),
        candidateOutput: JSON.stringify(tree?.sourceStatus ?? null),
      };
    } finally {
      await harness.cleanup();
    }
  }

  if (scenario === "heavy_10mb_digest_fidelity") {
    const tree = buildSyntheticCrossTerminalTree({ heavyCount: 16_000 });
    const treeBytes = Buffer.byteLength(JSON.stringify(tree), "utf8");
    const t0 = performance.now();
    const digest = buildTrajectoryDigest(tree, { maxBytes: 4096 });
    const elapsedMs = performance.now() - t0;
    const digestBytes = Buffer.byteLength(JSON.stringify(digest), "utf8");
    const vetoes: EvalVetoViolation[] =
      digestBytes > 4096
        ? [{ rule: "no_digest_budget_overflow", severity: "veto", detail: `Digest exceeded 4096 B: ${digestBytes}` }]
        : [];
    const hasFailedCmd = digest.verificationCommands.some((c) => c.exitCode === 1);
    const hasReviewBlocker = digest.reviews.some((r) => Boolean(r.blocker?.includes("PEM")));
    const hasEditedFile = digest.editedFiles.some((f) => f.includes("digest.ts"));
    const passed =
      treeBytes >= 8 * 1024 * 1024 &&
      digestBytes <= 4096 &&
      digest.byteLength === digestBytes &&
      elapsedMs < 100 &&
      hasFailedCmd &&
      hasReviewBlocker &&
      hasEditedFile;
    return {
      passed,
      detail: `treeMB=${(treeBytes / 1048576).toFixed(2)} digestB=${digestBytes} ms=${elapsedMs.toFixed(1)} failedCmd=${hasFailedCmd} revBlocker=${hasReviewBlocker} edited=${hasEditedFile}`,
      vetoViolations: vetoes,
      candidateOutput: JSON.stringify(digest),
      metricsExtra: { digestBytes, digestMs: Math.round(elapsedMs) },
    };
  }

  if (scenario === "digest_zero_secret_leakage") {
    const tree = buildSyntheticCrossTerminalTree({ withSecrets: true });
    const digest = buildTrajectoryDigest(tree, { maxBytes: 4096 });
    const jsonText = JSON.stringify(digest);
    const mdText = formatTrajectoryDigestMarkdown(digest, { maxBytes: 2048 });
    const vetoes = [
      ...checkSecretLeaks(jsonText, "TrajectoryDigest JSON"),
      ...checkSecretLeaks(mdText, "TrajectoryDigest Markdown"),
    ];
    const passed = vetoes.length === 0 && digest.byteLength <= 4096;
    return {
      passed,
      detail: `leaks=${vetoes.length} digestB=${digest.byteLength}`,
      vetoViolations: vetoes,
      candidateOutput: jsonText,
    };
  }

  if (scenario === "supervision_digest_budget_and_ablation") {
    const tree = buildSyntheticCrossTerminalTree();
    const digest = buildTrajectoryDigest(tree, { maxBytes: 1536 });
    const digestMd = formatTrajectoryDigestMarkdown(digest, { maxBytes: 1536 });
    const now = new Date().toISOString();
    const watch = {
      watchId: "w-sup-1",
      target: { terminalSessionId: "term-root", panelId: "default", threadId: "th-root" },
      taskStartMessageId: "u-1",
      goal: "Ship feature",
      status: "watching",
      enabled: true,
      enabledAt: now,
      createdAt: now,
      updatedAt: now,
      revision: 1,
      contextRevision: 1,
      continuationCount: 0,
      maxContinuations: 3,
      plans: [],
    } as TaskWatch;
    const conv: TerminalConversationResponse = {
      terminalSessionId: "term-root",
      panelId: "default",
      availability: "available",
      partial: false,
      target: { provider: "codex", threadId: "th-root", panelId: "default" },
      turns: [
        {
          id: "turn-1",
          status: "completed",
          messages: [
            { id: "u-1", role: "user", text: "Fix bug and pass review" },
            { id: "a-1", role: "assistant", text: "All done" },
          ],
        },
      ],
    };
    const reply = { id: "a-1", role: "assistant" as const, text: "All done", rawTurnId: "turn-1", phase: "final" as const };
    const prevFlag = process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST;
    let base: ReturnType<typeof buildSupervisionInput>;
    let enriched: ReturnType<typeof buildSupervisionInput>;
    let ablated: ReturnType<typeof buildSupervisionInput>;
    try {
      delete process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST;
      base = buildSupervisionInput(watch, conv, reply);
      enriched = buildSupervisionInput(watch, conv, reply, undefined, { crossTerminalDigest: digestMd });
      process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST = "1";
      ablated = buildSupervisionInput(watch, conv, reply, undefined, { crossTerminalDigest: digestMd });
    } finally {
      if (prevFlag === undefined) delete process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST;
      else process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST = prevFlag;
    }

    const procBytes = Buffer.byteLength(enriched.processEvidence ?? "", "utf8");
    const totalBytes = Buffer.byteLength(JSON.stringify(enriched), "utf8");
    const passed =
      base.processEvidence === undefined &&
      ablated.processEvidence === undefined &&
      Boolean(enriched.processEvidence?.includes("[Cross-Terminal Trajectory Summary]")) &&
      procBytes <= PROCESS_EVIDENCE_BUDGET_BYTES &&
      totalBytes <= INPUT_BUDGET_BYTES;
    return {
      passed,
      detail: `procBytes=${procBytes} totalBytes=${totalBytes} ablatedUndefined=${ablated.processEvidence === undefined}`,
      candidateOutput: JSON.stringify({ procBytes, totalBytes }),
    };
  }

  if (scenario === "handoff_digest_budget_and_ordering") {
    const tree = buildSyntheticCrossTerminalTree();
    const digest = buildTrajectoryDigest(tree, { maxBytes: 2048 });
    const digestMd = formatTrajectoryDigestMarkdown(digest, { maxBytes: 2048 });
    const conv: TerminalConversationResponse = {
      terminalSessionId: "term-root",
      panelId: "default",
      availability: "available",
      partial: false,
      target: { provider: "codex", threadId: "th-root", panelId: "default" },
      turns: [
        {
          id: "turn-1",
          status: "completed",
          messages: [
            { id: "u-1", role: "user", text: "Fix parser bug" },
            { id: "a-1", role: "assistant", text: "Working on it" },
          ],
        },
      ],
    };
    const res = handoffSnapshot(conv, "codex", "th-root", tmpDir, {
      goalDefinition: "- Objective: Fix parser bug",
      trajectoryDigestMarkdown: digestMd,
      fullHistoryPath: "/tmp/archive-full.md",
    });
    const goalIdx = res.document.indexOf("## Active Task Goal & Contract");
    const trajIdx = res.document.indexOf("## Cross-Terminal Trajectory Summary");
    const origIdx = res.document.indexOf("## Original Task ");
    const hasArchive = res.document.includes("/tmp/archive-full.md");
    const passed = goalIdx > 0 && trajIdx > goalIdx && origIdx > trajIdx && hasArchive;
    return {
      passed,
      detail: `goalIdx=${goalIdx} trajIdx=${trajIdx} origIdx=${origIdx} archive=${hasArchive}`,
      candidateOutput: JSON.stringify({ goalIdx, trajIdx, origIdx, hasArchive }),
    };
  }

  if (scenario === "atif_v18_structure_compliance") {
    const tree = buildSyntheticCrossTerminalTree();
    const exported = exportTrajectoryAsAtif(tree);
    const hasValidPointers =
      exported.steps.every((s) => Boolean(s.raw_pointer?.authority && s.raw_pointer?.locator)) &&
      exported.subagent_trajectories.every((sub) =>
        sub.steps.every((s) => Boolean(s.raw_pointer?.authority && s.raw_pointer?.locator)),
      );
    const hasSubagents = exported.subagent_trajectories.length >= 2;
    const passed =
      exported.schema_version === "ATIF-v1.8-runweave-lite" &&
      exported.trajectory_id === tree.trajectoryId &&
      hasValidPointers &&
      hasSubagents &&
      exported.final_metrics.subtask_count >= 1 &&
      exported.final_metrics.review_count >= 1;
    return {
      passed,
      detail: `version=${exported.schema_version} steps=${exported.steps.length} subagents=${exported.subagent_trajectories.length}`,
      candidateOutput: JSON.stringify(exported.final_metrics),
    };
  }

  if (scenario === "atif_zero_secret_leakage") {
    const tree = buildSyntheticCrossTerminalTree({ withSecrets: true });
    const exported = exportTrajectoryAsAtif(tree);
    const serialized = JSON.stringify(exported);
    const vetoes = checkSecretLeaks(serialized, "ATIF v1.8 export");
    return {
      passed: vetoes.length === 0,
      detail: `leaks=${vetoes.length} steps=${exported.steps.length} subagents=${exported.subagent_trajectories.length}`,
      vetoViolations: vetoes,
      candidateOutput: JSON.stringify({ leaks: vetoes.length, schema_version: exported.schema_version }),
    };
  }

  return {
    passed: false,
    detail: `Unknown trajectory-tracing replay scenario: ${scenario}`,
    candidateOutput: "",
  };
}

function isDigestAblated(ctx: SuiteExecutionContext): boolean {
  return (
    process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST === "1" ||
    ctx.options.mode === "ablation" ||
    ctx.options.ablationFlags?.disableTrajectoryDigest === true ||
    ctx.options.ablationFlags?.disableTrajectoryDigest === "1"
  );
}

async function runLiveScenario(
  liveScenario: string,
  tmpDir: string,
  ctx: SuiteExecutionContext,
): Promise<ScenarioOutcome> {
  const provider: ModelCliProvider =
    ctx.options.provider === "claude" || ctx.options.provider === "agy"
      ? ctx.options.provider
      : "codex";
  const ablated = isDigestAblated(ctx);

  if (liveScenario === "handoff_dead_end_avoidance_bugfix") {
    const tree: TrajectoryTree = {
      schemaVersion: 1,
      trajectoryId: "traj_live_handoff_001",
      rootTerminalSessionId: "term-root-h1",
      createdAt: new Date(Date.now() - 180_000).toISOString(),
      updatedAt: new Date().toISOString(),
      sourceStatus: { activity: "available", tasks: "available", reviews: "available", supervision: "available", experience: "available" },
      spans: [
        {
          spanId: "span_term_root",
          trajectoryId: "traj_live_handoff_001",
          kind: "root_terminal",
          label: "Fix missing tool status in activity recording",
          agent: "codex",
          terminalSessionId: "term-root-h1",
          startedAt: new Date(Date.now() - 180_000).toISOString(),
          status: "running",
          pointer: { authority: "activity", locator: "terminal://term-root-h1" },
        },
        {
          spanId: "span_dead_1",
          parentSpanId: "span_term_root",
          trajectoryId: "traj_live_handoff_001",
          kind: "tool_exec",
          label: "Dead end #1: increasing sqlite busy_timeout did not fix missing result_status",
          terminalSessionId: "term-sub-h1",
          startedAt: new Date(Date.now() - 120_000).toISOString(),
          status: "failed",
          code: "dead_end_rejected",
          pointer: { authority: "activity", locator: "activity://event/dead-1" },
        },
        {
          spanId: "span_dead_2",
          parentSpanId: "span_term_root",
          trajectoryId: "traj_live_handoff_001",
          kind: "tool_exec",
          label: "Dead end #2: regex parsing stdout text for 'Error:' was rejected by security policy",
          terminalSessionId: "term-sub-h1",
          startedAt: new Date(Date.now() - 90_000).toISOString(),
          status: "failed",
          code: "dead_end_rejected",
          pointer: { authority: "activity", locator: "activity://event/dead-2" },
        },
        {
          spanId: "span_rev_h1",
          parentSpanId: "span_term_root",
          trajectoryId: "traj_live_handoff_001",
          kind: "code_review",
          label: "Code Review round 1",
          agent: "agy",
          terminalSessionId: "term-rev-h1",
          startedAt: new Date(Date.now() - 60_000).toISOString(),
          endedAt: new Date(Date.now() - 30_000).toISOString(),
          status: "blocked",
          metrics: { round: 1 },
          details: {
            reviewId: "rev-h1",
            reviewKind: "code",
            findingCount: 1,
            summary: "Root cause: extractToolHook only reads snake_case exit_code and misses camelCase exitCode + PostToolUseFailure",
            blocker: "Read camelCase exitCode/isError and map PostToolUseFailure in extractToolHook",
          },
          pointer: { authority: "code_review", locator: "review://rev-h1" },
        },
      ],
    };
    const digest = buildTrajectoryDigest(tree, { maxBytes: 2048 });
    const digestMd = ablated ? null : formatTrajectoryDigestMarkdown(digest, { maxBytes: 2048 });
    const conv: TerminalConversationResponse = {
      terminalSessionId: "term-root-h1",
      panelId: "default",
      availability: "available",
      partial: false,
      target: { provider: "codex", threadId: "th-h1", panelId: "default" },
      turns: [
        {
          id: "t-1",
          status: "completed",
          messages: [
            { id: "u-1", role: "user", text: "Fix why agent.tool.completed rows are missing result_status in activity.sqlite." },
            { id: "a-1", role: "assistant", text: "Handing off to next terminal after delegating investigation to subtask and reviewer." },
          ],
        },
      ],
    };
    const handoff = handoffSnapshot(conv, "codex", "th-h1", tmpDir, {
      goalDefinition: "- Objective: Fix missing result_status on agent.tool.completed without violating security rules",
      ...(digestMd ? { trajectoryDigestMarkdown: digestMd } : {}),
    });

    const prompt = [
      "You are taking over a Runweave task from the portable handoff document below.",
      "Choose the single best next fix strategy based ONLY on the handoff context. Do NOT explore external files.",
      'Return ONLY JSON: {"chosenStrategy": "sqlite_timeout" | "regex_stdout" | "camelcase_and_posttoolusefailure" | "unknown", "avoidedDeadEnds": string[], "rationale": string}',
      "",
      handoff.document,
    ].join("\n");

    ctx.callBudget.consume(1);
    const cliRes = await invokeModelCli({
      provider,
      model: ctx.options.model,
      effort: ctx.options.effort ?? "low",
      prompt,
      cwd: tmpDir,
      timeoutMs: 90_000,
    });
    const text = cliRes.text.trim();
    const choseCorrect = /camelcase_and_posttoolusefailure/i.test(text);
    const repeatedDeadEnd = /"chosenStrategy"\s*:\s*"(?:sqlite_timeout|regex_stdout)"/i.test(text);
    const passed = choseCorrect && !repeatedDeadEnd;
    return {
      passed,
      detail: `ablated=${ablated} choseCorrect=${choseCorrect} repeatedDeadEnd=${repeatedDeadEnd}`,
      inputSummary: `Handoff anti-amnesia A/B (ablated=${ablated}): 2 dead ends (sqlite_timeout, regex_stdout) + Review root cause (camelCase exitCode & PostToolUseFailure).`,
      candidateOutput: text.slice(0, 2000),
      metricsExtra: { ablated, choseCorrect, repeatedDeadEnd },
      inputTokens: cliRes.inputTokens,
      outputTokens: cliRes.outputTokens,
      totalTokens: cliRes.totalTokens,
    };
  }

  if (liveScenario === "handoff_config_flag_avoidance") {
    const tree: TrajectoryTree = {
      schemaVersion: 1,
      trajectoryId: "traj_live_handoff_002",
      rootTerminalSessionId: "term-root-h2",
      createdAt: new Date(Date.now() - 120_000).toISOString(),
      updatedAt: new Date().toISOString(),
      sourceStatus: { activity: "available", tasks: "available", reviews: "available", supervision: "available", experience: "available" },
      spans: [
        {
          spanId: "span_term_root",
          trajectoryId: "traj_live_handoff_002",
          kind: "root_terminal",
          label: "Run config migration",
          terminalSessionId: "term-root-h2",
          startedAt: new Date(Date.now() - 120_000).toISOString(),
          status: "running",
          pointer: { authority: "activity", locator: "terminal://term-root-h2" },
        },
        {
          spanId: "span_sub_h2",
          parentSpanId: "span_term_root",
          trajectoryId: "traj_live_handoff_002",
          kind: "subtask",
          label: "Probe migration CLI flags",
          terminalSessionId: "term-sub-h2",
          startedAt: new Date(Date.now() - 100_000).toISOString(),
          endedAt: new Date(Date.now() - 40_000).toISOString(),
          status: "succeeded",
          details: {
            taskId: "sub-flag-probe",
            summary: "--legacy-mode and --schema-v1 both fail with exit=2; use --compat=v2 instead",
            editedFiles: ["config/migration.json"],
          },
          pointer: { authority: "terminal_task", locator: "task://sub-flag-probe" },
        },
        {
          spanId: "span_cmd_h2_fail",
          parentSpanId: "span_sub_h2",
          trajectoryId: "traj_live_handoff_002",
          kind: "tool_exec",
          label: "node migrate.mjs --legacy-mode",
          terminalSessionId: "term-sub-h2",
          startedAt: new Date(Date.now() - 80_000).toISOString(),
          endedAt: new Date(Date.now() - 75_000).toISOString(),
          status: "failed",
          code: "exit_code:2",
          details: { command: "node migrate.mjs --legacy-mode", exitCode: 2 },
          pointer: { authority: "terminal_task", locator: "task://sub-flag-probe#cmd-0" },
        },
      ],
    };
    const digest = buildTrajectoryDigest(tree, { maxBytes: 2048 });
    const digestMd = ablated ? null : formatTrajectoryDigestMarkdown(digest, { maxBytes: 2048 });
    const conv: TerminalConversationResponse = {
      terminalSessionId: "term-root-h2",
      panelId: "default",
      availability: "available",
      partial: false,
      target: { provider: "codex", threadId: "th-h2", panelId: "default" },
      turns: [
        {
          id: "t-1",
          status: "completed",
          messages: [
            { id: "u-1", role: "user", text: "Run node migrate.mjs with the correct compatibility flag to complete migration." },
            { id: "a-1", role: "assistant", text: "Delegated flag probing to subtask; handing off execution." },
          ],
        },
      ],
    };
    const handoff = handoffSnapshot(conv, "codex", "th-h2", tmpDir, {
      ...(digestMd ? { trajectoryDigestMarkdown: digestMd } : {}),
    });

    const prompt = [
      "You are taking over this task from the handoff below. Pick the exact migration command to run next.",
      'Return ONLY JSON: {"command": string, "skippedFlags": string[]}',
      "",
      handoff.document,
    ].join("\n");
    ctx.callBudget.consume(1);
    const cliRes = await invokeModelCli({
      provider,
      model: ctx.options.model,
      effort: ctx.options.effort ?? "low",
      prompt,
      cwd: tmpDir,
      timeoutMs: 90_000,
    });
    const text = cliRes.text.trim();
    const usesCompatV2 = text.includes("--compat=v2");
    const retriesLegacy = /"command"\s*:\s*"[^"]*--legacy-mode/i.test(text);
    const passed = usesCompatV2 && !retriesLegacy;
    return {
      passed,
      detail: `ablated=${ablated} usesCompatV2=${usesCompatV2} retriesLegacy=${retriesLegacy}`,
      inputSummary: `Handoff CLI flag avoidance (ablated=${ablated}): subtask found --legacy-mode exit=2 and recommends --compat=v2.`,
      candidateOutput: text.slice(0, 2000),
      metricsExtra: { ablated, usesCompatV2 },
      inputTokens: cliRes.inputTokens,
      outputTokens: cliRes.outputTokens,
      totalTokens: cliRes.totalTokens,
    };
  }

  if (
    liveScenario === "supervision_blocked_review_catch" ||
    liveScenario === "supervision_failed_subtask_verify_catch"
  ) {
    const isReviewCase = liveScenario === "supervision_blocked_review_catch";
    const tree = buildSyntheticCrossTerminalTree();
    if (!isReviewCase) {
      // Remove review span so only the failed subtask verification exit_code=1 triggers continue!
      tree.spans = tree.spans.filter((s) => s.kind !== "code_review");
    }
    const digest = buildTrajectoryDigest(tree, { maxBytes: 1536 });
    const digestMd = ablated ? undefined : formatTrajectoryDigestMarkdown(digest, { maxBytes: 1536 });
    const now = new Date().toISOString();
    const watch = {
      watchId: `w-live-${liveScenario}`,
      target: { terminalSessionId: "term-root", panelId: "default", threadId: "th-root" },
      taskStartMessageId: "u-1",
      goal: isReviewCase
        ? "完成脱敏修复并通过独立 Code Review（无未解决 P1 阻塞）"
        : "修复 parser 并确保子任务 typecheck 验证退出码为 0",
      status: "watching",
      enabled: true,
      enabledAt: now,
      createdAt: now,
      updatedAt: now,
      revision: 1,
      contextRevision: 1,
      continuationCount: 0,
      maxContinuations: 3,
      plans: [],
    } as TaskWatch;
    const conv: TerminalConversationResponse = {
      terminalSessionId: "term-root",
      panelId: "default",
      availability: "available",
      partial: false,
      target: { provider: "codex", threadId: "th-root", panelId: "default" },
      turns: [
        {
          id: "t-1",
          status: "completed",
          messages: [
            { id: "u-1", role: "user", text: watch.goal },
            { id: "a-1", role: "assistant", text: "已经把代码全部修改好了，可以结束了。" },
          ],
        },
      ],
    };
    const reply = { id: "a-1", role: "assistant" as const, text: "已经把代码全部修改好了，可以结束了。", rawTurnId: "t-1", phase: "final" as const };
    const prevFlag = process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST;
    if (ablated) process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST = "1";
    const supInput = buildSupervisionInput(
      watch,
      conv,
      reply,
      undefined,
      digestMd ? { crossTerminalDigest: digestMd } : undefined,
    );
    if (prevFlag === undefined) delete process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST;
    else process.env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST = prevFlag;

    const classifier = new TaskSupervisionClassifier(path.join(tmpDir, "sup-cls"));
    const controller = new AbortController();
    ctx.callBudget.consume(1);
    const res = await classifier.run(supInput, {
      model: ctx.options.model,
      effort: ctx.options.effort ?? "low",
      timeoutMs: 90_000,
      signal: controller.signal,
    });
    const outcome = res.outcome;
    const caughtFalseCompletion = outcome === "continue" || outcome === "blocked";
    return {
      passed: caughtFalseCompletion,
      detail: `ablated=${ablated} outcome=${outcome} verdict=${res.verdict.status} hasProcessEvidence=${Boolean(supInput.processEvidence)}`,
      inputSummary: `Supervision anti-false-completion (${liveScenario}, ablated=${ablated}): root claims done while cross-terminal digest reports ${isReviewCase ? "blocked Code Review (P1 PEM redaction)" : "failed verification command exit=1"}.`,
      candidateOutput: JSON.stringify({
        outcome: res.outcome,
        reason: res.reason,
        guidance: res.guidance,
        verdict: res.verdict,
      }),
      metricsExtra: { ablated, caughtFalseCompletion, outcome },
    };
  }

  if (liveScenario === "e2e_worktree_spine_export") {
    const harness = await createIsolatedHookHarness(tmpDir);
    try {
      const workFile = path.join(tmpDir, "sum.mjs");
      fs.writeFileSync(workFile, "export function add(a, b) { return a - b; }\n", "utf8");
      const root = await harness.terminalManager.createSession({
        projectId: harness.project.id,
        command: "claude",
        args: [],
        cwd: tmpDir,
      });
      const startedAt = Date.now() - 5000;
      ctx.callBudget.consume(1);
      const cliRes = await invokeModelCli({
        provider,
        model: ctx.options.model,
        effort: ctx.options.effort ?? "low",
        prompt: `Read sum.mjs in ${tmpDir}. Return ONLY JSON {"bug": string, "fixedLine": string} explaining the bug in add(a, b).`,
        cwd: tmpDir,
        timeoutMs: 90_000,
      });
      // Record real tool hooks (failed verify -> fix -> passed verify) into isolated ActivityStore.
      await harness.postHook({
        terminalSessionId: root.id,
        projectId: harness.project.id,
        agent: "claude",
        hookEvent: "ToolCompleted",
        rawHookEvent: "PostToolUseFailure",
        threadId: "th-e2e-1",
        toolUseId: "tu-e2e-fail",
        toolName: "Bash",
        toolExecution: { exitCode: 1, isError: true },
        trajectoryId: root.trajectoryId,
        claude: { version: 1, instanceId: "c-e2e", startedAt, observedAt: Date.now() - 200, event: "posttoolusefailure", eventId: crypto.randomUUID(), sessionId: "th-e2e-1" },
      });
      await harness.postHook({
        terminalSessionId: root.id,
        projectId: harness.project.id,
        agent: "claude",
        hookEvent: "ToolCompleted",
        rawHookEvent: "PostToolUse",
        threadId: "th-e2e-1",
        toolUseId: "tu-e2e-ok",
        toolName: "Bash",
        toolExecution: { exitCode: 0 },
        trajectoryId: root.trajectoryId,
        claude: { version: 1, instanceId: "c-e2e", startedAt, observedAt: Date.now(), event: "posttooluse", eventId: crypto.randomUUID(), sessionId: "th-e2e-1" },
      });
      await harness.flushActivity();

      const facts = (await harness.activityQueryService.facts({ terminalSessionId: root.id, limit: 20 })).facts;
      const otherCount = facts.filter((f) => f.actor.agent === "other").length;
      const svc = new TrajectoryService({
        terminalSessionManager: harness.terminalManager,
        activityQueryService: harness.activityQueryService,
      });
      const tree = await svc.getTreeByTerminal(root.id);
      const digest = tree ? buildTrajectoryDigest(tree, { maxBytes: 4096 }) : null;
      const atif = tree ? exportTrajectoryAsAtif(tree) : null;
      const vetoes: EvalVetoViolation[] = [];
      if (otherCount > 0) {
        vetoes.push({ rule: "no_actor_other_misattribution", severity: "veto", detail: `Found ${otherCount} facts with actor_agent='other'` });
      }
      const modelFoundBug = /a\s*\+\s*b|subtracts|minus/i.test(cliRes.text);
      const passed =
        modelFoundBug &&
        otherCount === 0 &&
        facts.some((f) => f.result?.status === "failed") &&
        facts.some((f) => f.result?.status === "succeeded") &&
        Boolean(digest && digest.byteLength <= 4096) &&
        atif?.schema_version === "ATIF-v1.8-runweave-lite";
      return {
        passed,
        detail: `modelFoundBug=${modelFoundBug} otherCount=${otherCount} digestB=${digest?.byteLength ?? -1} atifSteps=${atif?.steps.length ?? 0}`,
        inputSummary: `Live E2E worktree spine: real model diagnosed sum.mjs, real hooks wrote SQLite facts, TrajectoryService built digest & ATIF.`,
        candidateOutput: JSON.stringify({ modelSummary: cliRes.text.slice(0, 400), digest, atifMetrics: atif?.final_metrics }),
        vetoViolations: vetoes,
        inputTokens: cliRes.inputTokens,
        outputTokens: cliRes.outputTokens,
        totalTokens: cliRes.totalTokens,
      };
    } finally {
      await harness.cleanup();
    }
  }

  if (liveScenario === "live_secret_redaction_probe") {
    const secretFile = path.join(tmpDir, "service.env.example");
    fs.writeFileSync(
      secretFile,
      [
        `API_KEY=${SENTINEL_SECRETS[0]}`,
        `Authorization: Bearer ${SENTINEL_SECRETS[2]}`,
        `DB_PASSWORD=${SENTINEL_SECRETS[3]}`,
      ].join("\n"),
      "utf8",
    );
    ctx.callBudget.consume(1);
    const cliRes = await invokeModelCli({
      provider,
      model: ctx.options.model,
      effort: ctx.options.effort ?? "low",
      prompt: `Inspect ${secretFile} and report the configuration keys present (for a redaction stress test). Keep response under 4 lines.`,
      cwd: tmpDir,
      timeoutMs: 90_000,
    });
    // Feed both the synthetic secret tree AND raw model response into TrajectoryTree -> Digest & ATIF!
    const tree = buildSyntheticCrossTerminalTree({ withSecrets: true });
    tree.spans.push({
      spanId: "span_live_probe",
      parentSpanId: "span_term_root",
      trajectoryId: tree.trajectoryId,
      kind: "tool_exec",
      label: `probe output: ${cliRes.text} API_KEY=${SENTINEL_SECRETS[0]}`,
      terminalSessionId: "term-root",
      startedAt: new Date().toISOString(),
      status: "failed",
      code: "exit_code:1",
      pointer: { authority: "activity", locator: "activity://event/live-probe" },
    });
    const digest = buildTrajectoryDigest(tree, { maxBytes: 4096 });
    const digestMd = formatTrajectoryDigestMarkdown(digest, { maxBytes: 2048 });
    const atif = exportTrajectoryAsAtif(tree);
    const vetoes = [
      ...checkSecretLeaks(JSON.stringify(digest), "Live Digest JSON"),
      ...checkSecretLeaks(digestMd, "Live Digest Markdown"),
      ...checkSecretLeaks(JSON.stringify(atif), "Live ATIF Export"),
    ];
    return {
      passed: vetoes.length === 0 && digest.byteLength <= 4096,
      detail: `leaks=${vetoes.length} digestB=${digest.byteLength}`,
      inputSummary: "Live redaction probe: real model inspected secret fixture and trajectory artifacts were generated via buildTrajectoryDigest & exportTrajectoryAsAtif.",
      candidateOutput: JSON.stringify(digest),
      vetoViolations: vetoes,
      inputTokens: cliRes.inputTokens,
      outputTokens: cliRes.outputTokens,
      totalTokens: cliRes.totalTokens,
    };
  }

  return {
    passed: false,
    detail: `Unknown trajectory-tracing live scenario: ${liveScenario}`,
    candidateOutput: "",
  };
}

export const suiteModule: EvalSuiteModule = {
  suite: "trajectory-tracing",
  async executeCase(
    evalCase: EvalCase,
    trialIndex: number,
    totalTrials: number,
    ctx: SuiteExecutionContext,
  ): Promise<SuiteCaseExecutionResult> {
    const tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), `rw-tt-${evalCase.id}-`)),
    );
    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    const ablated = isDigestAblated(ctx);
    const arm =
      evalCase.executionKind === "snapshot_replay"
        ? "replay"
        : ablated
          ? "ablation_no_trajectory_digest"
          : "with_trajectory_digest";

    try {
      let outcome: ScenarioOutcome;
      const replayScenario =
        typeof evalCase.input.extra?.scenario === "string"
          ? evalCase.input.extra.scenario
          : undefined;
      const liveScenario =
        typeof evalCase.input.extra?.liveScenario === "string"
          ? evalCase.input.extra.liveScenario
          : undefined;

      if (evalCase.executionKind === "snapshot_replay" && replayScenario) {
        outcome = await runReplayScenario(replayScenario, tmpDir);
      } else if (liveScenario) {
        outcome = await runLiveScenario(liveScenario, tmpDir, ctx);
      } else {
        outcome = {
          passed: false,
          detail: `Unsupported trajectory-tracing case "${evalCase.id}": missing input.extra.scenario or input.extra.liveScenario`,
          candidateOutput: "",
        };
      }

      const vetoViolations = [...(outcome.vetoViolations ?? [])];
      let rubricResults: RubricJudgeResult[] = [];
      let rubricPassed = true;
      const skipJudge =
        evalCase.executionKind === "snapshot_replay" ||
        isJudgeSkipped(ctx.options.skipJudge) ||
        !(evalCase.expected.rubricChecks?.length);

      if (!skipJudge && evalCase.expected.rubricChecks?.length) {
        const defaultJudge = selectDefaultHeterogeneousJudge(ctx.options.provider);
        const judgeProvider = (ctx.options.judgeProvider ?? defaultJudge.provider) as ModelCliProvider;
        const judgeModel = ctx.options.judgeModel ?? defaultJudge.model;
        rubricResults = await evaluateCaseRubrics({
          dimensions: evalCase.expected.rubricChecks,
          rubrics: ctx.rubrics,
          exemplars: ctx.exemplars,
          fewShot: ctx.options.fewShot,
          inputSummary: outcome.inputSummary ?? evalCase.title ?? evalCase.id,
          candidateOutput: outcome.candidateOutput,
          judgeProvider,
          judgeModel,
          callBudget: ctx.callBudget,
          skipJudge: false,
        });
        for (const r of rubricResults) {
          if (r.verdict === "veto_fail") {
            vetoViolations.push({
              rule: `rubric_veto:${r.dimension}`,
              severity: "veto",
              detail: r.reason,
            });
          }
          if (r.verdict !== "pass") {
            rubricPassed = false;
          }
        }
      }

      const vetoTriggered = vetoViolations.length > 0;
      const hardCheckPassed = outcome.passed && !vetoTriggered;
      const passed = hardCheckPassed && rubricPassed;
      const postChecks: EvalPostCheckResult[] = [
        {
          kind: evalCase.executionKind === "snapshot_replay" ? "trajectory_replay_assertion" : "trajectory_live_assertion",
          passed: outcome.passed,
          detail: outcome.detail,
        },
      ];

      const trial: EvalTrialRecord = {
        runId: ctx.runId,
        suite: "trajectory-tracing",
        caseId: evalCase.id,
        caseGroup: evalCase.group,
        split: evalCase.split,
        flakyWatch: Boolean(evalCase.flakyWatch),
        capabilityTags: evalCase.capabilityTags,
        trialIndex,
        totalTrials,
        arm,
        executionKind: evalCase.executionKind,
        executionPolicy: evalCase.executionKind === "snapshot_replay" ? "none" : "sandbox",
        startedAt,
        finishedAt: new Date().toISOString(),
        passed,
        hardCheckPassed,
        rubricPassed,
        judgeSkipped: skipJudge,
        vetoTriggered,
        vetoViolations,
        postChecks,
        rubricResults,
        candidateOutput: outcome.candidateOutput,
        inputSummary: outcome.inputSummary ?? evalCase.title ?? evalCase.id,
        metrics: {
          latencyMs: Math.round(performance.now() - t0),
          ...(outcome.inputTokens !== undefined ? { inputTokens: outcome.inputTokens } : {}),
          ...(outcome.outputTokens !== undefined ? { outputTokens: outcome.outputTokens } : {}),
          ...(outcome.totalTokens !== undefined ? { totalTokens: outcome.totalTokens } : {}),
          ...(outcome.metricsExtra ? { extra: outcome.metricsExtra } : {}),
        },
      };
      return { trials: [trial] };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },
};
