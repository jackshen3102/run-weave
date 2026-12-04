import { randomUUID } from "node:crypto";
import type {
  ExperienceFeedback,
  ExperienceRecord,
} from "@runweave/shared/experience";
import { recordToFtsRow } from "./fts-index";
import { withExperienceStore } from "./storage";

const ROLLING_WINDOW_MS = 180 * 86_400_000;
const AUTO_FAILURE_INVALIDATION_THRESHOLD = 2;
export const AUTO_ATTRIBUTION_WINDOW_MS = 15 * 60_000;

export interface ActivePostToolInjection {
  cwd: string;
  lookupId: string;
  items: Array<{ id: string; revision: string }>;
  toolName: string;
  symptomKey: string;
  injectedAt: number;
  repeatFailures: number;
  attributed: boolean;
}

export function normalizeSymptomKey(toolName: string, symptom: string): string {
  const normalizedTool = toolName.trim().toLowerCase() || "tool";
  const normalizedText = symptom
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[0-9a-f]{7,40}/g, "<hex>")
    .trim()
    .slice(0, 120);
  return `${normalizedTool}::${normalizedText}`;
}

export function isCompatibleToolResolution(
  injectedTool: string,
  currentTool: string,
): boolean {
  const a = injectedTool.trim().toLowerCase();
  const b = currentTool.trim().toLowerCase();
  if (!a || !b || a === b) return true;
  const shellTools = new Set(["bash", "run_command", "exec_command", "shell", "terminal"]);
  return shellTools.has(a) && shellTools.has(b);
}

export interface AutoTrajectoryFeedbackInput {
  lookupId: string;
  id: string;
  revision: string;
  result: "succeeded" | "failed";
  reason: string;
  action: string;
  outcome: string;
}

interface StoredLookup {
  repositoryId: string;
  namespace: string;
  matches: Array<{ id: string; revision: string }>;
}

/**
 * Persist deduplicated automatic trajectory-attributed feedback when a previously
 * injected experience resolves (or repeatedly fails to resolve) a PostToolUse error.
 */
export function persistAutoTrajectoryFeedback(
  scope: { repositoryId: string; namespace: string; directory: string },
  input: AutoTrajectoryFeedbackInput,
): ExperienceFeedback | null {
  return withExperienceStore(scope.directory, (store) => {
    const lookup = store.get<StoredLookup>("lookups", input.lookupId);
    if (
      !lookup ||
      lookup.repositoryId !== scope.repositoryId ||
      lookup.namespace !== scope.namespace ||
      !lookup.matches.some(
        (item) => item.id === input.id && item.revision === input.revision,
      )
    ) {
      return null;
    }

    const existing = store.list<ExperienceFeedback>("feedback");
    if (
      existing.some(
        (fb) =>
          fb.lookupId === input.lookupId &&
          fb.id === input.id &&
          fb.revision === input.revision,
      )
    ) {
      return null;
    }

    const now = new Date().toISOString();
    const feedback: ExperienceFeedback = {
      feedbackId: randomUUID(),
      lookupId: input.lookupId,
      id: input.id,
      revision: input.revision,
      task: "proactive_hook_trajectory",
      decision: "used",
      reason: input.reason,
      action: input.action,
      outcome: input.outcome,
      result: input.result,
      repositoryId: scope.repositoryId,
      namespace: scope.namespace,
      recordedAt: now,
      attribution: "auto_trajectory",
      evidence: [],
    };

    store.transaction(() => {
      store.put("feedback", feedback.feedbackId, feedback);
      const record = store.get<ExperienceRecord>("records", input.id);
      if (
        !record ||
        record.revision !== input.revision ||
        record.state !== "active"
      ) {
        return;
      }
      if (input.result === "succeeded") {
        const refreshed: ExperienceRecord = {
          ...record,
          verifiedAt: now,
          expiresAt: new Date(
            Math.max(
              Date.parse(record.expiresAt) || 0,
              Date.now() + ROLLING_WINDOW_MS,
            ),
          ).toISOString(),
        };
        store.put("records", refreshed.id, refreshed);
        store.put("revisions", refreshed.revision, refreshed);
        return;
      }

      // Require >= 2 distinct auto-attributed failures on the same revision before
      // triggering needs_revalidation, avoiding noisy single-run false invalidations.
      const priorFailures = existing.filter(
        (fb) =>
          fb.id === input.id &&
          fb.revision === input.revision &&
          fb.attribution === "auto_trajectory" &&
          fb.result === "failed",
      ).length;
      if (priorFailures + 1 >= AUTO_FAILURE_INVALIDATION_THRESHOLD) {
        const invalidated: ExperienceRecord = {
          ...record,
          state: "needs_revalidation",
          previousRevision: record.revision,
          revalidationReason: `auto_trajectory_failed:${input.reason.slice(0, 180)}`,
          revision: randomUUID(),
          updatedAt: now,
        };
        store.put("revisions", invalidated.revision, invalidated);
        store.put("records", invalidated.id, invalidated);
        store.upsertFtsRow(recordToFtsRow(invalidated));
      }
    });

    return feedback;
  });
}
