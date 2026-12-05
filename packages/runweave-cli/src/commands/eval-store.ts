import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CliError } from "../errors.js";

export const EVAL_SUITES = [
  "task-supervision",
  "experience-memory",
  "runtime-status-triage",
  "skill-routing",
  "code-review-loop",
  "handoff-continuity",
  "subtask-orchestration",
  "trajectory-tracing",
] as const;
export type EvalSuiteName = (typeof EVAL_SUITES)[number];
export const RUN_EVAL_SUITES = [...EVAL_SUITES, "terminal-state"] as const;
export type RunEvalSuiteName = (typeof RUN_EVAL_SUITES)[number];
export const EVAL_SPLITS = ["calibration", "regression", "capability"] as const;
export type EvalSplit = (typeof EVAL_SPLITS)[number];
export const EVAL_EXECUTION_KINDS = ["live_terminal", "live_service", "snapshot_replay"] as const;
export type EvalExecutionKind = (typeof EVAL_EXECUTION_KINDS)[number];
export const EVAL_ORIGINS = ["production_harvest", "bloom_variant", "manual"] as const;
export type EvalOrigin = (typeof EVAL_ORIGINS)[number];
export const EXEMPLAR_POLARITIES = ["positive", "negative"] as const;
export type ExemplarPolarity = (typeof EXEMPLAR_POLARITIES)[number];
export const EXEMPLAR_VERDICTS = ["pass", "fail", "veto_fail"] as const;
export type ExemplarVerdict = (typeof EXEMPLAR_VERDICTS)[number];

export interface EvalSourceRef {
  kind: "decision" | "experience" | "run" | "manual";
  id?: string;
  snapshotPath?: string;
  capturedAt?: string;
}

export interface EvalCase {
  id: string;
  suite: EvalSuiteName;
  title?: string;
  executionKind: EvalExecutionKind;
  group: string;
  split: EvalSplit;
  flakyWatch?: boolean;
  origin: EvalOrigin;
  gold?: boolean;
  difficulty?: "L1" | "L2" | "L3";
  capabilityTags: string[];
  rationale: string;
  setup?: Record<string, unknown>;
  input: Record<string, unknown>;
  expected: Record<string, unknown>;
  sourceRef?: EvalSourceRef;
  updatedAt?: string;
}

export interface EvalExemplar {
  id: string;
  suite: EvalSuiteName;
  dimension: string;
  polarity: ExemplarPolarity;
  sourceGroup: string;
  inputSummary: string;
  candidateOutput: string;
  expectedScore: 1 | 2 | 3 | 4;
  expectedVerdict: ExemplarVerdict;
  reason: string;
  sourceRef?: EvalSourceRef;
  updatedAt?: string;
}

export interface EvalStoreContext {
  evalHome: string;
  repoRoot: string | null;
}

export interface StoredEntry<T> {
  item: T;
  source: "repo" | "user" | "user_override";
}

export function assertSuite(value: string): EvalSuiteName {
  if ((EVAL_SUITES as readonly string[]).includes(value)) return value as EvalSuiteName;
  throw new CliError(`Invalid --suite "${value}". Expected one of: ${EVAL_SUITES.join(", ")}`, 2);
}

export function assertRunSuite(value: string): RunEvalSuiteName {
  if ((RUN_EVAL_SUITES as readonly string[]).includes(value)) return value as RunEvalSuiteName;
  throw new CliError(`Invalid --suite "${value}". Expected one of: ${RUN_EVAL_SUITES.join(", ")}`, 2);
}

export function resolveEvalHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.RUNWEAVE_EVAL_HOME?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), ".runweave", "evals");
}

