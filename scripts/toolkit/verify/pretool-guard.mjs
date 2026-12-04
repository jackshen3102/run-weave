import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const dispatchPath = path.join(
  repoRoot,
  "plugins",
  "toolkit",
  "hooks",
  "runweave-hook-dispatch.cjs",
);
const bridgePath = path.join(
  repoRoot,
  "plugins",
  "toolkit",
  "hooks",
  "runweave-hook-bridge.cjs",
);

function invokeHook(scriptPath, args, payload, envOverrides = {}) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: repoRoot,
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...envOverrides,
    },
    timeout: 5000,
  });
  assert.equal(res.status, 0, `Hook must exit 0; stderr=${res.stderr}`);
  return res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null;
}

export async function verifyPreToolUseHardGuards() {
  // Resolve actual parent project root (handles running inside <project>/.worktree/wt-1)
  const parentRoot =
    path.basename(path.dirname(repoRoot)) === ".worktree"
      ? path.dirname(path.dirname(repoRoot))
      : repoRoot;

  // 1a. Worktree outside <parentRoot>/.worktree/<slug> blocked for Codex & AGY
  const badWtCodex = invokeHook(
    dispatchPath,
    ["--source", "codex"],
    {
      hook_event_name: "PreToolUse",
      cwd: repoRoot,
      tool_name: "shell",
      tool_input: { command: "git worktree add ../../../evil-wt -b feat/test" },
    },
  );
  assert.equal(badWtCodex?.hookSpecificOutput?.hookEventName, "PreToolUse");
  assert.equal(badWtCodex?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(badWtCodex?.hookSpecificOutput?.permissionDecisionReason, /worktree_path_boundary/);

  // 1b. Nested .worktree inside existing worktree blocked
  const nestedWtCodex = invokeHook(
    dispatchPath,
    ["--source", "codex"],
    {
      hook_event_name: "PreToolUse",
      cwd: repoRoot,
      tool_name: "Bash",
      tool_input: { command: "git worktree add ./.worktree/nested-wt -b feat/nested" },
    },
  );
  if (parentRoot !== repoRoot) {
    assert.equal(nestedWtCodex?.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(nestedWtCodex?.hookSpecificOutput?.permissionDecisionReason, /worktree_path_boundary/);
  }

  const badWtAgy = invokeHook(
    bridgePath,
    ["--source", "agy"],
    {
      hookEventName: "PreToolUse",
      cwd: repoRoot,
      toolCall: {
        id: "t-wt-1",
        name: "run_command",
        args: { CommandLine: "git worktree add /tmp/outside-wt -b feat/test" },
      },
    },
  );
  assert.equal(badWtAgy?.decision, "deny");
  assert.match(badWtAgy?.reason, /worktree_path_boundary/);

  // Positive: valid worktree under parent <projectRoot>/.worktree/<slug> allowed
  const okWtCodex = invokeHook(
    dispatchPath,
    ["--source", "codex"],
    {
      hook_event_name: "PreToolUse",
      cwd: repoRoot,
      tool_name: "Bash",
      tool_input: {
        command: `git worktree add "${path.join(parentRoot, ".worktree", "wt-valid")}" -b feat/valid`,
      },
    },
  );
  assert.equal(okWtCodex, null, "Valid <parentRoot>/.worktree/<slug> must be allowed");

  // 2. playwright-cli open blocked in Runweave managed terminal (Claude/Codex/AGY)
  const badPwClaude = invokeHook(
    dispatchPath,
    ["--source", "claude"],
    {
      hook_event_name: "PreToolUse",
      cwd: repoRoot,
      tool_name: "Bash",
      tool_input: { command: "pnpm exec playwright cli open https://example.com" },
    },
    { RUNWEAVE_TERMINAL_SESSION_ID: "term-managed-1" },
  );
  assert.equal(badPwClaude?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(badPwClaude?.hookSpecificOutput?.permissionDecisionReason, /no_playwright_open_in_runweave/);

  // Positive: attach --cdp allowed in Runweave managed terminal
  const okPwAttach = invokeHook(
    dispatchPath,
    ["--source", "claude"],
    {
      hook_event_name: "PreToolUse",
      cwd: repoRoot,
      tool_name: "Bash",
      tool_input: { command: "pnpm exec playwright cli -s=rw attach --cdp=http://127.0.0.1:9222" },
    },
    { RUNWEAVE_TERMINAL_SESSION_ID: "term-managed-1" },
  );
  assert.equal(okPwAttach, null, "playwright attach --cdp must be allowed");

  // 3. Forbidden low-level local update commands blocked in Runweave repo
  for (const cmd of [
    "pnpm publish:electron:local-updates",
    "pnpm serve:electron:local-updates",
    "pnpm electron:local-update",
    "pnpm app-server:install",
    "rw app-server install",
  ]) {
    const denied = invokeHook(dispatchPath, ["--source", "codex"], {
      hook_event_name: "PreToolUse",
      cwd: repoRoot,
      tool_name: "Bash",
      tool_input: { command: cmd },
    });
    assert.equal(denied?.hookSpecificOutput?.permissionDecision, "deny", `Expected deny for: ${cmd}`);
    assert.match(denied?.hookSpecificOutput?.permissionDecisionReason, /no_forbidden_local_update_commands/);
  }

  // Positive: isolated test app-server install and unified updater allowed
  for (const cmd of [
    "pnpm app-server:install:test",
    "pnpm runweave:update --dry-run --instance stable",
    "echo 'pnpm electron:local-update'",
  ]) {
    const ok = invokeHook(dispatchPath, ["--source", "codex"], {
      hook_event_name: "PreToolUse",
      cwd: repoRoot,
      tool_name: "Bash",
      tool_input: { command: cmd },
    });
    assert.equal(ok, null, `Legitimate command must not be blocked: ${cmd}`);
  }

  // 4. Unit test file creation blocked (write_file + apply_patch); E2E & Swift XCTest allowed
  const badTestAgy = invokeHook(bridgePath, ["--source", "agy"], {
    hookEventName: "PreToolUse",
    cwd: repoRoot,
    toolCall: {
      id: "t-ut-1",
      name: "write_file",
      args: { Path: path.join(repoRoot, "backend/src/foo.test.ts") },
    },
  });
  assert.equal(badTestAgy?.decision, "deny");
  assert.match(badTestAgy?.reason, /no_unit_test_file_write/);

  const badPatchCodex = invokeHook(dispatchPath, ["--source", "codex"], {
    hook_event_name: "PreToolUse",
    cwd: repoRoot,
    tool_name: "apply_patch",
    tool_input: "*** Begin Patch\n*** Add File: frontend/src/__tests__/bar.tsx\n+export {};\n*** End Patch\n",
  });
  assert.equal(badPatchCodex?.hookSpecificOutput?.permissionDecision, "deny");

  const okE2eAgy = invokeHook(bridgePath, ["--source", "agy"], {
    hookEventName: "PreToolUse",
    cwd: repoRoot,
    toolCall: {
      id: "t-ut-ok",
      name: "write_file",
      args: { Path: path.join(repoRoot, "frontend/tests/smoke.spec.ts") },
    },
  });
  assert.deepEqual(okE2eAgy, { decision: "allow" });

  console.log(
    "PreToolUse hard guards PASS: worktree path, playwright-cli open, forbidden local-update commands, and unit-test write blocks verified across Codex/Claude/AGY with 0 false positives",
  );
}
