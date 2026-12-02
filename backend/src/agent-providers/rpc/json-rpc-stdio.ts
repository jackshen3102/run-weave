import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { ControlRpcClient } from "../types";

export class JsonRpcError extends Error {
  constructor(
    message: string,
    readonly rpcCode?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "JsonRpcError";
  }
}

export interface JsonRpcStdioLaunchConfig {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  description?: string;
}

export interface JsonRpcStdioTransportOptions {
  label: string;
  resolveLaunch: () => JsonRpcStdioLaunchConfig;
  clientInfo?: { name: string; title?: string; version: string };
  autoInitialize?: boolean;
  requestTimeoutMs?: number;
  maxOutputBytes?: number;
  discardStderr?: boolean;
  numericRequestIds?: boolean;
  onSpawn?: (description: string) => void;
  onNotification?: (method: string, params: unknown) => void;
  onServerRequest?: (
    id: string | number,
    method: string,
    params: unknown,
  ) => void;
  onLost?: (error: Error) => void;
}

interface PendingWaiter {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

/** Shared stdio JSON-RPC transport supporting both singleton metadata clients and isolated sandboxed clients. */
export class JsonRpcStdioTransport implements ControlRpcClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private exitPromise: Promise<void> = Promise.resolve();
  private nextRequestId = 1;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private stdoutBytes = 0;
  private readonly waiters = new Map<string, PendingWaiter>();
  private initialized = false;
  private initializePromise: Promise<void> | null = null;
  private closing = false;

  constructor(private readonly options: JsonRpcStdioTransportOptions) {}

  async sendRequest(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (this.closing) {
      throw new Error(`${this.options.label} closed`);
    }
    if (
      this.options.autoInitialize !== false &&
      method !== "initialize" &&
      method !== "initialized"
    ) {
      await this.ensureInitialized();
    }
    return this.writeRequest(method, params, timeoutMs);
  }

  sendNotification(method: string, params?: unknown): void {
    const child = this.ensureChild();
    if (
      !child.stdin.writable ||
      child.stdin.destroyed ||
      child.stdin.writableEnded
    ) {
      return;
    }
    const payload =
      params === undefined ? { method } : { method, params };
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  sendRawMessage(message: unknown): void {
    const child = this.ensureChild();
    if (
      !child.stdin.writable ||
      child.stdin.destroyed ||
      child.stdin.writableEnded
    ) {
      return;
    }
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  shutdown(): void {
    const child = this.child;
    this.child = null;
    this.initialized = false;
    this.initializePromise = null;
    this.failAll(new Error(`${this.options.label} stopped.`));
    if (child && child.exitCode === null && !child.killed) {
      child.kill("SIGTERM");
    }
  }

  async close(graceMs = 1_500, deadlineMs = 2_500): Promise<void> {
    this.closing = true;
    const child = this.child;
    if (!child) return;
    this.failAll(new Error(`${this.options.label} closed.`));
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    if (child.exitCode === null && !child.killed) {
      child.kill("SIGTERM");
    }
    const kill = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    }, graceMs);
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.exitPromise,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(
            () => reject(new Error(`${this.options.label} process did not exit`)),
            deadlineMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(kill);
      if (deadline) clearTimeout(deadline);
      this.child = null;
      this.initialized = false;
      this.initializePromise = null;
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    if (this.initializePromise) return this.initializePromise;
    const clientInfo = this.options.clientInfo ?? {
      name: "runweave_rpc_client",
      title: "Runweave RPC Client",
      version: "0.1.0",
    };
    this.initializePromise = this.writeRequest("initialize", {
      clientInfo,
      capabilities: { experimentalApi: true },
    })
      .then(() => {
        this.initialized = true;
        this.sendNotification("initialized", null);
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (message.toLowerCase().includes("already initialized")) {
          this.initialized = true;
          return;
        }
        throw error;
      })
      .finally(() => {
        this.initializePromise = null;
      });
    return this.initializePromise;
  }

  private writeRequest(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    const child = this.ensureChild();
    const rawId = this.options.numericRequestIds
      ? this.nextRequestId++
      : `runweave-${this.options.label}-${this.nextRequestId++}`;
    const key = String(rawId);
    const message = JSON.stringify({ id: rawId, method, params });

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.waiters.delete(key);
        reject(new Error(`${this.options.label} request timed out: ${method}`));
      }, timeoutMs ?? this.options.requestTimeoutMs ?? 20_000);

