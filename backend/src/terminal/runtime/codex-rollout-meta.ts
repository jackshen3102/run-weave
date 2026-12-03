import { existsSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const HEAD_READ_BYTES = 64 * 1024;
const MAX_CACHED_PATHS = 256;
const rolloutPathCache = new Map<string, string>();

function rememberRolloutPath(cacheKey: string, filePath: string): void {
  if (rolloutPathCache.size >= MAX_CACHED_PATHS && !rolloutPathCache.has(cacheKey)) {
    const oldest = rolloutPathCache.keys().next().value;
    if (oldest) rolloutPathCache.delete(oldest);
  }
  rolloutPathCache.set(cacheKey, filePath);
}

export interface CodexRolloutSessionMeta {
  threadId: string;
  isSubagent: boolean;
  parentThreadId: string | null;
  filePath: string;
}

export function resolveCodexSessionsDir(): string {
  const codexHome =
    process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  return path.join(codexHome, "sessions");
}

function parseSubagentSource(source: unknown): {
  isSubagent: boolean;
  parentThreadId: string | null;
} {
  if (typeof source === "string") {
    return {
      isSubagent: source.toLowerCase().includes("subagent"),
      parentThreadId: null,
    };
  }
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return { isSubagent: false, parentThreadId: null };
  }
  const obj = source as Record<string, unknown>;
  const subagent = obj.subagent;
  if (!subagent) {
    return { isSubagent: false, parentThreadId: null };
  }
  let parentThreadId: string | null = null;
  if (typeof subagent === "object" && subagent !== null) {
    const subObj = subagent as Record<string, unknown>;
    const threadSpawn =
      subObj.thread_spawn && typeof subObj.thread_spawn === "object"
        ? (subObj.thread_spawn as Record<string, unknown>)
        : null;
    if (typeof threadSpawn?.parent_thread_id === "string") {
      parentThreadId = threadSpawn.parent_thread_id.trim() || null;
    } else if (typeof subObj.parent_thread_id === "string") {
      parentThreadId = subObj.parent_thread_id.trim() || null;
    }
  }
  return { isSubagent: true, parentThreadId };
}

export async function findCodexRolloutFile(
  threadId: string,
  sessionsDir = resolveCodexSessionsDir(),
): Promise<string | null> {
  const normalized = threadId.trim();
  if (!normalized || normalized.includes("/") || normalized.includes("\\")) {
    return null;
  }
  const cacheKey = `${sessionsDir}\0${normalized}`;
  const cached = rolloutPathCache.get(cacheKey);
  if (cached) {
    if (existsSync(cached)) return cached;
    rolloutPathCache.delete(cacheKey);
  }
  const suffix = `-${normalized}.jsonl`;
  try {
    const years = (await readdir(sessionsDir, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const year of years) {
      const yearDir = path.join(sessionsDir, year);
      const months = (await readdir(yearDir, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse();
      for (const month of months) {
        const monthDir = path.join(yearDir, month);
        const days = (await readdir(monthDir, { withFileTypes: true }))
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort()
          .reverse();
        for (const day of days) {
          const dayDir = path.join(monthDir, day);
          const files = await readdir(dayDir).catch(() => []);
          const matched = files.find(
            (name) => name.startsWith("rollout-") && name.endsWith(suffix),
          );
          if (matched) {
            const fullPath = path.join(dayDir, matched);
            rememberRolloutPath(cacheKey, fullPath);
            return fullPath;
          }
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export async function readCodexRolloutSessionMeta(
  threadId: string,
  sessionsDir?: string,
): Promise<CodexRolloutSessionMeta | null> {
  const filePath = await findCodexRolloutFile(threadId, sessionsDir);
  if (!filePath) return null;
  try {
    const handle = await open(filePath, "r");
    try {
      const buf = Buffer.alloc(HEAD_READ_BYTES);
      const { bytesRead } = await handle.read(buf, 0, HEAD_READ_BYTES, 0);
      const head = buf.subarray(0, bytesRead).toString("utf8");
      const firstLine = head.split(/\r?\n/, 1)[0];
      if (!firstLine) return null;
      const parsed = JSON.parse(firstLine) as {
        type?: string;
        payload?: { id?: string; source?: unknown };
      };
      if (
        parsed.type !== "session_meta" ||
        parsed.payload?.id !== threadId.trim()
      ) {
        return null;
      }
      const sub = parseSubagentSource(parsed.payload.source);
      return {
        threadId: threadId.trim(),
        isSubagent: sub.isSubagent,
        parentThreadId: sub.parentThreadId,
        filePath,
      };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}
