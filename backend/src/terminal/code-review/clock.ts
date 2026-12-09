import type { ReviewRecord, ReviewSleepInterval } from "./store";

export interface ReviewClockConfig {
  sleepGapThresholdMs: number;
  sleepGapClampedStepMs: number;
  maxWallClockMs: number;
}

export function sleepAdjustedBefore(
  intervals: ReadonlyArray<ReviewSleepInterval>,
  completedMs: number,
  clampedStepMs: number,
): number {
  let total = 0;
  for (const seg of intervals) {
    if (seg.startAt >= completedMs) continue;
    if (seg.endAt <= completedMs) {
      total += seg.adjustedMs;
    } else {
      const overlap = completedMs - seg.startAt;
      total += Math.max(0, Math.min(seg.adjustedMs, overlap - clampedStepMs));
    }
  }
  return total;
}

export function advanceReviewPhaseClock(
  record: ReviewRecord,
  now: number,
  config: Pick<ReviewClockConfig, "sleepGapThresholdMs" | "sleepGapClampedStepMs">,
): { rawDelta: number } {
  let rawDelta = 0;
  if (record.lastProgressTickAt === undefined) {
    record.activeElapsedMs = Math.max(0, now - record.startedAt);
    record.sleepAdjustedMs = 0;
    record.sleepIntervals = [];
    record.lastProgressTickAt = now;
  } else {
    const prev = record.lastProgressTickAt;
    rawDelta = Math.max(0, now - prev);
    if (rawDelta > config.sleepGapThresholdMs) {
      const adjustedMs = rawDelta - config.sleepGapClampedStepMs;
      record.activeElapsedMs = (record.activeElapsedMs ?? 0) + config.sleepGapClampedStepMs;
      record.sleepAdjustedMs = (record.sleepAdjustedMs ?? 0) + adjustedMs;
      record.sleepIntervals = [
        ...(record.sleepIntervals ?? []),
        { startAt: prev, endAt: now, adjustedMs },
      ];
    } else {
      record.activeElapsedMs = (record.activeElapsedMs ?? 0) + rawDelta;
    }
    record.lastProgressTickAt = now;
  }
  return { rawDelta };
}

export function evaluateReviewTimeout(params: {
  record: ReviewRecord;
  now: number;
  budgetMs: number;
  completedAt: string | null;
  config: ReviewClockConfig;
}): { timedOut: boolean; timeoutKind: "active_budget" | "max_wall_clock" | null; finishedInTime: boolean } {
  const { record, now, budgetMs, completedAt, config } = params;
  const completedMs = completedAt !== null ? Date.parse(completedAt) : Number.NaN;
  const priorSleepMs = Number.isFinite(completedMs)
    ? sleepAdjustedBefore(record.sleepIntervals ?? [], completedMs, config.sleepGapClampedStepMs)
    : 0;
  const activeAtCompletion = Number.isFinite(completedMs)
    ? Math.max(0, completedMs - record.startedAt - priorSleepMs)
    : Number.POSITIVE_INFINITY;
  const finishedInTime =
    completedAt !== null &&
    Number.isFinite(completedMs) &&
    activeAtCompletion <= budgetMs &&
    completedMs - record.startedAt <= config.maxWallClockMs;
  const exceededActiveBudget = (record.activeElapsedMs ?? 0) > budgetMs;
  const exceededMaxWallClock = now - record.startedAt > config.maxWallClockMs;
  if ((exceededActiveBudget || exceededMaxWallClock) && !finishedInTime) {
    return {
      timedOut: true,
      timeoutKind: exceededMaxWallClock ? "max_wall_clock" : "active_budget",
      finishedInTime: false,
    };
  }
  return { timedOut: false, timeoutKind: null, finishedInTime };
}
