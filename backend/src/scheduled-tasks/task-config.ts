import { existsSync, statSync } from "node:fs";
import { ScheduledTaskError } from "./errors";
import { normalizeFallbackPolicy } from "./fallback";
import type {
  CreateScheduledTaskRequest,
  ScheduledTask,
  ScheduledTaskValidation,
} from "@runweave/shared/scheduled-tasks";
import { nextOccurrences } from "./schedule";

export function validationResult(
  input: CreateScheduledTaskRequest | ScheduledTask,
  nextRunAt: string | null,
  now: Date,
  currentRevision: number | null,
): ScheduledTaskValidation {
  return {
    config: { ...normalizeConfig(input), enabled: input.enabled },
    provider: input.provider,
    enabled: input.enabled,
    nextRunAt,
    occurrences: nextOccurrences(input.schedule, now, 3),
    currentRevision,
  };
}

export function normalizeConfig(
  input: CreateScheduledTaskRequest | ScheduledTask,
) {
  const fallback = normalizeFallbackPolicy(input.fallback);
  return {
    name: input.name.trim(),
    provider: input.provider,
    prompt: input.prompt.trim(),
    ...(input.continuationPolicy
      ? { continuationPolicy: input.continuationPolicy }
      : {}),
    ...(fallback ? { fallback } : {}),
    executionPolicy: "full-access" as const,
    ...(input.model?.trim() ? { model: input.model.trim() } : {}),
    ...(input.effort?.trim() ? { effort: input.effort.trim() } : {}),
    schedule: input.schedule,
    misfirePolicy: input.misfirePolicy,
  };
}

export function isDirectory(value: string): boolean {
  try {
    return existsSync(value) && statSync(value).isDirectory();
  } catch {
    return false;
  }
}
export function scheduleError(error: unknown): ScheduledTaskError {
  return new ScheduledTaskError(
    "invalid_schedule",
    400,
    error instanceof Error ? error.message : "Invalid schedule",
  );
}
