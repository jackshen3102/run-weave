#!/usr/bin/env node
/**
 * Static performance anti-pattern dual-layer ratchet gate for core P0/P1 paths.
 *
 * Uses TypeScript's AST parser (zero string/comment false positives) and enforces
 * two ratchet layers matching `scripts/architecture/legacy-baseline.mjs`:
 * 1. Exact equality between current workspace findings and `guard-baseline.json`
 *    (both regressions and un-tightened improvements fail).
 * 2. Monotonic tightening of `guard-baseline.json` against `--base-ref`
 *    (default `PERF_GUARD_BASE_REF` or `origin/main`; CI passes `--base-ref=HEAD^1`),
 *    so raising baseline counts or adding file keys is rejected.
 */
import { execFile } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const BASELINE_RELATIVE_PATH = "scripts/performance/guard-baseline.json";
const BASELINE_PATH = path.join(REPO_ROOT, BASELINE_RELATIVE_PATH);

const RULE_IDS = [
  "no-sync-subprocess",
  "no-background-polling-without-optout",
  "no-per-frame-text-encoder",
  "no-eager-perf-chunk-summary",
  "no-unguarded-event-loop-delay",
  "no-unbounded-store-list-slice",
];

const SYNC_SUBPROCESS_CALLEES = new Set([
  "execSync",
  "execFileSync",
  "spawnSync",
]);

function parseArgs(argv) {
  let baseRef = null;
  let noBaseRef = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--no-base-ref") {
      noBaseRef = true;
    } else if (arg.startsWith("--base-ref=")) {
      baseRef = arg.slice("--base-ref=".length).trim() || null;
    } else if (arg === "--base-ref" && argv[i + 1]) {
      baseRef = argv[i + 1].trim() || null;
      i += 1;
    }
  }
  return {
    writeBaseline: argv.includes("--write-baseline"),
    jsonOutput: argv.includes("--json"),
    baseRef,
    noBaseRef,
  };
}

async function resolveBaseRef(explicitBaseRef, noBaseRef) {
  if (noBaseRef) return null;
  if (explicitBaseRef) return explicitBaseRef;
  const envRef = process.env.PERF_GUARD_BASE_REF?.trim();
  if (envRef) return envRef;
  try {
    await execFileAsync("git", ["rev-parse", "--verify", "origin/main"], {
      cwd: REPO_ROOT,
    });
    return "origin/main";
  } catch {
    return null;
  }
}

async function readBaseBaseline(baseRef) {
  if (!baseRef) return null;
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["show", `${baseRef}:${BASELINE_RELATIVE_PATH}`],
      { cwd: REPO_ROOT, maxBuffer: 4 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout);
    if (parsed?.schemaVersion !== 1) {
      throw new Error(`Unsupported perf guard baseline schema in ${baseRef}`);
    }
    return parsed;
  } catch {
    return null;
  }
}

async function walkSourceFiles(relativeDir) {
  const root = path.join(REPO_ROOT, relativeDir);
  const files = [];
  async function visit(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error && typeof error === "object" && error.code === "ENOENT") {
        return;
      }
      throw error;
    }
    for (const entry of entries) {
      if (
        entry.name === "node_modules" ||
        entry.name === "dist" ||
        entry.name.startsWith(".")
      ) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(fullPath);
      } else if (
        /\.(?:[cm]?ts|tsx)$/.test(entry.name) &&
        !entry.name.endsWith(".d.ts")
      ) {
        files.push(path.relative(REPO_ROOT, fullPath).replace(/\\/g, "/"));
      }
    }
  }
  await visit(root);
  return files.sort();
}

function scriptKindFor(filePath) {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  return ts.ScriptKind.TS;
}

function lineOf(sourceFile, node) {
  return (
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
  );
}

function getCalleeName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return null;
}

