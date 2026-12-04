#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

function listStagedTestPlans() {
  const res = spawnSync(
    "git",
    ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z", "--", "docs/testing"],
    { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  if (res.status !== 0) {
    throw new Error(`git diff --cached failed: ${res.stderr || res.status}`);
  }
  return res.stdout
    .split("\0")
    .filter((p) => p.endsWith(".testplan.yaml") && existsSync(path.join(REPO_ROOT, p)));
}

const stagedOnly = process.argv.includes("--staged");
const targets = stagedOnly ? listStagedTestPlans() : [];

if (stagedOnly && targets.length === 0) {
  process.exit(0);
}

const args = ["--dir", "backend", "exec", "tsx", "../scripts/testing/validate-plan.ts", ...targets];
const result = spawnSync("pnpm", args, {
  cwd: REPO_ROOT,
  encoding: "utf8",
  stdio: "pipe",
});

if (result.status !== 0) {
  process.stderr.write(result.stderr || result.stdout || "");
  console.error(
    "\nRunweave testplan gate failed. Fix the YAML schema (see docs/testing/test-plan-format.md) and re-run `pnpm testplan:validate <path>`.",
  );
  process.exit(result.status ?? 1);
}

const validatedLines = (result.stdout || "")
  .split(/\r?\n/)
  .filter((line) => line.startsWith("validated "));
console.log(
  `testplan:validate: pass (${validatedLines.length} ${stagedOnly ? "staged" : "repository"} testplan file(s) verified)`,
);
