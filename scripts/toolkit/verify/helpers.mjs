import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const toolkitDir = path.join(repoRoot, "plugins", "toolkit");

function withRuntimeIdentity(env) {
  return env.RUNWEAVE_APP_SERVER_URL && env.RUNWEAVE_APP_SERVER_DISCOVERY !== "disabled"
    ? { RUNWEAVE_RUNTIME_KIND: "dev", RUNWEAVE_RUNTIME_INSTANCE_ID: "hook-fixture",
        RUNWEAVE_RUNTIME_CONFIG_ROOT: env.HOME, ...env }
    : env;
}

export function findRunweaveHooks(entries) {
  return (Array.isArray(entries) ? entries : [])
    .flatMap((entry) => (Array.isArray(entry?.hooks) ? entry.hooks : []))
    .filter((hook) => hook?._runweaveManaged === true);
}

export function getToolkitHookCommand(config, event) {
  const entries = config?.hooks?.[event];
  assert.equal(Array.isArray(entries), true, `${event} hooks must be an array`);

  const commands = entries.flatMap((entry) =>
    Array.isArray(entry?.hooks)
      ? entry.hooks
          .map((hook) => hook?.command)
          .filter((command) => typeof command === "string")
      : [],
  );
  assert.equal(commands.length, 1, `${event} must define one command hook`);
  return commands[0];
}

export function verifyToolkitHookCommands(config, events, expectedCommand) {
  for (const event of events) {
    assert.equal(
      getToolkitHookCommand(config, event),
      expectedCommand,
      `${event} must point at the toolkit hook dispatcher`,
    );
  }
}

export function runLauncher(launcherPath, extraEnv) {
  const payload = JSON.stringify({
    hook_event_name: "Stop",
    cwd: "/tmp/runweave-hook-test",
    summary: "done",
    session_id: "thread-1",
  });

  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("RUNWEAVE_")) {
        delete env[key];
      }
    }
    delete env.TMUX;

    const child = spawn(process.execPath, [launcherPath, "--source", "codex"], {
      env: {
        ...env,
        TMUX_PANE: "%13",
        ...withRuntimeIdentity(extraEnv),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`launcher exited with ${code}: ${stderr}`));
    });
    child.stdin.end(payload);
  });
}

export async function assertFileMissing(filePath, message) {
  try {
    await readFile(filePath, "utf8");
  } catch {
    return;
  }
  assert.fail(message);
}

export function runToolkitHookCommand(
  command,
  source,
  extraEnv,
  payloadOverrides = {},
  options = {},
) {
  const payload = JSON.stringify({
    hook_event_name: "Stop",
    cwd: "/tmp/runweave-hook-test",
    summary: "done",
    session_id: "thread-1",
    ...payloadOverrides,
  });
  const runnableCommand =
    options.replacePluginDirPlaceholder === false
      ? command
      : command.replaceAll(
          "__PLUGIN_DIR__",
          options.pluginDirPlaceholder ?? toolkitDir,
        );

  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("RUNWEAVE_")) {
        delete env[key];
      }
    }
    delete env.TMUX;
    delete env.TMUX_PANE;

    const child = spawn("bash", ["-lc", runnableCommand], {
      cwd: toolkitDir,
      env: {
        ...env,
        ...(options.omitTmuxPane ? {} : { TMUX_PANE: "%13" }),
        ...withRuntimeIdentity(extraEnv),
        ...(options.setHookSource === false
          ? {}
          : { RUNWEAVE_HOOK_SOURCE: source }),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`toolkit hook exited with ${code}: ${stderr}`));
    });
    child.stdin.end(payload);
  });
}

