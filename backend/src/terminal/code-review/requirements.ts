import { chmod } from "node:fs/promises";
import path from "node:path";
import type { TerminalConversationResponse } from "@runweave/shared/terminal/conversation";
import { isRunweaveSystemUserPrompt } from "@runweave/shared/terminal/task";
import type { TerminalSessionManager } from "../manager/manager";
import type { TerminalSessionCreationOptions } from "../application/create-session";
import { readTerminalConversation } from "../application/conversation";
import { atomicJson, readOwnedFile, type ReviewRequirements } from "./store";
export type { ReviewRequirements } from "./store";
import { reviewDigest } from "./snapshot";

/** Maximum size for a single referenced plan/testplan file embedded inline (256 KiB). */
const MAX_SINGLE_PLAN_BYTES = 256 * 1024;
/** Maximum referenced plan/testplan files embedded per review. */
const MAX_REFERENCED_PLANS = 10;
/**
 * Soft inline comfort threshold for prompt embedding (128 KiB).
 * Above this threshold, 100% verbatim messages are archived to disk (`requirements-full.json`)
 * while anchored chronological messages remain inline — never dropping `availability` to "unavailable".
 */
const INLINE_MESSAGES_SOFT_BYTES = 128 * 1024;
const INLINE_RECENT_VERBATIM_COUNT = 24;
const INLINE_MIDDLE_EXCERPT_CHARS = 800;

function compactMiddleMessage(text: string): string {
  if (text.length <= INLINE_MIDDLE_EXCERPT_CHARS) return text;
  const head = text.slice(0, Math.floor(INLINE_MIDDLE_EXCERPT_CHARS * 0.65)).trimEnd();
  const tail = text.slice(-Math.floor(INLINE_MIDDLE_EXCERPT_CHARS * 0.25)).trimStart();
  return `${head}\n...[中间长文本完整原文已保存在 requirements-full.json]...\n${tail}`;
}

