import {
  TERMINAL_FILE_LINK_CONTEXT_LINES,
  unescapeGitQuotedPath,
} from "@runweave/shared/terminal/file-link";
import { isSupportedTerminalFileLinkPath } from "@runweave/shared/terminal-preview-core";

export type GitDiffHeaderKind = "old" | "new" | "diff-first" | "diff-second";

export interface GitDiffHeader {
  kind: GitDiffHeaderKind;
  firstArg?: string;
  pathPrefix?: string;
}

export interface DirectPathEntry {
  value: string;
  demoted: boolean;
}

const MAX_JOINED_PATH = 4096;
const INVALID_DIFF_PATH_PREFIX = /[|│┃<>`*?]|&&|\|\||:\/\//u;
const DIFF_GUTTER = /^\s*(?:[│┃▎▏▌▐>|/\\_*]\s*)*/u;
const DIFF_META_LINE =
  /^(?:deleted|new|old|index|similarity|dissimilarity|rename|copy|Binary|---|\+\+\+|@@)\b/u;

function hasDisallowedPrefixControl(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 && code !== 9;
  });
}

function tailAfterLastMatch(
  text: string,
  pattern: RegExp,
): { match: RegExpExecArray; rest: string } | null {
  let last: RegExpExecArray | null = null;
  for (const match of text.matchAll(pattern)) last = match;
  return last ? { match: last, rest: text.slice(last.index + last[0].length) } : null;
}

/** Extract the argument text after the last `diff --git ` header on a line (ignoring graph/box/gutter prefixes). */
function extractDiffGitArgs(text: string): string | null {
  const hit = tailAfterLastMatch(text, /(?:^|[\s│┃▎▏▌▐>|/\\:*)\]+-])diff\s+--git\s+/gu);
  return hit ? hit.rest : null;
}

/** Classify a git diff header (`--- `, `+++ `, `diff --git ...`), ignoring graph, box, quote, or gutter prefixes. */
export function gitDiffHeaderKind(
  prefix: string | undefined,
  precedingLines?: string[],
): GitDiffHeader | null {
  const rawPrefix = prefix ?? "";
  if (hasDisallowedPrefixControl(rawPrefix)) return null;
  if (rawPrefix) {
    const diffArgs = extractDiffGitArgs(rawPrefix);
    if (diffArgs !== null && !INVALID_DIFF_PATH_PREFIX.test(diffArgs)) {
      if (!diffArgs) return { kind: "diff-first" };
      const second = /^((?:"[^"]+"|\S+))\s+$/u.exec(diffArgs);
      if (second) return { kind: "diff-second", firstArg: second[1] };
      if (diffArgs.endsWith(" ") || /[)\]},;']$/.test(diffArgs)) {
        return { kind: "diff-first", pathPrefix: diffArgs };
      }
      return null;
    }
    const oldOrNew = tailAfterLastMatch(
      rawPrefix,
      /(?:^|[\s│┃▎▏▌▐>|/\\:*)\]])([+-]?)(---|\+\+\+)\s+/gu,
    );
    if (oldOrNew && !INVALID_DIFF_PATH_PREFIX.test(oldOrNew.rest)) {
      const rest = oldOrNew.rest;
      if (!rest || rest.endsWith(" ") || /[)\]},;']$/.test(rest)) {
        return {
          kind: oldOrNew.match[2] === "---" ? "old" : "new",
          ...(rest ? { pathPrefix: rest } : {}),
        };
      }
    }
  }
  // In tmux `capture-pane -p`, split panes, or hard-wrapped TUI boxes (`isWrapped = false`),
  // a narrow diff header can break onto the next row right before the second path (empty prefix),
  // after a `/` directory prefix, or mid-first-argument.
  if (precedingLines?.length) {
    const prefixBody = rawPrefix.replace(DIFF_GUTTER, "");
    const recent = precedingLines.slice(-TERMINAL_FILE_LINK_CONTEXT_LINES);
    const lastClean = recent.at(-1)!.replace(/\s*[│┃]\s*$/u, "").trimEnd();
    if (!prefixBody) {
      if (/(?:^|[\s│┃▎▏▌▐>|/\\:*)\]+-])diff\s+--git$/u.test(lastClean)) {
        return { kind: "diff-first" };
      }
      const lastOldNew = tailAfterLastMatch(
        lastClean,
        /(?:^|[\s│┃▎▏▌▐>|/\\:*)\]])([+-]?)(---|\+\+\+)\s+/gu,
      );
      if (
        lastOldNew &&
        lastOldNew.rest &&
        !INVALID_DIFF_PATH_PREFIX.test(lastOldNew.rest) &&
        !isSupportedTerminalFileLinkPath(lastOldNew.rest)
      ) {
        const rest = lastOldNew.rest;
        return {
          kind: lastOldNew.match[2] === "---" ? "old" : "new",
          pathPrefix: rest.endsWith("/") ? rest : `${rest} `,
        };
      }
      const lastDiffArgs = extractDiffGitArgs(lastClean);
      if (lastDiffArgs) {
        const splitSecond = /^(\S+)\s+(\S+\/)$/u.exec(lastDiffArgs);
        if (
          splitSecond &&
          !INVALID_DIFF_PATH_PREFIX.test(splitSecond[1]!) &&
          !INVALID_DIFF_PATH_PREFIX.test(splitSecond[2]!)
        ) {
          return { kind: "diff-second", firstArg: splitSecond[1], pathPrefix: splitSecond[2] };
        }
      }
    }
    const tailMatch = !prefixBody ? null : /^(\S+)\s+$/u.exec(prefixBody);
    const firstTail = tailMatch?.[1] ?? "";
    const wrappedTailSplit =
      !prefixBody ? /^(\S+)\s+(\S+\/)$/u.exec(lastClean.replace(DIFF_GUTTER, "")) : null;
    const walkStart = wrappedTailSplit ? recent.slice(0, -1) : recent;
    const seedTail = wrappedTailSplit ? wrappedTailSplit[1]! : firstTail;
    const secondPathPrefix = wrappedTailSplit ? wrappedTailSplit[2] : undefined;
    if (
      (!prefixBody || firstTail) &&
      !INVALID_DIFF_PATH_PREFIX.test(seedTail) &&
      (!secondPathPrefix || !INVALID_DIFF_PATH_PREFIX.test(secondPathPrefix))
    ) {
      const middle: string[] = [];
      for (const rawLine of walkStart.reverse()) {
        const cleaned = rawLine.replace(/\s*[│┃]\s*$/u, "").trimEnd();
        const prevArgs = extractDiffGitArgs(cleaned);
        if (prevArgs !== null) {
          if (prevArgs && !/\s/.test(prevArgs)) {
            const firstArg = prevArgs + middle.reverse().join("") + seedTail;
            if (!INVALID_DIFF_PATH_PREFIX.test(firstArg) && firstArg.length <= MAX_JOINED_PATH) {
              return {
                kind: "diff-second",
                firstArg,
                ...(secondPathPrefix ? { pathPrefix: secondPathPrefix } : {}),
              };
            }
          }
          break;
        }
        if (/(?:^|[\s│┃▎▏▌▐>|/\\:*)\]+-])diff\s+--git$/u.test(cleaned)) {
          const firstArg = middle.reverse().join("") + seedTail;
          if (firstArg && !INVALID_DIFF_PATH_PREFIX.test(firstArg) && firstArg.length <= MAX_JOINED_PATH) {
            return {
              kind: "diff-second",
              firstArg,
              ...(secondPathPrefix ? { pathPrefix: secondPathPrefix } : {}),
            };
          }
          break;
        }
        const chunk = cleaned.replace(DIFF_GUTTER, "");
        if (!chunk || /\s/.test(chunk) || DIFF_META_LINE.test(chunk)) break;
        middle.push(chunk);
      }
    }
  }
  return null;
}

function unquoteDiffPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return unescapeGitQuotedPath(trimmed.slice(1, -1));
  }
  return trimmed;
}

/** Find an explicit `rename from/to` or `copy from/to` header in `precedingLines` for the current diff hunk. */
function gitDiffRenameFromContext(
  header: GitDiffHeader,
  precedingLines: string[] | undefined,
): string | null {
  if (!precedingLines?.length || (header.kind !== "old" && header.kind !== "new")) return null;
  const pattern =
    header.kind === "old" ? /^(?:rename|copy)\s+from\s+(.+)$/u : /^(?:rename|copy)\s+to\s+(.+)$/u;
  for (const rawLine of precedingLines.slice(-TERMINAL_FILE_LINK_CONTEXT_LINES).reverse()) {
    const cleaned = rawLine.replace(/\s*[│┃]\s*$/u, "").trimEnd();
    if (extractDiffGitArgs(cleaned) !== null) break;
    const match = pattern.exec(cleaned.replace(DIFF_GUTTER, ""));
    if (match?.[1]) {
      const value = unquoteDiffPath(match[1]);
      if (value && value.length <= MAX_JOINED_PATH) return value;
    }
  }
  return null;
}

/** Find the closest `diff --git <left> <right>` pair matching `full` in `precedingLines`. */
function gitDiffPairFromContext(
  full: string,
  header: GitDiffHeader,
  precedingLines: string[] | undefined,
): { left: string; right: string } | null {
  if (header.kind === "diff-second" && header.firstArg) {
    return { left: unquoteDiffPath(header.firstArg), right: full };
  }
  if (!precedingLines?.length || header.kind === "diff-first") return null;
  const lines = precedingLines.slice(-TERMINAL_FILE_LINK_CONTEXT_LINES);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cleaned = lines[i]!.replace(/\s*[│┃]\s*$/u, "").trimEnd();
    const diffArgs = extractDiffGitArgs(cleaned);
    if (diffArgs === null) continue;
    let joined = diffArgs;
    for (let j = i + 1; j < lines.length; j += 1) {
      const nextClean = lines[j]!.replace(/\s*[│┃]\s*$/u, "").trimEnd();
      if (extractDiffGitArgs(nextClean) !== null) break;
      const chunk = nextClean.replace(DIFF_GUTTER, "");
      if (!chunk || DIFF_META_LINE.test(chunk) || joined.length + chunk.length > MAX_JOINED_PATH) {
        break;
      }
      joined += chunk;
    }
    const pair = /^(?:"([^"]+)"|(\S+))\s+(?:"([^"]+)"|(\S+))$/u.exec(joined);
    if (pair) {
      const left = pair[1] !== undefined ? unescapeGitQuotedPath(pair[1]) : pair[2]!;
      const right = pair[3] !== undefined ? unescapeGitQuotedPath(pair[3]) : pair[4]!;
      return (header.kind === "old" && left === full) || (header.kind === "new" && right === full)
        ? { left, right }
        : null;
    }
    const mid = (joined.length - 1) / 2;
    if (
      Number.isInteger(mid) &&
      joined[mid] === " " &&
      joined.slice(0, mid) === joined.slice(mid + 1)
    ) {
      const same = unquoteDiffPath(joined.slice(0, mid));
      return same === full ? { left: same, right: same } : null;
    }
    return null;
  }
  return null;
}

/** Longest shared trailing `/`-separated path segments between `left` and `right` when they differ. */
function commonTrailingPath(left: string, right: string): string | null {
  if (left === right) return null;
  const a = left.split("/");
  const b = right.split("/");
  const shared: string[] = [];
  while (a.length > 0 && b.length > 0 && a.at(-1) === b.at(-1)) {
    shared.push(a.pop()!);
    b.pop();
  }
  return shared.length > 0 && (a.length > 0 || b.length > 0) ? shared.reverse().join("/") : null;
}

/** Normalized spellings of the requested path itself, handling git diff prefixes. */
export function directFileLinkPaths(
  requested: string,
  header: GitDiffHeader | null,
  precedingLines: string[] | undefined,
): DirectPathEntry[] {
  const entries: DirectPathEntry[] = [];
  if (header) {
    // Diff headers can carry arbitrary prefixes (`a/`/`b/`, mnemonic `i/`/`w/`, `--src-prefix`, `--no-prefix`, `--relative`).
    // Every diff-header candidate stays unconfirmed so unrelated prefix directories never auto-open.
    const joinPrefix =
      header.pathPrefix &&
      !(requested.startsWith("/") && header.pathPrefix.endsWith(" ")) &&
      header.pathPrefix.length + requested.length <= MAX_JOINED_PATH;
    const full = (joinPrefix ? header.pathPrefix! : "") + requested;
    const renamed = gitDiffRenameFromContext(header, precedingLines);
    if (renamed && isSupportedTerminalFileLinkPath(renamed)) {
      entries.push({ value: renamed, demoted: true });
    }
    const pair = gitDiffPairFromContext(full, header, precedingLines);
    const common = pair ? commonTrailingPath(pair.left, pair.right) : null;
    if (common) {
      if (!full.startsWith("/")) {
        const parts = full.split("/");
        for (let i = 1; i < parts.length; i += 1) {
          const suffix = parts.slice(i).join("/");
          if (suffix === common) break;
          if (suffix && isSupportedTerminalFileLinkPath(suffix)) {
            entries.push({ value: suffix, demoted: true });
          }
        }
      }
      entries.push({ value: common, demoted: true }, { value: full, demoted: true });
    } else if (pair && pair.left === pair.right) {
      entries.push({ value: full, demoted: true });
    } else {
      if (!full.startsWith("/")) {
        const parts = full.split("/");
        for (let i = 1; i < parts.length; i += 1) {
          const suffix = parts.slice(i).join("/");
          if (suffix && isSupportedTerminalFileLinkPath(suffix)) {
            entries.push({ value: suffix, demoted: true });
          }
        }
      }
      entries.push({ value: full, demoted: true });
      if (full !== requested) entries.push({ value: requested, demoted: true });
    }
  } else {
    entries.push({ value: requested, demoted: false });
    if (/^[ab]\/[^/]/.test(requested)) entries.push({ value: requested.slice(2), demoted: true });
  }
  if (requested.includes("\\_")) {
    for (const entry of [...entries]) {
      entries.push({ value: entry.value.replace(/\\_/g, "_"), demoted: entry.demoted });
    }
  }
  for (const entry of [...entries]) {
    const commit = /^[0-9a-f]{7,40}:(?=[^:\d])/i.exec(entry.value);
    if (commit) entries.push({ value: entry.value.slice(commit[0].length), demoted: entry.demoted });
  }
  const seen = new Set<string>();
  return entries.filter((entry) =>
    !seen.has(entry.value) ? (seen.add(entry.value), true) : false,
  );
}
