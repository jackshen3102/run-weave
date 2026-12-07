import type { TerminalEventEnvelope } from "@runweave/shared/terminal/events";
import type { ExperienceLearningStatus } from "@runweave/shared/experience";
import type { ActivityStore } from "../activity/recording/store";
import type { ExperienceService } from "./service";
import { ExperienceError } from "./errors";
import { ExperienceLearningAnalysis } from "./learning-analysis";
import { ExperienceLearningQueue, digest } from "./learning-queue";
import { LearningDeferred } from "./learning-segments";
import { readLearningFacts, type LearningFact } from "./learning-source";
import { runRepositorySleepRevalidation } from "./revalidation";
import type { ExperienceStorage } from "./storage";

function isGitRepositoryRequiredError(error: unknown): boolean {
  return (
    error instanceof ExperienceError &&
    error.message === "experience_git_repository_required"
  );
}

function isTurnBoundaryMissingError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message === "experience_turn_boundary_missing"
  );
}

function isClaimLostError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message === "experience_learning_claim_lost"
  );
}

function isRevalidationHeadChangedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message === "experience_revalidation_head_changed"
  );
}

export class ExperienceLearningRuntime {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private abort: AbortController | null = null;
  private stopping = false;
  private readonly knownWorktrees = new Set<string>();
  readonly queue: ExperienceLearningQueue;
  readonly analysis: ExperienceLearningAnalysis;
  constructor(
    private readonly storage: ExperienceStorage,
    private readonly service: ExperienceService,
    private readonly activity: ActivityStore | null,
    readonly enabled: boolean,
    private readonly channel: "stable" | "beta" | "dev",
    private readonly onError: (error: unknown) => void,
  ) {
    this.queue = new ExperienceLearningQueue(storage);
    this.analysis = new ExperienceLearningAnalysis(service, this.queue);
  }
  start(): void {
    if (!this.enabled || this.timer || this.stopping) return;
    this.timer = setInterval(() => this.tick(), 5_000);
    this.timer.unref();
    this.tick();
  }
  async enqueue(event: TerminalEventEnvelope): Promise<void> {
    if (!this.enabled || this.stopping || event.kind !== "completion") return;
    const p = event.payload;
    if (
      p.completionReason !== "hook_stop" ||
      p.rawHookEvent?.toLowerCase() !== "stop" ||
      !p.cwd ||
      !p.threadId ||
      !["codex", "pi", "agy"].includes(p.source)
    )
      return;
    let scope: Awaited<ReturnType<ExperienceService["scope"]>>;
    try {
      scope = await this.service.scope(p.cwd);
    } catch (error) {
      if (isGitRepositoryRequiredError(error)) {
        return;
      }
      throw error;
    }
    this.knownWorktrees.add(scope.root);
    const snapshot = await this.activity?.facts({
      threadId: p.threadId,
      terminalSessionId: event.terminalSessionId,
      runtimeChannel: this.channel,
      limit: 1,
    });
    this.queue.enqueue({
      jobId: digest(
        [
          scope.repositoryId,
          event.terminalSessionId,
          p.panelId,
          p.threadId,
          p.operationId,
          p.completionRevision,
        ].join("\0"),
      ),
      repositoryId: scope.repositoryId,
      cwd: scope.root,
      threadId: p.threadId,
      createdAt: event.createdAt,
      source: {
        terminalSessionId: event.terminalSessionId,
        threadId: p.threadId,
        panelId: p.panelId ?? null,
        completedAt: event.createdAt,
        channel: this.channel,
        asOfActivityOffset: snapshot?.asOfActivityOffset,
      },
    });
  }
  async status(cwd: string): Promise<ExperienceLearningStatus> {
    const scope = await this.service.scope(cwd);
    const candidates = (await this.service.candidates(cwd)).sort(
      (a, b) => b.record.updatedAt.localeCompare(a.record.updatedAt) ||
        a.candidateId.localeCompare(b.candidateId),
    );
    return {
      enabled: this.enabled,
      repositoryId: scope.repositoryId,
      namespace: this.storage.namespace,
      jobs: this.queue
        .list(scope.repositoryId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 50)
        .map(
          ({ source: _source, claim: _claim, leaseUntil: _lease, ...job }) => {
            void _source;
            void _claim;
            void _lease;
            return job;
          },
        ),
      candidateTotal: candidates.length,
      candidatesTruncated: candidates.length > 50,
      candidates: candidates.slice(0, 50).map((candidate) => ({
        ...candidate,
        record: {
          ...candidate.record,
          // Status is an overview; candidate/catalog reads retain full evidence.
          evidence: candidate.record.evidence.map(
            ({ path, startLine, endLine, note, sha256 }) => ({
              path, startLine, endLine, note, sha256,
            }),
          ),
        },
      })),
    };
  }
  async retry(cwd: string, jobId: string): Promise<void> {
    this.queue.retry((await this.service.scope(cwd)).repositoryId, jobId);
    this.tick();
  }
  async dispose(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.abort?.abort();
    try {
      await this.running;
    } finally {
      this.queue.dispose();
    }
  }
  private tick(): void {
    if (!this.enabled || this.stopping || this.running) return;
    this.running = this.work()
      .catch(this.onError)
      .finally(() => {
        this.running = null;
      });
  }
  private async work(): Promise<void> {
    const job = this.queue.claim();
    if (!job) {
      await this.runIdleRevalidation();
      return;
    }
    this.knownWorktrees.add(job.cwd);
    this.abort = new AbortController();
    const heartbeat = setInterval(() => {
      try {
        this.queue.update(job, {});
      } catch {
        this.abort?.abort();
      }
    }, 30_000);
    heartbeat.unref();
    try {
      const cached = this.queue.checkpoint(job, "source-v1") as
        | LearningFact[]
        | undefined;
      if (cached) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        this.abort.signal.throwIfAborted();
      }
      const facts =
        cached ?? (await readLearningFacts(this.activity, job.source));
      this.abort.signal.throwIfAborted();
      if (!cached) this.queue.saveCheckpoint(job, "source-v1", facts);
      const result = await this.analysis.run(job, facts, this.abort.signal);
      this.queue.clearCheckpoints(job);
      this.queue.update(job, result);
    } catch (error) {
      if (isClaimLostError(error)) {
        return;
      }
      const worktreeRemoved = isGitRepositoryRequiredError(error);
      const boundaryMissing = isTurnBoundaryMissingError(error);
      const skippable = worktreeRemoved || boundaryMissing;
      if (worktreeRemoved) {
        this.knownWorktrees.delete(job.cwd);
      }
      try {
        this.queue.update(job, {
          status:
            this.stopping || error instanceof LearningDeferred
              ? "queued"
              : skippable
                ? "skipped"
                : "failed",
          reason: this.stopping
            ? "interrupted_for_restart"
            : worktreeRemoved
              ? "worktree_removed"
              : boundaryMissing
                ? "turn_boundary_missing"
                : error instanceof Error
                  ? error.message
                  : "experience_learning_failed",
        });
      } catch (updateError) {
        if (isClaimLostError(updateError)) {
          return;
        }
        throw updateError;
      }
      if (
        !this.stopping &&
        !(error instanceof LearningDeferred) &&
        !skippable
      )
        this.onError(error);
    } finally {
      clearInterval(heartbeat);
      this.abort = null;
    }
  }

  private async runIdleRevalidation(): Promise<void> {
    const target = this.knownWorktrees.values().next().value as
      | string
      | undefined;
    if (!target || this.stopping) return;
    // Rotate round-robin across known repositories during idle ticks.
    this.knownWorktrees.delete(target);
    this.knownWorktrees.add(target);
    this.abort = new AbortController();
    try {
      await runRepositorySleepRevalidation({
        service: this.service,
        cwd: target,
        signal: this.abort.signal,
        maxBatch: 2,
      });
    } catch (error) {
      if (isGitRepositoryRequiredError(error)) {
        this.knownWorktrees.delete(target);
        return;
      }
      if (isRevalidationHeadChangedError(error)) {
        return;
      }
      if (!this.stopping) this.onError(error);
    } finally {
      this.abort = null;
    }
  }
}
