const DEFAULT_MAX_SEQ_LENGTH = 256;
const MAX_INPUT_CHARS_PER_WORD = 100;
const UNICODE_PUNCT_OR_SYMBOL_RE = /^[\p{P}\p{S}]$/u;
const UNICODE_CONTROL_RE = /^[\p{Cc}\p{Cf}]$/u;
const UNICODE_WHITESPACE_RE = /^\s$/u;

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2a6df) ||
    (cp >= 0x2a700 && cp <= 0x2b73f) ||
    (cp >= 0x2b740 && cp <= 0x2b81f) ||
    (cp >= 0x2b820 && cp <= 0x2ceaf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x2f800 && cp <= 0x2fa1f)
  );
}

function isBertPunctuation(ch: string, cp: number): boolean {
  if (
    (cp >= 33 && cp <= 47) ||
    (cp >= 58 && cp <= 64) ||
    (cp >= 91 && cp <= 96) ||
    (cp >= 123 && cp <= 126)
  ) {
    return true;
  }
  return UNICODE_PUNCT_OR_SYMBOL_RE.test(ch);
}

export interface EncodedWordPieceInput {
  inputIds: BigInt64Array;
  attentionMask: BigInt64Array;
  tokenTypeIds: BigInt64Array;
  seqLen: number;
}

/**
 * Pure TypeScript BERT WordPiece tokenizer compatible with BAAI/bge-small-zh-v1.5 `vocab.txt`.
 * Performs NFKC normalization, lowercasing, control-character cleanup, CJK character isolation,
 * punctuation splitting, and greedy longest-prefix `##` subword tokenization.
 */
export class WordPieceTokenizer {
  private readonly vocab: Map<string, number>;
  private readonly unkId: number;
  private readonly clsId: number;
  private readonly sepId: number;
  private readonly maxLength: number;

  private constructor(vocab: Map<string, number>, maxLength: number) {
    this.vocab = vocab;
    this.unkId = vocab.get("[UNK]") ?? 100;
    this.clsId = vocab.get("[CLS]") ?? 101;
    this.sepId = vocab.get("[SEP]") ?? 102;
    this.maxLength = Math.max(8, maxLength);
  }

  static fromVocabText(
    vocabText: string,
    maxLength = DEFAULT_MAX_SEQ_LENGTH,
  ): WordPieceTokenizer {
    const vocab = new Map<string, number>();
    const lines = vocabText.split(/\r?\n/u);
    for (let index = 0; index < lines.length; index++) {
      const token = lines[index]!;
      if (token.length === 0 && index === lines.length - 1) continue;
      if (!vocab.has(token)) {
        vocab.set(token, index);
      }
    }
    return new WordPieceTokenizer(vocab, maxLength);
  }

  encode(text: string, maxLengthOverride?: number): EncodedWordPieceInput {
    const basicTokens = this.basicTokenize(text);
    const effectiveMax =
      maxLengthOverride !== undefined
        ? Math.max(8, Math.min(this.maxLength, maxLengthOverride))
        : this.maxLength;
    const contentBudget = effectiveMax - 2;
    const tokenIds: number[] = [this.clsId];

    for (const token of basicTokens) {
      if (tokenIds.length - 1 >= contentBudget) break;
      const subIds = this.wordPieceTokenize(token);
      for (const subId of subIds) {
        if (tokenIds.length - 1 >= contentBudget) break;
        tokenIds.push(subId);
      }
    }
    tokenIds.push(this.sepId);

    const seqLen = tokenIds.length;
    const inputIds = new BigInt64Array(seqLen);
    const attentionMask = new BigInt64Array(seqLen);
    const tokenTypeIds = new BigInt64Array(seqLen);
    for (let i = 0; i < seqLen; i++) {
      inputIds[i] = BigInt(tokenIds[i]!);
      attentionMask[i] = 1n;
      tokenTypeIds[i] = 0n;
    }
    return { inputIds, attentionMask, tokenTypeIds, seqLen };
  }

  private basicTokenize(text: string): string[] {
    const normalized = text.normalize("NFKC").toLowerCase();
    const tokens: string[] = [];
    let current = "";
    const flush = () => {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    };

    for (const ch of normalized) {
      const cp = ch.codePointAt(0)!;
      if (cp === 0 || cp === 0xfffd) continue;
      if (ch === "\t" || ch === "\n" || ch === "\r" || UNICODE_WHITESPACE_RE.test(ch)) {
        flush();
        continue;
      }
      if (UNICODE_CONTROL_RE.test(ch)) {
        continue;
      }
      if (isCjkCodePoint(cp) || isBertPunctuation(ch, cp)) {
        flush();
        tokens.push(ch);
        continue;
      }
      current += ch;
    }
    flush();
    return tokens;
  }

  private wordPieceTokenize(token: string): number[] {
    const exactId = this.vocab.get(token);
    if (exactId !== undefined) return [exactId];

    const chars = [...token];
    if (chars.length > MAX_INPUT_CHARS_PER_WORD) {
      return [this.unkId];
    }

    const subIds: number[] = [];
    let start = 0;
    while (start < chars.length) {
      let end = chars.length;
      let matchedId: number | undefined;
      while (start < end) {
        const piece =
          start === 0
            ? chars.slice(start, end).join("")
            : `##${chars.slice(start, end).join("")}`;
        const candidateId = this.vocab.get(piece);
        if (candidateId !== undefined) {
          matchedId = candidateId;
          break;
        }
        end -= 1;
      }
      if (matchedId === undefined) {
        return [this.unkId];
      }
      subIds.push(matchedId);
      start = end;
    }
    return subIds;
  }
}
