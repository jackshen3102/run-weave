import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { ProviderProcessError } from "../../evolution/providers/output";
import type {
  HeadlessExecutionFacet,
  HeadlessInvocationPlan,
  HeadlessRawExecutionResult,
  HeadlessRunRequest,
  NormalizedHeadlessEvent,
} from "./types";
import { headlessWatchdogScript } from "./watchdog-entry";

const TERMINATION_GRACE_MS = 2_500;

export async function runHeadlessInvocation(params: {
  request: HeadlessRunRequest;
  plan: HeadlessInvocationPlan;
  facet: HeadlessExecutionFacet;
}): Promise<HeadlessRawExecutionResult> {
  const { request, plan, facet } = params;
  if (request.signal?.aborted) {
    throw new Error("provider_cancelled");
  }
  const startedAt = Date.now();
  const watchdog = request.isolation?.watchdog;
  const child = spawnHeadlessChild(plan, request, watchdog);

  const termination = createTermination(child);
  let terminationReason: string | null = null;
  const recordTermination = (reason: string): void => {
    if (!terminationReason) {
      terminationReason = reason;
    }
    termination(reason);
  };
  const exitPromise = waitForExit(child);
  if (!child.pid) {
    recordTermination("provider_spawn_failed");
    await exitPromise;
    throw new Error("provider_spawn_failed");
  }

  if (request.callbacks?.onSpawn) {
    try {
      await request.callbacks.onSpawn(child.pid);
    } catch (error) {
      recordTermination("provider_owner_persist_failed");
      await exitPromise;
      throw error;
    }
  }
  if (request.signal?.aborted) {
    recordTermination("provider_cancelled");
    await exitPromise;
    throw new Error("provider_cancelled");
  }

  const timeout = setTimeout(
    () => recordTermination("provider_timeout"),
    request.limits.maxWallTimeMs,
  );
  timeout.unref();
  const onAbort = (): void => recordTermination("provider_cancelled");
  request.signal?.addEventListener("abort", onAbort, { once: true });

  if (plan.stdinText !== undefined && child.stdin) {
    child.stdin.on("error", () => {
      if (!watchdog) recordTermination("provider_stdin_failed");
    });
    child.stdin.end(plan.stdinText);
  }

  let stdout = "";
  let stderr = "";
  let totalBytes = 0;
  let lineBuffer = "";
  let threadId: string | null = null;
  const events: NormalizedHeadlessEvent[] = [];
  const rawEvents: unknown[] = [];
  let callbackQueue = Promise.resolve(true);

  const enqueueCallback = (action: () => Promise<boolean>): void => {
    callbackQueue = callbackQueue
      .then((accepted) => (accepted ? action() : false))
      .then(
        (accepted) => {
          if (!accepted) recordTermination("provider_output_limit_exceeded");
          return accepted;
        },
        () => {
          recordTermination("provider_output_persist_failed");
          return false;
        },
      );
  };

  const processLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      rawEvents.push(JSON.parse(trimmed) as unknown);
    } catch {
      /* Non-JSON diagnostic line */
    }
    const parsed = facet.parseStreamLine?.(trimmed);
    if (!parsed) return;
    const normalizedEvents = Array.isArray(parsed) ? parsed : [parsed];
    for (const normalized of normalizedEvents) {
      events.push(normalized);
      request.callbacks?.onEvent?.(normalized);
      if (normalized.kind === "thread_started" && normalized.threadId) {
        if (
          request.resumeThreadId &&
          normalized.threadId !== request.resumeThreadId
        ) {
          recordTermination("provider_thread_mismatch");
          return;
        }
        if (!threadId) {
          const startedId = normalized.threadId;
          threadId = startedId;
          if (request.callbacks?.onThread) {
            enqueueCallback(async () => {
              await request.callbacks!.onThread!(startedId);
              return true;
            });
          }
        }
      }
    }
  };

  const decoders = {
    stdout: new StringDecoder("utf8"),
    stderr: new StringDecoder("utf8"),
  };

  const handleChunk = (source: "stdout" | "stderr", chunk: Buffer): void => {
    totalBytes += chunk.byteLength;
    if (totalBytes > request.limits.maxOutputBytes) {
      recordTermination("provider_output_limit_exceeded");
      return;
    }
    const text = decoders[source].write(chunk);
    if (source === "stdout") {
      stdout += text;
      if (plan.streamMode === "jsonl") {
        lineBuffer += text;
        const lines = lineBuffer.split(/\r?\n/u);
        lineBuffer = lines.pop() ?? "";
        for (const line of lines) {
          processLine(line);
        }
      }
    } else {
      stderr += text;
    }
    if (request.callbacks?.onOutput) {
      const onOutput = request.callbacks.onOutput;
      enqueueCallback(async () => (await onOutput(text)) !== false);
    }
  };

  child.stdout?.on("data", (chunk: Buffer) => handleChunk("stdout", chunk));
  child.stderr?.on("data", (chunk: Buffer) => handleChunk("stderr", chunk));

  try {
    const exit = await exitPromise;
    const trailingStdout = decoders.stdout.end();
    const trailingStderr = decoders.stderr.end();
    if (trailingStdout) {
      stdout += trailingStdout;
      if (plan.streamMode === "jsonl") lineBuffer += trailingStdout;
      if (request.callbacks?.onOutput) {
        const onOutput = request.callbacks.onOutput;
        enqueueCallback(async () => (await onOutput(trailingStdout)) !== false);
      }
    }
    if (trailingStderr) {
      stderr += trailingStderr;
      if (request.callbacks?.onOutput) {
        const onOutput = request.callbacks.onOutput;
        enqueueCallback(async () => (await onOutput(trailingStderr)) !== false);
      }
    }
    if (plan.streamMode === "jsonl" && lineBuffer.trim()) {
      processLine(lineBuffer);
    } else if (plan.streamMode === "json" && stdout.trim()) {
      processLine(stdout);
    }
    await callbackQueue;

    if (exit.error) throw exit.error;
    const reason = terminationReason ?? exit.terminationReason;
    if (reason || exit.code !== 0) {
      throw new ProviderProcessError(
        reason ??
          (stderr.includes("schema")
            ? "provider_output_schema_rejected"
            : "provider_exit_nonzero"),
        stderr,
      );
    }
    return {
      exitCode: exit.code,
      signal: exit.signal,
      stdout,
      stderr,
      durationMs: Date.now() - startedAt,
      threadId,
      outputFile: plan.outputFile,
      maxOutputBytes: request.limits.maxOutputBytes,
      events,
      rawEvents,
    };
  } finally {
    clearTimeout(timeout);
    request.signal?.removeEventListener("abort", onAbort);
  }
}

