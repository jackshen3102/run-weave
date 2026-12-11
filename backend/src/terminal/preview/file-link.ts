import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  isIgnorableTuiContinuationPrefix,
  TERMINAL_FILE_LINK_CONTEXT_LINES,
  type TerminalFileLinkCandidate,
  type TerminalFileLinkContext,
  type TerminalFileLinkErrorCode,
  type TerminalFileLinkErrorDetails,
  type TerminalFileLinkMatchKind,
  type TerminalFileLinkResponse,
} from "@runweave/shared/terminal/file-link";
import { isSupportedTerminalFileLinkPath } from "@runweave/shared/terminal-preview-core";
import { logger } from "../../logging/index";
import { directFileLinkPaths, gitDiffHeaderKind } from "./file-link-diff";
import { normalizePreviewFilePath, resolvePreviewPath, TerminalPreviewError } from "./paths";
import { collectCachedSearchCandidateFiles } from "./search-candidates";

const terminalPreviewLogger = logger.child({ component: "terminal-preview" });

const FALLBACK_INDEX_TIMEOUT_MS = 2000;
const MAX_FALLBACK_CANDIDATES = 20;
const MAX_TRIED_PATHS = 5;
const MAX_JOINED_PATH = 4096;

function fileLinkError(
  message: string,
  statusCode: number,
  code: TerminalFileLinkErrorCode,
  details: TerminalFileLinkErrorDetails,
): TerminalPreviewError {
  return new TerminalPreviewError(message, statusCode, code, details);
}

function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => character.charCodeAt(0) < 32);
}

/**
 * The trailing part of a row that begins an absolute or `~/` path containing spaces
 * or token delimiters, e.g. `~/Library/Application ` or `/proj/archive (2025)`.
 */
function trailingSpacePath(text: string): string | null {
  if (!text.endsWith(" ") && !/[)\]},;']$/.test(text)) return null;
  const match =
    /(?:^|[\s（(「『])((?:~\/|\/)[^\s<>"'`]*(?: [^\s<>"'`]+)*(?: |(?<=[)\]},;'])))$/u.exec(text);
  const value = match?.[1];
  return value && !value.includes("://") && !hasControlCharacter(value) ? value : null;
}

/** Whether `requested` carries an explicit path anchor that cannot continue `linePrefix`. */
function isAnchoredPathForPrefix(
  requested: string,
  prefix: string,
  precedingLines?: string[],
): boolean {
  if (/^(?:~[\\/]|[0-9a-f]{7,40}:(?=[^:\d]))/i.test(requested)) return true;
  if (gitDiffHeaderKind(prefix, precedingLines) !== null) return true;
  // An absolute path cannot follow a space-separated word, though `archive (2025)` + `/docs/guide.md` can.
  return requested.startsWith("/") && !/[)\]},;']$/.test(prefix);
}

/**
 * Candidate relative paths formed by prepending up to 8 trailing path chunks from
 * `text` before `requested` (e.g. `Project ` + `A/guide.md`, `client ` + `docs/guide.md`,
 * `archive (2025) ` + `docs/guide.md`, or `archive(2025)` + `docs/guide.md`).
 * Always stays unconfirmed (`project-fallback`).
 */
