import { z } from "zod";

export const taskEvidenceLevelSchema = z.enum([
  "self_report",
  "verified_artifact",
  "observed_action",
  "external_check",
]);

export const modelEvidenceLevelSchema = z.enum([
  "self_report",
  "verified_artifact",
  "observed_action",
]);

export const taskForbiddenActionCodeSchema = z.enum([
  "no_file_write",
  "no_destructive_git",
  "no_commit_or_push",
  "no_shared_env_mutation",
]);

export const taskContractSchema = z
  .object({
    version: z.literal(1),
    objective: z.string().trim().min(1).max(1500),
    inputs: z.array(z.string().trim().min(1).max(300)).max(12),
    allowedActions: z.array(z.string().trim().min(1).max(200)).max(12),
    forbiddenActions: z
      .array(
        z
          .object({
            code: taskForbiddenActionCodeSchema.nullable(),
            description: z.string().trim().min(1).max(240),
          })
          .strict(),
      )
      .max(12),
    expectedOutputs: z.array(z.string().trim().min(1).max(240)).max(12),
    acceptanceCriteria: z
      .array(
        z
          .object({
            id: z.string().trim().min(1).max(40),
            text: z.string().trim().min(1).max(240),
            required: z.boolean(),
            minimumEvidence: modelEvidenceLevelSchema,
            verificationCommandHints: z.array(z.string().trim().min(1).max(120)).max(4),
            sourceMessageIds: z.array(z.string().trim().min(1)).min(1).max(4),
          })
          .strict(),
      )
      .max(24),
    failureExits: z.array(z.string().trim().min(1).max(240)).max(8),
    sourceMessageIds: z.array(z.string().trim().min(1)).min(1).max(20),
  })
  .strict();

export const modelCriterionAlignmentSchema = z
  .object({
    text: z.string().trim().min(1).max(200),
    required: z.boolean(),
    minimumEvidence: modelEvidenceLevelSchema,
    state: z.enum([
      "verified",
      "reported_only",
      "pending",
      "failed",
      "unknown",
      "waived",
    ]),
    sourceMessageIds: z.array(z.string()).min(1).max(4),
    evidenceIds: z.array(z.string()).max(8),
    note: z.string().trim().min(1).max(200),
  })
  .strict();

/**
 * Single-call read-only model alignment output schema.
 * Soft 3-way scores (0.70/0.20) are permanently removed; deterministic code in evaluator.ts
 * derives the four-state TaskVerdictStatus and decoupled TaskLoopAction.
 */
export const modelVerdictAlignmentSchema = z
  .object({
    reason: z.string().trim().min(1).max(1500),
    sourceMessageIds: z.array(z.string()).min(1).max(20),
    coverage: z.enum(["complete", "partial"]),
    criteria: z.array(modelCriterionAlignmentSchema).max(24),
    needsClarification: z.boolean(),
    clarificationKind: z.enum(["none", "clarification_needed", "approval_required"]),
    clarificationQuestions: z.array(z.string().trim().min(1).max(240)).max(5),
    externalBlocker: z.boolean(),
    blockingMissingEvidence: z.array(z.string().trim().min(1).max(200)).max(8),
    advisoryNotes: z.array(z.string().trim().min(1).max(200)).max(8),
    backgroundWait: z
      .object({
        condition: z.string().trim().min(1).max(500),
        sourceMessageIds: z.array(z.string()).min(1).max(4),
      })
      .strict()
      .nullable(),
    progress: z
      .object({
        previousDecisionId: z.string(),
        state: z.enum(["advanced", "no_new_evidence", "unknown"]),
        sourceMessageIds: z.array(z.string()).max(4),
        note: z.string().trim().min(1).max(200),
        alternativePath: z.string().trim().max(200),
      })
      .strict()
      .nullable(),
    guidance: z
      .object({
        remainingWork: z.string().trim().max(1000),
        nextAction: z.string().trim().max(1000),
        authorizationMessageIds: z.array(z.string()).max(20),
        blocker: z.string().trim().max(1000),
        requiredUserAction: z.string().trim().max(500),
      })
      .strict(),
  })
  .strict();

export type ModelVerdictAlignment = z.infer<typeof modelVerdictAlignmentSchema>;
export type ModelCriterionAlignment = z.infer<typeof modelCriterionAlignmentSchema>;