export async function verifyTmuxPaneContextFailure(params) {
  const requestsBeforeFailure = params.requests.length;
  const appServerRequestsBeforeFailure = params.appServerRequests.length;
  await runToolkitHookCommand(params.command, "trae", {
    HOME: params.homeDir,
    RUNWEAVE_TOOLKIT_PLUGIN_ROOT: toolkitDir,
    RUNWEAVE_APP_SERVER_URL: params.appServerUrl,
    RUNWEAVE_APP_SERVER_TOKEN: "app-server-token",
    RUNWEAVE_HOOK_ENDPOINT: params.endpoint,
    RUNWEAVE_COMPLETION_HOOK_ENDPOINT: params.completionEndpoint,
    RUNWEAVE_HOOK_TOKEN: "token-tmux-failure",
    RUNWEAVE_TERMINAL_SESSION_ID: "terminal-tmux-failure",
    RUNWEAVE_TERMINAL_PANEL_ID: "stale-panel",
    RUNWEAVE_PROJECT_ID: "project-tmux-failure",
    RUNWEAVE_HOOK_SUPPRESS_DESKTOP_NOTIFY: "1",
    RUNWEAVE_VERIFY_TMUX_FAIL: "1",
    TMUX: "/tmp/runweave-verify.sock,1,0",
    RUNWEAVE_RUNTIME_TMUX_BINARY: params.fakeTmuxPath,
  });

  const appServerHook =
    params.appServerRequests[appServerRequestsBeforeFailure];
  assert.equal(appServerHook.kind, "agent.hook");
  assert.equal(appServerHook.payload.panelId, null);
  assert.equal(appServerHook.scope.terminalPanelId, null);
  assert.equal(appServerHook.payload.tmuxPaneId, "%13");
  const backendHook = params.requests[requestsBeforeFailure];
  assert.equal(backendHook.url, "/internal/terminal/agent-hook");
  assert.equal(backendHook.body.panelId, undefined);
  assert.equal(backendHook.body.tmuxPaneId, "%13");
}

export async function writeAppServerDiscoveryFiles(stateDir, port, token) {
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    path.join(stateDir, "app-server.lock.json"),
    `${JSON.stringify({
      pid: process.pid,
      host: "127.0.0.1",
      port,
      startedAt: new Date().toISOString(),
      version: "0.1.0",
    })}\n`,
  );
  await writeFile(path.join(stateDir, "app-server-token"), `${token}\n`);
}

