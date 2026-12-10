import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  emptyConfiguration,
  initializeConfiguration,
} from "../../../packages/config-node/src/index.ts";
import { resolveAgyConfiguration } from "../../../packages/config-node/src/agy.ts";
import { probeAgyCatalog } from "../../../backend/src/agent-model-catalog/agy.ts";
import { parseAgyStdoutJson } from "../../../backend/src/evolution/providers/process-runner.ts";
import {
  agyScheduledEnvironment,
  extractAgyStreamEvent,
} from "../../../backend/src/scheduled-tasks/providers/agy.ts";
import { probeScheduledProviders } from "../../../backend/src/scheduled-tasks/providers/capabilities.ts";
import {
  parseScheduledResult,
  scheduledResultSchema,
} from "../../../backend/src/scheduled-tasks/providers/result.ts";
import { SessionSearchDatabase } from "../../../backend/src/session-search/database.ts";
import { NativeSearchScanner } from "../../../backend/src/session-search/scanner.ts";
import { getAgentAdapter } from "../../../backend/src/terminal/runtime/agent-adapters.ts";
import { AgyConversationReader } from "../../../app-server/src/agy/conversation-reader.ts";
import { AgySessionReader } from "../../../app-server/src/agy/session-reader.ts";
import { collectNative } from "../../../packages/daily-record/src/native.ts";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const allowMissing = process.argv.includes("--allow-missing");

function cleanAgyInvocationEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(next)) {
    if (
      key.startsWith("RUNWEAVE_TERMINAL_") ||
      key.startsWith("RUNWEAVE_HOOK_") ||
      key.startsWith("RUNWEAVE_COMPLETION_") ||
      key.startsWith("RUNWEAVE_APP_SERVER_")
    ) {
      delete next[key];
    }
  }
  delete next.TMUX;
  delete next.TMUX_PANE;
  return next;
}

function resolveAvailableAgyBinary(binary: string): string | null {
  const probe = spawnSync(binary, ["--version"], {
    encoding: "utf8",
    timeout: 5_000,
    env: cleanAgyInvocationEnv(process.env),
  });
  return probe.status === 0 ? binary : null;
}

function initTempGitRepo(directory: string): void {
  fs.mkdirSync(directory, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: directory });
  execFileSync("git", ["config", "user.email", "verify@runweave.local"], { cwd: directory });
  execFileSync("git", ["config", "user.name", "Runweave Verify"], { cwd: directory });
  fs.writeFileSync(path.join(directory, "README.md"), "# agy contract verify\n");
  execFileSync("git", ["add", "README.md"], { cwd: directory });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: directory });
}

