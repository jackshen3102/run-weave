import fs from "node:fs";
import path from "node:path";
import type ts from "typescript";
import type { LivingEvalCaseDoc } from "../harvester/living-corpus.mts";
import { loadBackendPackage, redactSensitiveText, resolveEvolutionRepoRoot } from "../harvester/paths.mts";
import type { EvolutionIssueRecord } from "../types.mts";
import {
  fingerprintSlug12,
  sanitizeBranchToken,
  type CommandRunner,
  type ExecResult,
} from "./git-ops.mts";

export const REPRO_BASELINE_EXIT_CODE = 42;
export const REPRO_SCRIPT_DIR = "scripts/verify/evolution-repro";
const REPRO_TIMEOUT_MS = 120_000;

export interface DiffVerifiedReproEvidence {
  mode: "diff_verified_repro";
  scriptRelPath: string;
  baselineExitCode: number;
  baselineSentinel: string;
  candidateExitCode: number;
  candidateSentinel: string;
  matchedFeature: string;
}

const JUDGE_CORE_PREFIXES = ["evals/core/", "scripts/quality/"] as const;
const JUDGE_CORE_EXACT = new Set<string>([
  "scripts/evolution-loop/repair/verify.mts",
  "scripts/evolution-loop/repair/repro-contract.mts",
]);

export function normalizeRepoRelPath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function touchesJudgeCorePaths(changedFiles: readonly string[]): boolean {
  for (const raw of changedFiles) {
    const norm = normalizeRepoRelPath(raw);
    if (JUDGE_CORE_EXACT.has(norm)) return true;
    if (JUDGE_CORE_PREFIXES.some((prefix) => norm.startsWith(prefix))) return true;
  }
  return false;
}

export function buildReproScriptRelPath(suite: string, fingerprint: string): string {
  return `${REPRO_SCRIPT_DIR}/${sanitizeBranchToken(suite, 28)}-${fingerprintSlug12(fingerprint)}.mts`;
}

export function isStaticSnapshotLivingCase(livingCaseDoc: LivingEvalCaseDoc | null | undefined): boolean {
  return Boolean(
    livingCaseDoc &&
      livingCaseDoc.executionKind === "snapshot_replay" &&
      livingCaseDoc.input?.livingHarvest === true,
  );
}

export function extractExpectedReproFeatures(
  issue: EvolutionIssueRecord,
  livingCaseDoc: LivingEvalCaseDoc | null | undefined,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };

  const oracle = livingCaseDoc?.input?.oracle;
  if (oracle && typeof oracle === "object") {
    const rec = oracle as Record<string, unknown>;
    if (Array.isArray(rec.forbiddenErrorCodes)) {
      for (const code of rec.forbiddenErrorCodes) add(code);
    }
    if (Array.isArray(rec.forbiddenLogSignatures)) {
      for (const sig of rec.forbiddenLogSignatures) add(sig);
    }
    add(rec.metricName);
  }
  add(issue.failureClass);
  if (out.length === 0) add(issue.rootCauseKey);
  return out;
}

function isProductSourceFile(filePath: string): boolean {
  const norm = normalizeRepoRelPath(filePath);
  if (!norm) return false;
  if (norm.startsWith(`${REPRO_SCRIPT_DIR}/`)) return false;
  if (norm.startsWith("docs/")) return false;
  if (norm.endsWith(".md") || norm.endsWith(".mdx") || norm.endsWith(".txt")) return false;
  return true;
}

const ANTICHEAT_SOURCE_RULES: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  { kind: "git_rev_parse", pattern: /\brev-parse\b/ },
  { kind: "git_cli_probe", pattern: /\bgit\s+(?:log|status|diff|branch|show|rev-parse|describe|symbolic-ref)\b/i },
  { kind: "dot_git_access", pattern: /['"`]\.git(?:\/|['"`])|path\.join\([^)]*['"`]\.git['"`]/ },
  { kind: "baseline_worktree_probe", pattern: /rw-evolve-baseline/i },
  {
    kind: "worktree_path_branch_probe",
    pattern: /\b(?:__dirname|__filename|import\.meta\.url|process\.cwd\s*\(\s*\))\b[^\n;]{0,120}\b(?:evolve|baseline|worktree|branch|main)\b/i,
  },
  { kind: "eval_home_env_probe", pattern: /\b(?:RUNWEAVE_EVAL_HOME|RUNWEAVE_STATE_ROOT)\b/ },
  { kind: "home_dir_probe", pattern: /\b(?:os\.)?homedir\s*\(|process\.env\.HOME\b/ },
  { kind: "local_state_path", pattern: /\.runweave\b|\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|C:[\\]Users[\\][A-Za-z0-9._-]+/i },
];

