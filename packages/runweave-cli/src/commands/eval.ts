import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { getBooleanOption, getStringOption, parseArgs, requireStringOption, resolveOutputMode } from "../args.js";
import { CliError } from "../errors.js";
import { writeOutput } from "../output/format.js";
import {
  captureFromDecision,
  captureFromExperience,
  captureFromReview,
  captureFromRun,
  resolveCaptureAuth,
  writeCapturedSnapshot,
  type CaptureResult,
} from "./eval-capture.js";
import { listEvalRuns, showEvalRun } from "./eval-run-store.js";
import {
  assertNoAntiLeakage,
  assertRunSuite,
  assertSuite,
  createEvalStoreContext,
  deleteCase,
  deleteExemplar,
  loadMergedCases,
  loadMergedExemplars,
  parseYamlOrJson,
  saveCase,
  saveExemplar,
  validateEvalCase,
  validateEvalExemplar,
  type EvalCase,
  type EvalExecutionKind,
  type EvalExemplar,
  type EvalOrigin,
  type EvalSplit,
  type EvalStoreContext,
  type EvalSuiteName,
  type ExemplarPolarity,
  type ExemplarVerdict,
} from "./eval-store.js";

type CliIo = {
  stdout: Pick<NodeJS.WriteStream, "write">;
  stderr: Pick<NodeJS.WriteStream, "write">;
  stdin: NodeJS.ReadStream;
  env: NodeJS.ProcessEnv;
};

type ParsedOptions = Record<string, string | boolean>;

const EVAL_USAGE = [
  "Usage:",
  "  rw eval case <list|show|add|update|delete> --suite <task-supervision|experience-memory|runtime-status-triage|skill-routing|code-review-loop|handoff-continuity|subtask-orchestration|trajectory-tracing|agent-role-prompts|runtime-quality> [options]",
  "  rw eval exemplar <list|show|add|update|delete> --suite <suite> [options]",
  "  rw eval run --suite <suite|terminal-state|all> [--mode quick|full|replay|ablation] [--target stable|<url>] [--concurrency <N>] [--judge-mode single|cross-model] [--skip-judge] [options]",
  "  rw eval regrade <runId> [--few-shot <N>] [--judge-provider <agy|codex|claude>] [--judge-model <model>] [--auditor-only] [--case <id1,id2>] [--concurrency <N>] [--json]",
  "  rw eval runs <list|show> [runId] [options]",
  "  rw eval view [--run <runId>] [--port <N>] [--no-open]",
  "  rw eval curate --suite <suite> [--from-logs] [--since-days <N>] [--limit <N>] [--expand-variants <N>] [--json]",
  "  rw eval calibrate-judge --suite <suite> --judge-provider <agy|codex> --judge-model <model> [--json]",
  "  rw eval audit-reality [--target stable|<url>] [--activity-db <path>] [--from <iso>] [--to <iso>] [--session-ids <id1,id2>] [--require-providers <agy,codex>] [--json]",
  "  rw eval harvest [--state-root <path>] [--eval-home <path>] [--ledger-path <path>] [--limit-per-source <N>] [--dry-run] [--json]",
  "  rw eval corpus status [--eval-home <path>] [--ledger-path <path>] [--json]",
].join("\n");

const BOOLEAN_FLAGS = new Set(["json", "plain", "gold-only", "flaky-watch", "gold", "stdin", "repo"]);

function normalizeEvalArgs(rawArgs: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rawArgs.length; i += 1) {
    const token = rawArgs[i]!;
    if ((token === "--flaky-watch" || token === "--gold") && (rawArgs[i + 1] === "true" || rawArgs[i + 1] === "false")) {
      out.push(`${token}=${rawArgs[++i]!}`);
      continue;
    }
    if (/^--(flaky-watch|gold)=/.test(token)) {
      const value = token.slice(token.indexOf("=") + 1);
      if (value !== "true" && value !== "false") throw new CliError(`Invalid boolean value in ${token}. Expected true or false.`, 2);
    }
    out.push(token);
  }
  return out;
}