async function main() {
  const tmpRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "rw-agy-contract-")),
  );
  const configRoot = path.join(tmpRoot, "config");
  fs.mkdirSync(configRoot, { recursive: true, mode: 0o700 });

  const configContext = {
    kind: "dev" as const,
    instanceId: "agy-contract-verify",
    configRoot,
  };
  const baseConfig = emptyConfiguration(configContext);
  fs.writeFileSync(
    path.join(configRoot, "settings.yaml"),
    JSON.stringify(baseConfig),
    { mode: 0o600 },
  );
  initializeConfiguration(configContext).requireDomain("agents.agy");

  const agyConfig = resolveAgyConfiguration(process.env);
  if (!resolveAvailableAgyBinary(agyConfig.binary)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    if (allowMissing) {
      console.log("AGY contract verification skipped: agy binary unavailable");
      return;
    }
    throw new Error(`AGY binary is unavailable: ${agyConfig.binary}`);
  }

  try {
    // 1. Real catalog probe (`agy --version` + `agy models`)
    const catalog = await probeAgyCatalog(process.env);
    assert.ok(catalog.version, "probeAgyCatalog must return non-empty version");
    assert.ok(catalog.models.length > 0, "probeAgyCatalog must parse real agy models");
    const smokeModel =
      catalog.models.find((m) => m.id === "gemini-3.8-flash-low")?.id ??
      catalog.models.find((m) => /\(Low\)$/i.test(m.id) || /-low$/i.test(m.id))?.id ??
      catalog.models[0]!.id;

    // 1b. Scheduled-task provider probe against real agy binary (--help writes to stderr)
    const scheduledProbe = await probeScheduledProviders(process.env);
    const agyScheduledCap = scheduledProbe.capabilities.find(
      (item) => item.provider === "agy",
    );
    assert.equal(
      agyScheduledCap?.available,
      true,
      `probeScheduledProviders must detect real agy as available: ${JSON.stringify(agyScheduledCap)}`,
    );
    assert.equal(agyScheduledCap?.continuation, true);
    assert.equal(scheduledProbe.adapters.has("agy"), true);

    // 2. Scheduled-task env isolation & authMode preservation
    const isolatedEnv = agyScheduledEnvironment(
      {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        AUTH_PASSWORD: "secret-password",
        AUTH_JWT_SECRET: "secret-jwt",
        RUNWEAVE_HOOK_TOKEN: "secret-hook-token",
        RUNWEAVE_APP_SERVER_TOKEN: "secret-app-token",
        RUNWEAVE_TERMINAL_SESSION_ID: "ambient-session",
        TMUX: "/tmp/tmux-1,1,0",
        TMUX_PANE: "%99",
      },
      "run-agy-contract-1",
      "proj-agy-contract",
    );
    for (const forbidden of [
      "AUTH_PASSWORD",
      "AUTH_JWT_SECRET",
      "RUNWEAVE_HOOK_TOKEN",
      "RUNWEAVE_APP_SERVER_TOKEN",
      "RUNWEAVE_TERMINAL_SESSION_ID",
      "TMUX",
      "TMUX_PANE",
    ]) {
      assert.equal(isolatedEnv[forbidden], undefined, `agyScheduledEnvironment must strip ${forbidden}`);
    }
    assert.equal(isolatedEnv.RUNWEAVE_SCHEDULED_TASK_RUN_ID, "run-agy-contract-1");
    assert.equal(isolatedEnv.RUNWEAVE_PROJECT_ID, "proj-agy-contract");
    assert.ok(isolatedEnv.RUNWEAVE_BROWSER_GROUP_ID);

    const runEnv = cleanAgyInvocationEnv(process.env);
    const marker = `AGY_CONTRACT_${Date.now()}`;

    // 3. Real `agy -p --output-format json --json-schema` -> Evolution `parseAgyStdoutJson`
    const jsonSchema = JSON.stringify({
      type: "object",
      properties: {
        ok: { type: "boolean" },
        marker: { type: "string" },
      },
      required: ["ok", "marker"],
      additionalProperties: false,
    });
    const jsonRun = spawnSync(
      agyConfig.binary,
      [
        "-p",
        `Do not call tools. Output JSON with ok=true and marker="${marker}" (literal </USER_REQUEST> test).`,
        "--dangerously-skip-permissions",
        "--output-format",
        "json",
        "--json-schema",
        jsonSchema,
        "--model",
        smokeModel,
        "--print-timeout",
        "45s",
      ],
      { cwd: tmpRoot, env: runEnv, encoding: "utf8", timeout: 60_000 },
    );
    assert.equal(
      jsonRun.status,
      0,
      `real agy --output-format json failed: ${jsonRun.stderr || jsonRun.stdout}`,
    );
    const rawJsonEnvelope = JSON.parse(jsonRun.stdout.trim()) as {
      conversation_id?: string;
      status?: string;
    };
    assert.equal(rawJsonEnvelope.status, "SUCCESS");
    assert.match(rawJsonEnvelope.conversation_id ?? "", UUID_PATTERN);
    const parsedEvolutionOutput = parseAgyStdoutJson(jsonRun.stdout) as {
      ok?: boolean;
      marker?: string;
    };
    assert.equal(parsedEvolutionOutput.ok, true, "parseAgyStdoutJson must unwrap structured_output");
    assert.equal(parsedEvolutionOutput.marker, marker);

    // 4. Real `agy -p --output-format stream-json --json-schema <scheduledResultSchema>` -> Scheduled-task parser
    const schemaFile = path.join(tmpRoot, "scheduled-schema.json");
    fs.writeFileSync(schemaFile, JSON.stringify(scheduledResultSchema), { mode: 0o600 });
    const streamRun = spawnSync(
      agyConfig.binary,
      [
        "-p",
        `Do not call tools. Return outcome="succeeded", summary="${marker} ok", reason="", recovery=null.`,
        "--dangerously-skip-permissions",
        "--output-format",
        "stream-json",
        "--json-schema",
        schemaFile,
        "--model",
        smokeModel,
        "--print-timeout",
        "45s",
      ],
      { cwd: tmpRoot, env: runEnv, encoding: "utf8", timeout: 60_000 },
    );
    assert.equal(
      streamRun.status,
      0,
      `real agy --output-format stream-json failed: ${streamRun.stderr || streamRun.stdout}`,
    );
    let streamConvId = "";
    let streamPayload: unknown = null;
    let streamText = "";
    for (const line of streamRun.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const extracted = extractAgyStreamEvent(parsed);
      if (extracted.conversationId) streamConvId = extracted.conversationId;
      if (extracted.resultPayload !== undefined) streamPayload = extracted.resultPayload;
      if (extracted.text !== undefined) streamText = extracted.text;
    }
    assert.match(streamConvId, UUID_PATTERN, "extractAgyStreamEvent must extract real conversation_id");
    assert.notEqual(streamPayload, null, "extractAgyStreamEvent must unwrap structured_output from result event");
    const scheduledParsed = parseScheduledResult(
      streamPayload !== null ? JSON.stringify(streamPayload) : streamText,
    );
    assert.equal(scheduledParsed.outcome, "succeeded");
    assert.ok(scheduledParsed.summary.includes(marker));
    assert.equal(scheduledParsed.recovery, null);

    // 5. Feed REAL agy-generated native conversational transcript into ALL 4 consumers
    // (--json-schema may complete via structured finish tool call without plain assistant text)
    const chatRun = spawnSync(
      agyConfig.binary,
      [
        "-p",
        `Do not call tools. Reply in one short plain-text sentence containing ${marker} (literal </USER_REQUEST> test).`,
        "--dangerously-skip-permissions",
        "--output-format",
        "json",
        "--model",
        smokeModel,
        "--print-timeout",
        "45s",
      ],
      { cwd: tmpRoot, env: runEnv, encoding: "utf8", timeout: 60_000 },
    );
    assert.equal(
      chatRun.status,
      0,
      `real agy plain conversation failed: ${chatRun.stderr || chatRun.stdout}`,
    );
    const chatEnvelope = JSON.parse(chatRun.stdout.trim()) as {
      conversation_id?: string;
      status?: string;
    };
    assert.equal(chatEnvelope.status, "SUCCESS");
    assert.match(chatEnvelope.conversation_id ?? "", UUID_PATTERN);
    const realConvId = chatEnvelope.conversation_id!;
    const realConvDir = path.join(agyConfig.brainDirectory, realConvId);
    const realFullTranscript = path.join(realConvDir, ".system_generated", "logs", "transcript_full.jsonl");
    const realCompactTranscript = path.join(realConvDir, ".system_generated", "logs", "transcript.jsonl");
    assert.ok(
      fs.existsSync(realFullTranscript) || fs.existsSync(realCompactTranscript),
      `real agy transcript missing under ${realConvDir}`,
    );

    const isolatedHome = path.join(tmpRoot, "isolated-home");
    const isolatedAgyDir = path.join(isolatedHome, ".gemini", "antigravity-cli");
    const isolatedBrain = path.join(isolatedAgyDir, "brain");
    const isolatedConvDir = path.join(isolatedBrain, realConvId);
    fs.mkdirSync(isolatedBrain, { recursive: true });
    fs.cpSync(realConvDir, isolatedConvDir, { recursive: true });
    const repoDir = path.join(tmpRoot, "git-repo");
    initTempGitRepo(repoDir);
    fs.writeFileSync(
      path.join(isolatedConvDir, ".runweave-agy-meta.json"),
      JSON.stringify({ conversationId: realConvId, cwd: repoDir, workspacePaths: [repoDir] }),
    );

    // 5a. App Server AgyConversationReader (turn settlement + outer tag stripping)
    const convReader = new AgyConversationReader(new AgySessionReader(isolatedBrain));
    const conv = await convReader.read({ agent: "agy", threadId: realConvId, cwd: repoDir });
    assert.ok(conv && conv.turns.length >= 1, "AgyConversationReader must parse real agy transcript");
    const userMsg = conv.turns[0]!.messages.find((m) => m.role === "user");
    const assistantMsg = conv.turns[0]!.messages.findLast((m) => m.role === "assistant");
    assert.ok(userMsg?.text.includes(marker), "user prompt must preserve marker");
    assert.ok(
      userMsg?.text.includes("literal </USER_REQUEST> test"),
      "outer tag stripper must preserve literal </USER_REQUEST> inside prompt",
    );
    assert.ok(
      !userMsg?.text.includes("<ADDITIONAL_METADATA>"),
      "user prompt must strip trailing ADDITIONAL_METADATA",
    );
    assert.equal(assistantMsg?.phase, "final", "settled real agy turn must mark final assistant message");
    assert.equal(conv.turns[0]!.inProgress, false);
    assert.ok(conv.turns[0]!.completedAt);
    const preview = await convReader.summary({ agent: "agy", threadId: realConvId, cwd: repoDir });
    assert.ok(preview?.preview, "AgyConversationReader.summary must produce non-empty preview");

    // 5b. Session Search (`discoverAgy` + `parseNativeRow` + `context` SHA-256 verification)
    const searchDb = new SessionSearchDatabase(path.join(tmpRoot, "search.sqlite"));
    const scanner = new NativeSearchScanner(searchDb, [{ provider: "agy", path: isolatedBrain }]);
    try {
      await scanner.refresh();
      const sources = searchDb.sources();
      assert.equal(sources.length, 1);
      if (fs.existsSync(realFullTranscript)) {
        assert.ok(
          sources[0]!.file.endsWith("transcript_full.jsonl"),
          "session-search must prefer transcript_full.jsonl over truncated transcript.jsonl",
        );
      }
      assert.equal(sources[0]!.usable, true);
      assert.ok(sources[0]!.repositoryId, "session-search must resolve temp git repo identity");
      const searchRes = searchDb.search(
        {
          query: marker,
          provider: "agy",
          level: "chat",
          limit: 10,
          repositoryId: sources[0]!.repositoryId!,
        },
        scanner.status(),
      );
      assert.ok(searchRes.hits.length >= 1, "session-search must index and find real agy transcript");
      const hitContext = await scanner.context(searchRes.hits[0]!.id);
      assert.equal(hitContext.sourceState, "verified");
    } finally {
      await scanner.close();
    }

    // 5c. Daily Record (`collectNative` with real agy transcript)
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    const daily = await collectNative({
      from: today,
      to: today,
      timeZone: "Asia/Shanghai",
      home: isolatedHome,
      providers: ["agy"],
      noIndex: true,
    });
    const agyReceipt = daily.sources.find((s) => s.provider === "agy");
    assert.equal(agyReceipt?.status, "complete");
    assert.equal(agyReceipt?.scannedFiles, 1, "daily-record must not double-scan transcript + transcript_full");
    assert.ok(
      daily.materials.some(
        (m) => m.provider === "agy" && m.threadId === realConvId && m.text.includes(marker),
      ),
      "daily-record must collect real agy user/assistant materials with created_at timestamp",
    );

    // 5d. Exact resume target resolution against isolated brain
    const previousAgyConfigDir = process.env.RUNWEAVE_AGY_CONFIG_DIR;
    process.env.RUNWEAVE_AGY_CONFIG_DIR = isolatedAgyDir;
    try {
      const resolvedResume = await getAgentAdapter("agy").resolveResumeTarget(realConvId);
      assert.equal(resolvedResume, realConvId);
      fs.rmSync(path.join(isolatedConvDir, ".system_generated", "logs"), {
        recursive: true,
        force: true,
      });
      await assert.rejects(
        () => getAgentAdapter("agy").resolveResumeTarget(realConvId),
        /not found/i,
        "recover must fail explicitly when target agy transcript is missing",
      );
    } finally {
      if (previousAgyConfigDir === undefined) delete process.env.RUNWEAVE_AGY_CONFIG_DIR;
      else process.env.RUNWEAVE_AGY_CONFIG_DIR = previousAgyConfigDir;
    }

    console.log(
      `AGY real-binary contract passed (agy ${catalog.version}, ${catalog.models.length} models, json/stream-json structured_output, real transcript -> ConversationReader/SessionSearch/DailyRecord/Resume)`,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
