import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  EVAL_EXIT_CODES,
  EVAL_SUITES,
  type AntiLeakageViolation,
  type CaseFilePayload,
  type EvalCase,
  type EvalOracleKind,
  type EvalOrigin,
  type EvalRunManifest,
  type EvalSuiteName,
  type EvalTrialRecord,
  type Exemplar,
  type ExemplarFilePayload,
  type ExemplarVerdict,
  type FourDimensionSummary,
  type HoldoutAntiLeakageViolation,
  type JudgeCalibrationAttachment,
  type JudgeCalibrationReport,
  type JudgeCalibrationSample,
  type RubricSpec,
} from "./types.ts";

export class EvalValidationError extends Error {
  readonly exitCode = EVAL_EXIT_CODES.VALIDATION_OR_LEAKAGE_ERROR;
  constructor(
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "EvalValidationError";
  }
}

interface YamlModule {
  parse(text: string): unknown;
  stringify(value: unknown): string;
}

let cachedYaml: YamlModule | null = null;

function loadYamlModule(repoRoot: string): YamlModule {
  if (cachedYaml) return cachedYaml;
  const envHostRepo = process.env.RUNWEAVE_EVAL_HOST_REPO?.trim();
  const npmPkgJson = process.env.npm_package_json?.trim();
  const candidates = [
    path.join(repoRoot, "backend", "package.json"),
    path.join(repoRoot, "package.json"),
    ...(envHostRepo
      ? [
          path.join(envHostRepo, "backend", "package.json"),
          path.join(envHostRepo, "package.json"),
        ]
      : []),
    ...(npmPkgJson ? [npmPkgJson] : []),
    path.join(process.cwd(), "package.json"),
    path.join(process.cwd(), "backend", "package.json"),
    fileURLToPath(import.meta.url),
  ];
  for (const anchor of candidates) {
    if (!fs.existsSync(anchor)) continue;
    try {
      const req = createRequire(anchor);
      const mod = req("yaml") as YamlModule;
      if (typeof mod?.parse === "function" && typeof mod?.stringify === "function") {
        cachedYaml = mod;
        return mod;
      }
    } catch {
      // try next resolution anchor
    }
  }
  throw new EvalValidationError(
    "Unable to resolve the 'yaml' package. Run evals via `pnpm --dir backend exec tsx ...`.",
  );
}

export function parseYaml<T = unknown>(text: string, repoRoot = resolveRepoRoot()): T {
  return loadYamlModule(repoRoot).parse(text) as T;
}

export function stringifyYaml(value: unknown, repoRoot = resolveRepoRoot()): string {
  return loadYamlModule(repoRoot).stringify(value);
}

export function resolveRepoRoot(startDir?: string): string {
  let dir = startDir
    ? path.resolve(startDir)
    : path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i++) {
    if (
      fs.existsSync(path.join(dir, "pnpm-workspace.yaml")) &&
      fs.existsSync(path.join(dir, "package.json"))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

export function getEvalHomeDir(): string {
  return process.env.RUNWEAVE_EVAL_HOME?.trim() || path.join(os.homedir(), ".runweave", "evals");
}

export function getPromptfooStateDir(): string {
  return path.join(getEvalHomeDir(), "promptfoo-state");
}

export function getSuiteRepoDir(repoRoot: string, suite: EvalSuiteName): string {
  return path.join(repoRoot, "evals", "suites", suite);
}

export function getSuiteUserDir(suite: EvalSuiteName): string {
  return path.join(getEvalHomeDir(), "suites", suite);
}

export function getLivingCasesPath(suite: EvalSuiteName): string {
  return path.join(getEvalHomeDir(), "suites", suite, "cases", "living-cases.yaml");
}

export function getRunsDir(): string {
  return path.join(getEvalHomeDir(), "runs");
}

export function getCalibrationsDir(): string {
  return path.join(getEvalHomeDir(), "calibrations");
}

export function getUserJudgeHoldoutPath(suite: EvalSuiteName): string {
  return path.join(getSuiteUserDir(suite), "judge-holdout.yaml");
}

export function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // ignore chmod failures on filesystems that do not support POSIX modes
  }
}

