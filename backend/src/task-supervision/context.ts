import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type {
  ConversationContent,
  ConversationMessage,
  SupervisionConversationResponse,
} from "@runweave/shared/terminal/conversation";
import type {
  SupervisionInput,
  SupervisionPlan,
  TaskWatch,
  PreviousSupervisionContinuation,
} from "@runweave/shared/task-supervision";

import {
  isRunweaveSystemUserPrompt,
  isRunweaveTaskResultPrompt,
  RUNWEAVE_CODE_REVIEW_FEEDBACK_PREFIX,
  RUNWEAVE_TASK_RESULT_PREFIX,
} from "@runweave/shared/terminal/task";
import { formatTurnActionsDigest } from "../terminal/application/turn-actions-digest";
import { buildFallbackTaskContract } from "../task-contract";

// Conservative bound for the default Codex model. Required material is never truncated.
export const INPUT_BUDGET_BYTES = 180_000;
export const PROCESS_EVIDENCE_BUDGET_BYTES = 4_096;
export const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
export const isTaskResultPrompt = isRunweaveTaskResultPrompt;
export const isSupervisionPrompt = isRunweaveSystemUserPrompt;
export async function readWatchContext(
  watch: TaskWatch,
  threadId: string,
  read: (
    threadId: string,
    ids: string[],
  ) => Promise<SupervisionConversationResponse>,
  recentOnly = false,
) {
  const current = watch.target.threadId === threadId;
  const ids = current
    ? [
        ...new Set([
          ...(watch.contextStartMessageId ? [watch.contextStartMessageId] : []),
          ...(recentOnly
            ? []
            : [
                watch.taskStartMessageId,
                ...(watch.evidenceMessageIds ?? []),
                ...(watch.completedReplyIds ?? []),
                ...(watch.goalDefinition?.sourceMessageIds ?? []),
                ...(watch.goalDefinition?.plans.flatMap((p) => [p.sourceMessageId, p.authorizationMessageId]) ?? []),
              ]),
        ]),
      ].filter((id) => !id.startsWith("pending:") && !id.startsWith("goal-manual:"))
    : [];
  if (ids.length > 63)
    throw new Error(
      "当前会话必要证据引用超过预算；本次未自动继续，监听保持开启。",
    );
  const source = await read(threadId, ids);
  if (
    current &&
    watch.sourceVersion &&
    source.sourceVersion &&
    watch.sourceVersion !== source.sourceVersion
  )
    throw new Error(
      "CONTEXT_SOURCE_CHANGED: 原始会话已替换，旧来源不可复用；请在新会话继续任务。",
    );
  return scopeWatchContext(current ? watch.contextStartMessageId : undefined, source);
}
/** Apply the same reset boundary to every reader, including goal regeneration. */
export function scopeWatchContext(
  startMessageId: string | undefined,
  source: SupervisionConversationResponse,
): SupervisionConversationResponse {
  if (!startMessageId) return source;
  const messages = messagesFrom(source);
  if (!messages.some((message) => message.id === startMessageId && message.role === "user"))
    throw new Error("监控重置起点不可读，未使用旧上下文；请从最新请求重新重置。");
  let started = false;
  const turns = source.turns.map((turn) => ({
    ...turn,
    messages: turn.messages.filter((message) => {
      if (message.id === startMessageId) started = true;
      return started;
    }),
  })).filter((turn) => turn.messages.length);
  const runtimeError = source.runtimeError && turns.some((turn) =>
    turn.messages.some((message) => message.rawTurnId === source.runtimeError?.turnId))
    ? source.runtimeError : undefined;
  return { ...source, turns, runtimeError };
}
export function messagesFrom(
  content: ConversationContent,
): ConversationMessage[] {
  if (content.availability !== "available" || content.partial)
    throw new Error("原始会话缺失或不完整，请补充任务来源后重试。");
  return content.turns.flatMap((turn) => turn.messages);
}
export function taskCandidates(content: ConversationContent) {
  return messagesFrom(content).filter(
    (m) =>
      m.role === "user" &&
      !isSupervisionPrompt(m.text) &&
      !m.text.startsWith("<hook_prompt"),
  );
}
export function referencedPlans(messages: ConversationMessage[]): string[] {
  return [
    ...new Set(
      messages
        .filter(
          (message) =>
            message.role === "user" &&
            !isSupervisionPrompt(message.text) &&
            !message.text.startsWith("<hook_prompt"),
        )
        .flatMap((message) =>
          [
            ...message.text.matchAll(
              /(?:^|[\s`(])((?:docs\/plans\/|docs\/testing\/)[^\s`)#]+\.(?:md|testplan\.ya?ml))/g,
            ),
          ].map((match) => match[1]!),
        ),
    ),
  ];
}
export async function readPlans(
  root: string,
  references: string[],
  snapshots: SupervisionPlan[] = [],
): Promise<SupervisionPlan[]> {
  if (references.length > 10)
    throw new Error("计划引用超过 10 个，请明确任务范围。");
  const realRoot = await realpath(root);
  return Promise.all(
    references.map(async (reference) => {
      if (!/\.(?:md|testplan\.ya?ml)$/.test(reference))
        throw new Error("仅支持 Markdown 计划或 testplan.yaml 测试用例引用。");
      if (path.isAbsolute(reference))
        throw new Error("计划引用必须是当前项目内的相对路径。");
      const candidate = path.resolve(realRoot, reference);
      if (!candidate.startsWith(`${realRoot}${path.sep}`))
        throw new Error("计划引用不能跨项目。");
      const planPath = path.relative(realRoot, candidate);
      try {
        const file = await realpath(candidate);
        if (!file.startsWith(`${realRoot}${path.sep}`))
          throw new Error("计划引用不能跨项目。");
        const info = await stat(file);
        if (!info.isFile() || info.size > INPUT_BUDGET_BYTES)
          throw new Error("计划过大或不可读，请明确任务范围。");
        const text = await readFile(file, "utf8");
        return {
          path: planPath,
          digest: digest(text),
          text,
          availability: "current",
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        // A missing child must not turn a symlink outside the project into an allowed path.
        let parent = path.dirname(candidate);
        while (true) {
          try {
            const resolvedParent = await realpath(parent);
            if (
              resolvedParent !== realRoot &&
              !resolvedParent.startsWith(`${realRoot}${path.sep}`)
            )
              throw new Error("计划引用不能跨项目。");
            break;
          } catch (parentError) {
            if ((parentError as NodeJS.ErrnoException).code !== "ENOENT")
              throw parentError;
            parent = path.dirname(parent);
          }
        }
        const snapshot = snapshots.find((plan) => plan.path === planPath);
        if (snapshot?.text && snapshot.availability !== "missing")
          return { ...snapshot, availability: "snapshot" };
        return {
          path: planPath,
          digest: digest(""),
          text: "",
          availability: "missing",
        };
      }
    }),
  );
}
export async function refreshReferencedPlans(
  root: string,
  watch: TaskWatch,
  messages: ConversationMessage[],
) {
  const start = messages.findIndex(
    (m) => m.id === watch.taskStartMessageId && m.role === "user",
  );
  if (start < 0) throw new Error("找不到原始任务起点，请重新核对任务来源。");
  watch.plans = await readPlans(root, watch.goalDefinition ? watch.goalDefinition.plans.map((p) => p.path) : referencedPlans(messages), watch.plans);
}
/** Eval-only ablation switch; strictly inert unless RUNWEAVE_EVAL_MODE=1. */
export function isEvalDeliverablesDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env.RUNWEAVE_EVAL_MODE === "1" &&
    env.RUNWEAVE_EVAL_DISABLE_DELIVERABLES === "1"
  );
}

