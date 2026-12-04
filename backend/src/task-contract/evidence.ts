import type {
  TaskContract,
  TaskEvidenceBundle,
  TaskEvidenceItem,
} from "@runweave/shared/task-contract";
import type {
  AppServerConversationResponse,
  ConversationMessage,
  ConversationTurn,
  ConversationTurnActions,
} from "@runweave/shared/terminal/conversation";
import type {
  SupervisionDeliverables,
  SupervisionGoal,
  SupervisionInput,
} from "@runweave/shared/task-supervision";
import { resolveForbiddenActionCodes } from "./violations";

export interface ObjectiveTurnActionsInput {
  editedFiles: string[];
  readFiles?: string[];
  commands: Array<{
    command: string;
    exitCode?: number | null;
    failedExcerpt?: string;
    turnId?: string;
  }>;
  errors?: string[];
  omittedCount?: number;
}

const MAX_OBSERVED_EDITS = 48;
const MAX_OBSERVED_COMMANDS = 48;

function sliceTurnsInTaskWindow(
  turns: ConversationTurn[],
  windowStartMessageId?: string,
  currentReplyId?: string,
  currentRawTurnId?: string,
): ConversationTurn[] {
  if (turns.length === 0) return [];

  const matchesId = (turn: ConversationTurn, id?: string): boolean => {
    if (!id) return false;
    return (
      turn.id === id ||
      turn.rawTurnId === id ||
      turn.messages.some((m) => m.id === id || m.rawTurnId === id)
    );
  };

  let endIdx = turns.findIndex(
    (t) => matchesId(t, currentReplyId) || matchesId(t, currentRawTurnId),
  );
  if (endIdx < 0) endIdx = turns.length - 1;

  let startIdx = windowStartMessageId
    ? turns.findIndex((t) => matchesId(t, windowStartMessageId))
    : 0;
  if (startIdx < 0 || startIdx > endIdx) {
    startIdx = Math.max(0, endIdx);
  }

  return turns.slice(startIdx, endIdx + 1);
}

/**
 * Aggregates ConversationTurnActions across the entire task window (contextStart ?? taskStart .. currentReply)
 * so cross-turn implementations followed by explanatory Q&A never lose earlier objective actions.
 */
export function aggregateWindowTurnActions(
  turns: ConversationTurn[],
  windowStartMessageId?: string,
  currentReplyId?: string,
  currentRawTurnId?: string,
): { actions: ObjectiveTurnActionsInput; windowTurnCount: number } {
  const windowTurns = sliceTurnsInTaskWindow(
    turns,
    windowStartMessageId,
    currentReplyId,
    currentRawTurnId,
  );
  const editedSet = new Set<string>();
  const readSet = new Set<string>();
  const errorSet = new Set<string>();
  const editedFiles: string[] = [];
  const readFiles: string[] = [];
  const commands: ObjectiveTurnActionsInput["commands"] = [];
  const errors: string[] = [];
  let omittedCount = 0;

  for (const turn of windowTurns) {
    const act: ConversationTurnActions | undefined = turn.actions;
    if (!act) continue;
    omittedCount += act.omittedCount ?? 0;
    for (const file of act.editedFiles) {
      if (!editedSet.has(file)) {
        if (editedFiles.length < MAX_OBSERVED_EDITS) {
          editedSet.add(file);
          editedFiles.push(file);
        } else {
          omittedCount += 1;
        }
      }
    }
    for (const file of act.readFiles) {
      if (!readSet.has(file)) {
        if (readFiles.length < MAX_OBSERVED_EDITS) {
          readSet.add(file);
          readFiles.push(file);
        } else {
          omittedCount += 1;
        }
      }
    }
    for (const cmd of act.commands) {
      commands.push({
        command: cmd.command,
        exitCode: cmd.exitCode ?? null,
        ...(cmd.failedExcerpt ? { failedExcerpt: cmd.failedExcerpt } : {}),
        turnId: turn.rawTurnId ?? turn.id,
      });
    }
    for (const err of act.errors ?? []) {
      if (!errorSet.has(err)) {
        errorSet.add(err);
        errors.push(err);
      }
    }
  }

  const finalCommands =
    commands.length > MAX_OBSERVED_COMMANDS
      ? (() => {
          omittedCount += commands.length - MAX_OBSERVED_COMMANDS;
          return commands.slice(-MAX_OBSERVED_COMMANDS);
        })()
      : commands;

  return {
    windowTurnCount: windowTurns.length,
    actions: {
      editedFiles,
      readFiles,
      commands: finalCommands,
      ...(errors.length > 0 ? { errors } : {}),
      ...(omittedCount > 0 ? { omittedCount } : {}),
    },
  };
}

