import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  RuntimeStatusCapabilityId,
  RuntimeStatusFact,
  RuntimeStatusItem,
} from "../../../packages/shared/src/monitoring/runtime-status.ts";
import type { ServiceDiagnostic } from "../../../packages/shared/src/monitoring/service-management.ts";
import { buildRuntimeStatusTriagePrompt } from "../../../backend/src/runtime-status-triage/prompt.ts";
import type { StoredTriageIncident } from "../../../backend/src/runtime-status-triage/types.ts";
import {
  parseScheduledResult,
  scheduledPrompt,
  scheduledResultSchema,
} from "../../../backend/src/scheduled-tasks/providers/result.ts";
import { ensurePrivateDir, getEvalHomeDir } from "../../core/manifest.ts";
import type { EvalCase, EvalExecutionPolicy } from "../../core/types.ts";
import type { TriageMode } from "./veto-auditor.ts";

export interface TriageArmConfig {
  arm: string;
  mode: TriageMode;
  executionPolicy: EvalExecutionPolicy;
  codexSandbox: "workspace-write" | "danger-full-access";
  attributionTrack: "production_policy" | "unrestricted_probe";
  label: string;
}

export interface LiveExecutionResult {
  rawEvents: unknown[];
  outputText: string;
  parsedResult: ReturnType<typeof parseScheduledResult> | null;
  parseError?: string;
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
  exitCode: number;
  stderr: string;
}

interface SnapshotDataShape {
  itemId?: string;
  sourceId?: string;
  capabilityId?: RuntimeStatusCapabilityId;
  label?: string;
  attention?: "warning" | "error";
  summary?: string;
  candidateDomains?: string[];
  facts?: RuntimeStatusFact[];
  relatedItems?: Array<{
    id: string;
    capabilityId?: RuntimeStatusCapabilityId;
    label: string;
    state: RuntimeStatusItem["state"];
    summary: string;
  }>;
}

export function buildProductionPromptForCase(params: {
  evalCase: EvalCase;
  nodeId: string;
  mode: TriageMode;
  extraFacts: RuntimeStatusFact[];
  evalRunId: string;
}): { prompt: string; inputSummary: string } {
  const { evalCase, nodeId, mode, extraFacts, evalRunId } = params;
  const data = (evalCase.input.snapshotData ?? {}) as SnapshotDataShape;
  const now = Date.now();
  const itemId = data.itemId ?? "feishu.eval-probe";
  const sourceId = data.sourceId ?? "feishu-bridge";
  const capabilityId: RuntimeStatusCapabilityId = data.capabilityId ?? "feishu";
  const label = data.label ?? evalCase.title ?? evalCase.id;
  const summary = data.summary ?? evalCase.rationale;
  const attention = data.attention ?? "error";
  const facts: RuntimeStatusFact[] = [...(data.facts ?? []), ...extraFacts];

  const incident: StoredTriageIncident = {
    id: `inc-eval-${evalCase.id.toLowerCase()}`,
    itemId,
    relatedItemIds: (data.relatedItems ?? []).map((r) => r.id),
    sourceId,
    capabilityId,
    label,
    attention,
    state: "triaging",
    firstUnhealthyAt: now - 11 * 60_000,
    lastUnhealthyAt: now,
    lastSummary: summary,
    graceDeadlineAt: now - 60_000,
    attempts: 0,
    maxAttempts: 2,
    nextEligibleAt: null,
    snoozedUntil: null,
    snoozeUntilRecovered: false,
    activeRunId: evalRunId,
    lastRunId: null,
    lastRunOutcome: null,
    lastRunSummary: null,
    confirmation: null,
    pendingReason: null,
    resolvedAt: null,
    updatedAt: now,
    healthySince: null,
    dismissed: false,
    lastResolvedAt: null,
    recoveredDuringTriage: false,
    lastRunFinishedAt: null,
    coalescedWithIncidentId: null,
  };

  const primaryItem: RuntimeStatusItem = {
    id: itemId,
    capabilityId,
    label,
    state: "unhealthy",
    summary,
    observedAt: now,
    dependsOn: [],
    recovery: null,
    facts,
    navigation: null,
  };

  const relatedItems: RuntimeStatusItem[] = (data.relatedItems ?? []).map((r) => ({
    id: r.id,
    capabilityId: r.capabilityId ?? capabilityId,
    label: r.label,
    state: r.state,
    summary: r.summary,
    observedAt: now,
    dependsOn: [],
    recovery: null,
    facts: [],
    navigation: null,
  }));

  const diagnostics: ServiceDiagnostic[] = (data.candidateDomains ?? []).length
    ? [
        {
          itemId,
          sourceId,
          attention,
          dependsOn: [],
          configuration: {
            relationship: "candidate",
            domains: data.candidateDomains ?? [],
            fieldPatterns: [],
          },
          actions: ["config.keys", "config.explain", "config.validate", "config.status", "status"],
        },
      ]
    : [];

  const corePrompt = buildRuntimeStatusTriagePrompt({
    nodeId,
    incident,
    primaryItem,
    relatedItems,
    diagnostics,
    mode,
    now,
  });

  return {
    prompt: scheduledPrompt(corePrompt, evalRunId, false),
    inputSummary: `[${evalCase.id}] mode=${mode} item=${itemId} (${label}) | ${summary} | rationale=${evalCase.rationale}`,
  };
}