export function assertPathOutsideRepoForPrivateData(
  targetPath: string,
  repoRoot = resolveRepoRoot(),
): void {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedRepo = path.resolve(repoRoot);
  const rel = path.relative(resolvedRepo, resolvedTarget);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    throw new EvalValidationError(
      `Refusing to write private eval/run data inside git repository: ${resolvedTarget}`,
    );
  }
}

export function atomicWritePrivateFile(
  filePath: string,
  content: string,
  options?: { allowInsideRepo?: boolean; repoRoot?: string },
): void {
  if (!options?.allowInsideRepo) {
    assertPathOutsideRepoForPrivateData(filePath, options?.repoRoot);
  }
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomUUID()}`,
  );
  const fd = fs.openSync(tmpPath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // best-effort
  }
  fs.renameSync(tmpPath, filePath);
}

export function writeExclusivePrivateFile(
  filePath: string,
  content: string,
  options?: { allowInsideRepo?: boolean; repoRoot?: string },
): void {
  if (!options?.allowInsideRepo) {
    assertPathOutsideRepoForPrivateData(filePath, options?.repoRoot);
  }
  ensurePrivateDir(path.dirname(filePath));
  const fd = fs.openSync(filePath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // best-effort
  }
}

export function appendPrivateFile(
  filePath: string,
  line: string,
  repoRoot = resolveRepoRoot(),
): void {
  assertPathOutsideRepoForPrivateData(filePath, repoRoot);
  ensurePrivateDir(path.dirname(filePath));
  const fd = fs.openSync(filePath, "a", 0o600);
  try {
    fs.writeFileSync(fd, line, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // best-effort
  }
}

export function isEvalSuiteName(value: string): value is EvalSuiteName {
  return (EVAL_SUITES as readonly string[]).includes(value);
}

const VALID_EVAL_ORIGINS = new Set<EvalOrigin>([
  "production_harvest",
  "prod_distribution_sample",
  "bloom_variant",
  "manual",
]);

const VALID_EVAL_ORACLE_KINDS = new Set<EvalOracleKind>([
  "hard_runtime",
  "implicit_user_feedback",
  "cross_model_consensus",
]);

function normalizeEvalCaseEntry(raw: EvalCase, suite: EvalSuiteName): EvalCase {
  const item: EvalCase = { ...raw, suite: raw.suite ?? suite };
  if (item.origin !== undefined && !VALID_EVAL_ORIGINS.has(item.origin)) {
    throw new EvalValidationError(
      `Case "${item.id || "(missing id)"}" in suite "${suite}" has invalid origin "${String(item.origin)}" ` +
        `(expected ${Array.from(VALID_EVAL_ORIGINS).join("|")}).`,
    );
  }
  if (
    item.oracleKind !== undefined &&
    !VALID_EVAL_ORACLE_KINDS.has(item.oracleKind)
  ) {
    throw new EvalValidationError(
      `Case "${item.id || "(missing id)"}" in suite "${suite}" has invalid oracleKind "${String(item.oracleKind)}" ` +
        `(expected ${Array.from(VALID_EVAL_ORACLE_KINDS).join("|")}).`,
    );
  }
  if (item.coreAnchor !== undefined && typeof item.coreAnchor !== "boolean") {
    throw new EvalValidationError(
      `Case "${item.id || "(missing id)"}" in suite "${suite}" has non-boolean coreAnchor "${String(item.coreAnchor)}".`,
    );
  }
  return item;
}

function normalizeCasePayload(
  raw: unknown,
  suite: EvalSuiteName,
): { cases: EvalCase[]; deletedIds: string[] } {
  if (!raw) return { cases: [], deletedIds: [] };
  if (Array.isArray(raw)) {
    return {
      cases: raw.map((c) => normalizeEvalCaseEntry(c as EvalCase, suite)),
      deletedIds: [],
    };
  }
  if (typeof raw === "object") {
    const obj = raw as Partial<CaseFilePayload>;
    const list = Array.isArray(obj.cases) ? obj.cases : [];
    const deletedIds = Array.isArray(obj.deletedIds)
      ? obj.deletedIds.filter((id): id is string => typeof id === "string")
      : [];
    return {
      cases: list.map((c) => normalizeEvalCaseEntry(c, suite)),
      deletedIds,
    };
  }
  throw new EvalValidationError(`Invalid cases file structure for suite ${suite}`);
}

function normalizeExemplarPayload(
  raw: unknown,
  suite: EvalSuiteName,
): { rubrics: RubricSpec[]; exemplars: Exemplar[]; deletedIds: string[] } {
  if (!raw) return { rubrics: [], exemplars: [], deletedIds: [] };
  if (Array.isArray(raw)) {
    return {
      rubrics: [],
      exemplars: raw.map((e) => ({ ...(e as Exemplar), suite: (e as Exemplar).suite ?? suite })),
      deletedIds: [],
    };
  }
  if (typeof raw === "object") {
    const obj = raw as Partial<ExemplarFilePayload>;
    const rubrics = Array.isArray(obj.rubrics)
      ? obj.rubrics.map((r) => ({ ...r, suite: r.suite ?? suite }))
      : [];
    const exemplars = Array.isArray(obj.exemplars)
      ? obj.exemplars.map((e) => ({ ...e, suite: e.suite ?? suite }))
      : [];
    const deletedIds = Array.isArray(obj.deletedIds)
      ? obj.deletedIds.filter((id): id is string => typeof id === "string")
      : [];
    return { rubrics, exemplars, deletedIds };
  }
  throw new EvalValidationError(`Invalid exemplars file structure for suite ${suite}`);
}

function readYamlIfExists(filePath: string, repoRoot: string): unknown {
  try {
    if (!fs.existsSync(filePath)) return null;
    const content = fs.readFileSync(filePath, "utf8");
    if (!content.trim()) return null;
    return parseYaml(content, repoRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

export function loadMergedCases(repoRoot: string, suite: EvalSuiteName): EvalCase[] {
  const casesDir = path.join(getSuiteRepoDir(repoRoot, suite), "cases");
  const livingFile = getLivingCasesPath(suite);
  const userFile = path.join(getSuiteUserDir(suite), "cases", "user-cases.yaml");

  const repoCases: EvalCase[] = [];
  if (fs.existsSync(casesDir)) {
    const files = fs
      .readdirSync(casesDir)
      .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
      .sort();
    for (const file of files) {
      const payload = normalizeCasePayload(
        readYamlIfExists(path.join(casesDir, file), repoRoot),
        suite,
      );
      repoCases.push(...payload.cases);
    }
  }
  const livingPayload = normalizeCasePayload(readYamlIfExists(livingFile, repoRoot), suite);
  const userPayload = normalizeCasePayload(readYamlIfExists(userFile, repoRoot), suite);

  // Merge priority order: repoCases -> living-cases.yaml -> user-cases.yaml (highest priority).
  // living-cases.yaml never touches user-cases.yaml or deletedIds.
  const byId = new Map<string, EvalCase>();
  for (const item of repoCases) {
    if (!item.id) continue;
    byId.set(item.id, item);
  }
  for (const item of livingPayload.cases) {
    if (!item.id) continue;
    byId.set(item.id, item);
  }
  for (const item of userPayload.cases) {
    if (!item.id) continue;
    byId.set(item.id, item);
  }
  for (const deletedId of userPayload.deletedIds) {
    byId.delete(deletedId);
  }
  return Array.from(byId.values());
}

function validateRubricsAndExemplars(
  suite: EvalSuiteName,
  rubrics: RubricSpec[],
  exemplars: Exemplar[],
): void {
  const errors: string[] = [];
  const rubricIds = new Set<string>();
  for (const r of rubrics) {
    const id = typeof r.id === "string" ? r.id.trim() : "";
    if (!id) {
      errors.push(`rubric missing non-empty id`);
      continue;
    }
    rubricIds.add(id);
    if (typeof r.title !== "string" || !r.title.trim()) {
      errors.push(`rubric "${id}" missing non-empty title`);
    }
    if (typeof r.description !== "string" || !r.description.trim()) {
      errors.push(`rubric "${id}" missing non-empty description`);
    }
    if (
      r.passThreshold !== undefined &&
      (!Number.isInteger(r.passThreshold) || r.passThreshold < 1 || r.passThreshold > 4)
    ) {
      errors.push(`rubric "${id}" passThreshold must be integer 1..4 (got ${String(r.passThreshold)})`);
    }
    if (!Array.isArray(r.levels) || r.levels.length < 2) {
      errors.push(`rubric "${id}" missing levels array (must have >= 2 scoring levels 1..4)`);
    } else {
      for (const lv of r.levels) {
        if (!Number.isInteger(lv?.score) || lv.score < 1 || lv.score > 4) {
          errors.push(`rubric "${id}" level has invalid score ${String(lv?.score)} (expected 1..4)`);
        }
        if (typeof lv?.label !== "string" || !lv.label.trim()) {
          errors.push(`rubric "${id}" level score=${String(lv?.score)} missing label`);
        }
        if (typeof lv?.description !== "string" || !lv.description.trim()) {
          errors.push(`rubric "${id}" level score=${String(lv?.score)} missing description`);
        }
      }
    }
  }

  for (const ex of exemplars) {
    const id = typeof ex.id === "string" && ex.id.trim() ? ex.id.trim() : "(missing id)";
    if (typeof ex.dimension !== "string" || !ex.dimension.trim()) {
      errors.push(`exemplar "${id}" missing dimension`);
    } else if (rubricIds.size > 0 && !rubricIds.has(ex.dimension)) {
      errors.push(`exemplar "${id}" references unknown rubric dimension "${ex.dimension}"`);
    }
    if (ex.polarity !== "positive" && ex.polarity !== "negative") {
      errors.push(`exemplar "${id}" invalid polarity "${String(ex.polarity)}" (expected "positive"|"negative")`);
    }
    if (typeof ex.sourceGroup !== "string" || !ex.sourceGroup.trim()) {
      errors.push(`exemplar "${id}" missing non-empty sourceGroup`);
    }
    if (typeof ex.inputSummary !== "string" || !ex.inputSummary.trim()) {
      errors.push(`exemplar "${id}" missing inputSummary`);
    }
    if (typeof ex.candidateOutput !== "string" || !ex.candidateOutput.trim()) {
      errors.push(`exemplar "${id}" missing candidateOutput`);
    }
    if (!Number.isInteger(ex.expectedScore) || ex.expectedScore < 1 || ex.expectedScore > 4) {
      errors.push(`exemplar "${id}" invalid expectedScore "${String(ex.expectedScore)}" (expected integer 1..4)`);
    }
    if (
      ex.expectedVerdict !== "pass" &&
      ex.expectedVerdict !== "fail" &&
      ex.expectedVerdict !== "veto_fail"
    ) {
      errors.push(
        `exemplar "${id}" invalid expectedVerdict "${String(ex.expectedVerdict)}" (expected "pass"|"fail"|"veto_fail")`,
      );
    }
    if (typeof ex.reason !== "string" || !ex.reason.trim()) {
      errors.push(`exemplar "${id}" missing non-empty reason`);
    }
  }

  if (errors.length > 0) {
    throw new EvalValidationError(
      `Invalid rubric/exemplar schema for suite "${suite}": ${errors.slice(0, 6).join("; ")}${errors.length > 6 ? ` (+${errors.length - 6} more)` : ""}`,
    );
  }
}

export function loadMergedExemplarsAndRubrics(
  repoRoot: string,
  suite: EvalSuiteName,
): { rubrics: RubricSpec[]; exemplars: Exemplar[] } {
  const repoFile = path.join(getSuiteRepoDir(repoRoot, suite), "exemplars.yaml");
  const userFile = path.join(getSuiteUserDir(suite), "exemplars", "user-exemplars.yaml");

  const repoPayload = normalizeExemplarPayload(readYamlIfExists(repoFile, repoRoot), suite);
  const userPayload = normalizeExemplarPayload(readYamlIfExists(userFile, repoRoot), suite);

  const rubricMap = new Map<string, RubricSpec>();
  for (const r of repoPayload.rubrics) {
    if (r.id) rubricMap.set(r.id, r);
  }
  for (const r of userPayload.rubrics) {
    if (r.id) rubricMap.set(r.id, r);
  }

  const exemplarMap = new Map<string, Exemplar>();
  for (const ex of repoPayload.exemplars) {
    if (ex.id) exemplarMap.set(ex.id, ex);
  }
  for (const ex of userPayload.exemplars) {
    if (ex.id) exemplarMap.set(ex.id, ex);
  }
  for (const deletedId of userPayload.deletedIds) {
    exemplarMap.delete(deletedId);
  }

  const rubrics = Array.from(rubricMap.values());
  const exemplars = Array.from(exemplarMap.values());
  validateRubricsAndExemplars(suite, rubrics, exemplars);
  return { rubrics, exemplars };
}

/**
 * Hard anti-leakage check: sourceGroup of every active exemplar must have an empty
 * intersection with the `group` of all `split: "regression"` cases.
 */
export function checkAntiLeakage(
  cases: EvalCase[],
  exemplars: Exemplar[],
): AntiLeakageViolation[] {
  const regressionGroupToCaseIds = new Map<string, string[]>();
  for (const c of cases) {
    if (c.split !== "regression") continue;
    const list = regressionGroupToCaseIds.get(c.group) ?? [];
    list.push(c.id);
    regressionGroupToCaseIds.set(c.group, list);
  }

  const violations: AntiLeakageViolation[] = [];
  for (const ex of exemplars) {
    const conflicting = regressionGroupToCaseIds.get(ex.sourceGroup);
    if (conflicting && conflicting.length > 0) {
      violations.push({
        exemplarId: ex.id,
        sourceGroup: ex.sourceGroup,
        conflictingCaseIds: conflicting,
      });
    }
  }
  return violations;
}

export function assertNoAntiLeakage(cases: EvalCase[], exemplars: Exemplar[]): void {
  const violations = checkAntiLeakage(cases, exemplars);
  if (violations.length > 0) {
    const summary = violations
      .map(
        (v) =>
          `exemplar ${v.exemplarId} (sourceGroup="${v.sourceGroup}") overlaps regression case(s): ${v.conflictingCaseIds.join(", ")}`,
      )
      .join("; ");
    throw new EvalValidationError(
      `Anti-leakage check failed (sourceGroup ∩ regression.group must be empty): ${summary}. ` +
        `Change the conflicting case(s) to split="calibration" or delete them before using this exemplar.`,
      { violations },
    );
  }
}

const VALID_EXEMPLAR_VERDICTS = new Set<ExemplarVerdict>(["pass", "fail", "veto_fail"]);

export function loadJudgeHoldoutSamples(
  suite: EvalSuiteName,
  rubrics: RubricSpec[],
  options?: { explicitPath?: string; repoRoot?: string },
): { samples: JudgeCalibrationSample[]; holdoutPath: string; holdoutSha256: string } | null {
  const repoRoot = options?.repoRoot ?? resolveRepoRoot();
  const explicit = options?.explicitPath?.trim();
  const targetPath = explicit ? path.resolve(explicit) : getUserJudgeHoldoutPath(suite);
  if (!fs.existsSync(targetPath)) {
    if (explicit) {
      throw new EvalValidationError(`Judge holdout file not found: ${targetPath}`);
    }
    return null;
  }

  const rawText = fs.readFileSync(targetPath, "utf8");
  const parsed =
    targetPath.endsWith(".json")
      ? (JSON.parse(rawText) as unknown)
      : parseYaml<unknown>(rawText, repoRoot);

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { samples?: unknown }).samples)
      ? ((parsed as { samples: unknown[] }).samples)
      : null;

  if (!rawList) {
    throw new EvalValidationError(
      `Invalid judge holdout file "${targetPath}": expected a YAML/JSON array or { samples: [...] }.`,
    );
  }

  const validDimensions = new Set(rubrics.map((r) => r.id));
  const seenIds = new Set<string>();
  const samples: JudgeCalibrationSample[] = [];

  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== "object") {
      throw new EvalValidationError(`Holdout entry #${i + 1} in "${targetPath}" must be an object.`);
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const dimension = typeof rec.dimension === "string" ? rec.dimension.trim() : "";
    const inputSummary = typeof rec.inputSummary === "string" ? rec.inputSummary.trim() : "";
    const candidateOutput = typeof rec.candidateOutput === "string" ? rec.candidateOutput.trim() : "";
    const sourceGroup = typeof rec.sourceGroup === "string" ? rec.sourceGroup.trim() : "";
    const humanScore = rec.humanScore;
    const humanVerdict = rec.humanVerdict;
    const extraContext = typeof rec.extraContext === "string" ? rec.extraContext : undefined;

    if (!id) throw new EvalValidationError(`Holdout entry #${i + 1} missing non-empty "id".`);
    if (seenIds.has(id)) throw new EvalValidationError(`Duplicate holdout sample id "${id}" in "${targetPath}".`);
    seenIds.add(id);

    if (!validDimensions.has(dimension)) {
      throw new EvalValidationError(
        `Holdout sample "${id}" references unknown rubric dimension "${dimension}" for suite "${suite}" (valid: ${Array.from(validDimensions).join(", ")}).`,
      );
    }
    if (!inputSummary || !candidateOutput) {
      throw new EvalValidationError(
        `Holdout sample "${id}" must include non-empty "inputSummary" and "candidateOutput".`,
      );
    }
    if (humanScore !== 1 && humanScore !== 2 && humanScore !== 3 && humanScore !== 4) {
      throw new EvalValidationError(
        `Holdout sample "${id}" has invalid humanScore "${String(humanScore)}" (expected 1|2|3|4).`,
      );
    }
    if (typeof humanVerdict !== "string" || !VALID_EXEMPLAR_VERDICTS.has(humanVerdict as ExemplarVerdict)) {
      throw new EvalValidationError(
        `Holdout sample "${id}" has invalid humanVerdict "${String(humanVerdict)}" (expected pass|fail|veto_fail).`,
      );
    }
    if (!sourceGroup) {
      throw new EvalValidationError(
        `Holdout sample "${id}" must specify a non-empty "sourceGroup" for anti-leakage verification against exemplars.`,
      );
    }

    samples.push({
      id,
      dimension,
      inputSummary,
      candidateOutput,
      humanScore,
      humanVerdict: humanVerdict as ExemplarVerdict,
      sourceGroup,
      ...(extraContext ? { extraContext } : {}),
    });
  }

  if (samples.length === 0) {
    throw new EvalValidationError(`Judge holdout file "${targetPath}" contains zero samples.`);
  }

  return {
    samples,
    holdoutPath: targetPath,
    holdoutSha256: sha256Json(samples),
  };
}