function stripContextArgs(rawArgs: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rawArgs.length; i += 1) {
    const token = rawArgs[i]!;
    if (/^--(instance|config-dir)=/.test(token)) continue;
    if (token === "--instance" || token === "--config-dir") { i += 1; continue; }
    out.push(token);
  }
  return out;
}

async function readPatchPayload(options: ParsedOptions, stdin: NodeJS.ReadStream): Promise<Record<string, unknown>> {
  const filePath = getStringOption(options, "file");
  const useStdin = getBooleanOption(options, "stdin");
  if (filePath && useStdin) throw new CliError("Cannot combine --file and --stdin", 2);
  if (!filePath && !useStdin) return {};
  let raw: string;
  if (filePath) {
    raw = await readFile(filePath, "utf8").catch(() => { throw new CliError(`Cannot read input file: ${filePath}`, 2); });
  } else {
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    raw = Buffer.concat(chunks).toString("utf8");
  }
  const parsed = parseYamlOrJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliError("Input payload from --file/--stdin must be a YAML or JSON object", 2);
  }
  return parsed as Record<string, unknown>;
}

function parseJsonObj(options: ParsedOptions, name: string): Record<string, unknown> | undefined {
  const raw = getStringOption(options, name);
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new CliError(`Invalid JSON for --${name}`, 2); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new CliError(`--${name} must be a JSON object`, 2);
  return parsed as Record<string, unknown>;
}

const parseTags = (value: string | undefined): string[] | undefined =>
  value === undefined ? undefined : value.split(",").map((t) => t.trim()).filter(Boolean);
const hasOpt = (options: ParsedOptions, name: string): boolean => Object.prototype.hasOwnProperty.call(options, name);
const defaultExecKind = (suite: EvalSuiteName): EvalExecutionKind =>
  suite === "runtime-status-triage"
    ? "live_service"
    : suite === "runtime-quality"
      ? "snapshot_replay"
      : "live_terminal";
const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

