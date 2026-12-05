import { createHash } from "node:crypto";
import {
  HANDOFF_ATTACHMENT_SAFE_BYTES,
  type HandoffCoverage,
  type HandoffProjection,
} from "@runweave/shared/terminal/context-handoff";
import {
  attachFullHistoryArchiveToHandoff,
  budgetHandoff,
  buildVerbatimHandoffTranscript,
  HANDOFF_TRAJECTORY_DIGEST_MAX_BYTES,
  HandoffBudgetError,
  type BuildHandoffOptions,
} from "@runweave/shared/terminal/handoff-budgeter";
import type { TerminalConversationResponse } from "@runweave/shared/terminal/conversation";
import { writeManagedHandoffArchive } from "./handoff-delivery";
import { TerminalPanelError } from "./panel-common";

function injectGoalDefinition(doc: string, goalDefinition: string): string {
  const trimmed = goalDefinition.trim();
  if (!trimmed) return doc;
  const marker = "\n## Original Task ";
  const idx = doc.indexOf(marker);
  const headerSlice = idx >= 0 ? doc.slice(0, idx) : doc;
  if (headerSlice.includes("## Active Task Goal & Contract")) return doc;
  const goalBlock = `\n## Active Task Goal & Contract\n${trimmed}\n`;
  return idx >= 0
    ? `${doc.slice(0, idx)}${goalBlock}${doc.slice(idx)}`
    : `${doc}\n${goalBlock}`;
}