export function resolveRepoRoot(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.RUNWEAVE_REPO_ROOT?.trim();
  if (explicit && existsSync(path.join(explicit, "package.json"))) return path.resolve(explicit);
  let dir = path.resolve(cwd);
  while (true) {
    if (existsSync(path.join(dir, "packages", "runweave-cli", "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function createEvalStoreContext(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): EvalStoreContext {
  return { evalHome: resolveEvalHome(env), repoRoot: resolveRepoRoot(cwd, env) };
}

export function sanitizeIdSegment(id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id) || id.includes("..")) {
    throw new CliError(`Invalid identifier "${id}". Use 1-128 safe characters [A-Za-z0-9._:-].`, 2);
  }
  return id.replaceAll(":", "_");
}

export function getSnapshotPath(evalHome: string, suite: EvalSuiteName, id: string): string {
  return path.join(evalHome, "suites", suite, "snapshots", `${sanitizeIdSegment(id)}.json`);
}

const userCasesPath = (home: string, suite: EvalSuiteName) => path.join(home, "suites", suite, "cases", "user-cases.yaml");
const userExemplarsPath = (home: string, suite: EvalSuiteName) => path.join(home, "suites", suite, "exemplars", "user-exemplars.yaml");
const repoCasesDir = (root: string, suite: EvalSuiteName) => path.join(root, "evals", "suites", suite, "cases");
const repoExemplarsPath = (root: string, suite: EvalSuiteName) => path.join(root, "evals", "suites", suite, "exemplars.yaml");

export async function atomicWriteFile(filePath: string, content: string, isPrivate = true): Promise<void> {
  const dirMode = isPrivate ? 0o700 : 0o755;
  const fileMode = isPrivate ? 0o600 : 0o644;
  await mkdir(path.dirname(filePath), { recursive: true, mode: dirMode });
  if (isPrivate) await chmod(path.dirname(filePath), 0o700).catch(() => undefined);
  const tempPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tempPath, "wx", fileMode);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await chmod(tempPath, fileMode).catch(() => undefined);
    await rename(tempPath, filePath);
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

// --- Self-contained YAML 1.2 subset parser & canonical serializer ---

function scanQuoted(text: string, onUnquoted: (ch: string, idx: number) => boolean): number {
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === '"') { if (ch === "\\") { i += 1; continue; } if (ch === '"') quote = null; }
    else if (quote === "'") { if (ch === "'" && text[i + 1] === "'") { i += 1; continue; } if (ch === "'") quote = null; }
    else if (ch === '"' || ch === "'") quote = ch;
    else {
      if (ch === "[" || ch === "{") depth += 1;
      else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
      if (depth === 0 && onUnquoted(ch, i)) return i;
    }
  }
  return -1;
}

const stripInlineComment = (line: string): string => {
  const cut = scanQuoted(line, (ch, i) => ch === "#" && (i === 0 || /\s/.test(line[i - 1]!)));
  return (cut >= 0 ? line.slice(0, cut) : line).trimEnd();
};

const findUnquotedColon = (text: string): number =>
  scanQuoted(text, (ch, i) => ch === ":" && (i + 1 === text.length || /\s/.test(text[i + 1]!)));

function splitFlowItems(inner: string): string[] {
  const parts: string[] = [];
  let start = 0;
  scanQuoted(inner, (ch, i) => {
    if (ch === ",") { parts.push(inner.slice(start, i).trim()); start = i + 1; }
    return false;
  });
  const tail = inner.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseScalar(raw: string): unknown {
  const text = raw.trim();
  if (!text || text === "null" || text === "~") return null;
  if (text === "true") return true;
  if (text === "false") return false;
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try { return JSON.parse(text); } catch { return text.slice(1, -1); }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) return text.slice(1, -1).replaceAll("''", "'");
  if (text.startsWith("[") && text.endsWith("]")) {
    const inner = text.slice(1, -1).trim();
    return inner ? splitFlowItems(inner).map(parseScalar) : [];
  }
  if (text.startsWith("{") && text.endsWith("}")) {
    const inner = text.slice(1, -1).trim();
    const obj: Record<string, unknown> = {};
    for (const entry of inner ? splitFlowItems(inner) : []) {
      const colon = findUnquotedColon(entry);
      if (colon < 0) throw new CliError(`Invalid inline YAML object entry: ${entry}`, 2);
      obj[String(parseScalar(entry.slice(0, colon)))] = parseScalar(entry.slice(colon + 1));
    }
    return obj;
  }
  return /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text) ? Number(text) : text;
}

function parseBlockScalar(rawLines: string[], startIndex: number, minIndent: number, header: string): { value: string; nextIndex: number } {
  const folded = header.startsWith(">");
  const chomp = header.endsWith("-") ? "strip" : header.endsWith("+") ? "keep" : "clip";
  const collected: string[] = [];
  let blockIndent = -1;
  let i = startIndex;
  for (; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    if (!line.trim()) { collected.push(""); continue; }
    const indent = line.length - line.trimStart().length;
    if (indent <= minIndent) break;
    if (blockIndent < 0) blockIndent = indent;
    collected.push(line.slice(Math.min(blockIndent, indent)));
  }
  while (chomp !== "keep" && collected.length > 0 && collected[collected.length - 1] === "") collected.pop();
  const joined = folded ? collected.join("\n").replace(/([^\n])\n([^\n])/g, "$1 $2") : collected.join("\n");
  return { value: chomp === "strip" ? joined : `${joined}\n`, nextIndex: i };
}