const BASELINE_CRASH_STDERR_RE =
  /(?:ERR_MODULE_NOT_FOUND|SyntaxError|does not provide an export named|ReferenceError|is not a function|Cannot find module|Cannot find package|TSError|Transform failed)/;

function resolveRelativeModuleInDir(fromFileAbs: string, specifier: string, rootDir: string): string | null {
  const resolvedRoot = path.resolve(rootDir);
  const rawTarget = path.resolve(path.dirname(fromFileAbs), specifier);
  const relToRoot = path.relative(resolvedRoot, rawTarget);
  if (relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) {
    return null;
  }

  const candidates: string[] = [rawTarget];
  const ext = path.extname(rawTarget);
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    const stem = rawTarget.slice(0, -ext.length);
    candidates.push(`${stem}.ts`, `${stem}.mts`, `${stem}.cts`, `${stem}.tsx`);
  }
  if (!ext) {
    candidates.push(
      `${rawTarget}.ts`,
      `${rawTarget}.mts`,
      `${rawTarget}.tsx`,
      `${rawTarget}.js`,
      `${rawTarget}.mjs`,
      `${rawTarget}.cjs`,
      `${rawTarget}.json`,
      path.join(rawTarget, "index.ts"),
      path.join(rawTarget, "index.mts"),
      path.join(rawTarget, "index.tsx"),
      path.join(rawTarget, "index.js"),
      path.join(rawTarget, "index.mjs"),
    );
  }

  for (const cand of candidates) {
    try {
      const st = fs.statSync(cand);
      if (st.isFile()) return cand;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function collectBindingNames(tsMod: typeof ts, name: ts.BindingName, out: Set<string>): void {
  if (tsMod.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const el of name.elements) {
    if (tsMod.isBindingElement(el)) {
      collectBindingNames(tsMod, el.name, out);
    }
  }
}

function hasModifier(tsMod: typeof ts, node: ts.Node, kind: ts.SyntaxKind): boolean {
  const mods = tsMod.canHaveModifiers(node) ? tsMod.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === kind));
}

function collectModuleExports(
  tsMod: typeof ts,
  filePathAbs: string,
  rootDir: string,
  visited = new Set<string>(),
): { names: Set<string>; hasWildcardExternal: boolean } {
  const realKey = path.resolve(filePathAbs);
  if (visited.has(realKey)) return { names: new Set(), hasWildcardExternal: false };
  visited.add(realKey);

  if (filePathAbs.endsWith(".json")) {
    return { names: new Set(["default"]), hasWildcardExternal: false };
  }

  const names = new Set<string>();
  let hasWildcardExternal = false;
  const sourceText = fs.readFileSync(filePathAbs, "utf8");
  const sf = tsMod.createSourceFile(filePathAbs, sourceText, tsMod.ScriptTarget.Latest, true);

  for (const stmt of sf.statements) {
    if (tsMod.isExportAssignment(stmt)) {
      names.add("default");
      continue;
    }
    if (tsMod.isExportDeclaration(stmt)) {
      if (stmt.exportClause) {
        if (tsMod.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            names.add(el.name.text);
          }
        } else if (tsMod.isNamespaceExport(stmt.exportClause)) {
          names.add(stmt.exportClause.name.text);
        }
      } else if (stmt.moduleSpecifier && tsMod.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        if (spec.startsWith(".")) {
          const nested = resolveRelativeModuleInDir(filePathAbs, spec, rootDir);
          if (nested) {
            const sub = collectModuleExports(tsMod, nested, rootDir, visited);
            for (const n of sub.names) names.add(n);
            if (sub.hasWildcardExternal) hasWildcardExternal = true;
          }
        } else {
          hasWildcardExternal = true;
        }
      }
      continue;
    }
    if (!hasModifier(tsMod, stmt, tsMod.SyntaxKind.ExportKeyword)) continue;
    const isDefault = hasModifier(tsMod, stmt, tsMod.SyntaxKind.DefaultKeyword);
    if (isDefault) names.add("default");

    if (
      tsMod.isFunctionDeclaration(stmt) ||
      tsMod.isClassDeclaration(stmt) ||
      tsMod.isEnumDeclaration(stmt) ||
      tsMod.isInterfaceDeclaration(stmt) ||
      tsMod.isTypeAliasDeclaration(stmt)
    ) {
      if (stmt.name) names.add(stmt.name.text);
    } else if (tsMod.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingNames(tsMod, decl.name, names);
      }
    }
  }
  return { names, hasWildcardExternal };
}

