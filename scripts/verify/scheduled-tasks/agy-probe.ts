import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CliProbeRunner } from "../../../backend/src/agent-providers/probe-runner";
import { buildSanitizedAgyEnv } from "../../../backend/src/agent-providers/providers/agy/cli-runtime";
import { probeScheduledProviders } from "../../../backend/src/scheduled-tasks/providers/capabilities";
import { codexScheduledEnvironment } from "../../../backend/src/scheduled-tasks/providers/codex";
import { finalizeHeadlessScheduledResult } from "../../../backend/src/scheduled-tasks/providers/headless-adapter";
import { buildAgentLaunchCommand } from "../../../backend/src/terminal/application/agent-launch-command";
import { buildPromptPasteSequence } from "../../../backend/src/terminal/application/input-sequences";

export async function verifyAgyProbe(): Promise<void> {
  const runner = new CliProbeRunner();
  try {
    const withoutStderr = await runner.run(
      process.execPath,
      ["-e", 'process.stderr.write("stderr-only-help")'],
      process.env,
    );
    assert.equal(withoutStderr.reason, null);
    assert.equal(withoutStderr.stdout, "");
    assert.equal(withoutStderr.stderr, "");

    const withStderr = await runner.run(
      process.execPath,
      ["-e", 'process.stderr.write("stderr-only-help")'],
      process.env,
      { captureStderr: true },
    );
    assert.equal(withStderr.reason, null);
    assert.equal(withStderr.stdout, "");
    assert.equal(withStderr.stderr, "stderr-only-help");
  } finally {
    await runner.dispose();
  }

  const binDir = await mkdtemp(path.join(os.tmpdir(), "runweave-agy-probe-"));
  try {
    const sanitized = buildSanitizedAgyEnv({
      HOME: process.env.HOME,
      PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`,
    });
    const pathEntries = (sanitized.PATH ?? "").split(path.delimiter);
    const localBin = path.join(os.homedir(), ".local", "bin");
    assert.equal(
      pathEntries[0],
      binDir,
      "buildSanitizedAgyEnv must preserve caller PATH priority ahead of ~/.local/bin",
    );
    assert.ok(
      pathEntries.includes(localBin),
      "buildSanitizedAgyEnv must append ~/.local/bin as fallback",
    );

    if (process.platform !== "win32") {
      const stubAgy = path.join(binDir, "agy");
      await writeFile(
        stubAgy,
        [
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then',
          '  echo "1.5.22"',
          "  exit 0",
          "fi",
          'if [ "$1" = "--help" ]; then',
          '  echo "Usage of agy: --json-schema --output-format --dangerously-skip-permissions --resume" >&2',
          "  exit 0",
          "fi",
          "exit 1",
        ].join("\n") + "\n",
        { mode: 0o755 },
      );
      await chmod(stubAgy, 0o755);

      const probed = await probeScheduledProviders({
        HOME: process.env.HOME,
        PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`,
        RUNWEAVE_AGY_BIN: stubAgy,
      });
      const agy = probed.capabilities.find((item) => item.provider === "agy");
      assert.ok(agy, "probeScheduledProviders must include agy entry");
      assert.equal(
        agy.available,
        true,
        "agy must be available when --help writes to stderr",
      );
      assert.equal(agy.continuation, true);
      assert.equal(probed.adapters.has("agy"), true);
    }
  } finally {
    await rm(binDir, { recursive: true, force: true });
  }

  await verifyAgyTerminalLaunchAndPaste();
}