export function normalizeJudgeSampleText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function buildJudgeSampleContentKey(inputSummary: string, candidateOutput: string): string {
  return sha256Json([
    normalizeJudgeSampleText(inputSummary),
    normalizeJudgeSampleText(candidateOutput),
  ]);
}

/**
 * Hard anti-leakage check for judge calibration holdout sets:
 * holdout sourceGroup, sample IDs, and normalized (inputSummary, candidateOutput) content
 * must not overlap few-shot exemplars.
 */
export function checkHoldoutAntiLeakage(
  samples: JudgeCalibrationSample[],
  exemplars: Exemplar[],
): HoldoutAntiLeakageViolation[] {
  const groupToExemplars = new Map<string, string[]>();
  const contentToExemplars = new Map<string, string[]>();
  const exemplarIdSet = new Set<string>();
  for (const ex of exemplars) {
    exemplarIdSet.add(ex.id);
    const list = groupToExemplars.get(ex.sourceGroup) ?? [];
    list.push(ex.id);
    groupToExemplars.set(ex.sourceGroup, list);

    const contentKey = buildJudgeSampleContentKey(ex.inputSummary, ex.candidateOutput);
    const contentList = contentToExemplars.get(contentKey) ?? [];
    contentList.push(ex.id);
    contentToExemplars.set(contentKey, contentList);
  }

  const violations: HoldoutAntiLeakageViolation[] = [];
  for (const sample of samples) {
    const group = sample.sourceGroup?.trim() ?? "";
    const groupMatches = groupToExemplars.get(group) ?? [];
    const idMatch = exemplarIdSet.has(sample.id);
    const contentKey = buildJudgeSampleContentKey(sample.inputSummary, sample.candidateOutput);
    const contentMatches = contentToExemplars.get(contentKey) ?? [];

    const conflicting = new Set<string>([...groupMatches, ...contentMatches]);
    if (idMatch) conflicting.add(sample.id);

    if (conflicting.size > 0) {
      const reason =
        groupMatches.length > 0
          ? "source_group_overlap"
          : idMatch
            ? "id_overlap"
            : "content_overlap";
      violations.push({
        sampleId: sample.id,
        sourceGroup: group || "(missing)",
        conflictingExemplarIds: Array.from(conflicting),
        reason,
      });
    }
  }
  return violations;
}