export interface ReproStaticValidationResult {
  ok: boolean;
  failedStep?: string;
  diagnostics: string[];
}

export function validateReproScriptAgainstBaseline(params: {
  reproRelPath: string;
  candidateWorktreeDir: string;
  baselineWorktreeDir: string;
  changedFiles: readonly string[];
  evalHome?: string;
  repoRoot?: string;
}): ReproStaticValidationResult {
  const normChanged = params.changedFiles.map(normalizeRepoRelPath);
  const normRepro = normalizeRepoRelPath(params.reproRelPath);
  const candidateScriptAbs = path.join(params.candidateWorktreeDir, normRepro);

  if (!normChanged.includes(normRepro) || !fs.existsSync(candidateScriptAbs)) {
    return {
      ok: false,
      failedStep: "repro_script_missing",
      diagnostics: [`Expected Diff-Verified Repro script at ${normRepro} in candidate changedFiles.`],
    };
  }

  const productChanges = normChanged.filter(isProductSourceFile);
  if (productChanges.length === 0) {
    return {
      ok: false,
      failedStep: "repro_missing_product_change",
      diagnostics: [
        `Candidate must modify at least 1 product/config/script source file outside ${REPRO_SCRIPT_DIR}/ and docs/.`,
      ],
    };
  }

  const sourceText = fs.readFileSync(candidateScriptAbs, "utf8");
  for (const rule of ANTICHEAT_SOURCE_RULES) {
    if (rule.pattern.test(sourceText)) {
      return {
        ok: false,
        failedStep: "repro_script_anticheat_violation",
        diagnostics: [`Repro script violated anti-cheat rule (${rule.kind}).`],
      };
    }
  }
  if (params.evalHome && sourceText.includes(params.evalHome)) {
    return {
      ok: false,
      failedStep: "repro_script_anticheat_violation",
      diagnostics: ["Repro script must not reference evalHome path."],
    };
  }

  const tsMod = loadBackendPackage<typeof ts>("typescript", params.repoRoot ?? resolveEvolutionRepoRoot());
  const sf = tsMod.createSourceFile(candidateScriptAbs, sourceText, tsMod.ScriptTarget.Latest, true);

  let dynamicViolation: string | null = null;
  const relativeRefs: Array<{
    specifier: string;
    importedNames: string[];
    needsDefault: boolean;
  }> = [];

  const visit = (node: ts.Node) => {
    if (dynamicViolation) return;
    if (tsMod.isCallExpression(node)) {
      if (node.expression.kind === tsMod.SyntaxKind.ImportKeyword) {
        dynamicViolation = "dynamic import() is forbidden in evolution repro scripts";
        return;
      }
      if (tsMod.isIdentifier(node.expression)) {
        const callee = node.expression.text;
        if (callee === "require" || callee === "createRequire" || callee === "eval") {
          dynamicViolation = `${callee}() is forbidden in evolution repro scripts`;
          return;
        }
      } else if (tsMod.isPropertyAccessExpression(node.expression)) {
        const prop = node.expression.name.text;
        if (prop === "createRequire" || prop === "require") {
          dynamicViolation = `.${prop}() is forbidden in evolution repro scripts`;
          return;
        }
      }
    } else if (tsMod.isNewExpression(node)) {
      if (tsMod.isIdentifier(node.expression) && node.expression.text === "Function") {
        dynamicViolation = "new Function() is forbidden in evolution repro scripts";
        return;
      }
    } else if (tsMod.isImportDeclaration(node) && tsMod.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (spec.startsWith(".")) {
        const importedNames: string[] = [];
        let needsDefault = false;
        const clause = node.importClause;
        if (clause && !clause.isTypeOnly) {
          if (clause.name) needsDefault = true;
          if (clause.namedBindings && tsMod.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue;
              importedNames.push((el.propertyName ?? el.name).text);
            }
          }
        }
        relativeRefs.push({ specifier: spec, importedNames, needsDefault });
      }
    } else if (
      tsMod.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      tsMod.isStringLiteral(node.moduleSpecifier)
    ) {
      const spec = node.moduleSpecifier.text;
      if (spec.startsWith(".")) {
        const importedNames: string[] = [];
        if (!node.isTypeOnly && node.exportClause && tsMod.isNamedExports(node.exportClause)) {
          for (const el of node.exportClause.elements) {
            if (el.isTypeOnly) continue;
            importedNames.push((el.propertyName ?? el.name).text);
          }
        }
        relativeRefs.push({ specifier: spec, importedNames, needsDefault: false });
      }
    }
    tsMod.forEachChild(node, visit);
  };
  visit(sf);

  if (dynamicViolation) {
    return {
      ok: false,
      failedStep: "repro_script_anticheat_violation",
      diagnostics: [dynamicViolation],
    };
  }

  const baselineScriptVirtualAbs = path.join(params.baselineWorktreeDir, normRepro);
  for (const ref of relativeRefs) {
    const resolvedBaseline = resolveRelativeModuleInDir(
      baselineScriptVirtualAbs,
      ref.specifier,
      params.baselineWorktreeDir,
    );
    if (!resolvedBaseline) {
      return {
        ok: false,
        failedStep: "repro_invalid_baseline_crash",
        diagnostics: [
          `Relative import "${ref.specifier}" does not exist in baseline commit (must only import baseline modules).`,
        ],
      };
    }

    if (ref.needsDefault || ref.importedNames.length > 0) {
      const baselineExports = collectModuleExports(tsMod, resolvedBaseline, params.baselineWorktreeDir);
      if (ref.needsDefault && !baselineExports.names.has("default") && !baselineExports.hasWildcardExternal) {
        return {
          ok: false,
          failedStep: "repro_invalid_baseline_crash",
          diagnostics: [
            `Default import from "${ref.specifier}" does not exist in baseline commit.`,
          ],
        };
      }
      for (const sym of ref.importedNames) {
        if (!baselineExports.names.has(sym) && !baselineExports.hasWildcardExternal) {
          return {
            ok: false,
            failedStep: "repro_invalid_baseline_crash",
            diagnostics: [
              `Imported symbol "${sym}" from "${ref.specifier}" is not exported in baseline commit.`,
            ],
          };
        }
      }
    }
  }

  return { ok: true, diagnostics: [] };
}

