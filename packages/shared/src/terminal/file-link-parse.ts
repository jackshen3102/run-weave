import { isSupportedTerminalFileLinkPath } from "./preview-core";

/** A file reference, before resolution on the terminal's backend. */
export interface TerminalFileReference {
  path: string;
  line?: number;
  column?: number;
  context?: TerminalFileLinkContext;
}

/** Snapshot at click time, clipped to the source pane. Lines are oldest first. */
export interface TerminalFileLinkContext {
  linePrefix: string;
  precedingLines: string[];
}

export interface TerminalFileLinkRequest extends TerminalFileReference {
  terminalSessionId: string;
  panelId?: string;
}

/**
 * `direct`: the requested path (or a normalized variant); `wrapped`: rebuilt from
 * preceding rows; `project-fallback`: a project file matched by name. Clients must
 * confirm every `project-fallback` candidate, even a single one.
 */
export type TerminalFileLinkMatchKind = "direct" | "wrapped" | "project-fallback";

export interface TerminalFileLinkCandidate {
  path: string;
  absolutePath: string;
  base: "project" | "filesystem";
  matchKind?: TerminalFileLinkMatchKind;
}

export interface TerminalFileLinkResponse {
  candidates: TerminalFileLinkCandidate[];
}

/** Structured `code` values of resolve-link failures. Clients map only these. */
export const TERMINAL_FILE_LINK_ERROR_CODES = [
  "terminal_preview_project_context_unavailable",
  "terminal_preview_project_not_found",
  "terminal_file_link_session_not_in_project",
  "terminal_file_link_panel_context_stale",
  "terminal_file_link_panel_not_found",
  "terminal_file_link_outside_project",
  "terminal_file_link_not_found",
  "terminal_file_link_fallback_index_timeout",
  "terminal_file_link_invalid_path",
  "terminal_file_link_unsupported_format",
] as const;

export type TerminalFileLinkErrorCode =
  (typeof TERMINAL_FILE_LINK_ERROR_CODES)[number];

export interface TerminalFileLinkErrorDetails {
  requestedPath: string;
  /** At most five attempted paths; the home directory is shown as `~`. */
  triedPaths: string[];
  fallbackTimedOut?: boolean;
}

/** Display rows a client sends above the clicked reference. */
export const TERMINAL_FILE_LINK_CONTEXT_LINES = 6;

/**
 * Clients should auto-open only a single non-fallback candidate from an
 * unambiguous reference (never when a hard-wrapped extension split also queried
 * an alternate unjoined path).
 */
export function shouldAutoOpenTerminalFileLink(
  candidates: TerminalFileLinkCandidate[],
  options?: { ambiguous?: boolean },
): boolean {
  if (options?.ambiguous) return false;
  return (
    candidates.length === 1 &&
    candidates[0]?.matchKind !== "project-fallback"
  );
}

const FULLWIDTH_PUNCTUATION = /[，。；：！？、（）【】《》「」『』]/gu;
/** Sentence punctuation, or the dash of a line range broken before its end (`:401-`). */
export const TRAILING_FILE_LINK_PUNCTUATION = /(?:[.!?:]+|(?<=\d)[-–])$/;
const OTHER_URI = /^[a-z][a-z\d+.-]*:\/\//i;
export const FILE_LINK_URI_PREFIX = /^file:\/\//i;
/** `:12`, `:12:5`, `:12-34`, `:12–34`, `:12/34`, `#L12`, `#L12C5`, `#L12-L34`. */
const LINE_SUFFIX = String.raw`(?::\d+(?::\d+|[-–]\d+|\/\d+)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)`;
// Quotes preserve spaces; unquoted paths end at whitespace, common log delimiters,
// shell pipes and Chinese list/sentence punctuation (never part of real paths).
const TOKEN = new RegExp(
  `"[^"\\r\\n]+"${LINE_SUFFIX}?|'[^'\\r\\n]+'${LINE_SUFFIX}?|\`[^\`\\r\\n]+\`${LINE_SUFFIX}?|[^\\s<>"'\`()[\\]{},;|，。；：！？、]+`,
  "gu",
);