export async function captureReviewRequirements(
  root: string,
  read: () => Promise<TerminalConversationResponse>,
  frozenPlanFiles?: ReadonlyMap<string, string>,
  archiveDir?: string,
): Promise<ReviewRequirements> {
  let value: Omit<ReviewRequirements, "digest">;
  try {
    const source = await read();
    if (source.availability !== "available" || source.partial)
      throw new Error("原始用户要求不可读或不完整，仅能评审代码。");
    const allMessages = source.turns.flatMap((turn) => turn.messages)
      .filter((message) => message.role === "user" &&
        !isRunweaveSystemUserPrompt(message.text) &&
        !message.text.startsWith("<hook_prompt") &&
        !message.text.startsWith("初始化任务终端。只回复 RW_TASK_READY_"))
      .map(({ id, text }) => ({ id, text }));
    if (!allMessages.length) throw new Error("没有可核对的用户要求，仅能评审代码。");

    const references = new Map<string, string[]>();
    const omissions: string[] = [];
    for (const message of allMessages) {
      for (const match of message.text.matchAll(/(?:^|[\s`(])((?:\/[^\s`)]+\/)?docs\/(?:plans|testing)\/[^\s`)#]+\.(?:md|testplan\.ya?ml))/g)) {
        const reference = (path.isAbsolute(match[1]!) ? path.relative(root, match[1]!) : path.posix.normalize(match[1]!))
          .split(path.sep)
          .join("/")
          .replace(/^\.\//, "");
        if (!reference.startsWith("docs/plans/") && !reference.startsWith("docs/testing/")) {
          omissions.push("计划引用超出当前项目，未读取"); continue;
        }
        references.set(reference, [...new Set([...(references.get(reference) ?? []), message.id])]);
      }
    }
    const plans: ReviewRequirements["plans"] = [];
    if (references.size > MAX_REFERENCED_PLANS) {
      omissions.push(`计划引用共${references.size}项，仅读取前${MAX_REFERENCED_PLANS}项，剩余请按路径只读核对`);
    }
    for (const [reference, sourceMessageIds] of [...references].slice(0, MAX_REFERENCED_PLANS)) {
      if (frozenPlanFiles?.has(reference)) {
        const frozenText = frozenPlanFiles.get(reference)!;
        if (Buffer.byteLength(frozenText, "utf8") > MAX_SINGLE_PLAN_BYTES) {
          omissions.push(`计划过大未内联：${reference}（超过 ${MAX_SINGLE_PLAN_BYTES} 字节，请只读工作区或快照文件）`);
        } else {
          plans.push({ path: reference, sourceMessageIds, digest: reviewDigest(frozenText), text: frozenText });
        }
        continue;
      }
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(await readOwnedFile(root, reference, MAX_SINGLE_PLAN_BYTES));
        plans.push({ path: reference, sourceMessageIds, digest: reviewDigest(text), text });
      } catch { omissions.push(`计划未读取：${reference}，不可读、越界或超过${MAX_SINGLE_PLAN_BYTES}字节`); }
    }

    const totalMessagesBytes = Buffer.byteLength(JSON.stringify(allMessages), "utf8");
    let inlineMessages = allMessages;
    let fullHistoryPath: string | undefined;

    if (totalMessagesBytes > INLINE_MESSAGES_SOFT_BYTES) {
      if (archiveDir) {
        const archivePath = path.join(archiveDir, "requirements-full.json");
        await atomicJson(archivePath, {
          version: 1,
          totalUserMessages: allMessages.length,
          messages: allMessages,
          plans,
          omissions,
        });
        await chmod(archivePath, 0o400);
        fullHistoryPath = archivePath;
      }
      // Preserve 100% chronological coverage without ever dropping turns:
      // keep message #0 verbatim, latest N verbatim, and keep middle turns anchored/excerpted.
      const tailStart = Math.max(1, allMessages.length - INLINE_RECENT_VERBATIM_COUNT);
      inlineMessages = allMessages.map((msg, idx) =>
        idx === 0 || idx >= tailStart
          ? msg
          : { id: msg.id, text: compactMiddleMessage(msg.text) },
      );
    }

    value = {
      version: 1,
      availability: "available",
      reason: fullHistoryPath
        ? `完整冻结全部 ${allMessages.length} 条用户消息（首条与最近 ${INLINE_RECENT_VERBATIM_COUNT} 条原文内联，超长中间消息全文归档于 requirements-full.json）；采纳关系和当前范围需逐项核对。`
        : "仅冻结用户消息及其直接引用的计划；采纳关系和当前范围需逐项核对。",
      messages: inlineMessages,
      plans,
      omissions,
      totalUserMessages: allMessages.length,
      ...(fullHistoryPath ? { fullHistoryPath } : {}),
    };
  } catch (error) {
    // Do not expose arbitrary reader errors or credentials in the review package.
    value = { version: 1, availability: "unavailable", reason: error instanceof Error &&
      ["原始用户要求", "没有可核对"].some((prefix) => error.message.startsWith(prefix))
      ? error.message : "原始要求读取失败，仅能评审代码；未推断业务目标。", messages: [], plans: [], omissions: [] };
  }
  const canonicalDigest = reviewDigest({
    version: value.version,
    availability: value.availability,
    messages: value.messages,
    plans: value.plans,
    omissions: value.omissions,
    totalUserMessages: value.totalUserMessages ?? value.messages.length,
  });
  return { ...value, digest: canonicalDigest };
}

export function readReviewRequirements(manager: TerminalSessionManager, options: TerminalSessionCreationOptions,
  terminalId: string, root: string, target?: { panelId: string | null; threadId: string },
  frozenPlanFiles?: ReadonlyMap<string, string>, archiveDir?: string) {
  return captureReviewRequirements(root, () => readTerminalConversation(manager, terminalId,
    { panelId: target?.panelId ?? undefined, expectedThreadId: target?.threadId },
    AbortSignal.timeout(20_000), options.tmuxService), frozenPlanFiles, archiveDir);
}
