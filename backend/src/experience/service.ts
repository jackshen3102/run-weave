import { persistAutoTrajectoryFeedback, type AutoTrajectoryFeedbackInput } from "./auto-attribution";
import { ExperienceError } from "./errors";
export { ExperienceError } from "./errors";
import { readCandidate, retireCandidate } from "./candidate-lifecycle";
import { readExperienceCatalog } from "./catalog";
import {
  readExperienceMaintenance, readExperienceMaintenanceReview, saveExperienceMaintenanceReview,
} from "./maintenance-review";
import type {
  ExperienceCatalogKind, ExperienceCandidate, ExperienceDiagnostics, ExperienceDismissReason,
  ExperienceDraft, ExperienceFeedback, ExperienceFeedbackInput, ExperienceRecord,
  ExperienceSearchResult, ExperienceView, SaveExperienceMaintenanceReview,
} from "@runweave/shared/experience";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import { withExperienceStore, type ExperienceStorage } from "./storage";
import { snapshotEvidence, inspectEvidence } from "./evidence";
import { draftSchema, experienceIdSchema, feedbackSchema } from "./schema";
import { detectMemoryPoisoning, extractExperienceAnchors, resolveGitHeadCommit } from "./anchors";
import {
  buildExperienceCorpusIndex, buildRecordDiagnostics, evaluateHybridSearch, recordToFtsRow,
  syncExperienceFtsIndex, type ExperienceCorpusIndex, type ExperienceSearchMode,
} from "./fts-index";
import { isExperienceSemanticSearchEnabled, type ExperienceEmbeddingRuntime } from "./embedding-runtime";
import { resolveRepositoryIdentity } from "../repository/identity";

export interface ExperienceScope {
  repositoryId: string;
  namespace: string;
  root: string;
  directory: string;
}

export interface ExperienceLookupRecord {
  repositoryId: string; namespace: string; matches: Array<{ id: string; revision: string }>;
  query: string; at: string; excluded: ExperienceSearchResult["excluded"];
  terminalSessionId?: string; threadId?: string; trajectoryId?: string;
}
type Lookup = ExperienceLookupRecord;

const FALSIFYING_DISMISS = new Set<ExperienceDismissReason>([
  "premise_mismatch",
  "wrong_root_cause",
  "superseded_by_code",
]);
const ROLLING_WINDOW_MS = 180 * 86_400_000;
const SCOPE_CACHE_TTL_MS = 10_000;
const MAX_SCOPE_CACHE_ENTRIES = 32;
const MAX_SNAPSHOT_CACHE_ENTRIES = 8;

interface CachedSearchSnapshot {
  fingerprint: string; records: ExperienceRecord[]; feedback: ExperienceFeedback[];
  revisionCounts: Map<string, number>; corpusIndex: ExperienceCorpusIndex;
  evidenceReasonCache: Map<string, { sig: string; reason: string | null }>; ftsSynced: boolean;
}

/** Repository identity is independent of Backend registration, profile and port. */
export class ExperienceService {
  private readonly scopeCache = new Map<string, { scope: ExperienceScope; expiresAt: number }>();
  private readonly snapshotCache = new Map<string, CachedSearchSnapshot>();

  constructor(private readonly storage: ExperienceStorage, private readonly embeddingRuntime?: ExperienceEmbeddingRuntime) {}
  getEmbeddingRuntime(): ExperienceEmbeddingRuntime | undefined { return this.embeddingRuntime; }

  private buildSemanticResolver(scope: ExperienceScope, records: readonly ExperienceRecord[]) {
    const runtime = this.embeddingRuntime;
    if (!runtime || !isExperienceSemanticSearchEnabled()) return undefined;
    return async (expandedQuery: string) => {
      const initialMatrix = runtime.getScopeMatrix(scope.directory, records);
      const queryVector = await runtime.queryVector(expandedQuery);
      if (!queryVector) return null;
      const scopeMatrix = runtime.getScopeMatrix(scope.directory, records) ?? initialMatrix;
      return scopeMatrix ? { queryVector, scopeMatrix } : null;
    };
  }