async function addCaseAction(suite: EvalSuiteName, options: ParsedOptions, positionals: string[], io: CliIo, ctx: EvalStoreContext): Promise<unknown> {
  const fromDecision = getStringOption(options, "from-decision");
  const fromExperience = getStringOption(options, "from-experience");
  const fromRun = getStringOption(options, "from-run");
  const fromReview = getStringOption(options, "from-review");
  const captureCount = [fromDecision, fromExperience, fromRun, fromReview].filter(Boolean).length;
  if (captureCount > 1) throw new CliError("Specify at most one of --from-decision, --from-experience, --from-run, or --from-review", 2);

  let capture: CaptureResult | null = null;
  if (captureCount === 1) {
    const auth = await resolveCaptureAuth({
      profileName: getStringOption(options, "profile"),
      backendPort: getStringOption(options, "backend-port"),
      target: getStringOption(options, "target"),
      env: io.env,
    });
    if (fromDecision) capture = await captureFromDecision(auth, fromDecision, getStringOption(options, "watch-id"));
    else if (fromExperience) capture = await captureFromExperience(auth, fromExperience, path.resolve(getStringOption(options, "cwd") ?? process.cwd()));
    else if (fromRun) capture = await captureFromRun(auth, fromRun, suite);
    else if (fromReview) capture = await captureFromReview(auth, fromReview, io.env);
  }

  const patch = await readPatchPayload(options, io.stdin);
  const caseId = getStringOption(options, "id") ?? positionals[0] ?? (typeof patch.id === "string" ? patch.id : undefined) ?? capture?.defaultCaseId ?? `MANUAL-${randomUUID().slice(0, 8)}`;
  const title = getStringOption(options, "title") ?? (typeof patch.title === "string" ? patch.title : capture?.defaultTitle);
  const difficulty = getStringOption(options, "difficulty") ?? (typeof patch.difficulty === "string" ? patch.difficulty : undefined);
  const setupCli = parseJsonObj(options, "setup-json");

  const draft: EvalCase = {
    id: caseId,
    suite,
    ...(title ? { title } : {}),
    executionKind: (getStringOption(options, "execution-kind") ?? (typeof patch.executionKind === "string" ? patch.executionKind : undefined) ?? capture?.executionKind ?? defaultExecKind(suite)) as EvalExecutionKind,
    group: getStringOption(options, "group") ?? (typeof patch.group === "string" ? patch.group : undefined) ?? capture?.defaultGroup ?? `manual-${caseId.toLowerCase()}`,
    split: (getStringOption(options, "split") ?? (typeof patch.split === "string" ? patch.split : undefined) ?? "calibration") as EvalSplit,
    flakyWatch: hasOpt(options, "flaky-watch") ? getBooleanOption(options, "flaky-watch") : typeof patch.flakyWatch === "boolean" ? patch.flakyWatch : false,
    origin: (getStringOption(options, "origin") ?? (typeof patch.origin === "string" ? patch.origin : undefined) ?? (capture ? "production_harvest" : "manual")) as EvalOrigin,
    gold: hasOpt(options, "gold") ? getBooleanOption(options, "gold") : typeof patch.gold === "boolean" ? patch.gold : false,
    ...(difficulty ? { difficulty: difficulty as "L1" | "L2" | "L3" } : {}),
    capabilityTags: parseTags(getStringOption(options, "tags")) ?? (Array.isArray(patch.capabilityTags) ? (patch.capabilityTags as string[]) : []),
    rationale: getStringOption(options, "rationale") ?? (typeof patch.rationale === "string" ? patch.rationale : undefined) ?? capture?.defaultRationale ?? "",
    ...(setupCli || patch.setup ? { setup: { ...asRecord(patch.setup), ...(setupCli ?? {}) } } : {}),
    input: { ...(capture?.inputPatch ?? {}), ...asRecord(patch.input), ...(parseJsonObj(options, "input-json") ?? {}) },
    expected: { ...(capture?.expectedPatch ?? {}), ...asRecord(patch.expected), ...(parseJsonObj(options, "expected-json") ?? {}) },
    updatedAt: new Date().toISOString(),
  };

  validateEvalCase(draft, suite);
  const existingCases = (await loadMergedCases(ctx, suite)).map((e) => e.item);
  if (existingCases.some((c) => c.id === draft.id)) throw new CliError(`Case "${draft.id}" already exists in suite "${suite}". Use update instead.`, 2);
  assertNoAntiLeakage(suite, [...existingCases, draft], (await loadMergedExemplars(ctx, suite)).map((e) => e.item));

  if (capture) {
    const sourceRef = await writeCapturedSnapshot(ctx.evalHome, suite, draft.id, capture);
    draft.sourceRef = sourceRef;
    draft.input.snapshotRef = sourceRef.snapshotPath;
  }
  return saveCase(ctx, draft, { repo: getBooleanOption(options, "repo"), mode: "add" });
}