function isFunctionLike(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function hasObjectProperty(obj, name) {
  return obj.properties.find(
    (prop) =>
      ts.isPropertyAssignment(prop) &&
      ((ts.isIdentifier(prop.name) && prop.name.text === name) ||
        (ts.isStringLiteral(prop.name) && prop.name.text === name)),
  );
}

function containsCallTo(node, targetName) {
  let found = false;
  function visit(current) {
    if (found) return;
    if (
      ts.isCallExpression(current) &&
      getCalleeName(current.expression) === targetName
    ) {
      found = true;
      return;
    }
    ts.forEachChild(current, visit);
  }
  visit(node);
  return found;
}

function receiverChainCallsStoreList(expression) {
  let current = expression;
  while (current) {
    if (ts.isParenthesizedExpression(current) || ts.isAwaitExpression(current)) {
      current = current.expression;
      continue;
    }
    if (ts.isCallExpression(current)) {
      const callee = getCalleeName(current.expression);
      if (callee === "list" || callee === "candidates") {
        return callee;
      }
      if (ts.isPropertyAccessExpression(current.expression)) {
        current = current.expression.expression;
        continue;
      }
      return null;
    }
    if (ts.isPropertyAccessExpression(current)) {
      current = current.expression;
      continue;
    }
    return null;
  }
  return null;
}

async function analyzeFile(filePath, rules) {
  const sourceText = await readFile(path.join(REPO_ROOT, filePath), "utf8");
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(filePath),
  );
  const findings = [];
  const hasCpuUsageGuard = rules.eventLoopDelayGuard
    ? containsCallTo(sourceFile, "cpuUsage")
    : false;

  function visit(node, functionDepth) {
    const nextDepth = isFunctionLike(node) ? functionDepth + 1 : functionDepth;

    if (rules.syncSubprocess && ts.isCallExpression(node)) {
      const callee = getCalleeName(node.expression);
      if (callee && SYNC_SUBPROCESS_CALLEES.has(callee)) {
        findings.push({
          rule: "no-sync-subprocess",
          file: filePath,
          line: lineOf(sourceFile, node),
          detail: `${callee}() blocks Node.js event loop`,
        });
      }
    }

    if (rules.backgroundPolling && ts.isObjectLiteralExpression(node)) {
      const refetchProp = hasObjectProperty(node, "refetchInterval");
      if (
        refetchProp &&
        ts.isPropertyAssignment(refetchProp) &&
        refetchProp.initializer.kind !== ts.SyntaxKind.FalseKeyword
      ) {
        const bgProp = hasObjectProperty(node, "refetchIntervalInBackground");
        const optedOut =
          bgProp &&
          ts.isPropertyAssignment(bgProp) &&
          bgProp.initializer.kind === ts.SyntaxKind.FalseKeyword;
        if (!optedOut) {
          findings.push({
            rule: "no-background-polling-without-optout",
            file: filePath,
            line: lineOf(sourceFile, refetchProp),
            detail: "refetchInterval without refetchIntervalInBackground: false",
          });
        }
      }
    }

    if (
      rules.perFrameTextEncoder &&
      functionDepth > 0 &&
      ts.isNewExpression(node)
    ) {
      const callee = getCalleeName(node.expression);
      if (callee === "TextEncoder") {
        findings.push({
          rule: "no-per-frame-text-encoder",
          file: filePath,
          line: lineOf(sourceFile, node),
          detail:
            "new TextEncoder() inside hot-path function (hoist singleton to module scope)",
        });
      }
    }

    if (rules.eagerPerfSummary && ts.isCallExpression(node)) {
      const callee = getCalleeName(node.expression);
      if (callee === "logTerminalPerf" && node.arguments.length >= 2) {
        const arg = node.arguments[1];
        if (
          !ts.isArrowFunction(arg) &&
          !ts.isFunctionExpression(arg) &&
          containsCallTo(arg, "summarizeTerminalChunk")
        ) {
          findings.push({
            rule: "no-eager-perf-chunk-summary",
            file: filePath,
            line: lineOf(sourceFile, arg),
            detail:
              "summarizeTerminalChunk() evaluated eagerly before perf log check (pass lazy thunk)",
          });
        }
      }
    }

    if (rules.eventLoopDelayGuard && ts.isCallExpression(node)) {
      const callee = getCalleeName(node.expression);
      if (callee === "monitorEventLoopDelay" && !hasCpuUsageGuard) {
        findings.push({
          rule: "no-unguarded-event-loop-delay",
          file: filePath,
          line: lineOf(sourceFile, node),
          detail:
            "monitorEventLoopDelay() without process.cpuUsage() OS sleep/suspend gap guard",
        });
      }
    }

    if (
      rules.unboundedStoreListSlice &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "slice"
    ) {
      const sourceListCall = receiverChainCallsStoreList(
        node.expression.expression,
      );
      if (sourceListCall) {
        findings.push({
          rule: "no-unbounded-store-list-slice",
          file: filePath,
          line: lineOf(sourceFile, node),
          detail: `Unbounded .${sourceListCall}() chained into .slice() on main thread (use indexed SQLite LIMIT query)`,
        });
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextDepth));
  }

  visit(sourceFile, 0);
  return findings;
}

