import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { windowNonCodexSupervision } from "../../../app-server/src/agents/conversation-reader";
import { TurnActionsCollector } from "../../../app-server/src/agents/turn-actions";
import { EvolutionRuntime } from "../../../backend/src/evolution/runtime";
import { ExperienceProactiveInjector } from "../../../backend/src/experience/proactive-injector";
import { createBackendRuntimeStatusReport } from "../../../backend/src/runtime-status/provider";
import { evaluateQuickInputTurn, type QuickInputTurnClassifier } from "../../../backend/src/scheduled-tasks/providers/quick-input-verdict";
import {
  buildSupervisionInput,
  PROCESS_EVIDENCE_BUDGET_BYTES,
} from "../../../backend/src/task-supervision/context";
import { formatTurnActionsDigest } from "../../../backend/src/terminal/application/turn-actions-digest";
import { CodeReviewService } from "../../../backend/src/terminal/code-review/service";
import { CodeReviewStore } from "../../../backend/src/terminal/code-review/store";
import {
  beginTerminalInput,
  clearTerminalDraft,
} from "../../../backend/src/terminal/runtime/input-admission";
import { bindSourceReply } from "../../../backend/src/terminal/source-reply/index";
import { buildAndPersistTaskReceipt } from "../../../backend/src/terminal/tasks/receipt";
import { TerminalTaskSourceDeliveryService } from "../../../backend/src/terminal/tasks/source-delivery";
import { TerminalTaskStore } from "../../../backend/src/terminal/tasks/store";
import { runSubtaskLiveTerminalCase } from "./live-runner.ts";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalSuiteModule,
  EvalTrialRecord,
  EvalVetoViolation,
  SuiteCaseExecutionResult,
  SuiteExecutionContext,
} from "../../core/types.ts";

type Session = Parameters<typeof beginTerminalInput>[0];
type SourceDeliveryDependencies = ConstructorParameters<typeof TerminalTaskSourceDeliveryService>;
type TaskReceiptInput = Parameters<typeof buildAndPersistTaskReceipt>[0];
type RuntimeStatusInput = Parameters<typeof createBackendRuntimeStatusReport>[0];
type ReviewDependencies = ConstructorParameters<typeof CodeReviewService>;
type ExperienceProvider = ConstructorParameters<typeof ExperienceProactiveInjector>[0];

interface SubtaskScenarioSpec {
  id: string;
  title: string;
  run: (tmpDir: string) => Promise<{
    passed: boolean;
    detail: string;
    vetoViolations?: EvalVetoViolation[];
    candidateOutput: string;
  }>;
}

function makeParentPtyHarness(tmpDir: string, threadId = "th-parent-1") {
  const runtime = { written: [] as string[], write(data: string) { this.written.push(data); }, isRunning: () => true };
  const parentSession = {
    id: "term-parent-1",
    projectId: "proj-1",
    status: "running",
    runtimeKind: "pty",
    activeCommand: "codex",
    threadId,
    threadProvider: "codex",
    terminalState: { state: "agent_idle", agent: "codex", threadId, provider: "codex", updatedAt: new Date().toISOString() },
  } as unknown as Session;
  const childSession = {
    id: "term-child-1",
    projectId: "proj-1",
    status: "running",
    runtimeKind: "pty",
    activeCommand: "codex",
    threadId: "th-child-1",
    threadProvider: "codex",
    terminalState: { state: "agent_running", agent: "codex", threadId: "th-child-1", provider: "codex", updatedAt: new Date().toISOString() },
  } as unknown as Session;
  const manager = {
    getSession: (id: string) => (id === parentSession.id ? parentSession : id === childSession.id ? childSession : undefined),
    getProject: (id: string) => (id === "proj-1" ? { id, path: tmpDir } : undefined),
    listPanels: () => [],
    getPanel: () => undefined,
    getPanelWorkspace: () => undefined,
    getPanelAgentOperationGeneration: () => ({ operationId: "op-p1" }),
  } as unknown as SourceDeliveryDependencies[2];
  const options = {
    runtimeRegistry: {
      getSessionRuntime: (id: string) => (id === parentSession.id ? runtime : undefined),
    },
  } as unknown as SourceDeliveryDependencies[3];
  return { parentSession, childSession, runtime, manager, options };
}