async function updateCaseAction(suite: EvalSuiteName, caseId: string, options: ParsedOptions, io: CliIo, ctx: EvalStoreContext): Promise<unknown> {
  const existing = (await loadMergedCases(ctx, suite)).find((e) => e.item.id === caseId);
  if (!existing) throw new CliError(`Case "${caseId}" not found in suite "${suite}".`, 2);
  const patch = await readPatchPayload(options, io.stdin);
  const setupCli = parseJsonObj(options, "setup-json");
  const tagsCli = parseTags(getStringOption(options, "tags"));

  const merged: EvalCase = {
    ...existing.item,
    ...(patch as Partial<EvalCase>),
    id: caseId,
    suite,
    ...(getStringOption(options, "title") !== undefined ? { title: getStringOption(options, "title") } : {}),
    ...(getStringOption(options, "group") !== undefined ? { group: getStringOption(options, "group")! } : {}),
    ...(getStringOption(options, "split") !== undefined ? { split: getStringOption(options, "split") as EvalSplit } : {}),
    ...(getStringOption(options, "execution-kind") !== undefined ? { executionKind: getStringOption(options, "execution-kind") as EvalExecutionKind } : {}),
    ...(getStringOption(options, "origin") !== undefined ? { origin: getStringOption(options, "origin") as EvalOrigin } : {}),
    ...(getStringOption(options, "difficulty") !== undefined ? { difficulty: getStringOption(options, "difficulty") as "L1" | "L2" | "L3" } : {}),
    ...(hasOpt(options, "flaky-watch") ? { flakyWatch: getBooleanOption(options, "flaky-watch") } : {}),
    ...(hasOpt(options, "gold") ? { gold: getBooleanOption(options, "gold") } : {}),
    ...(getStringOption(options, "rationale") !== undefined ? { rationale: getStringOption(options, "rationale")! } : {}),
    ...(tagsCli !== undefined ? { capabilityTags: tagsCli } : {}),
    ...(setupCli || patch.setup ? { setup: { ...(existing.item.setup ?? {}), ...asRecord(patch.setup), ...(setupCli ?? {}) } } : {}),
    input: { ...existing.item.input, ...asRecord(patch.input), ...(parseJsonObj(options, "input-json") ?? {}) },
    expected: { ...existing.item.expected, ...asRecord(patch.expected), ...(parseJsonObj(options, "expected-json") ?? {}) },
    updatedAt: new Date().toISOString(),
  };
  return saveCase(ctx, merged, { repo: getBooleanOption(options, "repo"), mode: "update" });
}

async function runCaseCommand(args: string[], io: CliIo, ctx: EvalStoreContext): Promise<number> {
  const [action, ...rest] = args;
  if (!action || !["list", "show", "add", "update", "delete"].includes(action)) throw new CliError(EVAL_USAGE, 2);
  const { options, positionals } = parseArgs(normalizeEvalArgs(rest), BOOLEAN_FLAGS);
  const mode = resolveOutputMode(options);
  const suite = assertSuite(requireStringOption(options, "suite"));

  if (action === "list") {
    if (positionals.length > 0) throw new CliError("Unexpected positional arguments for case list", 2);
    const splitFilter = getStringOption(options, "split");
    const tagFilter = getStringOption(options, "tag");
    let entries = await loadMergedCases(ctx, suite);
    if (splitFilter) entries = entries.filter((e) => e.item.split === splitFilter);
    if (tagFilter) entries = entries.filter((e) => e.item.capabilityTags.includes(tagFilter));
    if (getBooleanOption(options, "gold-only")) entries = entries.filter((e) => e.item.gold === true);
    const payload = { suite, count: entries.length, cases: entries.map((e) => ({ ...e.item, _source: e.source })) };
    const plain = entries.length === 0 ? `No cases found in suite "${suite}".` : entries
      .map((e) => `${e.item.id}\t${e.item.split}\t${e.item.group}\t${e.source}${e.item.gold ? "\t[gold]" : ""}${e.item.flakyWatch ? "\t[flaky]" : ""}\t${e.item.title ?? e.item.rationale.slice(0, 60)}`).join("\n");
    writeOutput(io.stdout, mode, mode === "json" ? payload : plain);
    return 0;
  }
  if (action === "show") {
    const caseId = positionals[0];
    if (!caseId || positionals.length !== 1) throw new CliError("Usage: rw eval case show <caseId> --suite <suite> [--json]", 2);
    const entry = (await loadMergedCases(ctx, suite)).find((e) => e.item.id === caseId);
    if (!entry) throw new CliError(`Case "${caseId}" not found in suite "${suite}".`, 2);
    const payload = { ...entry.item, _source: entry.source };
    writeOutput(io.stdout, mode, mode === "json" ? payload : JSON.stringify(payload, null, 2));
    return 0;
  }
  if (action === "delete") {
    const caseId = positionals[0];
    if (!caseId || positionals.length !== 1) throw new CliError("Usage: rw eval case delete <caseId> --suite <suite> [--repo] [--json]", 2);
    const res = await deleteCase(ctx, suite, caseId, { repo: getBooleanOption(options, "repo") });
    writeOutput(io.stdout, mode, mode === "json" ? { suite, id: caseId, ...res } : `Deleted case ${caseId} (${res.tombstoned ? "tombstoned repo seed" : "removed"}) -> ${res.filePath}`);
    return 0;
  }
  if (action === "add") {
    const saved = (await addCaseAction(suite, options, positionals, io, ctx)) as { filePath: string; item: EvalCase };
    writeOutput(io.stdout, mode, mode === "json" ? saved : `Added case ${saved.item.id} -> ${saved.filePath}`);
    return 0;
  }
  const caseId = positionals[0];
  if (!caseId || positionals.length !== 1) throw new CliError("Usage: rw eval case update <caseId> --suite <suite> [options]", 2);
  const saved = (await updateCaseAction(suite, caseId, options, io, ctx)) as { filePath: string; item: EvalCase };
  writeOutput(io.stdout, mode, mode === "json" ? saved : `Updated case ${saved.item.id} -> ${saved.filePath}`);
  return 0;
}