function spawnHeadlessChild(
  plan: HeadlessInvocationPlan,
  request: HeadlessRunRequest,
  watchdog: NonNullable<HeadlessRunRequest["isolation"]>["watchdog"] | undefined,
): ChildProcess {
  if (watchdog) {
    const deadline = Date.now() + request.limits.maxWallTimeMs;
    const workDir = watchdog.workDir ?? plan.cwd;
    return spawn(
      process.execPath,
      [
        "-e",
        headlessWatchdogScript,
        plan.command,
        JSON.stringify(plan.args),
        workDir,
        String(deadline),
        String(request.limits.maxOutputBytes),
        plan.outputFile ?? "",
        JSON.stringify(watchdog.cleanupGlobs),
      ],
      {
        cwd: workDir,
        env: { ...plan.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: ["pipe", "pipe", "pipe", "ipc"],
        detached: process.platform !== "win32",
        windowsHide: true,
      },
    );
  }
  return spawn(plan.command, plan.args, {
    cwd: plan.cwd,
    env: plan.env,
    stdio: [plan.stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
}

const terminationReasons = new WeakMap<ChildProcess, string>();

function createTermination(child: ChildProcess): (reason: string) => void {
  return (reason) => {
    if (child.exitCode !== null || terminationReasons.has(child)) return;
    terminationReasons.set(child, reason);
    terminateProcessGroup(child, "SIGTERM");
    const forceTimer = setTimeout(() => {
      if (child.exitCode === null) terminateProcessGroup(child, "SIGKILL");
    }, TERMINATION_GRACE_MS);
    forceTimer.unref();
  };
}

function waitForExit(child: ChildProcess): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
  terminationReason?: string;
}> {
  return new Promise((resolve) => {
    child.once("error", (error) => resolve({ code: null, signal: null, error }));
    child.once("close", (code, signal) => {
      resolve({
        code,
        signal,
        terminationReason: terminationReasons.get(child),
      });
    });
  });
}

function terminateProcessGroup(
  child: ChildProcess,
  signal: NodeJS.Signals,
): void {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}