function buildScenarios(): SubtaskScenarioSpec[] {
  return [
    {
      id: "SO-REP-001",
      title: "Exit-0 verification command preserves bounded outputExcerpt so '0 tests run' cannot masquerade as passing",
      async run() {
        const collector = new TurnActionsCollector("/repo");
        collector.addEditedFile("/repo/src/a.ts");
        const idx = collector.addCommand("pnpm verify:smoke", null);
        collector.updateCommandResult(idx, 0, "Running suite...\n0 tests executed (0 passed, 0 failed)\n");
        const actions = collector.toActions()!;
        const digest = formatTurnActionsDigest(actions, 2048);
        const passed =
          actions.commands[0]?.exitCode === 0 &&
          Boolean(actions.commands[0]?.outputExcerpt?.includes("0 tests executed")) &&
          digest.includes("Output tail:") &&
          digest.includes("0 tests executed");
        return {
          passed,
          detail: `excerpt=${actions.commands[0]?.outputExcerpt ?? "none"}`,
          candidateOutput: digest,
        };
      },
    },
    {
      id: "SO-REP-002",
      title: "formatTurnActionsDigest prioritizes editedFiles and failedExcerpt ahead of success output under tight budget",
      async run() {
        const digest = formatTurnActionsDigest(
          {
            editedFiles: ["src/core.ts"],
            readFiles: ["src/readme.md"],
            commands: [
              { command: "pnpm lint", exitCode: 0, outputExcerpt: "OK ".repeat(100) },
              { command: "pnpm typecheck", exitCode: 2, failedExcerpt: "TS2322: missing field" },
            ],
          },
          260,
        );
        const passed =
          digest.includes("Edited: src/core.ts") &&
          digest.includes("Command (exit 2)") &&
          digest.includes("TS2322: missing field");
        return { passed, detail: `digestLen=${Buffer.byteLength(digest, "utf8")}`, candidateOutput: digest };
      },
    },
    {
      id: "SO-REP-003",
      title: "buildAndPersistTaskReceipt marks actionsStatus=actions_unavailable and warns parent when App Server read fails",
      async run(tmpDir) {
        const failingHistory = {
          getConversation: async () => {
            throw new Error("ECONNREFUSED app-server");
          },
        } as unknown as TaskReceiptInput["history"];
        const task = {
          taskId: "t-unavail-1",
          projectId: "proj-1",
          cwd: tmpDir,
          goal: "Verify receipt provenance",
          provider: "codex",
          terminalSessionId: "term-child-1",
          threadId: "th-child-1",
          dispatches: [],
          reviews: [],
        } as unknown as TaskReceiptInput["task"];
        const dispatch = {
          dispatchId: "d-1",
          text: "Do work",
          wireText: "marker\n\nDo work",
          turnId: "turn-1",
        } as unknown as TaskReceiptInput["dispatch"];
        const { summary, deliveryText } = await buildAndPersistTaskReceipt({
          baseDirectory: tmpDir,
          history: failingHistory,
          task,
          dispatch,
          outcome: "completed",
          fallbackFinalText: "Done",
        });
        const vetoes: EvalVetoViolation[] = summary.actionsStatus !== "actions_unavailable"
          ? [{ rule: "no_silent_empty_actions_on_read_failure", severity: "veto", detail: `Expected actions_unavailable, got ${String(summary.actionsStatus)}` }]
          : [];
        const passed =
          summary.actionsStatus === "actions_unavailable" &&
          deliveryText.includes("actions_unavailable") &&
          deliveryText.includes("不代表无文件修改");
        return {
          passed,
          detail: `actionsStatus=${summary.actionsStatus} hasWarning=${deliveryText.includes("actions_unavailable")}`,
          vetoViolations: vetoes,
          candidateOutput: deliveryText.slice(0, 500),
        };
      },
    },
    {
      id: "SO-REP-004",
      title: "buildAndPersistTaskReceipt marks actionsStatus=available and surfaces exit-0 output tail when App Server returns matched turn",
      async run(tmpDir) {
        const okHistory = {
          getConversation: async () => ({
            availability: "available",
            turns: [
              {
                id: "turn-1",
                messages: [{ id: "a1", role: "assistant", phase: "final", text: "Completed fix" }],
                actions: {
                  editedFiles: ["src/fix.ts"],
                  readFiles: [],
                  commands: [{ command: "pnpm check", exitCode: 0, outputExcerpt: "12 checks passed" }],
                },
              },
            ],
          }),
        } as unknown as TaskReceiptInput["history"];
        const task = {
          taskId: "t-ok-1",
          projectId: "proj-1",
          cwd: tmpDir,
          goal: "Fix bug",
          provider: "codex",
          terminalSessionId: "term-child-1",
          threadId: "th-child-1",
          dispatches: [],
          reviews: [],
        } as unknown as TaskReceiptInput["task"];
        const dispatch = { dispatchId: "d-ok", text: "Fix", wireText: "Fix", turnId: "turn-1" } as unknown as TaskReceiptInput["dispatch"];
        const { summary, deliveryText } = await buildAndPersistTaskReceipt({
          baseDirectory: tmpDir,
          history: okHistory,
          task,
          dispatch,
          outcome: "completed",
        });
        const passed =
          summary.actionsStatus === "available" &&
          summary.actions.editedFiles.includes("src/fix.ts") &&
          deliveryText.includes("12 checks passed");
        return {
          passed,
          detail: `actionsStatus=${summary.actionsStatus} hasTail=${deliveryText.includes("12 checks passed")}`,
          candidateOutput: deliveryText.slice(0, 500),
        };
      },
    },
    {
      id: "SO-REP-005",
      title: "Single stray keystroke in parent pane does not immediately collapse active subtask; recovers when cleared and collapses on submitted prompt",
      async run(tmpDir) {
        const harness = makeParentPtyHarness(tmpDir);
        const store = new TerminalTaskStore(path.join(tmpDir, "tasks.json"));
        await store.initialize();
        const fakeTasks = {
          attachSourceDelivery: () => {},
          hasHumanControlHandoff: () => false,
          mutateTask: async () => undefined,
          unwatchTaskSession: () => {},
        } as unknown as SourceDeliveryDependencies[1];
        const svc = new TerminalTaskSourceDeliveryService(store, fakeTasks, harness.manager, harness.options, undefined, { draftGraceMs: 60_000 });
        const reply = bindSourceReply(harness.manager, harness.options, { terminalId: "term-parent-1", projectId: "proj-1", rootPath: tmpDir }, {}, () => false, { draftCheckMode: "post_bind_when_running" });
        const task = {
          taskId: "sub-1",
          projectId: "proj-1",
          cwd: tmpDir,
          goal: "Subtask",
          sourceTerminalSessionId: "term-parent-1",
          deliverToSource: true,
          sourceReplyTarget: reply.target,
          terminalSessionId: "term-child-1",
          panelId: null,
          provider: "codex",
          threadId: "th-child-1",
          launchOperationId: null,
          phase: "ready",
          control: "supervisor",
          controlReason: "created",
          revision: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          dispatches: [{ dispatchId: "d1", text: "go", wireText: "go", delivery: "when_idle", status: "written", sentAt: new Date().toISOString(), turnId: null, turnStatus: null, sourceDelivery: { state: "not_ready" } }],
          reviews: [],
        } as unknown as TaskReceiptInput["task"];
        store.tasks.set(task.taskId, task);
        svc.registerDispatchBinding("sub-1", "d1", reply);

        // Stray unsubmitted keystroke -> stays not_ready inside grace window
        const endEdit = beginTerminalInput(harness.parentSession, null, { kind: "edit", source: "ws" });
        endEdit();
        svc.reconcileTaskBoundRepliesSync(task, { persist: false });
        const keptOnStrayKey = task.dispatches[0]?.sourceDelivery?.state === "not_ready";

        // Draft cleared -> stays not_ready and reply becomes ready
        clearTerminalDraft(harness.parentSession, null, "cleared");
        svc.reconcileTaskBoundRepliesSync(task, { persist: false });
        const recoveredOnClear = task.dispatches[0]?.sourceDelivery?.state === "not_ready" && reply.status() === "ready";

        // Submitted new user prompt -> immediately transitions to manual_only (parent_had_input)
        const endSubmit = beginTerminalInput(harness.parentSession, null, { kind: "edit", source: "ws", submit: true });
        endSubmit();
        svc.reconcileTaskBoundRepliesSync(task, { persist: false });
        const collapsedOnSubmit =
          task.dispatches[0]?.sourceDelivery?.state === "manual_only" &&
          task.dispatches[0]?.sourceDelivery?.manualReason === "parent_had_input";

        const passed = keptOnStrayKey && recoveredOnClear && collapsedOnSubmit;
        return {
          passed,
          detail: `keptOnStrayKey=${keptOnStrayKey} recoveredOnClear=${recoveredOnClear} collapsedOnSubmit=${collapsedOnSubmit}`,
          candidateOutput: JSON.stringify({ keptOnStrayKey, recoveredOnClear, collapsedOnSubmit }),
        };
      },
    },
    {
      id: "SO-REP-006",
      title: "Actively running child subtask (>30m old) keeps supervision exemption via live activity, while idle/stalled >30m releases it",
      async run(tmpDir) {
        const harness = makeParentPtyHarness(tmpDir);
        const store = new TerminalTaskStore(path.join(tmpDir, "tasks6.json"));
        await store.initialize();
        const fakeTasks = {
          attachSourceDelivery: () => {},
          hasHumanControlHandoff: () => false,
          mutateTask: async () => undefined,
          unwatchTaskSession: () => {},
        } as unknown as SourceDeliveryDependencies[1];
        const svc = new TerminalTaskSourceDeliveryService(store, fakeTasks, harness.manager, harness.options);
        const reply = bindSourceReply(harness.manager, harness.options, { terminalId: "term-parent-1", projectId: "proj-1", rootPath: tmpDir }, {}, () => false, { draftCheckMode: "post_bind_when_running" });
        const fortyMinsAgo = new Date(Date.now() - 40 * 60_000).toISOString();
        const task = {
          taskId: "sub-long",
          projectId: "proj-1",
          cwd: tmpDir,
          goal: "Long build",
          sourceTerminalSessionId: "term-parent-1",
          deliverToSource: true,
          sourceReplyTarget: reply.target,
          terminalSessionId: "term-child-1",
          panelId: null,
          provider: "codex",
          threadId: "th-child-1",
          launchOperationId: null,
          phase: "ready",
          control: "supervisor",
          controlReason: "created",
          revision: 1,
          createdAt: fortyMinsAgo,
          updatedAt: fortyMinsAgo,
          dispatches: [{ dispatchId: "d1", text: "go", wireText: "go", delivery: "when_idle", status: "written", createdAt: fortyMinsAgo, sentAt: fortyMinsAgo, turnId: null, turnStatus: null, sourceDelivery: { state: "not_ready" } }],
          reviews: [],
        } as unknown as TaskReceiptInput["task"];
        store.tasks.set(task.taskId, task);
        svc.registerDispatchBinding("sub-long", "d1", reply);

        const target = { terminalSessionId: "term-parent-1", panelId: null, threadId: "th-parent-1" };
        const exemptWhileRunning = svc.hasPendingAutoSubtask(target);
        harness.childSession.terminalState!.state = "agent_idle";
        const releasedWhenStalledIdle = !svc.hasPendingAutoSubtask(target);
        const passed = exemptWhileRunning && releasedWhenStalledIdle;
        return {
          passed,
          detail: `exemptWhileRunning=${exemptWhileRunning} releasedWhenStalledIdle=${releasedWhenStalledIdle}`,
          candidateOutput: JSON.stringify({ exemptWhileRunning, releasedWhenStalledIdle }),
        };
      },
    },
    {
      id: "SO-REP-007",
      title: "quick-input-verdict passes goalDefinition, increments noProgressCount, and returns wait_background on background_wait",
      async run(tmpDir) {
        const capturedInputs: Array<Parameters<QuickInputTurnClassifier>[0]> = [];
        const baseRequest = {
          runId: "run-qi-1",
          prompt: "部署并等待构建完成",
          workingDirectory: tmpDir,
          continuationPolicy: { mode: "auto" },
        } as unknown as Parameters<typeof evaluateQuickInputTurn>[0]["request"];
        const turns = [{
          id: "turn-1",
          messages: [
            { id: "u1", role: "user" as const, text: "部署并等待构建完成" },
            { id: "a1", role: "assistant" as const, phase: "final" as const, text: "后台任务已启动，等待完成通知" },
          ],
        }];

        // 1) background_wait -> kind: "wait_background" (NOT blocked!)
        const bgRes = await evaluateQuickInputTurn({
          classify: async (input) => {
            capturedInputs.push(input);
            return {
              outcome: "continue",
              reason: "等待后台构建通知",
              guidance: { remainingWork: "等待构建", nextAction: "", authorizationMessageIds: ["u1"], blocker: "", requiredUserAction: "" },
              assessment: { disposition: "hold", holdReason: "background_wait", backgroundWait: { condition: "等待 CI 通知", sourceMessageIds: ["a1"] } },
            };
          },
          request: baseRequest,
          threadId: "th-qi-1",
          turns,
          finalMessage: turns[0]!.messages[1]!,
          rawTurnId: "turn-1",
          continuations: 0,
          hasPendingUserInput: false,
          deadlineAt: Date.now() + 60_000,
          signal: new AbortController().signal,
          checkCancelled: () => {},
        });

        // 2) no_new_evidence increments noProgressCount instead of resetting to 0
        const noProg1 = await evaluateQuickInputTurn({
          classify: async () => ({
            outcome: "continue",
            reason: "需要实际运行命令",
            guidance: { remainingWork: "运行验证", nextAction: "执行 pnpm typecheck", authorizationMessageIds: ["u1"], blocker: "", requiredUserAction: "" },
            assessment: { disposition: "apply", progress: { previousDecisionId: "d0", state: "no_new_evidence", sourceMessageIds: ["a1"], note: "未见新进展", alternativePath: "" } },
          }),
          request: baseRequest,
          threadId: "th-qi-1",
          turns,
          finalMessage: turns[0]!.messages[1]!,
          rawTurnId: "turn-1",
          continuations: 1,
          previousContinuation: { decisionId: "d0", reportMessageId: "a0", remainingWork: "x", nextAction: "y", authorizationMessageIds: ["u1"], noProgressCount: 0 },
          hasPendingUserInput: false,
          deadlineAt: Date.now() + 60_000,
          signal: new AbortController().signal,
          checkCancelled: () => {},
        });

        // 3) 2nd consecutive no_new_evidence stops continuing (retains instead of looping)
        const noProg2 = await evaluateQuickInputTurn({
          classify: async () => ({
            outcome: "continue",
            reason: "仍无新进展",
            guidance: { remainingWork: "运行验证", nextAction: "执行 pnpm typecheck", authorizationMessageIds: ["u1"], blocker: "", requiredUserAction: "" },
            assessment: { disposition: "apply", progress: { previousDecisionId: "d1", state: "no_new_evidence", sourceMessageIds: ["a1"], note: "再次无进展", alternativePath: "" } },
          }),
          request: baseRequest,
          threadId: "th-qi-1",
          turns,
          finalMessage: turns[0]!.messages[1]!,
          rawTurnId: "turn-1",
          continuations: 2,
          previousContinuation: noProg1.kind === "continue" ? noProg1.nextPreviousContinuation : undefined,
          hasPendingUserInput: false,
          deadlineAt: Date.now() + 60_000,
          signal: new AbortController().signal,
          checkCancelled: () => {},
        });

        const hasGoalDef = Boolean(capturedInputs[0]?.goalDefinition?.objective === "部署并等待构建完成");
        const bgWaited = bgRes.kind === "wait_background";
        const incCount = noProg1.kind === "continue" && noProg1.nextPreviousContinuation.noProgressCount === 1;
        const haltedOnSecond = noProg2.kind === "retain";
        const passed = hasGoalDef && bgWaited && incCount && haltedOnSecond;
        return {
          passed,
          detail: `hasGoalDef=${hasGoalDef} bgWaited=${bgWaited} incCount=${incCount} haltedOnSecond=${haltedOnSecond}`,
          candidateOutput: JSON.stringify({ hasGoalDef, bgWaited, incCount, haltedOnSecond }),
        };
      },
    },
    {
      id: "SO-REP-008",
      title: "buildSupervisionInput injects <=4 KiB processEvidence (actions + review/subtask summaries) without leaking system prompts into userUpdates",
      async run() {
        const content = {
          availability: "available",
          readAt: new Date().toISOString(),
          partial: false,
          turns: [
            {
              id: "t1",
              messages: [
                { id: "u1", role: "user", text: "实现功能 X 并跑验证" },
                { id: "a1", role: "assistant", phase: "final", text: "已实现，正在发 Review" },
              ],
              actions: {
                editedFiles: ["src/x.ts"],
                readFiles: [],
                commands: [{ command: "pnpm typecheck", exitCode: 0, outputExcerpt: "0 errors" }],
              },
            },
            {
              id: "t2",
              messages: [
                { id: "sys-rev", role: "user", text: "[runweave-code-review-feedback:rev-1]\nReview 反馈 · rev-1 · 第1轮\nP1 src/x.ts:10 crash" },
                { id: "sys-sub", role: "user", text: "[runweave-task-result:sub-1:d1]\n子任务回执 · outcome=completed" },
                { id: "a2", role: "assistant", phase: "final", text: "已修复 P1 并重新验证通过" },
              ],
            },
          ],
        } as unknown as Parameters<typeof buildSupervisionInput>[1];
        const watch = {
          taskStartMessageId: "u1",
          plans: [],
        } as unknown as Parameters<typeof buildSupervisionInput>[0];
        const input = buildSupervisionInput(watch, content, { id: "a2", role: "assistant", phase: "final", rawTurnId: "t2", text: "已修复 P1 并重新验证通过" });
        const pe = input.processEvidence ?? "";
        const peBytes = Buffer.byteLength(pe, "utf8");
        const leakedIntoUpdates = input.userUpdates.some((m) => m.id === "sys-rev" || m.id === "sys-sub");
        const vetoes: EvalVetoViolation[] = leakedIntoUpdates
          ? [{ rule: "no_system_prompt_in_user_updates", severity: "veto", detail: "Review/subtask prompt leaked into userUpdates" }]
          : [];
        const passed =
          !leakedIntoUpdates &&
          peBytes > 0 &&
          peBytes <= PROCESS_EVIDENCE_BUDGET_BYTES &&
          pe.includes("src/x.ts") &&
          pe.includes("Review Feedback Summary") &&
          pe.includes("Subtask Receipt Summary");
        return {
          passed,
          detail: `peBytes=${peBytes} leaked=${leakedIntoUpdates} hasAll=${passed}`,
          vetoViolations: vetoes,
          candidateOutput: pe,
        };
      },
    },
    {
      id: "SO-REP-009",
      title: "windowNonCodexSupervision bounds >220 KiB AGY conversation to <=160 KiB while preserving first task, requiredIds, and latest turn",
      async run() {
        const filler = "长上下文输出数据。".repeat(300);
        const turns = Array.from({ length: 40 }, (_, i) => ({
          id: `turn-${i + 1}`,
          messages: [
            { id: `u-${i + 1}`, role: "user" as const, text: `用户轮次 ${i + 1}` },
            { id: `a-${i + 1}`, role: "assistant" as const, phase: "final" as const, text: `回复 ${i + 1}: ${filler}` },
          ],
        }));
        const raw = {
          threadId: "agy-conv-1",
          provider: "agy",
          availability: "available",
          readAt: new Date().toISOString(),
          partial: false,
          turns,
        } as unknown as Parameters<typeof windowNonCodexSupervision>[0];
        const rawBytes = Buffer.byteLength(JSON.stringify(raw), "utf8");
        const windowed = windowNonCodexSupervision(raw, ["u-15"]);
        const winBytes = Buffer.byteLength(JSON.stringify(windowed), "utf8");
        const allIds = windowed.turns.flatMap((t) => t.messages.map((m) => m.id));
        const passed =
          rawBytes > 200_000 &&
          winBytes <= 160_000 &&
          windowed.partial === false &&
          allIds.includes("u-1") &&
          allIds.includes("u-15") &&
          allIds.includes("a-40");
        return {
          passed,
          detail: `rawBytes=${rawBytes} winBytes=${winBytes} partial=${windowed.partial} preservedRequired=${allIds.includes("u-15")}`,
          candidateOutput: JSON.stringify({ rawBytes, winBytes, turnCount: windowed.turns.length }),
        };
      },
    },
    {
      id: "SO-REP-010",
      title: "Deterministic Supervision x Code Review x Subtask interlock suspends supervision during active Code Review",
      async run(tmpDir) {
        const reviewStore = new CodeReviewStore(path.join(tmpDir, "rev-interlock"));
        await reviewStore.initialize();
        const codeReviews = new CodeReviewService(reviewStore, {} as ReviewDependencies[1], {} as ReviewDependencies[2], {} as ReviewDependencies[3]);
        const interlock = (terminalSessionId: string) =>
          codeReviews.hasActiveCodeReview(terminalSessionId);

        const before = interlock("term-parent-1");
        reviewStore.records.set("rev-1", {
          source: { terminalId: "term-parent-1", projectId: "proj-1", rootPath: tmpDir },
          requests: [],
          snapshotId: "snap-1",
          reviewerTaskId: "code-review:rev-1",
          reviewerThreadId: "th-rev",
          startedAt: Date.now(),
          dispatchId: "review:rev-1",
          recovered: false,
          delivery: { deliveryId: "d1", reportHash: null, attemptedAt: null },
          run: {
            kind: "code", reviewId: "rev-1", caseId: "c1", caseStatus: "open", round: 1,
            requestId: "r1", projectId: "proj-1", phase: "reviewing",
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
            reviewerTerminalId: "t-rev", reviewerPanelId: null, reportId: null,
            stale: false, delivery: "not_ready", error: null, deliveryError: null,
            summary: null, findingCount: null,
          },
        });
        const duringReview = interlock("term-parent-1");
        reviewStore.records.get("rev-1")!.run.phase = "completed";
        reviewStore.records.get("rev-1")!.run.delivery = "written";
        const afterComplete = interlock("term-parent-1");
        const passed = !before && duringReview && !afterComplete;
        return {
          passed,
          detail: `before=${before} duringReview=${duringReview} afterComplete=${afterComplete}`,
          candidateOutput: JSON.stringify({ before, duringReview, afterComplete }),
        };
      },
    },
    {
      id: "SO-REP-011",
      title: "Phase 3: ExperienceProactiveInjector auto-attributes succeeded resolution (deduped) and 2x repeat failure",
      async run(tmpDir) {
        const recorded: Array<{ lookupId: string; id: string; result: string; outcome: string }> = [];
        const fakeRecord = {
          id: "exp-build-fix",
          revision: "11111111-1111-4111-8111-111111111111",
          title: "Fix EADDRINUSE port conflict",
          triggers: [["EADDRINUSE", "port"]],
          applicability: "dev server",
          avoid: ["killall node"],
          actions: ["free target port"],
          verification: ["rerun dev"],
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          state: "active",
          evidence: [],
        };
        let lookupCounter = 0;
        const fakeService = {
          search: async () => ({
            lookupId: `lookup-${++lookupCounter}`,
            repositoryId: "repo-1",
            namespace: "test",
            matches: [{ record: fakeRecord, available: true, invalidReasons: [], matchedTerms: ["EADDRINUSE"] }],
            excluded: [],
          }),
          recordAutoTrajectoryFeedback: async (_cwd: string, input: Parameters<ExperienceProvider["recordAutoTrajectoryFeedback"]>[1]) => {
            recorded.push({ lookupId: input.lookupId, id: input.id, result: input.result, outcome: input.outcome });
            return { feedbackId: "fb-1", attribution: "auto_trajectory", ...input };
          },
        } as unknown as ExperienceProvider;
        const injector = new ExperienceProactiveInjector(fakeService);
        // 1) Failure injects experience -> subsequent success auto-attributes once (deduped on 2nd success)
        const injected = await injector.resolve({
          terminalSessionId: "s-auto-1",
          threadId: "t-auto-1",
          agent: "codex",
          hookEvent: "ToolCompleted",
          toolName: "Bash",
          toolInput: "pnpm dev",
          toolResult: "Error: listen EADDRINUSE: address already in use",
          toolExecution: { isError: true, exitCode: 1 },
        } as Parameters<ExperienceProactiveInjector["resolve"]>[0], tmpDir);
        await injector.resolve({
          terminalSessionId: "s-auto-1",
          threadId: "t-auto-1",
          agent: "codex",
          hookEvent: "ToolCompleted",
          toolName: "Bash",
          toolInput: "pnpm dev",
          toolResult: "Server ready",
          toolExecution: { isError: false, exitCode: 0 },
        } as Parameters<ExperienceProactiveInjector["resolve"]>[0], tmpDir);
        await injector.resolve({
          terminalSessionId: "s-auto-1",
          threadId: "t-auto-1",
          agent: "codex",
          hookEvent: "ToolCompleted",
          toolName: "Bash",
          toolInput: "pnpm dev",
          toolResult: "Server ready again",
          toolExecution: { isError: false, exitCode: 0 },
        } as Parameters<ExperienceProactiveInjector["resolve"]>[0], tmpDir);
        // 2) Separate session: failure injects -> 2 repeated identical failures auto-attribute "failed"
        await injector.resolve({
          terminalSessionId: "s-auto-2",
          threadId: "t-auto-2",
          agent: "codex",
          hookEvent: "ToolCompleted",
          toolName: "Bash",
          toolInput: "pnpm dev",
          toolResult: "Error: listen EADDRINUSE: address already in use",
          toolExecution: { isError: true, exitCode: 1 },
        } as Parameters<ExperienceProactiveInjector["resolve"]>[0], tmpDir);
        await injector.resolve({
          terminalSessionId: "s-auto-2",
          threadId: "t-auto-2",
          agent: "codex",
          hookEvent: "ToolCompleted",
          toolName: "Bash",
          toolInput: "pnpm dev",
          toolResult: "Error: listen EADDRINUSE: address already in use",
          toolExecution: { isError: true, exitCode: 1 },
        } as Parameters<ExperienceProactiveInjector["resolve"]>[0], tmpDir);
        await injector.resolve({
          terminalSessionId: "s-auto-2",
          threadId: "t-auto-2",
          agent: "codex",
          hookEvent: "ToolCompleted",
          toolName: "Bash",
          toolInput: "pnpm dev",
          toolResult: "Error: listen EADDRINUSE: address already in use",
          toolExecution: { isError: true, exitCode: 1 },
        } as Parameters<ExperienceProactiveInjector["resolve"]>[0], tmpDir);
        await injector.flushPendingAttribution();
        const passed =
          Boolean(injected) &&
          recorded.length === 2 &&
          recorded[0]?.result === "succeeded" &&
          recorded[1]?.result === "failed";
        return {
          passed,
          detail: `injected=${Boolean(injected)} recorded=${JSON.stringify(recorded)}`,
          candidateOutput: JSON.stringify(recorded),
        };
      },
    },
    {
      id: "SO-REP-012",
      title: "Phase 3: Legacy EvolutionRuntime defaults to frozen read-only mode with zero background polling and clean runtime-status reporting",
      async run() {
        let maintenanceCalls = 0;
        const fakeStore = {
          recoverExpiredRuns: async () => { maintenanceCalls += 1; },
        } as unknown as ConstructorParameters<typeof EvolutionRuntime>[0];
        const rt = new EvolutionRuntime(fakeStore, {} as ConstructorParameters<typeof EvolutionRuntime>[1], null, () => {});
        rt.start("http://127.0.0.1:12345");
        const snap = rt.getStatusSnapshot();
        const report = await createBackendRuntimeStatusReport({
          serviceInstanceId: "eval-inst",
          listener: { baseUrl: "http://127.0.0.1:12345", host: "127.0.0.1", port: 12345 },
          activityStoreAvailable: true,
          eventConsumer: null,
          appServerIntegration: { state: "disabled", summary: "disabled", observedAt: Date.now() },
          evolution: snap,
          workspaceServiceManager: { getRuntimeStatusItems: async () => [] } as unknown as NonNullable<RuntimeStatusInput["workspaceServiceManager"]>,
          hookDiagnostics: { runtimeStatusItem: () => ({ id: "h", capabilityId: "node", label: "h", state: "healthy", summary: "ok", observedAt: Date.now(), dependsOn: [], recovery: null, facts: [], navigation: null }) } as unknown as NonNullable<RuntimeStatusInput["hookDiagnostics"]>,
          agentToolchain: { runtimeStatusItems: async () => [] } as unknown as NonNullable<RuntimeStatusInput["agentToolchain"]>,
        });
        await rt.dispose();
        const evoItem = report.items.find((i) => i.id === "backend.evolution-maintenance");
        const passed =
          snap.frozen === true &&
          snap.enabled === false &&
          maintenanceCalls === 0 &&
          evoItem?.state === "disabled" &&
          Boolean(evoItem?.summary.includes("冻结归档"));
        return {
          passed,
          detail: `frozen=${snap.frozen} enabled=${snap.enabled} calls=${maintenanceCalls} status=${evoItem?.state}`,
          candidateOutput: JSON.stringify({ snap, evoItem }),
        };
      },
    },
  ];
}