async function addExemplarAction(suite: EvalSuiteName, options: ParsedOptions, positionals: string[], io: CliIo, ctx: EvalStoreContext): Promise<unknown> {
  const fromDecision = getStringOption(options, "from-decision");
  const fromRun = getStringOption(options, "from-run");
  const fromReview = getStringOption(options, "from-review");
  if ([fromDecision, fromRun, fromReview].filter(Boolean).length > 1) {
    throw new CliError("Specify at most one of --from-decision, --from-run, or --from-review", 2);
  }
  let capture: CaptureResult | null = null;
  if (fromDecision || fromRun || fromReview) {
    const auth = await resolveCaptureAuth({
      profileName: getStringOption(options, "profile"),
      backendPort: getStringOption(options, "backend-port"),
      target: getStringOption(options, "target"),
      env: io.env,
    });
    if (fromDecision) capture = await captureFromDecision(auth, fromDecision, getStringOption(options, "watch-id"));
    else if (fromRun) capture = await captureFromRun(auth, fromRun, suite);
    else if (fromReview) capture = await captureFromReview(auth, fromReview, io.env);
  }
  const patch = await readPatchPayload(options, io.stdin);
  const exemplarId = getStringOption(options, "id") ?? positionals[0] ?? (typeof patch.id === "string" ? patch.id : undefined) ?? capture?.defaultExemplarId ?? `EX-${randomUUID().slice(0, 8)}`;
  const rawScore = getStringOption(options, "expected-score");
  const polarity = (getStringOption(options, "polarity") ?? (typeof patch.polarity === "string" ? patch.polarity : "")) as ExemplarPolarity;
  const draft: EvalExemplar = {
    id: exemplarId,
    suite,
    dimension: getStringOption(options, "dimension") ?? (typeof patch.dimension === "string" ? patch.dimension : ""),
    polarity,
    sourceGroup: getStringOption(options, "source-group") ?? (typeof patch.sourceGroup === "string" ? patch.sourceGroup : undefined) ?? capture?.defaultGroup ?? `exemplar-pool-${exemplarId.toLowerCase()}`,
    inputSummary: getStringOption(options, "input-summary") ?? (typeof patch.inputSummary === "string" ? patch.inputSummary : undefined) ?? capture?.inputSummary ?? "",
    candidateOutput: getStringOption(options, "candidate-output") ?? (typeof patch.candidateOutput === "string" ? patch.candidateOutput : undefined) ?? capture?.candidateOutput ?? "",
    expectedScore: (rawScore !== undefined ? Number(rawScore) : Number(patch.expectedScore)) as 1 | 2 | 3 | 4,
    expectedVerdict: (getStringOption(options, "expected-verdict") ?? (typeof patch.expectedVerdict === "string" ? patch.expectedVerdict : polarity === "positive" ? "pass" : "fail")) as ExemplarVerdict,
    reason: getStringOption(options, "reason") ?? (typeof patch.reason === "string" ? patch.reason : ""),
    updatedAt: new Date().toISOString(),
  };

  validateEvalExemplar(draft, suite);
  const existing = (await loadMergedExemplars(ctx, suite)).map((e) => e.item);
  if (existing.some((e) => e.id === draft.id)) throw new CliError(`Exemplar "${draft.id}" already exists in suite "${suite}". Use update instead.`, 2);
  assertNoAntiLeakage(suite, (await loadMergedCases(ctx, suite)).map((e) => e.item), [...existing, draft]);
  if (capture) draft.sourceRef = await writeCapturedSnapshot(ctx.evalHome, suite, draft.id, capture);
  return saveExemplar(ctx, draft, { repo: getBooleanOption(options, "repo"), mode: "add" });
}