  private scheduleAsyncEmbeddingSync(scope: ExperienceScope): void {
    if (!this.embeddingRuntime || !isExperienceSemanticSearchEnabled()) return;
    setImmediate(() => {
      if (!this.embeddingRuntime || !isExperienceSemanticSearchEnabled()) return;
      try { this.embeddingRuntime.scheduleSync(scope.directory, this.loadSearchSnapshot(scope).records); } catch { /* detached sync */ }
    });
  }

  async scope(cwd: string): Promise<ExperienceScope> {
    if (!path.isAbsolute(cwd)) throw new ExperienceError("experience_cwd_must_be_absolute");
    const now = Date.now();
    const cached = this.scopeCache.get(cwd);
    if (cached && cached.expiresAt > now) return cached.scope;
    const identity = await resolveRepositoryIdentity(cwd).catch(() => {
      throw new ExperienceError("experience_git_repository_required");
    });
    const resolved: ExperienceScope = {
      repositoryId: identity.repositoryId, namespace: this.storage.namespace, root: identity.worktreeRoot,
      directory: path.join(this.storage.home, this.storage.namespace, identity.repositoryId),
    };
    if (this.scopeCache.size >= MAX_SCOPE_CACHE_ENTRIES) {
      const oldest = this.scopeCache.keys().next().value;
      if (oldest) this.scopeCache.delete(oldest);
    }
    this.scopeCache.set(cwd, { scope: resolved, expiresAt: now + SCOPE_CACHE_TTL_MS });
    return resolved;
  }

  async search(
    cwd: string,
    query: string,
    options?: { allowProbationStatic?: boolean; limit?: number; recordLookup?: boolean; searchMode?: ExperienceSearchMode; context?: { terminalSessionId?: string; threadId?: string; trajectoryId?: string } },
  ): Promise<ExperienceSearchResult> {
    const scope = await this.scope(cwd);
    const snapshot = this.loadSearchSnapshot(scope);
    const evaluated = await withExperienceStore(scope.directory, (store) => {
      const promise = evaluateHybridSearch({
        query, records: snapshot.records, feedback: snapshot.feedback, revisionCounts: snapshot.revisionCounts,
        corpusIndex: snapshot.corpusIndex, ftsAlreadySynced: snapshot.ftsSynced, store,
        inspect: (record) => this.inspectWithStatCache(record, snapshot.evidenceReasonCache),
        allowProbationStatic: options?.allowProbationStatic ?? true, limit: options?.limit ?? 3,
        inspectAll: false, searchMode: options?.searchMode ?? "default",
        semanticEnabled: Boolean(this.embeddingRuntime) && isExperienceSemanticSearchEnabled(),
        resolveSemantic: this.buildSemanticResolver(scope, snapshot.records),
      });
      if (!store.readOnly) snapshot.ftsSynced = true;
      return promise;
    });
    const result: ExperienceSearchResult = {
      lookupId: randomUUID(),
      repositoryId: scope.repositoryId,
      namespace: scope.namespace,
      matches: evaluated.matches.map((match) => ({
        ...match,
        record: {
          ...match.record,
          ...(match.tier === "L1_probation_static" && !match.record.checkBeforeApply
            ? { checkBeforeApply: "[待运行验证] 该经验仅基于静态源码阅读，尚未经实际运行回执验证，采用前请先通过真实命令核实。" }
            : {}),
          evidence: match.record.evidence.map(({ path: p, startLine, endLine, note, sha256 }) => ({
            path: p, startLine, endLine, note, sha256,
          })),
        },
      })),
      excluded: evaluated.excluded,
    };
    if (options?.recordLookup !== false) {
      const ctx = options?.context;
      withExperienceStore(scope.directory, (store) =>
        store.put("lookups", result.lookupId, {
          repositoryId: scope.repositoryId, namespace: scope.namespace, query, at: new Date().toISOString(),
          matches: result.matches.map(({ record }) => ({ id: record.id, revision: record.revision })),
          excluded: evaluated.excluded,
          ...(ctx?.terminalSessionId?.trim() ? { terminalSessionId: ctx.terminalSessionId.trim() } : {}),
          ...(ctx?.threadId?.trim() ? { threadId: ctx.threadId.trim() } : {}),
          ...(ctx?.trajectoryId?.trim() ? { trajectoryId: ctx.trajectoryId.trim() } : {}),
        }),
      );
    }
    return result;
  }
  async listLookups(cwd: string): Promise<ExperienceLookupRecord[]> {
    const scope = await this.scope(cwd);
    return withExperienceStore(scope.directory, (store) => store.list<ExperienceLookupRecord>("lookups"));
  }

