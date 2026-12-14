import { randomUUID } from "node:crypto";
import { settingText } from "@runweave/config-node";
import type { TaskVerdict } from "@runweave/shared/task-contract";
import type {
  ConversationMessage,
  ConversationTurn,
} from "@runweave/shared/terminal/conversation";
import type {
  PreviousSupervisionContinuation,
  SupervisionAssessment,
  SupervisionGoal,
  SupervisionInput,
  TaskOutcome,
} from "@runweave/shared/task-supervision";
import {
  aggregateWindowTurnActions,
  buildFallbackTaskContract,
  buildTaskEvidenceBundle,
} from "../../task-contract";
import { TaskSupervisionClassifier } from "../../task-supervision/classifier";
import {
  buildSupervisionProcessEvidence,
  INPUT_BUDGET_BYTES,
  isSupervisionPrompt,
  readPlans,
  referencedPlans,
} from "../../task-supervision/context";
import { collectDeliverables } from "../../task-supervision/deliverables";
import type { ScheduledProviderRequest, ScheduledProviderResult } from "./types";

export const MAX_IN_PLACE_CONTINUATIONS = 3;
const DEFAULT_CLASSIFICATION_TIMEOUT_MS = 90_000;

export interface QuickInputTurnVerdict {
  outcome: TaskOutcome;
  reason: string;
  guidance: {
    remainingWork: string;
    nextAction: string;
    authorizationMessageIds: string[];
    blocker: string;
    requiredUserAction: string;
  };
  assessment: Pick<
    SupervisionAssessment,
    "disposition" | "holdReason" | "progress" | "backgroundWait"
  >;
  verdict?: TaskVerdict;
}

export type QuickInputTurnClassifier = (
  input: SupervisionInput,
  options: {
    model?: string;
    effort?: string;
    timeoutMs: number;
    signal: AbortSignal;
  },
) => Promise<QuickInputTurnVerdict>;

export function createDefaultQuickInputClassifier(
  directory: string,
): QuickInputTurnClassifier {
  const classifier = new TaskSupervisionClassifier(directory);
  return (input, options) => classifier.run(input, options);
}

export type EvaluatedQuickInputTurn =
  | { kind: "complete"; result: ScheduledProviderResult }
  | {
      kind: "continue";
      decisionId: string;
      followUpPrompt: string;
      nextPreviousContinuation: PreviousSupervisionContinuation;
    }
  | { kind: "wait_background"; condition: string }
  | { kind: "retain"; result: ScheduledProviderResult };