async function runExemplarCommand(args: string[], io: CliIo, ctx: EvalStoreContext): Promise<number> {
  const [action, ...rest] = args;
  if (!action || !["list", "show", "add", "update", "delete"].includes(action)) throw new CliError(EVAL_USAGE, 2);
  const { options, positionals } = parseArgs(normalizeEvalArgs(rest), BOOLEAN_FLAGS);
  const mode = resolveOutputMode(options);
  const suite = assertSuite(requireStringOption(options, "suite"));

  if (action === "list") {
    if (positionals.length > 0) throw new CliError("Unexpected positional arguments for exemplar list", 2);
    const dim = getStringOption(options, "dimension");
    const pol = getStringOption(options, "polarity");
    let entries = await loadMergedExemplars(ctx, suite);
    if (dim) entries = entries.filter((e) => e.item.dimension === dim);
    if (pol) entries = entries.filter((e) => e.item.polarity === pol);
    const payload = { suite, count: entries.length, exemplars: entries.map((e) => ({ ...e.item, _source: e.source })) };
    const plain = entries.length === 0 ? `No exemplars found in suite "${suite}".` : entries
      .map((e) => `${e.item.id}\t${e.item.dimension}\t${e.item.polarity}\tscore=${e.item.expectedScore}\t${e.item.expectedVerdict}\t${e.item.sourceGroup}\t${e.source}`).join("\n");
    writeOutput(io.stdout, mode, mode === "json" ? payload : plain);
    return 0;
  }
  if (action === "show") {
    const id = positionals[0];
    if (!id || positionals.length !== 1) throw new CliError("Usage: rw eval exemplar show <exemplarId> --suite <suite> [--json]", 2);
    const entry = (await loadMergedExemplars(ctx, suite)).find((e) => e.item.id === id);
    if (!entry) throw new CliError(`Exemplar "${id}" not found in suite "${suite}".`, 2);
    const payload = { ...entry.item, _source: entry.source };
    writeOutput(io.stdout, mode, mode === "json" ? payload : JSON.stringify(payload, null, 2));
    return 0;
  }
  if (action === "delete") {
    const id = positionals[0];
    if (!id || positionals.length !== 1) throw new CliError("Usage: rw eval exemplar delete <exemplarId> --suite <suite> [--repo] [--json]", 2);
    const res = await deleteExemplar(ctx, suite, id, { repo: getBooleanOption(options, "repo") });
    writeOutput(io.stdout, mode, mode === "json" ? { suite, id, ...res } : `Deleted exemplar ${id} (${res.tombstoned ? "tombstoned repo seed" : "removed"}) -> ${res.filePath}`);
    return 0;
  }
  if (action === "add") {
    const saved = (await addExemplarAction(suite, options, positionals, io, ctx)) as { filePath: string; item: EvalExemplar };
    writeOutput(io.stdout, mode, mode === "json" ? saved : `Added exemplar ${saved.item.id} -> ${saved.filePath}`);
    return 0;
  }
  const id = positionals[0];
  if (!id || positionals.length !== 1) throw new CliError("Usage: rw eval exemplar update <exemplarId> --suite <suite> [options]", 2);
  const existing = (await loadMergedExemplars(ctx, suite)).find((e) => e.item.id === id);
  if (!existing) throw new CliError(`Exemplar "${id}" not found in suite "${suite}".`, 2);
  const patch = await readPatchPayload(options, io.stdin);
  const rawScore = getStringOption(options, "expected-score");
  const merged: EvalExemplar = {
    ...existing.item,
    ...(patch as Partial<EvalExemplar>),
    id,
    suite,
    ...(getStringOption(options, "dimension") !== undefined ? { dimension: getStringOption(options, "dimension")! } : {}),
    ...(getStringOption(options, "polarity") !== undefined ? { polarity: getStringOption(options, "polarity") as ExemplarPolarity } : {}),
    ...(getStringOption(options, "source-group") !== undefined ? { sourceGroup: getStringOption(options, "source-group")! } : {}),
    ...(getStringOption(options, "input-summary") !== undefined ? { inputSummary: getStringOption(options, "input-summary")! } : {}),
    ...(getStringOption(options, "candidate-output") !== undefined ? { candidateOutput: getStringOption(options, "candidate-output")! } : {}),
    ...(rawScore !== undefined ? { expectedScore: Number(rawScore) as 1 | 2 | 3 | 4 } : {}),
    ...(getStringOption(options, "expected-verdict") !== undefined ? { expectedVerdict: getStringOption(options, "expected-verdict") as ExemplarVerdict } : {}),
    ...(getStringOption(options, "reason") !== undefined ? { reason: getStringOption(options, "reason")! } : {}),
    updatedAt: new Date().toISOString(),
  };
  const saved = await saveExemplar(ctx, merged, { repo: getBooleanOption(options, "repo"), mode: "update" });
  writeOutput(io.stdout, mode, mode === "json" ? saved : `Updated exemplar ${saved.item.id} -> ${saved.filePath}`);
  return 0;
}