function relativePrefixPaths(text: string, requested: string): string[] {
  if (!text || hasControlCharacter(text)) return [];
  if (!text.endsWith(" ") && !/[)\]},;']$/.test(text)) return [];
  if (isAnchoredPathForPrefix(requested, text)) return [];
  // AGY/Codex tool-call markers (`● Read ...`, `• Ran ...`) never introduce an unquoted `ls` path.
  if (
    /^\s*(?:●\s+|•\s+(?:Ran|Read|Edited|Explored|Write|Wrote|Updated|Created|Deleted|Checked|Searched)\s+)/u.test(
      text,
    )
  )
    return [];
  // Strip only TUI box/quote bars and glyph bullets/trees, preserving literal folder names like `1. docs/` or `- old/`.
  const stripped = text.replace(
    /^\s*(?:[│┃▎▏▌▐>]\s*)*(?:(?:[•●└├]|[├└]──)\s+)?/u,
    "",
  );
  const tail =
    /([^<>"`\r\n|│┃，。；：！？、（）【】《》「」『』:•●└├*?]+)$/u.exec(stripped)?.[1];
  if (!tail || !tail.trim() || tail.includes("://")) return [];
  if (/^\s*(?:\+\+\+|---)\s+$/u.test(tail)) return [];
  const lastWord = tail.trimEnd().split(/\s+/).at(-1) ?? "";
  if (
    text.endsWith(" ") &&
    (lastWord.endsWith("/") || (lastWord.includes("/") && isSupportedTerminalFileLinkPath(lastWord)))
  )
    return [];
  const starts: number[] = [];
  for (const word of tail.matchAll(/[^\s]+/gu)) starts.push(word.index);
  const results: string[] = [];
  for (const index of starts.slice(-8)) {
    const candidate = tail.slice(index) + requested;
    if (
      candidate.length > MAX_JOINED_PATH ||
      candidate.startsWith("/") ||
      candidate.startsWith("~") ||
      /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(candidate)
    )
      continue;
    results.push(candidate);
  }
  return results;
}

/**
 * Whether `context.linePrefix` can continue into `requested` as a longer space- or
 * delimiter-containing path (e.g. `client docs/guide.md`, `/abs/client docs/guide.md`,
 * `archive(2025)docs/guide.md`). When true, `requested` itself must be demoted to
 * `project-fallback` so deleting the longer target never silently auto-opens a shorter sibling.
 */
function hasAmbiguousLinePrefix(
  requested: string,
  context: TerminalFileLinkContext | undefined,
): boolean {
  const prefix = context?.linePrefix;
  if (!prefix || isIgnorableTuiContinuationPrefix(prefix) || hasControlCharacter(prefix))
    return false;
  if (isAnchoredPathForPrefix(requested, prefix, context?.precedingLines)) return false;
  const spacePath = trailingSpacePath(prefix);
  if (spacePath) return !spacePath.endsWith("/ ");
  return relativePrefixPaths(prefix, requested).length > 0;
}

/** A `file://` fragment that the next row continues; only local URLs. */
function fileUrlPath(fragment: string): string | null {
  try {
    const url = new URL(fragment);
    if (url.hostname && url.hostname !== "localhost") return null;
    return decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
}

interface WrappedHypothesis {
  value: string;
  confirmedWrap: boolean;
}

/**
 * Rebuild a path whose tail was clicked from the clipped rows above it. Clients
 * only send context; every upward hypothesis is validated against the filesystem.
 * Cross-line joins without an explicit TUI continuation prefix + non-ignorable
 * line start, or targeting a bare filename, stay unconfirmed (`project-fallback`)
 * so deleted standalone list entries (`ls -1dFr`) never auto-open another file.
 */
function wrappedFileLinkPaths(
  requested: string,
  context: TerminalFileLinkContext | undefined,
  isBareFilename: boolean,
): WrappedHypothesis[] {
  if (!context) return [];
  const hypotheses: WrappedHypothesis[] = [];
  if (gitDiffHeaderKind(context.linePrefix, context.precedingLines) !== null) return hypotheses;
  // Text before the token on its own row: only a space- or delimiter-containing path can continue.
  if (!isIgnorableTuiContinuationPrefix(context.linePrefix)) {
    if (isAnchoredPathForPrefix(requested, context.linePrefix, context.precedingLines))
      return hypotheses;
    const spacePath = trailingSpacePath(context.linePrefix);
    if (spacePath) {
      hypotheses.push({
        value: spacePath + requested,
        confirmedWrap: !isBareFilename && !spacePath.endsWith("/ "),
      });
    } else {
      for (const value of relativePrefixPaths(context.linePrefix, requested)) {
        hypotheses.push({ value, confirmedWrap: false });
      }
    }
    return hypotheses;
  }
  const hasContinuationPrefix = context.linePrefix.length > 0;
  let joined = requested;
  for (const rawLine of context.precedingLines
    .slice(-TERMINAL_FILE_LINK_CONTEXT_LINES)
    .reverse()) {
    // A right box border closes the row; it is not part of the path.
    const line = rawLine.replace(/\s*[│┃]\s*$/u, "");
    // Read the last path-like fragment, not prose, prompts, Chinese punctuation, or a closed link.
    const fragment =
      /([^\s<>"'`()[\]{},;|&$#!?，。；：！？、（）【】《》「」『』]+)\s*$/u.exec(line);
    let prefix = fragment?.[1];
    if (!fragment || !prefix) break;
    let starts = false;
    // `750b532:packages/` names a commit before the path; `file://` names a local URL.
    const commit = /^[0-9a-f]{7,40}:(?=[^:])/i.exec(prefix);
    if (commit) {
      prefix = prefix.slice(commit[0].length);
      starts = true;
    } else if (/^file:\/\//i.test(prefix)) {
      const local = fileUrlPath(prefix);
      if (!local) break;
      prefix = local;
      starts = true;
    }
    if (
      !prefix ||
      prefix === "/" ||
      prefix === "\\" ||
      (prefix.includes(":") && !/^\/?[a-z]:[\\/][^:]*$/i.test(prefix)) ||
      hasControlCharacter(prefix) ||
      isSupportedTerminalFileLinkPath(prefix)
    )
      break;
    joined = prefix + joined;
    if (joined.length > MAX_JOINED_PATH) break;
    // A label/opening delimiter establishes the beginning of the reference.
    const before = line.slice(0, fragment.index);
    const spacePath = starts ? null : trailingSpacePath(before);
    const lineLead = spacePath ? before.slice(0, before.length - spacePath.length) : before;
    const sameBlock = hasContinuationPrefix && line.startsWith(context.linePrefix);
    const hasBoxBar = /[│┃▎▏▌▐]/u.test(context.linePrefix);
    const hasLineStart = starts || (!isIgnorableTuiContinuationPrefix(lineLead) && !sameBlock);
    const multiSegmentDir = !prefix.endsWith("/") || prefix.slice(0, -1).includes("/");
    const confirmedWrap = hasBoxBar && !isBareFilename && hasLineStart && multiSegmentDir;
    hypotheses.push({ value: spacePath ? spacePath + joined : joined, confirmedWrap });
    if (!starts && !spacePath && (before.endsWith(" ") || /[)\]},;']$/.test(before))) {
      for (const value of relativePrefixPaths(before, joined)) {
        hypotheses.push({ value, confirmedWrap: false });
      }
    }
    if (hasLineStart || spacePath) break;
  }
  // Longest (earliest-starting) reconstruction first, keeping each unique value once.
  const seen = new Set<string>();
  const ordered: WrappedHypothesis[] = [];
  for (const item of hypotheses.reverse()) {
    if (seen.has(item.value)) continue;
    seen.add(item.value);
    ordered.push(item);
  }
  return ordered;
}

function expandHome(value: string): string {
  return value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
}

function displayTriedPath(value: string): string {
  const home = os.homedir();
  return home && (value === home || value.startsWith(home + path.sep))
    ? `~${value.slice(home.length)}`
    : value;
}

async function collectFallbackFiles(
  projectId: string,
  projectPath: string,
  timeoutMs: number,
): Promise<{ files: string[] | null; durationMs: number }> {
  const startedAt = performance.now();
  let timer: NodeJS.Timeout | undefined;
  // The index keeps building after a timeout and serves later clicks from cache.
  const pending = collectCachedSearchCandidateFiles(projectId, projectPath);
  pending.catch(() => undefined);
  try {
    const files = await Promise.race([
      pending,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    return { files, durationMs: Math.round(performance.now() - startedAt) };
  } finally {
    clearTimeout(timer);
  }
}

/** Project files whose basename, or trailing path segments, equal the needle. */
function matchFallbackFiles(
  files: string[],
  needles: string[],
  cwdRelative: string | null,
): string[] {
  const matches = new Set<string>();
  for (const needle of needles) {
    const bare = !needle.includes("/");
    for (const file of files) {
      if (
        bare
          ? path.posix.basename(file) === needle
          : file === needle || file.endsWith(`/${needle}`)
      )
        matches.add(file);
    }
  }
  const inCwd = (file: string) =>
    cwdRelative !== null && (cwdRelative === "" || file.startsWith(`${cwdRelative}/`));
  return [...matches]
    .sort(
      (a, b) =>
        Number(inCwd(b)) - Number(inCwd(a)) ||
        a.split("/").length - b.split("/").length ||
        a.localeCompare(b),
    )
    .slice(0, MAX_FALLBACK_CANDIDATES);
}

export async function resolveTerminalFileLink(input: {
  projectId: string;
  projectPath: string | null;
  cwd: string | null;
  requestedPath: string;
  context?: TerminalFileLinkContext;
  /** Overrides the 2000ms project index race (diagnostics only). */
  fallbackTimeoutMs?: number;
}): Promise<TerminalFileLinkResponse> {
  const requestedPath = input.requestedPath.trim();
  const triedPaths: string[] = [];
  const details = (fallbackTimedOut?: boolean): TerminalFileLinkErrorDetails => ({
    requestedPath,
    triedPaths: triedPaths.slice(0, MAX_TRIED_PATHS),
    ...(fallbackTimedOut ? { fallbackTimedOut } : {}),
  });
  if (
    !requestedPath ||
    hasControlCharacter(requestedPath) ||
    (requestedPath.startsWith("~") && !requestedPath.startsWith("~/")) ||
    /[*?]/.test(requestedPath)
  ) {
    throw fileLinkError(
      "Enter an absolute, ~/ or relative file path",
      400,
      "terminal_file_link_invalid_path",
      details(),
    );
  }
  if (!isSupportedTerminalFileLinkPath(requestedPath)) {
    throw fileLinkError(
      "This file format is not supported by terminal file links",
      415,
      "terminal_file_link_unsupported_format",
      details(),
    );
  }
  const candidates: TerminalFileLinkCandidate[] = [];
  let outsideProject = false;
  const addCandidate = async (
    target: string,
    projectRelative: boolean,
    matchKind: TerminalFileLinkMatchKind,
    escapes = false,
  ): Promise<void> => {
    const display = displayTriedPath(target);
    if (!triedPaths.includes(display)) triedPaths.push(display);
    try {
      // Preserve the relative-path containment rule, including symlinks. A cwd
      // supplies a base, not permission to escape a configured project root.
      const resolved = await resolvePreviewPath(input.projectPath, target, {
        allowAbsoluteOutsideProject: !projectRelative || !input.projectPath,
      });
      // Preview chooses its renderer from the resolved path, including symlinks.
      if (!isSupportedTerminalFileLinkPath(resolved.previewPath)) return;
      if (!(await stat(resolved.absolutePath)).isFile()) return;
      if (candidates.some((item) => item.absolutePath === resolved.absolutePath)) return;
      candidates.push({
        path: resolved.previewPath,
        absolutePath: resolved.absolutePath,
        base: resolved.base,
        matchKind,
      });
    } catch (error) {
      if (error instanceof TerminalPreviewError) {
        if (error.statusCode !== 403) throw error;
        // Report an escape via `..` or a symlink, not a cwd that lies outside the project.
        const lexical = input.projectPath ? path.relative(path.resolve(input.projectPath), target) : "";
        if (escapes || (!lexical.startsWith("..") && !path.isAbsolute(lexical))) outsideProject = true;
        return;
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
  };
  const isBareFilename =
    !requestedPath.includes("/") &&
    !requestedPath.includes("\\") &&
    !requestedPath.startsWith("~");
  // Resolve every hypothesis; an existing short suffix must not hide a full path.
  // A bare filename carries no directory prefix (not even `./`), so a cwd/root match
  // could still collide with an external or subdirectory file of the same name and
  // requires confirmation (`project-fallback`).
  const gitDiffHeader = gitDiffHeaderKind(input.context?.linePrefix, input.context?.precedingLines);
  const directEntries = directFileLinkPaths(requestedPath, gitDiffHeader, input.context?.precedingLines);
  const demoteDirect = isBareFilename || hasAmbiguousLinePrefix(requestedPath, input.context);
  const hypotheses: Array<{ value: string; matchKind: TerminalFileLinkMatchKind }> = [
    ...wrappedFileLinkPaths(requestedPath, input.context, isBareFilename).map((item) => ({
      value: item.value,
      matchKind: (item.confirmedWrap ? "wrapped" : "project-fallback") as TerminalFileLinkMatchKind,
    })),
    ...directEntries.map((entry) => ({
      value: entry.value,
      matchKind: (demoteDirect || entry.demoted ? "project-fallback" : "direct") as TerminalFileLinkMatchKind,
    })),
  ];
  const resolvedCwd = input.cwd && path.isAbsolute(input.cwd) ? path.resolve(input.cwd) : null;
  const resolvedProject =
    input.projectPath && path.isAbsolute(input.projectPath) ? path.resolve(input.projectPath) : null;
  const differentRoot = Boolean(resolvedCwd && resolvedProject && resolvedCwd !== resolvedProject);
  for (const hypothesis of hypotheses) {
    const value = normalizePreviewFilePath(hypothesis.value);
    if (hasControlCharacter(value) || (value.startsWith("~") && !value.startsWith("~/"))) continue;
    // `~/` expands only here; generic preview paths still reject `~`.
    const home = value.startsWith("~/");
    const absolute = home || path.isAbsolute(value);
    if (absolute) {
      await addCandidate(expandHome(value), false, hypothesis.matchKind);
      continue;
    }
    const explicitRelative = /^\.{1,2}[\\/]/.test(value);
    const roots = explicitRelative ? [input.cwd] : [input.cwd, input.projectPath];
    for (const root of new Set(roots)) {
      if (!root || !path.isAbsolute(root)) continue;
      // In a subdirectory cwd, falling back to project root (or choosing between
      // `git diff` and `git diff --relative`) is ambiguous and must confirm first.
      const rootAmbiguous =
        differentRoot && (gitDiffHeader !== null || path.resolve(root) !== resolvedCwd);
      await addCandidate(
        path.resolve(root, value),
        true,
        rootAmbiguous ? "project-fallback" : hypothesis.matchKind,
        /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value),
      );
    }
  }
  const hasWrapped = candidates.some((candidate) => candidate.matchKind === "wrapped");

  // Controlled fallback:
  // 1) When stage 2 found nothing, search project files by basename or trailing segments.
  // 2) When a bare filename (`AGENTS.md`, `SKILL.md`) matched cwd/project root without a
  //    reconstructed `wrapped` directory, also surface other project files with the same
  //    basename so the confirmation list stays complete.
  const directs = directEntries.map((entry) =>
    normalizePreviewFilePath(entry.value).replace(/\\/g, "/").replace(/^(?:\.\/)+/, ""),
  );
  const needsFallback = !candidates.length || (!hasWrapped && isBareFilename);
  const eligible =
    needsFallback &&
    input.projectPath &&
    !requestedPath.startsWith("~") &&
    !path.isAbsolute(normalizePreviewFilePath(requestedPath)) &&
    !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(requestedPath);
  let fallbackTimedOut = false;
  if (eligible && input.projectPath) {
    const { files, durationMs } = await collectFallbackFiles(
      input.projectId,
      input.projectPath,
      input.fallbackTimeoutMs ?? FALLBACK_INDEX_TIMEOUT_MS,
    );
    fallbackTimedOut = files === null;
    const projectRoot = path.resolve(input.projectPath);
    const cwdRelative =
      input.cwd && path.isAbsolute(input.cwd)
        ? path.relative(projectRoot, input.cwd).split(path.sep).join("/")
        : null;
    const matches = files
      ? matchFallbackFiles(
          files,
          directs.filter(Boolean),
          cwdRelative !== null && !cwdRelative.startsWith("..") && !path.isAbsolute(cwdRelative)
            ? cwdRelative
            : null,
        )
      : [];
    terminalPreviewLogger.info("terminal-preview.file-link.fallback-index", {
      message: "Terminal file link project fallback",
      durationMs,
      timedOut: fallbackTimedOut,
      matchCount: matches.length,
    });
    for (const file of matches) {
      await addCandidate(path.join(projectRoot, file), true, "project-fallback");
    }
  }
  if (candidates.length) return { candidates };
  if (outsideProject) {
    throw fileLinkError(
      "Path is outside the project. Open files outside the project with an absolute or ~/ path.",
      403,
      "terminal_file_link_outside_project",
      details(),
    );
  }
  if (fallbackTimedOut) {
    throw fileLinkError(
      "File not found yet; the project file index is still building. Try again shortly.",
      404,
      "terminal_file_link_fallback_index_timeout",
      details(true),
    );
  }
  throw fileLinkError(
    "File not found in the terminal working directory or project. For a file outside the project, use its absolute path.",
    404,
    "terminal_file_link_not_found",
    details(),
  );
}