export async function evaluateQuickInputTurn(params: {
  classify: QuickInputTurnClassifier;
  request: Pick<ScheduledProviderRequest, "prompt" | "verificationPrompt" | "runId" | "workingDirectory" | "model" | "effort" | "continuationPolicy">;
  threadId: string;
  turns: Array<{ id?: string; messages: ConversationMessage[]; actions?: ConversationTurn["actions"] }>;
  turnsWithActions?: ConversationTurn[];
  finalMessage: ConversationMessage;
  rawTurnId: string;
  continuations: number;
  previousContinuation?: PreviousSupervisionContinuation;
  hasPendingUserInput: boolean;
  deadlineAt: number;
  signal: AbortSignal;
  checkCancelled: () => void;
}): Promise<EvaluatedQuickInputTurn> {
  const supervisionInput = await buildSupervisionInputForTurn({
    prompt: params.request.verificationPrompt ?? params.request.prompt,
    runId: params.request.runId,
    threadId: params.threadId,
    workingDirectory: params.request.workingDirectory,
    turns: params.turns,
    turnsWithActions: params.turnsWithActions,
    finalMessage: params.finalMessage,
    rawTurnId: params.rawTurnId,
    previousContinuation: params.previousContinuation,
    signal: params.signal,
  });
  const remainingMs = Math.max(1_000, params.deadlineAt - Date.now());
  const configured = Number(
    settingText("backend.taskSupervision.classificationTimeoutMs"),
  );
  const timeoutMs = Math.min(
    remainingMs,
    Number.isSafeInteger(configured) && configured > 0
      ? configured
      : DEFAULT_CLASSIFICATION_TIMEOUT_MS,
  );
  let verdict: QuickInputTurnVerdict | null = null;
  let classifyError: unknown;
  try {
    verdict = await params.classify(supervisionInput, {
      model:
        settingText("backend.taskSupervision.model")?.trim() ||
        params.request.model,
      effort:
        settingText("backend.taskSupervision.effort")?.trim() ||
        params.request.effort,
      timeoutMs,
      signal: params.signal,
    });
  } catch (caught) {
    params.checkCancelled();
    classifyError = caught;
  }

  if (!verdict) {
    const detail =
      classifyError instanceof Error && classifyError.message
        ? `（${classifyError.message}）`
        : "";
    return {
      kind: "retain",
      result: {
        provider: "codex",
        threadId: params.threadId,
        outcome: "blocked",
        summary: params.finalMessage.text,
        reason: `完结状态旁路核对未通过${detail}，遵循宁留勿删已保留执行终端。`,
      },
    };
  }

  const v2 = verdict.verdict;
  const isSucceeded = v2
    ? v2.status === "succeeded"
    : verdict.outcome === "completed" && verdict.assessment.disposition === "apply";

  if (isSucceeded) {
    return {
      kind: "complete",
      result: {
        provider: "codex",
        threadId: params.threadId,
        outcome: "succeeded",
        summary: params.finalMessage.text,
        reason: "",
      },
    };
  }

  const shouldWait = v2
    ? v2.loopAction === "wait"
    : verdict.assessment.disposition === "hold" &&
      verdict.assessment.holdReason === "background_wait";
  if (shouldWait) {
    return {
      kind: "wait_background",
      condition:
        v2?.backgroundWait?.condition ||
        verdict.assessment.backgroundWait?.condition ||
        verdict.reason ||
        "等待后台任务完成通知",
    };
  }

  const shouldContinue = v2
    ? v2.loopAction === "continue"
    : verdict.outcome === "continue" && verdict.assessment.disposition === "apply";

  if (shouldContinue) {
    const nextNoProgressCount =
      verdict.assessment.progress?.state === "no_new_evidence"
        ? (params.previousContinuation?.noProgressCount ?? 0) + 1
        : 0;
    const canContinue =
      params.request.continuationPolicy?.mode !== "off" &&
      params.continuations < MAX_IN_PLACE_CONTINUATIONS &&
      nextNoProgressCount < 2 &&
      !params.hasPendingUserInput;
    if (canContinue) {
      const decisionId = randomUUID();
      return {
        kind: "continue",
        decisionId,
        followUpPrompt: buildContinuationPrompt(
          decisionId,
          params.continuations,
          verdict,
        ),
        nextPreviousContinuation: {
          decisionId,
          reportMessageId: params.finalMessage.id,
          remainingWork: verdict.guidance.remainingWork,
          nextAction: verdict.guidance.nextAction,
          authorizationMessageIds: verdict.guidance.authorizationMessageIds,
          noProgressCount: nextNoProgressCount,
        },
      };
    }
    return {
      kind: "retain",
      result: {
        provider: "codex",
        threadId: params.threadId,
        outcome: "blocked",
        summary: params.finalMessage.text,
        reason:
          params.continuations >= MAX_IN_PLACE_CONTINUATIONS
            ? `终端内自动续接已达 ${MAX_IN_PLACE_CONTINUATIONS} 次上限，剩余工作：${verdict.guidance.remainingWork || verdict.reason}`
            : `仍有待推进步骤（${verdict.guidance.remainingWork || verdict.reason}），已保留执行终端。`,
      },
    };
  }

  const isClarificationOrHuman = v2
    ? v2.status === "needs_clarification" ||
      v2.loopAction === "needs_human" ||
      v2.violations.length > 0
    : verdict.outcome === "blocked";
  const violationDetail = v2?.violations.length
    ? `违规拦截：${v2.violations.map((v) => v.detail).join("；")}`
    : "";
  const clarificationDetail = v2?.clarificationQuestions.length
    ? `待澄清：${v2.clarificationQuestions.join("；")}`
    : "";
  const reason = violationDetail
    ? `${violationDetail}（已保留执行终端供人工核查）`
    : clarificationDetail
      ? `${clarificationDetail}（已保留执行终端）`
      : isClarificationOrHuman
        ? `${verdict.guidance.blocker || verdict.reason}${verdict.guidance.requiredUserAction ? `（需处理：${verdict.guidance.requiredUserAction}）` : ""}`
        : `完成度待人工确认（${verdict.reason}），遵循宁留勿删已保留执行终端。`;
  return {
    kind: "retain",
    result: {
      provider: "codex",
      threadId: params.threadId,
      outcome: "blocked",
      summary: params.finalMessage.text,
      reason,
      recovery:
        isClarificationOrHuman
          ? {
              action: "needs-input",
              category:
                v2?.exitReason === "approval_required" ? "permission" : "input",
              evidence:
                violationDetail ||
                clarificationDetail ||
                verdict.guidance.blocker ||
                verdict.reason,
              nextStep:
                verdict.guidance.requiredUserAction ||
                v2?.clarificationQuestions[0] ||
                verdict.guidance.remainingWork ||
                verdict.reason,
              notBefore: null,
              confirmation: null,
              browser: null,
            }
          : null,
    },
  };
}