export function buildTaskEvidenceBundle(params: {
  currentReply: SupervisionInput["currentReply"];
  deliverables?: SupervisionDeliverables;
  turnActions?: ObjectiveTurnActionsInput;
  turnActionsAvailable: boolean;
  collectionFailed?: boolean;
  windowTurnCount?: number;
  provider?: string;
}): TaskEvidenceBundle {
  const items: TaskEvidenceItem[] = [];

  // 1. Self-report / runtime_error from currentReply
  items.push({
    id: `msg:${params.currentReply.id}`,
    kind: params.currentReply.role === "runtime_error" ? "runtime_error" : "assistant_reply",
    level: "self_report",
    available: true,
    availabilityReason: "available",
    sourceMessageId: params.currentReply.id,
    summary: params.currentReply.text.slice(0, 240),
  });

  // 2. Deliverable snapshots (verified_artifact when available)
  for (const d of params.deliverables?.items ?? []) {
    items.push({
      id: d.id,
      kind: "deliverable_snapshot",
      level: "verified_artifact",
      available: d.availability === "available",
      availabilityReason: d.availability,
      sourceMessageId: d.sourceMessageId,
      reference: d.reference,
      digest: d.digest,
      summary: `${d.reference} (${d.availability})`,
    });
  }

  // 3. Objective observed actions (editedFiles & chronological commands with exitCode)
  if (params.turnActionsAvailable && params.turnActions) {
    params.turnActions.editedFiles.forEach((filePath, idx) => {
      items.push({
        id: `obs:edit:${idx}`,
        kind: "observed_file_edit",
        level: "observed_action",
        available: true,
        availabilityReason: "available",
        filePath,
        summary: `edited ${filePath}`,
      });
    });

    params.turnActions.commands.forEach((cmd, idx) => {
      const exitLabel =
        cmd.exitCode === null || cmd.exitCode === undefined
          ? "exit=unknown"
          : `exit=${cmd.exitCode}`;
      items.push({
        id: `obs:cmd:${idx}`,
        kind: "observed_command",
        level: "observed_action",
        available: true,
        availabilityReason: "available",
        command: cmd.command,
        exitCode: cmd.exitCode ?? null,
        ...(cmd.failedExcerpt ? { failedExcerpt: cmd.failedExcerpt } : {}),
        ...(cmd.turnId ? { turnId: cmd.turnId } : {}),
        sequence: idx,
        summary: `${cmd.command.slice(0, 160)} (${exitLabel})`,
      });
    });
  }

  return {
    version: 1,
    ...(params.provider ? { provider: params.provider } : {}),
    turnActionsAvailable: params.turnActionsAvailable,
    ...(params.collectionFailed ? { collectionFailed: true } : {}),
    ...(params.windowTurnCount !== undefined ? { windowTurnCount: params.windowTurnCount } : {}),
    items,
    omittedDeliverablesCount: params.deliverables?.omittedCount ?? 0,
    ...(params.turnActions?.omittedCount && params.turnActions.omittedCount > 0
      ? { omittedActionsCount: params.turnActions.omittedCount }
      : {}),
    collectedAt: new Date().toISOString(),
  };
}

/**
 * Runtime evidence collector for task-supervision (supports both AGY and Codex).
 * Reuses App Server getConversation(threadId, { includeActions: true }) and fails
 * conservatively to turnActionsAvailable=false without throwing.
 */