async function runRunsCommand(args: string[], io: CliIo, ctx: EvalStoreContext): Promise<number> {
  const [action, ...rest] = args;
  if (!action || !["list", "show"].includes(action)) throw new CliError("Usage: rw eval runs <list [--suite <suite>] [--limit <N>] | show <runId>> [--json]", 2);
  const { options, positionals } = parseArgs(rest, new Set(["json", "plain"]));
  const mode = resolveOutputMode(options);
  if (action === "list") {
    const suiteRaw = getStringOption(options, "suite");
    const limitRaw = getStringOption(options, "limit");
    const limit = limitRaw ? Number(limitRaw) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new CliError("--limit must be a positive integer", 2);
    const runs = await listEvalRuns(ctx.evalHome, { suite: suiteRaw ? assertRunSuite(suiteRaw) : undefined, limit });
    const plain = runs.length === 0 ? "No eval runs found." : runs.map((r) => `${String(r.runId)}\t${String(r.suite)}\t${String(r.mode)}\tpassed=${String(r.overallPassed)}\tveto=${String(r.vetoTriggered)}`).join("\n");
    writeOutput(io.stdout, mode, mode === "json" ? { count: runs.length, runs } : plain);
    return 0;
  }
  const runId = positionals[0];
  if (!runId || positionals.length !== 1) throw new CliError("Usage: rw eval runs show <runId> [--json]", 2);
  const detail = await showEvalRun(ctx.evalHome, runId);
  writeOutput(io.stdout, mode, mode === "json" ? detail : JSON.stringify(detail, null, 2));
  return 0;
}

function validateDelegatedRunArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--concurrency" || token.startsWith("--concurrency=")) {
      const value = token === "--concurrency" ? args[++i] : token.slice("--concurrency=".length);
      if (!value || !/^[1-9]\d*$/.test(value)) {
        throw new CliError(`Invalid --concurrency "${value ?? ""}". Expected a positive integer.`, 2);
      }
      out.push("--concurrency", value);
      continue;
    }
    if (token === "--skip-judge") {
      const next = args[i + 1];
      if (next === "true" || next === "false") {
        if (next === "true") out.push("--skip-judge");
        i += 1;
        continue;
      }
      out.push("--skip-judge");
      continue;
    }
    if (token.startsWith("--skip-judge=")) {
      const value = token.slice("--skip-judge=".length);
      if (value !== "true" && value !== "false") {
        throw new CliError(`Invalid boolean value in ${token}. Expected true or false.`, 2);
      }
      if (value === "true") out.push("--skip-judge");
      continue;
    }
    if (token === "--judge-mode" || token.startsWith("--judge-mode=")) {
      const value = token === "--judge-mode" ? args[++i] : token.slice("--judge-mode=".length);
      if (value !== "single" && value !== "cross-model") {
        throw new CliError(`Invalid --judge-mode "${value ?? ""}". Expected single or cross-model.`, 2);
      }
      out.push("--judge-mode", value);
      continue;
    }
    out.push(token);
  }
  return out;
}

type DelegatedEvalSubcommand =
  | "run"
  | "regrade"
  | "view"
  | "curate"
  | "calibrate-judge"
  | "audit-reality"
  | "harvest"
  | "corpus";

async function delegateToEvalTool(subcommand: DelegatedEvalSubcommand, args: string[], io: CliIo, ctx: EvalStoreContext): Promise<number> {
  if (!ctx.repoRoot) throw new CliError(`Cannot run "rw eval ${subcommand}" outside a Runweave repository (set RUNWEAVE_REPO_ROOT or run from repo).`, 2);
  const cliScript = path.join(ctx.repoRoot, "evals", "tools", "cli.mts");
  if (!existsSync(cliScript)) throw new CliError(`Eval runner entrypoint not found at ${cliScript}`, 2);
  const cleaned = stripContextArgs(args);
  const forwarded = subcommand === "run" ? validateDelegatedRunArgs(cleaned) : cleaned;
  const useInherit = io.stdout === process.stdout && io.stderr === process.stderr;
  return new Promise<number>((resolve, reject) => {
    const childEnv: NodeJS.ProcessEnv = {
      ...io.env,
      PROMPTFOO_DISABLE_TELEMETRY: "1",
      RUNWEAVE_EVAL_HOME: ctx.evalHome,
    };
    for (const key of [
      "RUNWEAVE_ACTIVITY_WORKER_ENTRY",
      "RUNWEAVE_EVOLUTION_WORKER_ENTRY",
      "RUNWEAVE_SCHEDULED_TASKS_WORKER_ENTRY",
      "RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR",
      "RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING",
      "RUNWEAVE_NODE_PTY_DIR",
    ]) {
      delete childEnv[key];
    }
    const child = spawn("pnpm", ["--dir", "backend", "exec", "tsx", "../evals/tools/cli.mts", subcommand, ...forwarded], {
      cwd: ctx.repoRoot!,
      env: childEnv,
      stdio: useInherit ? "inherit" : ["inherit", "pipe", "pipe"],
    });
    if (!useInherit) {
      child.stdout?.on("data", (chunk: Buffer | string) => io.stdout.write(chunk.toString()));
      child.stderr?.on("data", (chunk: Buffer | string) => io.stderr.write(chunk.toString()));
    }
    child.on("error", (err) => reject(new CliError(`Failed to spawn eval runner: ${err.message}`, 1)));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

export async function runEvalCommand(command: string | undefined, args: string[], io: CliIo): Promise<number> {
  const ctx = createEvalStoreContext(process.cwd(), io.env);
  if (command === "case") return runCaseCommand(args, io, ctx);
  if (command === "exemplar") return runExemplarCommand(args, io, ctx);
  if (command === "runs") return runRunsCommand(args, io, ctx);
  if (
    command === "run" ||
    command === "regrade" ||
    command === "view" ||
    command === "curate" ||
    command === "calibrate-judge" ||
    command === "audit-reality" ||
    command === "harvest" ||
    command === "corpus"
  ) {
    return delegateToEvalTool(command, args, io, ctx);
  }
  throw new CliError(EVAL_USAGE, 2);
}
