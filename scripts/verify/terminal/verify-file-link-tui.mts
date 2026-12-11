/**
 * Real-TUI terminal file link corpus replay (no unit-test framework).
 *
 *   pnpm terminal:verify-file-links [--phase 1|2|all] [--holdout <holdout-corpus.json>] [--report <file>]
 *
 * Fixed corpus: drives the shared window extractor (Web source of truth) and the
 * Backend resolver against a real temporary file tree and an isolated HOME.
 * Holdout: same schema, resolved against the real filesystem; prints per-end metrics.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectTerminalFileLinksInWindow,
  findTerminalFileLinkAt,
  findTerminalFileReferences,
  isIgnorableTuiContinuationPrefix,
  parseTerminalFileReference,
  shouldAutoOpenTerminalFileLink,
  TERMINAL_FILE_LINK_CONTEXT_LINES,
  type TerminalFileLinkCandidate,
  type TerminalFileLinkContext,
  type TerminalFileLinkInWindow,
  type TerminalFileLinkWindowLine,
} from "../../../packages/shared/src/terminal/file-link";
import { resolveTerminalFileLink } from "../../../backend/src/terminal/preview/file-link";
import { directFileLinkPaths, gitDiffHeaderKind } from "../../../backend/src/terminal/preview/file-link-diff";
import { TerminalPreviewError } from "../../../backend/src/terminal/preview/paths";

interface CorpusSample {
  id: string;
  phase: 1 | 2;
  category: string;
  source?: string;
  session?: string;
  pane?: string;
  screenLines?: string[];
  wrappedRows?: number[];
  cols?: number;
  tap?: { row: number; col: number };
  cwdRel?: string;
  cwd?: string;
  projectRoot?: string;
  expect?: {
    text: string | null;
    path?: string;
    line?: number;
    column?: number;
    context?: TerminalFileLinkContext;
    noContext?: boolean;
  };
  backendOnly?: {
    requestedPath: string;
    context?: TerminalFileLinkContext;
    fallbackTimeoutMs?: number;
    freshIndex?: boolean;
  };
  resolve?: {
    candidates?: string[];
    matchKind?: string;
    noAutoOpen?: boolean;
    base?: string;
    status?: number;
    code?: string;
    detailsRequestedPath?: string;
    fallbackTimedOut?: boolean;
  };
  labelKind?: "exact" | "ambiguous_in_project" | "external_bare_filename" | "deleted_on_disk";
  expectedPaths?: string[];
}

interface Corpus {
  version: number;
  projectRoot?: string;
  fixture?: { projectFiles: string[]; homeFiles: string[]; outsideFiles: string[] };
  samples: CorpusSample[];
}

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CORPUS_PATH = path.join(SCRIPT_DIR, "fixtures/file-link-tui/corpus.json");

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

/** Verifier-only display width: East Asian wide/fullwidth code points take two cells. */
function cellWidth(codePoint: number): number {
  return (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
    ? 2
    : 1;
}

interface ScreenModel {
  lines: TerminalFileLinkWindowLine[];
  /** Display column of each code point, by row. */
  columns: number[][];
}

function buildScreen(rows: string[], wrappedRows: number[] = [], cols?: number): ScreenModel {
  const widths = rows.map((row) =>
    Array.from(row).reduce((sum, char) => sum + cellWidth(char.codePointAt(0)!), 0),
  );
  const length = cols ?? Math.max(1, ...widths);
  const columns: number[][] = [];
  const lines = rows.map((row, y) => {
    const cells: TerminalFileLinkWindowLine["cells"] = [];
    const rowColumns: number[] = [];
    let x = 0;
    for (const char of Array.from(row)) {
      const width = cellWidth(char.codePointAt(0)!);
      rowColumns.push(x);
      cells.push({ chars: char === " " ? "" : char, x, width });
      x += width;
    }
    // Blank tail cells, as a terminal row has.
    for (; x < length; x++) cells.push({ chars: "", x, width: 1 });
    columns.push(rowColumns);
    return { cells, isWrapped: wrappedRows.includes(y), length };
  });
  return { lines, columns };
}

function linksAt(screen: ScreenModel, tap: { row: number; col: number }): {
  links: TerminalFileLinkInWindow[];
  hit: TerminalFileLinkInWindow | undefined;
} {
  const x = screen.columns[tap.row]?.[tap.col] ?? tap.col;
  const links = collectTerminalFileLinksInWindow({
    row: tap.row,
    getLine: (y) => screen.lines[y],
    left: 0,
    right: Math.max(...screen.lines.map((line) => line.length)),
    split: false,
    minimumRow: 0,
    maximumRow: screen.lines.length - 1,
  });
  return { links, hit: findTerminalFileLinkAt(links, { x, y: tap.row }) };
}

function substitute<T>(value: T, replacements: Record<string, string>): T {
  const text = JSON.stringify(value);
  let result = text;
  for (const [key, replacement] of Object.entries(replacements)) {
    result = result.split(key).join(JSON.stringify(replacement).slice(1, -1));
  }
  return JSON.parse(result) as T;
}

function displayCandidate(candidate: TerminalFileLinkCandidate, home: string): string {
  if (candidate.base === "project") return candidate.path;
  return candidate.absolutePath.startsWith(home + path.sep)
    ? `~${candidate.absolutePath.slice(home.length)}`
    : candidate.absolutePath;
}

async function writeTree(root: string, files: string[]): Promise<void> {
  for (const file of files) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, `# ${file}\n\n## 安装\n\nline\n`);
  }
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function runCorpus(phase: "1" | "2" | "all"): Promise<number> {
  const corpus = JSON.parse(await readFile(CORPUS_PATH, "utf8")) as Corpus;
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "runweave-file-link-corpus-")));
  const project = path.join(temp, "project");
  const home = path.join(temp, "home");
  const originalHome = process.env.HOME;
  const failures: string[] = [];
  const counts = new Map<string, { pass: number; total: number }>();
  const runId = `${process.pid}-${Date.now()}`;
  try {
    await writeTree(project, corpus.fixture?.projectFiles ?? []);
    await writeTree(home, corpus.fixture?.homeFiles ?? []);
    await writeTree(temp, corpus.fixture?.outsideFiles ?? []);
    process.env.HOME = home;
    const samples = corpus.samples.filter((sample) => phase === "all" || String(sample.phase) === phase);
    for (const raw of samples) {
      const sample = substitute(raw, { "{{project}}": project, "{{home}}": home });
      const problems: string[] = [];
      let requestedPath: string | undefined;
      let alternatePath: string | undefined;
      let context: TerminalFileLinkContext | undefined;
      if (sample.screenLines && sample.tap && sample.expect) {
        const screen = buildScreen(sample.screenLines, sample.wrappedRows, sample.cols);
        const { hit } = linksAt(screen, sample.tap);
        if (sample.expect.text === null) {
          if (hit) problems.push(`expected no link, got ${JSON.stringify(hit.text)}`);
        } else if (!hit) {
          problems.push(`expected link ${JSON.stringify(sample.expect.text)}, got none`);
        } else {
          if (hit.text !== sample.expect.text) problems.push(`text ${JSON.stringify(hit.text)} != ${JSON.stringify(sample.expect.text)}`);
          const parsed = parseTerminalFileReference(hit.text);
          if (!parsed) problems.push("link text does not parse");
          else {
            if (parsed.path !== sample.expect.path) problems.push(`path ${JSON.stringify(parsed.path)} != ${JSON.stringify(sample.expect.path)}`);
            if (parsed.line !== sample.expect.line) problems.push(`line ${parsed.line} != ${sample.expect.line}`);
            if (parsed.column !== sample.expect.column) problems.push(`column ${parsed.column} != ${sample.expect.column}`);
            requestedPath = parsed.path;
            alternatePath = hit.alternateText ? parseTerminalFileReference(hit.alternateText)?.path : undefined;
          }
          context = hit.context;
          if (sample.expect.context && !sameJson(hit.context, sample.expect.context))
            problems.push(`context ${JSON.stringify(hit.context)} != ${JSON.stringify(sample.expect.context)}`);
          if (sample.expect.noContext && hit.context) problems.push("expected no context");
        }
        // Phase 1 single-row samples must also hold for the plain token scan.
        if (sample.phase === 1 && sample.screenLines.length === 1) {
          const line = sample.screenLines[0]!;
          const offset = Array.from(line).slice(0, sample.tap.col).join("").length;
          const match = findTerminalFileReferences(line).find((item) => item.start <= offset && item.end > offset);
          if ((match?.text ?? null) !== sample.expect.text)
            problems.push(`token scan ${JSON.stringify(match?.text ?? null)} != ${JSON.stringify(sample.expect.text)}`);
        }
      } else if (sample.backendOnly) {
        requestedPath = sample.backendOnly.requestedPath;
        context = sample.backendOnly.context;
      }
      if (sample.resolve && requestedPath !== undefined && !problems.length) {
        try {
          const response = await resolveWithAlternate({
            projectId: sample.backendOnly?.freshIndex ? `corpus-${runId}-${sample.id}` : `corpus-${runId}`,
            projectPath: project,
            cwd: path.join(project, sample.cwdRel ?? ""),
            requestedPath,
            alternatePath,
            context,
            fallbackTimeoutMs: sample.backendOnly?.fallbackTimeoutMs,
          });
          if (sample.resolve.status) problems.push(`expected HTTP ${sample.resolve.status}, got candidates`);
          const shown = response.candidates.map((candidate) => displayCandidate(candidate, home)).sort();
          if (!sameJson(shown, [...(sample.resolve.candidates ?? [])].sort()))
            problems.push(`candidates ${JSON.stringify(shown)} != ${JSON.stringify(sample.resolve.candidates)}`);
          if (sample.resolve.matchKind && response.candidates.some((candidate) => candidate.matchKind !== sample.resolve!.matchKind))
            problems.push(`matchKind ${JSON.stringify(response.candidates.map((candidate) => candidate.matchKind))} != ${sample.resolve.matchKind}`);
          if (sample.resolve.base && response.candidates.some((candidate) => candidate.base !== sample.resolve!.base))
            problems.push(`base != ${sample.resolve.base}`);
          // Project-fallback and ambiguous split matches must never auto-open.
          if (
            (sample.resolve.matchKind === "project-fallback" || sample.resolve.noAutoOpen) &&
            shouldAutoOpenTerminalFileLink(response.candidates, { ambiguous: response.ambiguous })
          )
            problems.push("candidate would auto-open unexpectedly");
        } catch (error) {
          if (!(error instanceof TerminalPreviewError)) throw error;
          if (!sample.resolve.status) problems.push(`unexpected HTTP ${error.statusCode} ${error.code}: ${error.message}`);
          else {
            if (error.statusCode !== sample.resolve.status) problems.push(`status ${error.statusCode} != ${sample.resolve.status}`);
            if (error.code !== sample.resolve.code) problems.push(`code ${error.code} != ${sample.resolve.code}`);
            const details = error.details as { requestedPath?: string; triedPaths?: unknown; fallbackTimedOut?: boolean } | undefined;
            if (!details || !Array.isArray(details.triedPaths) || details.triedPaths.length > 5)
              problems.push("details.triedPaths missing or longer than 5");
            if (sample.resolve.detailsRequestedPath && details?.requestedPath !== sample.resolve.detailsRequestedPath)
              problems.push(`details.requestedPath ${details?.requestedPath}`);
            if (sample.resolve.fallbackTimedOut && details?.fallbackTimedOut !== true)
              problems.push("details.fallbackTimedOut missing");
          }
        }
      }
      const count = counts.get(sample.category) ?? { pass: 0, total: 0 };
      count.total++;
      if (problems.length) failures.push(`✗ ${sample.id}: ${problems.join("; ")}`);
      else count.pass++;
      counts.set(sample.category, count);
      console.log(`${problems.length ? "✗" : "✓"} [phase ${sample.phase}] ${sample.id}`);
    }
    console.log("\nBy category:");
    for (const [category, count] of [...counts].sort()) console.log(`  ${category}: ${count.pass}/${count.total}`);
    const total = samples.length;
    console.log(`\n${total - failures.length}/${total} samples passed (phase ${phase}).`);
    if (failures.length) console.error(`\n${failures.join("\n")}`);
    return failures.length ? 1 : 0;
  } finally {
    process.env.HOME = originalHome;
    await rm(temp, { recursive: true, force: true });
  }
}