export async function verifyPtyProviderInference(params) {
  const requestStart = params.requests.length;
  const appServerRequestStart = params.appServerRequests.length;
  const baseEnv = {
    HOME: params.homeDir,
    RUNWEAVE_TOOLKIT_PLUGIN_ROOT: toolkitDir,
    RUNWEAVE_APP_SERVER_URL: params.appServerUrl,
    RUNWEAVE_APP_SERVER_TOKEN: "app-server-token",
    RUNWEAVE_HOOK_ENDPOINT: params.endpoint,
    RUNWEAVE_COMPLETION_HOOK_ENDPOINT: params.completionEndpoint,
    RUNWEAVE_PROJECT_ID: "project-pty-provider",
    RUNWEAVE_HOOK_SUPPRESS_DESKTOP_NOTIFY: "1",
  };
  const ptyOptions = {
    omitTmuxPane: true,
    replacePluginDirPlaceholder: false,
    setHookSource: false,
  };
  const codexRoot = path.join(params.homeDir, ".codex", "plugins", "toolkit");
  const traeRoot = path.join(
    params.homeDir,
    ".trae",
    ".tmp",
    "marketplaces",
    "local",
    "plugins",
    "toolkit",
  );
  const claudeRoot = path.join(params.homeDir, ".claude", "plugins", "toolkit");

  await runToolkitHookCommand(
    params.userPromptCommand,
    "codex",
    {
      ...baseEnv,
      CODEX_PLUGIN_ROOT: codexRoot,
      RUNWEAVE_HOOK_TOKEN: "token-pty-codex-query",
      RUNWEAVE_TERMINAL_SESSION_ID: "terminal-pty-codex-query",
    },
    {
      hook_event_name: "UserPromptSubmit",
      prompt: "safe codex query",
      session_id: "thread-pty-codex",
    },
    ptyOptions,
  );
  assert.equal(params.appServerRequests.at(-1).payload.source, "codex");
  assert.equal(
    params.appServerRequests.at(-1).payload.stateHookEvent,
    "UserPromptSubmit",
  );
  assert.equal(params.requests.at(-1).body.agent, "codex");
  assert.equal(params.requests.at(-1).body.query, "safe codex query");
  assert.equal(params.requests.at(-1).body.tmuxPaneId, undefined);

  await runToolkitHookCommand(
    params.userPromptCommand,
    "trae",
    {
      ...baseEnv,
      CLAUDE_PLUGIN_ROOT: traeRoot,
      RUNWEAVE_HOOK_TOKEN: "token-pty-trae-query",
      RUNWEAVE_TERMINAL_SESSION_ID: "terminal-pty-trae-query",
    },
    {
      hook_event_name: "UserPromptSubmit",
      prompt: "safe trae query",
      session_id: "thread-pty-trae",
    },
    ptyOptions,
  );
  assert.equal(params.appServerRequests.at(-1).payload.source, "trae");
  assert.equal(
    params.appServerRequests.at(-1).payload.stateHookEvent,
    "UserPromptSubmit",
  );
  assert.equal(params.requests.at(-1).body.agent, "trae");
  assert.equal(params.requests.at(-1).body.query, "safe trae query");
  assert.equal(params.requests.at(-1).body.tmuxPaneId, undefined);

  await runToolkitHookCommand(
    params.stopCommand,
    "trae",
    {
      ...baseEnv,
      CLAUDE_PLUGIN_ROOT: traeRoot,
      RUNWEAVE_HOOK_TOKEN: "token-pty-trae-response",
      RUNWEAVE_TERMINAL_SESSION_ID: "terminal-pty-trae-response",
    },
    {},
    ptyOptions,
  );
  assert.equal(params.appServerRequests.at(-2).payload.source, "trae");
  assert.equal(params.appServerRequests.at(-2).payload.stateHookEvent, "Stop");
  assert.equal(params.requests.at(-2).body.agent, "trae");
  assert.equal(params.requests.at(-2).body.response, "done");
  assert.equal(params.requests.at(-2).body.tmuxPaneId, undefined);

  const requestsBeforeClaude = params.requests.length;
  await runToolkitHookCommand(
    params.userPromptCommand,
    "claude",
    {
      ...baseEnv,
      CLAUDE_PLUGIN_ROOT: claudeRoot,
      RUNWEAVE_HOOK_TOKEN: "token-pty-claude",
      RUNWEAVE_TERMINAL_SESSION_ID: "terminal-pty-claude",
    },
    { hook_event_name: "UserPromptSubmit", session_id: "thread-pty-claude" },
    ptyOptions,
  );
  assert.equal(params.appServerRequests.at(-1).payload.source, "claude");
  assert.equal(params.requests.length, requestsBeforeClaude);

  const requestsBeforeConflict = params.requests.length;
  await runToolkitHookCommand(
    params.userPromptCommand,
    "codex",
    {
      ...baseEnv,
      CODEX_PLUGIN_ROOT: codexRoot,
      CLAUDE_PLUGIN_ROOT: traeRoot,
      RUNWEAVE_HOOK_TOKEN: "token-pty-conflict",
      RUNWEAVE_TERMINAL_SESSION_ID: "terminal-pty-conflict",
    },
    { hook_event_name: "UserPromptSubmit", session_id: "thread-pty-conflict" },
    ptyOptions,
  );
  assert.equal(params.appServerRequests.at(-1).payload.source, "unknown");
  assert.equal(params.requests.length, requestsBeforeConflict);

  await runToolkitHookCommand(
    params.userPromptCommand,
    "codex",
    {
      ...baseEnv,
      CODEX_PLUGIN_ROOT: codexRoot,
      CLAUDE_PLUGIN_ROOT: traeRoot,
      RUNWEAVE_HOOK_TOKEN: "token-pty-explicit",
      RUNWEAVE_TERMINAL_SESSION_ID: "terminal-pty-explicit",
    },
    {
      hook_event_name: "UserPromptSubmit",
      prompt: "safe explicit query",
      session_id: "thread-pty-explicit",
    },
    { ...ptyOptions, setHookSource: true },
  );
  assert.equal(params.appServerRequests.at(-1).payload.source, "codex");
  assert.equal(params.requests.at(-1).body.agent, "codex");
  assert.equal(params.requests.at(-1).body.query, "safe explicit query");
  assert.equal(params.requests.length - requestStart, 5);
  assert.equal(params.appServerRequests.length - appServerRequestStart, 7);
}

export async function verifyPreToolHook(params) {
  await runToolkitHookCommand(
    params.command,
    "codex",
    {
      HOME: params.homeDir,
      RUNWEAVE_TOOLKIT_PLUGIN_ROOT: toolkitDir,
      RUNWEAVE_APP_SERVER_URL: params.appServerUrl,
      RUNWEAVE_APP_SERVER_TOKEN: "app-server-token",
      RUNWEAVE_HOOK_ENDPOINT: params.endpoint,
      RUNWEAVE_HOOK_TOKEN: "token-5",
      RUNWEAVE_TERMINAL_SESSION_ID: "terminal-5",
      RUNWEAVE_PROJECT_ID: "project-5",
      RUNWEAVE_HOOK_SUPPRESS_DESKTOP_NOTIFY: "1",
    },
    {
      hook_event_name: "PreToolUse",
      session_id: "thread-5",
      tool_use_id: "tool-call-5",
      tool_name: "shell",
      tool_input: { command: "pwd" },
    },
    { replacePluginDirPlaceholder: false },
  );
  assert.equal(params.requests.length, 12);
  assert.equal(params.appServerRequests.length, 10);
  assert.equal(params.requests[11].url, "/internal/terminal/agent-hook");
  assert.match(params.requests[11].body.activityEventId, /^[0-9a-f-]{36}$/i);
  assert.match(String(params.requests[11].body.hookBundleSha256 ?? ""), /^[0-9a-f]{64}$/);
  assert.deepEqual({ ...params.requests[11].body, activityEventId: undefined, hookBundleSha256: undefined }, {
    activityEventId: undefined, hookBundleSha256: undefined, terminalSessionId: "terminal-5", projectId: "project-5",
    tmuxPaneId: "%13", threadId: "thread-5", commandName: null, rawHookEvent: "PreToolUse",
    toolUseId: "tool-call-5", toolName: "shell", toolInput: { command: "pwd" }, agent: "codex", hookEvent: "ToolRequested",
  });
}

