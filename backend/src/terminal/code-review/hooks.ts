import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setting, settingText } from "@runweave/config-node";
import {
  buildAgyProcessEnvironment,
  resolveAgyConfiguration,
} from "@runweave/config-node/agy";
import type { AgentProfileProvider } from "@runweave/shared/agent-profiles";
import { z } from "zod";
import { resolveProviderBinary } from "../../evolution/providers/launch";
import { resolveTerminalExecutable } from "../runtime/default-shell";
import { resolveExecutableFromPath } from "../tmux/internals";
import { CodeReviewError } from "./store";

const hookList = z.object({ data: z.array(z.object({
  cwd: z.string(),
  hooks: z.array(z.object({ key: z.string(), enabled: z.boolean(), isManaged: z.boolean(), trustStatus: z.string() })),
  errors: z.array(z.unknown()), warnings: z.array(z.string()),
})) });

export interface ReviewerLaunchSpec {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

/** Metadata only: never starts a thread, reads history or persists hook trust. */
async function listReviewerHooks(cwd: string, command: string): Promise<unknown> {
  const child = spawn(command, ["app-server", "--listen", "stdio://"], {
    cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"],
  });
  // Drain diagnostics without placing local config, hook commands or credentials in logs.
  child.stderr.resume();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let initialized = false;
      let buffer = "";
      let bytes = 0;
      const fail = () => {
        if (settled) return;
        settled = true;
        reject(new CodeReviewError(503, "reviewer_hooks_unavailable", "无法核验 Reviewer 的 Hooks，未启动交互进程"));
      };
      const write = (message: unknown) => { child.stdin.write(JSON.stringify(message) + "\n"); };
      child.on("error", fail); child.on("exit", fail); child.stdin.on("error", fail);
      timer = setTimeout(fail, 10_000);
      child.stdout.on("data", (chunk: Buffer) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > 1024 * 1024) { fail(); return; }
        buffer += chunk.toString("utf8");
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          if (!line.trim()) continue;
          let response;
          try { response = JSON.parse(line); } catch { fail(); return; }
          if (response.id !== 1 && response.id !== 2) continue;
          if (response.error) { fail(); return; }
          if (response.id === 1 && !initialized) {
            initialized = true;
            write({ method: "initialized" });
            write({ id: 2, method: "hooks/list", params: { cwds: [cwd] } });
          } else if (response.id === 2 && initialized) {
            settled = true; resolve(response.result); return;
          }
        }
      });
      write({ id: 1, method: "initialize", params: {
        clientInfo: { name: "runweave_review_hook_check", version: "1" }, capabilities: { experimentalApi: true },
      } });
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
        child.once("close", () => { clearTimeout(killTimer); resolve(); });
        child.kill("SIGTERM");
      });
    }
  }
}

export function buildProviderModelArgs(
  provider: AgentProfileProvider,
  model?: string | null,
  reasoningEffort?: string | null,
): string[] {
  if (provider === "agy") {
    return [
      ...(model ? ["--model", model] : []),
      ...(reasoningEffort ? ["--effort", reasoningEffort] : []),
    ];
  }
  return [
    ...(model ? ["--model", model] : []),
    ...(reasoningEffort
      ? ["--config", `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`]
      : []),
  ];
}

function hasManagedAgyHookCommand(entries: unknown): boolean {
  if (!Array.isArray(entries)) return false;
  return entries.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const record = entry as Record<string, unknown>;
    if (typeof record.command === "string" && record.command.includes("--source agy")) {
      return true;
    }
    if (Array.isArray(record.hooks)) {
      return hasManagedAgyHookCommand(record.hooks);
    }
    return false;
  });
}