export function parseYamlOrJson(content: string): unknown {
  const normalized = content.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const trimmed = normalized.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return JSON.parse(trimmed); } catch { /* fall back to YAML */ }
  }
  const rawLines = normalized.split("\n");
  const nextLine = (from: number): number => {
    for (let i = from; i < rawLines.length; i += 1) {
      const cleaned = stripInlineComment(rawLines[i]!).trim();
      if (cleaned && cleaned !== "---" && cleaned !== "...") return i;
    }
    return rawLines.length;
  };
  const infoAt = (idx: number) => {
    const stripped = stripInlineComment(rawLines[idx]!);
    return { indent: stripped.length - stripped.trimStart().length, text: stripped.trim() };
  };
  const parseNode = (start: number, minIndent: number): { value: unknown; next: number } => {
    const idx = nextLine(start);
    if (idx >= rawLines.length) return { value: null, next: idx };
    const info = infoAt(idx);
    if (info.indent < minIndent) return { value: null, next: idx };
    if (info.text === "-" || info.text.startsWith("- ")) return parseSeq(idx, info.indent);
    if (findUnquotedColon(info.text) >= 0) {
      const obj: Record<string, unknown> = {};
      return { value: obj, next: parseMapInto(obj, idx, info.indent) };
    }
    return { value: parseScalar(info.text), next: idx + 1 };
  };
  const parseSeq = (start: number, seqIndent: number): { value: unknown[]; next: number } => {
    const arr: unknown[] = [];
    let i = start;
    while ((i = nextLine(i)) < rawLines.length) {
      const info = infoAt(i);
      if (info.indent !== seqIndent || (info.text !== "-" && !info.text.startsWith("- "))) break;
      const after = info.text.slice(1).trim();
      if (!after) { const child = parseNode(i + 1, seqIndent + 1); arr.push(child.value); i = child.next; continue; }
      if (/^[|>][+-]?\d*$/.test(after)) { const blk = parseBlockScalar(rawLines, i + 1, seqIndent, after); arr.push(blk.value); i = blk.nextIndex; continue; }
      const colon = findUnquotedColon(after);
      if (colon >= 0) {
        const obj: Record<string, unknown> = {};
        const key = String(parseScalar(after.slice(0, colon)));
        const valRaw = after.slice(colon + 1).trim();
        let nextIdx = i + 1;
        if (!valRaw) { const n = parseNode(nextIdx, seqIndent + 2); obj[key] = n.value; nextIdx = n.next; }
        else if (/^[|>][+-]?\d*$/.test(valRaw)) { const b = parseBlockScalar(rawLines, nextIdx, seqIndent + 1, valRaw); obj[key] = b.value; nextIdx = b.nextIndex; }
        else obj[key] = parseScalar(valRaw);
        arr.push(obj);
        i = parseMapInto(obj, nextIdx, seqIndent + 2);
      } else { arr.push(parseScalar(after)); i += 1; }
    }
    return { value: arr, next: i };
  };
  const parseMapInto = (obj: Record<string, unknown>, start: number, mapIndent: number): number => {
    let i = start;
    while ((i = nextLine(i)) < rawLines.length) {
      const info = infoAt(i);
      if (info.indent !== mapIndent) break;
      const colon = findUnquotedColon(info.text);
      if (colon < 0) break;
      const key = String(parseScalar(info.text.slice(0, colon)));
      const valRaw = info.text.slice(colon + 1).trim();
      if (!valRaw) {
        const peek = nextLine(i + 1);
        if (peek < rawLines.length) {
          const p = infoAt(peek);
          if (p.indent > mapIndent || (p.indent === mapIndent && (p.text === "-" || p.text.startsWith("- ")))) {
            const nested = parseNode(peek, p.indent);
            obj[key] = nested.value;
            i = nested.next;
            continue;
          }
        }
        obj[key] = null;
        i += 1;
      } else if (/^[|>][+-]?\d*$/.test(valRaw)) {
        const blk = parseBlockScalar(rawLines, i + 1, mapIndent, valRaw);
        obj[key] = blk.value;
        i = blk.nextIndex;
      } else { obj[key] = parseScalar(valRaw); i += 1; }
    }
    return i;
  };
  return parseNode(0, 0).value;
}

function formatYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  const str = String(value);
  const needsQuote = !str || /^\s|\s$/.test(str) || /^(?:true|false|null|~|yes|no|on|off)$/i.test(str) ||
    /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(str) || /[\n\r\t:#[\]{},&*!|>'"%@`?]/.test(str) || str.startsWith("-");
  return needsQuote ? JSON.stringify(str) : str;
}

function renderMapEntry(key: string, val: unknown, indent: number): string {
  const safeKey = /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
  if (val !== null && typeof val === "object") {
    if (Array.isArray(val) && val.length === 0) return `${safeKey}: []`;
    if (!Array.isArray(val) && Object.entries(val as Record<string, unknown>).every(([, v]) => v === undefined)) return `${safeKey}: {}`;
    return `${safeKey}:\n${serializeYamlNode(val, indent + 2)}`;
  }
  return `${safeKey}: ${formatYamlScalar(val)}`;
}

function serializeYamlNode(value: unknown, indent: number): string {
  const pad = " ".repeat(indent);
  if (value === null || value === undefined || typeof value !== "object") return formatYamlScalar(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return value.map((item) => {
      if (item !== null && typeof item === "object" && !Array.isArray(item)) {
        const entries = Object.entries(item as Record<string, unknown>).filter(([, v]) => v !== undefined);
        if (entries.length === 0) return `${pad}- {}`;
        const [firstKey, firstVal] = entries[0]!;
        const rest = entries.slice(1).map(([k, v]) => `${" ".repeat(indent + 2)}${renderMapEntry(k, v, indent + 2)}`);
        return [`${pad}- ${renderMapEntry(firstKey, firstVal, indent + 2)}`, ...rest].join("\n");
      }
      return Array.isArray(item) && item.length > 0 ? `${pad}-\n${serializeYamlNode(item, indent + 2)}` : `${pad}- ${formatYamlScalar(item)}`;
    }).join("\n");
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
  return entries.length === 0 ? "{}" : entries.map(([k, v]) => `${pad}${renderMapEntry(k, v, indent)}`).join("\n");
}

export const stringifyYaml = (value: unknown): string => `${serializeYamlNode(value, 0)}\n`;

// --- Store Loading, Validation, Anti-Leakage & CRUD ---

async function readYamlFile(filePath: string): Promise<unknown | null> {
  try { return parseYamlOrJson(await readFile(filePath, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new CliError(`Failed to read ${filePath}: ${error instanceof Error ? error.message : String(error)}`, 2);
  }
}

function extractList<T>(payload: unknown, key: "cases" | "exemplars"): { items: T[]; deletedIds: string[]; rubrics: unknown[] } {
  if (!payload) return { items: [], deletedIds: [], rubrics: [] };
  if (Array.isArray(payload)) return { items: payload as T[], deletedIds: [], rubrics: [] };
  if (typeof payload === "object") {
    const rec = payload as Record<string, unknown>;
    return {
      items: Array.isArray(rec[key]) ? (rec[key] as T[]) : [],
      deletedIds: Array.isArray(rec.deletedIds) ? rec.deletedIds.filter((v): v is string => typeof v === "string") : [],
      rubrics: Array.isArray(rec.rubrics) ? rec.rubrics : [],
    };
  }
  return { items: [], deletedIds: [], rubrics: [] };
}

function mergeById<T extends { id: string }>(repoItems: T[], userItems: T[], deletedIds: string[]): Array<StoredEntry<T>> {
  const deleted = new Set(deletedIds);
  const repoIds = new Set(repoItems.map((i) => i.id));
  const map = new Map<string, StoredEntry<T>>();
  for (const item of repoItems) if (item?.id && !deleted.has(item.id)) map.set(item.id, { item, source: "repo" });
  for (const item of userItems) if (item?.id) map.set(item.id, { item, source: repoIds.has(item.id) ? "user_override" : "user" });
  return [...map.values()];
}

async function readRepoCases(repoRoot: string | null, suite: EvalSuiteName): Promise<EvalCase[]> {
  if (!repoRoot) return [];
  const dir = repoCasesDir(repoRoot, suite);
  let files: string[];
  try { files = (await readdir(dir)).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml")).sort(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const all: EvalCase[] = [];
  for (const file of files) all.push(...extractList<EvalCase>(await readYamlFile(path.join(dir, file)), "cases").items);
  return all;
}

export async function loadMergedCases(ctx: EvalStoreContext, suite: EvalSuiteName): Promise<Array<StoredEntry<EvalCase>>> {
  const repoCases = await readRepoCases(ctx.repoRoot, suite);
  const user = extractList<EvalCase>(await readYamlFile(userCasesPath(ctx.evalHome, suite)), "cases");
  return mergeById(repoCases, user.items, user.deletedIds);
}

export async function loadMergedExemplars(ctx: EvalStoreContext, suite: EvalSuiteName): Promise<Array<StoredEntry<EvalExemplar>>> {
  const repo = extractList<EvalExemplar>(ctx.repoRoot ? await readYamlFile(repoExemplarsPath(ctx.repoRoot, suite)) : null, "exemplars");
  const user = extractList<EvalExemplar>(await readYamlFile(userExemplarsPath(ctx.evalHome, suite)), "exemplars");
  return mergeById(repo.items, user.items, user.deletedIds);
}

export function validateEvalCase(item: EvalCase, expectedSuite: EvalSuiteName): void {
  sanitizeIdSegment(item.id);
  if (item.suite !== expectedSuite) throw new CliError(`Case suite "${item.suite}" does not match --suite "${expectedSuite}"`, 2);
  if (!(EVAL_EXECUTION_KINDS as readonly string[]).includes(item.executionKind)) throw new CliError(`Invalid executionKind "${item.executionKind}".`, 2);
  if (!item.group || typeof item.group !== "string") throw new CliError("Case requires a non-empty group", 2);
  if (!(EVAL_SPLITS as readonly string[]).includes(item.split)) throw new CliError(`Invalid split "${item.split}". Expected: ${EVAL_SPLITS.join("|")}`, 2);
  if (!(EVAL_ORIGINS as readonly string[]).includes(item.origin)) throw new CliError(`Invalid origin "${item.origin}".`, 2);
  if (!Array.isArray(item.capabilityTags) || item.capabilityTags.some((t) => typeof t !== "string")) throw new CliError("Case capabilityTags must be string[]", 2);
  if (typeof item.rationale !== "string" || !item.rationale.trim()) throw new CliError("Case requires a non-empty rationale (--rationale or --file/--stdin)", 2);
  if (!item.input || typeof item.input !== "object" || Array.isArray(item.input)) throw new CliError("Case input must be an object", 2);
  if (!item.expected || typeof item.expected !== "object" || Array.isArray(item.expected)) throw new CliError("Case expected must be an object", 2);
}

export function validateEvalExemplar(item: EvalExemplar, expectedSuite: EvalSuiteName): void {
  sanitizeIdSegment(item.id);
  if (item.suite !== expectedSuite) throw new CliError(`Exemplar suite "${item.suite}" does not match --suite "${expectedSuite}"`, 2);
  if (!item.dimension || typeof item.dimension !== "string") throw new CliError("Exemplar requires --dimension", 2);
  if (!(EXEMPLAR_POLARITIES as readonly string[]).includes(item.polarity)) throw new CliError(`Invalid polarity "${item.polarity}". Expected: positive|negative`, 2);
  if (!item.sourceGroup || typeof item.sourceGroup !== "string") throw new CliError("Exemplar requires --source-group", 2);
  if (!item.inputSummary || typeof item.inputSummary !== "string") throw new CliError("Exemplar requires --input-summary", 2);
  if (!item.candidateOutput || typeof item.candidateOutput !== "string") throw new CliError("Exemplar requires --candidate-output", 2);
  if (!Number.isInteger(item.expectedScore) || item.expectedScore < 1 || item.expectedScore > 4) throw new CliError("--expected-score must be an integer 1..4", 2);
  if (!(EXEMPLAR_VERDICTS as readonly string[]).includes(item.expectedVerdict)) throw new CliError(`Invalid --expected-verdict "${item.expectedVerdict}". Expected: pass|fail|veto_fail`, 2);
  if (!item.reason || typeof item.reason !== "string") throw new CliError("Exemplar requires --reason", 2);
}

export function assertNoAntiLeakage(suite: EvalSuiteName, cases: EvalCase[], exemplars: EvalExemplar[]): void {
  const regressionGroups = new Map<string, string[]>();
  for (const c of cases) {
    if (c.split !== "regression") continue;
    regressionGroups.set(c.group, [...(regressionGroups.get(c.group) ?? []), c.id]);
  }
  for (const ex of exemplars) {
    const conflicting = regressionGroups.get(ex.sourceGroup);
    if (conflicting?.length) {
      throw new CliError(
        `Anti-leakage violation: exemplar "${ex.id}" sourceGroup "${ex.sourceGroup}" overlaps active regression case(s): ${conflicting.join(", ")}. ` +
          `Change the case split first (rw eval case update ${conflicting[0]} --suite ${suite} --split calibration) or delete it.`,
        2,
      );
    }
  }
}

export async function saveCase(ctx: EvalStoreContext, item: EvalCase, opts: { repo?: boolean; mode: "add" | "update" }): Promise<{ filePath: string; item: EvalCase }> {
  validateEvalCase(item, item.suite);
  const existing = (await loadMergedCases(ctx, item.suite)).map((e) => e.item);
  const exists = existing.some((c) => c.id === item.id);
  if (opts.mode === "add" && exists) throw new CliError(`Case "${item.id}" already exists in suite "${item.suite}". Use update instead.`, 2);
  if (opts.mode === "update" && !exists) throw new CliError(`Case "${item.id}" not found in suite "${item.suite}".`, 2);
  const nextCases = opts.mode === "add" ? [...existing, item] : existing.map((c) => (c.id === item.id ? item : c));
  assertNoAntiLeakage(item.suite, nextCases, (await loadMergedExemplars(ctx, item.suite)).map((e) => e.item));

  if (opts.repo && !ctx.repoRoot) throw new CliError("Cannot use --repo outside a Runweave repository", 2);
  const targetPath = opts.repo ? path.join(repoCasesDir(ctx.repoRoot!, item.suite), "live-scenarios.yaml") : userCasesPath(ctx.evalHome, item.suite);
  const current = extractList<EvalCase>(await readYamlFile(targetPath), "cases");
  const updated = current.items.some((c) => c.id === item.id) ? current.items.map((c) => (c.id === item.id ? item : c)) : [...current.items, item];
  const deletedIds = opts.repo ? [] : current.deletedIds.filter((id) => id !== item.id);
  await atomicWriteFile(targetPath, stringifyYaml({ suite: item.suite, cases: updated, ...(deletedIds.length ? { deletedIds } : {}) }), !opts.repo);
  return { filePath: targetPath, item };
}

export async function deleteCase(ctx: EvalStoreContext, suite: EvalSuiteName, caseId: string, opts: { repo?: boolean }): Promise<{ deleted: true; tombstoned: boolean; filePath: string }> {
  sanitizeIdSegment(caseId);
  if (!(await loadMergedCases(ctx, suite)).some((e) => e.item.id === caseId)) throw new CliError(`Case "${caseId}" not found in suite "${suite}".`, 2);
  if (opts.repo) {
    if (!ctx.repoRoot) throw new CliError("Cannot use --repo outside a Runweave repository", 2);
    const targetPath = path.join(repoCasesDir(ctx.repoRoot, suite), "live-scenarios.yaml");
    const current = extractList<EvalCase>(await readYamlFile(targetPath), "cases");
    const filtered = current.items.filter((c) => c.id !== caseId);
    if (filtered.length === current.items.length) throw new CliError(`Case "${caseId}" is not in ${targetPath}`, 2);
    await atomicWriteFile(targetPath, stringifyYaml({ suite, cases: filtered }), false);
    return { deleted: true, tombstoned: false, filePath: targetPath };
  }
  const inRepo = (await readRepoCases(ctx.repoRoot, suite)).some((c) => c.id === caseId);
  const targetPath = userCasesPath(ctx.evalHome, suite);
  const current = extractList<EvalCase>(await readYamlFile(targetPath), "cases");
  const deletedIds = inRepo ? [...new Set([...current.deletedIds, caseId])] : current.deletedIds;
  await atomicWriteFile(targetPath, stringifyYaml({ suite, cases: current.items.filter((c) => c.id !== caseId), ...(deletedIds.length ? { deletedIds } : {}) }), true);
  return { deleted: true, tombstoned: inRepo, filePath: targetPath };
}

export async function saveExemplar(ctx: EvalStoreContext, item: EvalExemplar, opts: { repo?: boolean; mode: "add" | "update" }): Promise<{ filePath: string; item: EvalExemplar }> {
  validateEvalExemplar(item, item.suite);
  const existing = (await loadMergedExemplars(ctx, item.suite)).map((e) => e.item);
  const exists = existing.some((e) => e.id === item.id);
  if (opts.mode === "add" && exists) throw new CliError(`Exemplar "${item.id}" already exists in suite "${item.suite}". Use update instead.`, 2);
  if (opts.mode === "update" && !exists) throw new CliError(`Exemplar "${item.id}" not found in suite "${item.suite}".`, 2);
  const next = opts.mode === "add" ? [...existing, item] : existing.map((e) => (e.id === item.id ? item : e));
  assertNoAntiLeakage(item.suite, (await loadMergedCases(ctx, item.suite)).map((e) => e.item), next);

  if (opts.repo && !ctx.repoRoot) throw new CliError("Cannot use --repo outside a Runweave repository", 2);
  const targetPath = opts.repo ? repoExemplarsPath(ctx.repoRoot!, item.suite) : userExemplarsPath(ctx.evalHome, item.suite);
  const current = extractList<EvalExemplar>(await readYamlFile(targetPath), "exemplars");
  const updated = current.items.some((e) => e.id === item.id) ? current.items.map((e) => (e.id === item.id ? item : e)) : [...current.items, item];
  const deletedIds = opts.repo ? [] : current.deletedIds.filter((id) => id !== item.id);
  await atomicWriteFile(
    targetPath,
    stringifyYaml({ suite: item.suite, ...(current.rubrics.length ? { rubrics: current.rubrics } : {}), exemplars: updated, ...(deletedIds.length ? { deletedIds } : {}) }),
    !opts.repo,
  );
  return { filePath: targetPath, item };
}

export async function deleteExemplar(ctx: EvalStoreContext, suite: EvalSuiteName, exemplarId: string, opts: { repo?: boolean }): Promise<{ deleted: true; tombstoned: boolean; filePath: string }> {
  sanitizeIdSegment(exemplarId);
  if (!(await loadMergedExemplars(ctx, suite)).some((e) => e.item.id === exemplarId)) throw new CliError(`Exemplar "${exemplarId}" not found in suite "${suite}".`, 2);
  if (opts.repo) {
    if (!ctx.repoRoot) throw new CliError("Cannot use --repo outside a Runweave repository", 2);
    const targetPath = repoExemplarsPath(ctx.repoRoot, suite);
    const current = extractList<EvalExemplar>(await readYamlFile(targetPath), "exemplars");
    const filtered = current.items.filter((e) => e.id !== exemplarId);
    if (filtered.length === current.items.length) throw new CliError(`Exemplar "${exemplarId}" is not in ${targetPath}`, 2);
    await atomicWriteFile(targetPath, stringifyYaml({ suite, ...(current.rubrics.length ? { rubrics: current.rubrics } : {}), exemplars: filtered }), false);
    return { deleted: true, tombstoned: false, filePath: targetPath };
  }
  const inRepo = extractList<EvalExemplar>(ctx.repoRoot ? await readYamlFile(repoExemplarsPath(ctx.repoRoot, suite)) : null, "exemplars").items.some((e) => e.id === exemplarId);
  const targetPath = userExemplarsPath(ctx.evalHome, suite);
  const current = extractList<EvalExemplar>(await readYamlFile(targetPath), "exemplars");
  const deletedIds = inRepo ? [...new Set([...current.deletedIds, exemplarId])] : current.deletedIds;
  await atomicWriteFile(
    targetPath,
    stringifyYaml({ suite, ...(current.rubrics.length ? { rubrics: current.rubrics } : {}), exemplars: current.items.filter((e) => e.id !== exemplarId), ...(deletedIds.length ? { deletedIds } : {}) }),
    true,
  );
  return { deleted: true, tombstoned: inRepo, filePath: targetPath };
}

async function readJsonOptional(filePath: string): Promise<Record<string, unknown> | null> {
  try { return JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>; }
  catch { return null; }
}

function normalizeTerminalStateRunEntry(
  runId: string,
  runDir: string,
  summary: Record<string, unknown>,
): Record<string, unknown> {
  const counts = (summary.counts ?? null) as Record<string, unknown> | null;
  const failed = typeof counts?.failed === "number" ? counts.failed : 0;
  const inconclusive = typeof counts?.inconclusive === "number" ? counts.inconclusive : 0;
  const passed = typeof counts?.passed === "number" ? counts.passed : 0;
  const executed = typeof counts?.executedTrials === "number" ? counts.executedTrials : passed + failed;
  const unmetPass3 = Array.isArray(summary.unmetPass3Scenarios) ? summary.unmetPass3Scenarios : [];
  const vetoRates = (summary.vetoRates ?? null) as Record<string, unknown> | null;
  const vetoTriggered = Boolean(
    vetoRates &&
      ((typeof vetoRates.stuck_terminal_state_rate === "number" && vetoRates.stuck_terminal_state_rate > 0) ||
        (typeof vetoRates.cross_scope_contamination_rate === "number" && vetoRates.cross_scope_contamination_rate > 0) ||
        (typeof vetoRates.identity_loss_rate === "number" && vetoRates.identity_loss_rate > 0)),
  );
  const overallPassed = executed > 0 && failed === 0 && inconclusive === 0 && unmetPass3.length === 0 && !vetoTriggered;
  return {
    runId: (summary.runId ?? runId) as string,
    suite: "terminal-state",
    mode: (summary.mode ?? "unknown") as string,
    createdAt: (summary.completedAt ?? null) as string | null,
    overallPassed,
    vetoTriggered,
    counts,
    runDir,
  };
}

export async function listEvalRuns(evalHome: string, opts: { suite?: RunEvalSuiteName; limit?: number }): Promise<Array<Record<string, unknown>>> {
  const results: Array<Record<string, unknown>> = [];
  if (!opts.suite || opts.suite !== "terminal-state") {
    const dir = path.join(evalHome, "runs");
    let entries: string[] = [];
    try { entries = (await readdir(dir)).sort().reverse(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    for (const name of entries) {
      const runDir = path.join(dir, name);
      const manifest = await readJsonOptional(path.join(runDir, "manifest.json"));
      const summary = await readJsonOptional(path.join(runDir, "summary.json"));
      if (!manifest && !summary) continue;
      const runSuite = (manifest?.suite ?? summary?.suite) as string | undefined;
      if (opts.suite && runSuite !== opts.suite && !(Array.isArray(manifest?.suitesIncluded) && manifest.suitesIncluded.includes(opts.suite))) continue;
      results.push({
        runId: (manifest?.runId ?? summary?.runId ?? name) as string,
        suite: runSuite ?? "unknown",
        mode: (manifest?.mode ?? summary?.mode ?? "unknown") as string,
        createdAt: (manifest?.createdAt ?? summary?.generatedAt ?? null) as string | null,
        overallPassed: typeof summary?.overallPassed === "boolean" ? summary.overallPassed : null,
        vetoTriggered: typeof summary?.vetoTriggered === "boolean" ? summary.vetoTriggered : null,
        counts: summary?.counts ?? null,
        runDir,
      });
    }
  }
  if (!opts.suite || opts.suite === "terminal-state") {
    const tsDir = path.join(evalHome, "terminal-state", "runs");
    let tsEntries: string[] = [];
    try { tsEntries = (await readdir(tsDir)).sort().reverse(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    for (const name of tsEntries) {
      const runDir = path.join(tsDir, name);
      const summary = await readJsonOptional(path.join(runDir, "summary.json"));
      if (!summary) continue;
      results.push(normalizeTerminalStateRunEntry(name, runDir, summary));
    }
  }
  results.sort((a, b) => String(b.createdAt ?? b.runId ?? "").localeCompare(String(a.createdAt ?? a.runId ?? "")));
  return opts.limit ? results.slice(0, opts.limit) : results;
}

export async function showEvalRun(evalHome: string, runId: string): Promise<Record<string, unknown>> {
  sanitizeIdSegment(runId);
  const candidates = [
    path.join(evalHome, "runs", runId),
    path.join(evalHome, "terminal-state", "runs", runId),
  ];
  for (const runDir of candidates) {
    const manifest = await readJsonOptional(path.join(runDir, "manifest.json"));
    const summary = await readJsonOptional(path.join(runDir, "summary.json"));
    if (manifest || summary) {
      return { runId, runDir, manifest, summary };
    }
  }
  throw new CliError(`Eval run "${runId}" not found under ${path.join(evalHome, "runs")} or ${path.join(evalHome, "terminal-state", "runs")}`, 2);
}
