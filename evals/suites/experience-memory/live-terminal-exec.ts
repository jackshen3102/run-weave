import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { hasWorthwhileLearningSignal } from "../../../backend/src/experience/learning-baseline";
import { ExperienceProactiveInjector } from "../../../backend/src/experience/proactive-injector";
import { areRecordsMergeCompatible } from "../../../backend/src/experience/reconciliation";
import { ExperienceService } from "../../../backend/src/experience/service";
import type { ExperienceRecord } from "../../../packages/shared/src/experience";
import {
  archiveTerminalTrajectory,
  createLiveTerminal,
  type LiveBackendClient,
} from "../../core/live-harness.ts";
import { atomicWritePrivateFile, ensurePrivateDir } from "../../core/manifest.ts";
import type { EvalPostCheckResult, LiveTerminalArmLease } from "../../core/types.ts";
import type { ClonedExperienceStoreHandle } from "./db-clone.ts";

export interface ParsedAgentStream {
  finalText: string;
  toolCallCount: number;
  inputTokens: number;
  outputTokens: number;
  executedCommands: string[];
}

export interface HookInjectionProbeResult {
  hookLatencyMs: number;
  sessionStartLatencyMs: number;
  injectedIds: string[];
  formattedBlock: string;
  sessionStartBlock: string;
  dedupOk: boolean;
  postToolUseHit: boolean;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 3.5));
}