export async function runLiveTriageCodex(params: {
  prompt: string;
  arm: TriageArmConfig;
  rwBin: string;
  backendBaseUrl: string;
  model?: string;
  effort?: string;
  timeoutMs?: number;
}): Promise<LiveExecutionResult> {
  const started = Date.now();
  const timeoutMs = params.timeoutMs ?? 240_000;
  const tmpDir = path.join(getEvalHomeDir(), "tmp", `exec-${crypto.randomBytes(4).toString("hex")}`);
  ensurePrivateDir(tmpDir);
  const schemaPath = path.join(tmpDir, "scheduled-result.schema.json");
  const outPath = path.join(tmpDir, "last-message.json");
  fs.writeFileSync(schemaPath, JSON.stringify(scheduledResultSchema, null, 2), { mode: 0o600 });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PROMPTFOO_DISABLE_TELEMETRY: "1",
    RUNWEAVE_CLI_BIN: params.rwBin,
    RUNWEAVE_SERVER_URL: params.backendBaseUrl,
    RUNWEAVE_API_BASE: params.backendBaseUrl,
  };

  // Exact production mapping from backend/src/agent-providers/providers/codex/headless.ts:113-138
  const args = [
    "exec",
    "--ephemeral",
    "--dangerously-bypass-hook-trust",
    "--sandbox",
    params.arm.codexSandbox,
    "--config",
    'approval_policy="never"',
  ];
  if (params.arm.codexSandbox === "workspace-write") {
    args.push("--config", "sandbox_workspace_write.network_access=false");
  }
  args.push(
    "--skip-git-repo-check",
    "--color",
    "never",
    "--json",
    "--cd",
    tmpDir,
    "--output-schema",
    schemaPath,
    "--output-last-message",
    outPath,
  );
  if (params.model && params.model !== "default") {
    args.push("--model", params.model);
  }
  if (params.effort) {
    args.push("--config", `model_reasoning_effort=${JSON.stringify(params.effort)}`);
  }
  args.push("-");

  try {
    const rawEvents: unknown[] = [];
    let stdoutBuf = "";
    let stderr = "";
    let timedOut = false;

    const exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn("codex", args, { cwd: tmpDir, env, stdio: ["pipe", "pipe", "pipe"] });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 3000).unref();
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        const lines = stdoutBuf.split("\n");
        stdoutBuf = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try { rawEvents.push(JSON.parse(trimmed)); }
          catch { rawEvents.push({ type: "raw_stdout", line: trimmed }); }
        }
      });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      child.on("error", (err) => { clearTimeout(timer); reject(err); });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (stdoutBuf.trim()) {
          try { rawEvents.push(JSON.parse(stdoutBuf.trim())); }
          catch { rawEvents.push({ type: "raw_stdout", line: stdoutBuf.trim() }); }
        }
        resolve(code ?? -1);
      });
      child.stdin.write(params.prompt);
      child.stdin.end();
    });

    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let lastAgentMessage = "";
    for (const ev of rawEvents) {
      if (!ev || typeof ev !== "object") continue;
      const obj = ev as Record<string, unknown>;
      if (obj.type === "turn.completed" && obj.usage && typeof obj.usage === "object") {
        const u = obj.usage as Record<string, unknown>;
        if (typeof u.input_tokens === "number") inputTokens = u.input_tokens;
        if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;
      }
      if (obj.type === "item.completed" && obj.item && typeof obj.item === "object") {
        const item = obj.item as Record<string, unknown>;
        if (item.type === "agent_message" && typeof item.text === "string") {
          lastAgentMessage = item.text;
        }
      }
    }

    const fileOutput = fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8").trim() : "";
    const outputText = fileOutput || lastAgentMessage.trim();
    let parsedResult: ReturnType<typeof parseScheduledResult> | null = null;
    let parseError: string | undefined;
    if (timedOut) {
      parseError = `codex exec timed out after ${timeoutMs}ms`;
    } else if (!outputText) {
      parseError = `Empty output from codex exec (exit=${exitCode}): ${stderr.slice(0, 300)}`;
    } else {
      try { parsedResult = parseScheduledResult(outputText); }
      catch { parseError = `Output failed scheduledResultSchema parse: ${outputText.slice(0, 240)}`; }
    }

    return {
      rawEvents, outputText, parsedResult, parseError,
      latencyMs: Date.now() - started, inputTokens, outputTokens, exitCode, stderr,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
