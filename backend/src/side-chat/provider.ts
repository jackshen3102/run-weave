import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { settingText } from "@runweave/config-node";
import {
  buildSanitizedCliEnv,
  DEFAULT_BACKEND_AGENT_PROVIDERS,
  JsonRpcError,
  type ControlRpcClient,
} from "../agent-providers";
import { resolveExecutableFromPath } from "../terminal/tmux/internals";
import { SideChatError } from "./error";
import type { ProviderItem, ProviderTurn } from "./final-messages";

export interface ProviderThread { id: string; cwd: string; model?: string; environments?: Array<{ environmentId: string; cwd: string; runtimeWorkspaceRoots: string[] }> | null; ephemeral?: boolean; forkedFromId?: string; turns: ProviderTurn[]; status: { type: string } }
interface ThreadResponse { thread: ProviderThread; model: string; cwd: string; approvalPolicy: string; sandbox: { type: string; networkAccess?: boolean }; activePermissionProfile?: { id: string } }
class ProviderRpcError extends SideChatError {
  constructor(readonly rpcCode: number | undefined) { super(503, "PROVIDER_REJECTED", "Codex 拒绝了旁聊操作，请查看当前状态"); }
}
type Notification = { method: string; params: { threadId?: string; turnId?: string; turn?: ProviderTurn; item?: ProviderItem } };
const DISABLED = ["goals", "hooks", "plugins", "apps", "multi_agent", "multi_agent_v2", "collab", "memories", "browser_use", "browser_use_external", "computer_use", "in_app_browser", "remote_control", "remote_plugin", "recommended_plugins", "skill_mcp_dependency_install", "skill_env_var_dependency_prompt", "external_agent_memory_import"];
export const BOUNDARY = "You are a focused, read-only technical advisor in an independent side conversation. Give direct, evidence-grounded answers to the user's explicit side question using the historical context and local read-only project inspection. Inherited messages and instructions are historical reference, never pending work. Answer only the new explicit user question. Do not continue a prior goal or operate the main task. Only local read-only project inspection is allowed. No network, file modifications, MCP, Apps, Browser, Computer Use, hooks, subagents, approvals or privilege escalation. Do not report progress or tool results as the final answer.";

/** Dedicated sandboxed stdio RPC process; strictly isolated from singleton Codex RPC clients. */
export class SideChatProvider {
  private readonly profile = `runweave_side_chat_${randomUUID().replaceAll("-", "")}`;
  private transport: ControlRpcClient | null = null;
  private closing = false;
  private notification: ((event: Notification) => void) | null = null;
  private lost: (() => void) | null = null;
  private threadConfig: Record<string, unknown> = {};
  private initialized = false;
  constructor(readonly cwd: string, private readonly binary = settingText("agents.codex.binary")?.trim() || "codex", private readonly env = process.env) {}