async function assertManagedAgyHooksReady(
  globalCustomizationsDirectory: string,
): Promise<void> {
  if (!process.env.RUNWEAVE_HOOK_TOKEN?.trim()) {
    throw new CodeReviewError(
      503,
      "reviewer_hooks_unavailable",
      "当前 Backend 未初始化 Hook 凭据，无法启动受控 AGY 会话",
    );
  }
  const hooksFile = path.join(globalCustomizationsDirectory, "hooks.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(hooksFile, "utf8"));
  } catch {
    throw new CodeReviewError(
      503,
      "reviewer_hooks_unavailable",
      `未找到可用的 AGY Hooks 配置（${hooksFile}），未启动交互进程`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CodeReviewError(
      503,
      "reviewer_hooks_unavailable",
      "AGY Hooks 配置格式无效，未启动交互进程",
    );
  }
  const runweaveGroup = (parsed as Record<string, unknown>).runweave;
  if (
    !runweaveGroup ||
    typeof runweaveGroup !== "object" ||
    Array.isArray(runweaveGroup) ||
    (runweaveGroup as Record<string, unknown>).enabled === false
  ) {
    throw new CodeReviewError(
      503,
      "reviewer_hooks_unavailable",
      "Runweave 托管的 AGY Hooks 未启用，未启动交互进程",
    );
  }
  const group = runweaveGroup as Record<string, unknown>;
  if (
    !hasManagedAgyHookCommand(group.SessionStart) ||
    !hasManagedAgyHookCommand(group.PreInvocation) ||
    !hasManagedAgyHookCommand(group.Stop)
  ) {
    throw new CodeReviewError(
      503,
      "reviewer_hooks_unavailable",
      "Runweave 托管的 AGY Hooks 缺少 SessionStart / PreInvocation / Stop 事件配置",
    );
  }
}

export async function prepareAgyControlledLaunch(input: {
  cwd: string;
  model?: string | null;
  reasoningEffort?: string | null;
}): Promise<ReviewerLaunchSpec> {
  const agyConfig = resolveAgyConfiguration(process.env);
  const agyEnv = buildAgyProcessEnvironment(process.env);
  const resolved =
    process.platform === "win32"
      ? resolveTerminalExecutable(agyConfig.binary)
      : resolveExecutableFromPath(agyConfig.binary, agyEnv);
  if (
    !resolved ||
    !/[\\/]/.test(resolved) ||
    (process.platform === "win32" && !/\.exe$/i.test(resolved))
  ) {
    throw new CodeReviewError(
      503,
      "reviewer_hooks_unavailable",
      "无法解析 AGY 可执行文件，未启动交互进程",
    );
  }
  await assertManagedAgyHooksReady(agyConfig.globalCustomizationsDirectory);
  const command = path.resolve(input.cwd, resolved);
  return {
    command,
    args: [
      "--dangerously-skip-permissions",
      ...buildProviderModelArgs("agy", input.model, input.reasoningEffort),
    ],
    env: agyEnv,
  };
}

export async function prepareCodexReviewerLaunch(input: {
  cwd: string;
  model?: string | null;
  reasoningEffort?: string | null;
}): Promise<ReviewerLaunchSpec> {
  const binary = settingText("agents.codex.binary")?.trim() || "codex";
  const resolved = process.platform === "win32"
    ? resolveTerminalExecutable(resolveProviderBinary("codex", binary, process.env))
    : resolveExecutableFromPath(binary, process.env);
  if (!resolved || !/[\\/]/.test(resolved) || (process.platform === "win32" && !/\.exe$/i.test(resolved)))
    throw new CodeReviewError(503, "reviewer_hooks_unavailable", "无法解析 Reviewer 的 Codex 可执行文件，未启动交互进程");
  const command = path.resolve(input.cwd, resolved);
  const parsed = hookList.safeParse(await listReviewerHooks(input.cwd, command));
  if (!parsed.success || parsed.data.data.length !== 1 || path.relative(input.cwd, parsed.data.data[0]!.cwd) !== "" ||
      parsed.data.data[0]!.errors.length || parsed.data.data[0]!.warnings.length)
    throw new CodeReviewError(503, "reviewer_hooks_unavailable", "Reviewer Hooks 配置不完整，未启动交互进程");
  const unsafe = parsed.data.data[0]!.hooks.some((hook) => hook.enabled && !hook.isManaged && hook.trustStatus !== "trusted");
  if (unsafe && setting("agents.codex.allowUntrustedReviewerHooks") !== true)
    throw new CodeReviewError(409, "reviewer_hooks_untrusted", "存在已启用但尚未信任的 Hooks。请在 Codex 中信任这些 Hooks，或开启 agents.codex.allowUntrustedReviewerHooks 后重启 Backend");
  return {
    command,
    args: [
      "--sandbox",
      "danger-full-access",
      "--ask-for-approval",
      "never",
      "--dangerously-bypass-hook-trust",
      ...buildProviderModelArgs("codex", input.model, input.reasoningEffort),
    ],
  };
}

export async function prepareReviewerLaunch(input: {
  cwd: string;
  provider?: AgentProfileProvider;
  model?: string | null;
  reasoningEffort?: string | null;
}): Promise<ReviewerLaunchSpec> {
  if (input.provider === "agy") {
    return prepareAgyControlledLaunch(input);
  }
  return prepareCodexReviewerLaunch(input);
}
