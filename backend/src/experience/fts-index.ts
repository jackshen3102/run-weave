import type {
  ExperienceDiagnostics, ExperienceFeedback, ExperienceRecord,
  ExperienceSearchResult, ExperienceTier, ExperienceView,
} from "@runweave/shared/experience";
import { classifyExperienceTier, detectMemoryPoisoning } from "./anchors";
import { scoreCosineSimilarity, type ScopeEmbeddingMatrix } from "./embedding-runtime";
import { countIndependentSpecificTokens, extractSearchTokens, matchesErrorPattern, matchesTerm } from "./fts-tokens";
import { understandExperienceQuery, type ExperienceSearchMode } from "./query-understanding";
import type { ExperienceStore } from "./storage";

export { extractSearchTokens, matchesTerm, type ExperienceSearchMode };

const RRF_K = 20;
const CHANNEL_TOP_K = 20;
const RRF_TOP_K = 10;
const GENERIC_TOOL_NOISE_TOKENS = new Set([
  "run", "run_command", "command", "bash", "exec", "exec_command", "pnpm", "node",
  "error", "errors", "failed", "failure", "output", "exited", "process",
  "runweave", "packages", "backend", "frontend", "scripts", "node_modules",
  "not", "create", "target", "string", "line", "column", "position", "anonymous",
  "cli", "terminal", "agent", "git",
]);

export function recordToFtsRow(record: ExperienceRecord) {
  const titleTok = extractSearchTokens(record.title).join(" ");
  const triggersTok = extractSearchTokens([...record.triggers.flat(), ...(record.errorPatterns ?? [])].join("\n")).join(" ");
  const bodyTok = extractSearchTokens([record.applicability, ...record.avoid, ...record.actions, ...record.verification].join("\n")).join(" ");
  const pathsTok = extractSearchTokens([
    ...(record.codePaths ?? []), ...(record.anchors?.paths ?? []),
    ...(record.anchors?.symbols ?? []), ...(record.anchors?.errorPhrases ?? []),
  ].join("\n")).join(" ");
  return { id: record.id, revision: record.revision, titleTok, triggersTok, bodyTok, pathsTok };
}

export function syncExperienceFtsIndex(
  store: ExperienceStore,
  records: readonly ExperienceRecord[],
): void {
  if (store.readOnly || !store.ensureFtsTable()) return;
  const indexed = store.listFtsRevisions();
  const currentIds = new Set(records.map((r) => r.id));
  for (const indexedId of indexed.keys()) {
    if (!currentIds.has(indexedId)) store.deleteFtsRow(indexedId);
  }
  for (const record of records) {
    if (indexed.get(record.id) !== record.revision) {
      store.upsertFtsRow(recordToFtsRow(record));
    }
  }
}

function buildFtsOrMatchExpression(tokens: readonly string[]): string {
  return tokens.slice(0, 32).map((tok) => `"${tok.replaceAll('"', '""')}"`).join(" OR ");
}

