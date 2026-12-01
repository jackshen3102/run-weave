import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { logger } from "../logging/index";
import type { StoredTriageIncident, StoredTriageState } from "./types";

const MAX_RETAINED_HISTORY = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

function emptyState(): StoredTriageState {
  return {
    schemaVersion: 1,
    revision: 1,
    incidents: {},
    recentRunTimestamps: [],
    manualTriggers: {},
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseState(raw: string): StoredTriageState {
  const parsed: unknown = JSON.parse(raw);
  if (!isObject(parsed) || parsed.schemaVersion !== 1) {
    return emptyState();
  }
  const revision =
    typeof parsed.revision === "number" &&
    Number.isInteger(parsed.revision) &&
    parsed.revision >= 1
      ? parsed.revision
      : 1;
  const incidents: Record<string, StoredTriageIncident> = {};
  if (isObject(parsed.incidents)) {
    for (const [key, value] of Object.entries(parsed.incidents)) {
      if (isObject(value) && typeof value.id === "string" && typeof value.itemId === "string") {
        incidents[key] = value as unknown as StoredTriageIncident;
      }
    }
  }
  const recentRunTimestamps = Array.isArray(parsed.recentRunTimestamps)
    ? parsed.recentRunTimestamps.filter(
        (item): item is number => typeof item === "number" && Number.isFinite(item),
      )
    : [];
  const manualTriggers: StoredTriageState["manualTriggers"] = {};
  if (isObject(parsed.manualTriggers)) {
    for (const [key, value] of Object.entries(parsed.manualTriggers)) {
      if (
        isObject(value) &&
        typeof value.incidentId === "string" &&
        typeof value.runId === "string" &&
        typeof value.createdAt === "number"
      ) {
        manualTriggers[key] = {
          incidentId: value.incidentId,
          runId: value.runId,
          createdAt: value.createdAt,
        };
      }
    }
  }
  return {
    schemaVersion: 1,
    revision,
    incidents,
    recentRunTimestamps,
    manualTriggers,
  };
}

export class RuntimeStatusTriageStore {
  private state: StoredTriageState;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  private constructor(
    private readonly directory: string,
    private readonly filePath: string,
    initial: StoredTriageState,
    private readonly nowFn: () => number,
  ) {
    this.state = initial;
  }

  static async create(
    directory: string,
    nowFn: () => number = () => Date.now(),
  ): Promise<RuntimeStatusTriageStore> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700).catch(() => {});
    const filePath = path.join(directory, "state.json");
    let initial = emptyState();
    try {
      const raw = await readFile(filePath, "utf8");
      initial = parseState(raw);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        logger.warn("runtime-status-triage.store.corrupt", {
          component: "runtime-status-triage",
          message: "Resetting unreadable runtime-status-triage state file",
          error,
        });
      }
    }
    return new RuntimeStatusTriageStore(directory, filePath, initial, nowFn);
  }

  snapshot(): StoredTriageState {
    return structuredClone(this.state);
  }

  update<T>(mutator: (state: StoredTriageState) => T): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error("Runtime status triage store is closed"));
    }
    const run = this.queue.then(async () => {
      const draft = structuredClone(this.state);
      const before = JSON.stringify(draft);
      const result = mutator(draft);
      const now = this.nowFn();
      this.prune(draft, now);
      const after = JSON.stringify(draft);
      if (after !== before) {
        draft.revision += 1;
        await this.persist(draft);
        this.state = draft;
      }
      return result;
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.queue;
  }

  private prune(state: StoredTriageState, now: number): void {
    state.recentRunTimestamps = state.recentRunTimestamps.filter(
      (ts) => now - ts < DAY_MS,
    );
    for (const [key, entry] of Object.entries(state.manualTriggers)) {
      if (now - entry.createdAt > DAY_MS) {
        delete state.manualTriggers[key];
      }
    }
    const inactive = Object.values(state.incidents)
      .filter((item) => item.dismissed || item.state === "resolved")
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const extra of inactive.slice(MAX_RETAINED_HISTORY)) {
      delete state.incidents[extra.id];
    }
  }

  private async persist(state: StoredTriageState): Promise<void> {
    const tempPath = path.join(
      this.directory,
      `.state.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
    );
    const payload = `${JSON.stringify(state, null, 2)}\n`;
    const handle = await open(tempPath, "w", 0o600);
    try {
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => {});
      await unlink(tempPath).catch(() => {});
      throw error;
    }
    await handle.close();
    await chmod(tempPath, 0o600).catch(() => {});
    await rename(tempPath, this.filePath);
  }
}