/** Eval-only ablation switch for cross-terminal trajectory digest injection. */
export function isEvalTrajectoryDigestDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST === "1";
}

/** Strips deliverable snapshots only during explicit eval ablation runs. */
export function applyEvalSupervisionContextAblation(
  input: SupervisionInput,
  env: NodeJS.ProcessEnv = process.env,
): SupervisionInput {
  if (!isEvalDeliverablesDisabled(env)) return input;
  const { deliverables: _omitted, evidenceBundle, ...rest } = input;
  void _omitted;
  const strippedBundle = evidenceBundle
    ? {
        ...evidenceBundle,
        items: evidenceBundle.items.filter((item) => item.kind !== "deliverable_snapshot"),
        omittedDeliverablesCount: 0,
      }
    : undefined;
  return {
    ...rest,
    deliverables: { items: [], omittedCount: 0 },
    ...(strippedBundle ? { evidenceBundle: strippedBundle } : {}),
  };
}

/**
 * Extract a bounded <= 4 KiB read-only process evidence digest from recent turns:
 * - Edited files, verification command exit codes & tails (from turn.actions when present)
 * - Concise summaries of recent Review feedback & Subtask receipts (without leaking them into userUpdates)
 */
export function buildSupervisionProcessEvidence(
  content: Pick<ConversationContent, "turns">,
  maxBytes = PROCESS_EVIDENCE_BUDGET_BYTES,
  options?: { crossTerminalDigest?: string },
): string | undefined {
  const sections: string[] = [];
  let usedBytes = 0;
  const pushSection = (section: string): boolean => {
    const trimmed = section.trim();
    if (!trimmed) return true;
    const cost = Buffer.byteLength(trimmed, "utf8") + (sections.length ? 2 : 0);
    if (usedBytes + cost > maxBytes) return false;
    sections.push(trimmed);
    usedBytes += cost;
    return true;
  };

  // Prioritize newest turns first, up to the last 4 turns with actions or system feedback.
  const recentTurns = content.turns.slice(-6).reverse();
  for (const turn of recentTurns) {
    if (turn.actions) {
      const room = maxBytes - usedBytes - 32;
      if (room >= 96) {
        const digestText = formatTurnActionsDigest(turn.actions, Math.min(room, 1_536));
        if (digestText) {
          pushSection(`[Turn ${turn.id}]\n${digestText}`);
        }
      }
    }
    for (const msg of turn.messages) {
      if (msg.role !== "user") continue;
      const trimmed = msg.text.trimStart();
      if (
        trimmed.startsWith(RUNWEAVE_CODE_REVIEW_FEEDBACK_PREFIX) ||
        trimmed.startsWith(RUNWEAVE_TASK_RESULT_PREFIX)
      ) {
        const lines = trimmed
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(0, 4);
        const summary = lines.join(" | ").slice(0, 360);
        if (summary) {
          const label = trimmed.startsWith(RUNWEAVE_CODE_REVIEW_FEEDBACK_PREFIX)
            ? "[Review Feedback Summary]"
            : "[Subtask Receipt Summary]";
          pushSection(`${label} ${summary}`);
        }
      }
    }
    if (usedBytes >= maxBytes - 64) break;
  }

  const ordered = sections.reverse();
  const crossDigest =
    !isEvalTrajectoryDigestDisabled() && options?.crossTerminalDigest?.trim()
      ? options.crossTerminalDigest.trim()
      : "";
  if (crossDigest) {
    const header = "[Cross-Terminal Trajectory Summary]\n";
    const maxCrossBytes = Math.min(1_536, maxBytes);
    const boundedCross =
      Buffer.byteLength(`${header}${crossDigest}`, "utf8") <= maxCrossBytes
        ? `${header}${crossDigest}`
        : `${header}${Buffer.from(crossDigest, "utf8").subarray(0, Math.max(0, maxCrossBytes - Buffer.byteLength(header, "utf8") - 3)).toString("utf8")}...`;
    const crossCost = Buffer.byteLength(boundedCross, "utf8");
    // Ensure combined processEvidence strictly stays within maxBytes.
    while (ordered.length > 0 && Buffer.byteLength([...ordered, boundedCross].join("\n\n"), "utf8") > maxBytes) {
      ordered.shift();
    }
    if (crossCost <= maxBytes) {
      ordered.push(boundedCross);
    }
  }

  return ordered.length ? ordered.join("\n\n") : undefined;
}

