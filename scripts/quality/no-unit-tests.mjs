#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const UNIT_TEST_FILE_RE =
  /(?:^|\/)(?:__tests__\/.+|[^/]+\.(?:test|spec)\.(?:[cm]?[jt]sx?))$/i;

// Hardcoded allowlist only (zero agent-accessible bypass env vars):
// - Playwright E2E specs under frontend/tests/
// - Native Swift XCTest suites under packages/*/Tests/
function isAllowedTestPath(filePath) {
  return (
    filePath.startsWith("frontend/tests/") ||
    /^packages\/[^/]+\/Tests\/.+\.swift$/i.test(filePath)
  );
}

export function isForbiddenUnitTestPath(filePath) {
  const normalized = String(filePath || "").replace(/\\/g, "/").trim();
  if (!normalized || isAllowedTestPath(normalized)) return false;
  return UNIT_TEST_FILE_RE.test(normalized);
}

function listCandidateFiles(stagedOnly) {
  const args = stagedOnly
    ? ["diff", "--cached", "--name-only", "--diff-filter=ACR", "-z", "--"]
    : ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
  const result = spawnSync("git", args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr || result.stdout || result.status}`,
    );
  }
  return result.stdout.split("\0").filter(Boolean);
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const stagedOnly = process.argv.includes("--staged");
  const candidates = listCandidateFiles(stagedOnly);
  const violations = candidates.filter(isForbiddenUnitTestPath).sort();
  if (violations.length > 0) {
    console.error(
      "Runweave hard gate blocked unit test file(s) (see AGENTS.md: zero unit tests policy):",
    );
    for (const file of violations) {
      console.error(`  - ${file}`);
    }
    console.error("");
    console.error(
      "Remediation: remove the unit test file(s) and verify behavior via docs/testing/**/*.testplan.yaml (`pnpm testplan:validate <path>`), scripts/verify/, or `rw eval`.",
    );
    process.exit(1);
  }
  console.log(
    `no-unit-tests: pass (${candidates.length} ${stagedOnly ? "staged" : "tracked/untracked"} files scanned, 0 unit test files)`,
  );
}