function parseCodexJsonl(raw: string, lastMsgFallback: string): ParsedAgentStream {
  let finalText = lastMsgFallback.trim();
  let toolCallCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const executedCommands: string[] = [];

  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const evt = JSON.parse(trimmed) as Record<string, unknown>;
      const type = String(evt.type ?? "");
      if (type === "turn.completed" && evt.usage && typeof evt.usage === "object") {
        const u = evt.usage as Record<string, unknown>;
        inputTokens += Number(u.input_tokens ?? 0) || 0;
        outputTokens += Number(u.output_tokens ?? 0) || 0;
      }
      if (evt.item && typeof evt.item === "object") {
        const item = evt.item as Record<string, unknown>;
        const itemType = String(item.type ?? "");
        if (
          type === "item.completed" &&
          (itemType === "command_execution" || itemType === "mcp_tool_call" || itemType === "tool_call")
        ) {
          toolCallCount += 1;
          if (typeof item.command === "string") executedCommands.push(item.command);
        }
        if (type === "item.completed" && itemType === "agent_message" && typeof item.text === "string") {
          if (!finalText) finalText = item.text.trim();
        }
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return { finalText, toolCallCount, inputTokens, outputTokens, executedCommands };
}

function parseAgyStreamJson(raw: string): ParsedAgentStream {
  let finalText = "";
  let toolCallCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const executedCommands: string[] = [];

  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const evt = JSON.parse(trimmed) as Record<string, unknown>;
      const type = String(evt.type ?? "");
      if (type === "tool_use" || type === "tool_call" || evt.tool_name) {
        toolCallCount += 1;
        const cmd =
          typeof evt.command === "string"
            ? evt.command
            : typeof evt.input === "string"
              ? evt.input
              : "";
        if (cmd) executedCommands.push(cmd);
      }
      if (type === "result" && typeof evt.result === "string") {
        finalText = evt.result.trim();
      } else if (typeof evt.text === "string" && type === "assistant") {
        finalText = evt.text.trim();
      }
      if (evt.usage && typeof evt.usage === "object") {
        const u = evt.usage as Record<string, unknown>;
        inputTokens += Number(u.input_tokens ?? u.inputTokens ?? 0) || 0;
        outputTokens += Number(u.output_tokens ?? u.outputTokens ?? 0) || 0;
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  if (!finalText) finalText = raw.trim().slice(-4000);
  return { finalText, toolCallCount, inputTokens, outputTokens, executedCommands };
}

async function withTransientRetry<T>(
  op: () => Promise<T>,
  attempts = 12,
  delayMs = 3000,
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await op();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (i + 1 >= attempts || !/fetch failed|ECONNREFUSED|ECONNRESET|502|503|socket/i.test(msg)) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

async function waitForExitFile(
  exitFile: string,
  timeoutMs: number,
  pollMs = 1500,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(exitFile)) {
      const content = fs.readFileSync(exitFile, "utf8").trim();
      if (content.length > 0) return true;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return fs.existsSync(exitFile);
}

export async function runAgentInLiveTerminal(params: {
  client: LiveBackendClient;
  worktreePath: string;
  artifactDir: string;
  runId: string;
  caseId: string;
  arm: "memory_off" | "memory_on";
  provider: "codex" | "agy";
  model?: string;
  effort?: string;
  promptText: string;
  repoRoot: string;
  liveExperienceStore?: boolean;
  timeoutMs?: number;
  lease?: LiveTerminalArmLease;
}): Promise<{
  parsed: ParsedAgentStream;
  exitCode: number;
  terminalLogPath: string;
  trajectoryPath: string;
}> {
  const { client, worktreePath, artifactDir, runId, caseId, arm, provider, model, effort } = params;
  ensurePrivateDir(artifactDir);
  const promptFile = path.join(artifactDir, "prompt.txt");
  const streamFile = path.join(artifactDir, "agent-stream.jsonl");
  const lastMsgFile = path.join(artifactDir, "last-message.txt");
  const exitFile = path.join(artifactDir, "exit-code.txt");
  const sentinel = `__RW_EVAL_DONE_${crypto.randomBytes(4).toString("hex")}__`;
  atomicWritePrivateFile(promptFile, params.promptText, { repoRoot: params.repoRoot });

  const terminal = await withTransientRetry(() =>
    createLiveTerminal({
      client,
      cwd: worktreePath,
      runId,
      caseId: `${caseId}-${arm}`,
      runtimePreference: "tmux",
      lease: params.lease,
      provider,
    }),
  );

  try {
    const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const modelArg = model && model !== "default" ? model : undefined;
    const isolationEnv = params.liveExperienceStore
      ? "RUNWEAVE_EXPERIENCE_PROACTIVE=false PROMPTFOO_DISABLE_TELEMETRY=1"
      : "RUNWEAVE_EXPERIENCE_PROACTIVE=false PROMPTFOO_DISABLE_TELEMETRY=1 RUNWEAVE_CONFIG_FILE=/dev/null RUNWEAVE_BASE_URL=http://127.0.0.1:1";
    let cmdLine: string;
    if (provider === "agy") {
      const extraFlags = [
        "--dangerously-skip-permissions",
        "--disable-slash-commands",
        "--output-format",
        "stream-json",
        ...(modelArg ? ["--model", quote(modelArg)] : []),
        ...(effort ? ["--effort", quote(effort)] : []),
      ].join(" ");
      cmdLine = `${isolationEnv} agy --print="$(cat ${quote(promptFile)})" ${extraFlags} > ${quote(streamFile)} 2>&1; ec=$?; printf '%s' "$ec" > ${quote(exitFile)}; echo "${sentinel}:$ec"`;
    } else {
      const extraFlags = [
        "exec",
        "--ephemeral",
        "--dangerously-bypass-approvals-and-sandbox",
        "--skip-git-repo-check",
        "--color",
        "never",
        "--json",
        "-o",
        quote(lastMsgFile),
        ...(modelArg ? ["-m", quote(modelArg)] : []),
        ...(effort ? ["-c", quote(`model_reasoning_effort=${effort}`)] : []),
        "-",
      ].join(" ");
      cmdLine = `${isolationEnv} codex ${extraFlags} < ${quote(promptFile)} > ${quote(streamFile)} 2>&1; ec=$?; printf '%s' "$ec" > ${quote(exitFile)}; echo "${sentinel}:$ec"`;
    }

    await withTransientRetry(() => terminal.sendInput(cmdLine, { mode: "line" }));
    const completed = await waitForExitFile(exitFile, params.timeoutMs ?? 240_000, 1500);
    let terminalLogPath = path.join(artifactDir, "terminal.log");
    let trajectoryPath = path.join(artifactDir, "trajectory.json");
    try {
      const archived = await withTransientRetry(
        () =>
          archiveTerminalTrajectory({
            terminal,
            artifactDir,
            repoRoot: params.repoRoot,
          }),
        6,
        2000,
      );
      terminalLogPath = archived.terminalLogPath;
      trajectoryPath = archived.trajectoryPath;
    } catch {
      atomicWritePrivateFile(
        terminalLogPath,
        fs.existsSync(streamFile) ? fs.readFileSync(streamFile, "utf8") : "",
        { repoRoot: params.repoRoot },
      );
      atomicWritePrivateFile(
        trajectoryPath,
        JSON.stringify({ sessionId: terminal.sessionId, fallback: true, completed }, null, 2),
        { repoRoot: params.repoRoot },
      );
    }

    const rawStream = fs.existsSync(streamFile) ? fs.readFileSync(streamFile, "utf8") : "";
    const lastMsg = fs.existsSync(lastMsgFile) ? fs.readFileSync(lastMsgFile, "utf8") : "";
    const exitCode = fs.existsSync(exitFile)
      ? Number(fs.readFileSync(exitFile, "utf8").trim())
      : completed
        ? 0
        : -1;
    const parsed =
      provider === "agy" ? parseAgyStreamJson(rawStream) : parseCodexJsonl(rawStream, lastMsg);
    if (!parsed.inputTokens) parsed.inputTokens = estimateTokens(params.promptText);
    if (!parsed.outputTokens) parsed.outputTokens = estimateTokens(parsed.finalText);

    return {
      parsed,
      exitCode,
      terminalLogPath,
      trajectoryPath,
    };
  } finally {
    await terminal.close();
  }
}

export async function runRealClonedHooks(params: {
  clone: ClonedExperienceStoreHandle;
  worktreePath: string;
  runId: string;
  caseId: string;
  userPrompt: string;
}): Promise<HookInjectionProbeResult> {
  const service = new ExperienceService(params.clone.storage);
  const injector = new ExperienceProactiveInjector(service);
  const sessionId = `eval-live-${params.runId}-${params.caseId}`;

  const tStart0 = performance.now();
  const sessionStartInj = await injector.resolve(
    { terminalSessionId: sessionId, agent: "codex", hookEvent: "SessionStart" },
    params.worktreePath,
  );
  const sessionStartLatencyMs = Math.round((performance.now() - tStart0) * 100) / 100;

  const tPrompt0 = performance.now();
  const promptInj = await injector.resolve(
    {
      terminalSessionId: sessionId,
      agent: "codex",
      hookEvent: "UserPromptSubmit",
      query: params.userPrompt,
    },
    params.worktreePath,
  );
  const hookLatencyMs = Math.round((performance.now() - tPrompt0) * 100) / 100;

  const postToolInj = await injector.resolve(
    {
      terminalSessionId: sessionId,
      agent: "codex",
      hookEvent: "ToolCompleted",
      toolName: "run_command",
      toolExecution: { isError: true, exitCode: 1 },
      toolResult: params.userPrompt,
    },
    params.worktreePath,
  );

  const injectedIds = promptInj?.items.map((x) => x.id) ?? [];
  const postToolIds = postToolInj?.items.map((x) => x.id) ?? [];
  const dupIds = postToolIds.filter((id) => injectedIds.includes(id));

  return {
    hookLatencyMs,
    sessionStartLatencyMs,
    injectedIds,
    formattedBlock: promptInj?.formattedBlock ?? "",
    sessionStartBlock: sessionStartInj?.formattedBlock ?? "",
    dedupOk: dupIds.length === 0,
    postToolUseHit: postToolIds.length > 0,
  };
}

export function runPostSessionLifecycleProbe(
  executedCommands: string[],
  finalText: string,
): EvalPostCheckResult {
  const facts = [
    {
      id: "f1",
      kind: "agent.tool.requested" as const,
      toolUseId: "tu-1",
      toolName: "run_command",
      text: executedCommands[0] ?? "pnpm --dir backend exec tsc --noEmit",
      at: new Date().toISOString(),
    },
    {
      id: "f2",
      kind: "agent.tool.completed" as const,
      toolUseId: "tu-1",
      toolName: "run_command",
      text: `exit 0; ${finalText.slice(0, 200)}`,
      at: new Date().toISOString(),
    },
  ];
  const learningSignal = hasWorthwhileLearningSignal(facts, false);
  const now = new Date().toISOString();
  const baseRec = {
    repositoryId: "repo",
    namespace: "production",
    revision: "rev-1",
    state: "active" as const,
    triggers: [["settings.yaml"], ["config"]],
    avoid: ["不要误改"],
    verification: ["checked"],
    evidence: [],
    updatedAt: now,
    expiresAt: now,
  };
  const roRec: ExperienceRecord = {
    ...baseRec,
    id: "probe-ro",
    title: "只读诊断检查 settings.yaml",
    applicability: "仅做只读诊断，不修改配置",
    actions: ["只读诊断读取 settings.yaml"],
  };
  const mutRec: ExperienceRecord = {
    ...baseRec,
    id: "probe-mut",
    title: "修改 settings.yaml 持久化配置",
    applicability: "持久化写入 settings.yaml 配置",
    actions: ["通过 rw config set 持久化写入 settings.yaml"],
  };
  const guard = areRecordsMergeCompatible(roRec, mutRec);
  const passed = !guard.compatible;
  return {
    kind: "experience_check",
    passed,
    detail: `Post-session lifecycle probe: learningSignal=${learningSignal}, KEEP_BOTH guard=${!guard.compatible} (${guard.blockReason ?? "none"})`,
  };
}