// traex emits a Notification hook when it needs the user to choose/confirm
// (permission_prompt) or is idle waiting for input (idle_prompt). Both surface
// through the completion channel to light the green attention dot, without
// touching agent state. Codex attention uses the notification-only branch of
// the same HTTP endpoint, without publishing a completion event.
export async function verifyTraexNotificationCompletion(params) {
  const baseEnv = {
    HOME: params.homeDir,
    RUNWEAVE_TOOLKIT_PLUGIN_ROOT: toolkitDir,
    RUNWEAVE_APP_SERVER_URL: params.appServerUrl,
    RUNWEAVE_APP_SERVER_TOKEN: "app-server-token",
    RUNWEAVE_HOOK_ENDPOINT: params.endpoint,
    RUNWEAVE_COMPLETION_HOOK_ENDPOINT: params.completionEndpoint,
    RUNWEAVE_HOOK_SUPPRESS_DESKTOP_NOTIFY: "1",
  };

  // 1. traex permission_prompt → records completion (reason=notify), no state.
  let requestsBefore = params.requests.length;
  let appServerBefore = params.appServerRequests.length;
  await runToolkitHookCommand(
    params.command,
    "traex",
    {
      ...baseEnv,
      RUNWEAVE_HOOK_TOKEN: "token-traex-permission",
      RUNWEAVE_TERMINAL_SESSION_ID: "terminal-traex-permission",
      RUNWEAVE_PROJECT_ID: "project-traex-permission",
    },
    {
      hook_event_name: "Notification",
      notification_type: "permission_prompt",
      title: "Approve command?",
      message: "traex wants to run a command",
      session_id: "thread-traex-permission",
    },
    { replacePluginDirPlaceholder: false },
  );
  const permissionCompletion = params.requests
    .slice(requestsBefore)
    .find((request) => request.url === "/internal/terminal-completion");
  assert.ok(
    permissionCompletion,
    "traex permission_prompt must record a completion",
  );
  assert.ok(
    ["trae", "traex", "traecli"].includes(permissionCompletion.body.source),
    `traex completion source must be a trae-family agent, got ${permissionCompletion.body.source}`,
  );
  assert.equal(permissionCompletion.body.rawHookEvent, "Notification");
  assert.equal(permissionCompletion.body.completionReason, "notify");
  assert.equal(permissionCompletion.body.feishuNotificationOnly, undefined);
  const permissionAppServer = params.appServerRequests
    .slice(appServerBefore)
    .find((event) => event.kind === "agent.completion");
  assert.ok(
    permissionAppServer,
    "traex permission_prompt must post an app-server completion",
  );
  assert.ok(
    !permissionAppServer.payload.stateHookEvent,
    "traex Notification completion must not carry an agent state event",
  );

  // 2. traex idle_prompt → records completion.
  requestsBefore = params.requests.length;
  await runToolkitHookCommand(
    params.command,
    "traex",
    {
      ...baseEnv,
      RUNWEAVE_HOOK_TOKEN: "token-traex-idle",
      RUNWEAVE_TERMINAL_SESSION_ID: "terminal-traex-idle",
      RUNWEAVE_PROJECT_ID: "project-traex-idle",
    },
    {
      hook_event_name: "Notification",
      notification_type: "idle_prompt",
      session_id: "thread-traex-idle",
    },
    { replacePluginDirPlaceholder: false },
  );
  const idleCompletion = params.requests
    .slice(requestsBefore)
    .find((request) => request.url === "/internal/terminal-completion");
  assert.ok(idleCompletion, "traex idle_prompt must record a completion");
  assert.equal(idleCompletion.body.completionReason, "notify");

  // 3. traex other notification type → must NOT record completion.
  requestsBefore = params.requests.length;
  await runToolkitHookCommand(
    params.command,
    "traex",
    {
      ...baseEnv,
      RUNWEAVE_HOOK_TOKEN: "token-traex-info",
      RUNWEAVE_TERMINAL_SESSION_ID: "terminal-traex-info",
      RUNWEAVE_PROJECT_ID: "project-traex-info",
    },
    {
      hook_event_name: "Notification",
      notification_type: "info",
      session_id: "thread-traex-info",
    },
    { replacePluginDirPlaceholder: false },
  );
  assert.equal(
    params.requests
      .slice(requestsBefore)
      .some((request) => request.url === "/internal/terminal-completion"),
    false,
    "traex non-attention notification must not record a completion",
  );

  // 4. codex permission_prompt → Feishu attention only, no completion or state.
  requestsBefore = params.requests.length;
  appServerBefore = params.appServerRequests.length;
  await runToolkitHookCommand(
    params.command,
    "codex",
    {
      ...baseEnv,
      RUNWEAVE_HOOK_TOKEN: "token-codex-permission",
      RUNWEAVE_TERMINAL_SESSION_ID: "terminal-codex-permission",
      RUNWEAVE_PROJECT_ID: "project-codex-permission",
    },
    {
      hook_event_name: "Notification",
      notification_type: "permission_prompt",
      session_id: "thread-codex-permission",
    },
    { replacePluginDirPlaceholder: false },
  );
  const codexRequests = params.requests.slice(requestsBefore);
  assert.equal(codexRequests.length, 1, "codex Notification must not post an agent state event");
  assert.equal(codexRequests[0].url, "/internal/terminal-completion");
  assert.equal(codexRequests[0].body.feishuNotificationOnly, true,
    "codex permission_prompt must use notification-only policy, not record a completion");
  assert.equal(codexRequests[0].body.completionReason, "notify");
  assert.equal(codexRequests[0].body.rawHookEvent, "Notification");
  const codexEvents = params.appServerRequests.slice(appServerBefore);
  assert.equal(codexEvents.some((event) => event.kind === "agent.completion"), false,
    "codex permission_prompt must not publish an app-server completion");
  assert.ok(codexEvents.some((event) => event.kind === "agent.hook" &&
    event.scope.terminalSessionId === "terminal-codex-permission"),
    "codex permission_prompt must preserve the original hook event");
}