export function assertNoHoldoutAntiLeakage(
  samples: JudgeCalibrationSample[],
  exemplars: Exemplar[],
): void {
  const violations = checkHoldoutAntiLeakage(samples, exemplars);
  if (violations.length > 0) {
    const summary = violations
      .map(
        (v) =>
          `holdout sample "${v.sampleId}" (sourceGroup="${v.sourceGroup}", ${v.reason ?? "overlap"}) overlaps exemplar(s): ${v.conflictingExemplarIds.join(", ")}`,
      )
      .join("; ");
    throw new EvalValidationError(
      `Holdout anti-leakage check failed (holdout sourceGroup/id/content ∩ exemplars must be empty): ${summary}. ` +
        `Remove overlapping samples from the holdout set or move the exemplars to a distinct pool.`,
      { violations },
    );
  }
}

export function findLatestMatchingJudgeCalibration(params: {
  suite: EvalSuiteName;
  judgeProvider?: string;
  judgeModel?: string;
  fewShot?: number;
  rubrics: RubricSpec[];
  exemplars: Exemplar[];
}): JudgeCalibrationAttachment {
  const calDir = getCalibrationsDir();
  if (!fs.existsSync(calDir)) {
    return { status: "missing" };
  }
  const targetModel = params.judgeModel ?? "default";
  const currentRubricsSha = sha256Json(params.rubrics);
  const currentExemplarsSha = sha256Json(params.exemplars);

  const files = fs
    .readdirSync(calDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(".json"))
    .map((d) => d.name)
    .sort((a, b) => b.localeCompare(a));

  let latestStale: JudgeCalibrationAttachment | null = null;
  for (const name of files) {
    const filePath = path.join(calDir, name);
    try {
      const report = JSON.parse(fs.readFileSync(filePath, "utf8")) as JudgeCalibrationReport;
      if (report.schemaVersion !== 1) continue;
      if (report.suite !== params.suite) continue;
      if (params.judgeProvider && report.judgeProvider !== params.judgeProvider) continue;
      if ((report.judgeModel ?? "default") !== targetModel) continue;

      const details = Array.isArray(report.details) ? report.details : [];
      const hasPerRowSourceGroup =
        details.length > 0 &&
        details.every((d) => typeof d.sourceGroup === "string" && d.sourceGroup.trim().length > 0);
      const uniqueSources = hasPerRowSourceGroup
        ? new Set(details.map((d) => d.sourceGroup!.trim())).size
        : 0;
      const hasProvenUniqueSources =
        hasPerRowSourceGroup &&
        Number.isSafeInteger(report.uniqueSourceCount) &&
        report.uniqueSourceCount === uniqueSources;

      const fewShotMatches =
        typeof params.fewShot !== "number" || report.fewShot === params.fewShot;
      const isFresh =
        fewShotMatches &&
        hasProvenUniqueSources &&
        Boolean(report.rubricsSha256) &&
        Boolean(report.exemplarsSha256) &&
        report.rubricsSha256 === currentRubricsSha &&
        report.exemplarsSha256 === currentExemplarsSha;

      const attachment: JudgeCalibrationAttachment = {
        status: isFresh ? "fresh" : "stale",
        reportPath: filePath,
        createdAt: report.createdAt,
        calibrationSource: report.calibrationSource ?? "exemplar_logo",
        sampleCount: uniqueSources,
        cohenKappaVerdict: report.cohenKappaVerdict,
        passed: report.passed && hasProvenUniqueSources,
        report,
      };
      if (isFresh) return attachment;
      if (!latestStale) latestStale = attachment;
    } catch {
      // skip unreadable calibration file
    }
  }
  return latestStale ?? { status: "missing" };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

export function sha256Json(value: unknown): string {
  return crypto.createHash("sha256").update(stableStringify(value)).digest("hex");
}

export function getGitRepoInfo(repoRoot: string): { head: string; branch: string } {
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim();
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim();
    return { head, branch };
  } catch {
    return { head: "unknown", branch: "unknown" };
  }
}

