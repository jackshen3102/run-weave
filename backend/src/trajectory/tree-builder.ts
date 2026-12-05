import type { ActivityFactDto } from "@runweave/shared/activity";
import type { TaskWatch } from "@runweave/shared/task-supervision";
import type { TerminalTask } from "@runweave/shared/terminal/task";
import {
  TRAJECTORY_ID_PREFIX,
  TRAJECTORY_SPAN_ID_PREFIX,
  type AtifTrajectoryExport,
  type TrajectoryDigest,
  type TrajectoryId,
  type TrajectorySourceAvailability,
  type TrajectorySourceName,
  type TrajectorySpan,
  type TrajectoryTree,
} from "@runweave/shared/trajectory";
import type { ActivityQueryService } from "../activity/database/service";
import type { ExperienceLookupRecord, ExperienceService } from "../experience/service";
import type { TaskSupervisionService } from "../task-supervision/service";
import type { CodeReviewService } from "../terminal/code-review/service";
import type { TerminalSessionManager, TerminalSessionRecord } from "../terminal/manager/manager";
import type { TerminalTaskService } from "../terminal/tasks/service";
import { exportTrajectoryAsAtif } from "./atif-exporter";
import {
  buildTrajectoryDigest,
  formatTrajectoryDigestMarkdown,
  type BuildTrajectoryDigestOptions,
} from "./digest";
import { redactTrajectoryText } from "./redaction";
import {
  buildActivityFactSpans,
  buildReviewAndSupervisionSpans,
  buildSubtaskSpans,
  buildTerminalAndHandoffSpans,
  terminalSpanId,
  type TrajectoryReviewSnapshotItem,
} from "./span-mappers";

export type { TrajectoryReviewSnapshotItem } from "./span-mappers";

const MAX_RELATED_TERMINALS = 16;
const DEFAULT_MAX_SPANS_PER_TERMINAL = 500;
const MAX_ALLOWED_SPANS_PER_TERMINAL = 1000;
const DEFAULT_TIMEOUT_MS = 3_000;
const LEGACY_TRAJECTORY_PREFIX = `${TRAJECTORY_ID_PREFIX}legacy_`;

export interface TrajectoryQueryOptions {
  maxSpans?: number;
  timeoutMs?: number;
}

