import { z } from "zod";
import type { LearningFact } from "./learning-source";
import { draftSchema, experienceIdSchema } from "./schema";

export function boundAnalysisText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Filter returned evidence IDs against the allowed set and bound count while
 * prioritizing complete request+result pairs sharing the same toolUseId.
 */
export function pruneEvidenceIdsPreservingPairs(
  rawIds: readonly string[],
  allowed: ReadonlySet<string>,
  facts: readonly LearningFact[],
  maxItems: number,
): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of rawIds) {
    if (allowed.has(id) && !seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  if (unique.length <= maxItems) return unique;
  const byId = new Map(facts.map((fact) => [fact.id, fact]));
  const byToolUse = new Map<string, string[]>();
  for (const id of unique) {
    const toolUseId = byId.get(id)?.toolUseId;
    if (!toolUseId) continue;
    const list = byToolUse.get(toolUseId) ?? [];
    list.push(id);
    byToolUse.set(toolUseId, list);
  }
  const kept: string[] = [];
  const keptSet = new Set<string>();
  for (const group of byToolUse.values()) {
    const hasReq = group.some((id) => byId.get(id)?.kind === "agent.tool.requested");
    const hasRes = group.some((id) => byId.get(id)?.kind === "agent.tool.completed");
    if (!hasReq || !hasRes) continue;
    for (const id of group) {
      if (kept.length < maxItems && !keptSet.has(id)) {
        kept.push(id);
        keptSet.add(id);
      }
    }
  }
  for (const id of unique) {
    if (kept.length >= maxItems) break;
    if (!keptSet.has(id)) {
      kept.push(id);
      keptSet.add(id);
    }
  }
  return kept;
}

// Keep wire schemas free of brittle maxLength/maxItems constraints that cause Agy's
// native finish-tool validator to spin in multi-turn retry loops until timeout; enforce
// exact bounds and allowed ID filtering deterministically after parsing.
export const extractionWireSchema = () =>
  z
    .object({
      reason: z.string().min(1),
      candidate: z
        .object({
          draft: draftSchema
            .omit({
              evidence: true,
              expiresAt: true,
              state: true,
              codePaths: true,
              anchors: true,
              verifiedAtCommit: true,
              verifiedAt: true,
              previousRevision: true,
              supersededBy: true,
              resolvedByCommit: true,
              revalidationReason: true,
            })
            .extend({
              triggers: z
                .array(z.array(z.string().trim().min(2).max(48)).min(1).max(15))
                .min(2)
                .max(6),
            }),
          evidenceIds: z.array(z.string()).min(2),
          reconcileAction: z
            .enum([
              "MERGE_DUPLICATE",
              "CONSOLIDATE_EVOLVED",
              "SUPERSEDE_WRONG_PREMISE",
              "KEEP_BOTH",
            ])
            .optional(),
          supersedesIds: z.array(experienceIdSchema).max(4).optional(),
        })
        .strict()
        .nullable(),
    })
    .strict();

export const reviewWireSchema = () =>
  z
    .object({
      verdict: z.enum(["supported", "insufficient", "contradicted"]),
      reason: z.string().min(1),
      evidenceIds: z.array(z.string()),
    })
    .strict();