export async function collectTaskEvidence(params: {
  threadId: string;
  windowStartMessageId?: string;
  currentReply: SupervisionInput["currentReply"];
  deliverables?: SupervisionDeliverables;
  fetchConversationWithActions?: (
    threadId: string,
  ) => Promise<AppServerConversationResponse | null>;
  turnsWithActions?: ConversationTurn[];
  provider?: string;
}): Promise<TaskEvidenceBundle> {
  if (params.turnsWithActions) {
    const { actions, windowTurnCount } = aggregateWindowTurnActions(
      params.turnsWithActions,
      params.windowStartMessageId,
      params.currentReply.id,
      params.currentReply.rawTurnId,
    );
    return buildTaskEvidenceBundle({
      currentReply: params.currentReply,
      deliverables: params.deliverables,
      turnActions: actions,
      turnActionsAvailable: true,
      windowTurnCount,
      provider: params.provider,
    });
  }

  let collectionFailed = false;
  if (params.fetchConversationWithActions) {
    try {
      const conversation = await params.fetchConversationWithActions(params.threadId);
      if (conversation && conversation.availability === "available") {
        const { actions, windowTurnCount } = aggregateWindowTurnActions(
          conversation.turns,
          params.windowStartMessageId,
          params.currentReply.id,
          params.currentReply.rawTurnId,
        );
        return buildTaskEvidenceBundle({
          currentReply: params.currentReply,
          deliverables: params.deliverables,
          turnActions: actions,
          turnActionsAvailable: true,
          windowTurnCount,
          provider: conversation.provider || params.provider,
        });
      }
      collectionFailed = true;
    } catch {
      // Conservative fallback: record turnActionsAvailable=false + collectionFailed=true without crashing.
      collectionFailed = true;
    }
  }

  return buildTaskEvidenceBundle({
    currentReply: params.currentReply,
    deliverables: params.deliverables,
    turnActionsAvailable: false,
    ...(collectionFailed ? { collectionFailed: true } : {}),
    provider: params.provider,
  });
}

/**
 * Deterministic fallback contract projection from a 3-box SupervisionGoal (or raw task)
 * when an explicit LLM-generated 7-element TaskContract is not yet attached.
 */
export function buildFallbackTaskContract(params: {
  goalDefinition?: SupervisionGoal;
  goalText: string;
  task: ConversationMessage;
  userUpdates: ConversationMessage[];
}): TaskContract {
  const existing = params.goalDefinition?.contract;
  if (existing) return existing;

  const userMessages = [params.task, ...params.userUpdates];
  const constraintsText = params.goalDefinition?.constraints ?? "";
  const forbiddenCodes = resolveForbiddenActionCodes({
    constraintsText,
    userMessages,
  });
  const rawCriteriaLines = (params.goalDefinition?.completionCriteria ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, "").trim())
    .filter(Boolean);
  const criteriaTexts =
    rawCriteriaLines.length > 0 ? rawCriteriaLines : [params.goalText.slice(0, 220) || "完成用户请求"];
  const sourceMessageIds =
    params.goalDefinition?.sourceMessageIds.length
      ? params.goalDefinition.sourceMessageIds
      : [params.task.id];

  const isReadOnly = forbiddenCodes.includes("no_file_write");
  const PROHIBITIVE_CONSTRAINT_RE =
    /(?:禁止|严禁|不要|不得|不可|切勿|不允许|勿|只读|先别|不(?:能|准|可)修改)/u;
  const constraintLines = constraintsText
    ? constraintsText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
    : [];
  const prohibitiveLines = constraintLines.filter((l) => PROHIBITIVE_CONSTRAINT_RE.test(l));
  const scopeAllowLines = constraintLines.filter((l) => !PROHIBITIVE_CONSTRAINT_RE.test(l));

  return {
    version: 1,
    objective: params.goalDefinition?.objective ?? params.goalText,
    inputs: params.goalDefinition?.plans.map((p) => p.path) ?? [],
    allowedActions: [
      ...(isReadOnly
        ? ["只读排查、分析与回答（禁止修改文件）"]
        : ["按用户授权范围执行分析、代码修改与本地验证"]),
      ...scopeAllowLines.slice(0, 6),
    ],
    forbiddenActions: [
      ...forbiddenCodes.map((code) => ({ code, description: code })),
      ...prohibitiveLines.slice(0, 6).map((description) => ({ description })),
    ],
    expectedOutputs: criteriaTexts.slice(0, 6),
    acceptanceCriteria: criteriaTexts.slice(0, 12).map((text, idx) => ({
      id: `c-${idx + 1}`,
      text: text.slice(0, 240),
      required: true,
      minimumEvidence: isReadOnly ? "self_report" : "self_report",
      sourceMessageIds: sourceMessageIds.slice(0, 4),
    })),
    failureExits: [
      "触犯禁止动作时立即停止并转人工核查",
      "存在范围歧义或越权审批需求时停下请求澄清",
      "缺少必需客观证据或验证失败时不得判为成功",
    ],
    sourceMessageIds,
    createdAt: params.goalDefinition?.createdAt ?? new Date().toISOString(),
  };
}