  /** Read existing observations and preview retrieval without polluting usage history. */
  async diagnose(cwd: string, query?: string): Promise<ExperienceDiagnostics> {
    const scope = await this.scope(cwd);
    const snapshot = this.loadSearchSnapshot(scope);
    const lookups = withExperienceStore(scope.directory, (store) =>
      store.list<Lookup>("lookups"),
    );
    const { records, feedback, revisionCounts, corpusIndex } = snapshot;
    const evaluated = await withExperienceStore(scope.directory, (store) =>
      evaluateHybridSearch({
        query: query ?? "", records, feedback, revisionCounts, corpusIndex,
        store: query === undefined ? undefined : store,
        inspect: (record) => this.inspect(record),
        allowProbationStatic: true, limit: 3, inspectAll: true,
        semanticEnabled: query !== undefined && Boolean(this.embeddingRuntime) && isExperienceSemanticSearchEnabled(),
        resolveSemantic: query !== undefined ? this.buildSemanticResolver(scope, records) : undefined,
      }),
    );
    const returnedIds = new Set(evaluated.matches.map((m) => m.record.id));
    return {
      repositoryId: scope.repositoryId,
      namespace: scope.namespace,
      lookups: {
        total: lookups.length,
        withMatches: lookups.filter((l) => l.matches.length > 0).length,
        withFeedback: new Set(feedback.map((r) => r.lookupId)).size,
        recent: [...lookups].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 20)
          .map(({ query: q, at, matches, excluded }) => ({ query: q, at, matches, excluded })),
      },
      feedback: {
        used: feedback.filter((r) => r.decision === "used").length,
        dismissed: feedback.filter((r) => r.decision === "dismissed").length,
        autoAttributed: feedback.filter((r) => r.attribution === "auto_trajectory").length,
        attribution: feedback.some((r) => r.attribution === "auto_trajectory") ? "mixed" : "agent_report",
      },
      records: buildRecordDiagnostics({ records, lookups, feedback, evaluations: evaluated.evaluations, returnedIds, hasQuery: query !== undefined }),
    };
  }

  async show(cwd: string, id: string): Promise<ExperienceView> {
    const scope = await this.scope(cwd);
    const record = await this.load(scope, id);
    const baseView = await this.inspect(record);
    const poison = detectMemoryPoisoning(record);
    return poison ? { record, available: false, invalidReasons: [...baseView.invalidReasons, poison] } : baseView;
  }

  async save(cwd: string, draft: ExperienceDraft, expectedRevision?: string): Promise<ExperienceView> {
    const scope = await this.scope(cwd);
    const prepared = await this.prepare(cwd, draft);
    let storedRecord = prepared;
    withExperienceStore(scope.directory, (store) =>
      store.transaction(() => {
        const previous = store.get<ExperienceRecord>("records", draft.id);
        if ((previous?.revision ?? undefined) !== expectedRevision)
          throw new ExperienceError("experience_revision_conflict", 409);
        storedRecord = previous && !prepared.previousRevision ? { ...prepared, previousRevision: previous.revision } : prepared;
        store.put("revisions", storedRecord.revision, storedRecord);
        store.put("records", storedRecord.id, storedRecord);
        store.upsertFtsRow(recordToFtsRow(storedRecord));
      }),
    );
    this.scheduleAsyncEmbeddingSync(scope);
    return this.inspect(storedRecord);
  }

  async prepare(cwd: string, draft: ExperienceDraft): Promise<ExperienceRecord> {
    const parsed = draftSchema.parse(draft);
    const scope = await this.scope(cwd);
    const evidence = await Promise.all(parsed.evidence.map(snapshotEvidence));
    const anchors = parsed.anchors ?? extractExperienceAnchors(scope.root, parsed, evidence);
    const headCommit = parsed.verifiedAtCommit ?? resolveGitHeadCommit(scope.root);
    const now = new Date().toISOString();
    return {
      ...parsed, ...(anchors ? { anchors } : {}),
      ...(headCommit ? { verifiedAtCommit: headCommit, verifiedAt: parsed.verifiedAt ?? now } : {}),
      repositoryId: scope.repositoryId, namespace: scope.namespace, revision: randomUUID(), updatedAt: now, evidence,
    };
  }

  pageRecords(scope: ExperienceScope, after: string, limit: number) {
    return withExperienceStore(scope.directory, (store) =>
      store.page<ExperienceRecord>("records", after, limit).map(({ id, value }) => {
        this.checkScope(scope, value);
        return { id, value: withoutLegacyCodeHashes(value) };
      }),
    );
  }

  async listRecords(cwd: string): Promise<ExperienceRecord[]> {
    return this.records(await this.scope(cwd));
  }

  /** Read-only publication boundary; does not create lookups or feedback. */
  async publicationRecords(
    cwd: string,
  ): Promise<Array<{ view: ExperienceView; revisions: ExperienceRecord[] }>> {
    const scope = await this.scope(cwd);
    const records = await this.records(scope);
    const revisions = withExperienceStore(scope.directory, (store) =>
      store.list<ExperienceRecord>("revisions"),
    );
    return Promise.all(
      records.map(async (record) => ({
        view: await this.inspect(record),
        revisions: revisions.filter((rev) => rev.id === record.id),
      })),
    );
  }

  catalog(repositoryId: string, sourceAvailable: boolean, kind: ExperienceCatalogKind, limit: number, cursor?: string) {
    return readExperienceCatalog(this.storage, repositoryId, sourceAvailable, kind, limit, cursor);
  }

  maintenanceQueue(repositoryId: string, sourceAvailable: boolean, kind: ExperienceCatalogKind, policy: string, pendingOnly: boolean, limit: number, cursor?: string) {
    return readExperienceMaintenance(this.storage, repositoryId, sourceAvailable, kind, policy, pendingOnly, limit, cursor);
  }

  saveMaintenanceReview(repositoryId: string, sourceAvailable: boolean, input: SaveExperienceMaintenanceReview) {
    return saveExperienceMaintenanceReview(this.storage, repositoryId, sourceAvailable, input);
  }

  maintenanceReview(repositoryId: string, requestId: string) {
    return readExperienceMaintenanceReview(this.storage, repositoryId, requestId);
  }

  async candidate(cwd: string, candidateId: string) {
    const scope = await this.scope(cwd);
    const view = readCandidate(scope.directory, candidateId);
    this.checkScope(scope, view.candidate.record);
    return view;
  }

  async retireCandidate(cwd: string, candidateId: string, expectedVersion: string, reason: string) {
    const scope = await this.scope(cwd);
    const current = readCandidate(scope.directory, candidateId);
    this.checkScope(scope, current.candidate.record);
    return retireCandidate(scope.directory, candidateId, expectedVersion, reason);
  }

  async findCandidate(cwd: string, candidateId: string): Promise<ExperienceCandidate | null> {
    const scope = await this.scope(cwd);
    const c = withExperienceStore(scope.directory, (s) => s.get<ExperienceCandidate>("candidates", candidateId));
    return c ? { ...c, record: withoutLegacyCodeHashes(c.record) } : null;
  }
  async learningSnapshot(cwd: string) {
    const scope = await this.scope(cwd);
    const { records, feedback } = this.loadSearchSnapshot(scope);
    return { scope, records, feedback };
  }
  async candidates(cwd: string): Promise<ExperienceCandidate[]> {
    const scope = await this.scope(cwd);
    return withExperienceStore(scope.directory, (s) => s.list<ExperienceCandidate>("candidates")).map((c) => ({ ...c, record: withoutLegacyCodeHashes(c.record) }));
  }
  async recentCandidates(cwd: string, limit: number): Promise<{ total: number; items: ExperienceCandidate[] }> {
    const scope = await this.scope(cwd);
    return withExperienceStore(scope.directory, (s) => ({ total: s.countBucket("candidates"), items: s.listRecentCandidates<ExperienceCandidate>(limit).map((c) => ({ ...c, record: withoutLegacyCodeHashes(c.record) })) }));
  }

  async stage(cwd: string, candidate: ExperienceCandidate): Promise<ExperienceCandidate> {
    const scope = await this.scope(cwd);
    this.checkScope(scope, candidate.record);
    return withExperienceStore(scope.directory, (store) =>
      store.transaction(() => {
        const existing = store.get<ExperienceCandidate>("candidates", candidate.candidateId);
        if (existing) return existing;
        store.put("candidates", candidate.candidateId, candidate);
        return candidate;
      }),
    );
  }

  async reviewCandidate(cwd: string, candidateId: string, review: NonNullable<ExperienceCandidate["review"]>): Promise<ExperienceCandidate> {
    const scope = await this.scope(cwd);
    const candidate = await this.findCandidate(cwd, candidateId);
    if (!candidate) throw new ExperienceError("experience_candidate_not_found", 404);
    if (candidate.status !== "pending") return candidate;
    const poison = detectMemoryPoisoning(candidate.record);
    const baseView = await this.inspect(candidate.record);
    const view: ExperienceView = poison
      ? { record: candidate.record, available: false, invalidReasons: [...baseView.invalidReasons, poison] }
      : baseView;
    const reviewed = withExperienceStore(scope.directory, (store) =>
      store.transaction(() => {
        const latest = store.get<ExperienceCandidate>("candidates", candidateId)!;
        if (latest.status !== "pending") return latest;
        const current = store.get<ExperienceRecord>("records", candidate.record.id);
        const next: ExperienceCandidate = { ...latest, record: withoutLegacyCodeHashes(latest.record), review };
        if (review.verdict === "contradicted") next.status = "rejected";
        if (review.verdict === "supported") {
          if (!view.available)
            next.review = { verdict: "insufficient", reason: view.invalidReasons.join(",") };
          else if ((current?.revision ?? null) !== candidate.expectedRevision)
            next.review = { verdict: "insufficient", reason: "experience_revision_conflict" };
          else {
            const promoted: ExperienceRecord =
              current && !candidate.record.previousRevision
                ? { ...candidate.record, previousRevision: current.revision }
                : candidate.record;
            store.put("revisions", promoted.revision, promoted);
            store.put("records", promoted.id, promoted);
            store.upsertFtsRow(recordToFtsRow(promoted));
            next.record = promoted;
            next.status = "promoted";
          }
        }
        store.put("candidates", candidateId, next);
        return next;
      }),
    );
    if (reviewed.status === "promoted") {
      this.scheduleAsyncEmbeddingSync(scope);
    }
    return reviewed;
  }

  async feedback(cwd: string, input: ExperienceFeedbackInput): Promise<ExperienceFeedback> {
    feedbackSchema.parse(input);
    const scope = await this.scope(cwd);
    const lookup = withExperienceStore(scope.directory, (store) =>
      store.get<Lookup>("lookups", input.lookupId),
    );
    if (!lookup) throw new ExperienceError("experience_lookup_not_found", 404);
    if (
      lookup.repositoryId !== scope.repositoryId ||
      lookup.namespace !== scope.namespace ||
      !lookup.matches.some((i) => i.id === input.id && i.revision === input.revision)
    )
      throw new ExperienceError("experience_not_in_lookup", 409);
    const now = new Date().toISOString();
    const result: ExperienceFeedback = {
      ...input,
      feedbackId: randomUUID(),
      repositoryId: scope.repositoryId,
      namespace: scope.namespace,
      recordedAt: now,
      attribution: "agent_report",
      evidence: await Promise.all(input.evidence.map(snapshotEvidence)),
    };
    const falsified =
      input.decision === "dismissed" &&
      input.dismissReason !== undefined &&
      FALSIFYING_DISMISS.has(input.dismissReason);
    const shouldBreak = (input.decision === "used" && input.result === "failed") || falsified;

    withExperienceStore(scope.directory, (store) =>
      store.transaction(() => {
        store.put("feedback", result.feedbackId, result);
        const record = store.get<ExperienceRecord>("records", input.id);
        if (!record || record.revision !== input.revision || record.state !== "active") return;
        if (shouldBreak) {
          const tag = falsified ? `dismissed:${input.dismissReason}` : "used_failed";
          const invalidated: ExperienceRecord = {
            ...withoutLegacyCodeHashes(record),
            state: "needs_revalidation",
            previousRevision: record.revision,
            revalidationReason: `${tag}:${input.reason.slice(0, 200)}`,
            revision: randomUUID(),
            updatedAt: now,
          };
          store.put("revisions", invalidated.revision, invalidated);
          store.put("records", invalidated.id, invalidated);
          store.upsertFtsRow(recordToFtsRow(invalidated));
        } else if (input.decision === "used" && input.result === "succeeded") {
          const refreshed: ExperienceRecord = {
            ...withoutLegacyCodeHashes(record),
            verifiedAt: now,
            expiresAt: new Date(
              Math.max(Date.parse(record.expiresAt) || 0, Date.now() + ROLLING_WINDOW_MS),
            ).toISOString(),
          };
          store.put("records", refreshed.id, refreshed);
          store.put("revisions", refreshed.revision, refreshed);
        }
      }),
    );
    return result;
  }

  async recordAutoTrajectoryFeedback(cwd: string, input: AutoTrajectoryFeedbackInput): Promise<ExperienceFeedback | null> {
    return persistAutoTrajectoryFeedback(await this.scope(cwd), input);
  }

  async history(cwd: string): Promise<ExperienceFeedback[]> {
    const scope = await this.scope(cwd);
    return withExperienceStore(scope.directory, (store) =>
      store.list<ExperienceFeedback>("feedback"),
    );
  }

  /** Fast cached snapshot for SessionStart hot index assembly without loading revision bodies. */
  async hotIndexSnapshot(cwd: string): Promise<{
    repositoryId: string; fingerprint: string; records: readonly ExperienceRecord[];
    feedback: readonly ExperienceFeedback[]; revisionCounts: ReadonlyMap<string, number>;
  }> {
    const scope = await this.scope(cwd);
    const { fingerprint, records, feedback, revisionCounts } = this.loadSearchSnapshot(scope);
    return { repositoryId: scope.repositoryId, fingerprint, records, feedback, revisionCounts };
  }

  private loadSearchSnapshot(scope: ExperienceScope): CachedSearchSnapshot {
    return withExperienceStore(scope.directory, (store) => {
      const fingerprint = store.knowledgeFingerprint();
      const cached = this.snapshotCache.get(scope.directory);
      if (cached && cached.fingerprint === fingerprint) {
        return cached;
      }
      const storedRecords = store.list<ExperienceRecord>("records");
      const feedback = store.list<ExperienceFeedback>("feedback");
      const revisionCounts = store.countRevisionsByRecordId();
      const records = storedRecords.map(withoutLegacyCodeHashes);
      for (const record of records) this.checkScope(scope, record);
      if (!store.readOnly) syncExperienceFtsIndex(store, records);
      const snapshot: CachedSearchSnapshot = {
        fingerprint, records, feedback, revisionCounts,
        corpusIndex: buildExperienceCorpusIndex(records, feedback, revisionCounts),
        evidenceReasonCache: new Map(), ftsSynced: !store.readOnly,
      };
      if (this.snapshotCache.size >= MAX_SNAPSHOT_CACHE_ENTRIES) {
        const oldest = this.snapshotCache.keys().next().value;
        if (oldest) this.snapshotCache.delete(oldest);
      }
      this.snapshotCache.set(scope.directory, snapshot);
      if (this.embeddingRuntime && isExperienceSemanticSearchEnabled()) {
        this.embeddingRuntime.getScopeMatrix(scope.directory, records);
      }
      return snapshot;
    });
  }

  private async records(scope: ExperienceScope): Promise<ExperienceRecord[]> {
    const records = withExperienceStore(scope.directory, (store) => store.list<ExperienceRecord>("records")).map(withoutLegacyCodeHashes);
    for (const record of records) this.checkScope(scope, record);
    return records;
  }

  private checkScope(scope: ExperienceScope, record: ExperienceRecord): void {
    if (record.repositoryId !== scope.repositoryId || record.namespace !== scope.namespace)
      throw new ExperienceError("experience_scope_mismatch", 409);
  }

  private async load(scope: ExperienceScope, id: string): Promise<ExperienceRecord> {
    experienceIdSchema.parse(id);
    const record = withExperienceStore(scope.directory, (store) => store.get<ExperienceRecord>("records", id));
    if (!record) throw new ExperienceError("experience_not_found", 404);
    this.checkScope(scope, record);
    if (record.id !== id) throw new ExperienceError("experience_scope_mismatch", 409);
    return withoutLegacyCodeHashes(record);
  }

  async inspect(record: ExperienceRecord): Promise<ExperienceView> {
    const reasons: string[] = [];
    if (record.state !== "active") reasons.push(record.state);
    if (Date.parse(record.expiresAt) <= Date.now()) reasons.push("expired");
    for (const evidence of record.evidence) {
      const reason = await inspectEvidence(evidence);
      if (reason) reasons.push(reason);
    }
    return { record, available: !reasons.length, invalidReasons: reasons };
  }

  private async inspectWithStatCache(
    record: ExperienceRecord,
    cache: Map<string, { sig: string; reason: string | null }>,
  ): Promise<ExperienceView> {
    const reasons: string[] = [];
    if (record.state !== "active") reasons.push(record.state);
    if (Date.parse(record.expiresAt) <= Date.now()) reasons.push("expired");
    for (const evidence of record.evidence) {
      const key = `${evidence.path}:${evidence.startLine}:${evidence.endLine}:${evidence.sha256}:${evidence.archived?.sha256 ?? ""}`;
      let statSig = "MISSING";
      try {
        const st = statSync(evidence.path);
        statSig = st.isFile() ? `F:${st.size}:${Math.trunc(st.mtimeMs)}:${Math.trunc(st.ctimeMs)}` : "NONFILE";
      } catch (err) {
        statSig = (err as NodeJS.ErrnoException).code === "ENOENT" ? "ENOENT" : "ERR";
      }
      const hit = cache.get(key);
      let reason: string | null;
      if (hit && hit.sig === statSig) reason = hit.reason;
      else {
        reason = await inspectEvidence(evidence);
        if (statSig !== "ERR") cache.set(key, { sig: statSig, reason });
      }
      if (reason) reasons.push(reason);
    }
    return { record, available: !reasons.length, invalidReasons: reasons };
  }
}

export function withoutLegacyCodeHashes(record: ExperienceRecord): ExperienceRecord {
  const { codeHashes, ...current } = record as ExperienceRecord & { codeHashes?: unknown };
  void codeHashes;
  return current;
}