async function verifyAgyTerminalLaunchAndPaste(): Promise<void> {
  const withCustomCmd = buildAgentLaunchCommand(
    {
      agent: "agy",
      commandLine: "agy --dangerously-skip-permissions",
      prompt: "bootstrap",
    },
    "op_trust_1",
    false,
    false,
    { agyTrustedWorkspaces: ["/tmp/wt-1", "/tmp/wt-1", " /tmp/wt-1 "] },
  );
  const expectedSettings = `--settings '${JSON.stringify({ trustedWorkspaces: ["/tmp/wt-1"] })}'`;
  assert.ok(
    withCustomCmd.includes(
      `agy --dangerously-skip-permissions ${expectedSettings} -i 'bootstrap'`,
    ),
    `Expected session trustedWorkspaces before -i prompt, got: ${withCustomCmd}`,
  );

  const alreadyHasSettings = buildAgentLaunchCommand(
    {
      agent: "agy",
      commandLine: `agy --settings '{"trustedWorkspaces":["/custom"]}'`,
      prompt: "bootstrap",
    },
    "op_trust_2",
    false,
    false,
    { agyTrustedWorkspaces: ["/tmp/wt-1"] },
  );
  assert.equal(
    (alreadyHasSettings.match(/--settings/g) ?? []).length,
    1,
    "Must not duplicate --settings when commandLine already specifies it",
  );

  const argsHasSettings = buildAgentLaunchCommand(
    {
      agent: "agy",
      args: ["--settings={}"],
      prompt: "bootstrap",
    },
    "op_trust_3",
    false,
    false,
    { agyTrustedWorkspaces: ["/tmp/wt-1"] },
  );
  assert.equal(
    (argsHasSettings.match(/--settings/g) ?? []).length,
    1,
    "Must not duplicate --settings when args already specifies it",
  );

  const codexCmd = buildAgentLaunchCommand(
    {
      agent: "codex",
      prompt: "bootstrap",
    },
    "op_trust_4",
    false,
    false,
    { agyTrustedWorkspaces: ["/tmp/wt-1"] },
  );
  assert.equal(
    codexCmd.includes("--settings"),
    false,
    "Non-agy agents must not receive agy --settings flag",
  );

  const longPrompt = "A".repeat(7000);
  const pasteSeq = buildPromptPasteSequence(longPrompt, "Enter");
  assert.ok(pasteSeq.length >= 4, "Long prompt must split into multiple literal chunks plus Enter");
  const lastItem = pasteSeq[pasteSeq.length - 1];
  const lastLiteral = pasteSeq[pasteSeq.length - 2];
  assert.deepEqual(lastItem, { type: "key", key: "Enter" });
  assert.equal(lastLiteral?.type, "literal");
  assert.ok(
    typeof lastLiteral.delayAfterMs === "number" && lastLiteral.delayAfterMs > 0,
    "Final literal paste chunk must wait briefly before submitting Enter",
  );
  for (let i = 0; i < pasteSeq.length - 2; i += 1) {
    assert.equal(pasteSeq[i]?.type, "literal");
    assert.equal(pasteSeq[i]?.delayAfterMs, undefined);
  }

  // Verify NVM multi-hop alias + PNPM_HOME PATH fallback & AGY >512-char transcript_full.jsonl backfill
  const sandboxRoot = await mkdtemp(path.join(os.tmpdir(), "runweave-agy-env-transcript-"));
  try {
    if (process.platform !== "win32") {
      const fakeHome = path.join(sandboxRoot, "home");
      const nvmV20Bin = path.join(fakeHome, ".nvm", "versions", "node", "v20.11.0", "bin");
      const nvmV22Bin = path.join(fakeHome, ".nvm", "versions", "node", "v22.22.2", "bin");
      const pnpmHome = path.join(fakeHome, "Library", "pnpm");
      await mkdir(nvmV20Bin, { recursive: true });
      await mkdir(nvmV22Bin, { recursive: true });
      await mkdir(pnpmHome, { recursive: true });
      await mkdir(path.join(fakeHome, ".nvm", "alias", "lts"), { recursive: true });
      await writeFile(path.join(fakeHome, ".nvm", "alias", "default"), "lts/jod\n", "utf8");
      await writeFile(path.join(fakeHome, ".nvm", "alias", "lts", "jod"), "v22.22.2\n", "utf8");

      const launchServicesEnv = {
        HOME: fakeHome,
        PNPM_HOME: pnpmHome,
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      };
      const agyEnv = buildSanitizedAgyEnv(launchServicesEnv);
      const agyPaths = (agyEnv.PATH ?? "").split(path.delimiter);
      assert.equal(agyPaths[0], "/usr/bin", "Caller PATH entries must remain ahead of fallback toolchain dirs");
      assert.ok(agyPaths.includes(nvmV22Bin), "Active NVM default node bin must be appended to AGY PATH");
      assert.ok(!agyPaths.includes(nvmV20Bin), "Inactive NVM node versions must not clutter PATH");
      assert.ok(agyPaths.includes(pnpmHome), "PNPM_HOME must be appended to AGY PATH");

      const schedEnv = codexScheduledEnvironment(launchServicesEnv, "run-path-1", undefined);
      const schedPaths = (schedEnv.PATH ?? "").split(path.delimiter);
      assert.ok(schedPaths.includes(nvmV22Bin), "Scheduled task environment must include active NVM node bin");
    }

    const threadId = "716c36b3-d1d8-4a00-8d9c-9b03c1cc7f00";
    const brainDir = path.join(sandboxRoot, "brain");
    const logsDir = path.join(brainDir, threadId, ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });
    const longPrefix = `export LONG_VAR="${"x".repeat(520)}"\ncd /repo\n`;
    const fullCommand = `${longPrefix}pnpm -s evolution-loop -- daily --json > /tmp/out.json`;
    const truncatedCommand = `${fullCommand.slice(0, 512)}…`;
    assert.equal(truncatedCommand.includes("evolution-loop"), false);

    await writeFile(
      path.join(logsDir, "transcript_full.jsonl"),
      `${JSON.stringify({
        step_index: 9,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: fullCommand } }],
      })}\n`,
      "utf8",
    );

    const verified = finalizeHeadlessScheduledResult({
      provider: "agy",
      threadId,
      runId: "run-trunc-1",
      prompt: "运行 `pnpm evolution-loop -- daily --json` 完成每日闭环，若无可执行缺陷允许无代码改动。",
      rawText: JSON.stringify({
        outcome: "succeeded",
        summary: "**结论**：本轮无可执行 P0，无代码改动、未发起自动修复。",
        reason: "",
        recovery: null,
      }),
      rawEvents: [
        {
          event: "step_update",
          step_update: {
            conversation_id: threadId,
            step_index: 10,
            state: "DONE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: {
              name: "run_command",
              parameters: { CommandLine: truncatedCommand },
              output: "Duration: 12s\nCommand exited with code 0.\n",
            },
          },
        },
      ],
      agyBrainDirectory: brainDir,
    });
    assert.equal(verified.outcome, "succeeded");
  } finally {
    await rm(sandboxRoot, { recursive: true, force: true });
  }
}
