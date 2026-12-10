import type { ExperienceRecord } from "@runweave/shared/experience";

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

const GENERIC_POSIX_ERROR_CODES = new Set([
  "enoent",
  "eacces",
  "eperm",
  "etimedout",
  "econnrefused",
  "econnreset",
  "eaddrinuse",
  "ebusy",
  "eexist",
  "eisdir",
  "enotdir",
]);

const SPECIFIC_ANCHOR_ERROR_PHRASE_RE =
  /(?:[A-Z][A-Za-z]*(?:Error|Exception):\s*\S{3,}|\berror\s+TS\d+\b|^(?:ERR|SQLITE|HTTP)_[A-Z0-9_]{3,}$|^[A-Za-z0-9_]+_(?:failed|error|timeout|denied|unavailable|untrusted|incompatible|mismatch|invalid|blocked|busy|conflict|expired|rejected|unconfirmed)$)/iu;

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

export function isSpecificAnchorErrorPhrase(phrase: string): boolean {
  const trimmed = phrase.trim();
  if (trimmed.length < 5) return false;
  if (GENERIC_POSIX_ERROR_CODES.has(trimmed.toLowerCase())) return false;
  return SPECIFIC_ANCHOR_ERROR_PHRASE_RE.test(trimmed);
}

/**
 * Count independent concept tokens so overlapping CJK bigrams from a single 3-char word
 * (e.g. "模拟器" -> "模拟" + "拟器") do not double-count as 2 distinct specific matches.
 */
export function countIndependentSpecificTokens(tokens: readonly string[]): number {
  let count = 0;
  let prevCjkBigram: string | null = null;
  for (const tok of tokens) {
    if (/^\p{Script=Han}{2}$/u.test(tok)) {
      if (prevCjkBigram && prevCjkBigram[1] === tok[0]) {
        prevCjkBigram = tok;
        continue;
      }
      prevCjkBigram = tok;
      count += 1;
    } else {
      prevCjkBigram = null;
      count += 1;
    }
  }
  return count;
}

export function matchesErrorPattern(
  query: string,
  record: ExperienceRecord,
  matchedGroupCount: number,
): string | null {
  const haystack = query.normalize("NFKC").toLowerCase();
  for (const pattern of record.errorPatterns ?? []) {
    const trimmed = pattern.trim();
    if (trimmed.length < 4) continue;
    if (GENERIC_POSIX_ERROR_CODES.has(trimmed.toLowerCase()) && matchedGroupCount < 1) {
      continue;
    }
    if (matchesTerm(haystack, trimmed)) return trimmed;
  }
  for (const pattern of record.anchors?.errorPhrases ?? []) {
    const trimmed = pattern.trim();
    if (!isSpecificAnchorErrorPhrase(trimmed)) continue;
    if (matchesTerm(haystack, trimmed)) return trimmed;
  }
  return null;
}