async function buildSupervisionInputForTurn(params: {
  prompt: string;
  runId: string;
  threadId: string;
  workingDirectory: string;
  turns: Array<{ id?: string; messages: ConversationMessage[]; actions?: ConversationTurn["actions"] }>;
  turnsWithActions?: ConversationTurn[];
  finalMessage: ConversationMessage;
  rawTurnId: string;
  previousContinuation?: PreviousSupervisionContinuation;
  signal: AbortSignal;
}): Promise<SupervisionInput> {
  const messages = params.turns.flatMap((turn) => turn.messages);
  const realUsers = messages.filter(
    (m) =>
      m.role === "user" &&
      !isSupervisionPrompt(m.text) &&
      !m.text.startsWith("<hook_prompt"),
  );
  const task: ConversationMessage = realUsers[0] ?? {
    id: `quick-input-task:${params.runId}`,
    role: "user",
    text: params.prompt,
    createdAt: new Date().toISOString(),
  };
  const userUpdates = realUsers.slice(1);
  const recentExchanges = messages.filter(
    (m) =>
      m.id !== params.finalMessage.id &&
      m.role === "assistant" &&
      m.phase !== "commentary",
  );
  const plan = await readPlans(
    params.workingDirectory,
    referencedPlans([task, ...userUpdates]),
  ).catch(() => []);
  const goalDefinition: SupervisionGoal = {
    threadId: params.threadId || `quick-input:${params.runId}`,
    revisionId: `quick-input-goal:${params.runId}`,
    version: 1,
    origin: "conversation",
    createdAt: task.createdAt ?? new Date().toISOString(),
    objective: params.prompt,
    completionCriteria: "完成定时/快捷指令中已明确授权的全部交付项与必要验证，未获授权操作不得擅自执行。",
    constraints: "遵循原始指令范围与只读/确认边界；遇到真实外部依赖或权限受阻时明确汇报并保留终端。",
    sourceMessageIds: [task.id, ...userUpdates.map((m) => m.id)],
    plans: plan.map((item) => ({
      path: item.path,
      sourceMessageId: task.id,
      authorizationMessageId: task.id,
    })),
  };
  const processEvidence = buildSupervisionProcessEvidence({
    turns: params.turns.map((turn, idx) => ({
      id: turn.id ?? `turn-${idx + 1}`,
      messages: turn.messages,
      actions: turn.actions,
    })),
  });
  const currentReply: SupervisionInput["currentReply"] = {
    ...params.finalMessage,
    phase: "final",
    rawTurnId: params.rawTurnId,
  };
  const contract = buildFallbackTaskContract({
    goalText: params.prompt,
    task,
    userUpdates,
  });
  const input: SupervisionInput = {
    task,
    goal: params.prompt,
    goalDefinition,
    contract,
    plan,
    userUpdates,
    recentExchanges,
    currentReply,
    ...(params.previousContinuation
      ? { previousContinuation: params.previousContinuation }
      : {}),
  };
  if (
    processEvidence &&
    Buffer.byteLength(JSON.stringify(input), "utf8") +
      Buffer.byteLength(processEvidence, "utf8") +
      64 <=
      INPUT_BUDGET_BYTES
  ) {
    input.processEvidence = processEvidence;
  }
  const remaining =
    INPUT_BUDGET_BYTES - Buffer.byteLength(JSON.stringify(input)) - 512;
  if (remaining > 1_024) {
    input.deliverables = await collectDeliverables(
      params.workingDirectory,
      { ...params.finalMessage, role: "assistant" },
      remaining,
      params.signal,
    ).catch(() => ({ items: [], omittedCount: 0 }));
  }
  const actionTurns =
    params.turnsWithActions ??
    (params.turns.some((t) => Boolean(t.actions))
      ? params.turns.map((t, idx) => ({
          id: t.id ?? `turn-${idx}`,
          messages: t.messages,
          ...(t.actions ? { actions: t.actions } : {}),
        }))
      : undefined);
  if (actionTurns && actionTurns.length > 0) {
    const { actions, windowTurnCount } = aggregateWindowTurnActions(
      actionTurns,
      task.id,
      currentReply.id,
      currentReply.rawTurnId,
    );
    input.evidenceBundle = buildTaskEvidenceBundle({
      currentReply,
      deliverables: input.deliverables,
      turnActions: actions,
      turnActionsAvailable: true,
      windowTurnCount,
      provider: "codex",
    });
  } else {
    input.evidenceBundle = buildTaskEvidenceBundle({
      currentReply,
      deliverables: input.deliverables,
      turnActionsAvailable: false,
      provider: "codex",
    });
  }
  return input;
}

function buildContinuationPrompt(
  decisionId: string,
  priorCount: number,
  verdict: QuickInputTurnVerdict,
): string {
  const { guidance } = verdict;
  return [
    `[runweave-task-supervision:${decisionId}]`,
    "继续执行用户快捷指令中已授权的剩余工作并完成必要验证。已有授权持续有效；不以阶段汇报代替执行。",
    `本轮判断（按当前快捷指令核对，不新增授权）：${verdict.reason}`,
    ...(guidance.remainingWork ? [`尚未完成：${guidance.remainingWork}`] : []),
    ...(guidance.nextAction ? [`下一步：${guidance.nextAction}`] : []),
    ...(guidance.blocker
      ? [`局部依赖：${guidance.blocker}。先执行上述独立步骤，不自行批准待确认事项。`]
      : []),
    ...(priorCount > 0
      ? [`本轮已自动续接 ${priorCount} 次。请结合前文直接推进剩余步骤，避免重复已完成的操作。`]
      : []),
    "完成后给出清晰结果并停止；若确需用户操作或外部条件解锁，直接用自然语言说明阻塞原因与所需操作。",
  ].join("\n\n");
}