function resolveSupersedeTarget(
  startId: string,
  byId: ReadonlyMap<string, ExperienceRecord>,
): ExperienceRecord | undefined {
  const visited = new Set<string>([startId]);
  let current = byId.get(startId);
  for (let hop = 0; hop < 3 && current?.supersededBy; hop++) {
    const nextId = current.supersededBy;
    if (visited.has(nextId)) return undefined;
    visited.add(nextId);
    const next = byId.get(nextId);
    if (!next) return undefined;
    current = next;
    if (current.state === "active") return current;
  }
  return undefined;
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export interface CachedRecordStaticMeta {
  poisonReason: string | null; tier: ExperienceTier; priorBonus: number; expiresAtMs: number;
}

export interface ExperienceCorpusIndex {
  coreTokensById: Map<string, Set<string>>; docFreq: Map<string, number>;
  staticMetaById?: Map<string, CachedRecordStaticMeta>;
}

function groupFeedbackByRecordId(feedback: readonly ExperienceFeedback[]): Map<string, ExperienceFeedback[]> {
  const receiptsById = new Map<string, ExperienceFeedback[]>();
  for (const fb of feedback) {
    const list = receiptsById.get(fb.id);
    if (list) list.push(fb);
    else receiptsById.set(fb.id, [fb]);
  }
  return receiptsById;
}

function computeStaticRecordMeta(record: ExperienceRecord, receipts: readonly ExperienceFeedback[], revCount: number): CachedRecordStaticMeta {
  const usedSucceeded = receipts.filter((f) => f.decision === "used" && f.result === "succeeded" && f.attribution !== "auto_trajectory").length;
  const dismissedCount = receipts.filter((f) => f.decision === "dismissed").length;
  return {
    poisonReason: detectMemoryPoisoning(record),
    tier: classifyExperienceTier(record, receipts, revCount),
    priorBonus: Math.min(3.0, usedSucceeded * 1.2) - Math.min(3.0, dismissedCount * 0.8),
    expiresAtMs: Date.parse(record.expiresAt),
  };
}

export function buildExperienceCorpusIndex(
  records: readonly ExperienceRecord[], feedback?: readonly ExperienceFeedback[], revisionCounts?: ReadonlyMap<string, number>,
): ExperienceCorpusIndex {
  const coreTokensById = new Map<string, Set<string>>();
  const docFreq = new Map<string, number>();
  for (const record of records) {
    const core = new Set(extractSearchTokens([
      record.title, ...record.triggers.flat(), ...(record.errorPatterns ?? []),
      ...(record.codePaths ?? []), ...(record.anchors?.paths ?? []), ...(record.anchors?.symbols ?? []),
    ].join("\n")));
    coreTokensById.set(record.id, core);
    for (const tok of core) docFreq.set(tok, (docFreq.get(tok) ?? 0) + 1);
  }
  if (!feedback || !revisionCounts) return { coreTokensById, docFreq };
  const receiptsById = groupFeedbackByRecordId(feedback);
  const staticMetaById = new Map<string, CachedRecordStaticMeta>();
  for (const r of records) staticMetaById.set(r.id, computeStaticRecordMeta(r, receiptsById.get(r.id) ?? [], revisionCounts.get(r.id) ?? 1));
  return { coreTokensById, docFreq, staticMetaById };
}

export interface HybridCandidateEvaluation {
  record: ExperienceRecord;
  view: ExperienceView;
  tier: ExperienceTier;
  score: number;
  passedGate: boolean;
  matchedTerms: string[];
  missingGroups: string[][];
  redirectedFrom?: string;
}

export interface HybridSemanticInput {
  queryVector: Float32Array;
  scopeMatrix: ScopeEmbeddingMatrix;
}

const normTermCache = new Map<string, string>();
function fastMatchesTerm(normHaystack: string, term: string): boolean {
  let needle = normTermCache.get(term);
  if (needle === undefined) {
    needle = term.normalize("NFKC").toLowerCase().trim();
    if (normTermCache.size >= 4096) normTermCache.clear();
    normTermCache.set(term, needle);
  }
  return needle.length > 0 && normHaystack.includes(needle) && matchesTerm(normHaystack, needle);
}

interface LexicalStructuralFeatures {
  matchedGroupCount: number; totalGroups: number; fullTriggerMatch: boolean;
  missingGroups: string[][]; errorHit: string | null; independentSpecificCount: number;
  toolSpecificCount: number; idfCoverage: number; bm25: number; lexicalScore: number; matchedTerms: string[];
}

function computeLexicalStructuralFeatures(params: {
  normQueryText: string; queryTokens: readonly string[]; totalQueryIdf: number;
  bm25ById: ReadonlyMap<string, number>; record: ExperienceRecord;
  coreTokensById: ReadonlyMap<string, Set<string>>; docFreq: ReadonlyMap<string, number>;
  idf: (tok: string) => number; rareDfCeiling: number; toolDfCeiling: number; priorBonus: number;
}): LexicalStructuralFeatures {
  const { normQueryText, queryTokens, totalQueryIdf, bm25ById, record, coreTokensById, docFreq, idf, rareDfCeiling, toolDfCeiling, priorBonus } = params;
  const groups = record.triggers.map((group) => group.filter((term) => fastMatchesTerm(normQueryText, term)));
  const matchedGroupCount = groups.filter((g) => g.length > 0).length;
  const totalGroups = record.triggers.length;
  const fullTriggerMatch = totalGroups > 0 && matchedGroupCount === totalGroups;
  const missingGroups = record.triggers.filter((_, index) => !groups[index]?.length);
  const errorHit =
    (record.errorPatterns?.length || record.anchors?.errorPhrases?.length)
      ? matchesErrorPattern(normQueryText, record, matchedGroupCount)
      : null;

  const core = coreTokensById.get(record.id) ?? new Set<string>();
  const matchedCoreTokens = queryTokens.filter((tok) => core.has(tok));
  const specificCoreTokens = matchedCoreTokens.filter(
    (tok) => (docFreq.get(tok) ?? 0) <= rareDfCeiling || tok.length >= 5,
  );
  const independentSpecificCount = countIndependentSpecificTokens(specificCoreTokens);
  const toolSpecificCount = countIndependentSpecificTokens(
    matchedCoreTokens.filter((tok) => !GENERIC_TOOL_NOISE_TOKENS.has(tok) && (docFreq.get(tok) ?? 0) <= toolDfCeiling),
  );
  const matchedIdfSum = matchedCoreTokens.reduce((sum, tok) => sum + idf(tok), 0);
  const idfCoverage = Math.min(1, matchedIdfSum / totalQueryIdf);
  const bm25 = bm25ById.get(record.id) ?? 0;
  const lexicalScore = bm25 + matchedGroupCount * 4.2 + (fullTriggerMatch ? 8.0 : 0) + (errorHit ? 12.0 : 0) + matchedIdfSum * 1.8 + priorBonus;
  const matchedTerms = [...new Set([...groups.flat(), ...(errorHit ? [errorHit] : []), ...specificCoreTokens.slice(0, 6)])];
  return {
    matchedGroupCount, totalGroups, fullTriggerMatch, missingGroups, errorHit,
    independentSpecificCount, toolSpecificCount, idfCoverage, bm25, lexicalScore, matchedTerms,
  };
}

function passesExactLexicalGate(features: LexicalStructuralFeatures, searchMode: ExperienceSearchMode): boolean {
  const { errorHit, fullTriggerMatch, matchedGroupCount, independentSpecificCount, idfCoverage, lexicalScore } = features;
  if (searchMode === "tool_failure") {
    return Boolean(
      errorHit ||
        (fullTriggerMatch && independentSpecificCount >= 2 && idfCoverage >= 0.22) ||
        (matchedGroupCount >= 2 && independentSpecificCount >= 3 && idfCoverage >= 0.28 && lexicalScore >= 22.0),
    );
  }
  return Boolean(
    errorHit ||
      fullTriggerMatch ||
      (matchedGroupCount >= 2 && lexicalScore >= 13.6) ||
      (matchedGroupCount >= 1 && independentSpecificCount >= 2 && idfCoverage >= 0.28 && lexicalScore >= 14.5) ||
      (independentSpecificCount >= 3 && idfCoverage >= 0.34 && lexicalScore >= 16.0),
  );
}

function supplementSmallCorpusBm25(
  records: readonly ExperienceRecord[],
  tokenSet: ReadonlySet<string>,
  coreTokensById: ReadonlyMap<string, Set<string>>,
  idf: (tok: string) => number,
  targetMap: Map<string, number>,
): void {
  if (tokenSet.size === 0 || records.length >= 12) return;
  for (const record of records) {
    const core = coreTokensById.get(record.id) ?? new Set<string>();
    let smoothed = 0;
    for (const tok of tokenSet) {
      if (core.has(tok)) smoothed += 3.5 * idf(tok);
    }
    if (smoothed > (targetMap.get(record.id) ?? 0)) targetMap.set(record.id, smoothed);
  }
}

interface RecordPreMeta {
  poisonReason: string | null; tier: ExperienceTier; priorBonus: number; fastStateOk: boolean; fastEligible: boolean;
}

function precomputeRecordMeta(
  records: readonly ExperienceRecord[], feedback: readonly ExperienceFeedback[],
  revisionCounts: ReadonlyMap<string, number>, allowProbationStatic: boolean,
  staticMetaById?: ReadonlyMap<string, CachedRecordStaticMeta>,
) {
  const nowMs = Date.now();
  const byId = new Map(records.map((r) => [r.id, r]));
  const receiptsById = staticMetaById ? undefined : groupFeedbackByRecordId(feedback);
  const recordMeta = new Map<string, RecordPreMeta>();
  for (const record of records) {
    const { poisonReason, tier, priorBonus, expiresAtMs } =
      staticMetaById?.get(record.id) ?? computeStaticRecordMeta(record, receiptsById?.get(record.id) ?? [], revisionCounts.get(record.id) ?? 1);
    const fastStateOk = record.state === "active" && expiresAtMs > nowMs && !poisonReason;
    const fastEligible = fastStateOk && (allowProbationStatic || tier !== "L1_probation_static");
    recordMeta.set(record.id, { poisonReason, tier, priorBonus, fastStateOk, fastEligible });
  }
  const redirectTargetById = new Map<string, ExperienceRecord>();
  for (const record of records) {
    if (record.state === "retired" && record.supersededBy) {
      const target = resolveSupersedeTarget(record.id, byId);
      if (target && recordMeta.get(target.id)?.fastStateOk) redirectTargetById.set(record.id, target);
    }
  }
  return { recordMeta, redirectTargetById, byId };
}

export async function evaluateHybridSearch(params: {
  query: string; records: readonly ExperienceRecord[]; feedback: readonly ExperienceFeedback[];
  revisionCounts: ReadonlyMap<string, number>; store?: ExperienceStore;
  inspect: (record: ExperienceRecord) => Promise<ExperienceView>;
  allowProbationStatic?: boolean; limit?: number; inspectAll?: boolean;
  corpusIndex?: ExperienceCorpusIndex; ftsAlreadySynced?: boolean;
  searchMode?: ExperienceSearchMode; semanticEnabled?: boolean;
  resolveSemantic?: (expandedQuery: string) => Promise<HybridSemanticInput | null>;
}): Promise<{
  matches: ExperienceSearchResult["matches"]; excluded: ExperienceSearchResult["excluded"];
  evaluations: Map<string, HybridCandidateEvaluation>;
}> {
  const {
    query, records, feedback, revisionCounts, store, inspect,
    allowProbationStatic = true, limit = 3, inspectAll = false,
    corpusIndex, ftsAlreadySynced = false, searchMode = "default",
    semanticEnabled = true, resolveSemantic,
  } = params;

  const qu = understandExperienceQuery(query, searchMode);
  if (searchMode === "prompt_submit" && !qu.isDiagnosticIntent && !inspectAll) {
    return { matches: [], excluded: [], evaluations: new Map() };
  }

  const normRawQuery = qu.rawQuery.normalize("NFKC").toLowerCase();
  const normExpQuery = qu.expandedQuery === qu.rawQuery ? normRawQuery : qu.expandedQuery.normalize("NFKC").toLowerCase();
  const rawTokens = extractSearchTokens(qu.rawQuery);
  const expTokens = qu.expandedQuery === qu.rawQuery ? rawTokens : extractSearchTokens(qu.expandedQuery);
  const resolvedCorpus = corpusIndex ?? buildExperienceCorpusIndex(records, feedback, revisionCounts);
  const { coreTokensById, docFreq, staticMetaById } = resolvedCorpus;
  const effectiveDocs = Math.max(20, records.length);
  const idf = (tok: string) => Math.log(1 + (effectiveDocs + 1) / ((docFreq.get(tok) ?? 0) + 1));
  const idfBaseTokens =
    searchMode === "tool_failure"
      ? rawTokens.filter((tok) => !GENERIC_TOOL_NOISE_TOKENS.has(tok))
      : rawTokens;
  const totalRawQueryIdf =
    (idfBaseTokens.length > 0 ? idfBaseTokens : rawTokens).reduce((sum, tok) => sum + idf(tok), 0) || 1;
  const rareDfCeiling = Math.max(3, Math.ceil(0.09 * effectiveDocs));
  const toolDfCeiling = Math.max(4, Math.ceil(0.09 * effectiveDocs));

  const rawBm25ById = new Map<string, number>();
  const expBm25ById = new Map<string, number>();
  if (store && (rawTokens.length > 0 || expTokens.length > 0)) {
    if (!ftsAlreadySynced) syncExperienceFtsIndex(store, records);
    if (rawTokens.length > 0) {
      for (const row of store.queryFts(buildFtsOrMatchExpression(rawTokens), qu.expandedQuery === qu.rawQuery ? 60 : 32)) {
        const val = Math.max(0, -row.bm25Score);
        rawBm25ById.set(row.id, val);
        if (qu.expandedQuery === qu.rawQuery) expBm25ById.set(row.id, val);
      }
    }
    if (qu.expandedQuery !== qu.rawQuery && expTokens.length > 0) {
      for (const row of store.queryFts(buildFtsOrMatchExpression(expTokens), 60)) {
        expBm25ById.set(row.id, Math.max(0, -row.bm25Score));
      }
    }
  }
  supplementSmallCorpusBm25(records, new Set(rawTokens), coreTokensById, idf, rawBm25ById);
  supplementSmallCorpusBm25(records, new Set(expTokens), coreTokensById, idf, expBm25ById);

  const { recordMeta, redirectTargetById, byId } = precomputeRecordMeta(
    records, feedback, revisionCounts, allowProbationStatic, staticMetaById,
  );
  const inspectedCache = new Map<string, { view: ExperienceView; tier: ExperienceTier; availableForMode: boolean }>();
  const inspectCached = async (record: ExperienceRecord) => {
    const cached = inspectedCache.get(record.id);
    if (cached) return cached;
    const meta = recordMeta.get(record.id)!;
    const baseView = await inspect(record);
    const view: ExperienceView = meta.poisonReason
      ? { record, available: false, invalidReasons: [...baseView.invalidReasons, meta.poisonReason] }
      : baseView;
    const entry = { view, tier: meta.tier, availableForMode: view.available && (allowProbationStatic || meta.tier !== "L1_probation_static") };
    inspectedCache.set(record.id, entry);
    return entry;
  };

  const evaluations = new Map<string, HybridCandidateEvaluation>();
  const excluded: ExperienceSearchResult["excluded"] = [];
  const excludedIds = new Set<string>();
  const addExcluded = (id: string, reasons: string[]) => {
    if (!excludedIds.has(id)) {
      excludedIds.add(id);
      excluded.push({ id, reasons });
    }
  };
  const buildInvalidReasons = (record: ExperienceRecord, view: ExperienceView) => [
    ...view.invalidReasons,
    ...(record.supersededBy ? [`superseded_by:${record.supersededBy}`] : []),
    ...(record.revalidationReason ? [`revalidation_reason:${record.revalidationReason}`] : []),
  ];

  const candidateMatches = new Map<string, ExperienceSearchResult["matches"][number] & { score: number }>();
  let highConfidenceLexicalCount = 0;
  const pendingRedirects: Array<{
    fromRecord: ExperienceRecord; target: ExperienceRecord; lexicalScore: number; highConfidence: boolean; matchedTerms: string[];
  }> = [];

  for (const record of records) {
    const meta = recordMeta.get(record.id)!;
    const rawFeatures = computeLexicalStructuralFeatures({
      normQueryText: normRawQuery, queryTokens: rawTokens, totalQueryIdf: totalRawQueryIdf,
      bm25ById: rawBm25ById, record, coreTokensById, docFreq, idf, rareDfCeiling, toolDfCeiling, priorBonus: meta.priorBonus,
    });
    const passedLexical = passesExactLexicalGate(rawFeatures, searchMode);
    if (!passedLexical && !inspectAll) continue;

    const { view, tier } = await inspectCached(record);
    evaluations.set(record.id, {
      record, view, tier, score: rawFeatures.lexicalScore,
      passedGate: passedLexical, matchedTerms: rawFeatures.matchedTerms, missingGroups: rawFeatures.missingGroups,
    });
    if (!passedLexical) continue;

    const highConfidence = Boolean(rawFeatures.errorHit || rawFeatures.fullTriggerMatch);
    if (!view.available) {
      addExcluded(record.id, buildInvalidReasons(record, view));
      const target = redirectTargetById.get(record.id);
      if (target) pendingRedirects.push({ fromRecord: record, target, lexicalScore: rawFeatures.lexicalScore, highConfidence, matchedTerms: rawFeatures.matchedTerms });
      continue;
    }
    if (!allowProbationStatic && tier === "L1_probation_static") {
      addExcluded(record.id, ["probation_static_only"]);
      continue;
    }
    candidateMatches.set(record.id, { ...view, matchedTerms: rawFeatures.matchedTerms, tier, score: 100 + rawFeatures.lexicalScore });
    if (highConfidence) highConfidenceLexicalCount += 1;
  }

  for (const redirect of pendingRedirects) {
    const existing = candidateMatches.get(redirect.target.id);
    if (existing) {
      existing.redirectedFrom ??= redirect.fromRecord.id;
      existing.score = Math.max(existing.score, 100 + redirect.lexicalScore);
      continue;
    }
    const { view: targetView, tier: targetTier } = await inspectCached(redirect.target);
    if (!targetView.available) continue;
    if (!allowProbationStatic && targetTier === "L1_probation_static") {
      addExcluded(redirect.target.id, ["probation_static_only"]);
      continue;
    }
    candidateMatches.set(redirect.target.id, {
      ...targetView, matchedTerms: redirect.matchedTerms, tier: targetTier,
      redirectedFrom: redirect.fromRecord.id, score: 100 + redirect.lexicalScore,
    });
    if (redirect.highConfidence) highConfidenceLexicalCount += 1;
  }

  const finalizeMatches = () =>
    [...candidateMatches.values()]
      .sort((a, b) => b.score - a.score || b.matchedTerms.length - a.matchedTerms.length || a.record.id.localeCompare(b.record.id))
      .slice(0, limit)
      .map(({ score: _score, ...match }) => (void _score, match));

  const fastPathSaturated = highConfidenceLexicalCount >= limit;
  const allowSemanticChannel =
    searchMode === "prompt_submit"
      ? qu.isDiagnosticIntent && (qu.hasDiagnosticSignal || candidateMatches.size > 0)
      : true;
  if (fastPathSaturated || !semanticEnabled || !resolveSemantic || !qu.rawQuery || !allowSemanticChannel) {
    return { matches: finalizeMatches(), excluded, evaluations };
  }

  const semantic = await resolveSemantic(qu.expandedQuery);
  if (!semantic) return { matches: finalizeMatches(), excluded, evaluations };

  const resolveEligibleTarget = (sourceId: string): { target: ExperienceRecord; fromRetired?: ExperienceRecord } | null => {
    const source = byId.get(sourceId);
    if (!source) return null;
    if (recordMeta.get(sourceId)?.fastEligible) return { target: source };
    const redirectTarget = redirectTargetById.get(sourceId);
    if (!redirectTarget) return null;
    const targetMeta = recordMeta.get(redirectTarget.id);
    if (!targetMeta?.fastEligible) {
      if (!allowProbationStatic && targetMeta?.fastStateOk && targetMeta.tier === "L1_probation_static") {
        addExcluded(redirectTarget.id, ["probation_static_only"]);
      }
      return null;
    }
    return { target: redirectTarget, fromRetired: source };
  };

  const bm25ValidTop20: string[] = [];
  const bm25Seen = new Set<string>();
  const effectiveExpBm25 = new Map<string, number>();
  const redirectSourceByTarget = new Map<string, ExperienceRecord>();
  const sortedExpBm25 = [...expBm25ById.entries()].filter(([, s]) => s > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [sourceId, bm25Score] of sortedExpBm25) {
    const resolved = resolveEligibleTarget(sourceId);
    if (!resolved) continue;
    const tid = resolved.target.id;
    if (bm25Score > (effectiveExpBm25.get(tid) ?? 0)) effectiveExpBm25.set(tid, bm25Score);
    if (resolved.fromRetired && !redirectSourceByTarget.has(tid)) redirectSourceByTarget.set(tid, resolved.fromRetired);
    if (!bm25Seen.has(tid)) {
      bm25Seen.add(tid);
      bm25ValidTop20.push(tid);
      if (bm25ValidTop20.length >= CHANNEL_TOP_K) break;
    }
  }

  const rawCosines: Array<{ sourceId: string; cosine: number }> = [];
  for (let row = 0; row < semantic.scopeMatrix.ids.length; row++) {
    const sourceId = semantic.scopeMatrix.ids[row]!;
    if (!recordMeta.get(sourceId)?.fastEligible && !redirectTargetById.has(sourceId)) continue;
    rawCosines.push({ sourceId, cosine: scoreCosineSimilarity(semantic.scopeMatrix, semantic.queryVector, sourceId) });
  }
  rawCosines.sort((a, b) => b.cosine - a.cosine || a.sourceId.localeCompare(b.sourceId));

  const embValidTop20: string[] = [];
  const embSeen = new Set<string>();
  const effectiveCosine = new Map<string, number>();
  for (const item of rawCosines) {
    const resolved = resolveEligibleTarget(item.sourceId);
    if (!resolved) continue;
    const tid = resolved.target.id;
    if (item.cosine > (effectiveCosine.get(tid) ?? -2)) effectiveCosine.set(tid, item.cosine);
    if (resolved.fromRetired && !redirectSourceByTarget.has(tid)) redirectSourceByTarget.set(tid, resolved.fromRetired);
    if (!embSeen.has(tid)) {
      embSeen.add(tid);
      embValidTop20.push(tid);
      if (embValidTop20.length >= CHANNEL_TOP_K) break;
    }
  }

  const rrfScores = new Map<string, number>();
  bm25ValidTop20.forEach((id, i) => rrfScores.set(id, (rrfScores.get(id) ?? 0) + 1 / (RRF_K + i + 1)));
  embValidTop20.forEach((id, i) => rrfScores.set(id, (rrfScores.get(id) ?? 0) + 1 / (RRF_K + i + 1)));
  const rrfTop10 = [...rrfScores.entries()]
    .sort((a, b) => b[1] - a[1] || (effectiveCosine.get(b[0]) ?? 0) - (effectiveCosine.get(a[0]) ?? 0) || a[0].localeCompare(b[0]))
    .slice(0, RRF_TOP_K)
    .map(([id]) => id);

  for (const targetId of rrfTop10) {
    if (candidateMatches.has(targetId)) continue;
    const targetRecord = byId.get(targetId);
    if (!targetRecord) continue;
    const targetMeta = recordMeta.get(targetId)!;

    const fromRetired = redirectSourceByTarget.get(targetId);
    const directCos = effectiveCosine.get(targetId) ?? scoreCosineSimilarity(semantic.scopeMatrix, semantic.queryVector, targetId);
    const retiredCos = fromRetired ? scoreCosineSimilarity(semantic.scopeMatrix, semantic.queryVector, fromRetired.id) : -1;
    const cosine = Math.max(directCos, retiredCos);

    const anchorNormQuery = qu.hasDiagnosticSignal ? normExpQuery : normRawQuery;
    const anchorTokens = qu.hasDiagnosticSignal ? expTokens : rawTokens;
    const anchorBm25ById = qu.hasDiagnosticSignal ? expBm25ById : rawBm25ById;
    let chosen = computeLexicalStructuralFeatures({
      normQueryText: anchorNormQuery, queryTokens: anchorTokens, totalQueryIdf: totalRawQueryIdf,
      bm25ById: anchorBm25ById, record: targetRecord, coreTokensById, docFreq, idf, rareDfCeiling, toolDfCeiling, priorBonus: targetMeta.priorBonus,
    });
    let usedRedirect = false;
    if (fromRetired) {
      const retFeat = computeLexicalStructuralFeatures({
        normQueryText: anchorNormQuery, queryTokens: anchorTokens, totalQueryIdf: totalRawQueryIdf,
        bm25ById: anchorBm25ById, record: fromRetired, coreTokensById, docFreq, idf, rareDfCeiling, toolDfCeiling, priorBonus: targetMeta.priorBonus,
      });
      if (retFeat.matchedGroupCount > chosen.matchedGroupCount || retFeat.independentSpecificCount > chosen.independentSpecificCount || retiredCos > directCos) {
        chosen = retFeat;
        usedRedirect = true;
      }
    }

    const bm25Norm = Math.min(1, Math.max(chosen.bm25, effectiveExpBm25.get(targetId) ?? 0) / 20);
    const groupRatio = chosen.matchedGroupCount / Math.max(1, chosen.totalGroups);
    const calibratedScore = 0.65 * cosine + 0.15 * bm25Norm + 0.12 * groupRatio + 0.08 * chosen.idfCoverage + clamp(targetMeta.priorBonus / 50, -0.04, 0.04);

    const passedSemanticGate =
      searchMode === "prompt_submit"
        ? (chosen.independentSpecificCount >= 1 || chosen.matchedGroupCount >= 1) && cosine >= 0.57 && calibratedScore >= 0.552
        : searchMode === "tool_failure"
          ? chosen.toolSpecificCount >= 2 && cosine >= 0.62 && calibratedScore >= 0.592
          : chosen.independentSpecificCount >= 1 && calibratedScore >= 0.525;

    if (!passedSemanticGate && !inspectAll) continue;
    const targetInspected = await inspectCached(targetRecord);
    const matchedTerms = chosen.matchedTerms.length > 0 ? chosen.matchedTerms : ["semantic_similarity"];
    const prevEval = evaluations.get(targetId);
    if (!prevEval || (!prevEval.passedGate && passedSemanticGate)) {
      evaluations.set(targetId, {
        record: targetRecord, view: targetInspected.view, tier: targetInspected.tier,
        score: calibratedScore, passedGate: passedSemanticGate, matchedTerms,
        missingGroups: chosen.missingGroups, ...(usedRedirect && fromRetired ? { redirectedFrom: fromRetired.id } : {}),
      });
    }
    if (!passedSemanticGate) continue;
    if (!targetInspected.availableForMode) {
      if (!targetInspected.view.available) addExcluded(targetId, buildInvalidReasons(targetRecord, targetInspected.view));
      continue;
    }
    if (usedRedirect && fromRetired) {
      addExcluded(fromRetired.id, buildInvalidReasons(fromRetired, (await inspectCached(fromRetired)).view));
    }
    candidateMatches.set(targetId, {
      ...targetInspected.view, matchedTerms, tier: targetInspected.tier,
      ...(usedRedirect && fromRetired ? { redirectedFrom: fromRetired.id } : {}), score: calibratedScore,
    });
  }

  return { matches: finalizeMatches(), excluded, evaluations };
}

export function buildRecordDiagnostics(params: {
  records: readonly ExperienceRecord[];
  lookups: ReadonlyArray<{ matches: Array<{ id: string; revision: string }> }>;
  feedback: readonly ExperienceFeedback[];
  evaluations: ReadonlyMap<string, HybridCandidateEvaluation>;
  returnedIds: ReadonlySet<string>;
  hasQuery: boolean;
}): ExperienceDiagnostics["records"] {
  const { records, lookups, feedback, evaluations, returnedIds, hasQuery } = params;
  return records.map((record) => {
    const evalItem = evaluations.get(record.id)!;
    const receipts = feedback.filter((receipt) => receipt.id === record.id);
    const outcome = !evalItem.passedGate
      ? ("trigger_mismatch" as const)
      : !evalItem.view.available
        ? ("excluded" as const)
        : returnedIds.has(record.id)
          ? ("returned" as const)
          : ("ranked_out" as const);
    return {
      id: record.id, revision: record.revision, title: record.title,
      available: evalItem.view.available, invalidReasons: evalItem.view.invalidReasons, tier: evalItem.tier,
      returned: lookups.filter((lookup) => lookup.matches.some((match) => match.id === record.id)).length,
      used: receipts.filter((receipt) => receipt.decision === "used").length,
      dismissed: receipts.filter((receipt) => receipt.decision === "dismissed").length,
      ...(hasQuery ? { queryMatch: { matchedTerms: evalItem.matchedTerms, missingGroups: evalItem.missingGroups, outcome } } : {}),
    };
  });
}