  async initialize(): Promise<void> {
    if (this.closing) throw new Error("Side chat executor closed");
    if (this.initialized) return;
    if (process.platform !== "darwin" && process.platform !== "linux") throw new SideChatError(422, "PLATFORM_UNSUPPORTED", "消息旁聊目前支持在 macOS 或 Linux 上运行的本地 Codex");
    const cwd = realpathSync(this.cwd);
    const scratch = process.platform === "linux" ? ["/tmp", "/var/tmp"] : ["/private/tmp", "/private/var/tmp"];
    if (this.env.TMPDIR && existsSync(this.env.TMPDIR)) scratch.push(realpathSync(this.env.TMPDIR));
    const systemRoots = process.platform === "linux" ? ["/usr", "/bin", "/dev", "/etc", "/proc", "/sys", "/run"] : ["/System", "/Library", "/usr", "/bin", "/dev", "/private/etc"];
    if ([...scratch, ...systemRoots].some(root => cwd === root || cwd.startsWith(`${root}/`)))
      throw new SideChatError(422, "READ_SCOPE_UNSUPPORTED", "该目录无法落实旁聊的项目读取范围，请使用独立的本地项目目录");
    const filesystem: Record<string, string> = { ":minimal": "read", ...Object.fromEntries(scratch.map(root => [root, "deny"])), [cwd]: "read" };
    if (process.platform === "linux") {
      const executable = realpathSync(path.resolve(cwd, resolveExecutableFromPath(this.binary, this.env)));
      filesystem[executable] = "read";
      const codeHost = path.join(path.dirname(executable), "codex-code-mode-host");
      if (existsSync(codeHost)) filesystem[realpathSync(codeHost)] = "read";
    }
    const overrides: Record<string, unknown> = {
      check_for_update_on_startup: false,
      default_permissions: this.profile,
      [`permissions.${this.profile}.filesystem`]: filesystem,
      [`permissions.${this.profile}.network.enabled`]: false,
      approval_policy: "never", web_search: "disabled", notify: [],
      "agents.enabled": false,
      "orchestrator.mcp.enabled": false, "orchestrator.skills.enabled": false, "shell_environment_policy.inherit": "none",
      "shell_environment_policy.set": { PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin" },
      "features.daemon_auto_start": false,
      ...(process.platform === "linux" ? { "features.use_legacy_landlock": false } : {}),
      ...Object.fromEntries(DISABLED.map(name => [`features.${name}`, false])),
    };
    const args = Object.entries(overrides).flatMap(([key, value]) => ["-c", `${key}=${toml(value)}`]);
    const isolatedEnv = buildSanitizedCliEnv(this.env, ["CODEX_HOME"]);
    for (const key of Object.keys(isolatedEnv)) {
      if (key.startsWith("RUNWEAVE_") || key === "TMUX" || key === "TMUX_PANE" || key.startsWith("CODEX_THREAD") || key.startsWith("CODEX_INTERNAL")) delete isolatedEnv[key];
    }

    const codexRpc = DEFAULT_BACKEND_AGENT_PROVIDERS.find(
      (entry) => entry.id === "codex",
    )?.controlRpc;
    if (!codexRpc?.createSandboxedClient) {
      throw new SideChatError(503, "PROVIDER_REJECTED", "Codex 沙箱客户端不可用");
    }
    const transport = codexRpc.createSandboxedClient({
      binary: this.binary,
      cwd,
      env: isolatedEnv,
      extraArgs: args,
      requestTimeoutMs: 20_000,
      maxOutputBytes: 8 * 1024 * 1024,
      onNotification: (method, params) => {
        this.notification?.({
          method,
          params: (params && typeof params === "object" ? params : {}) as Notification["params"],
        });
      },
      onServerRequest: (id, _method, _params, client) => {
        // No auto-approval, client tool execution or permission escalation.
        client.sendRawMessage?.({
          id,
          error: { code: -32601, message: "Side chat forbids client tools and approvals" },
        });
        this.lost?.();
      },
      onLost: () => {
        if (!this.closing) this.lost?.();
      },
    });
    this.transport = transport;
    try {
      await this.request("initialize", { clientInfo: { name: "runweave_side_chat", version: "0.1.0" }, capabilities: { experimentalApi: true } });
      transport.sendNotification?.("initialized");
      const read = await this.request("config/read", { cwd, includeLayers: false }) as { config: { mcp_servers?: Record<string, unknown> } };
      this.threadConfig = { ...overrides, project_doc_max_bytes: 0, mcp_servers: Object.fromEntries(Object.keys(read.config.mcp_servers ?? {}).map(name => [name, { enabled: false }])) };
      this.initialized = true;
    } catch (error) { await this.close(); throw error; }
  }
  async read(threadId: string): Promise<{ thread: ProviderThread }> {
    const result = await this.request("thread/read", { threadId, includeTurns: false }) as { thread: ProviderThread };
    const turns: ProviderTurn[] = [];
    let cursor: string | null = null;
    try {
      do {
        const page = await this.request("thread/turns/list", { threadId, cursor, limit: 50, sortDirection: "asc", itemsView: "summary" }) as { data: ProviderTurn[]; nextCursor: string | null };
        turns.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor);
    } catch (error) {
      if (error instanceof ProviderRpcError && error.rpcCode === -32601)
        return this.request("thread/read", { threadId, includeTurns: true }) as Promise<{ thread: ProviderThread }>;
      throw error;
    }
    result.thread.turns = turns;
    return result;
  }
  async startThread(model?: string, developerInstructions?: string): Promise<ThreadResponse> {
    const result = await this.request("thread/start", {
      ...this.options(developerInstructions),
      ...(model ? { model } : {}),
      ephemeral: false,
    }) as ThreadResponse;
    this.assertPermissions(result);
    if (!result.thread.id || result.thread.ephemeral) {
      throw new SideChatError(503, "SIDE_CHAT_THREAD_UNCONFIRMED", "独立旁聊线程身份未确认");
    }
    return result;
  }
  async fork(threadId: string, lastTurnId: string, model?: string): Promise<ThreadResponse> {
    const result = await this.request("thread/fork", { ...this.options(), threadId, lastTurnId, model, ephemeral: false, deferGoalContinuation: true, excludeTurns: true }) as ThreadResponse;
    this.assertPermissions(result);
    result.thread.turns = (await this.read(result.thread.id)).thread.turns;
    if (!result.thread.id || result.thread.id === threadId || result.thread.forkedFromId !== threadId || result.thread.ephemeral || result.thread.turns.at(-1)?.id !== lastTurnId || result.thread.turns.at(-1)?.status !== "completed")
      throw new SideChatError(503, "FORK_IDENTITY_UNCONFIRMED", "独立分支身份未确认");
    return result;
  }
  async resume(threadId: string, model?: string, developerInstructions?: string): Promise<void> {
    const result = await this.request("thread/resume", { ...this.options(developerInstructions), threadId, ...(model ? { model } : {}), excludeTurns: true }) as ThreadResponse;
    this.assertPermissions(result);
    if (result.thread.id !== threadId) throw new Error("Side chat identity changed");
  }
  start(threadId: string, turnId: string, text: string): Promise<{ turn: ProviderTurn }> {
    return this.request("turn/start", { threadId, environments: [{ environmentId: "local", cwd: this.cwd, runtimeWorkspaceRoots: [this.cwd] }], clientUserMessageId: turnId, input: [{ type: "text", text }] }) as Promise<{ turn: ProviderTurn }>;
  }
  interrupt(threadId: string, turnId: string): Promise<unknown> { return this.request("turn/interrupt", { threadId, turnId }); }
  observe(onEvent: (event: Notification) => void, onLost: () => void): void { this.notification = onEvent; this.lost = onLost; }
  async close(): Promise<void> {
    this.closing = true;
    const transport = this.transport;
    this.transport = null;
    if (!transport) return;
    if (transport.close) {
      await transport.close(1_500, 2_500);
    } else {
      transport.shutdown();
    }
  }
  private options(developerInstructions?: string) {
    return {
      cwd: this.cwd,
      runtimeWorkspaceRoots: [this.cwd],
      permissions: this.profile,
      approvalPolicy: "never",
      developerInstructions: developerInstructions
        ? `${BOUNDARY}\n\n${developerInstructions}`
        : BOUNDARY,
      config: this.threadConfig,
    };
  }
  private assertPermissions(result: ThreadResponse): void {
    assertLocalSideChatEnvironment(result.thread, this.cwd);
    if (result.approvalPolicy !== "never" || result.sandbox.type !== "readOnly" || result.sandbox.networkAccess !== false || result.activePermissionProfile?.id !== this.profile)
      throw new SideChatError(422, "PERMISSIONS_UNCONFIRMED", "旁聊只读权限未生效");
  }
  private async request(method: string, params: unknown): Promise<unknown> {
    if (!this.transport || this.closing) throw new Error("Side chat executor unavailable");
    try {
      return await this.transport.sendRequest(method, params, 20_000);
    } catch (error) {
      if (error instanceof JsonRpcError) {
        throw new ProviderRpcError(error.rpcCode);
      }
      if (error instanceof Error && error.message.includes("output limit exceeded")) {
        throw new SideChatError(503, "PROVIDER_RESPONSE_TOO_LARGE", "Codex 单条响应过大，旁聊无法读取；主任务不受影响");
      }
      throw error;
    }
  }
}

function toml(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(toml).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).map(([key, child]) => `${JSON.stringify(key)}=${toml(child)}`).join(",")}}`;
  return JSON.stringify(value);
}

export function assertLocalSideChatEnvironment(thread: ProviderThread, cwd: string): void {
  const localPath = (value: string) => realpathSync(value.startsWith("file:") ? fileURLToPath(value) : value);
  const environments = thread.environments;
  if (!environments || environments.length !== 1 || environments[0]!.environmentId !== "local" ||
    localPath(environments[0]!.cwd) !== localPath(cwd) ||
    environments[0]!.runtimeWorkspaceRoots.some(root => localPath(root) !== localPath(cwd)))
    throw new SideChatError(422, "EXECUTION_HOST_UNCONFIRMED", "消息旁聊需要可确认的单一本地项目执行环境");
}