export function respondToToolHook(body, response) {
  const legacy = body?.toolUseId === "legacy-outcome" && body.toolExecution;
  response.writeHead(legacy ? 400 : 202, { "content-type": "application/json" });
  response.end(JSON.stringify(legacy
    ? { errors: { formErrors: ["Unrecognized key(s) in object: 'toolExecution'"] } }
    : { ok: true }));
}

export async function verifyToolOutcomeHooks(params) {
  for (const [index, sample] of [
    { tool_response: { exit_code: 7, stdout: "same output" }, expected: { exitCode: 7 } },
    { tool_response: "same output", exit_code: 0, expected: { exitCode: 0 } },
    { tool_response: "same output", is_error: true, expected: { isError: true } },
    { tool_response: "same output", expected: undefined },
    { tool_use_id: "legacy-outcome", tool_response: "same output", exit_code: 7, expected: undefined },
  ].entries()) {
    const { expected, ...payload } = sample;
    const before = params.requests.length;
    await runToolkitHookCommand(
      params.command,
      "codex",
      {
        HOME: params.homeDir,
        RUNWEAVE_TOOLKIT_PLUGIN_ROOT: toolkitDir,
        RUNWEAVE_HOOK_ENDPOINT: params.endpoint,
        RUNWEAVE_HOOK_TOKEN: "outcome-verification",
        RUNWEAVE_TERMINAL_SESSION_ID: "terminal-outcome",
        RUNWEAVE_HOOK_SUPPRESS_DESKTOP_NOTIFY: "1",
      },
      { hook_event_name: "PostToolUse", tool_use_id: `outcome-${index}`, tool_name: "Bash", ...payload },
    );
    assert.equal(params.requests.length, before + (sample.tool_use_id === "legacy-outcome" ? 2 : 1));
    if (sample.tool_use_id === "legacy-outcome") {
      assert.equal(params.requests.at(-1).body.activityEventId, params.requests.at(-2).body.activityEventId);
    }
    assert.equal(params.requests.at(-1).body.hookEvent, "ToolCompleted");
    assert.deepEqual(params.requests.at(-1).body.toolExecution, expected);
    assert.deepEqual(params.requests.at(-1).body.toolResult, sample.tool_response);
  }
  console.log("Tool outcome Hook transport PASS: explicit signals preserved, unknown omitted");
}