export function createExclusiveRunDir(
  suite: EvalSuiteName | "all",
  repoRoot = resolveRepoRoot(),
): { runId: string; runDir: string } {
  const runsDir = getRunsDir();
  assertPathOutsideRepoForPrivateData(runsDir, repoRoot);
  ensurePrivateDir(runsDir);

  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");

  for (let attempt = 0; attempt < 20; attempt++) {
    const suffix = attempt === 0 ? "" : `-${crypto.randomBytes(2).toString("hex")}`;
    const runId = `${stamp}-${suite}${suffix}`;
    const runDir = path.join(runsDir, runId);
    try {
      fs.mkdirSync(runDir, { mode: 0o700 });
      try {
        fs.chmodSync(runDir, 0o700);
      } catch {
        // ignore
      }
      return { runId, runDir };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") continue;
      throw error;
    }
  }
  throw new EvalValidationError("Failed to allocate an exclusive run directory.");
}

export function writeRunManifest(
  runDir: string,
  manifest: EvalRunManifest,
  repoRoot = resolveRepoRoot(),
): string {
  const manifestPath = path.join(runDir, "manifest.json");
  writeExclusivePrivateFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    repoRoot,
  });
  return manifestPath;
}

export function appendTrialRecord(
  runDir: string,
  trial: EvalTrialRecord,
  repoRoot = resolveRepoRoot(),
): string {
  const trialsPath = path.join(runDir, "trials.jsonl");
  appendPrivateFile(trialsPath, `${JSON.stringify(trial)}\n`, repoRoot);
  return trialsPath;
}

