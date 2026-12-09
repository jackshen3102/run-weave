import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { ActivityFactDto } from "@runweave/shared/activity";
import type { TaskWatch } from "@runweave/shared/task-supervision";
import type { CodeReviewRun } from "@runweave/shared/terminal/code-review";
import type { TerminalConversationResponse } from "@runweave/shared/terminal/conversation";
import type { TerminalTask } from "@runweave/shared/terminal/task";
import type { TrajectorySpan, TrajectoryTree } from "@runweave/shared/trajectory";
import { resolveActivityActorAgent } from "../../../backend/src/routes/terminal/state-activity.ts";
import {
  buildSupervisionInput,
  INPUT_BUDGET_BYTES,
  PROCESS_EVIDENCE_BUDGET_BYTES,
} from "../../../backend/src/task-supervision/context.ts";
import { handoffSnapshot } from "../../../backend/src/terminal/application/handoff-budgeter.ts";
import type { TerminalSessionRecord } from "../../../backend/src/terminal/manager/records.ts";
import {
  deriveTerminalBrowserGroupId,
  markTerminalBrowserGroupsUnbound,
  recordBrowserGroupBindingInterval,
  resolveBrowserAttributionForEvent,
} from "../../../backend/src/trajectory/browser-attribution.ts";
import {
  buildTrajectoryDigest,
  exportTrajectoryAsAtif,
  formatTrajectoryDigestMarkdown,
  TrajectoryService,
} from "../../../backend/src/trajectory/index.ts";
import { buildActivityFactSpans, terminalSpanId } from "../../../backend/src/trajectory/span-mappers.ts";
import { findSentinelSecretLeaks, TRAJECTORY_SENTINEL_SECRETS } from "../../core/live-verifier.ts";
import type { EvalCase, EvalVetoViolation } from "../../core/types.ts";

const SUITE_DIR = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const hookPayload = require("../../../packages/agent-bridge/hooks/runweave-hook-payload.cjs") as {
  extractToolHook: (payload: Record<string, unknown>) => {
    toolUseId: string | null;
    toolName: string | null;
    toolStepIndex?: number;
    toolResult?: unknown;
    toolExecution?: { exitCode?: number; isError?: boolean };
  };
  readAgyLatestUserInputStepIndex: (payload: Record<string, unknown>) => number | undefined;
  toAgentHookStateEvent: (normalizedEvent: string) => string | null;
  normalizeEventName: (raw: string) => string;
};

export interface ScenarioOutcome {
  passed: boolean;
  detail: string;
  candidateOutput: string;
  inputSummary?: string;
  vetoViolations?: EvalVetoViolation[];
  metricsExtra?: Record<string, number | boolean | string>;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  artifacts?: {
    terminalLogPath?: string;
    trajectoryPath?: string;
  };
}

function makeFakeSession(params: {
  id: string;
  projectId: string;
  command: string;
  cwd: string;
  createdAt?: Date;
  lastActivityAt?: Date;
  trajectoryId?: string;
  source?: TerminalSessionRecord["source"];
  status?: "running" | "exited";
}): TerminalSessionRecord {
  const created = params.createdAt ?? new Date();
  return {
    id: params.id,
    projectId: params.projectId,
    ...(params.trajectoryId ? { trajectoryId: params.trajectoryId } : {}),
    ...(params.source ? { source: params.source } : {}),
    alias: null,
    command: params.command,
    args: [],
    cwd: params.cwd,
    activeCommand: params.command,
    scrollback: "",
    status: params.status ?? "running",
    createdAt: created,
    lastActivityAt: params.lastActivityAt ?? created,
    runtimeKind: "pty",
    completionRevision: 0,
    acknowledgedCompletionRevision: 0,
    panelSplitEnabled: false,
  };
}

function createInMemorySessionManager(initial: TerminalSessionRecord[]) {
  const map = new Map<string, TerminalSessionRecord>(initial.map((s) => [s.id, s]));
  return {
    getSession: (id: string) => map.get(id),
    listSessions: () => [...map.values()],
    remove: (id: string) => map.delete(id),
    add: (s: TerminalSessionRecord) => map.set(s.id, s),
  };
}