function truncateUtf8ToBytes(value: string, maxBytes: number): string {
  const buf = Buffer.from(value, "utf8");
  if (buf.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

function injectTrajectoryDigest(doc: string, trajectoryDigestMarkdown: string): string {
  const trimmed = trajectoryDigestMarkdown.trim();
  if (!trimmed) return doc;
  const bounded = truncateUtf8ToBytes(trimmed, HANDOFF_TRAJECTORY_DIGEST_MAX_BYTES);
  const marker = "\n## Original Task ";
  const idx = doc.indexOf(marker);
  const headerSlice = idx >= 0 ? doc.slice(0, idx) : doc;
  if (headerSlice.includes("## Cross-Terminal Trajectory Summary")) return doc;
  const block = `\n## Cross-Terminal Trajectory Summary\n${bounded}\n`;
  return idx >= 0
    ? `${doc.slice(0, idx)}${block}${doc.slice(idx)}`
    : `${doc}\n${block}`;
}

// Older App Servers return their ordinary visible projection.
export function handoffSnapshot(
  conversation: TerminalConversationResponse,
  provider: string,
  threadId: string,
  cwd: string,
  options?: BuildHandoffOptions,
): HandoffProjection {
  if (conversation.partial)
    throw new TerminalPanelError(409, "来源仅有部分记录，无法确认首条任务");
  if (
    conversation.handoff &&
    !options?.goalDefinition &&
    !options?.trajectoryDigestMarkdown &&
    !options?.fullHistoryPath
  ) {
    return conversation.handoff;
  }
  try {
    const revision = createHash("sha256")
      .update(JSON.stringify(conversation.turns))
      .digest("hex");
    if (conversation.turns.length > 0) {
      return {
        ...budgetHandoff(conversation.turns, provider, threadId, cwd, options),
        revision,
      };
    }
    if (conversation.handoff) {
      let current: HandoffProjection = conversation.handoff;
      if (options?.goalDefinition?.trim()) {
        const patchedDoc = injectGoalDefinition(current.document, options.goalDefinition);
        const patchedVerbatim = current.verbatimDocument
          ? injectGoalDefinition(current.verbatimDocument, options.goalDefinition)
          : undefined;
        const patchedBytes = Buffer.byteLength(patchedDoc, "utf8");
        current = {
          ...current,
          document: patchedDoc,
          ...(patchedVerbatim ? { verbatimDocument: patchedVerbatim } : {}),
          coverage: {
            ...current.coverage,
            handoffBytes: patchedBytes,
            budgetBytes: Math.max(current.coverage.budgetBytes, patchedBytes),
          },
        };
      }
      if (options?.trajectoryDigestMarkdown?.trim()) {
        const patchedDoc = injectTrajectoryDigest(
          current.document,
          options.trajectoryDigestMarkdown,
        );
        const patchedVerbatim = current.verbatimDocument
          ? injectTrajectoryDigest(
              current.verbatimDocument,
              options.trajectoryDigestMarkdown,
            )
          : undefined;
        const patchedBytes = Buffer.byteLength(patchedDoc, "utf8");
        current = {
          ...current,
          document: patchedDoc,
          ...(patchedVerbatim ? { verbatimDocument: patchedVerbatim } : {}),
          coverage: {
            ...current.coverage,
            handoffBytes: patchedBytes,
            budgetBytes: Math.max(current.coverage.budgetBytes, patchedBytes),
          },
        };
      }
      if (options?.fullHistoryPath) {
        const verbatimBytes = current.verbatimDocument
          ? Buffer.byteLength(current.verbatimDocument, "utf8")
          : undefined;
        return attachFullHistoryArchiveToHandoff(
          current,
          options.fullHistoryPath,
          verbatimBytes,
        );
      }
      return current;
    }
    return {
      ...budgetHandoff(conversation.turns, provider, threadId, cwd, options),
      revision,
    };
  } catch (error) {
    if (error instanceof HandoffBudgetError)
      throw new TerminalPanelError(error.status, error.message);
    throw error;
  }
}

export interface MaterializePortableHandoffInput {
  conversation: TerminalConversationResponse;
  snapshot: HandoffProjection;
  provider: string;
  threadId: string;
  cwd: string;
  goalDefinition?: string | null;
  trajectoryDigestMarkdown?: string | null;
  operationId: string;
  attachmentsRoot?: string;
  assertManagedDirectory?: (root: string) => Promise<void>;
  /** Fallback reader invoked only when App Server projection omitted verbatimDocument and turns is empty. */
  fallbackReadRawTurns?: () => Promise<TerminalConversationResponse | null>;
}

/**
 * Guarantee zero-loss archival (`fullHistoryPath`) on portable handoff for BOTH
 * raw-turn conversations AND App Server `handoffCwd` projections (where `turns` is empty).
 */
export async function materializePortableHandoffDocument(
  input: MaterializePortableHandoffInput,
): Promise<{
  document: string;
  coverage: HandoffCoverage;
  fullHistoryPath: string | null;
}> {
  const { coverage } = input.snapshot;
  const needsArchive =
    coverage.lossless === false ||
    coverage.omittedMessages > 0 ||
    coverage.omittedTurns > 0 ||
    coverage.partialTurns > 0 ||
    Boolean(input.snapshot.verbatimDocument) ||
    Buffer.byteLength(input.snapshot.document, "utf8") > HANDOFF_ATTACHMENT_SAFE_BYTES;

  if (!needsArchive || !input.attachmentsRoot) {
    return {
      document: input.snapshot.document,
      coverage,
      fullHistoryPath: coverage.fullHistoryPath ?? null,
    };
  }

  let verbatim = input.snapshot.verbatimDocument ?? null;
  let sourceForRebuild: TerminalConversationResponse = input.conversation;

  if (!verbatim && input.conversation.turns.length > 0) {
    verbatim = buildVerbatimHandoffTranscript(
      input.conversation.turns,
      input.provider,
      input.threadId,
      input.cwd,
      {
        goalDefinition: input.goalDefinition,
        trajectoryDigestMarkdown: input.trajectoryDigestMarkdown,
      },
    );
  }
  if (!verbatim && input.fallbackReadRawTurns) {
    const raw = await input.fallbackReadRawTurns().catch(() => null);
    if (raw && !raw.partial && raw.availability === "available" && raw.turns.length > 0) {
      sourceForRebuild = raw;
      verbatim = buildVerbatimHandoffTranscript(
        raw.turns,
        input.provider,
        input.threadId,
        input.cwd,
        {
          goalDefinition: input.goalDefinition,
          trajectoryDigestMarkdown: input.trajectoryDigestMarkdown,
        },
      );
    }
  }
  if (!verbatim && Buffer.byteLength(input.snapshot.document, "utf8") > HANDOFF_ATTACHMENT_SAFE_BYTES && coverage.lossless !== false && coverage.omittedMessages === 0 && coverage.omittedTurns === 0 && coverage.partialTurns === 0) {
    verbatim = input.snapshot.document;
  }
  if (!verbatim) {
    if (
      coverage.lossless === false ||
      coverage.omittedMessages > 0 ||
      coverage.omittedTurns > 0 ||
      coverage.partialTurns > 0
    ) {
      throw new TerminalPanelError(
        409,
        "完整历史归档不可用，已阻止有损交接，请刷新后重试",
      );
    }
    return {
      document: input.snapshot.document,
      coverage,
      fullHistoryPath: coverage.fullHistoryPath ?? null,
    };
  }

  await input.assertManagedDirectory?.(input.attachmentsRoot);
  const fullHistoryPath = await writeManagedHandoffArchive(
    input.attachmentsRoot,
    input.operationId,
    verbatim,
  );
  const archived = handoffSnapshot(
    sourceForRebuild,
    input.provider,
    input.threadId,
    input.cwd,
    {
      goalDefinition: input.goalDefinition,
      trajectoryDigestMarkdown: input.trajectoryDigestMarkdown,
      fullHistoryPath,
    },
  );
  return {
    document: archived.document,
    coverage: archived.coverage,
    fullHistoryPath,
  };
}

export { buildVerbatimHandoffTranscript };
