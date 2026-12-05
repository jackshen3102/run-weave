import { configurationLibrary as configuration } from "../lib/configuration.mjs";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export const BLOCKING_SCHEDULED_RUNS_SQL = `
SELECT id, status, owner_pid, CASE
  WHEN status = 'stopping' AND json_valid(payload_json) THEN
    json_extract(payload_json, '$.terminalBinding.error') = 'provider_stop_unconfirmed'
    AND COALESCE(json_extract(payload_json, '$.executionLease.survivesRestart'), 0) = 0
END AS recoverable_stop
FROM scheduled_runs
WHERE status IN ('queued', 'stopping', 'waiting')
   OR (
     status = 'running'
     AND CASE WHEN json_valid(payload_json)
       THEN COALESCE(json_extract(payload_json, '$.executionLease.survivesRestart'), 0) != 1
       ELSE 1
     END
   );
`.trim();

export function scheduledTaskDatabasePath() {
  return path.join(
    configuration.configurationPath(
      "storage.scheduledTasksDirectory",
      "scheduled-tasks",
    ),
    "scheduled-tasks.sqlite",
  );
}

export async function assertNoActiveScheduledRuns(databasePath) {
  if (!existsSync(databasePath)) {
    return;
  }
  const rows = await queryDatabase(databasePath, BLOCKING_SCHEDULED_RUNS_SQL, ["-json"]);
  // Backend startup finalizes abandoned runs whose recorded execution PID has exited.
  const blockers = (rows ? JSON.parse(rows) : [])
    .filter((row) => !row.recoverable_stop || !hasProcessExited(row.owner_pid))
    .slice(0, 5)
    .map((row) => `${row.id}:${row.status}`);
  if (blockers.length) {
    throw new Error(
      `Desktop update deferred because non-restartable scheduled runs are active (${blockers.join(", ")}). Retry after they finish.`,
    );
  }
  const commandTable = await queryDatabase(
    databasePath,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'command_runs';",
  );
  if (commandTable) {
    const commands = await queryDatabase(
      databasePath,
      "SELECT id || ':' || status FROM command_runs WHERE status IN ('queued', 'running', 'stopping', 'waiting') LIMIT 5;",
    );
    if (commands) {
      throw new Error(
        `Desktop update deferred because background commands are active (${commands.replaceAll("\n", ", ")}). Retry after they finish.`,
      );
    }
  }
}

function hasProcessExited(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

export async function acquireDesktopUpdateLock(
  lockPath,
  currentProcess = null,
) {
  const resolvedLockPath = path.resolve(lockPath);
  await fs.mkdir(path.dirname(resolvedLockPath), {
    recursive: true,
    mode: 0o700,
  });
  const pid = currentProcess?.pid ?? process.pid;
  const startedAt =
    currentProcess?.startedAt ?? (await readProcessStartedAt(pid));
  const payload = {
    pid,
    startedAt,
    acquiredAt: new Date().toISOString(),
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await fs.open(resolvedLockPath, "wx", 0o600);
      try {
        const bytes = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
        await handle.write(bytes, 0, bytes.byteLength);
        await handle.sync();
      } finally {
        await handle.close();
      }
      let released = false;
      return {
        release: async () => {
          if (released) return;
          released = true;
          const current = await readLockFile(resolvedLockPath);
          if (
            current &&
            current.pid === payload.pid &&
            current.startedAt === payload.startedAt
          ) {
            await fs.rm(resolvedLockPath, { force: true });
          }
        },
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const holder = await readLockFile(resolvedLockPath);
      if (holder && (await isProcessAlive(holder))) {
        throw new Error(
          `Desktop update deferred because another Runweave update is already running (pid ${holder.pid}).`,
        );
      }
      await fs.rm(resolvedLockPath, { force: true });
    }
  }

  throw new Error(
    `Could not acquire desktop update lock at ${resolvedLockPath}`,
  );
}

async function readLockFile(lockPath) {
  let handle;
  try {
    handle = await fs.open(lockPath, "r");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const buffer = Buffer.allocUnsafe(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0);
    if (bytesRead === 0) return null;
    const parsed = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
    return Number.isSafeInteger(parsed?.pid) &&
      parsed.pid > 0 &&
      typeof parsed?.startedAt === "string"
      ? parsed
      : null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

async function isProcessAlive(claim) {
  try {
    process.kill(claim.pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code !== "EPERM") throw error;
  }
  if (!claim.startedAt) return true;
  const currentStartedAt = await readProcessStartedAt(claim.pid).catch(
    () => null,
  );
  return currentStartedAt !== null && currentStartedAt === claim.startedAt;
}

export async function readProcessStartedAt(pid) {
  return await new Promise((resolve, reject) => {
    const child = spawn("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let error = "";
    child.stdout.on("data", (chunk) => (output += chunk.toString()));
    child.stderr.on("data", (chunk) => (error += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(output.trim())
        : reject(new Error(`Cannot inspect process ${pid}: ${error.trim()}`)),
    );
  });
}

async function queryDatabase(databasePath, sql, options = []) {
  const rows = await new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/sqlite3", ["-readonly", ...options, databasePath, sql], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let error = "";
    child.stdout.on("data", (chunk) => (output += chunk.toString()));
    child.stderr.on("data", (chunk) => (error += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(output.trim())
        : reject(new Error(`Cannot inspect scheduled runs: ${error.trim()}`)),
    );
  });
  return rows;
}
