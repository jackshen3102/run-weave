import type {
  ExperienceDiagnostics,
  ExperienceFeedback,
  ExperienceRecord,
  ExperienceSearchResult,
  ExperienceTier,
  ExperienceView,
} from "@runweave/shared/experience";
import { classifyExperienceTier, detectMemoryPoisoning } from "./anchors";
import type { ExperienceStore } from "./storage";

const CJK_STOPWORDS = new Set([
  "的是",
  "了的",
  "在的",
  "和的",
  "有的",
  "可以",
  "需要",
  "如果",
  "这个",
  "那个",
  "进行",
  "一个",
  "我们",
  "如何",
  "怎么",
  "什么",
  "问题",
  "修改",
  "一下",
  "帮我",
  "处理",
  "查看",
  "检查",
  "为什么",
]);

const ASCII_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "have",
  "has",
  "are",
  "was",
  "were",
  "into",
  "when",
  "what",
  "how",
  "why",
  "please",
  "help",
  "update",
  "change",
  "check",
  "make",
  "use",
  "using",
  "used",
  "true",
  "false",
  "null",
  "undefined",
]);

export function matchesTerm(query: string, term: string): boolean {
  const haystack = query.normalize("NFKC").toLowerCase();
  const needle = term.normalize("NFKC").toLowerCase().trim();
  if (!needle) return false;
  if (/^[a-z0-9 _.-]+$/u.test(needle)) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "u").test(
      haystack,
    );
  }
  return haystack.includes(needle);
}

export function extractSearchTokens(text: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const clean = raw.replace(/[^a-z0-9_\p{Script=Han}]/gu, "");
    if (clean.length < 2) return;
    if (ASCII_STOPWORDS.has(clean) || CJK_STOPWORDS.has(clean)) return;
    if (!seen.has(clean)) {
      seen.add(clean);
      tokens.push(clean);
    }
  };

  for (const camelPart of text.match(/[A-Za-z][a-z0-9]+|[A-Z]{2,}(?=[A-Z][a-z]|\b)/gu) ?? []) {
    const lower = camelPart.toLowerCase();
    if (lower.length >= 3) push(lower);
  }

  const normalized = text.normalize("NFKC").toLowerCase();
  for (const segment of normalized.split(/(\p{Script=Han}+)/u)) {
    if (!segment) continue;
    if (/^\p{Script=Han}+$/u.test(segment)) {
      const chars = [...segment];
      if (chars.length === 2) {
        push(segment);
      } else if (chars.length > 2) {
        for (let i = 0; i < chars.length - 1; i++) {
          push(chars[i]! + chars[i + 1]!);
        }
      }
    } else {
      for (const word of segment.match(/[a-z0-9_.-]+/gu) ?? []) {
        const whole = word.replace(/[.-]+/gu, "_").replace(/^_+|_+$/gu, "");
        if (whole.length >= 2) push(whole);
        for (const sub of word.split(/[_.-]+/u)) {
          if (sub.length >= 2) push(sub);
        }
      }
    }
  }
  return tokens;
}

export function recordToFtsRow(record: ExperienceRecord) {
  const titleTok = extractSearchTokens(record.title).join(" ");
  const triggersTok = extractSearchTokens(
    [...record.triggers.flat(), ...(record.errorPatterns ?? [])].join("\n"),
  ).join(" ");
  const bodyTok = extractSearchTokens(
    [
      record.applicability,
      ...record.avoid,
      ...record.actions,
      ...record.verification,
    ].join("\n"),
  ).join(" ");
  const pathsTok = extractSearchTokens(
    [
      ...(record.codePaths ?? []),
      ...(record.anchors?.paths ?? []),
      ...(record.anchors?.symbols ?? []),
      ...(record.anchors?.errorPhrases ?? []),
    ].join("\n"),
  ).join(" ");
  return {
    id: record.id,
    revision: record.revision,
    titleTok,
    triggersTok,
    bodyTok,
    pathsTok,
  };
}