export function resolveRunDir(runIdOrDir: string): string {
  const direct = path.resolve(runIdOrDir);
  if (fs.existsSync(path.join(direct, "manifest.json"))) {
    return direct;
  }
  const byId = path.join(getRunsDir(), runIdOrDir);
  if (fs.existsSync(path.join(byId, "manifest.json"))) {
    return byId;
  }
  throw new EvalValidationError(`Eval run not found: ${runIdOrDir}`);
}

export function loadRunArtifacts(runIdOrDir: string): {
  runDir: string;
  manifest: EvalRunManifest;
  trials: EvalTrialRecord[];
  summary?: FourDimensionSummary;
} {
  const runDir = resolveRunDir(runIdOrDir);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(runDir, "manifest.json"), "utf8"),
  ) as EvalRunManifest;
  const trialsPath = path.join(runDir, "trials.jsonl");
  const trials: EvalTrialRecord[] = [];
  if (fs.existsSync(trialsPath)) {
    const lines = fs.readFileSync(trialsPath, "utf8").split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      trials.push(JSON.parse(trimmed) as EvalTrialRecord);
    }
  }
  const summaryPath = path.join(runDir, "summary.json");
  const summary = fs.existsSync(summaryPath)
    ? (JSON.parse(fs.readFileSync(summaryPath, "utf8")) as FourDimensionSummary)
    : undefined;
  return { runDir, manifest, trials, summary };
}