export interface TrajectoryServiceDependencies {
  terminalSessionManager: Pick<TerminalSessionManager, "getSession" | "listSessions">;
  activityQueryService?: Pick<ActivityQueryService, "facts"> | null;
  terminalTaskService?: Pick<TerminalTaskService, "list"> | null;
  codeReviewService?: Pick<CodeReviewService, "listRunsSnapshot"> | null;
  taskSupervisionService?: Pick<TaskSupervisionService, "listWatchesSnapshot"> | null;
  experienceService?: Pick<ExperienceService, "listLookups"> | null;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<{ timedOut: boolean; value?: T }> {
  if (timeoutMs <= 0) return Promise.resolve({ timedOut: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.then((value) => ({ timedOut: false, value })),
    new Promise<{ timedOut: boolean }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      timer.unref();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function hasCrossTerminalAssociation(tree: TrajectoryTree): boolean {
  const terminals = new Set<string>([tree.rootTerminalSessionId]);
  for (const span of tree.spans) {
    if (span.terminalSessionId) terminals.add(span.terminalSessionId);
    if (span.kind === "subtask" || span.kind === "code_review" || span.kind === "handoff") {
      return true;
    }
  }
  return terminals.size > 1;
}

export class TrajectoryService {
  constructor(private readonly deps: TrajectoryServiceDependencies) {}

  async getTreeByTerminal(
    terminalSessionId: string,
    options?: TrajectoryQueryOptions,
  ): Promise<TrajectoryTree | null> {
    const trimmed = terminalSessionId.trim();
    return trimmed ? this.buildTree({ seedTerminalId: trimmed }, options) : null;
  }

  async getTreeById(
    trajectoryId: string,
    options?: TrajectoryQueryOptions,
  ): Promise<TrajectoryTree | null> {
    const trimmed = trajectoryId.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith(LEGACY_TRAJECTORY_PREFIX)) {
      const legacyTerminalId = trimmed.slice(LEGACY_TRAJECTORY_PREFIX.length);
      return legacyTerminalId
        ? this.buildTree({ seedTerminalId: legacyTerminalId, requestedTrajectoryId: trimmed }, options)
        : null;
    }
    return this.buildTree({ requestedTrajectoryId: trimmed }, options);
  }

  async getDigestByTerminal(
    terminalSessionId: string,
    options?: BuildTrajectoryDigestOptions & TrajectoryQueryOptions,
  ): Promise<TrajectoryDigest | null> {
    const tree = await this.getTreeByTerminal(terminalSessionId, options);
    return tree ? buildTrajectoryDigest(tree, options) : null;
  }

  async getDigestById(
    trajectoryId: string,
    options?: BuildTrajectoryDigestOptions & TrajectoryQueryOptions,
  ): Promise<TrajectoryDigest | null> {
    const tree = await this.getTreeById(trajectoryId, options);
    return tree ? buildTrajectoryDigest(tree, options) : null;
  }

  async getDigestMarkdownByTerminal(
    terminalSessionId: string,
    options?: { maxBytes?: number; maxSpans?: number; onlyCrossTerminal?: boolean },
  ): Promise<string | null> {
    const tree = await this.getTreeByTerminal(terminalSessionId, options);
    if (!tree) return null;
    if (options?.onlyCrossTerminal && !hasCrossTerminalAssociation(tree)) return null;
    const digest = buildTrajectoryDigest(tree, { maxBytes: options?.maxBytes });
    return formatTrajectoryDigestMarkdown(digest, { maxBytes: options?.maxBytes });
  }

  async exportAtifById(
    trajectoryId: string,
    options?: TrajectoryQueryOptions,
  ): Promise<AtifTrajectoryExport | null> {
    const tree = await this.getTreeById(trajectoryId, options);
    return tree ? exportTrajectoryAsAtif(tree) : null;
  }

  async exportAtifByTerminal(
    terminalSessionId: string,
    options?: TrajectoryQueryOptions,
  ): Promise<AtifTrajectoryExport | null> {
    const tree = await this.getTreeByTerminal(terminalSessionId, options);
    return tree ? exportTrajectoryAsAtif(tree) : null;
  }

  private async buildTree(
    seed: { seedTerminalId?: string; requestedTrajectoryId?: string },
    options?: TrajectoryQueryOptions,
  ): Promise<TrajectoryTree | null> {
    const deadlineMs = Date.now() + Math.max(200, options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const maxSpansPerTerminal = Math.max(
      1,
      Math.min(MAX_ALLOWED_SPANS_PER_TERMINAL, Math.floor(options?.maxSpans ?? DEFAULT_MAX_SPANS_PER_TERMINAL)),
    );
    const sourceStatus: Record<TrajectorySourceName, TrajectorySourceAvailability> = {
      activity: this.deps.activityQueryService ? "available" : "unavailable",
      tasks: this.deps.terminalTaskService ? "available" : "unavailable",
      reviews: this.deps.codeReviewService ? "available" : "unavailable",
      supervision: this.deps.taskSupervisionService ? "available" : "unavailable",
      experience: this.deps.experienceService ? "available" : "unavailable",
    };

    const allSessions = this.deps.terminalSessionManager.listSessions();
    const sessionsById = new Map<string, TerminalSessionRecord>(allSessions.map((s) => [s.id, s]));

    let allTasks: TerminalTask[] = [];
    if (this.deps.terminalTaskService) {
      try { allTasks = this.deps.terminalTaskService.list(); } catch { sourceStatus.tasks = "unavailable"; }
    }
    let allReviews: TrajectoryReviewSnapshotItem[] = [];
    if (this.deps.codeReviewService) {
      try { allReviews = this.deps.codeReviewService.listRunsSnapshot(); } catch { sourceStatus.reviews = "unavailable"; }
    }
    let allWatches: TaskWatch[] = [];
    if (this.deps.taskSupervisionService) {
      try { allWatches = this.deps.taskSupervisionService.listWatchesSnapshot(); } catch { sourceStatus.supervision = "unavailable"; }
    }

    const terminalIds = new Set<string>();
    const discoveredTrajectoryIds = new Set<string>();
    if (seed.requestedTrajectoryId && !seed.requestedTrajectoryId.startsWith(LEGACY_TRAJECTORY_PREFIX)) {
      discoveredTrajectoryIds.add(seed.requestedTrajectoryId);
    }
    if (seed.seedTerminalId) {
      const seedSession = sessionsById.get(seed.seedTerminalId);
      if (seedSession?.trajectoryId) discoveredTrajectoryIds.add(seedSession.trajectoryId);
      terminalIds.add(seed.seedTerminalId);
    }

    for (const trajId of [...discoveredTrajectoryIds]) {
      for (const s of allSessions) if (s.trajectoryId === trajId) terminalIds.add(s.id);
      for (const t of allTasks) {
        if (t.trajectoryId === trajId) {
          if (t.sourceTerminalSessionId) terminalIds.add(t.sourceTerminalSessionId);
          if (t.terminalSessionId) terminalIds.add(t.terminalSessionId);
        }
      }
      for (const r of allReviews) {
        if (r.trajectoryId === trajId) {
          terminalIds.add(r.sourceTerminalId);
          if (r.run.reviewerTerminalId) terminalIds.add(r.run.reviewerTerminalId);
        }
      }
    }

    let correlationFacts: ActivityFactDto[] = [];
    if (terminalIds.size === 0 && seed.requestedTrajectoryId && this.deps.activityQueryService) {
      try {
        const res = await withTimeout(
          this.deps.activityQueryService.facts({
            correlationId: seed.requestedTrajectoryId,
            limit: Math.min(maxSpansPerTerminal, 200),
          }),
          deadlineMs - Date.now(),
        );
        if (res.timedOut) sourceStatus.activity = "partial";
        else if (res.value) {
          correlationFacts = res.value.facts;
          for (const f of correlationFacts) if (f.scope.terminalSessionId) terminalIds.add(f.scope.terminalSessionId);
        }
      } catch {
        sourceStatus.activity = "unavailable";
      }
    }

    // Expand connected component via trajectoryId + source/task/review links (supports legacy fallback).
    let truncatedTerminals = false;
    let expanded = true;
    while (expanded) {
      expanded = false;
      const beforeSize = terminalIds.size;
      const tryAdd = (id: string | null | undefined) => {
        if (!id || terminalIds.has(id)) return;
        if (terminalIds.size >= MAX_RELATED_TERMINALS) { truncatedTerminals = true; return; }
        terminalIds.add(id);
        const s = sessionsById.get(id);
        if (s?.trajectoryId) discoveredTrajectoryIds.add(s.trajectoryId);
      };
      for (const tid of [...terminalIds]) {
        const s = sessionsById.get(tid);
        if (s?.source?.type === "terminal") tryAdd(s.source.terminalSessionId);
      }
      for (const s of allSessions) {
        if (s.source?.type === "terminal" && terminalIds.has(s.source.terminalSessionId)) tryAdd(s.id);
        if (s.trajectoryId && discoveredTrajectoryIds.has(s.trajectoryId)) tryAdd(s.id);
      }
      for (const t of allTasks) {
        if (
          (t.sourceTerminalSessionId && terminalIds.has(t.sourceTerminalSessionId)) ||
          (t.terminalSessionId && terminalIds.has(t.terminalSessionId))
        ) {
          if (t.trajectoryId) discoveredTrajectoryIds.add(t.trajectoryId);
          tryAdd(t.sourceTerminalSessionId);
          tryAdd(t.terminalSessionId);
        }
      }
      for (const r of allReviews) {
        if (terminalIds.has(r.sourceTerminalId) || (r.run.reviewerTerminalId && terminalIds.has(r.run.reviewerTerminalId))) {
          if (r.trajectoryId) discoveredTrajectoryIds.add(r.trajectoryId);
          tryAdd(r.sourceTerminalId);
          tryAdd(r.run.reviewerTerminalId);
        }
      }
      if (terminalIds.size > beforeSize) expanded = true;
    }

    const relatedTasks = allTasks.filter(
      (t) =>
        (t.sourceTerminalSessionId && terminalIds.has(t.sourceTerminalSessionId)) ||
        (t.terminalSessionId && terminalIds.has(t.terminalSessionId)) ||
        (t.trajectoryId && discoveredTrajectoryIds.has(t.trajectoryId)),
    );
    const relatedReviews = allReviews.filter(
      (r) =>
        terminalIds.has(r.sourceTerminalId) ||
        (r.run.reviewerTerminalId && terminalIds.has(r.run.reviewerTerminalId)) ||
        (r.trajectoryId && discoveredTrajectoryIds.has(r.trajectoryId)),
    );
    const relatedWatches = allWatches.filter((w) => terminalIds.has(w.target.terminalSessionId));

    const activityFacts: ActivityFactDto[] = [...correlationFacts];
    const seenFactIds = new Set<string>(activityFacts.map((f) => f.eventId));
    if (this.deps.activityQueryService && terminalIds.size > 0) {
      for (const tid of terminalIds) {
        if (deadlineMs - Date.now() <= 0) { sourceStatus.activity = "partial"; break; }
        try {
          const res = await withTimeout(
            this.deps.activityQueryService.facts({ terminalSessionId: tid, limit: maxSpansPerTerminal }),
            deadlineMs - Date.now(),
          );
          if (res.timedOut) { sourceStatus.activity = "partial"; break; }
          if (res.value) {
            if (res.value.nextCursor) sourceStatus.activity = "partial";
            for (const f of res.value.facts) {
              if (!seenFactIds.has(f.eventId)) {
                seenFactIds.add(f.eventId);
                activityFacts.push(f);
                if (f.correlationId?.startsWith(TRAJECTORY_ID_PREFIX)) discoveredTrajectoryIds.add(f.correlationId);
              }
            }
          }
        } catch {
          sourceStatus.activity = "unavailable";
          break;
        }
      }
    }

    const hasKnownSession = [...terminalIds].some((id) => sessionsById.has(id));
    if (!hasKnownSession && !relatedTasks.length && !relatedReviews.length && !relatedWatches.length && !activityFacts.length) {
      return null;
    }
    if (truncatedTerminals) {
      if (sourceStatus.activity === "available") sourceStatus.activity = "partial";
      if (sourceStatus.tasks === "available") sourceStatus.tasks = "partial";
      if (sourceStatus.reviews === "available") sourceStatus.reviews = "partial";
    }

    const childTerminalIds = new Set<string>();
    for (const tid of terminalIds) {
      const s = sessionsById.get(tid);
      if (s?.source?.type === "terminal" && terminalIds.has(s.source.terminalSessionId)) childTerminalIds.add(tid);
    }
    for (const t of relatedTasks) {
      if (t.terminalSessionId && t.sourceTerminalSessionId && terminalIds.has(t.sourceTerminalSessionId)) childTerminalIds.add(t.terminalSessionId);
    }
    for (const r of relatedReviews) {
      if (r.run.reviewerTerminalId && terminalIds.has(r.sourceTerminalId)) childTerminalIds.add(r.run.reviewerTerminalId);
    }
    const candidateRoots = [...terminalIds].filter((id) => !childTerminalIds.has(id));
    const rootPool = (candidateRoots.length > 0 ? candidateRoots : [...terminalIds]).sort((a, b) => {
      const sa = sessionsById.get(a)?.createdAt.getTime() ?? Number.MAX_SAFE_INTEGER;
      const sb = sessionsById.get(b)?.createdAt.getTime() ?? Number.MAX_SAFE_INTEGER;
      return sa !== sb ? sa - sb : a.localeCompare(b);
    });
    const rootTerminalSessionId = rootPool[0] ?? seed.seedTerminalId ?? "unknown";
    const rootSession = sessionsById.get(rootTerminalSessionId);
    const trajectoryId: TrajectoryId =
      seed.requestedTrajectoryId && !seed.requestedTrajectoryId.startsWith(LEGACY_TRAJECTORY_PREFIX)
        ? seed.requestedTrajectoryId
        : rootSession?.trajectoryId ?? [...discoveredTrajectoryIds][0] ?? `${LEGACY_TRAJECTORY_PREFIX}${rootTerminalSessionId}`;

    const { experienceSpans, repositoryId } = await this.collectExperienceSpans({
      trajectoryId,
      rootTerminalSessionId,
      terminalIds,
      sessionsById,
      activityFacts,
      deadlineMs,
      sourceStatus,
    });

    const terminalParentSpanMap = new Map<string, string>();
    const rootStartedAt =
      rootSession?.createdAt.toISOString() ??
      activityFacts[0]?.occurredAt ??
      relatedTasks[0]?.createdAt ??
      relatedReviews[0]?.run.createdAt ??
      new Date().toISOString();

    const spans: TrajectorySpan[] = [
      ...buildTerminalAndHandoffSpans({
        trajectoryId, rootTerminalSessionId, rootStartedAt, terminalIds, sessionsById, terminalParentSpanMap,
      }),
      ...buildSubtaskSpans({
        trajectoryId, rootTerminalSessionId, tasks: relatedTasks, reviews: relatedReviews, terminalParentSpanMap,
      }),
      ...buildReviewAndSupervisionSpans({
        trajectoryId, reviews: relatedReviews, watches: relatedWatches, terminalParentSpanMap,
      }),
      ...experienceSpans,
      ...buildActivityFactSpans({
        trajectoryId, rootTerminalSessionId, facts: activityFacts, terminalParentSpanMap,
      }),
    ].sort((a, b) => a.startedAt.localeCompare(b.startedAt));

    let createdAt = rootStartedAt;
    let updatedAt = rootStartedAt;
    for (const span of spans) {
      if (span.startedAt < createdAt) createdAt = span.startedAt;
      const end = span.endedAt ?? span.startedAt;
      if (end > updatedAt) updatedAt = end;
    }

    const projectId =
      rootSession?.projectId ??
      relatedTasks[0]?.projectId ??
      relatedReviews[0]?.run.projectId ??
      activityFacts[0]?.scope.projectId;

    return {
      schemaVersion: 1,
      trajectoryId,
      rootTerminalSessionId,
      ...(projectId ? { projectId } : {}),
      ...(repositoryId ? { repositoryId } : {}),
      createdAt,
      updatedAt,
      spans,
      sourceStatus,
    };
  }

  private async collectExperienceSpans(params: {
    trajectoryId: TrajectoryId;
    rootTerminalSessionId: string;
    terminalIds: ReadonlySet<string>;
    sessionsById: ReadonlyMap<string, TerminalSessionRecord>;
    activityFacts: readonly ActivityFactDto[];
    deadlineMs: number;
    sourceStatus: Record<TrajectorySourceName, TrajectorySourceAvailability>;
  }): Promise<{ experienceSpans: TrajectorySpan[]; repositoryId?: string }> {
    const experienceSpans: TrajectorySpan[] = [];
    let repositoryId: string | undefined;
    if (!this.deps.experienceService) return { experienceSpans };

    const cwds = new Set<string>();
    const threadIds = new Set<string>();
    for (const tid of params.terminalIds) {
      const s = params.sessionsById.get(tid);
      if (s?.cwd) cwds.add(s.cwd);
      if (s?.threadId) threadIds.add(s.threadId);
      if (s?.lastThreadId) threadIds.add(s.lastThreadId);
    }
    for (const f of params.activityFacts) {
      if (f.scope.cwd) cwds.add(f.scope.cwd);
      if (f.scope.threadId) threadIds.add(f.scope.threadId);
    }

    let anyFailed = false;
    let anySucceeded = false;
    for (const cwd of [...cwds].slice(0, 4)) {
      if (params.deadlineMs - Date.now() <= 0) {
        params.sourceStatus.experience = "partial";
        break;
      }
      try {
        const res = await withTimeout(this.deps.experienceService.listLookups(cwd), params.deadlineMs - Date.now());
        if (res.timedOut) { params.sourceStatus.experience = "partial"; break; }
        anySucceeded = true;
        const lookups: ExperienceLookupRecord[] = res.value ?? [];
        for (let idx = 0; idx < lookups.length; idx += 1) {
          const lookup = lookups[idx]!;
          if (!repositoryId && lookup.repositoryId) repositoryId = lookup.repositoryId;
          const matched =
            lookup.trajectoryId === params.trajectoryId ||
            Boolean(lookup.terminalSessionId && params.terminalIds.has(lookup.terminalSessionId)) ||
            Boolean(lookup.threadId && threadIds.has(lookup.threadId));
          if (!matched || !lookup.matches.length) continue;
          const ownerTerm = lookup.terminalSessionId ?? params.rootTerminalSessionId;
          experienceSpans.push({
            spanId: `${TRAJECTORY_SPAN_ID_PREFIX}exp_${idx}_${Date.parse(lookup.at) || idx}`,
            parentSpanId: terminalSpanId(ownerTerm),
            trajectoryId: params.trajectoryId,
            kind: "experience_inject",
            label: `Injected ${lookup.matches.length} experience(s)`,
            terminalSessionId: ownerTerm,
            ...(lookup.threadId ? { threadId: lookup.threadId } : {}),
            startedAt: lookup.at,
            endedAt: lookup.at,
            durationMs: 0,
            status: "succeeded",
            details: {
              experienceIds: lookup.matches.map((m) => m.id),
              summary: redactTrajectoryText(lookup.query, 120),
            },
            pointer: {
              authority: "experience",
              locator: `experience://${lookup.repositoryId}/${lookup.matches[0]!.id}`,
            },
          });
        }
      } catch {
        anyFailed = true;
      }
    }
    if (anyFailed && !anySucceeded && cwds.size > 0) {
      params.sourceStatus.experience = "unavailable";
    }
    return { experienceSpans, repositoryId };
  }
}