export function syncExperienceFtsIndex(
  store: ExperienceStore,
  records: readonly ExperienceRecord[],
): void {
  if (store.readOnly || !store.ensureFtsTable()) return;
  const indexed = store.listFtsRevisions();
  const currentIds = new Set(records.map((r) => r.id));
  for (const indexedId of indexed.keys()) {
    if (!currentIds.has(indexedId)) {
      store.deleteFtsRow(indexedId);
    }
  }
  for (const record of records) {
    if (indexed.get(record.id) !== record.revision) {
      store.upsertFtsRow(recordToFtsRow(record));
    }
  }
}

function buildFtsOrMatchExpression(tokens: readonly string[]): string {
  return tokens
    .slice(0, 32)
    .map((tok) => `"${tok.replaceAll('"', '""')}"`)
    .join(" OR ");
}

function matchesErrorPattern(
  query: string,
  record: ExperienceRecord,
): string | null {
  const haystack = query.normalize("NFKC").toLowerCase();
  for (const pattern of [
    ...(record.errorPatterns ?? []),
    ...(record.anchors?.errorPhrases ?? []),
  ]) {
    const trimmed = pattern.trim();
    if (trimmed.length < 4) continue;
    if (matchesTerm(haystack, trimmed)) return trimmed;
  }
  return null;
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

export interface ExperienceCorpusIndex {
  coreTokensById: Map<string, Set<string>>;
  docFreq: Map<string, number>;
}

export function buildExperienceCorpusIndex(
  records: readonly ExperienceRecord[],
): ExperienceCorpusIndex {
  const coreTokensById = new Map<string, Set<string>>();
  const docFreq = new Map<string, number>();
  for (const record of records) {
    const core = new Set(
      extractSearchTokens(
        [
          record.title,
          ...record.triggers.flat(),
          ...(record.errorPatterns ?? []),
          ...(record.codePaths ?? []),
          ...(record.anchors?.paths ?? []),
          ...(record.anchors?.symbols ?? []),
        ].join("\n"),
      ),
    );
    coreTokensById.set(record.id, core);
    for (const tok of core) {
      docFreq.set(tok, (docFreq.get(tok) ?? 0) + 1);
    }
  }
  return { coreTokensById, docFreq };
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

export async function evaluateHybridSearch(params: {
  query: string;
  records: readonly ExperienceRecord[];
  feedback: readonly ExperienceFeedback[];
  revisionCounts: ReadonlyMap<string, number>;
  store?: ExperienceStore;
  inspect: (record: ExperienceRecord) => Promise<ExperienceView>;
  allowProbationStatic?: boolean;
  limit?: number;
  inspectAll?: boolean;
  corpusIndex?: ExperienceCorpusIndex;
}): Promise<{
  matches: ExperienceSearchResult["matches"];
  excluded: ExperienceSearchResult["excluded"];
  evaluations: Map<string, HybridCandidateEvaluation>;
}> {
  const {
    query,
    records,
    feedback,
    revisionCounts,
    store,
    inspect,
    allowProbationStatic = true,
    limit = 3,
    inspectAll = false,
    corpusIndex,
  } = params;

  const byId = new Map(records.map((r) => [r.id, r]));
  const queryTokens = extractSearchTokens(query);
  const queryTokenSet = new Set(queryTokens);

  // Build or reuse corpus DF over core tokens (title + triggers + errorPatterns + codePaths/anchors)
  const { coreTokensById, docFreq } =
    corpusIndex ?? buildExperienceCorpusIndex(records);

  const effectiveDocs = Math.max(20, records.length);
  const idf = (tok: string) =>
    Math.log(1 + (effectiveDocs + 1) / ((docFreq.get(tok) ?? 0) + 1));
  const totalQueryIdf =
    queryTokens.reduce((sum, tok) => sum + idf(tok), 0) || 1;
  const rareDfCeiling = Math.max(3, Math.ceil(0.09 * effectiveDocs));

  const bm25ById = new Map<string, number>();
  if (store && queryTokens.length > 0) {
    syncExperienceFtsIndex(store, records);
    const ftsRows = store.queryFts(buildFtsOrMatchExpression(queryTokens), 32);
    for (const row of ftsRows) {
      // SQLite FTS5 bm25() is negative; negate for positive relevance.
      bm25ById.set(row.id, Math.max(0, -row.bm25Score));
    }
  }
  if (queryTokens.length > 0 && records.length < 12) {
    // SQLite FTS5 clamps log((N - df + 0.5)/(df + 0.5)) to ~0 when N is tiny (df >= N/2).
    // Supplement small repositories with smoothed IDF lexical score.
    for (const record of records) {
      const core = coreTokensById.get(record.id) ?? new Set<string>();
      let smoothed = 0;
      for (const tok of queryTokenSet) {
        if (core.has(tok)) smoothed += 2.2 * idf(tok);
      }
      if (smoothed > (bm25ById.get(record.id) ?? 0)) {
        bm25ById.set(record.id, smoothed);
      }
    }
  }

  const evaluations = new Map<string, HybridCandidateEvaluation>();
  const excluded: ExperienceSearchResult["excluded"] = [];
  const excludedIds = new Set<string>();
  const addExcluded = (id: string, reasons: string[]) => {
    if (excludedIds.has(id)) return;
    excludedIds.add(id);
    excluded.push({ id, reasons });
  };

  const pendingRedirects: Array<{
    fromRecord: ExperienceRecord;
    target: ExperienceRecord;
    score: number;
    matchedTerms: string[];
  }> = [];

  for (const record of records) {
    const groups = record.triggers.map((group) =>
      group.filter((term) => matchesTerm(query, term)),
    );
    const matchedGroupCount = groups.filter((g) => g.length > 0).length;
    const fullTriggerMatch =
      record.triggers.length > 0 && matchedGroupCount === record.triggers.length;
    const missingGroups = record.triggers.filter(
      (_, index) => !groups[index]?.length,
    );
    const errorHit = matchesErrorPattern(query, record);

    const core = coreTokensById.get(record.id) ?? new Set<string>();
    const matchedCoreTokens = queryTokens.filter((tok) => core.has(tok));
    const specificCoreTokens = matchedCoreTokens.filter(
      (tok) => (docFreq.get(tok) ?? 0) <= rareDfCeiling || tok.length >= 5,
    );
    const matchedIdfSum = matchedCoreTokens.reduce(
      (sum, tok) => sum + idf(tok),
      0,
    );
    const idfCoverage = matchedIdfSum / totalQueryIdf;

    const receipts = feedback.filter((f) => f.id === record.id);
    const usedSucceeded = receipts.filter(
      (f) => f.decision === "used" && f.result === "succeeded",
    ).length;
    const dismissedCount = receipts.filter(
      (f) => f.decision === "dismissed",
    ).length;
    const priorBonus =
      Math.min(3.0, usedSucceeded * 1.2) - Math.min(3.0, dismissedCount * 0.8);

    const bm25 = bm25ById.get(record.id) ?? 0;
    const score =
      bm25 +
      matchedGroupCount * 4.2 +
      (fullTriggerMatch ? 8.0 : 0) +
      (errorHit ? 12.0 : 0) +
      matchedIdfSum * 1.8 +
      priorBonus;

    // Symptom-Aware Precision Gate: prevents single common component words from false-firing.
    const passedGate = Boolean(
      errorHit ||
        fullTriggerMatch ||
        (matchedGroupCount >= 2 && score >= 13.6) ||
        (matchedGroupCount >= 1 &&
          specificCoreTokens.length >= 2 &&
          idfCoverage >= 0.28 &&
          score >= 14.5) ||
        (specificCoreTokens.length >= 3 &&
          idfCoverage >= 0.34 &&
          score >= 16.0),
    );

    const matchedTerms = [
      ...new Set([
        ...groups.flat(),
        ...(errorHit ? [errorHit] : []),
        ...specificCoreTokens.slice(0, 6),
      ]),
    ];

    if (!passedGate && !inspectAll) continue;

    const poisonReason = detectMemoryPoisoning(record);
    const baseView = await inspect(record);
    const view: ExperienceView = poisonReason
      ? {
          record,
          available: false,
          invalidReasons: [...baseView.invalidReasons, poisonReason],
        }
      : baseView;
    const tier = classifyExperienceTier(
      record,
      feedback,
      revisionCounts.get(record.id) ?? 1,
    );

    evaluations.set(record.id, {
      record,
      view,
      tier,
      score,
      passedGate,
      matchedTerms,
      missingGroups,
    });

    if (!passedGate) continue;

    if (!view.available) {
      const reasons = [
        ...view.invalidReasons,
        ...(record.supersededBy ? [`superseded_by:${record.supersededBy}`] : []),
        ...(record.revalidationReason
          ? [`revalidation_reason:${record.revalidationReason}`]
          : []),
      ];
      addExcluded(record.id, reasons);
      if (record.state === "retired" && record.supersededBy) {
        const target = resolveSupersedeTarget(record.id, byId);
        if (target) {
          pendingRedirects.push({
            fromRecord: record,
            target,
            score,
            matchedTerms,
          });
        }
      }
      continue;
    }

    if (!allowProbationStatic && tier === "L1_probation_static") {
      addExcluded(record.id, ["probation_static_only"]);
    }
  }

  const candidateMatches = new Map<
    string,
    ExperienceSearchResult["matches"][number] & { score: number }
  >();

  for (const evalItem of evaluations.values()) {
    if (!evalItem.passedGate || !evalItem.view.available) continue;
    if (!allowProbationStatic && evalItem.tier === "L1_probation_static") {
      continue;
    }
    candidateMatches.set(evalItem.record.id, {
      ...evalItem.view,
      matchedTerms: evalItem.matchedTerms,
      tier: evalItem.tier,
      score: evalItem.score,
    });
  }

  for (const redirect of pendingRedirects) {
    const existing = candidateMatches.get(redirect.target.id);
    if (existing) {
      if (!existing.redirectedFrom) {
        existing.redirectedFrom = redirect.fromRecord.id;
      }
      existing.score = Math.max(existing.score, redirect.score);
      continue;
    }
    const targetEval = evaluations.get(redirect.target.id);
    const targetView = targetEval?.view ?? (await inspect(redirect.target));
    const targetPoison = detectMemoryPoisoning(redirect.target);
    if (!targetView.available || targetPoison) continue;
    const targetTier =
      targetEval?.tier ??
      classifyExperienceTier(
        redirect.target,
        feedback,
        revisionCounts.get(redirect.target.id) ?? 1,
      );
    if (!allowProbationStatic && targetTier === "L1_probation_static") {
      addExcluded(redirect.target.id, ["probation_static_only"]);
      continue;
    }
    candidateMatches.set(redirect.target.id, {
      ...targetView,
      matchedTerms: redirect.matchedTerms,
      tier: targetTier,
      redirectedFrom: redirect.fromRecord.id,
      score: redirect.score,
    });
  }

  const sorted = [...candidateMatches.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.matchedTerms.length - a.matchedTerms.length ||
        a.record.id.localeCompare(b.record.id),
    )
    .slice(0, limit)
    .map(({ score: _score, ...match }) => {
      void _score;
      return match;
    });

  return {
    matches: sorted,
    excluded,
    evaluations,
  };
}

export function buildRecordDiagnostics(params: {
  records: readonly ExperienceRecord[];
  lookups: ReadonlyArray<{ matches: Array<{ id: string; revision: string }> }>;
  feedback: readonly ExperienceFeedback[];
  evaluations: ReadonlyMap<string, HybridCandidateEvaluation>;
  returnedIds: ReadonlySet<string>;
  hasQuery: boolean;
}): ExperienceDiagnostics["records"] {
  const { records, lookups, feedback, evaluations, returnedIds, hasQuery } =
    params;
  return records.map((record) => {
    const evalItem = evaluations.get(record.id)!;
    const receipts = feedback.filter((receipt) => receipt.id === record.id);
    return {
      id: record.id,
      revision: record.revision,
      title: record.title,
      available: evalItem.view.available,
      invalidReasons: evalItem.view.invalidReasons,
      tier: evalItem.tier,
      returned: lookups.filter((lookup) =>
        lookup.matches.some((match) => match.id === record.id),
      ).length,
      used: receipts.filter((receipt) => receipt.decision === "used").length,
      dismissed: receipts.filter((receipt) => receipt.decision === "dismissed")
        .length,
      ...(hasQuery
        ? {
            queryMatch: {
              matchedTerms: evalItem.matchedTerms,
              missingGroups: evalItem.missingGroups,
              outcome: !evalItem.passedGate
                ? ("trigger_mismatch" as const)
                : !evalItem.view.available
                  ? ("excluded" as const)
                  : returnedIds.has(record.id)
                    ? ("returned" as const)
                    : ("ranked_out" as const),
            },
          }
        : {}),
    };
  });
}
