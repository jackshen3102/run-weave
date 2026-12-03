import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CliProbeRunner } from "../../../backend/src/agent-providers/probe-runner";
import { buildSanitizedAgyEnv } from "../../../backend/src/agent-providers/providers/agy/cli-runtime";
import { probeScheduledProviders } from "../../../backend/src/scheduled-tasks/providers/capabilities";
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
          '  echo "Usage of agy: --json-schema --output-format --sandbox --mode --dangerously-skip-permissions --resume" >&2',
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
      assert.deepEqual(agy.executionPolicies, [
        "sandbox",
        "auto-review",
        "full-access",
      ]);
      assert.equal(probed.adapters.has("agy"), true);
    }
  } finally {
    await rm(binDir, { recursive: true, force: true });
  }

  verifyAgyTerminalLaunchAndPaste();
}

function verifyAgyTerminalLaunchAndPaste(): void {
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
}