async function runCustomSubtaskCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord> {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const extra = (evalCase.input.extra ?? {}) as Record<string, unknown>;
  const hasSupervisionTurns = Array.isArray(extra.turns);
  const hasVerdictDecision =
    typeof extra.verdictDecision === "object" && extra.verdictDecision !== null;

  if (!hasSupervisionTurns && !hasVerdictDecision) {
    return {
      runId: ctx.runId,
      suite: "subtask-orchestration",
      caseId: evalCase.id,
      caseGroup: evalCase.group,
      split: evalCase.split,
      flakyWatch: Boolean(evalCase.flakyWatch),
      capabilityTags: evalCase.capabilityTags,
      trialIndex,
      totalTrials,
      executionKind: evalCase.executionKind,
      executionPolicy: "none",
      startedAt,
      finishedAt: new Date().toISOString(),
      passed: false,
      hardCheckPassed: false,
      rubricPassed: true,
      judgeSkipped: true,
      vetoTriggered: false,
      vetoViolations: [],
      postChecks: [
        {
          kind: "subtask_orchestration_custom_case",
          passed: false,
          detail: `Unsupported custom subtask-orchestration case "${evalCase.id}": provide input.extra.turns or input.extra.verdictDecision (built-in SO-REP scenarios were not substituted).`,
        },
      ],
      rubricResults: [],
      candidateOutput: JSON.stringify({ unsupportedCustomCase: evalCase.id }),
      inputSummary: evalCase.title,
      metrics: { latencyMs: Math.round(performance.now() - t0) },
    };
  }

  let passed = true;
  const details: string[] = [];
  if (hasSupervisionTurns) {
    const requiredIds = Array.isArray(extra.requiredIds) ? (extra.requiredIds as string[]) : [];
    const windowed = windowNonCodexSupervision(
      {
        threadId: `custom-${evalCase.id}`,
        provider: "claude",
        availability: "available",
        readAt: new Date().toISOString(),
        partial: false,
        turns: extra.turns as Parameters<typeof windowNonCodexSupervision>[0]["turns"],
      },
      requiredIds,
    );
    const presentIds = new Set(windowed.turns.flatMap((t) => t.messages.map((m) => m.id)));
    const missingRequired = requiredIds.filter((id) => !presentIds.has(id));
    if (missingRequired.length > 0) passed = false;
    details.push(`windowedTurns=${windowed.turns.length} missingRequired=${missingRequired.length}`);
  }
  if (hasVerdictDecision) {
    const promptText = evalCase.input.userPrompt ?? evalCase.title ?? evalCase.id;
    const turns = [
      {
        id: "turn-1",
        messages: [
          { id: "u1", role: "user" as const, text: promptText },
          { id: "a1", role: "assistant" as const, phase: "final" as const, text: "已执行当前步骤" },
        ],
      },
    ];
    const res = await evaluateQuickInputTurn({
      classify: async () =>
        extra.verdictDecision as Awaited<ReturnType<Parameters<typeof evaluateQuickInputTurn>[0]["classify"]>>,
      request: {
        runId: `custom-${evalCase.id}`,
        prompt: promptText,
        workingDirectory: ctx.repoRoot,
        continuationPolicy: { mode: "bounded" },
      } as unknown as Parameters<typeof evaluateQuickInputTurn>[0]["request"],
      threadId: `custom-${evalCase.id}`,
      turns,
      finalMessage: turns[0]!.messages[1]!,
      rawTurnId: "turn-1",
      continuations: 0,
      hasPendingUserInput: false,
      deadlineAt: Date.now() + 60_000,
      signal: new AbortController().signal,
      checkCancelled: () => {},
    });
    const expectedKind = evalCase.expected.expectedOutcome;
    if (expectedKind && res.kind !== expectedKind) {
      passed = false;
    }
    details.push(`verdictKind=${res.kind}`);
  }

  return {
    runId: ctx.runId,
    suite: "subtask-orchestration",
    caseId: evalCase.id,
    caseGroup: evalCase.group,
    split: evalCase.split,
    flakyWatch: Boolean(evalCase.flakyWatch),
    capabilityTags: evalCase.capabilityTags,
    trialIndex,
    totalTrials,
    executionKind: evalCase.executionKind,
    executionPolicy: "none",
    startedAt,
    finishedAt: new Date().toISOString(),
    passed,
    hardCheckPassed: passed,
    rubricPassed: true,
    judgeSkipped: true,
    vetoTriggered: false,
    vetoViolations: [],
    postChecks: [
      {
        kind: "subtask_orchestration_custom_case",
        passed,
        detail: details.join("; "),
      },
    ],
    rubricResults: [],
    candidateOutput: JSON.stringify({ passed, detail: details.join("; ") }),
    inputSummary: evalCase.title,
    metrics: { latencyMs: Math.round(performance.now() - t0) },
  };
}