export async function runPerfGuard() {
  const [backendFiles, ptyHostFiles, feTerminalComponents, feTerminalFeatures] =
    await Promise.all([
      walkSourceFiles("backend/src"),
      walkSourceFiles("packages/pty-host/src"),
      walkSourceFiles("frontend/src/components/terminal"),
      walkSourceFiles("frontend/src/features/terminal"),
    ]);

  const fileRules = new Map();
  const assign = (files, patch) => {
    for (const file of files) {
      fileRules.set(file, { ...(fileRules.get(file) ?? {}), ...patch });
    }
  };

  assign([...backendFiles, ...ptyHostFiles], { syncSubprocess: true });
  assign(backendFiles, { eventLoopDelayGuard: true });
  assign(
    backendFiles.filter((f) => f.startsWith("backend/src/experience/")),
    { unboundedStoreListSlice: true },
  );
  assign([...feTerminalComponents, ...feTerminalFeatures], {
    backgroundPolling: true,
    eagerPerfSummary: true,
  });
  assign(
    [...feTerminalComponents, ...feTerminalFeatures].filter(
      (f) =>
        f.startsWith("frontend/src/features/terminal/connection/") ||
        f.startsWith("frontend/src/components/terminal/surface/"),
    ),
    { perFrameTextEncoder: true },
  );

  const findings = [];
  for (const [file, rules] of [...fileRules.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    findings.push(...(await analyzeFile(file, rules)));
  }

  const current = Object.fromEntries(RULE_IDS.map((rule) => [rule, {}]));
  for (const finding of findings) {
    current[finding.rule][finding.file] =
      (current[finding.rule][finding.file] ?? 0) + 1;
  }

  return {
    scannedFiles: fileRules.size,
    findings,
    current,
  };
}

export function validateDualLayerRatchet(current, workingBaseline, baseBaseline) {
  const errors = [];

  // Layer 1: current workspace findings must strictly match working baseline.
  for (const rule of RULE_IDS) {
    const currentFiles = current[rule] ?? {};
    const workingFiles = workingBaseline.rules?.[rule] ?? {};
    const allFiles = new Set([
      ...Object.keys(currentFiles),
      ...Object.keys(workingFiles),
    ]);

    for (const file of [...allFiles].sort()) {
      const now = currentFiles[file] ?? 0;
      const expected = workingFiles[file] ?? 0;
      if (now > expected) {
        errors.push({
          layer: "working-exact",
          rule,
          file,
          baseline: expected,
          current: now,
          message: `[${rule}] ${file}: ${now} violation(s) exceeds working baseline ${expected}`,
        });
      } else if (now < expected) {
        errors.push({
          layer: "working-exact",
          rule,
          file,
          baseline: expected,
          current: now,
          message: `[${rule}] ${file}: ${now} violation(s) is below working baseline ${expected} — run \`node ./scripts/performance/guard.mjs --write-baseline\` to tighten the ratchet`,
        });
      }
    }
  }

  // Layer 2: working baseline must monotonically tighten against baseRef baseline.
  if (baseBaseline) {
    for (const rule of RULE_IDS) {
      const workingFiles = workingBaseline.rules?.[rule] ?? {};
      const baseFiles = baseBaseline.rules?.[rule] ?? {};
      for (const [file, count] of Object.entries(workingFiles).sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        const baseCount = baseFiles[file] ?? 0;
        if (baseCount === 0 && count > 0) {
          errors.push({
            layer: "base-ratchet",
            rule,
            file,
            base: 0,
            working: count,
            message: `[${rule}] working baseline cannot add new file key ${file} (${count})`,
          });
        } else if (count > baseCount) {
          errors.push({
            layer: "base-ratchet",
            rule,
            file,
            base: baseCount,
            working: count,
            message: `[${rule}] working baseline cannot increase for ${file}: base=${baseCount} working=${count}`,
          });
        }
      }
    }
  }

  return errors;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { scannedFiles, findings, current } = await runPerfGuard();

  if (args.writeBaseline) {
    const payload = {
      schemaVersion: 1,
      description:
        "Dual-layer ratchet baseline for core P0/P1 static performance guardrails. Counts must match current code and may only decrease relative to base branch.",
      rules: current,
    };
    await writeFile(
      BASELINE_PATH,
      `${JSON.stringify(payload, null, 2)}\n`,
      "utf8",
    );
    console.log(
      `perf-guard: wrote baseline (${findings.length} existing item(s) across ${scannedFiles} scanned files) -> ${BASELINE_RELATIVE_PATH}`,
    );
    return;
  }

  const workingBaseline = JSON.parse(await readFile(BASELINE_PATH, "utf8"));
  if (workingBaseline?.schemaVersion !== 1) {
    throw new Error(`Unsupported perf guard baseline schema: ${BASELINE_RELATIVE_PATH}`);
  }
  const resolvedBaseRef = await resolveBaseRef(args.baseRef, args.noBaseRef);
  const baseBaseline = await readBaseBaseline(resolvedBaseRef);

  const errors = validateDualLayerRatchet(
    current,
    workingBaseline,
    baseBaseline,
  );

  if (args.jsonOutput) {
    console.log(
      JSON.stringify(
        {
          ok: errors.length === 0,
          scannedFiles,
          totalBaselineDebt: findings.length,
          baseRef: baseBaseline ? resolvedBaseRef : null,
          errors,
          findings,
        },
        null,
        2,
      ),
    );
  } else if (errors.length > 0) {
    console.error("perf-guard: FAILED — static performance ratchet violation(s):");
    for (const err of errors) {
      console.error(`  - [${err.layer}] ${err.message}`);
    }
    for (const f of findings.filter((item) =>
      errors.some((e) => e.rule === item.rule && e.file === item.file),
    )) {
      console.error(`      at ${f.file}:${f.line} — ${f.detail}`);
    }
  } else {
    const baseNote = baseBaseline
      ? `, ratcheted against ${resolvedBaseRef}`
      : ", no base-ref baseline yet";
    console.log(
      `perf-guard: pass (${scannedFiles} files scanned, ${findings.length} tracked legacy debt item(s), 0 regressions${baseNote})`,
    );
  }

  if (errors.length > 0) {
    process.exit(1);
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  await main();
}
