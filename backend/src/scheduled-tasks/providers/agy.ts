import { buildAgyProcessEnvironment, resolveAgyConfiguration } from "@runweave/config-node/agy";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { codexScheduledEnvironment } from "./codex";
import {
  parseScheduledResult,
  scheduledPrompt,
  scheduledResultSchema,
} from "./result";
import type {
  ScheduledProviderAdapter,
  ScheduledProviderRequest,
  ScheduledProviderResult,
} from "./types";

const TERMINATION_GRACE_MS = 3_000;

export function agyScheduledEnvironment(
  source: NodeJS.ProcessEnv,
  runId: string,
  projectId: string | undefined,
): NodeJS.ProcessEnv {
  return buildAgyProcessEnvironment(
    codexScheduledEnvironment(source, runId, projectId),
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readConversationId(event: Record<string, unknown>): string {
  const result = asRecord(event.result);
  const stepUpdate = asRecord(event.step_update);
  for (const candidate of [
    event.conversationId,
    event.conversation_id,
    event.session_id,
    result?.conversation_id,
    result?.conversationId,
    stepUpdate?.conversation_id,
    stepUpdate?.conversationId,
  ]) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return "";
}

export function extractAgyStreamEvent(event: Record<string, unknown>): {
  conversationId: string;
  resultPayload?: unknown;
  text?: string;
  textDelta?: string;
} {
  const conversationId = readConversationId(event);
  if (typeof event.result === "string") {
    try {
      return {
        conversationId,
        resultPayload: JSON.parse(event.result) as unknown,
        text: event.result,
      };
    } catch {
      return { conversationId, text: event.result };
    }
  }
  const result = asRecord(event.result);
  if (result) {
    if (result.structured_output && typeof result.structured_output === "object") {
      return {
        conversationId,
        resultPayload: result.structured_output,
        ...(typeof result.response === "string" ? { text: result.response } : {}),
      };
    }
    if (typeof result.structured_output === "string") {
      try {
        return {
          conversationId,
          resultPayload: JSON.parse(result.structured_output) as unknown,
          text: result.structured_output,
        };
      } catch {
        return { conversationId, text: result.structured_output };
      }
    }
    if (typeof result.response === "string" && result.response.trim()) {
      try {
        return {
          conversationId,
          resultPayload: JSON.parse(result.response.trim()) as unknown,
          text: result.response,
        };
      } catch {
        return { conversationId, text: result.response };
      }
    }
    if ("outcome" in result) {
      return { conversationId, resultPayload: result };
    }
    return { conversationId };
  }
  const stepUpdate = asRecord(event.step_update);
  if (
    stepUpdate?.step_type === "agent_response" &&
    typeof stepUpdate.text_delta === "string"
  ) {
    return { conversationId, textDelta: stepUpdate.text_delta };
  }
  if (typeof event.content === "string" && event.content.trim()) {
    return { conversationId, text: event.content };
  }
  return { conversationId };
}

export class AgyScheduledTaskProvider implements ScheduledProviderAdapter {
  readonly provider = "agy" as const;

  constructor(
    private readonly binary = resolveAgyConfiguration().binary,
    private readonly autoReviewSupported = false,
    private readonly fullAccessSupported = false,
  ) {}

  async run(
    request: ScheduledProviderRequest,
  ): Promise<ScheduledProviderResult> {
    if (request.signal.aborted) throw new Error("provider_cancelled");
    if (request.executionPolicy === "auto-review" && !this.autoReviewSupported) {
      throw new Error("execution_policy_unavailable");
    }
    if (request.executionPolicy === "full-access" && !this.fullAccessSupported) {
      throw new Error("execution_policy_unavailable");
    }
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "runweave-scheduled-agy-result-"),
    );
    try {
      const schemaPath = path.join(directory, "result-schema.json");
      await writeFile(schemaPath, JSON.stringify(scheduledResultSchema), {
        mode: 0o600,
      });
      return await this.runWithSchema(request, schemaPath);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async runWithSchema(
    request: ScheduledProviderRequest,
    schemaPath: string,
  ): Promise<ScheduledProviderResult> {
    if (request.signal.aborted) throw new Error("provider_cancelled");
    const policyArgs =
      request.executionPolicy === "full-access"
        ? ["--dangerously-skip-permissions"]
        : request.executionPolicy === "auto-review"
          ? ["--mode", "auto"]
          : ["--sandbox"];
    const args = [
      "-p",
      scheduledPrompt(request.prompt, request.runId),
      "--output-format",
      "stream-json",
      "--json-schema",
      schemaPath,
      ...policyArgs,
      ...(request.model ? ["--model", request.model] : []),
      ...(request.effort ? ["--effort", request.effort] : []),
      ...(request.resumeThreadId ? ["--resume", request.resumeThreadId] : []),
    ];
    const child = spawn(this.binary, args, {
      cwd: request.workingDirectory,
      env: agyScheduledEnvironment(process.env, request.runId, request.projectId),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const exitPromise = waitForExit(child);
    const terminate = createTermination(child);
    if (!child.pid) {
      terminate("provider_spawn_failed");
      await exitPromise;
      throw new Error("provider_spawn_failed");
    }
    try {
      await request.onSpawn(child.pid);
    } catch (error) {
      terminate("provider_owner_persist_failed");
      await exitPromise;
      throw error;
    }
    if (request.signal.aborted) {
      terminate("provider_cancelled");
      await exitPromise;
      throw new Error("provider_cancelled");
    }
    const timeout = setTimeout(
      () => terminate("provider_timeout"),
      request.maxWallTimeMs,
    );
    timeout.unref();
    const onAbort = (): void => terminate("provider_cancelled");
    request.signal.addEventListener("abort", onAbort, { once: true });

    let threadId = request.resumeThreadId ?? "";
    let lastText = "";
    let streamedText = "";
    let resultPayload: unknown = null;
    let outputBytes = 0;
    let truncated = false;

    const handleLine = async (line: string): Promise<void> => {
      const trimmed = line.trim();
      if (!trimmed) return;
      outputBytes += Buffer.byteLength(trimmed);
      if (outputBytes <= request.maxOutputBytes) {
        await request.onOutput(`${trimmed}\n`);
      } else if (!truncated) {
        truncated = true;
      }
      try {
        const parsedLine = asRecord(JSON.parse(trimmed));
        if (!parsedLine) return;
        const extracted = extractAgyStreamEvent(parsedLine);
        if (extracted.conversationId && extracted.conversationId !== threadId) {
          threadId = extracted.conversationId;
          await request.onThread(threadId);
        }
        if (extracted.resultPayload !== undefined) {
          resultPayload = extracted.resultPayload;
        }
        if (extracted.text !== undefined) {
          lastText = extracted.text;
        }
        if (extracted.textDelta !== undefined) {
          streamedText += extracted.textDelta;
        }
      } catch {
        // Ignore non-JSON diagnostic lines.
      }
    };

    const stdoutDecoder = new StringDecoder("utf8");
    let buffer = "";
    const lineQueue: Promise<void>[] = [];
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += stdoutDecoder.write(chunk);
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        lineQueue.push(handleLine(line));
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (outputBytes < request.maxOutputBytes) {
        outputBytes += Buffer.byteLength(text);
        void request.onOutput(text);
      }
    });

    try {
      const exitCode = await exitPromise;
      buffer += stdoutDecoder.end();
      if (buffer.trim()) lineQueue.push(handleLine(buffer));
      await Promise.all(lineQueue);
      if (exitCode !== 0) {
        return {
          provider: this.provider,
          threadId,
          summary: lastText || streamedText || `agy exited with code ${exitCode}`,
          outcome: "failed",
          reason: `agy_exit_${exitCode}`,
        };
      }
      const parsed = parseScheduledResult(
        resultPayload !== null
          ? JSON.stringify(resultPayload)
          : lastText || streamedText,
      );
      return {
        provider: this.provider,
        threadId,
        summary: parsed.summary,
        outcome: parsed.outcome,
        reason: parsed.reason,
        ...(parsed.recovery !== undefined ? { recovery: parsed.recovery } : {}),
      };
    } finally {
      clearTimeout(timeout);
      request.signal.removeEventListener("abort", onAbort);
    }
  }
}

function waitForExit(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    child.once("exit", (code) => resolve(code));
    child.once("error", () => resolve(null));
  });
}

function createTermination(child: ChildProcess): (reason: string) => void {
  let sent = false;
  return () => {
    if (sent) return;
    sent = true;
    try {
      if (child.pid && process.platform !== "win32") {
        process.kill(-child.pid, "SIGTERM");
      } else {
        child.kill("SIGTERM");
      }
    } catch {
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (child.pid && process.platform !== "win32") {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // Ignore already-exited child.
      }
    }, TERMINATION_GRACE_MS);
    timer.unref();
  };
}