/** Resolve primary path and optional extension-split unjoined path, mirroring Web/iOS clients. */
async function resolveWithAlternate(input: {
  projectId: string;
  projectPath: string;
  cwd: string;
  requestedPath: string;
  alternatePath?: string;
  context?: TerminalFileLinkContext;
  fallbackTimeoutMs?: number;
}): Promise<{ candidates: TerminalFileLinkCandidate[]; ambiguous: boolean }> {
  const ambiguous = Boolean(input.alternatePath && input.alternatePath !== input.requestedPath);
  const paths = ambiguous
    ? [input.requestedPath, input.alternatePath!]
    : [input.requestedPath];
  const settled = await Promise.allSettled(
    paths.map((targetPath) =>
      resolveTerminalFileLink({
        projectId: input.projectId,
        projectPath: input.projectPath,
        cwd: input.cwd,
        requestedPath: targetPath,
        context: input.context,
        fallbackTimeoutMs: input.fallbackTimeoutMs,
      }),
    ),
  );
  const seen = new Set<string>();
  const candidates: TerminalFileLinkCandidate[] = [];
  let firstError: unknown = null;
  for (const item of settled) {
    if (item.status === "fulfilled") {
      for (const candidate of item.value.candidates) {
        if (seen.has(candidate.absolutePath)) continue;
        seen.add(candidate.absolutePath);
        candidates.push(candidate);
      }
    } else if (firstError === null) {
      firstError = item.reason;
    }
  }
  if (!candidates.length && firstError !== null) throw firstError;
  return { candidates, ambiguous };
}

