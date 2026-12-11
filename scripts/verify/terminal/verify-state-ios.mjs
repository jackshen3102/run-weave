#!/usr/bin/env node
/**
 * Layer 2 Real-Source Replay Verifier for Native iOS (Swift).
 *
 * Compiles the real RunweaveIOS Swift projection/event-patching sources along
 * with packages/app-ios/scripts/verify-state-corpus.swift and replays the
 * terminal-state corpus on macOS. Cleanly skips on non-macOS hosts.
 *
 * Usage:
 *   pnpm terminal:verify-state:ios
 *   pnpm terminal:verify-state:ios -- --holdout /path/to/holdout-corpus.json
 *   pnpm terminal:verify-state:ios -- --mode v2
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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

function main() {
  if (process.platform !== "darwin") {
    console.log(
      JSON.stringify(
        {
          skipped: true,
          platform: process.platform,
          reason: "iOS Swift replay requires macOS swiftc",
        },
        null,
        2,
      ),
    );
    return;
  }

  const rawArgs = process.argv.slice(2).filter((arg) => arg !== "--");
  const mode = getArg(rawArgs, "--mode") ?? "all";
  const holdoutPath = getArg(rawArgs, "--holdout");
  const corpusPath = holdoutPath
    ? path.resolve(holdoutPath)
    : path.join(ROOT, "scripts/verify/terminal/fixtures/terminal-state/corpus.json");

  const swiftSources = [
    "packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalStateProjection.swift",
    "packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalPanel.swift",
    "packages/app-ios/Sources/RunweaveIOS/Contracts/Home.swift",
    "packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalEvent.swift",
    "packages/app-ios/Sources/RunweaveIOS/Contracts/Attention.swift",
    "packages/app-ios/Sources/RunweaveIOS/State/HomeOverviewEventPatcher.swift",
    "packages/app-ios/scripts/verify-state-corpus.swift",
  ].map((rel) => path.join(ROOT, rel));

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "runweave-verify-state-ios-"));
  const binaryPath = path.join(tempDir, "verify-state-corpus");

  try {
    const compile = spawnSync(
      "swiftc",
      ["-O", "-parse-as-library", ...swiftSources, "-o", binaryPath],
      {
        cwd: ROOT,
        encoding: "utf8",
        stdio: "pipe",
      },
    );

    if (compile.status !== 0) {
      if (compile.stdout) process.stderr.write(compile.stdout);
      if (compile.stderr) process.stderr.write(compile.stderr);
      console.error(
        `FAIL: swiftc failed compiling iOS terminal-state replay verifier (exit=${compile.status ?? 1})`,
      );
      process.exitCode = compile.status ?? 1;
      return;
    }

    const run = spawnSync(binaryPath, ["--mode", mode, corpusPath], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: "inherit",
    });

    process.exitCode = run.status ?? 1;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main();
