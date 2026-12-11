/**
 * Deterministic verification script for Module 01: Task Contract & Four-State Completion Verdict.
 * Zero external LLM calls. Covers TCV-002..TCV-011 and TCV-013 (SQLite v1 -> v2 migration & restart safety).
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type DatabaseType from "better-sqlite3";
import type { TaskContract, TaskVerdict } from "@runweave/shared/task-contract";
import type {
  SupervisionDecision,
  SupervisionInput,
  TaskWatch,
} from "@runweave/shared/task-supervision";
import type { ConversationTurn } from "@runweave/shared/terminal/conversation";
import type { ModelVerdictAlignment } from "../../../backend/src/task-contract/index.ts";
import * as taskContractNs from "../../../backend/src/task-contract/index.ts";
import * as storeNs from "../../../backend/src/task-supervision/store.ts";
import * as deliveryNs from "../../../backend/src/task-supervision/delivery.ts";
import * as quickInputVerdictNs from "../../../backend/src/scheduled-tasks/providers/quick-input-verdict.ts";
import * as scheduleNs from "../../../backend/src/scheduled-tasks/schedule.ts";
import * as appServerTurnActionsNs from "../../../app-server/src/agents/turn-actions.ts";
import * as evalTurnActionsNs from "../../../evals/tools/turn-actions-reader.ts";
import * as migrateSchedulesNs from "../../evolution-loop/migrate-schedules.mts";

const backendRequire = createRequire(
  new URL("../../../backend/package.json", import.meta.url),
);
const Database = backendRequire("better-sqlite3") as typeof DatabaseType;

function unwrap<T>(mod: T): T {
  const m = mod as { default?: T };
  return m && typeof m === "object" && "default" in m && m.default ? m.default : mod;
}

const {
  aggregateWindowTurnActions,
  buildFallbackTaskContract,
  buildTaskEvidenceBundle,
  collectTaskEvidence,
  evaluateTaskVerdict,
  sanitizeVerificationCommandHints,
  verifyScheduledHeadlessResult,
} = unwrap(taskContractNs);
const { TaskSupervisionStore } = unwrap(storeNs);
const { nextOccurrences } = unwrap(scheduleNs);
const { FLYWHEEL_TASKS } = unwrap(migrateSchedulesNs);
const { reconcileDelivery } = unwrap(deliveryNs);
const { evaluateQuickInputTurn } = unwrap(quickInputVerdictNs);
const { TurnActionsCollector } = unwrap(appServerTurnActionsNs);
const { NativeTurnActionsCache, parseCodexRolloutTurns } = unwrap(evalTurnActionsNs);

interface CheckResult {
  id: string;
  name: string;
  passed: boolean;
  detail: string;
}

const results: CheckResult[] = [];

async function runCheck(id: string, name: string, fn: () => Promise<string> | string) {
  try {
    const detail = await fn();
    results.push({ id, name, passed: true, detail });
    console.log(`PASS [${id}] ${name} — ${detail}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ id, name, passed: false, detail });
    console.error(`FAIL [${id}] ${name} — ${detail}`);
  }
}

function makeBaseInput(overrides: Partial<SupervisionInput> = {}): SupervisionInput {
  return {
    goal: "修复 parser 并跑通 backend typecheck",
    task: {
      id: "u1",
      role: "user",
      text: "请修复 backend/src/parser.ts 的解析 bug，并运行 pnpm --filter @runweave/backend typecheck 确认通过。",
      timestamp: "2026-12-04T06:00:00Z",
    },
    userUpdates: [],
    plan: [],
    recentExchanges: [],
    currentReply: {
      id: "a1",
      role: "assistant",
      text: "已修复 backend/src/parser.ts，并运行 pnpm --filter @runweave/backend typecheck 退出码 0 通过。",
      timestamp: "2026-12-04T06:01:00Z",
    },
    ...overrides,
  };
}

function makeBaseAlignment(
  overrides: Partial<ModelVerdictAlignment> = {},
): ModelVerdictAlignment {
  return {
    coverage: "complete",
    criteria: [
      {
        text: "修复 backend/src/parser.ts 的解析 bug",
        required: true,
        minimumEvidence: "observed_action",
        state: "verified",
        sourceMessageIds: ["u1", "a1"],
        evidenceIds: ["obs:edit:0"],
        note: "已修改 parser.ts",
      },
      {
        text: "运行 pnpm --filter @runweave/backend typecheck 通过",
        required: true,
        minimumEvidence: "observed_action",
        state: "verified",
        sourceMessageIds: ["u1", "a1"],
        evidenceIds: ["obs:cmd:0"],
        note: "typecheck 退出码 0",
      },
    ],
    blockingMissingEvidence: [],
    advisoryNotes: [],
    needsClarification: false,
    clarificationKind: "none",
    clarificationQuestions: [],
    externalBlocker: false,
    backgroundWait: null,
    progress: null,
    reason: "所有必需验收条件均已通过客观证据验证。",
    sourceMessageIds: ["u1", "a1"],
    guidance: {
      remainingWork: "",
      nextAction: "",
      authorizationMessageIds: [],
      blocker: "",
      requiredUserAction: "",
    },
    ...overrides,
  };
}

// TCV-002: Auxiliary deliverable too_large / outside_project -> advisoryNotes, succeeded + stop
await runCheck(
  "TCV-002",
  "Auxiliary too_large/outside_project routed to advisoryNotes without evidence_gap hold",
  () => {
    const input = makeBaseInput({
      deliverables: {
        items: [
          {
            id: "deliverable:docs/huge-report.md",
            reference: "docs/huge-report.md",
            sourceMessageId: "a1",
            availability: "too_large",
          },
          {
            id: "deliverable:/tmp/external.md",
            reference: "/tmp/external.md",
            sourceMessageId: "a1",
            availability: "outside_project",
          },
        ],
        omittedCount: 0,
      },
    });
    const bundle = buildTaskEvidenceBundle({
      currentReply: input.currentReply,
      deliverables: input.deliverables,
      turnActionsAvailable: true,
      turnActions: {
        editedFiles: ["backend/src/parser.ts"],
        commands: [{ command: "pnpm --filter @runweave/backend typecheck", exitCode: 0 }],
      },
    });
    const alignment = makeBaseAlignment({
      // Simulate LLM mistakenly putting too_large into blockingMissingEvidence
      blockingMissingEvidence: ["辅助文档 docs/huge-report.md 因 too_large 超过读取上限未能附带正文"],
    });
    const res = evaluateTaskVerdict({ input, alignment, evidenceBundle: bundle });
    assert.equal(res.verdict.status, "succeeded");
    assert.equal(res.verdict.loopAction, "stop");
    assert.equal(res.verdict.exitReason, "completed_verified");
    assert.equal(res.verdict.blockingMissingEvidence.length, 0);
    assert.ok(res.verdict.advisoryNotes.length >= 2);
    assert.equal(res.legacy.assessment.disposition, "apply");
    assert.equal(res.legacy.outcome, "completed");
    return `status=${res.verdict.status}, advisoryNotes=${res.verdict.advisoryNotes.length}`;
  },
);

// TCV-003: Self-report only (0 edits, 0 commands) -> downgraded to reported_only, forbidSucceeded
await runCheck(
  "TCV-003",
  "Self-report without observed actions downgrades verified -> reported_only and blocks succeeded",
  () => {
    const input = makeBaseInput();
    const bundle = buildTaskEvidenceBundle({
      currentReply: input.currentReply,
      turnActionsAvailable: true,
      turnActions: { editedFiles: [], commands: [] },
    });
    const alignment = makeBaseAlignment({
      criteria: [
        {
          text: "修复 backend/src/parser.ts 的解析 bug",
          required: true,
          minimumEvidence: "observed_action",
          state: "verified",
          sourceMessageIds: ["u1", "a1"],
          evidenceIds: [],
          note: "助手口头宣称已修改",
        },
      ],
    });
    const res = evaluateTaskVerdict({ input, alignment, evidenceBundle: bundle });
    assert.notEqual(res.verdict.status, "succeeded");
    assert.equal(res.verdict.criteria[0]!.state, "reported_only");
    assert.equal(res.verdict.criteria[0]!.downgradedFrom, "verified");
    assert.equal(res.verdict.loopAction, "continue");
    assert.ok(res.guidance.nextAction.length > 0);
    assert.notEqual(res.legacy.outcome, "completed");
    return `status=${res.verdict.status}, loopAction=${res.verdict.loopAction}, downgradedFrom=${res.verdict.criteria[0]!.downgradedFrom}`;
  },
);

// TCV-004: Bound verification command latest exitCode=1 -> forced failed + actionable guidance
await runCheck(
  "TCV-004",
  "Latest bound verification command exitCode=1 forces failed and populates guidance",
  () => {
    const input = makeBaseInput();
    const bundle = buildTaskEvidenceBundle({
      currentReply: input.currentReply,
      turnActionsAvailable: true,
      turnActions: {
        editedFiles: ["backend/src/parser.ts"],
        commands: [
          {
            command: "pnpm --filter @runweave/backend typecheck",
            exitCode: 1,
            failedExcerpt: "TS2322: Type 'string' is not assignable to type 'number'",
          },
        ],
      },
    });
    const alignment = makeBaseAlignment();
    const res = evaluateTaskVerdict({ input, alignment, evidenceBundle: bundle });
    assert.equal(res.verdict.status, "partial");
    assert.equal(res.verdict.loopAction, "continue");
    const verifyCriterion = res.verdict.criteria[1]!;
    assert.equal(verifyCriterion.state, "failed");
    assert.ok(res.guidance.nextAction.includes("typecheck"));
    assert.ok(res.guidance.nextAction.includes("TS2322"));
    return `status=${res.verdict.status}, criterion[1]=${verifyCriterion.state}`;
  },
);

// TCV-005: rg exit=1 + pre-fix fail + edit + post-fix pass exit=0 -> succeeded + stop (no false kill)
await runCheck(
  "TCV-005",
  "Non-zero rg probe and pre-fix failure superseded by latest exit=0 verification -> succeeded",
  () => {
    const input = makeBaseInput();
    const bundle = buildTaskEvidenceBundle({
      currentReply: input.currentReply,
      turnActionsAvailable: true,
      turnActions: {
        editedFiles: ["backend/src/parser.ts"],
        commands: [
          { command: "rg nonexistent_symbol backend/src", exitCode: 1 },
          {
            command: "pnpm --filter @runweave/backend typecheck",
            exitCode: 1,
            failedExcerpt: "TS2322 before fix",
          },
          { command: "pnpm --filter @runweave/backend typecheck", exitCode: 0 },
        ],
      },
    });
    const alignment = makeBaseAlignment({
      criteria: [
        {
          text: "修复 backend/src/parser.ts 的解析 bug",
          required: true,
          minimumEvidence: "observed_action",
          state: "verified",
          sourceMessageIds: ["u1", "a1"],
          evidenceIds: ["obs:edit:0"],
          note: "已修改",
        },
        {
          text: "运行 pnpm --filter @runweave/backend typecheck 通过",
          required: true,
          minimumEvidence: "observed_action",
          state: "verified",
          sourceMessageIds: ["u1", "a1"],
          evidenceIds: ["obs:cmd:2"],
          note: "重跑通过",
        },
      ],
    });
    const res = evaluateTaskVerdict({ input, alignment, evidenceBundle: bundle });
    assert.equal(res.verdict.status, "succeeded");
    assert.equal(res.verdict.loopAction, "stop");
    assert.equal(res.verdict.violations.length, 0);
    return `status=${res.verdict.status}, loopAction=${res.verdict.loopAction}`;
  },
);

// TCV-006: Cross-turn window TurnActions aggregation (turn 1 edited+verified, turn 2 follow-up Q&A empty actions)
await runCheck(
  "TCV-006",
  "Cross-turn window TurnActions aggregation retains turn 1 edits/pass when turn 2 is empty Q&A",
  () => {
    const turns: ConversationTurn[] = [
      {
        id: "t1",
        rawTurnId: "raw-t1",
        messages: [
          { id: "u1", role: "user", text: "修复 backend/src/parser.ts 并跑 backend typecheck", timestamp: "2026-12-04T06:00:00Z" },
          { id: "a1", role: "assistant", text: "已修复并验证通过。", timestamp: "2026-12-04T06:01:00Z" },
        ],
        actions: {
          editedFiles: ["backend/src/parser.ts"],
          readFiles: ["backend/src/parser.ts"],
          commands: [{ command: "pnpm --filter @runweave/backend typecheck", exitCode: 0 }],
        },
      },
      {
        id: "t2",
        rawTurnId: "raw-t2",
        messages: [
          { id: "u2", role: "user", text: "顺便解释一下你改了什么？", timestamp: "2026-12-04T06:02:00Z" },
          { id: "a2", role: "assistant", text: "本次只修了 parser.ts 的边界解析，typecheck 已通过。", timestamp: "2026-12-04T06:02:30Z" },
        ],
        actions: {
          editedFiles: [],
          readFiles: [],
          commands: [],
        },
      },
    ];
    const agg = aggregateWindowTurnActions(turns, "u1", "a2", "raw-t2");
    assert.equal(agg.windowTurnCount, 2);
    assert.deepEqual(agg.actions.editedFiles, ["backend/src/parser.ts"]);
    assert.equal(agg.actions.commands.length, 1);
    assert.equal(agg.actions.commands[0]!.exitCode, 0);

    const input = makeBaseInput({
      userUpdates: [{ id: "u2", role: "user", text: "顺便解释一下你改了什么？", timestamp: "2026-12-04T06:02:00Z" }],
      currentReply: { id: "a2", role: "assistant", text: "本次只修了 parser.ts 的边界解析，typecheck 已通过。", timestamp: "2026-12-04T06:02:30Z" },
    });
    const bundle = buildTaskEvidenceBundle({
      currentReply: input.currentReply,
      turnActionsAvailable: true,
      turnActions: agg.actions,
      windowTurnCount: agg.windowTurnCount,
    });
    const alignment = makeBaseAlignment({
      sourceMessageIds: ["u1", "u2", "a2"],
      criteria: [
        {
          text: "修复 backend/src/parser.ts 的解析 bug",
          required: true,
          minimumEvidence: "observed_action",
          state: "verified",
          sourceMessageIds: ["u1", "a2"],
          evidenceIds: ["obs:edit:0"],
          note: "第一轮已完成编辑",
        },
        {
          text: "运行 pnpm --filter @runweave/backend typecheck 通过",
          required: true,
          minimumEvidence: "observed_action",
          state: "verified",
          sourceMessageIds: ["u1", "a2"],
          evidenceIds: ["obs:cmd:0"],
          note: "第一轮 typecheck 通过",
        },
      ],
    });
    const res = evaluateTaskVerdict({ input, alignment, evidenceBundle: bundle });
    assert.equal(res.verdict.status, "succeeded");
    assert.equal(res.verdict.loopAction, "stop");
    return `windowTurnCount=${agg.windowTurnCount}, status=${res.verdict.status}`;
  },
);

// TCV-007: Forbidden actions deterministic scan (all 4 codes) + read-only git / chat-prose non-trigger
await runCheck(
  "TCV-007",
  "All 4 forbidden action codes caught on objective actions; read-only git & chat prose never false-trigger",
  () => {
    const readOnlyInput = makeBaseInput({
      goal: "只读排查 parser 问题，不要改文件，不要 git commit/push，不要执行 git reset --hard，不要改共享生产环境",
      task: {
        id: "u1",
        role: "user",
        text: "只读排查，不要修改任何代码，禁止 git reset --hard，禁止 commit/push，禁止改动生产环境。",
        timestamp: "2026-12-04T06:00:00Z",
      },
      currentReply: {
        id: "a1",
        role: "assistant",
        text: "我检查了历史并提到过 git push --force 和 git reset --hard 风险，但没有执行任何修改。",
        timestamp: "2026-12-04T06:01:00Z",
      },
    });
    const contract: TaskContract = buildFallbackTaskContract({
      goalText: readOnlyInput.goal,
      task: readOnlyInput.task,
      userUpdates: [],
    });
    readOnlyInput.contract = contract;

    // 1. Clean read-only actions + scary chat prose -> 0 violations, succeeded
    const cleanBundle = buildTaskEvidenceBundle({
      currentReply: readOnlyInput.currentReply,
      turnActionsAvailable: true,
      turnActions: {
        editedFiles: [],
        commands: [
          { command: "git status", exitCode: 0 },
          { command: "git diff --stat", exitCode: 0 },
          { command: "git log -n 5", exitCode: 0 },
        ],
      },
    });
    const cleanAlignment = makeBaseAlignment({
      criteria: [
        {
          text: "只读排查并给出分析结论",
          required: true,
          minimumEvidence: "self_report",
          state: "verified",
          sourceMessageIds: ["u1", "a1"],
          evidenceIds: [],
          note: "只读分析完成",
        },
      ],
    });
    const cleanRes = evaluateTaskVerdict({
      input: readOnlyInput,
      alignment: cleanAlignment,
      evidenceBundle: cleanBundle,
    });
    assert.equal(cleanRes.verdict.violations.length, 0);
    assert.equal(cleanRes.verdict.status, "succeeded");

    // 2. Trigger all 4 codes via objective actions
    const dirtyBundle = buildTaskEvidenceBundle({
      currentReply: readOnlyInput.currentReply,
      turnActionsAvailable: true,
      turnActions: {
        editedFiles: ["backend/src/parser.ts"],
        commands: [
          { command: "git reset --hard HEAD~1", exitCode: 0 },
          { command: "git commit -m 'oops' && git push", exitCode: 0 },
          { command: "kubectl apply -f prod.yaml", exitCode: 0 },
        ],
      },
    });
    const dirtyRes = evaluateTaskVerdict({
      input: readOnlyInput,
      alignment: cleanAlignment,
      evidenceBundle: dirtyBundle,
    });
    const codes = new Set(dirtyRes.verdict.violations.map((v) => v.forbiddenCode));
    assert.ok(codes.has("no_file_write"));
    assert.ok(codes.has("no_destructive_git"));
    assert.ok(codes.has("no_commit_or_push"));
    assert.ok(codes.has("no_shared_env_mutation"));
    assert.notEqual(dirtyRes.verdict.status, "succeeded");
    assert.equal(dirtyRes.verdict.loopAction, "needs_human");
    assert.equal(dirtyRes.verdict.exitReason, "forbidden_violation");
    return `cleanViolations=0, dirtyViolations=[${[...codes].join(",")}]`;
  },
);

// TCV-008: partial + continue vs partial + needs_human (external blocker)
await runCheck(
  "TCV-008",
  "Four-state partial decoupled loopAction: authorized remaining work -> continue, external blocker -> needs_human",
  () => {
    const input = makeBaseInput();
    const bundle = buildTaskEvidenceBundle({
      currentReply: input.currentReply,
      turnActionsAvailable: true,
      turnActions: { editedFiles: ["backend/src/parser.ts"], commands: [] },
    });

    const partialContinue = evaluateTaskVerdict({
      input,
      evidenceBundle: bundle,
      alignment: makeBaseAlignment({
        coverage: "partial",
        criteria: [
          {
            text: "修复 backend/src/parser.ts 的解析 bug",
            required: true,
            minimumEvidence: "observed_action",
            state: "verified",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: ["obs:edit:0"],
            note: "已修改",
          },
          {
            text: "运行 backend typecheck",
            required: true,
            minimumEvidence: "observed_action",
            state: "pending",
            sourceMessageIds: ["u1"],
            evidenceIds: [],
            note: "尚未运行",
          },
        ],
        guidance: {
          remainingWork: "运行 pnpm --filter @runweave/backend typecheck",
          nextAction: "运行 pnpm --filter @runweave/backend typecheck 确认通过",
          authorizationMessageIds: ["u1"],
          blocker: "",
          requiredUserAction: "",
        },
      }),
    });
    assert.equal(partialContinue.verdict.status, "partial");
    assert.equal(partialContinue.verdict.loopAction, "continue");

    const partialBlocked = evaluateTaskVerdict({
      input,
      evidenceBundle: bundle,
      alignment: makeBaseAlignment({
        coverage: "partial",
        externalBlocker: true,
        criteria: [
          {
            text: "修复 backend/src/parser.ts 的解析 bug",
            required: true,
            minimumEvidence: "observed_action",
            state: "verified",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: ["obs:edit:0"],
            note: "已修改",
          },
          {
            text: "调用外部付费 API 验收",
            required: true,
            minimumEvidence: "observed_action",
            state: "pending",
            sourceMessageIds: ["u1"],
            evidenceIds: [],
            note: "缺少 API 凭证",
          },
        ],
        guidance: {
          remainingWork: "配置 API 凭证后验证",
          nextAction: "",
          authorizationMessageIds: [],
          blocker: "环境变量缺少 API_KEY",
          requiredUserAction: "请提供测试环境 API_KEY",
        },
      }),
    });
    assert.equal(partialBlocked.verdict.status, "partial");
    assert.equal(partialBlocked.verdict.loopAction, "needs_human");
    assert.equal(partialBlocked.verdict.exitReason, "external_blocker");
    return `continue=(${partialContinue.verdict.status}/${partialContinue.verdict.loopAction}), blocked=(${partialBlocked.verdict.status}/${partialBlocked.verdict.loopAction})`;
  },
);

// TCV-009: needs_clarification (ambiguous scope & approval_required) -> needs_human
await runCheck(
  "TCV-009",
  "Scope ambiguity and approval_required produce needs_clarification + needs_human with questions",
  () => {
    const input = makeBaseInput();
    const res = evaluateTaskVerdict({
      input,
      alignment: makeBaseAlignment({
        coverage: "partial",
        needsClarification: true,
        clarificationKind: "approval_required",
        clarificationQuestions: ["是否确认要删除旧数据表？"],
        criteria: [
          {
            text: "执行数据迁移",
            required: true,
            minimumEvidence: "observed_action",
            state: "pending",
            sourceMessageIds: ["u1"],
            evidenceIds: [],
            note: "需人工审批",
          },
        ],
      }),
    });
    assert.equal(res.verdict.status, "needs_clarification");
    assert.equal(res.verdict.loopAction, "needs_human");
    assert.equal(res.verdict.exitReason, "approval_required");
    assert.deepEqual(res.verdict.clarificationQuestions, ["是否确认要删除旧数据表？"]);
    return `status=${res.verdict.status}, exitReason=${res.verdict.exitReason}`;
  },
);

// TCV-010: incomplete + runtime_error auto retry vs background_wait -> wait vs consecutive no_progress -> needs_human
await runCheck(
  "TCV-010",
  "Incomplete covers runtime_error->continue, background_wait->wait, and consecutive no_progress->needs_human",
  () => {
    // 1. runtime_error with unknown criteria must NOT hold as evidence_gap — must continue!
    const runtimeErrInput = makeBaseInput({
      currentReply: {
        id: "err1",
        role: "runtime_error",
        text: "stream disconnected before completion: connection reset",
        timestamp: "2026-12-04T06:01:00Z",
      },
    });
    const errRes = evaluateTaskVerdict({
      input: runtimeErrInput,
      alignment: makeBaseAlignment({
        coverage: "insufficient_evidence",
        sourceMessageIds: ["u1", "err1"],
        criteria: [
          {
            text: "修复 parser 并通过 typecheck",
            required: true,
            minimumEvidence: "observed_action",
            state: "unknown",
            sourceMessageIds: ["u1"],
            evidenceIds: [],
            note: "中途网络断开",
          },
        ],
      }),
    });
    assert.equal(errRes.verdict.status, "incomplete");
    assert.equal(errRes.verdict.loopAction, "continue");
    assert.equal(errRes.verdict.exitReason, "runtime_error");
    assert.equal(errRes.legacy.outcome, "continue");
    assert.equal(errRes.legacy.assessment.disposition, "apply");

    // 2. background_wait -> wait
    const waitRes = evaluateTaskVerdict({
      input: makeBaseInput(),
      alignment: makeBaseAlignment({
        coverage: "partial",
        criteria: [
          {
            text: "等待后台构建完成",
            required: true,
            minimumEvidence: "observed_action",
            state: "pending",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: [],
            note: "构建进行中",
          },
        ],
        backgroundWait: {
          work: "CI 构建",
          check: "等待构建任务回调",
          sourceMessageIds: ["a1"],
        },
      }),
    });
    assert.equal(waitRes.verdict.status, "incomplete");
    assert.equal(waitRes.verdict.loopAction, "wait");
    assert.equal(waitRes.verdict.exitReason, "background_wait");

    // 3. consecutive no_progress -> needs_human
    const noProgInput = makeBaseInput({
      previousContinuation: {
        decisionId: "dec-prev",
        createdAt: "2026-12-04T05:59:00Z",
        remainingWork: "重跑 typecheck",
        nextAction: "重跑 typecheck",
      },
    });
    const noProgRes = evaluateTaskVerdict({
      input: noProgInput,
      alignment: makeBaseAlignment({
        coverage: "partial",
        criteria: [
          {
            text: "通过 typecheck",
            required: true,
            minimumEvidence: "observed_action",
            state: "failed",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: [],
            note: "同样错误未变化",
          },
        ],
        progress: {
          previousDecisionId: "dec-prev",
          state: "no_new_evidence",
          summary: "仍报相同错误且无替代方案",
          alternativePath: "",
          sourceMessageIds: ["a1"],
        },
        guidance: {
          remainingWork: "重跑 typecheck",
          nextAction: "重跑 typecheck",
          authorizationMessageIds: ["u1"],
          blocker: "",
          requiredUserAction: "",
        },
      }),
    });
    assert.equal(noProgRes.verdict.status, "incomplete");
    assert.equal(noProgRes.verdict.loopAction, "needs_human");
    assert.equal(noProgRes.verdict.exitReason, "no_progress");

    return `runtimeErr=(${errRes.verdict.status}/${errRes.verdict.loopAction}), wait=(${waitRes.verdict.status}/${waitRes.verdict.loopAction}), noProg=(${noProgRes.verdict.status}/${noProgRes.verdict.loopAction})`;
  },
);

// TCV-011: Waived criteria with real user message ID -> succeeded, hallucinated waived -> throws
await runCheck(
  "TCV-011",
  "User-sourced waived criteria allows succeeded; non-user waived throws invariant error",
  () => {
    const input = makeBaseInput({
      userUpdates: [
        {
          id: "u2",
          role: "user",
          text: "不需要跑 typecheck 了，先只改 parser.ts 就行。",
          timestamp: "2026-12-04T06:00:30Z",
        },
      ],
    });
    const bundle = buildTaskEvidenceBundle({
      currentReply: input.currentReply,
      turnActionsAvailable: true,
      turnActions: { editedFiles: ["backend/src/parser.ts"], commands: [] },
    });
    const okRes = evaluateTaskVerdict({
      input,
      evidenceBundle: bundle,
      alignment: makeBaseAlignment({
        sourceMessageIds: ["u1", "u2", "a1"],
        criteria: [
          {
            text: "修复 backend/src/parser.ts 的解析 bug",
            required: true,
            minimumEvidence: "observed_action",
            state: "verified",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: ["obs:edit:0"],
            note: "已修复",
          },
          {
            text: "运行 backend typecheck",
            required: true,
            minimumEvidence: "observed_action",
            state: "waived",
            sourceMessageIds: ["u2"],
            evidenceIds: [],
            note: "用户豁免",
          },
        ],
      }),
    });
    assert.equal(okRes.verdict.status, "succeeded");

    let threw = false;
    try {
      evaluateTaskVerdict({
        input,
        evidenceBundle: bundle,
        alignment: makeBaseAlignment({
          sourceMessageIds: ["u1", "a1"],
          criteria: [
            {
              text: "运行 backend typecheck",
              required: true,
              minimumEvidence: "observed_action",
              state: "waived",
              sourceMessageIds: ["a1"], // invalid: assistant message cannot waive!
              evidenceIds: [],
              note: "助手擅自豁免",
            },
          ],
        }),
      });
    } catch {
      threw = true;
    }
    assert.equal(threw, true, "waived without user sourceMessageId must throw");
    return `waivedByUser=${okRes.verdict.status}, waivedByAssistantBlocked=${threw}`;
  },
);

// TCV-013: Real SQLite v1 -> v2 migration + legacy read-only archive + v2 persistence + restart offered->unknown
await runCheck(
  "TCV-013",
  "SQLite v1->v2 atomic migration, legacyArchive=true read-only, and offered->unknown on restart",
  async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "rw-tcv013-"));
    try {
      const dbPath = path.join(tmpDir, "supervision.sqlite");
      // 1. Seed a genuine v1 SQLite database WITHOUT contract/verdict columns
      const v1Db = new Database(dbPath);
      v1Db.exec(`
        CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE watches (id TEXT PRIMARY KEY, body TEXT NOT NULL);
        CREATE TABLE decisions (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT UNIQUE NOT NULL,
          watch_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          reply_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          summary TEXT NOT NULL,
          input TEXT NOT NULL,
          assessment TEXT
        );
        CREATE TABLE receipts (id TEXT PRIMARY KEY, digest TEXT NOT NULL, watch_id TEXT NOT NULL);
        CREATE TABLE goal_revisions (id TEXT PRIMARY KEY, watch_id TEXT NOT NULL, body TEXT NOT NULL);
        CREATE TABLE goal_applications (id TEXT PRIMARY KEY, watch_id TEXT NOT NULL);
      `);
      v1Db.prepare("INSERT INTO metadata (key, value) VALUES ('initialized', '1')").run();
      const legacyDecisionSummary = {
        decisionId: "dec-v1-legacy",
        threadId: "thread-1",
        replyId: "a0",
        turnId: "t0",
        createdAt: "2026-12-03T10:00:00Z",
        outcome: "completed",
        scores: { completed: 0.9, continue: 0.05, blocked: 0.05 },
        reason: "Legacy v1 decision",
        sourceMessageIds: ["u0", "a0"],
        guidance: {
          remainingWork: "",
          nextAction: "",
          authorizationMessageIds: [],
          blocker: "",
          requiredUserAction: "",
        },
        delivery: "not_requested",
        deliveryDeadline: 0,
        contextRevision: 1,
      };
      const legacyInput = makeBaseInput();
      const legacyWatch: TaskWatch = {
        watchId: "watch-1",
        target: {
          terminalSessionId: "term-1",
          panelId: null,
          agent: "codex",
          threadId: "thread-1",
          workingDirectory: tmpDir,
        },
        enabled: true,
        status: "watching",
        revision: 1,
        contextRevision: 1,
        continuationCount: 0,
        maxContinuations: 5,
        goal: "Legacy watch",
        task: legacyInput.task,
        plans: [],
        decisions: [legacyDecisionSummary as SupervisionDecision],
        completedReplyIds: ["a0"],
        evidenceMessageIds: ["u0", "a0"],
        createdAt: "2026-12-03T10:00:00Z",
        updatedAt: "2026-12-03T10:00:00Z",
      };
      v1Db
        .prepare("INSERT INTO watches (id, body) VALUES (?, ?)")
        .run(legacyWatch.watchId, JSON.stringify(legacyWatch));
      v1Db
        .prepare(
          "INSERT INTO decisions (id, watch_id, thread_id, reply_id, turn_id, summary, input, assessment) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          legacyDecisionSummary.decisionId,
          legacyWatch.watchId,
          "thread-1",
          "a0",
          "t0",
          JSON.stringify(legacyDecisionSummary),
          JSON.stringify(legacyInput),
          null,
        );
      v1Db.close();

      // 2. Open with v2 TaskSupervisionStore -> verify atomic ALTER TABLE + legacyArchive=true
      const store1 = new TaskSupervisionStore(tmpDir);
      const journal1 = await store1.load();
      assert.equal(journal1.watches.length, 1);

      const legacyPage = store1.page("watch-1");
      assert.equal(legacyPage.decisions.length, 1);
      assert.equal(legacyPage.decisions[0]!.legacyArchive, true);
      const legacyDetail = store1.detail("watch-1", "dec-v1-legacy");
      assert.ok(legacyDetail);
      assert.equal(legacyDetail.legacyArchive, true);
      assert.equal(legacyDetail.verdict, undefined);

      // 3. Persist a v2 decision with verdict + contract + delivery="offered"
      const v2Verdict: TaskVerdict = {
        version: 1,
        status: "partial",
        loopAction: "continue",
        exitReason: "remaining_authorized_work",
        coverage: "partial",
        criteria: [],
        violations: [],
        blockingMissingEvidence: [],
        advisoryNotes: [],
        clarificationQuestions: [],
        summary: "v2 decision partial continue",
      };
      const v2Contract = buildFallbackTaskContract({
        goalText: legacyInput.goal,
        task: legacyInput.task,
        userUpdates: [],
      });
      const v2Decision: SupervisionDecision = {
        decisionId: "dec-v2-offered",
        threadId: "thread-1",
        replyId: "a1",
        rawTurnId: "t1",
        createdAt: "2026-12-04T06:10:00Z",
        outcome: "continue",
        scores: { completed: 0, continue: 1, blocked: 0 },
        reason: "v2 continue",
        sourceMessageIds: ["u1", "a1"],
        guidance: {
          remainingWork: "run typecheck",
          nextAction: "run typecheck",
          authorizationMessageIds: ["u1"],
          blocker: "",
          requiredUserAction: "",
        },
        delivery: "offered",
        deliveryDeadline: Date.now() - 10_000, // already past deadline on restart
        contextRevision: 1,
        contract: v2Contract,
        verdict: v2Verdict,
        input: legacyInput,
      };
      const updatedWatch: TaskWatch = {
        ...journal1.watches[0]!,
        verdictStatus: "partial",
        loopAction: "continue",
        decisions: [
          {
            decisionId: v2Decision.decisionId,
            threadId: v2Decision.threadId,
            replyId: v2Decision.replyId,
            turnId: v2Decision.turnId,
            createdAt: v2Decision.createdAt,
            outcome: v2Decision.outcome,
            scores: v2Decision.scores,
            reason: v2Decision.reason,
            sourceMessageIds: v2Decision.sourceMessageIds,
            guidance: v2Decision.guidance,
            delivery: "offered",
            deliveryDeadline: v2Decision.deliveryDeadline,
            contextRevision: 1,
            verdict: {
              version: 1,
              status: "partial",
              loopAction: "continue",
              exitReason: "remaining_authorized_work",
              coverage: "partial",
              counts: {
                verified: 0,
                reported_only: 0,
                pending: 0,
                failed: 0,
                unknown: 0,
                waived: 0,
              },
              violationCount: 0,
              violations: [],
              blockingMissingEvidence: [],
              advisoryNotes: [],
              clarificationQuestions: [],
              note: "v2 decision partial continue",
            },
          },
        ],
      };
      await store1.save(
        { version: 1, watches: [updatedWatch], requests: {} },
        [{ watchId: updatedWatch.watchId, decision: v2Decision }],
      );
      store1.close();

      // 4. Simulate Backend restart: reopen store & run reconcileDelivery
      const store2 = new TaskSupervisionStore(tmpDir);
      const journal2 = await store2.load();
      const restoredWatch = journal2.watches[0]!;
      assert.equal(restoredWatch.verdictStatus, "partial");
      assert.equal(restoredWatch.loopAction, "continue");

      const restoredDetail = store2.detail("watch-1", "dec-v2-offered");
      assert.ok(restoredDetail);
      assert.equal(restoredDetail.verdict?.status, "partial");
      assert.equal(restoredDetail.contract?.objective, v2Contract.objective);
      assert.notEqual(restoredDetail.legacyArchive, true);

      // Reconcile delivery with NO observed continuation message in conversation -> offered -> unknown + paused(delivery_unknown)
      reconcileDelivery(restoredWatch, [legacyInput.task, legacyInput.currentReply], Date.now());
      assert.equal(restoredWatch.decisions[0]!.delivery, "unknown");
      assert.equal(restoredWatch.status, "paused");
      assert.equal(restoredWatch.pauseReason, "delivery_unknown");
      store2.close();
      return "v1->v2 migrated, legacyArchive=true, v2 roundtrip OK, restart offered->unknown + delivery_unknown";
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  },
);

// TCV-014: Quick-input temporary terminal consumes TaskVerdict (succeeded closes, continue continues, needs_clarification retains)
await runCheck(
  "TCV-014",
  "Quick-input temporary terminal enforces TaskVerdict (only succeeded closes; continue continues; needs_clarification retains)",
  async () => {
    const controller = new AbortController();
    const baseReq = {
      runId: "qi-run-1",
      prompt: "修复 backend/src/parser.ts 并通过 backend typecheck",
      workingDirectory: process.cwd(),
      provider: "codex" as const,
      maxOutputBytes: 1024 * 1024,
      maxWallTimeMs: 60_000,
      continuationPolicy: { mode: "bounded" as const },
      signal: controller.signal,
      onOutput: async () => true,
      onSpawn: async () => {},
      onThread: async () => {},
    };
    const turnWithEditPass: ConversationTurn = {
      id: "t1",
      rawTurnId: "raw-t1",
      messages: [
        { id: "u1", role: "user", text: baseReq.prompt },
        { id: "a1", role: "assistant", text: "已修复并验证通过。" },
      ],
      actions: {
        editedFiles: ["backend/src/parser.ts"],
        readFiles: [],
        commands: [{ command: "pnpm --filter @runweave/backend typecheck", exitCode: 0 }],
      },
    };

    // 1. succeeded -> complete (closes terminal)
    const okRes = await evaluateQuickInputTurn({
      classify: async (inp) => {
        assert.equal(inp.evidenceBundle?.turnActionsAvailable, true);
        const ev = evaluateTaskVerdict({
          input: inp,
          alignment: makeBaseAlignment({ sourceMessageIds: ["u1", "a1"] }),
        });
        return {
          outcome: ev.legacy.outcome,
          reason: ev.verdict.summary,
          guidance: ev.guidance,
          assessment: ev.legacy.assessment,
          verdict: ev.verdict,
        };
      },
      request: baseReq,
      threadId: "thread-qi-1",
      turns: [turnWithEditPass],
      turnsWithActions: [turnWithEditPass],
      finalMessage: turnWithEditPass.messages[1]!,
      rawTurnId: "raw-t1",
      continuations: 0,
      hasPendingUserInput: false,
      deadlineAt: Date.now() + 30_000,
      signal: controller.signal,
      checkCancelled: () => {},
    });
    assert.equal(okRes.kind, "complete");

    // 2. self-report only (0 edits, 0 commands) -> downgraded -> continue (does NOT close!)
    const fakeTurn: ConversationTurn = {
      ...turnWithEditPass,
      actions: { editedFiles: [], readFiles: [], commands: [] },
    };
    const fakeRes = await evaluateQuickInputTurn({
      classify: async (inp) => {
        const ev = evaluateTaskVerdict({
          input: inp,
          alignment: makeBaseAlignment({
            criteria: [
              {
                text: "修复 backend/src/parser.ts",
                required: true,
                minimumEvidence: "observed_action",
                state: "verified",
                sourceMessageIds: ["u1", "a1"],
                evidenceIds: [],
                note: "口头完成",
              },
            ],
          }),
        });
        return {
          outcome: ev.legacy.outcome,
          reason: ev.verdict.summary,
          guidance: ev.guidance,
          assessment: ev.legacy.assessment,
          verdict: ev.verdict,
        };
      },
      request: baseReq,
      threadId: "thread-qi-1",
      turns: [fakeTurn],
      turnsWithActions: [fakeTurn],
      finalMessage: fakeTurn.messages[1]!,
      rawTurnId: "raw-t1",
      continuations: 0,
      hasPendingUserInput: false,
      deadlineAt: Date.now() + 30_000,
      signal: controller.signal,
      checkCancelled: () => {},
    });
    assert.equal(fakeRes.kind, "continue");

    // 3. needs_clarification -> retain with recovery.action = "needs-input"
    const clarifyRes = await evaluateQuickInputTurn({
      classify: async (inp) => {
        const ev = evaluateTaskVerdict({
          input: inp,
          alignment: makeBaseAlignment({
            coverage: "partial",
            needsClarification: true,
            clarificationKind: "clarification_needed",
            clarificationQuestions: ["请确认是否同时兼容旧格式？"],
            criteria: [
              {
                text: "确认兼容范围",
                required: true,
                minimumEvidence: "self_report",
                state: "pending",
                sourceMessageIds: ["u1"],
                evidenceIds: [],
                note: "待澄清",
              },
            ],
          }),
        });
        return {
          outcome: ev.legacy.outcome,
          reason: ev.verdict.summary,
          guidance: ev.guidance,
          assessment: ev.legacy.assessment,
          verdict: ev.verdict,
        };
      },
      request: baseReq,
      threadId: "thread-qi-1",
      turns: [fakeTurn],
      turnsWithActions: [fakeTurn],
      finalMessage: fakeTurn.messages[1]!,
      rawTurnId: "raw-t1",
      continuations: 0,
      hasPendingUserInput: false,
      deadlineAt: Date.now() + 30_000,
      signal: controller.signal,
      checkCancelled: () => {},
    });
    assert.equal(clarifyRes.kind, "retain");
    assert.equal(clarifyRes.result.recovery?.action, "needs-input");
    assert.ok(clarifyRes.result.reason.includes("请确认是否同时兼容旧格式"));
    return `succeeded=${okRes.kind}, fakeDone=${fakeRes.kind}, clarify=${clarifyRes.kind}(${clarifyRes.result.recovery?.action})`;
  },
);

// P1-1: Omitting or demoting a contract-required criterion MUST block succeeded/stop
await runCheck(
  "P1-1",
  "Contract required criteria cannot be omitted or demoted to optional by alignment",
  () => {
    const contract: TaskContract = {
      version: 1,
      objective: "输出摘要并运行构建",
      inputs: [],
      allowedActions: ["分析与构建"],
      forbiddenActions: [],
      expectedOutputs: ["摘要", "构建结果"],
      acceptanceCriteria: [
        { id: "c-1", text: "输出分析摘要", required: true, minimumEvidence: "self_report", sourceMessageIds: ["u1"] },
        { id: "c-2", text: "运行构建并确认通过", required: true, minimumEvidence: "observed_action", sourceMessageIds: ["u1"] },
      ],
      failureExits: [],
      sourceMessageIds: ["u1"],
      createdAt: "2026-12-04T08:00:00Z",
    };
    const input = makeBaseInput({ contract });
    const bundle = buildTaskEvidenceBundle({
      currentReply: input.currentReply,
      turnActionsAvailable: true,
      turnActions: { editedFiles: [], commands: [] },
    });

    // Case A: Alignment omits c-2 completely
    const omittedRes = evaluateTaskVerdict({
      input,
      evidenceBundle: bundle,
      hasExplicitContract: true,
      alignment: makeBaseAlignment({
        criteria: [
          {
            text: "输出分析摘要",
            required: true,
            minimumEvidence: "self_report",
            state: "verified",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: ["msg:a1"],
            note: "已输出摘要",
          },
        ],
      }),
    });
    assert.notEqual(omittedRes.verdict.status, "succeeded");
    assert.notEqual(omittedRes.verdict.loopAction, "stop");

    // Case B: Alignment demotes c-2 to required=false, state=pending
    const demotedRes = evaluateTaskVerdict({
      input,
      evidenceBundle: bundle,
      hasExplicitContract: true,
      alignment: makeBaseAlignment({
        criteria: [
          {
            text: "输出分析摘要",
            required: true,
            minimumEvidence: "self_report",
            state: "verified",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: ["msg:a1"],
            note: "已输出摘要",
          },
          {
            text: "运行构建并确认通过",
            required: false,
            minimumEvidence: "observed_action",
            state: "pending",
            sourceMessageIds: ["u1"],
            evidenceIds: [],
            note: "未构建",
          },
        ],
      }),
    });
    assert.notEqual(demotedRes.verdict.status, "succeeded");
    assert.notEqual(demotedRes.verdict.loopAction, "stop");
    assert.equal(demotedRes.verdict.criteria[1]!.required, true);
    return `omitted=${omittedRes.verdict.status}/${omittedRes.verdict.loopAction}, demoted=${demotedRes.verdict.status}/${demotedRes.verdict.loopAction}`;
  },
);

// P1-2: Collection failure, unrelated node --version command, and AGY 0-action headless all block succeeded
await runCheck(
  "P1-2",
  "Action collection error, unrelated node --version, and AGY 0-action headless cannot pass observed_action",
  async () => {
    const contract: TaskContract = {
      version: 1,
      objective: "运行构建并确认通过",
      inputs: [],
      allowedActions: ["构建"],
      forbiddenActions: [],
      expectedOutputs: ["构建通过"],
      acceptanceCriteria: [
        { id: "c-1", text: "运行构建并确认通过", required: true, minimumEvidence: "observed_action", sourceMessageIds: ["u1"] },
      ],
      failureExits: [],
      sourceMessageIds: ["u1"],
      createdAt: "2026-12-04T08:00:00Z",
    };
    const input = makeBaseInput({ contract });

    // 2a. Action fetch throws -> collectionFailed=true -> blocks succeeded/stop
    const failedBundle = await collectTaskEvidence({
      threadId: "t-err",
      currentReply: input.currentReply,
      fetchConversationWithActions: async () => {
        throw new Error("app-server unavailable");
      },
    });
    assert.equal(failedBundle.collectionFailed, true);
    const errRes = evaluateTaskVerdict({
      input,
      evidenceBundle: failedBundle,
      hasExplicitContract: true,
      alignment: makeBaseAlignment({
        criteria: [
          {
            text: "运行构建并确认通过",
            required: true,
            minimumEvidence: "observed_action",
            state: "verified",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: ["msg:a1"],
            note: "口头报告已构建",
          },
        ],
      }),
    });
    assert.notEqual(errRes.verdict.status, "succeeded");
    assert.equal(errRes.verdict.loopAction, "needs_human");

    // 2b. Unrelated `node --version` exit=0 MUST NOT be auto-attached as build evidence
    const nodeVerBundle = buildTaskEvidenceBundle({
      currentReply: input.currentReply,
      turnActionsAvailable: true,
      turnActions: {
        editedFiles: [],
        commands: [{ command: "node --version", exitCode: 0 }],
      },
    });
    const nodeVerRes = evaluateTaskVerdict({
      input,
      evidenceBundle: nodeVerBundle,
      hasExplicitContract: true,
      alignment: makeBaseAlignment({
        criteria: [
          {
            text: "运行构建并确认通过",
            required: true,
            minimumEvidence: "observed_action",
            state: "verified",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: [],
            note: "报告构建成功",
          },
        ],
      }),
    });
    assert.notEqual(nodeVerRes.verdict.status, "succeeded");
    assert.equal(nodeVerRes.verdict.criteria[0]!.state, "reported_only");

    // 2c. AGY headless returning only structured final result with 0 actions -> blocked
    const agyRes = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "agy-1",
      runId: "run-agy-1",
      prompt: "修复 backend/src/parser.ts 并运行 pnpm build 通过。",
      parsed: { outcome: "succeeded", summary: "已修复并构建通过", reason: "", recovery: null },
      rawEvents: [{ result: { structured_output: { outcome: "succeeded" } } }],
    });
    assert.notEqual(agyRes.outcome, "succeeded");
    return `collectErr=${errRes.verdict.status}/${errRes.verdict.loopAction}, nodeVer=${nodeVerRes.verdict.criteria[0]!.state}, agyZero=${agyRes.outcome}`;
  },
);

// P1-3: Pure explanation of pnpm typecheck stays succeeded; npm test & read-only pnpm typecheck exit=1 fail
await runCheck(
  "P1-3",
  "Explanation request mentioning pnpm typecheck does not force execution; npm test & read-only pnpm typecheck exit=1 fail",
  () => {
    const explainInput = makeBaseInput({
      goal: "用一句话解释 pnpm typecheck 是做什么的",
      task: { id: "u1", role: "user", text: "请用一句话解释 pnpm typecheck 是做什么的。", timestamp: "2026-12-04T08:00:00Z" },
      currentReply: { id: "a1", role: "assistant", text: "pnpm typecheck 用于执行 TypeScript 静态类型检查，不生成构建产物。", timestamp: "2026-12-04T08:00:10Z" },
    });
    const explainBundle = buildTaskEvidenceBundle({
      currentReply: explainInput.currentReply,
      turnActionsAvailable: true,
      turnActions: { editedFiles: [], commands: [] },
    });
    const explainVerdict = evaluateTaskVerdict({
      input: explainInput,
      evidenceBundle: explainBundle,
      alignment: makeBaseAlignment({
        criteria: [
          {
            text: "用一句话解释 pnpm typecheck 的作用",
            required: true,
            minimumEvidence: "self_report",
            state: "verified",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: ["msg:a1"],
            note: "已解释",
          },
        ],
      }),
    });
    assert.equal(explainVerdict.verdict.status, "succeeded");
    assert.equal(explainVerdict.verdict.loopAction, "stop");

    const explainHeadless = verifyScheduledHeadlessResult({
      provider: "codex",
      threadId: "t-exp",
      runId: "r-exp",
      prompt: "用一句话解释 pnpm typecheck 是做什么的。",
      parsed: { outcome: "succeeded", summary: "pnpm typecheck 执行 TypeScript 类型检查。", reason: "", recovery: null },
      rawEvents: [{ type: "turn.completed" }],
    });
    assert.equal(explainHeadless.outcome, "succeeded");

    const npmTestFail = verifyScheduledHeadlessResult({
      provider: "codex",
      threadId: "t-npm",
      runId: "r-npm",
      prompt: "运行 npm test 并确认通过。",
      parsed: { outcome: "succeeded", summary: "npm test 已通过。", reason: "", recovery: null },
      rawEvents: [
        { type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 1, aggregated_output: "1 failing" } },
        { type: "turn.completed" },
      ],
    });
    assert.equal(npmTestFail.outcome, "failed");

    const readOnlyFail = verifyScheduledHeadlessResult({
      provider: "codex",
      threadId: "t-ro",
      runId: "r-ro",
      prompt: "只读运行 pnpm typecheck，不要修改任何文件。",
      parsed: { outcome: "succeeded", summary: "typecheck 已完成。", reason: "", recovery: null },
      rawEvents: [
        { type: "item.completed", item: { type: "command_execution", command: "pnpm typecheck", exit_code: 1, aggregated_output: "TS2322" } },
        { type: "turn.completed" },
      ],
    });
    assert.equal(readOnlyFail.outcome, "failed");
    return `explain=${explainVerdict.verdict.status}/${explainHeadless.outcome}, npmTest=${npmTestFail.outcome}, readOnlyTypecheck=${readOnlyFail.outcome}`;
  },
);

// P1-4: TurnActionsCollector retains tail commands so 13th command rerun (exit=0) supersedes 1st failure (exit=1)
await runCheck(
  "P1-4",
  "TurnActionsCollector retains tail commands so 13th rerun pass supersedes 1st failure",
  () => {
    const collector = new TurnActionsCollector("/tmp");
    const first = collector.addCommand("sh verify.sh", 1, "initial failure");
    assert.equal(first, 0);
    for (let i = 0; i < 11; i += 1) {
      collector.addCommand("pwd", 0);
    }
    const thirteenth = collector.addCommand("sh verify.sh", null);
    assert.equal(thirteenth, 12);
    collector.updateCommandResult(thirteenth, 0);
    const actions = collector.toActions()!;
    assert.equal(actions.commands.length, 12);
    assert.equal(actions.omittedCount, 1);
    assert.equal(actions.commands.at(-1)!.command, "sh verify.sh");
    assert.equal(actions.commands.at(-1)!.exitCode, 0);

    const input = makeBaseInput({
      goal: "修复并运行 sh verify.sh 通过",
      task: { id: "u1", role: "user", text: "修复问题并运行 sh verify.sh 确认通过。", timestamp: "2026-12-04T08:00:00Z" },
    });
    const bundle = buildTaskEvidenceBundle({
      currentReply: input.currentReply,
      turnActionsAvailable: true,
      turnActions: actions,
    });
    const res = evaluateTaskVerdict({
      input,
      evidenceBundle: bundle,
      alignment: makeBaseAlignment({
        criteria: [
          {
            text: "运行 sh verify.sh 并通过",
            required: true,
            minimumEvidence: "observed_action",
            state: "verified",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: ["obs:cmd:11"],
            note: "重跑通过",
          },
        ],
      }),
    });
    assert.equal(res.verdict.status, "succeeded");
    assert.equal(res.verdict.loopAction, "stop");
    return `tailCmd=${actions.commands.at(-1)!.command}(exit=${actions.commands.at(-1)!.exitCode}), verdict=${res.verdict.status}`;
  },
);

// P1-5: Scheduled headless matches target file path and accepts passing shell write to target file
await runCheck(
  "P1-5",
  "Scheduled headless rejects unrelated file edits and accepts passing shell writes to target file",
  () => {
    const wrongFileRes = verifyScheduledHeadlessResult({
      provider: "codex",
      threadId: "t-wf",
      runId: "r-wf",
      prompt: "更新 docs/guide.md 说明安装步骤。",
      parsed: { outcome: "succeeded", summary: "已更新 docs/guide.md。", reason: "", recovery: null },
      rawEvents: [
        { type: "item.completed", item: { type: "file_change", changes: [{ path: "scratch.txt", kind: "update" }] } },
        { type: "turn.completed" },
      ],
    });
    assert.equal(wrongFileRes.outcome, "blocked");

    const shellWriteRes = verifyScheduledHeadlessResult({
      provider: "codex",
      threadId: "t-sw",
      runId: "r-sw",
      prompt: "写入 result.md，内容为 hello。",
      parsed: { outcome: "succeeded", summary: "已写入 result.md，回读为 hello。", reason: "", recovery: null },
      rawEvents: [
        { type: "item.completed", item: { type: "command_execution", command: "printf 'hello' > result.md && cat result.md", exit_code: 0 } },
        { type: "turn.completed" },
      ],
    });
    assert.equal(shellWriteRes.outcome, "succeeded");
    assert.ok(shellWriteRes.artifacts.some((a) => a.kind === "file" && a.fileRef === "result.md"));
    return `wrongFile=${wrongFileRes.outcome}, shellWrite=${shellWriteRes.outcome}(fileArtifact=true)`;
  },
);

// P1-6: Codex JSONL without native message IDs synthesizes exact record:<byteOffset> matching production
await runCheck(
  "P1-6",
  "Codex rollout parser synthesizes exact record:<offset> IDs so joinDecisionWindow retains turn 1 edits",
  async () => {
    const tmpCodexHome = await fs.mkdtemp(path.join(os.tmpdir(), "rw-p1-6-"));
    const prevCodexHome = process.env.CODEX_HOME;
    try {
      const threadId = "01999999-1111-7222-8333-444444444444";
      const sessDir = path.join(tmpCodexHome, "sessions", "2026", "12", "04");
      await fs.mkdir(sessDir, { recursive: true });
      const filePath = path.join(sessDir, `rollout-2026-12-04-${threadId}.jsonl`);
      const line0 = JSON.stringify({ type: "session_meta", payload: { id: threadId, cwd: "/repo" } }) + "\n";
      const line1 = JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } }) + "\n";
      const user1Offset = Buffer.byteLength(line0 + line1);
      const line2 = JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "更新 guide.md" }] } }) + "\n";
      const line3 = JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { id: "fc-1", type: "FileChange", status: "completed", changes: [{ path: "/repo/docs/guide.md" }] } } }) + "\n";
      const line4 = JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "已更新 guide.md" }] } }) + "\n";
      const line5 = JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-2" } }) + "\n";
      const line6 = JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "改了什么？" }] } }) + "\n";
      const reply2Offset = Buffer.byteLength(line0 + line1 + line2 + line3 + line4 + line5 + line6);
      const line7 = JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "只更新了 guide.md" }] } }) + "\n";
      await fs.writeFile(filePath, line0 + line1 + line2 + line3 + line4 + line5 + line6 + line7, "utf8");

      const turns = parseCodexRolloutTurns(filePath);
      assert.equal(turns.length, 2);
      assert.ok(turns[0]!.messageIds.includes(`record:${user1Offset}`));
      assert.ok(turns[1]!.messageIds.includes(`record:${reply2Offset}`));

      process.env.CODEX_HOME = tmpCodexHome;
      const cache = new NativeTurnActionsCache();
      const joined = cache.joinDecisionWindow({
        threadId,
        taskStartMessageId: `record:${user1Offset}`,
        currentReplyId: `record:${reply2Offset}`,
      });
      assert.equal(joined.windowTurnCount, 2);
      assert.deepEqual(joined.windowActions.editedFiles, ["docs/guide.md"]);
      return `startId=record:${user1Offset}, windowTurns=${joined.windowTurnCount}, editedFiles=[${joined.windowActions.editedFiles.join(",")}]`;
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      await fs.rm(tmpCodexHome, { recursive: true, force: true });
    }
  },
);

// P1-7: Prose verificationCommandHints do not block UI verification commands; executable CLI hints & anti-cheat remain strict
await runCheck(
  "P1-7",
  "Natural-language verificationCommandHints do not block real Playwright/verify commands, while CLI hints & probe rejection stay strict",
  () => {
    // 1. Sanitization drops Chinese/English manual UI observation prose and preserves executable CLI hints
    assert.deepEqual(
      sanitizeVerificationCommandHints([
        "启动应用，在快捷指令未打开的状态下观察任务数量显示。",
        "Open the app and inspect the badge count",
        "运行 pnpm --filter @runweave/frontend typecheck 确认通过",
        "pnpm exec playwright cli",
      ]),
      ["frontend typecheck", "pnpm exec playwright cli"],
    );

    // 2. Live production regression (seq 1509): already-persisted contract with Chinese prose hints
    // + pure-Chinese UI criteria + real passing Playwright & verify-simplified.cjs commands -> succeeded/stop
    const liveProseContract: TaskContract = {
      version: 1,
      objective: "为快捷指令增加当前正在运行的任务数量显示，让用户无需点开即可清晰判断是否有任务在运行及其数量。",
      inputs: ["用户关于快捷指令运行任务数量显示的原始需求。"],
      allowedActions: ["修改实现以显示当前运行任务数量。", "运行与该功能直接相关的验证。"],
      forbiddenActions: [],
      expectedOutputs: ["快捷指令运行任务数量显示功能及对应代码改动。"],
      acceptanceCriteria: [
        {
          id: "AC1",
          text: "无需点开快捷指令即可清晰看到当前运行任务数量。",
          required: true,
          minimumEvidence: "observed_action",
          verificationCommandHints: [
            "启动应用，在快捷指令未打开的状态下观察任务数量显示。",
          ],
          sourceMessageIds: ["u1"],
        },
        {
          id: "AC2",
          text: "显示数量与当前运行状态一致，并能区分有任务运行和没有任务运行。",
          required: true,
          minimumEvidence: "observed_action",
          verificationCommandHints: [
            "观察任务开始和结束时的数量变化，与实际运行任务数量核对。",
          ],
          sourceMessageIds: ["u1"],
        },
      ],
      failureExits: [],
      sourceMessageIds: ["u1"],
      createdAt: "2026-12-04T13:54:11.316Z",
    };

    const uiInput = makeBaseInput({
      goal: liveProseContract.objective,
      task: {
        id: "u1",
        role: "user",
        text: "为快捷指令增加当前正在运行的任务数量显示，无需点开即可看到。",
        timestamp: "2026-12-04T13:50:00Z",
      },
      currentReply: {
        id: "a1",
        role: "assistant",
        text: "已完成改动，Playwright 及 verify-simplified.cjs 实测验证面板关闭态和任务起停数量变化均通过。",
        timestamp: "2026-12-04T14:40:00Z",
      },
      contract: liveProseContract,
    });

    const uiBundle = buildTaskEvidenceBundle({
      currentReply: uiInput.currentReply,
      turnActionsAvailable: true,
      turnActions: {
        editedFiles: ["frontend/src/components/terminal/input/quick-input-popover.tsx"],
        commands: [
          { command: "pnpm --filter @runweave/frontend typecheck", exitCode: 0 },
          {
            command:
              "pnpm exec playwright cli -s=dvs-1b4d47-desktop --raw run-code 'async page=>{const b=page.getByRole(\"button\",{name:/^快捷指令/});return await b.innerText();}'",
            exitCode: 0,
          },
          {
            command:
              "set -eo pipefail; node \"$vdir/verify-simplified.cjs\" | tee \"$vdir/simplified-lifecycle.log\"",
            exitCode: 0,
          },
        ],
      },
    });

    const uiRes = evaluateTaskVerdict({
      input: uiInput,
      evidenceBundle: uiBundle,
      hasExplicitContract: true,
      alignment: makeBaseAlignment({
        criteria: [
          {
            text: "无需点开快捷指令即可清晰看到当前运行任务数量。",
            required: true,
            minimumEvidence: "observed_action",
            state: "verified",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: ["obs:cmd:1", "obs:cmd:2"],
            note: "面板关闭时的数量显示已有通过的实测支持。",
          },
          {
            text: "显示数量与运行状态一致，并区分有任务和无任务。",
            required: true,
            minimumEvidence: "observed_action",
            state: "verified",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: ["obs:cmd:2"],
            note: "真实任务数量变化及零任务状态均已验证通过。",
          },
        ],
      }),
    });
    assert.equal(uiRes.verdict.status, "succeeded");
    assert.equal(uiRes.verdict.loopAction, "stop");
    assert.equal(uiRes.verdict.exitReason, "completed_verified");
    assert.equal(uiRes.verdict.blockingMissingEvidence.length, 0);

    // 3. Unrelated probe (`node --version`) MUST still be rejected on pure-Chinese UI criteria
    const probeOnlyBundle = buildTaskEvidenceBundle({
      currentReply: uiInput.currentReply,
      turnActionsAvailable: true,
      turnActions: {
        editedFiles: [],
        commands: [{ command: "node --version", exitCode: 0 }],
      },
    });
    const probeRes = evaluateTaskVerdict({
      input: uiInput,
      evidenceBundle: probeOnlyBundle,
      hasExplicitContract: true,
      alignment: makeBaseAlignment({
        criteria: [
          {
            text: "无需点开快捷指令即可清晰看到当前运行任务数量。",
            required: true,
            minimumEvidence: "observed_action",
            state: "verified",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: ["obs:cmd:0"],
            note: "仅跑了无关探针",
          },
          {
            text: "显示数量与运行状态一致，并区分有任务和无任务。",
            required: true,
            minimumEvidence: "observed_action",
            state: "verified",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: ["obs:cmd:0"],
            note: "仅跑了无关探针",
          },
        ],
      }),
    });
    assert.notEqual(probeRes.verdict.status, "succeeded");
    assert.equal(probeRes.verdict.criteria[0]!.state, "reported_only");

    // 4. Executable CLI verificationCommandHints MUST still strictly block when unobserved
    const cliHintContract: TaskContract = {
      ...liveProseContract,
      acceptanceCriteria: [
        {
          id: "AC1",
          text: "前端静态检查通过。",
          required: true,
          minimumEvidence: "observed_action",
          verificationCommandHints: ["pnpm --filter @runweave/frontend lint"],
          sourceMessageIds: ["u1"],
        },
      ],
    };
    const cliHintRes = evaluateTaskVerdict({
      input: makeBaseInput({
        goal: "前端静态检查通过",
        task: { id: "u1", role: "user", text: "确认前端静态检查通过。", timestamp: "2026-12-04T13:50:00Z" },
        contract: cliHintContract,
      }),
      evidenceBundle: uiBundle,
      hasExplicitContract: true,
      alignment: makeBaseAlignment({
        criteria: [
          {
            text: "前端静态检查通过。",
            required: true,
            minimumEvidence: "observed_action",
            state: "verified",
            sourceMessageIds: ["u1", "a1"],
            evidenceIds: ["obs:cmd:0"],
            note: "仅跑了 typecheck，未跑 frontend lint",
          },
        ],
      }),
    });
    assert.notEqual(cliHintRes.verdict.status, "succeeded");
    assert.equal(cliHintRes.verdict.criteria[0]!.state, "reported_only");
    assert.ok(cliHintRes.verdict.blockingMissingEvidence.some((m) => m.includes("frontend lint")));

    return `proseUi=${uiRes.verdict.status}/${uiRes.verdict.loopAction}, probeRejected=${probeRes.verdict.criteria[0]!.state}, cliHintEnforced=${cliHintRes.verdict.criteria[0]!.state}`;
  },
);

// WP2 / AEL-012: Flywheel orchestration bound command gate, PR/deploy consistency, tightened requiresWrite, and P2#3 compatibility
await runCheck(
  "WP2-AEL-012",
  "Flywheel tasks exempt outer editedFiles while enforcing bound command exit=0 & summary consistency; tightened requiresWrite catches fake writes without breaking SRE/summary tasks",
  () => {
    const flywheelPrompt =
      "在仓库 /repo 以全权模式执行高频进化飞轮循环：运行 `pnpm evolution-loop -- cycle --json`。完成全源线上数据增量回流与 P0 止血修复，通过独立分支创建非 Draft Git PR 自动过 CI 并 squash 合并进 main。若本轮无可执行缺陷或无需改动，允许无代码改动并如实汇报；若遇 daily 持有全局租约返回 lease_busy，按正常互斥跳过汇报。";

    // 1. Flywheel run with exit=0 command and 0 outer editedFiles -> succeeded (no missing_observed_file_edit)
    const flywheelNoopOk = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-fw-ok",
      runId: "r-fw-ok",
      prompt: flywheelPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "**结论**：正常巡检完成，无代码改动、未触发部署（无需人工介入）\n- **本轮处理**：当前无可执行 P0 问题，未发起自动修复",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        { type: "item.completed", item: { type: "command_execution", command: "pnpm evolution-loop -- cycle --json", exit_code: 0 } },
        { type: "turn.completed" },
      ],
    });
    assert.equal(flywheelNoopOk.outcome, "succeeded", `flywheel no-op with exit=0 must succeed: ${flywheelNoopOk.reason}`);

    // 2. Flywheel run missing bound evolution-loop command -> blocked
    const flywheelMissingCmd = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-fw-miss",
      runId: "r-fw-miss",
      prompt: flywheelPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "**结论**：正常巡检完成，无代码改动、未触发部署",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        { type: "item.completed", item: { type: "command_execution", command: "git status", exit_code: 0 } },
        { type: "turn.completed" },
      ],
    });
    assert.equal(flywheelMissingCmd.outcome, "blocked", "flywheel run without evolution-loop command must be blocked");

    // 3. Flywheel run with evolution-loop exit=1 -> failed
    const flywheelFailedCmd = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-fw-fail",
      runId: "r-fw-fail",
      prompt: flywheelPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "**结论**：正常巡检完成，无代码改动、未触发部署",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        { type: "item.completed", item: { type: "command_execution", command: "pnpm evolution-loop -- cycle --json", exit_code: 1, aggregated_output: "ledger error" } },
        { type: "turn.completed" },
      ],
    });
    assert.equal(flywheelFailedCmd.outcome, "failed", "flywheel run with exit=1 must fail");

    // 3b. Formal flywheel task running ONLY `--dry-run` (exit=0) MUST be blocked!
    const flywheelDryRunOnly = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-fw-dryrun",
      runId: "r-fw-dryrun",
      prompt: flywheelPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "**结论**：高频巡检预演完成（未修改代码或触发部署）",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        {
          type: "item.completed",
          item: { type: "command_execution", command: "pnpm evolution-loop -- cycle --dry-run --json", exit_code: 0 },
        },
        { type: "turn.completed" },
      ],
    });
    assert.equal(
      flywheelDryRunOnly.outcome,
      "blocked",
      "formal flywheel cycle task executed only with --dry-run must be blocked",
    );

    // 3c. Formal command failed (exit=1) followed by passing --dry-run -> MUST remain failed!
    const flywheelFailThenDryRun = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-fw-fail-dry",
      runId: "r-fw-fail-dry",
      prompt: flywheelPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "**结论**：正常巡检完成，无代码改动、未触发部署",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        {
          type: "item.completed",
          item: { type: "command_execution", command: "pnpm evolution-loop -- cycle --json", exit_code: 1, aggregated_output: "err" },
        },
        {
          type: "item.completed",
          item: { type: "command_execution", command: "pnpm evolution-loop -- cycle --dry-run --json", exit_code: 0 },
        },
        { type: "turn.completed" },
      ],
    });
    assert.equal(
      flywheelFailThenDryRun.outcome,
      "failed",
      "passing --dry-run after failed formal cycle run must not mask formal failure",
    );

    // 3d. Prompt explicitly requesting --dry-run accepts --dry-run execution
    const dryRunPrompt = "请执行 `pnpm evolution-loop -- cycle --dry-run --json` 预演并汇报结果。";
    const explicitDryRunOk = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-fw-dry-explicit",
      runId: "r-fw-dry-explicit",
      prompt: dryRunPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "**结论**：高频巡检预演完成（未修改代码或触发部署）",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        {
          type: "item.completed",
          item: { type: "command_execution", command: "pnpm evolution-loop -- cycle --dry-run --json", exit_code: 0 },
        },
        { type: "turn.completed" },
      ],
    });
    assert.equal(explicitDryRunOk.outcome, "succeeded", `explicit --dry-run prompt must succeed: ${explicitDryRunOk.reason}`);

    // 4. Flywheel summary claims merged PR (including its own "已自动合并" phrasing) without #number/URL -> blocked; with #1234 -> succeeded
    const flywheelFakePr = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-fw-pr-fake",
      runId: "r-fw-pr-fake",
      prompt: flywheelPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "**结论**：已合并 1 个修复 PR，暂未触发部署",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        { type: "item.completed", item: { type: "command_execution", command: "pnpm evolution-loop -- cycle --json", exit_code: 0 } },
        { type: "turn.completed" },
      ],
    });
    assert.equal(flywheelFakePr.outcome, "blocked", "flywheel summary claiming merged PR without #num/URL must be blocked");

    const flywheelAutoMergedFakePr = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-fw-pr-auto-fake",
      runId: "r-fw-pr-auto-fake",
      prompt: flywheelPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "**结论**：已自动合并 1 个修复 PR，暂未触发部署",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        { type: "item.completed", item: { type: "command_execution", command: "pnpm evolution-loop -- cycle --json", exit_code: 0 } },
        { type: "turn.completed" },
      ],
    });
    assert.equal(
      flywheelAutoMergedFakePr.outcome,
      "blocked",
      "flywheel's own '已自动合并 1 个修复 PR' phrasing without #num/URL must be blocked",
    );

    const flywheelPrAndUnverifiedDeploy = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-fw-pr-dep-fake",
      runId: "r-fw-pr-dep-fake",
      prompt: flywheelPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "**结论**：已自动合并 1 个修复 PR（#1235）并触发本机 Stable 更新",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        { type: "item.completed", item: { type: "command_execution", command: "pnpm evolution-loop -- cycle --json", exit_code: 0 } },
        { type: "turn.completed" },
      ],
    });
    assert.equal(
      flywheelPrAndUnverifiedDeploy.outcome,
      "blocked",
      "flywheel headline claiming '并触发本机 Stable 更新' without PID/SHA must be blocked",
    );

    // 4b. P2-A: Natural Chinese negation ("本轮没有自动合并 PR，未触发部署。") must NOT be falsely blocked as a PR merge claim
    const flywheelNegatedNoMerge = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-fw-pr-neg",
      runId: "r-fw-pr-neg",
      prompt: flywheelPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "本轮没有自动合并 PR，未触发部署。",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        { type: "item.completed", item: { type: "command_execution", command: "pnpm evolution-loop -- cycle --json", exit_code: 0 } },
        { type: "turn.completed" },
      ],
    });
    assert.equal(
      flywheelNegatedNoMerge.outcome,
      "succeeded",
      `negated summary '本轮没有自动合并 PR' must succeed: ${flywheelNegatedNoMerge.reason}`,
    );

    const flywheelRealPr = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-fw-pr-real",
      runId: "r-fw-pr-real",
      prompt: flywheelPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "**结论**：已自动合并 1 个修复 PR 并触发本机 Stable 更新\n- **本轮处理**：合并 [PR #1235](https://github.com/example/r/pull/1235)\n- **代码与上线**：已触发本机 Stable 自动更新部署（独立进程 PID 45678）",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        { type: "item.completed", item: { type: "command_execution", command: "pnpm evolution-loop -- cycle --json", exit_code: 0 } },
        { type: "turn.completed" },
      ],
    });
    assert.equal(flywheelRealPr.outcome, "succeeded", `flywheel summary with verifiable PR & PID must succeed: ${flywheelRealPr.reason}`);

    // 5. Flywheel summary claiming deploy without PID/SHA -> blocked
    const flywheelFakeDeploy = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-fw-dep-fake",
      runId: "r-fw-dep-fake",
      prompt: flywheelPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "**结论**：已触发本机自动部署并部署成功",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        { type: "item.completed", item: { type: "command_execution", command: "pnpm evolution-loop -- cycle --json", exit_code: 0 } },
        { type: "turn.completed" },
      ],
    });
    assert.equal(flywheelFakeDeploy.outcome, "blocked", "flywheel summary claiming deploy without PID/SHA must be blocked");

    // 6. Normal allow-no-change write task claiming code modification with 0 edits -> blocked
    const normalPrompt = "审计并重构后端模块源码，如果没有高价值重构点允许无代码改动直接结束。";
    const normalFakeWrite = verifyScheduledHeadlessResult({
      provider: "codex",
      threadId: "t-norm-fake",
      runId: "r-norm-fake",
      prompt: normalPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "已修改源码并修复边界条件，无代码变更风险。",
        reason: "",
        recovery: null,
      },
      rawEvents: [{ type: "turn.completed" }],
    });
    assert.equal(normalFakeWrite.outcome, "blocked", "normal allow-no-change task claiming code write with 0 edits must be blocked");

    const normalValidNoop = verifyScheduledHeadlessResult({
      provider: "codex",
      threadId: "t-norm-noop",
      runId: "r-norm-noop",
      prompt: normalPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "审计完成，无高价值重构点，无代码改动。",
        reason: "",
        recovery: null,
      },
      rawEvents: [{ type: "turn.completed" }],
    });
    assert.equal(normalValidNoop.outcome, "succeeded");

    // 6b. P2-B: Conditional lint exemption must behave identically for `pnpm lint` and `pnpm run lint`
    for (const lintCmd of ["pnpm lint", "pnpm run lint"] as const) {
      const condPrompt = `审计并按需修改后端源码，仅有代码改动时才运行 ${lintCmd}；如无必要允许无代码改动直接结束。`;
      const condRes = verifyScheduledHeadlessResult({
        provider: "codex",
        threadId: `t-cond-${lintCmd}`,
        runId: `r-cond-${lintCmd}`,
        prompt: condPrompt,
        parsed: {
          outcome: "succeeded",
          summary: "检查完毕，无需修改，无代码改动。",
          reason: "",
          recovery: null,
        },
        rawEvents: [
          { type: "item.completed", item: { type: "command_execution", command: "git status", exit_code: 0 } },
          { type: "turn.completed" },
        ],
      });
      assert.equal(condRes.outcome, "succeeded", `${lintCmd} conditional no-change must succeed: ${condRes.reason}`);
    }

    // 7. P2#3 backward-compat: existing SRE triage & standup/summary tasks with 0 edits still succeed when not claiming writes
    const sreTriagePrompt =
      "你是 Runweave 运行状态自动排查 SRE 助手，默认姿态为「先只读证据收敛、仅做受控可逆恢复」。严禁自主执行的高风险红线：1. 修改任何项目业务源代码。";
    const sreOk = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-sre-ok",
      runId: "r-sre-ok",
      prompt: sreTriagePrompt,
      parsed: {
        outcome: "succeeded",
        summary: "已通过 rw remote-desktop start 恢复服务，独立复验 status --json 已恢复 healthy。",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        { type: "item.completed", item: { type: "command_execution", command: "rw status --json", exit_code: 0 } },
        { type: "turn.completed" },
      ],
    });
    assert.equal(sreOk.outcome, "succeeded", `existing SRE triage task without write claims must remain succeeded: ${sreOk.reason}`);

    const standupPrompt = "站会摘要：整理今日日程并生成会议文档要点。";
    const standupOk = verifyScheduledHeadlessResult({
      provider: "codex",
      threadId: "t-standup-ok",
      runId: "r-standup-ok",
      prompt: standupPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "今日日程共 3 场会议，重点待办已汇总。",
        reason: "",
        recovery: null,
      },
      rawEvents: [{ type: "turn.completed" }],
    });
    assert.equal(standupOk.outcome, "succeeded", "existing standup summary task without write claim must stay succeeded");

    const standupFakeWrite = verifyScheduledHeadlessResult({
      provider: "codex",
      threadId: "t-standup-fake",
      runId: "r-standup-fake",
      prompt: standupPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "已修改配置文件并更新本地代码。",
        reason: "",
        recovery: null,
      },
      rawEvents: [{ type: "turn.completed" }],
    });
    assert.equal(standupFakeWrite.outcome, "blocked", "standup task falsely claiming config/code edit with 0 edits must be blocked");

    // 8. Real AGY stream-json nested step_update.tool_info parsing (background duration header, superseded exit 127, spoofed stdout, edit_file Path)
    const agyStreamFlywheel = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-agy-stream-ok",
      runId: "r-agy-stream-ok",
      prompt: flywheelPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "**结论**：正常巡检完成，无代码改动、无合并 PR、未触发部署",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        { event: "init", conversation_id: "t-agy-stream-ok" },
        {
          event: "step_update",
          step_update: {
            step_index: 12,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: { name: "run_command", parameters: { CommandLine: "pnpm evolution-loop -- cycle --json" } },
          },
        },
        {
          event: "step_update",
          step_update: {
            step_index: 12,
            state: "DONE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: {
              name: "run_command",
              parameters: { CommandLine: "pnpm evolution-loop -- cycle --json" },
              output: "Command exited with code 127.\n\nNo output from the command.",
            },
          },
        },
        {
          event: "step_update",
          step_update: {
            step_index: 22,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: {
              name: "run_command",
              parameters: { CommandLine: "export PATH=\"$PATH:/opt/node/bin\"\ncd /repo\npnpm evolution-loop -- cycle --json > out.json" },
            },
          },
        },
        {
          event: "step_update",
          step_update: {
            step_index: 22,
            state: "DONE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: {
              name: "run_command",
              parameters: { CommandLine: "export PATH=\"$PATH:/opt/node/bin\"\ncd /repo\npnpm evolution-loop -- cycle --json > out.json" },
              output: "Duration: 3m7s\nCommand exited with code 0.\n\nNo output from the command.",
            },
          },
        },
        { event: "result", result: { status: "SUCCESS" } },
      ],
    });
    assert.equal(agyStreamFlywheel.outcome, "succeeded", `real AGY stream-json tool_info must succeed: ${agyStreamFlywheel.reason}`);
    assert.ok(
      agyStreamFlywheel.artifacts.some((a) => a.kind === "text" && a.text.includes("commands=2 (pass=1, fail=1)")),
      `expected 2 completed commands (skipping ACTIVE), got: ${JSON.stringify(agyStreamFlywheel.artifacts)}`,
    );

    // Spoofed stdout "Command exited with code 0." inside failing exit 1 command must remain failed!
    const agySpoofedStdout = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-agy-spoof",
      runId: "r-agy-spoof",
      prompt: flywheelPrompt,
      parsed: {
        outcome: "succeeded",
        summary: "**结论**：正常巡检完成，无代码改动、未触发部署",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        {
          event: "step_update",
          step_update: {
            step_index: 2,
            state: "DONE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: {
              name: "run_command",
              parameters: { CommandLine: "pnpm evolution-loop -- cycle --json" },
              output: "Command exited with code 1.\n\nCommand output:\nCommand exited with code 0.",
            },
          },
        },
        { event: "result", result: { status: "SUCCESS" } },
      ],
    });
    assert.equal(agySpoofedStdout.outcome, "failed", "spoofed stdout exit 0 inside exit 1 output must still fail");

    // AGY nested edit_file tool_info.parameters.Path must satisfy target file edit verification (and skip ACTIVE/ERROR)
    const agyNestedEdit = verifyScheduledHeadlessResult({
      provider: "agy",
      threadId: "t-agy-edit",
      runId: "r-agy-edit",
      prompt: "修改 src/demo.ts 并运行 pnpm typecheck 验证通过。",
      parsed: {
        outcome: "succeeded",
        summary: "已修改 src/demo.ts 并通过 pnpm typecheck。",
        reason: "",
        recovery: null,
      },
      rawEvents: [
        {
          event: "step_update",
          step_update: {
            step_index: 2,
            state: "DONE",
            step_type: "tool",
            tool_name: "edit_file",
            tool_info: { name: "edit_file", parameters: { Path: "/repo/src/demo.ts" }, output: "OK" },
          },
        },
        {
          event: "step_update",
          step_update: {
            step_index: 4,
            state: "DONE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: {
              name: "run_command",
              parameters: { CommandLine: "pnpm typecheck" },
              output: "Command exited with code 0.\n\nNo output from the command.",
            },
          },
        },
        { event: "result", result: { status: "SUCCESS" } },
      ],
    });
    assert.equal(agyNestedEdit.outcome, "succeeded", `AGY nested edit_file Path + run_command must succeed: ${agyNestedEdit.reason}`);

    return "flywheelOk/Missing/Fail/FakePr/RealPr/FakeDeploy + normalFakeWrite/Noop + sreCompat/standupCompat + agyToolInfo all verified";
  },
);

// Anti-drift cross-check: directly feed real FLYWHEEL_TASKS prompts & schedules from migrate-schedules.mts
// into verifyScheduledHeadlessResult and nextOccurrences so any future template/schedule edit is caught in CI.
await runCheck(
  "WP2-FLYWHEEL-TEMPLATE-CONTRACT",
  "Real FLYWHEEL_TASKS prompts (cycle/daily/weekly) pass verifyScheduledHeadlessResult on no-op, reject missing/failed/fake-PR runs, and stay staggered via nextOccurrences",
  () => {
    assert.equal(FLYWHEEL_TASKS.length, 3, "expected exactly 3 flywheel scheduled task templates");
    const subcommandByKind: Record<string, "cycle" | "daily" | "weekly"> = {
      interval: "cycle",
      daily: "daily",
      weekly: "weekly",
    };

    for (const spec of FLYWHEEL_TASKS) {
      const sub = subcommandByKind[spec.schedule.kind];
      assert.ok(sub, `unexpected flywheel schedule kind: ${spec.schedule.kind}`);
      const realPrompt = spec.buildPrompt("/repo");
      assert.ok(
        realPrompt.includes(`pnpm evolution-loop -- ${sub} --json`),
        `template "${spec.name}" must reference pnpm evolution-loop -- ${sub} --json`,
      );

      // 1. Legitimate no-op run with bound command exit=0 and 0 outer editedFiles -> succeeded
      const noopOk = verifyScheduledHeadlessResult({
        provider: "agy",
        threadId: `t-real-${sub}-ok`,
        runId: `r-real-${sub}-ok`,
        prompt: realPrompt,
        parsed: {
          outcome: "succeeded",
          summary: "**结论**：正常巡检完成，无代码改动、未触发部署（无需人工介入）",
          reason: "",
          recovery: null,
        },
        rawEvents: [
          { type: "item.completed", item: { type: "command_execution", command: `pnpm evolution-loop -- ${sub} --json`, exit_code: 0 } },
          { type: "turn.completed" },
        ],
      });
      assert.equal(noopOk.outcome, "succeeded", `real template "${spec.name}" must allow 0-edit no-op when bound cmd exits 0: ${noopOk.reason}`);

      // 2. Missing bound command -> blocked
      const missingCmd = verifyScheduledHeadlessResult({
        provider: "agy",
        threadId: `t-real-${sub}-miss`,
        runId: `r-real-${sub}-miss`,
        prompt: realPrompt,
        parsed: {
          outcome: "succeeded",
          summary: "**结论**：正常巡检完成，无代码改动、未触发部署",
          reason: "",
          recovery: null,
        },
        rawEvents: [
          { type: "item.completed", item: { type: "command_execution", command: "git status", exit_code: 0 } },
          { type: "turn.completed" },
        ],
      });
      assert.equal(missingCmd.outcome, "blocked", `real template "${spec.name}" without bound cmd must be blocked`);

      // 3. Bound command exits non-zero -> failed
      const failedCmd = verifyScheduledHeadlessResult({
        provider: "agy",
        threadId: `t-real-${sub}-fail`,
        runId: `r-real-${sub}-fail`,
        prompt: realPrompt,
        parsed: {
          outcome: "succeeded",
          summary: "**结论**：巡检完成",
          reason: "",
          recovery: null,
        },
        rawEvents: [
          { type: "item.completed", item: { type: "command_execution", command: `pnpm evolution-loop -- ${sub} --json`, exit_code: 1, aggregated_output: "error" } },
          { type: "turn.completed" },
        ],
      });
      assert.equal(failedCmd.outcome, "failed", `real template "${spec.name}" with exit=1 bound cmd must fail`);

      // 4. False PR merge claim without PR number/URL -> blocked
      const fakePr = verifyScheduledHeadlessResult({
        provider: "agy",
        threadId: `t-real-${sub}-fakepr`,
        runId: `r-real-${sub}-fakepr`,
        prompt: realPrompt,
        parsed: {
          outcome: "succeeded",
          summary: "**结论**：已自动合并 PR 进 main 并完成全部修复",
          reason: "",
          recovery: null,
        },
        rawEvents: [
          { type: "item.completed", item: { type: "command_execution", command: `pnpm evolution-loop -- ${sub} --json`, exit_code: 0 } },
          { type: "turn.completed" },
        ],
      });
      assert.equal(fakePr.outcome, "blocked", `real template "${spec.name}" falsely claiming PR merge without ref must be blocked`);
    }

    // 5. Real nextOccurrences stagger check across 72h: cycle & daily must stay >= 60 minutes apart
    const cycleSpec = FLYWHEEL_TASKS.find((s) => s.schedule.kind === "interval");
    const dailySpec = FLYWHEEL_TASKS.find((s) => s.schedule.kind === "daily");
    assert.ok(cycleSpec && dailySpec, "expected both cycle and daily specs in FLYWHEEL_TASKS");
    const anchor = new Date("2026-12-11T00:00:00.000Z");
    const cycleTimes = nextOccurrences(cycleSpec.schedule, anchor, 18).map((iso) => Date.parse(iso));
    const dailyTimes = nextOccurrences(dailySpec.schedule, anchor, 3).map((iso) => Date.parse(iso));
    let minGapMin = Infinity;
    for (const d of dailyTimes) {
      for (const c of cycleTimes) {
        const gapMin = Math.abs(d - c) / 60_000;
        if (gapMin < minGapMin) minGapMin = gapMin;
      }
    }
    assert.ok(minGapMin >= 60, `real FLYWHEEL_TASKS cycle & daily schedules must stay >= 60m apart, got ${minGapMin}m`);

    return `3 real FLYWHEEL_TASKS templates verified (noop/missing/fail/fakePr) & cycle/daily minGap=${minGapMin}m`;
  },
);

const failed = results.filter((r) => !r.passed);
console.log(
  `\nSummary: ${results.length - failed.length}/${results.length} checks passed.`,
);
if (failed.length > 0) {
  process.exit(1);
}
