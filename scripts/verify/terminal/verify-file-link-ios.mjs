#!/usr/bin/env node
/**
 * Layer 2 Real-Source Replay Verifier for Native iOS (Swift).
 *
 * 1) Compiles the real RunweaveIOS pure-Foundation file-link sources with
 *    packages/app-ios/scripts/verify-file-link-corpus.swift and replays corpus.json
 *    (or `--holdout <file>`).
 * 2) Builds Vendor/SwiftTerm for macOS (cached under packages/app-ios/.build/swiftterm-macos),
 *    compiles real TerminalFileLink + TerminalLinkSelection + verify-file-link-osc8.swift,
 *    and verifies raw tmux 3.6a ANSI / OSC 8 & single-tap routing end-to-end.
 *
 * Cleanly skips on non-macOS hosts.
 *
 * Usage:
 *   pnpm terminal:verify-file-links:ios
 *   pnpm terminal:verify-file-links:ios -- --phase 2
 *   pnpm terminal:verify-file-links:ios -- --holdout /path/to/holdout-corpus.json
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../../..");

function getArg(args, flag) {
  const index = args.indexOf(flag);
  if (index < 0 || index + 1 >= args.length) return undefined;
  return args[index + 1];
}

function collectObjectFiles(dir) {
  const objects = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) objects.push(...collectObjectFiles(full));
    else if (entry.name.endsWith(".o")) objects.push(full);
  }
  return objects;
}

function runCorpusCheck(tempDir, phase, holdoutPath) {
  const corpusPath = holdoutPath
    ? path.resolve(holdoutPath)
    : path.join(ROOT, "scripts/verify/terminal/fixtures/file-link-tui/corpus.json");
  const sources = [
    "packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalFileLinkSupport.swift",
    "packages/app-ios/Sources/RunweaveIOS/Features/Terminal/TerminalFileReference.swift",
    "packages/app-ios/Sources/RunweaveIOS/Features/Terminal/TerminalFileLinkWindow.swift",
    "packages/app-ios/scripts/verify-file-link-corpus.swift",
  ].map((rel) => path.join(ROOT, rel));
  const binary = path.join(tempDir, "verify-file-link-corpus");

  const compile = spawnSync("swiftc", ["-O", "-parse-as-library", ...sources, "-o", binary], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: "pipe",
  });
  if (compile.status !== 0) {
    if (compile.stdout) process.stderr.write(compile.stdout);
    if (compile.stderr) process.stderr.write(compile.stderr);
    console.error(`FAIL: swiftc failed compiling iOS file-link corpus verifier (exit=${compile.status ?? 1})`);
    return compile.status ?? 1;
  }

  const runArgs = holdoutPath ? ["--holdout", corpusPath] : ["--phase", phase, corpusPath];
  const run = spawnSync(binary, runArgs, { cwd: ROOT, encoding: "utf8", stdio: "inherit" });
  return run.status ?? 1;
}

function runOsc8Check(tempDir) {
  const swiftTermDir = path.join(ROOT, "packages/app-ios/Vendor/SwiftTerm");
  const swiftTermBuild = path.join(ROOT, "packages/app-ios/.build/swiftterm-macos");
  const build = spawnSync(
    "swift",
    ["build", "--package-path", swiftTermDir, "--build-path", swiftTermBuild],
    { cwd: ROOT, encoding: "utf8", stdio: "pipe" },
  );
  if (build.status !== 0) {
    if (build.stdout) process.stderr.write(build.stdout);
    if (build.stderr) process.stderr.write(build.stderr);
    console.error(`FAIL: swift build SwiftTerm for macOS failed (exit=${build.status ?? 1})`);
    return build.status ?? 1;
  }

  const modulesDir = path.join(swiftTermBuild, "debug/Modules");
  const objectsDir = path.join(swiftTermBuild, "debug/SwiftTerm.build");
  const objectFiles = collectObjectFiles(objectsDir);
  if (objectFiles.length === 0) {
    console.error(`FAIL: no SwiftTerm object files found under ${objectsDir}`);
    return 1;
  }

  const sources = [
    "packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalFileLinkSupport.swift",
    "packages/app-ios/Sources/RunweaveIOS/Features/Terminal/TerminalFileReference.swift",
    "packages/app-ios/Sources/RunweaveIOS/Features/Terminal/TerminalFileLinkWindow.swift",
    "packages/app-ios/Sources/RunweaveIOS/Features/Terminal/TerminalLinkSelection.swift",
    "packages/app-ios/Sources/RunweaveIOS/Features/Terminal/TerminalFileLink.swift",
    "packages/app-ios/scripts/verify-file-link-osc8.swift",
  ].map((rel) => path.join(ROOT, rel));
  const binary = path.join(tempDir, "verify-file-link-osc8");

  const compile = spawnSync(
    "swiftc",
    [
      "-parse-as-library",
      "-I",
      modulesDir,
      ...sources,
      ...objectFiles,
      "-framework",
      "AppKit",
      "-framework",
      "Metal",
      "-framework",
      "CoreText",
      "-o",
      binary,
    ],
    { cwd: ROOT, encoding: "utf8", stdio: "pipe" },
  );
  if (compile.status !== 0) {
    if (compile.stdout) process.stderr.write(compile.stdout);
    if (compile.stderr) process.stderr.write(compile.stderr);
    console.error(`FAIL: swiftc failed compiling iOS SwiftTerm OSC 8 verifier (exit=${compile.status ?? 1})`);
    return compile.status ?? 1;
  }

  const run = spawnSync(binary, [], { cwd: ROOT, encoding: "utf8", stdio: "inherit" });
  return run.status ?? 1;
}

function main() {
  if (process.platform !== "darwin") {
    console.log(
      JSON.stringify(
        {
          skipped: true,
          platform: process.platform,
          reason: "iOS Swift file-link replay requires macOS swiftc",
        },
        null,
        2,
      ),
    );
    return;
  }

  const rawArgs = process.argv.slice(2).filter((arg) => arg !== "--");
  const phase = getArg(rawArgs, "--phase") ?? "all";
  const holdoutPath = getArg(rawArgs, "--holdout");
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "runweave-verify-file-link-ios-"));

  try {
    const corpusCode = runCorpusCheck(tempDir, phase, holdoutPath);
    if (corpusCode !== 0) {
      process.exitCode = corpusCode;
      return;
    }
    if (!holdoutPath) {
      const osc8Code = runOsc8Check(tempDir);
      if (osc8Code !== 0) {
        process.exitCode = osc8Code;
      }
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main();