/** Decode Git C-style octal-escaped UTF-8 bytes inside a double-quoted path (core.quotePath=true). */
export function unescapeGitQuotedPath(raw: string): string {
  if (!/\\[0-7]{3}/.test(raw)) return raw;
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === "\\" && i + 1 < raw.length) {
      const oct = /^[0-7]{3}/.exec(raw.slice(i + 1));
      if (oct) {
        const value = Number.parseInt(oct[0], 8);
        if (value > 255) return raw;
        bytes.push(value);
        i += 3;
        continue;
      }
      const next = raw[i + 1]!;
      const escaped: Record<string, number> = { '"': 34, "\\": 92, t: 9, n: 10, r: 13 };
      if (next in escaped) {
        bytes.push(escaped[next]!);
        i += 1;
        continue;
      }
    }
    const cp = raw.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    for (const byte of encoder.encode(ch)) bytes.push(byte);
    if (cp > 0xffff) i += 1;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return raw;
  }
}

/** Parse a reference to a common previewable format, including explicit file:// links. */
export function parseTerminalFileReference(
  text: string,
): TerminalFileReference | null {
  let path = text.trim();
  if (!path || Array.from(path).some((character) => character.charCodeAt(0) < 32)) return null;
  if (FILE_LINK_URI_PREFIX.test(path)) {
    try {
      const url = new URL(path);
      // Resolve only on the connected backend; never follow a different file host.
      if (url.hostname && url.hostname !== "localhost") return null;
      path = decodeURIComponent(url.pathname);
      // Keep the start of a #Lstart-Lend range.
      const position = /^#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/.exec(url.hash);
      if (position) path += `:${position[1]}:${position[2] ?? 1}`;
    } catch {
      return null;
    }
  } else if (
    /^[a-z][a-z\d+.-]*:/i.test(path) &&
    !/^[A-Za-z]:[\\/]/.test(path)
  ) {
    // A trailing line number/range is not a URI scheme (e.g. Home.swift:130/157).
    if (!/:\d+(?::\d+|[-–]\d+|\/\d+)?$/.test(path)) return null;
  }
  const wasDoubleQuoted = path.length >= 2 && path.startsWith('"') && path.endsWith('"');
  if (/^["'`]/.test(path) && path.length >= 2 && path.at(-1) === path[0]) {
    path = path.slice(1, -1);
    if (wasDoubleQuoted) path = unescapeGitQuotedPath(path);
  }
  let line: number | undefined;
  let column: number | undefined;
  const position =
    /#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/.exec(path) ??
    /:(\d+)(?::(\d+)|[-–]\d+|\/\d+)?$/.exec(path);
  if (position) {
    line = Number(position[1]);
    column = Number(position[2] ?? 1);
    if (
      !Number.isSafeInteger(line) ||
      !Number.isSafeInteger(column) ||
      line < 1 ||
      column < 1
    )
      return null;
    path = path.slice(0, position.index);
  } else {
    // A Markdown heading anchor opens the document without a line.
    const anchor = /#[^#\\/\s]+$/u.exec(path);
    if (anchor && /\.mdx?$/i.test(path.slice(0, anchor.index)))
      path = path.slice(0, anchor.index);
  }
  if (path.length >= 2 && path.startsWith('"') && path.endsWith('"')) {
    path = unescapeGitQuotedPath(path.slice(1, -1));
  } else {
    path = path.replace(/^["'`]|["'`]$/g, "");
  }
  if (
    !path ||
    /[*?]/.test(path) ||
    (path.startsWith("~") && !path.startsWith("~/")) ||
    !isSupportedTerminalFileLinkPath(path)
  )
    return null;
  return line === undefined ? { path } : { path, line, column };
}

interface RecoveredToken {
  offset: number;
  text: string;
}

function stripEmphasis(text: string): RecoveredToken | null {
  let offset = 0;
  let value = text;
  let open = "";
  if (value.startsWith("**") || value.startsWith("__")) {
    open = value.slice(0, 2);
    value = value.slice(2);
    offset = 2;
  }
  value = value.replace(TRAILING_FILE_LINK_PUNCTUATION, "");
  let close = "";
  if (value.endsWith("**") || value.endsWith("__")) {
    close = value.slice(-2);
    value = value.slice(0, -2);
  }
  value = value.replace(TRAILING_FILE_LINK_PUNCTUATION, "");
  // Unpaired `**/AGENTS.md` is a glob, while paired `**/abs/path.md**` is an emphasized path.
  const paired = open.length > 0 && open === close;
  if (value === text || !value || (value.startsWith("/") && !paired)) return null;
  return { offset, text: value };
}

/** Drop prose glued before the path start, never Chinese inside path segments. */
function stripLeadingProse(token: RecoveredToken): RecoveredToken {
  const cut = leadingCut(token.text);
  return cut && parseTerminalFileReference(cut.text) ? shiftToken(token, cut)! : token;
}

/**
 * Recover the previewable part of one raw token: trailing sentence punctuation,
 * Chinese prose before or after the path, and Markdown emphasis. Quoted paths and
 * URIs are kept literal.
 */
export function recoverTerminalFileToken(token: string): RecoveredToken | null {
  const raw = token.replace(TRAILING_FILE_LINK_PUNCTUATION, "");
  if (OTHER_URI.test(raw) && !FILE_LINK_URI_PREFIX.test(raw)) return null;
  const literal = /^["'`]/.test(raw) || OTHER_URI.test(raw);
  const attempts = [raw];
  // grep/rg output: `path:12:content`, `path:12:5:content`, or `path:12:2026-text`.
  const grep = literal ? null : /^(.+?:\d+(?::\d+(?=:))?):/.exec(raw);
  if (grep?.[1]) attempts.push(grep[1]);
  if (!literal) {
    // Try the longest prefix first so punctuation within a filename is preserved.
    for (const boundary of [...raw.matchAll(FULLWIDTH_PUNCTUATION)].reverse()) {
      attempts.push(raw.slice(0, boundary.index).replace(TRAILING_FILE_LINK_PUNCTUATION, ""));
    }
  }
  for (const attempt of attempts) {
    if (literal) {
      if (parseTerminalFileReference(attempt)) return { offset: 0, text: attempt };
      continue;
    }
    const bases: Array<RecoveredToken | null> = [{ offset: 0, text: attempt }, leadingCut(attempt)];
    for (const base of bases) {
      if (!base) continue;
      for (const variant of [base, shiftToken(base, stripEmphasis(base.text))]) {
        if (!variant?.text || !parseTerminalFileReference(variant.text)) continue;
        return stripLeadingProse(variant);
      }
    }
  }
  return null;
}

function shiftToken(base: RecoveredToken, inner: RecoveredToken | null): RecoveredToken | null {
  return inner ? { offset: base.offset + inner.offset, text: inner.text } : null;
}

/** Text after the last Chinese punctuation before the first path separator. */
function leadingCut(text: string): RecoveredToken | null {
  const slash = text.search(/[\\/]/);
  const lead = slash < 0 ? text : text.slice(0, slash);
  const boundary = [...lead.matchAll(FULLWIDTH_PUNCTUATION)].at(-1);
  if (boundary?.index === undefined) return null;
  const cut = boundary.index + boundary[0].length;
  return cut < text.length ? { offset: cut, text: text.slice(cut) } : null;
}

/**
 * Leading `rg -nH` / `grep -nH` result whose path contains characters that `TOKEN`
 * splits on (spaces, `()`, `[]`, `{}`, `,`, `;`, `'`), e.g.
 * `archive (2025) docs/notes.md:1:release notes`.
 */
const GREP_SPECIAL_PATH =
  /^(\s*(?:[│┃▎▏▌▐>]\s*)*(?:[-*•●└├]\s+)?)([^\s<>"'`|│┃，。；：！？、（）【】《》「」『』:•●└├*?-][^<>"`\r\n|│┃，。；：！？、（）【】《》「」『』:•●└├*?]*:\d+(?::\d+(?=:))?):/u;
const TOKEN_SPLIT_CHAR = /[\s()[\]{},;']/;

function hasBalancedBrackets(text: string): boolean {
  const stack: string[] = [];
  for (const ch of text) {
    if (ch === "(" || ch === "[" || ch === "{") {
      stack.push(ch === "(" ? ")" : ch === "[" ? "]" : "}");
    } else if (ch === ")" || ch === "]" || ch === "}") {
      if (stack.pop() !== ch) return false;
    }
  }
  return stack.length === 0;
}

function matchGrepSpecialPath(text: string): {
  start: number;
  end: number;
  text: string;
  alternateText?: string;
  scanFrom: number;
} | null {
  const match = GREP_SPECIAL_PATH.exec(text);
  if (!match?.[2]) return null;
  const candidate = match[2];
  if (!TOKEN_SPLIT_CHAR.test(candidate) || !hasBalancedBrackets(candidate)) return null;
  const words = candidate.split(/\s+/);
  const chunks = candidate.split(/[\s()[\]{},;']+/).filter(Boolean);
  // Reject CLI invocations/flags (`rg -nH ...`), single-quoted shell args, URLs,
  // or lines that already contain an earlier standalone file reference.
  if (
    words
      .slice(0, -1)
      .some((word) => /^-[A-Za-z-]/.test(word) || word.startsWith("'") || word.includes("://")) ||
    chunks.slice(0, -1).some((chunk) => Boolean(recoverTerminalFileToken(chunk))) ||
    !parseTerminalFileReference(candidate)
  )
    return null;
  const start = match[1]!.length;
  const end = start + candidate.length;
  const tail = chunks.at(-1);
  const alternateText = tail && tail !== candidate && parseTerminalFileReference(tail) ? tail : undefined;
  return { start, end, text: candidate, alternateText, scanFrom: end + 1 };
}

export function findTerminalFileReferences(text: string): Array<{
  start: number;
  end: number;
  text: string;
  alternateText?: string;
}> {
  const results: Array<{ start: number; end: number; text: string; alternateText?: string }> = [];
  let scanOffset = 0;
  const grepSpecial = matchGrepSpecialPath(text);
  if (grepSpecial) {
    results.push({
      start: grepSpecial.start,
      end: grepSpecial.end,
      text: grepSpecial.text,
      ...(grepSpecial.alternateText ? { alternateText: grepSpecial.alternateText } : {}),
    });
    scanOffset = grepSpecial.scanFrom;
  }
  const rest = scanOffset > 0 ? text.slice(scanOffset) : text;
  // Quotes preserve spaces; unquoted paths end at whitespace or common log delimiters.
  for (const match of rest.matchAll(TOKEN)) {
    const token = match[0];
    const base = scanOffset + match.index;
    const found = recoverTerminalFileTokens(token);
    if (!found.length && /^["'`]/.test(token)) {
      // A quoted argument list (`rg 'a|b' src/a.py src/b.py`) can still name files.
      const close = token.lastIndexOf(token[0]!);
      for (const inner of findTerminalFileReferences(token.slice(1, close > 0 ? close : undefined))) {
        results.push({
          start: base + 1 + inner.start,
          end: base + 1 + inner.end,
          text: inner.text,
          ...(inner.alternateText ? { alternateText: inner.alternateText } : {}),
        });
      }
      continue;
    }
    for (const recovered of found) {
      const start = base + recovered.offset;
      results.push({ start, end: start + recovered.text.length, text: recovered.text });
    }
  }
  return results;
}

/** Every reference in one token, e.g. both files of `a.ts:1-2（b.ts）`. */
function recoverTerminalFileTokens(token: string): RecoveredToken[] {
  const recovered = recoverTerminalFileToken(token);
  if (!recovered) return [];
  return recovered.offset > 0
    ? [...recoverTerminalFileTokens(token.slice(0, recovered.offset)), recovered]
    : [recovered];
}

/**
 * A row prefix that only renders TUI continuation (indentation, vertical box or
 * quote bars). List bullets (`-`, `*`, `•`) are content and never ignorable.
 */
export function isIgnorableTuiContinuationPrefix(prefix: string): boolean {
  return /^\s*(?:[│┃▎▏▌▐>]\s*)*$/u.test(prefix);
}