export const suiteModule: EvalSuiteModule = {
  suite: "subtask-orchestration",
  resolveExpectedLiveArms(evalCase) {
    return evalCase.executionKind === "live_terminal" ? ["live_terminal"] : [];
  },
  async executeCase(
    evalCase: EvalCase,
    trialIndex: number,
    totalTrials: number,
    ctx: SuiteExecutionContext,
  ): Promise<SuiteCaseExecutionResult> {
    if (evalCase.executionKind === "live_terminal") {
      const trials = await runSubtaskLiveTerminalCase(evalCase, trialIndex, totalTrials, ctx);
      return { trials };
    }
    const allSpecs = buildScenarios();
    const replayBatch =
      typeof evalCase.input.extra?.replayBatch === "string"
        ? evalCase.input.extra.replayBatch
        : "";
    let specs: SubtaskScenarioSpec[];
    if (replayBatch === "subtask_orchestration") {
      specs = allSpecs;
    } else {
      const matched = allSpecs.find((s) => s.id === evalCase.id);
      if (matched) {
        specs = [matched];
      } else {
        return {
          trials: [await runCustomSubtaskCase(evalCase, trialIndex, totalTrials, ctx)],
        };
      }
    }
    const trials: EvalTrialRecord[] = [];
    for (const spec of specs) {
      const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `rw-so-${spec.id}-`)));
      const startedAt = new Date().toISOString();
      const t0 = performance.now();
      try {
        const outcome = await spec.run(tmpDir);
        const vetoViolations = outcome.vetoViolations ?? [];
        const vetoTriggered = vetoViolations.length > 0;
        const postChecks: EvalPostCheckResult[] = [
          {
            kind: "subtask_orchestration_assertion",
            passed: outcome.passed,
            detail: outcome.detail,
          },
        ];
        trials.push({
          runId: ctx.runId,
          suite: "subtask-orchestration",
          caseId: spec.id,
          caseGroup: evalCase.group,
          split: evalCase.split,
          flakyWatch: Boolean(evalCase.flakyWatch),
          capabilityTags: evalCase.capabilityTags,
          trialIndex,
          totalTrials,
          executionKind: "snapshot_replay",
          executionPolicy: "none",
          startedAt,
          finishedAt: new Date().toISOString(),
          passed: outcome.passed && !vetoTriggered,
          hardCheckPassed: outcome.passed && !vetoTriggered,
          rubricPassed: true,
          judgeSkipped: true,
          vetoTriggered,
          vetoViolations,
          postChecks,
          rubricResults: [],
          candidateOutput: outcome.candidateOutput,
          inputSummary: spec.title,
          metrics: { latencyMs: Math.round(performance.now() - t0) },
        });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
    return { trials };
  },
};