export function buildSupervisionInput(
  watch: TaskWatch,
  content: ConversationContent,
  reply: SupervisionInput["currentReply"],
  previousContinuation?: PreviousSupervisionContinuation,
  options?: { crossTerminalDigest?: string },
): SupervisionInput {
  const messages = messagesFrom(content);
  const start = messages.findIndex(
    (m) => m.id === watch.taskStartMessageId && m.role === "user",
  );
  if (start < 0) throw new Error("找不到原始任务起点，请重新核对任务来源。");
  const task = messages[start]!;
  const updates = messages.filter(
    (m) =>
      m.id !== task.id &&
      m.role === "user" &&
      !isSupervisionPrompt(m.text) &&
      !m.text.startsWith("<hook_prompt"),
  );
  if (watch.goalDefinition?.manualInstruction) updates.push(watch.goalDefinition.manualInstruction);
  updates.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  const recent = messages.filter(
    (m) =>
      m.id !== reply.id && m.role === "assistant" && m.phase !== "commentary",
  );
  const processEvidence = buildSupervisionProcessEvidence(
    content,
    PROCESS_EVIDENCE_BUDGET_BYTES,
    options,
  );
  const goalText = watch.goalDefinition?.objective ?? watch.goalOverride ?? task.text;
  const contract =
    watch.goalDefinition?.contract ??
    buildFallbackTaskContract({
      goalDefinition: watch.goalDefinition,
      goalText,
      task,
      userUpdates: updates,
    });
  const input: SupervisionInput = {
    task,
    goal: goalText,
    goalDefinition: watch.goalDefinition,
    contract,
    plan: watch.plans,
    userUpdates: updates,
    recentExchanges: recent,
    currentReply: reply,
    ...(previousContinuation ? { previousContinuation } : {}),
  };
  const size = () => Buffer.byteLength(JSON.stringify(input));
  if (processEvidence && size() + Buffer.byteLength(processEvidence, "utf8") + 64 <= INPUT_BUDGET_BYTES) {
    input.processEvidence = processEvidence;
  }
  if (size() > INPUT_BUDGET_BYTES)
    throw new Error(
      "必要上下文超过 180000 字节硬上限；本次未自动继续，监听保持开启。",
    );
  return applyEvalSupervisionContextAblation(input);
}