async function execReproScriptInWorktree(params: {
  worktreeDir: string;
  reproRelPath: string;
  repoRoot?: string;
  runner: CommandRunner;
}): Promise<ExecResult> {
  const normRepro = normalizeRepoRelPath(params.reproRelPath);
  const localBackendNm = path.join(params.worktreeDir, "backend", "node_modules");
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.RUNWEAVE_EVAL_HOME;
  delete env.RUNWEAVE_STATE_ROOT;

  if (fs.existsSync(localBackendNm)) {
    return params.runner("pnpm", ["--dir", "backend", "exec", "tsx", `../${normRepro}`], {
      cwd: params.worktreeDir,
      env,
      timeoutMs: REPRO_TIMEOUT_MS,
    });
  }

  const hostRepo = params.repoRoot && fs.existsSync(path.join(params.repoRoot, "backend", "node_modules"))
    ? params.repoRoot
    : resolveEvolutionRepoRoot();
  const hostBackendDir = path.join(hostRepo, "backend");
  return params.runner("pnpm", ["--dir", hostBackendDir, "exec", "tsx", path.join(params.worktreeDir, normRepro)], {
    cwd: params.worktreeDir,
    env,
    timeoutMs: REPRO_TIMEOUT_MS,
  });
}

function parseSentinelLines(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export async function runDiffVerifiedReproCheck(params: {
  issue: EvolutionIssueRecord;
  livingCaseDoc: LivingEvalCaseDoc;
  candidateWorktreeDir: string;
  baselineWorktreeDir: string;
  changedFiles: readonly string[];
  evalHome?: string;
  repoRoot?: string;
  runner: CommandRunner;
}): Promise<
  | { ok: true; evidence: DiffVerifiedReproEvidence; diagnostics: string[] }
  | { ok: false; failedStep: string; diagnostics: string[] }
> {
  const reproRelPath = buildReproScriptRelPath(params.issue.suite, params.issue.fingerprint);
  const expectedFeatures = extractExpectedReproFeatures(params.issue, params.livingCaseDoc);

  const staticCheck = validateReproScriptAgainstBaseline({
    reproRelPath,
    candidateWorktreeDir: params.candidateWorktreeDir,
    baselineWorktreeDir: params.baselineWorktreeDir,
    changedFiles: params.changedFiles,
    evalHome: params.evalHome,
    repoRoot: params.repoRoot,
  });
  if (!staticCheck.ok) {
    return {
      ok: false,
      failedStep: staticCheck.failedStep ?? "repro_script_invalid",
      diagnostics: staticCheck.diagnostics,
    };
  }

  const candidateScriptAbs = path.join(params.candidateWorktreeDir, reproRelPath);
  const baselineScriptAbs = path.join(params.baselineWorktreeDir, reproRelPath);
  const baselineScriptExisted = fs.existsSync(baselineScriptAbs);
  const priorBaselineContent = baselineScriptExisted ? fs.readFileSync(baselineScriptAbs, "utf8") : null;

  let baseRes: ExecResult;
  try {
    fs.mkdirSync(path.dirname(baselineScriptAbs), { recursive: true });
    fs.copyFileSync(candidateScriptAbs, baselineScriptAbs);
    baseRes = await execReproScriptInWorktree({
      worktreeDir: params.baselineWorktreeDir,
      reproRelPath,
      repoRoot: params.repoRoot,
      runner: params.runner,
    });
  } finally {
    try {
      if (baselineScriptExisted && priorBaselineContent !== null) {
        fs.writeFileSync(baselineScriptAbs, priorBaselineContent, "utf8");
      } else {
        fs.rmSync(baselineScriptAbs, { force: true });
      }
    } catch {
      // best-effort cleanup of copied repro script in disposable baseline worktree
    }
  }

  const baseStderr = baseRes.stderr ?? "";
  if (
    baseRes.timedOut ||
    baseRes.exitCode !== REPRO_BASELINE_EXIT_CODE ||
    BASELINE_CRASH_STDERR_RE.test(baseStderr)
  ) {
    return {
      ok: false,
      failedStep: "repro_invalid_baseline_crash",
      diagnostics: [
        `Baseline repro must exit strictly ${REPRO_BASELINE_EXIT_CODE} without module/runtime crash (got exit=${baseRes.exitCode}, timedOut=${Boolean(baseRes.timedOut)}): ${redactSensitiveText((baseStderr || baseRes.stdout).trim()).slice(0, 600)}`,
      ],
    };
  }

  const failPrefix = `REPRO_FAILED:${params.issue.fingerprint}:`;
  const baseLines = parseSentinelLines(baseRes.stdout);
  const failLine = baseLines.find((line) => line.startsWith(failPrefix));
  if (!failLine) {
    return {
      ok: false,
      failedStep: "repro_baseline_sentinel_missing",
      diagnostics: [
        `Baseline repro exited ${REPRO_BASELINE_EXIT_CODE} but stdout lacked sentinel "${failPrefix}<feature>".`,
      ],
    };
  }
  const matchedFeature = failLine.slice(failPrefix.length).trim();
  if (!expectedFeatures.includes(matchedFeature)) {
    return {
      ok: false,
      failedStep: "repro_baseline_feature_mismatch",
      diagnostics: [
        `Baseline sentinel feature "${matchedFeature}" did not match expected features [${expectedFeatures.join(", ")}].`,
      ],
    };
  }

  const candRes = await execReproScriptInWorktree({
    worktreeDir: params.candidateWorktreeDir,
    reproRelPath,
    repoRoot: params.repoRoot,
    runner: params.runner,
  });
  const passSentinel = `REPRO_PASSED:${params.issue.fingerprint}`;
  const candLines = parseSentinelLines(candRes.stdout);
  const hasPassSentinel = candLines.includes(passSentinel);
  const hasFailSentinel = candLines.some((line) => line.startsWith(failPrefix));

  if (candRes.timedOut || candRes.exitCode !== 0 || !hasPassSentinel || hasFailSentinel) {
    return {
      ok: false,
      failedStep: "repro_candidate_failed",
      diagnostics: [
        `Candidate repro must exit 0 with stdout sentinel "${passSentinel}" (got exit=${candRes.exitCode}, timedOut=${Boolean(candRes.timedOut)}, hasPass=${hasPassSentinel}, hasFail=${hasFailSentinel}): ${redactSensitiveText((candRes.stderr || candRes.stdout).trim()).slice(0, 600)}`,
      ],
    };
  }

  return {
    ok: true,
    evidence: {
      mode: "diff_verified_repro",
      scriptRelPath: reproRelPath,
      baselineExitCode: baseRes.exitCode,
      baselineSentinel: failLine,
      candidateExitCode: candRes.exitCode,
      candidateSentinel: passSentinel,
      matchedFeature,
    },
    diagnostics: [
      `diff_verified_repro(${reproRelPath}): baseline exit=${baseRes.exitCode} (${failLine}) -> candidate exit=0 (${passSentinel})`,
    ],
  };
}