/** Direct & wrapped candidate spellings produced from an extracted reference for holdout scoring. */
function extractedPathHypotheses(
  extractedPath: string,
  context?: TerminalFileLinkContext,
): string[] {
  const header = gitDiffHeaderKind(context?.linePrefix, context?.precedingLines);
  const forms = new Set<string>(
    directFileLinkPaths(extractedPath, header, context?.precedingLines).map((entry) => entry.value),
  );
  forms.add(extractedPath);
  if (!context) return [...forms];
  const trailingSpace = (text: string): string | null => {
    if (!text.endsWith(" ") && !/[)\]},;']$/.test(text)) return null;
    const match =
      /(?:^|[\s（(「『])((?:~\/|\/)[^\s<>"'`]*(?: [^\s<>"'`]+)*(?: |(?<=[)\]},;'])))$/u.exec(text);
    const value = match?.[1];
    return value && !value.includes("://") ? value : null;
  };
  const isAnchored = (tailPath: string, prefix: string): boolean => {
    if (/^(?:~[\\/]|[0-9a-f]{7,40}:(?=[^:\d]))/i.test(tailPath)) return true;
    if (gitDiffHeaderKind(prefix, context?.precedingLines) !== null) return true;
    return tailPath.startsWith("/") && !/[)\]},;']$/.test(prefix);
  };
  const relativeSpaces = (text: string, tailPath: string): string[] => {
    if (!text.endsWith(" ") && !/[)\]},;']$/.test(text)) return [];
    if (isAnchored(tailPath, text)) return [];
    if (
      /^\s*(?:●\s+|•\s+(?:Ran|Read|Edited|Explored|Write|Wrote|Updated|Created|Deleted|Checked|Searched)\s+)/u.test(
        text,
      )
    )
      return [];
    const stripped = text.replace(/^\s*(?:[│┃▎▏▌▐>]\s*)*(?:(?:[•●└├]|[├└]──)\s+)?/u, "");
    const tail =
      /([^<>"`\r\n|│┃，。；：！？、（）【】《》「」『』:•●└├*?]+)$/u.exec(stripped)?.[1];
    if (!tail || !tail.trim() || tail.includes("://")) return [];
    if (/^\s*(?:\+\+\+|---)\s+$/u.test(tail)) return [];
    const lastWord = tail.trimEnd().split(/\s+/).at(-1) ?? "";
    if (text.endsWith(" ") && lastWord.endsWith("/")) return [];
    const starts = [...tail.matchAll(/[^\s]+/gu)].map((m) => m.index);
    return starts
      .slice(-8)
      .map((index) => tail.slice(index) + tailPath)
      .filter((c) => !c.startsWith("/") && !c.startsWith("~") && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(c));
  };
  if (!isIgnorableTuiContinuationPrefix(context.linePrefix)) {
    if (isAnchored(extractedPath, context.linePrefix)) return [...forms];
    const spacePath = trailingSpace(context.linePrefix);
    if (spacePath) forms.add(spacePath + extractedPath);
    else for (const candidate of relativeSpaces(context.linePrefix, extractedPath)) forms.add(candidate);
    return [...forms];
  }
  let joined = extractedPath;
  for (const rawLine of context.precedingLines.slice(-TERMINAL_FILE_LINK_CONTEXT_LINES).reverse()) {
    const line = rawLine.replace(/\s*[│┃]\s*$/u, "");
    const fragment = /([^\s<>"'`()[\]{},;|&$#!?，。；：！？、（）【】《》「」『』]+)\s*$/u.exec(line);
    let prefix = fragment?.[1];
    if (!fragment || !prefix) break;
    let starts = false;
    const commit = /^[0-9a-f]{7,40}:(?=[^:])/i.exec(prefix);
    if (commit) {
      prefix = prefix.slice(commit[0].length);
      starts = true;
    } else if (/^file:\/\//i.test(prefix)) {
      try {
        const url = new URL(prefix);
        if (url.hostname && url.hostname !== "localhost") break;
        prefix = decodeURIComponent(url.pathname);
        starts = true;
      } catch {
        break;
      }
    }
    if (!prefix || prefix === "/" || prefix === "\\" || (prefix.includes(":") && !/^\/?[a-z]:[\\/][^:]*$/i.test(prefix))) break;
    joined = prefix + joined;
    if (joined.length > 4096) break;
    forms.add(joined);
    const before = line.slice(0, fragment.index);
    if (starts || !isIgnorableTuiContinuationPrefix(before)) {
      const spacePath = starts ? null : trailingSpace(before);
      if (spacePath) forms.add(spacePath + joined);
      break;
    }
  }
  return [...forms];
}

/** Whether the extracted reference actually refers to one of the labeled `expectedPaths`. */
async function extractedMatchesExpected(input: {
  extractedPath: string;
  context?: TerminalFileLinkContext;
  expectedPaths: string[];
  realRoot: string;
  cwd: string;
  home: string;
}): Promise<boolean> {
  if (!input.expectedPaths.length) return false;
  const resolveAbs = async (value: string) => {
    const expanded = value.startsWith("~/") ? path.join(input.home, value.slice(2)) : value;
    const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(input.realRoot, expanded);
    return (await realpath(resolved).catch(() => resolved)).replace(/\\/g, "/");
  };
  const rootPrefix = `${input.realRoot.replace(/\\/g, "/")}/`;
  const expectedNorms = await Promise.all(
    input.expectedPaths.map(async (raw) => {
      const abs = await resolveAbs(raw);
      const rel = abs.startsWith(rootPrefix)
        ? abs.slice(rootPrefix.length)
        : !raw.startsWith("~/") && !path.isAbsolute(raw)
          ? raw.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "")
          : null;
      return { abs, rel };
    }),
  );
  for (const rawForm of extractedPathHypotheses(input.extractedPath, input.context)) {
    const form = rawForm.replace(/\\/g, "/");
    if (form.startsWith("~/") || path.isAbsolute(form)) {
      const formAbs = await resolveAbs(form);
      if (expectedNorms.some((exp) => exp.abs === formAbs)) return true;
      continue;
    }
    if (/^\.{1,2}\//.test(form)) {
      const formAbs = await resolveAbs(path.resolve(input.cwd, form));
      if (expectedNorms.some((exp) => exp.abs === formAbs)) return true;
      continue;
    }
    const clean = form.replace(/^(?:\.\/)+/, "");
    if (!clean) continue;
    const cwdAbs = await resolveAbs(path.resolve(input.cwd, clean));
    const rootAbs = await resolveAbs(path.resolve(input.realRoot, clean));
    if (
      expectedNorms.some(
        (exp) =>
          exp.rel === clean ||
          (exp.rel !== null && exp.rel.endsWith(`/${clean}`)) ||
          exp.abs.endsWith(`/${clean}`) ||
          exp.abs === cwdAbs ||
          exp.abs === rootAbs,
      )
    )
      return true;
  }
  return false;
}

/** Holdout metrics on the real filesystem. Labels come from an independent annotator. */
async function runHoldout(file: string, reportPath?: string): Promise<number> {
  const corpus = JSON.parse(await readFile(file, "utf8")) as Corpus;
  const home = os.homedir();
  const toAbsolute = (value: string, root: string) =>
    value.startsWith("~/") ? path.join(home, value.slice(2)) : path.isAbsolute(value) ? value : path.join(root, value);
  const metrics = {
    samples: corpus.samples.length,
    extraction: { pass: 0, total: 0 },
    resolution: { direct_pass: 0, disambiguation_pass: 0, fail: 0, total: 0 },
    fallback_miss: 0,
    wrong_auto_open: 0,
    auto_open_total: 0,
  };
  const sessions = new Set<string>();
  const rows: Array<Record<string, unknown>> = [];
  for (const sample of corpus.samples) {
    const projectRoot = sample.projectRoot ?? corpus.projectRoot;
    if (!sample.screenLines || !sample.tap || !projectRoot) continue;
    const realRoot = await realpath(projectRoot).catch(() => projectRoot);
    const cwd = sample.cwd ?? path.join(realRoot, sample.cwdRel ?? "");
    const screen = buildScreen(sample.screenLines, sample.wrappedRows, sample.cols);
    const { hit } = linksAt(screen, sample.tap);
    const parsed = hit ? parseTerminalFileReference(hit.text) : null;
    const counted = sample.labelKind !== "deleted_on_disk";
    let extractionMatched = false;
    if (counted) {
      metrics.extraction.total++;
      const sessionKey =
        sample.session?.trim() ||
        sample.pane?.trim() ||
        /^([a-zA-Z]*\d+)-\d+-\d+-\d+$/.exec(sample.id)?.[1] ||
        "unknown";
      sessions.add(sessionKey);
      if (parsed) {
        const expectedList = sample.expectedPaths ?? [];
        const altPath = hit?.alternateText ? parseTerminalFileReference(hit.alternateText)?.path : undefined;
        extractionMatched = expectedList.length
          ? (await extractedMatchesExpected({
              extractedPath: parsed.path,
              context: hit?.context,
              expectedPaths: expectedList,
              realRoot,
              cwd,
              home,
            })) ||
            Boolean(
              altPath &&
                (await extractedMatchesExpected({
                  extractedPath: altPath,
                  context: hit?.context,
                  expectedPaths: expectedList,
                  realRoot,
                  cwd,
                  home,
                })),
            )
          : sample.labelKind === "external_bare_filename";
        if (extractionMatched) metrics.extraction.pass++;
      }
    }
    const expected = new Set(
      await Promise.all((sample.expectedPaths ?? []).map((value) => realpath(toAbsolute(value, realRoot)).catch(() => toAbsolute(value, realRoot)))),
    );
    let outcome = hit ? "unresolved" : "not_extracted";
    let candidates: TerminalFileLinkCandidate[] = [];
    let ambiguous = false;
    if (parsed) {
      try {
        const altPath = hit?.alternateText ? parseTerminalFileReference(hit.alternateText)?.path : undefined;
        const resolved = await resolveWithAlternate({
          projectId: `holdout-${realRoot}`,
          projectPath: realRoot,
          cwd,
          requestedPath: parsed.path,
          alternatePath: altPath,
          context: hit?.context,
        });
        candidates = resolved.candidates;
        ambiguous = resolved.ambiguous;
      } catch (error) {
        if (!(error instanceof TerminalPreviewError)) throw error;
        outcome = `error:${error.code ?? error.statusCode}`;
      }
    }
    if (candidates.length) {
      const autoOpen = shouldAutoOpenTerminalFileLink(candidates, { ambiguous });
      const hits = candidates.filter((candidate) => expected.has(candidate.absolutePath));
      if (autoOpen) {
        metrics.auto_open_total++;
        if (!hits.length) metrics.wrong_auto_open++;
        outcome = hits.length ? "direct_pass" : "wrong_auto_open";
      } else {
        outcome = hits.length ? "disambiguation_pass" : "confirm_without_target";
        if (!hits.length && candidates.some((candidate) => candidate.matchKind === "project-fallback")) metrics.fallback_miss++;
      }
    }
    const resolutionCounted = counted && sample.labelKind !== "external_bare_filename";
    if (resolutionCounted) {
      metrics.resolution.total++;
      if (outcome === "direct_pass") metrics.resolution.direct_pass++;
      else if (outcome === "disambiguation_pass") metrics.resolution.disambiguation_pass++;
      else metrics.resolution.fail++;
    }
    rows.push({
      id: sample.id,
      labelKind: sample.labelKind,
      text: hit?.text ?? null,
      extractionMatched,
      outcome,
    });
  }
  const ratio = (pass: number, total: number) => (total ? pass / total : 0);
  const extractionRate = ratio(metrics.extraction.pass, metrics.extraction.total);
  const resolutionRate = ratio(
    metrics.resolution.direct_pass + metrics.resolution.disambiguation_pass,
    metrics.resolution.total,
  );
  const wrongRate = ratio(metrics.wrong_auto_open, metrics.samples);
  const summary = {
    ...metrics,
    sessions: sessions.size,
    extraction_recall: extractionRate,
    resolution_rate: resolutionRate,
    wrong_auto_open_rate: wrongRate,
    gates: {
      extraction: extractionRate >= 0.95,
      resolution: resolutionRate >= 0.95,
      wrong_auto_open: metrics.wrong_auto_open === 0,
      sample_size: metrics.extraction.total >= 150 && metrics.resolution.total >= 150,
      sessions: sessions.size >= 5,
    },
  };
  console.log(JSON.stringify(summary, null, 2));
  for (const row of rows.filter((item) => !["direct_pass", "disambiguation_pass"].includes(String(item.outcome)))) {
    console.log(`  ${row.id} [${row.labelKind}] ${JSON.stringify(row.text)} → ${row.outcome}`);
  }
  if (reportPath) await writeFile(reportPath, JSON.stringify({ summary, rows }, null, 2));
  return Object.values(summary.gates).every(Boolean) ? 0 : 1;
}

const holdout = argument("--holdout");
const phaseArgument = argument("--phase") ?? "all";
if (!["1", "2", "all"].includes(phaseArgument)) {
  console.error("--phase must be 1, 2 or all");
  process.exit(2);
}
const code = holdout
  ? await runHoldout(path.resolve(process.env.INIT_CWD ?? process.cwd(), holdout), argument("--report"))
  : await runCorpus(phaseArgument as "1" | "2" | "all");
process.exit(code);