      this.waiters.set(key, { method, resolve, reject, timeout });

      try {
        child.stdin.write(`${message}\n`);
      } catch (error) {
        clearTimeout(timeout);
        this.waiters.delete(key);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (
      this.child &&
      this.child.exitCode === null &&
      !this.child.killed &&
      this.child.stdin.writable
    ) {
      return this.child;
    }

    this.stdoutBuffer = "";
    this.stderrBuffer = "";
    this.stdoutBytes = 0;
    const launch = this.options.resolveLaunch();
    const child = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.exitPromise = new Promise((resolve) => {
      child.once("close", () => resolve());
    });

    child.on("spawn", () => {
      this.options.onSpawn?.(launch.description ?? launch.command);
    });

    const failChild = (error: Error): void => {
      if (this.child !== child) return;
      this.failAll(error);
      this.child = null;
      this.initialized = false;
      this.initializePromise = null;
      this.options.onLost?.(error);
    };

    child.stdin.on("error", (error) => {
      failChild(error);
      if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
    });
    child.on("error", (error) => {
      failChild(error);
    });
    child.on("close", (code, signal) => {
      if (this.child !== child) return;
      const details = this.stderrBuffer.trim();
      failChild(
        new Error(
          details ||
            `${this.options.label} exited with code ${code}${signal ? ` (${signal})` : ""}.`,
        ),
      );
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.child !== child) return;
      if (this.options.maxOutputBytes) {
        this.stdoutBytes += chunk.byteLength;
        if (this.stdoutBytes > this.options.maxOutputBytes) {
          failChild(new Error(`${this.options.label} output limit exceeded`));
          child.kill("SIGKILL");
          return;
        }
      }
      this.handleStdout(chunk.toString("utf8"));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (this.child !== child || this.options.discardStderr) return;
      this.stderrBuffer = `${this.stderrBuffer}${chunk.toString("utf8")}`.slice(
        -4_096,
      );
    });

    return child;
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line) {
        this.handleLine(line);
      }
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(line) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      parsed = raw as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId =
      typeof parsed.id === "string" || typeof parsed.id === "number";
    const hasMethod = typeof parsed.method === "string";

    if (hasId && hasMethod) {
      this.options.onServerRequest?.(
        parsed.id as string | number,
        parsed.method as string,
        parsed.params,
      );
      return;
    }

    if (!hasId && hasMethod) {
      this.options.onNotification?.(parsed.method as string, parsed.params);
      return;
    }

    if (!hasId) return;
    const key = String(parsed.id);
    const waiter = this.waiters.get(key);
    if (!waiter) return;

    this.waiters.delete(key);
    clearTimeout(waiter.timeout);

    if (parsed.error && typeof parsed.error === "object") {
      const errObj = parsed.error as {
        code?: number;
        message?: string;
        data?: unknown;
      };
      waiter.reject(
        new JsonRpcError(
          errObj.message || `${this.options.label} request failed: ${waiter.method}`,
          typeof errObj.code === "number" ? errObj.code : undefined,
          errObj.data,
        ),
      );
      return;
    }

    if (Object.prototype.hasOwnProperty.call(parsed, "result")) {
      waiter.resolve(parsed.result ?? null);
      return;
    }
    waiter.resolve(parsed.payload ?? null);
  }

  private failAll(error: Error): void {
    for (const waiter of this.waiters.values()) {
      clearTimeout(waiter.timeout);
      waiter.reject(error);
    }
    this.waiters.clear();
  }
}
