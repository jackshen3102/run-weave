#!/usr/bin/env node
/* global Buffer, __dirname, process, require */
/* eslint-disable @typescript-eslint/no-require-imports */

const path = require("node:path");
const { runHookBridge } = require("./runweave-hook-bridge.cjs");

const SOURCES = new Set(["codex", "trae", "traecli", "traex", "claude", "agy"]);

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.resume();
  });
}

function normalizeSource(value) {
  const source = String(value || "")
    .trim()
    .toLowerCase();
  return SOURCES.has(source) ? source : null;
}

function inferPluginRootSource(value) {
  if (!value) {
    return null;
  }
  const parts = path.resolve(value).split(path.sep).filter(Boolean);
  if (hasAdjacentPathParts(parts, ".codex", "plugins")) {
    return "codex";
  }
  if (hasPathSequence(parts, [".trae", "plugins"])) {
    return "trae";
  }
  if (hasAdjacentPathParts(parts, ".claude", "plugins")) {
    return "claude";
  }
  return null;
}

function hasAdjacentPathParts(parts, first, second) {
  return parts.some(
    (part, index) => part === first && parts[index + 1] === second,
  );
}

function hasPathSequence(parts, sequence) {
  let sequenceIndex = 0;
  for (const part of parts) {
    if (part !== sequence[sequenceIndex]) {
      continue;
    }
    sequenceIndex += 1;
    if (sequenceIndex === sequence.length) {
      return true;
    }
  }
  return false;
}

function inferSource() {
  const sourceIndex = process.argv.indexOf("--source");
  const argumentSource =
    sourceIndex >= 0 ? normalizeSource(process.argv[sourceIndex + 1]) : null;
  if (argumentSource) return argumentSource;
  const explicit = normalizeSource(process.env.RUNWEAVE_HOOK_SOURCE);
  if (explicit) {
    return explicit;
  }

  const pluginRootSource = inferPluginRootSource(path.resolve(__dirname, ".."));
  if (pluginRootSource) {
    return pluginRootSource;
  }
  const inferredSources = new Set();
  if (process.env.CODEX_PLUGIN_ROOT) {
    inferredSources.add(
      inferPluginRootSource(process.env.CODEX_PLUGIN_ROOT) || "codex",
    );
  }
  if (process.env.CLAUDE_PLUGIN_ROOT) {
    inferredSources.add(
      inferPluginRootSource(process.env.CLAUDE_PLUGIN_ROOT) || "claude",
    );
  }
  return inferredSources.size === 1 ? [...inferredSources][0] : "unknown";
}

async function main() {
  const source = inferSource();
  const stdinText = await readStdin();
  let output = "";
  try {
    await runHookBridge({
      argv: ["--source", source, ...process.argv.slice(2)],
      stdinText,
      writeStdout(chunk) {
        if (output.length < 16000) output += String(chunk);
      },
    });
  } catch {
    process.exitCode = 0;
    return;
  }

  // Validate structured stdout before passing through so diagnostics can never
  // become hook instructions.
  try {
    const result = JSON.parse(output);
    if (
      result.hookSpecificOutput &&
      typeof result.hookSpecificOutput === "object"
    ) {
      const hso = result.hookSpecificOutput;
      if (
        hso.hookEventName === "PreToolUse" &&
        hso.permissionDecision === "deny" &&
        typeof hso.permissionDecisionReason === "string" &&
        hso.permissionDecisionReason.length > 0 &&
        Buffer.byteLength(hso.permissionDecisionReason, "utf8") <= 2048
      ) {
        process.stdout.write(
          `${JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: hso.permissionDecisionReason,
            },
          })}\n`,
        );
      } else if (
        (source === "codex" || source === "claude") &&
        ["SessionStart", "UserPromptSubmit", "PostToolUse"].includes(
          hso.hookEventName,
        ) &&
        typeof hso.additionalContext === "string" &&
        hso.additionalContext.startsWith(
          '<project-experience-reference advisory="true"',
        ) &&
        Buffer.byteLength(hso.additionalContext, "utf8") <= 4096
      ) {
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: hso.hookEventName,
              additionalContext: hso.additionalContext,
            },
          }),
        );
      }
    }
  } catch {
    /* Empty output is the normal allow path. */
  }
  process.exitCode = 0;
}

void main();