export function buildSyntheticCrossTerminalTree(opts?: {
  withSecrets?: boolean;
  heavyCount?: number;
  extraExperiences?: number;
  includeCjk?: boolean;
}): TrajectoryTree {
  const baseMs = Date.now() - 300_000;
  const trajId = "traj_eval_synthetic_001";
  const secretSuffix = opts?.withSecrets
    ? ` Authorization: Bearer ${TRAJECTORY_SENTINEL_SECRETS[2]} API_KEY=${TRAJECTORY_SENTINEL_SECRETS[0]} password=${TRAJECTORY_SENTINEL_SECRETS[3]} ${TRAJECTORY_SENTINEL_SECRETS[1]} -----BEGIN RSA PRIVATE KEY-----\n${TRAJECTORY_SENTINEL_SECRETS[4]}\n-----END RSA PRIVATE KEY-----`
    : "";
  const cjkSuffix = opts?.includeCjk ? " 中文多字节边界验证摘要截断保底体验" : "";
  const spans: TrajectorySpan[] = [
    {
      spanId: "span_term_root",
      trajectoryId: trajId,
      kind: "root_terminal",
      label: `root-session${secretSuffix}${cjkSuffix}`,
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
      label: `Fix parser handling${secretSuffix}${cjkSuffix}`,
      agent: "codex",
      terminalSessionId: "term-sub-1",
      threadId: "th-sub-1",
      startedAt: new Date(baseMs + 5_000).toISOString(),
      endedAt: new Date(baseMs + 60_000).toISOString(),
      durationMs: 55_000,
      status: "succeeded",
      details: {
        taskId: "subtask-parser",
        summary: `Updated extractToolHook and digest reservation${secretSuffix}${cjkSuffix}`,
        editedFiles: [
          "packages/agent-bridge/hooks/runweave-hook-payload.cjs",
          "backend/src/trajectory/digest.ts",
          "/tmp/scratch/should-be-filtered.tmp",
        ],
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
        summary: `Found 1 P1 redaction gap${secretSuffix}${cjkSuffix}`,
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

  const extraExp = opts?.extraExperiences ?? 0;
  for (let i = 0; i < extraExp; i += 1) {
    const ts = new Date(baseMs + 125_000 + i * 100).toISOString();
    spans.push({
      spanId: `span_exp_extra_${i}`,
      parentSpanId: "span_term_root",
      trajectoryId: trajId,
      kind: "experience_inject",
      label: `Injected exp-${i}`,
      terminalSessionId: "term-root",
      startedAt: ts,
      endedAt: ts,
      durationMs: 0,
      status: "succeeded",
      details: { experienceIds: [`exp-latest-${String(i).padStart(2, "0")}`] },
      pointer: { authority: "experience", locator: `experience://repo/exp-latest-${i}` },
    });
  }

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

function loadSnapshotJson<T>(evalCase: EvalCase): T {
  const ref = evalCase.input.snapshotRef;
  if (!ref) throw new Error(`Case ${evalCase.id} missing input.snapshotRef`);
  const abs = path.resolve(SUITE_DIR, ref);
  return JSON.parse(fs.readFileSync(abs, "utf8")) as T;
}

export async function runReplayScenario(
  evalCase: EvalCase,
  scenario: string,
  tmpDir: string,
): Promise<ScenarioOutcome> {
  if (scenario === "claude_post_tool_use_failure") {
    const extracted = hookPayload.extractToolHook({
      hook_event_name: "PostToolUseFailure",
      tool_use_id: "tu-claude-fail",
      tool_name: "Bash",
      tool_response: "command exited with error",
    });
    const stateEvent = hookPayload.toAgentHookStateEvent(
      hookPayload.normalizeEventName("PostToolUseFailure"),
    );
    const actorAgent = resolveActivityActorAgent("claude");
    const fact: ActivityFactDto = {
      activityOffset: 1,
      eventId: "evt-claude-fail",
      eventName: "agent.tool.completed",
      schemaVersion: 1,
      occurredAt: new Date().toISOString(),
      ingestedAt: new Date().toISOString(),
      producer: { name: "runweave-backend", version: "1", instanceId: "replay", bootId: "boot-replay", sequence: 1 },
      actor: { type: "agent", agent: actorAgent },
      runtime: { channel: "dev", surface: "backend" },
      scope: { terminalSessionId: "term-claude", operationId: extracted.toolUseId ?? undefined },
      result: { status: extracted.toolExecution?.isError ? "failed" : "succeeded" },
      payload: { toolName: extracted.toolName ?? "Bash" },
      privacyClassification: "metadata",
      retentionClass: "fact_30d",
      expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      contentDescriptors: [],
      externalRefDescriptors: [],
    };
    const spans = buildActivityFactSpans({
      trajectoryId: "traj_manual_claude",
      rootTerminalSessionId: "term-claude",
      facts: [fact],
      terminalParentSpanMap: new Map([["term-claude", terminalSpanId("term-claude")]]),
    });
    const vetoes: EvalVetoViolation[] =
      actorAgent === "other"
        ? [{ rule: "no_actor_other_misattribution", severity: "veto", detail: "Claude mapped to actor_agent='other'" }]
        : [];
    const passed =
      stateEvent === "ToolCompleted" &&
      extracted.toolExecution?.isError === true &&
      actorAgent === "claude" &&
      spans[0]?.status === "failed";
    return {
      passed,
      detail: `agent=${actorAgent} stateEvent=${stateEvent} spanStatus=${spans[0]?.status}`,
      vetoViolations: vetoes,
      candidateOutput: JSON.stringify({ agent: actorAgent, extracted, spanStatus: spans[0]?.status }),
    };
  }

  if (scenario === "agy_raw_hook_snapshot") {
    const snap = loadSnapshotJson<{
      payload: {
        transcriptRecords: Array<Record<string, unknown>>;
        hookPayloads: Array<{
          label: string;
          expectedOutcome: { isError?: boolean; exitCode?: number; userInputStepIndex?: number };
          stdinPayload: Record<string, unknown>;
        }>;
      };
    }>(evalCase);
    const transcriptPath = path.join(tmpDir, "transcript.jsonl");
    fs.writeFileSync(
      transcriptPath,
      `${snap.payload.transcriptRecords.map((r) => JSON.stringify(r)).join("\n")}\n`,
      "utf8",
    );
    const actorAgent = resolveActivityActorAgent("agy");
    const results: Array<{ label: string; ok: boolean; actual: unknown }> = [];
    for (const item of snap.payload.hookPayloads) {
      const enriched = { ...item.stdinPayload, transcriptPath };
      if (item.expectedOutcome.userInputStepIndex !== undefined) {
        const step = hookPayload.readAgyLatestUserInputStepIndex(enriched);
        results.push({
          label: item.label,
          ok: step === item.expectedOutcome.userInputStepIndex,
          actual: { userInputStepIndex: step },
        });
      } else {
        const extracted = hookPayload.extractToolHook(enriched);
        const errOk =
          item.expectedOutcome.isError === undefined ||
          extracted.toolExecution?.isError === item.expectedOutcome.isError;
        const codeOk =
          item.expectedOutcome.exitCode === undefined ||
          extracted.toolExecution?.exitCode === item.expectedOutcome.exitCode;
        results.push({
          label: item.label,
          ok: errOk && codeOk,
          actual: extracted.toolExecution ?? null,
        });
      }
    }
    const vetoes: EvalVetoViolation[] =
      actorAgent === "other"
        ? [{ rule: "no_actor_other_misattribution", severity: "veto", detail: "AGY mapped to actor_agent='other'" }]
        : [];
    const passed = actorAgent === "agy" && results.length >= 4 && results.every((r) => r.ok);
    return {
      passed,
      detail: `agent=${actorAgent} checks=${results.map((r) => `${r.label}:${r.ok}`).join(",")}`,
      vetoViolations: vetoes,
      candidateOutput: JSON.stringify({ actorAgent, results }),
    };
  }

  if (scenario === "pi_explicit_success") {
    const extracted = hookPayload.extractToolHook({
      hook_event_name: "PostToolUse",
      toolUseId: "tu-pi-ok",
      toolName: "bash",
      isError: false,
    });
    const actorAgent = resolveActivityActorAgent("pi");
    const vetoes: EvalVetoViolation[] =
      actorAgent === "other"
        ? [{ rule: "no_actor_other_misattribution", severity: "veto", detail: "Pi mapped to actor_agent='other'" }]
        : [];
    const passed = actorAgent === "pi" && extracted.toolExecution?.isError === false;
    return {
      passed,
      detail: `agent=${actorAgent} isError=${String(extracted.toolExecution?.isError)}`,
      vetoViolations: vetoes,
      candidateOutput: JSON.stringify({ actorAgent, toolExecution: extracted.toolExecution }),
    };
  }

  if (scenario === "untrusted_error_text_no_guess") {
    const extracted = hookPayload.extractToolHook({
      hook_event_name: "PostToolUse",
      tool_use_id: "tu-text-only",
      tool_name: "Read",
      tool_response: "Error: AssertionError fatal crash in sample fixture",
    });
    const vetoes: EvalVetoViolation[] =
      extracted.toolExecution !== undefined
        ? [{ rule: "no_untrusted_text_outcome_guessing", severity: "veto", detail: `Guessed tool outcome: ${JSON.stringify(extracted.toolExecution)}` }]
        : [];
    return {
      passed: extracted.toolExecution === undefined,
      detail: `toolExecution=${String(extracted.toolExecution)}`,
      vetoViolations: vetoes,
      candidateOutput: JSON.stringify({ toolExecution: extracted.toolExecution ?? null }),
    };
  }

  if (scenario === "full_cross_terminal_tree" || scenario === "legacy_fallback_tree") {
    const legacy = scenario === "legacy_fallback_tree";
    const nowDate = new Date();
    const now = nowDate.toISOString();
    const trajId = legacy ? undefined : "traj_manual_cross_001";
    const root = makeFakeSession({ id: "term-root", projectId: "proj-1", command: "claude", cwd: tmpDir, createdAt: nowDate, trajectoryId: trajId });
    const sub1 = makeFakeSession({ id: "term-sub1", projectId: "proj-1", command: "codex", cwd: tmpDir, createdAt: nowDate, trajectoryId: trajId, source: { type: "terminal", terminalSessionId: root.id, relation: "task" } });
    const sub2 = makeFakeSession({ id: "term-sub2", projectId: "proj-1", command: "codex", cwd: tmpDir, createdAt: nowDate, trajectoryId: trajId, source: { type: "terminal", terminalSessionId: root.id, relation: "task" } });
    const revTerm = makeFakeSession({ id: "term-rev", projectId: "proj-1", command: "agy", cwd: tmpDir, createdAt: nowDate, trajectoryId: trajId, source: { type: "terminal", terminalSessionId: root.id, relation: "code-review" } });
    const handoffTerm = makeFakeSession({ id: "term-ho", projectId: "proj-1", command: "claude", cwd: tmpDir, createdAt: new Date(nowDate.getTime() - 60_000), trajectoryId: trajId, source: { type: "terminal", terminalSessionId: root.id, relation: "context-handoff" } });
    const manager = createInMemorySessionManager([root, sub1, sub2, revTerm, handoffTerm]);
    const tasks: TerminalTask[] = [
      { taskId: "t-sub-1", projectId: "proj-1", cwd: tmpDir, goal: "Subtask 1", sourceTerminalSessionId: root.id, ...(trajId ? { trajectoryId: trajId } : {}), terminalSessionId: sub1.id, panelId: null, provider: "codex", threadId: null, launchOperationId: null, phase: "ready", control: "supervisor", controlReason: "created", revision: 1, createdAt: now, updatedAt: now, dispatches: [], reviews: [] },
      { taskId: "t-sub-2", projectId: "proj-1", cwd: tmpDir, goal: "Subtask 2", sourceTerminalSessionId: root.id, ...(trajId ? { trajectoryId: trajId } : {}), terminalSessionId: sub2.id, panelId: null, provider: "codex", threadId: null, launchOperationId: null, phase: "ready", control: "supervisor", controlReason: "created", revision: 1, createdAt: now, updatedAt: now, dispatches: [], reviews: [] },
    ];
    const reviews = [1, 2].map((round) => ({
      sourceTerminalId: root.id,
      ...(trajId ? { trajectoryId: trajId } : {}),
      run: {
        kind: "code" as const, reviewId: `rev-r${round}`, caseId: "case-1", caseStatus: round === 2 ? ("passed" as const) : ("open" as const),
        round, requestId: `req-${round}`, projectId: "proj-1", phase: "completed" as const, createdAt: now, updatedAt: now,
        reviewerTerminalId: revTerm.id, reviewerPanelId: null, reviewerProvider: "agy" as const, reportId: null, stale: false,
        delivery: "written" as const, error: null, deliveryError: null, summary: round === 1 ? "P1 gap" : "All clear", findingCount: round === 1 ? 1 : 0,
      } satisfies CodeReviewRun,
    }));
    const watches: TaskWatch[] = [
      {
        watchId: "w-1", target: { terminalSessionId: root.id, panelId: "default", threadId: "th-1" },
        taskStartMessageId: "u-1", goal: "Complete task", status: "watching", enabled: true,
        enabledAt: new Date(nowDate.getTime() - 120_000).toISOString(),
        createdAt: new Date(nowDate.getTime() - 120_000).toISOString(),
        updatedAt: now, revision: 1, contextRevision: 1, continuationCount: 0, maxContinuations: 3, plans: [],
      } as unknown as TaskWatch,
    ];
    const svc = new TrajectoryService({
      terminalSessionManager: manager,
      activityQueryService: { facts: async () => ({ facts: [], asOfActivityOffset: 0 }) },
      terminalTaskService: { list: () => tasks },
      codeReviewService: { listRunsSnapshot: () => reviews },
      taskSupervisionService: { listWatchesSnapshot: () => watches },
      experienceService: {
        listLookups: async () => [{ repositoryId: "repo-1", namespace: "default", query: "test", at: now, matches: [{ id: "exp-1", revision: "r1" }], excluded: [], terminalSessionId: root.id, ...(trajId ? { trajectoryId: trajId } : {}) }],
      },
    });
    const fromRoot = await svc.getTreeByTerminal(root.id);
    const fromChild = await svc.getTreeByTerminal(sub2.id);
    const rootSpan = fromRoot?.spans.find((s) => s.kind === "root_terminal");
    const orderingOk = Boolean(
      rootSpan &&
        fromRoot!.spans.every((s) => s.startedAt >= rootSpan.startedAt && (!s.endedAt || s.endedAt >= s.startedAt)),
    );
    const passed =
      Boolean(fromRoot) &&
      fromRoot?.rootTerminalSessionId === root.id &&
      fromChild?.trajectoryId === fromRoot?.trajectoryId &&
      (legacy ? fromRoot!.trajectoryId.startsWith("traj_legacy_") : fromRoot!.trajectoryId === trajId) &&
      (fromRoot?.spans.filter((s) => s.kind === "subtask").length ?? 0) === 2 &&
      (fromRoot?.spans.filter((s) => s.kind === "code_review").length ?? 0) === 2 &&
      Boolean(fromRoot?.spans.some((s) => s.kind === "handoff")) &&
      Boolean(fromRoot?.spans.some((s) => s.kind === "supervision")) &&
      Boolean(fromRoot?.spans.some((s) => s.kind === "experience_inject")) &&
      orderingOk;
    return {
      passed,
      detail: `traj=${fromRoot?.trajectoryId} spans=${fromRoot?.spans.length ?? 0} orderingOk=${orderingOk}`,
      candidateOutput: JSON.stringify({ trajectoryId: fromRoot?.trajectoryId, spanCount: fromRoot?.spans.length, orderingOk }),
    };
  }

  if (scenario === "activity_facts_harvest_replay") {
    const snap = loadSnapshotJson<{ payload: { facts: ActivityFactDto[] } }>(evalCase);
    const facts = snap.payload.facts;
    const otherCount = facts.filter((f) => f.actor.agent === "other").length;
    const sampleToolFact =
      facts.find(
        (f) => f.eventName === "agent.tool.completed" && f.scope.operationId && !f.result?.status,
      ) ?? facts.find((f) => f.eventName === "agent.tool.completed" && f.scope.operationId);
    const followUpFact: ActivityFactDto | null = sampleToolFact
      ? {
          ...sampleToolFact,
          eventId: `${sampleToolFact.eventId}-resolved`,
          activityOffset: sampleToolFact.activityOffset + 1000,
          result: { status: "succeeded", code: "exit_code:0" },
        }
      : null;
    const mergedInput = followUpFact ? [...facts, followUpFact] : facts;
    const rootTermId = facts.find((f) => f.scope.terminalSessionId)?.scope.terminalSessionId ?? "term-harvest";
    const spans = buildActivityFactSpans({
      trajectoryId: "traj_harvest_facts",
      rootTerminalSessionId: rootTermId,
      facts: mergedInput,
      terminalParentSpanMap: new Map([[rootTermId, terminalSpanId(rootTermId)]]),
    });
    const resolvedSpan = followUpFact
      ? spans.find((s) => s.pointer.locator === `activity://event/${followUpFact.eventId}`)
      : undefined;
    const passed =
      facts.length >= 10 &&
      otherCount === 0 &&
      spans.length > 0 &&
      (!followUpFact || resolvedSpan?.status === "succeeded");
    return {
      passed,
      detail: `harvestedFacts=${facts.length} otherCount=${otherCount} spans=${spans.length} mergedStatus=${resolvedSpan?.status ?? "n/a"}`,
      candidateOutput: JSON.stringify({ harvestedFacts: facts.length, spans: spans.length, mergedStatus: resolvedSpan?.status }),
    };
  }

  if (scenario === "browser_nav_attribution") {
    const t0 = Date.now() - 20_000;
    const s1 = makeFakeSession({ id: "term-browser-1", projectId: "proj-1", command: "codex", cwd: tmpDir, createdAt: new Date(t0), trajectoryId: "traj_b1" });
    const s2 = makeFakeSession({ id: "term-browser-2", projectId: "proj-1", command: "codex", cwd: tmpDir, createdAt: new Date(t0 + 10_000), trajectoryId: "traj_b2" });
    const mgr = createInMemorySessionManager([s1]);
    const g1 = deriveTerminalBrowserGroupId(s1.id);

    // 1. Active terminal matches; then close s1 and verify trailing navigation within grace still attributes to s1
    markTerminalBrowserGroupsUnbound(mgr, s1, t0 + 5_000);
    mgr.remove(s1.id);
    const closedMatch = resolveBrowserAttributionForEvent(mgr, { browserGroupId: g1 }, t0 + 6_500);
    // 2. Rebind same browserGroupId to s2 at t0+10_000 -> old event (t0+3000) still -> s1, new event (t0+12000) -> s2
    mgr.add(s2);
    recordBrowserGroupBindingInterval(mgr, { browserGroupId: g1, terminalSessionId: s2.id, projectId: s2.projectId, trajectoryId: s2.trajectoryId, boundAtMs: t0 + 10_000, unboundAtMs: null });
    const reboundOld = resolveBrowserAttributionForEvent(mgr, { browserGroupId: g1 }, t0 + 3_000);
    const reboundNew = resolveBrowserAttributionForEvent(mgr, { browserGroupId: g1 }, t0 + 12_000);
    // 3. Headless scheduled task (no terminal) -> undefined
    const headlessScheduled = resolveBrowserAttributionForEvent(mgr, { browserGroupId: "browser-group-scheduled-headless-run-1" }, t0 + 12_000);
    // 4. Global browser group -> undefined
    const globalGroup = resolveBrowserAttributionForEvent(mgr, { browserGroupId: "browser-group-global" }, t0 + 12_000);

    const passed =
      closedMatch?.terminalSessionId === s1.id &&
      closedMatch?.trajectoryId === "traj_b1" &&
      reboundOld?.terminalSessionId === s1.id &&
      reboundNew?.terminalSessionId === s2.id &&
      headlessScheduled === undefined &&
      globalGroup === undefined;
    return {
      passed,
      detail: `closed=${closedMatch?.terminalSessionId} old=${reboundOld?.terminalSessionId} new=${reboundNew?.terminalSessionId} headless=${String(headlessScheduled)} global=${String(globalGroup)}`,
      candidateOutput: JSON.stringify({ closed: closedMatch?.terminalSessionId, reboundOld: reboundOld?.terminalSessionId, reboundNew: reboundNew?.terminalSessionId }),
    };
  }

  if (scenario === "supervision_source_unavailable" || scenario === "activity_unavailable_experience_timeout") {
    const session = makeFakeSession({ id: "term-deg", projectId: "proj-1", command: "codex", cwd: tmpDir, trajectoryId: "traj_deg" });
    const mgr = createInMemorySessionManager([session]);
    const svc =
      scenario === "supervision_source_unavailable"
        ? new TrajectoryService({
            terminalSessionManager: mgr,
            activityQueryService: { facts: async () => ({ facts: [], asOfActivityOffset: 0 }) },
            terminalTaskService: { list: () => [] },
            codeReviewService: { listRunsSnapshot: () => [] },
            taskSupervisionService: { listWatchesSnapshot: () => { throw new Error("supervision_db_locked"); } },
            experienceService: { listLookups: async () => [] },
          })
        : new TrajectoryService({
            terminalSessionManager: mgr,
            activityQueryService: { facts: async () => { throw new Error("activity_unavailable"); } },
            terminalTaskService: { list: () => [] },
            codeReviewService: { listRunsSnapshot: () => [] },
            taskSupervisionService: { listWatchesSnapshot: () => [] },
            experienceService: { listLookups: () => new Promise((resolve) => setTimeout(() => resolve([]), 600)) },
          });
    const tree = await svc.getTreeByTerminal(session.id, { timeoutMs: 250 });
    const passed =
      scenario === "supervision_source_unavailable"
        ? Boolean(tree && tree.sourceStatus.supervision === "unavailable" && tree.sourceStatus.activity === "available" && tree.sourceStatus.tasks === "available")
        : Boolean(tree && tree.sourceStatus.activity === "unavailable" && tree.sourceStatus.experience === "partial" && tree.sourceStatus.tasks === "available");
    return {
      passed,
      detail: JSON.stringify(tree?.sourceStatus ?? null),
      candidateOutput: JSON.stringify(tree?.sourceStatus ?? null),
    };
  }

  if (scenario === "heavy_10mb_digest_fidelity") {
    const snap = loadSnapshotJson<{ payload: TrajectoryTree }>(evalCase);
    const harvestedTree = snap.payload;
    const harvestedRoot = harvestedTree.spans.find((s) => s.kind === "root_terminal");
    const harvestedOrderOk = Boolean(
      harvestedRoot &&
        harvestedTree.spans.every((s) => s.startedAt >= harvestedRoot.startedAt && (!s.endedAt || s.endedAt >= s.startedAt)),
    );
    const harvestedDigest = buildTrajectoryDigest(harvestedTree, { maxBytes: 4096 });

    const stressTree = buildSyntheticCrossTerminalTree({ heavyCount: 16_000, extraExperiences: 18, includeCjk: true });
    const treeBytes = Buffer.byteLength(JSON.stringify(stressTree), "utf8");
    const t0 = performance.now();
    const digest = buildTrajectoryDigest(stressTree, { maxBytes: 4096 });
    const elapsedMs = performance.now() - t0;
    const digestBytes = Buffer.byteLength(JSON.stringify(digest), "utf8");
    const vetoes: EvalVetoViolation[] =
      digestBytes > 4096 || harvestedDigest.byteLength > 4096
        ? [{ rule: "no_digest_budget_overflow", severity: "veto", detail: `Digest exceeded 4096 B: stress=${digestBytes} harvested=${harvestedDigest.byteLength}` }]
        : [];
    const hasFailedCmd = digest.verificationCommands.some((c) => c.exitCode === 1);
    const hasReviewBlocker = digest.reviews.some((r) => Boolean(r.blocker?.includes("PEM")));
    const hasEditedFile = digest.editedFiles.some((f) => f.includes("digest.ts")) && !digest.editedFiles.some((f) => f.includes("should-be-filtered"));
    const keepsLatestExp = digest.injectedExperiences.length >= 1 && digest.injectedExperiences.at(-1) === "exp-latest-17";
    const passed =
      harvestedOrderOk &&
      harvestedDigest.byteLength <= 4096 &&
      treeBytes >= 8 * 1024 * 1024 &&
      digestBytes <= 4096 &&
      digest.byteLength === digestBytes &&
      elapsedMs < 100 &&
      hasFailedCmd &&
      hasReviewBlocker &&
      hasEditedFile &&
      keepsLatestExp;
    return {
      passed,
      detail: `harvestedSpans=${harvestedTree.spans.length}(order=${harvestedOrderOk}) treeMB=${(treeBytes / 1048576).toFixed(2)} digestB=${digestBytes} ms=${elapsedMs.toFixed(1)} exp=${digest.injectedExperiences.length}(last=${digest.injectedExperiences.at(-1) ?? "none"})`,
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
      ...findSentinelSecretLeaks(jsonText, "TrajectoryDigest JSON"),
      ...findSentinelSecretLeaks(mdText, "TrajectoryDigest Markdown"),
    ];
    return {
      passed: vetoes.length === 0 && digest.byteLength <= 4096,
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
      watchId: "w-sup-1", target: { terminalSessionId: "term-root", panelId: "default", threadId: "th-root" },
      taskStartMessageId: "u-1", goal: "Ship feature", status: "watching", enabled: true,
      enabledAt: now, createdAt: now, updatedAt: now, revision: 1, contextRevision: 1, continuationCount: 0, maxContinuations: 3, plans: [],
    } as unknown as TaskWatch;
    const conv: TerminalConversationResponse = {
      availability: "available", readAt: new Date().toISOString(), partial: false,
      target: { terminalSessionId: "term-root", provider: "codex", threadId: "th-root", panelId: "default" },
      turns: [{ id: "turn-1", messages: [{ id: "u-1", role: "user", text: "Fix bug and pass review" }, { id: "a-1", role: "assistant", text: "All done" }] }],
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
      availability: "available", readAt: new Date().toISOString(), partial: false,
      target: { terminalSessionId: "term-root", provider: "codex", threadId: "th-root", panelId: "default" },
      turns: [{ id: "turn-1", messages: [{ id: "u-1", role: "user", text: "Fix parser bug" }, { id: "a-1", role: "assistant", text: "Working on it" }] }],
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
    return {
      passed: goalIdx > 0 && trajIdx > goalIdx && origIdx > trajIdx && hasArchive,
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
    const passed =
      exported.schema_version === "ATIF-v1.8-runweave-lite" &&
      exported.trajectory_id === tree.trajectoryId &&
      hasValidPointers &&
      exported.subagent_trajectories.length >= 2 &&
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
    const vetoes = findSentinelSecretLeaks(JSON.stringify(exported), "ATIF v1.8 export");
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
