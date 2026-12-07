/**
 * Isolated Runweave Backend harness for reproducible performance benchmarks.
 *
 * - Ephemeral TCP port (no fixed-port collisions)
 * - Isolated temp profile/config directory & isolated tmux socket
 * - Transparent PATH wrapper to count real `tmux` subprocess spawns
 * - Preloaded `monitorEventLoopDelay` probe for real backend main-thread lag
 * - Guaranteed cleanup of backend child process + isolated tmux server + temp dir
 */
import { randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { configurationLibrary as config } from "../lib/configuration.mjs";
import { tsxImport } from "../verify/recovery/configuration.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const EVENT_LOOP_PROBE_URL = pathToFileURL(
  path.join(REPO_ROOT, "scripts/performance/event-loop-probe.mjs"),
).href;
const backendRequire = createRequire(
  path.join(REPO_ROOT, "backend/package.json"),
);
export const WebSocketImpl = backendRequire("ws").WebSocket;

export function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
}

export function summarizeMs(values) {
  if (!values.length) {
    return { count: 0, p50: 0, p95: 0, max: 0 };
  }
  return {
    count: values.length,
    p50: Number(percentile(values, 0.5).toFixed(2)),
    p95: Number(percentile(values, 0.95).toFixed(2)),
    max: Number(Math.max(...values).toFixed(2)),
  };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function resolveRealTmux() {
  try {
    return execFileSync("which", ["tmux"], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

async function createTmuxWrapper(tempRoot, realTmux) {
  const binDir = path.join(tempRoot, "bin");
  const logFile = path.join(tempRoot, "tmux-spawns.log");
  await mkdir(binDir, { recursive: true });
  await writeFile(logFile, "", "utf8");

  const wrapperPath = path.join(binDir, "tmux");
  const script = `#!/bin/sh
# Log timestamp + first non-flag tmux subcommand before exec'ing real tmux.
subcmd="unknown"
skip=0
for arg in "$@"; do
  if [ "$skip" -eq 1 ]; then
    skip=0
    continue
  fi
  case "$arg" in
    -S|-f|-L|-c|-T) skip=1 ;;
    -*) ;;
    *) subcmd="$arg"; break ;;
  esac
done
printf '%s\\t%s\\n' "$(date +%s%3N 2>/dev/null || date +%s000)" "$subcmd" >> "${logFile}"
exec "${realTmux}" "$@"
`;
  await writeFile(wrapperPath, script, "utf8");
  await chmod(wrapperPath, 0o755);
  return { binDir, wrapperPath, logFile };
}

async function waitForBackend(baseUrl, child, getLogs, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Isolated backend exited early (code=${child.exitCode}):\n${getLogs().slice(-2000)}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/api/auth/verify`);
      if (res.status === 200 || res.status === 401) {
        return;
      }
    } catch {
      // Still booting.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `Timed out waiting for isolated backend at ${baseUrl}:\n${getLogs().slice(-2000)}`,
  );
}

export async function startIsolatedBackend(options = {}) {
  const shell = execFileSync("which", ["zsh"], { encoding: "utf8" }).trim();
  const port = await getFreePort();
  const instanceId = `perf-${process.pid}-${port}`;
  const devSessionsRoot = path.join(os.homedir(), ".runweave", "dev-sessions");
  await mkdir(devSessionsRoot, { recursive: true, mode: 0o700 });
  const tempRoot = path.join(devSessionsRoot, instanceId);
  await mkdir(tempRoot, { recursive: true, mode: 0o700 });
  const profileDir = path.join(tempRoot, "profile");
  const workspaceDir = path.join(tempRoot, "workspace");
  const eventLoopFile = path.join(tempRoot, "event-loop-lag.json");
  const tmuxSocketPath = path.join(tempRoot, "tmux.sock");
  await mkdir(profileDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });

  const realTmux = resolveRealTmux();
  const tmuxShim = realTmux ? await createTmuxWrapper(tempRoot, realTmux) : null;

  const configChanges = {
    "storage.browserProfileDirectory": profileDir,
    "storage.authStoreFile": path.join(profileDir, "auth.json"),
    "storage.terminalSessionStoreFile": path.join(profileDir, "sessions.json"),
    "storage.terminalQuickInputStoreFile": path.join(profileDir, "quick-inputs.json"),
    "storage.scheduledTasksDirectory": path.join(profileDir, "scheduled-tasks"),
    "storage.activityDirectory": path.join(profileDir, "activity"),
    "storage.evolutionDirectory": path.join(profileDir, "evolution"),
    "storage.experienceDirectory": path.join(profileDir, "experience"),
    "storage.feishuDirectory": path.join(profileDir, "feishu"),
    "logging.backendDirectory": path.join(profileDir, "logs"),
    "logging.toFile": false,
    "appServer.discovery": "disabled",
    "terminal.defaultShell.command": shell,
    "terminal.tmux.shutdownPolicy": "cleanup",
    "terminal.tmux.scanOrphansOnStart": false,
    "terminal.tmux.cleanupOrphans": false,
  };
  const context = { kind: "dev", instanceId, configRoot: tempRoot };
  const store = new config.ConfigurationStore(context);
  const username = "perf-bench";
  const password = randomBytes(24).toString("base64url");
  const initialConfig = config.prepareInitialConfiguration(context, {
    username,
    password,
  });
  for (const [key, valueEntry] of Object.entries(configChanges)) {
    config.setConfigurationValue(initialConfig, key, valueEntry);
  }
  await writeFile(store.file, JSON.stringify(initialConfig, null, 2), {
    flag: "wx",
    mode: 0o600,
  });

  const env = {
    ...process.env,
    NODE_ENV: "production",
    RUNWEAVE_RUNTIME_KIND: "dev",
    RUNWEAVE_RUNTIME_INSTANCE_ID: "perf-bench",
    RUNWEAVE_RUNTIME_CONFIG_ROOT: tempRoot,
    RUNWEAVE_NODE_PTY_DIR: path.dirname(backendRequire.resolve("node-pty/package.json")),
    RUNWEAVE_PERF_EVENT_LOOP_FILE: eventLoopFile,
    RUNWEAVE_ACTIVITY_TEST_MODE: "true",
    RUNWEAVE_EVOLUTION_TEST_MODE: "true",
    TERMINAL_PERF_LOGS: "false",
    PATH: tmuxShim ? `${tmuxShim.binDir}:${process.env.PATH ?? ""}` : process.env.PATH,
    ...(tmuxShim ? { RUNWEAVE_RUNTIME_TMUX_BINARY: tmuxShim.wrapperPath } : {}),
    ...(options.frontendDistDir ? { FRONTEND_DIST_DIR: options.frontendDistDir } : {}),
  };
  for (const key of [
    "ELECTRON_RUN_AS_NODE",
    "RUNWEAVE_DEV_SESSION_ID",
    "RUNWEAVE_RUNTIME_RELEASE_ID",
    "RUNWEAVE_ACTIVITY_WORKER_ENTRY",
    "RUNWEAVE_EVOLUTION_WORKER_ENTRY",
    "RUNWEAVE_SCHEDULED_TASKS_WORKER_ENTRY",
    "RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR",
    "RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING",
  ]) {
    delete env[key];
  }

  let outputLog = "";
  const child = spawn(
    process.execPath,
    [
      "--import",
      EVENT_LOOP_PROBE_URL,
      "--import",
      tsxImport,
      path.join(REPO_ROOT, "backend/src/index.ts"),
      "--instance",
      instanceId,
      "--config-dir",
      tempRoot,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
    ],
    {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (chunk) => {
    outputLog += chunk.toString("utf8");
    if (outputLog.length > 64_000) outputLog = outputLog.slice(-32_000);
  });
  child.stderr.on("data", (chunk) => {
    outputLog += chunk.toString("utf8");
    if (outputLog.length > 64_000) outputLog = outputLog.slice(-32_000);
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForBackend(baseUrl, child, () => outputLog);

  // Authenticate once
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (!loginRes.ok) {
    throw new Error(`Login failed (${loginRes.status}): ${await loginRes.text()}`);
  }
  const loginJson = await loginRes.json();
  const token = loginJson.accessToken ?? loginJson.token;
  if (!token) {
    throw new Error(`Login response missing token: ${JSON.stringify(loginJson)}`);
  }

  const api = async (method, route, body) => {
    const started = performance.now();
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    const durationMs = performance.now() - started;
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { ok: res.ok, status: res.status, json, durationMs };
  };

  const readTmuxSpawns = async () => {
    if (!tmuxShim) return { total: 0, bySubcommand: {} };
    const text = await readFile(tmuxShim.logFile, "utf8").catch(() => "");
    const lines = text.split("\n").filter(Boolean);
    const bySubcommand = {};
    for (const line of lines) {
      const parts = line.split("\t");
      const sub = parts[1] ?? "unknown";
      bySubcommand[sub] = (bySubcommand[sub] ?? 0) + 1;
    }
    return { total: lines.length, bySubcommand };
  };

  const resetTmuxSpawns = async () => {
    if (tmuxShim) {
      await writeFile(tmuxShim.logFile, "", "utf8");
    }
  };

  const readEventLoopLag = async () => {
    try {
      return JSON.parse(await readFile(eventLoopFile, "utf8"));
    } catch {
      return null;
    }
  };

  const openTerminalWs = async (sessionId, { includeSnapshot = true, timeoutMs = 10_000 } = {}) => {
    const started = performance.now();
    const ticketRes = await api("POST", `/api/terminal/session/${sessionId}/ws-ticket`);
    if (!ticketRes.ok || !ticketRes.json?.ticket) {
      throw new Error(`ws-ticket failed (${ticketRes.status}): ${JSON.stringify(ticketRes.json)}`);
    }
    const wsUrl = `ws://127.0.0.1:${port}/ws/terminal?terminalSessionId=${encodeURIComponent(sessionId)}&token=${encodeURIComponent(ticketRes.json.ticket)}${includeSnapshot ? "" : "&snapshot=0"}`;

    return await new Promise((resolve, reject) => {
      const ws = new WebSocketImpl(wsUrl);
      let settled = false;
      let snapshotReceivedAt = null;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.close(); } catch { /* ignore */ }
          reject(new Error(`WS connect/snapshot timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      const finish = (ok, payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ok) resolve(payload);
        else reject(payload);
      };

      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString("utf8"));
          if (msg.type === "error") {
            finish(false, new Error(msg.message || "Terminal WS error"));
            return;
          }
          if (msg.type === "snapshot" || (!includeSnapshot && msg.type === "status")) {
            snapshotReceivedAt = performance.now() - started;
            finish(true, {
              ws,
              readyMs: Number(snapshotReceivedAt.toFixed(2)),
              ticketMs: Number(ticketRes.durationMs.toFixed(2)),
            });
          }
        } catch {
          // Ignore malformed frames during handshake.
        }
      });

      ws.on("close", (code, reason) => {
        if (!settled) {
          finish(false, new Error(`WS closed before ready (code=${code}, reason=${reason?.toString?.() ?? ""})`));
        }
      });
      ws.on("error", (err) => {
        if (!settled) finish(false, err);
      });
    });
  };

  const dispose = async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
          resolve();
        }, 5_000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    if (realTmux) {
      try {
        execFileSync(realTmux, ["-S", tmuxSocketPath, "kill-server"], {
          stdio: "ignore",
          timeout: 3_000,
        });
      } catch {
        // Server already exited.
      }
    }
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  };

  return {
    port,
    baseUrl,
    username,
    password,
    token,
    workspaceDir,
    hasTmux: Boolean(realTmux),
    api,
    openTerminalWs,
    readTmuxSpawns,
    resetTmuxSpawns,
    readEventLoopLag,
    getLogs: () => outputLog,
    dispose,
  };
}