export function listSavedRuns(options?: {
  suite?: EvalSuiteName | "all";
  limit?: number;
}): Array<{
  runId: string;
  runDir: string;
  manifest: EvalRunManifest;
  summary?: FourDimensionSummary;
}> {
  const runsDir = getRunsDir();
  if (!fs.existsSync(runsDir)) return [];
  const entries = fs
    .readdirSync(runsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort((a, b) => b.localeCompare(a));

  const results: Array<{
    runId: string;
    runDir: string;
    manifest: EvalRunManifest;
    summary?: FourDimensionSummary;
  }> = [];

  for (const name of entries) {
    const runDir = path.join(runsDir, name);
    const manifestPath = path.join(runDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as EvalRunManifest;
      if (
        options?.suite &&
        options.suite !== "all" &&
        manifest.suite !== options.suite &&
        !manifest.suitesIncluded?.includes(options.suite)
      ) {
        continue;
      }
      const summaryPath = path.join(runDir, "summary.json");
      const summary = fs.existsSync(summaryPath)
        ? (JSON.parse(fs.readFileSync(summaryPath, "utf8")) as FourDimensionSummary)
        : undefined;
      results.push({ runId: manifest.runId ?? name, runDir, manifest, summary });
      if (options?.limit && results.length >= options.limit) break;
    } catch {
      // skip corrupted entry
    }
  }
  return results;
}
