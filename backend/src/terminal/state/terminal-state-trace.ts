import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type {
  TerminalSessionStateProjection,
  TerminalStateTraceEntry,
  TerminalStateTraceEnvSnapshot,
  TerminalStateTraceInput,
} from "@runweave/shared/terminal/events";
import { sanitizeTraceInput } from "./terminal-state-trace-helpers";

export {
  buildAgentHookTraceInput,
  buildTraceProjectionSnapshot,
  deriveDisplayStatusForTrace,
  hashTraceIdentifier,
  projectionsEqualForTrace,
  recordAgentHookTraceResult,
  recordLifecycleTrace,
  recordOscTraceIfChanged,
  recordSessionStateTrace,
  sanitizeTraceCommandName,
  snapshotTraceProjectionForManager,
  type TraceableSessionReader,
} from "./terminal-state-trace-helpers";

const DEFAULT_MAX_ENTRIES_PER_SESSION = 100;
const DEFAULT_FLUSH_INTERVAL_MS = 30_000;
const DEFAULT_MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;

interface PersistedTraceSnapshot {
  version: 1;
  updatedAt: string;
  maxSeq: number;
  sessions: Record<string, TerminalStateTraceEntry[]>;
}

export interface TerminalStateTraceRecorderOptions {
  snapshotFilePath?: string;
  flushIntervalMs?: number;
  maxEntriesPerSession?: number;
  maxSnapshotBytes?: number;
}

export class TerminalStateTraceRecorder {
  private readonly snapshotFilePath?: string;
  private readonly flushIntervalMs: number;
  private readonly maxEntriesPerSession: number;
  private readonly maxSnapshotBytes: number;
  private readonly traces = new Map<string, TerminalStateTraceEntry[]>();
  private readonly revisions = new Map<string, number>();
  private seq = 0;
  private lastFlushedSeq = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private flushQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: TerminalStateTraceRecorderOptions = {}) {
    this.snapshotFilePath = options.snapshotFilePath;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.maxEntriesPerSession =
      options.maxEntriesPerSession ?? DEFAULT_MAX_ENTRIES_PER_SESSION;
    this.maxSnapshotBytes =
      options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
    if (this.snapshotFilePath) {
      this.loadSnapshotSync();
    }
  }

  getSnapshotFilePath(): string | undefined {
    return this.snapshotFilePath;
  }

  getSessionRevision(terminalSessionId: string): number {
    return this.revisions.get(terminalSessionId) ?? 0;
  }

  setSessionRevision(terminalSessionId: string, revision: number): void {
    this.revisions.set(terminalSessionId, revision);
  }

  loadSnapshotSync(): void {
    if (!this.snapshotFilePath || !existsSync(this.snapshotFilePath)) return;
    try {
      const raw = readFileSync(this.snapshotFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedTraceSnapshot>;
      if (
        !parsed ||
        parsed.version !== 1 ||
        !parsed.sessions ||
        typeof parsed.sessions !== "object"
      ) {
        return;
      }
      let maxSeq =
        typeof parsed.maxSeq === "number" && Number.isFinite(parsed.maxSeq)
          ? parsed.maxSeq
          : 0;
      for (const [sessionId, entries] of Object.entries(parsed.sessions)) {
        if (!Array.isArray(entries)) continue;
        const bounded = entries.slice(-this.maxEntriesPerSession);
        if (bounded.length > 0) {
          this.traces.set(sessionId, bounded);
          const lastEntry = bounded[bounded.length - 1];
          if (lastEntry && typeof lastEntry.seq === "number") {
            maxSeq = Math.max(maxSeq, lastEntry.seq);
          }
          if (
            lastEntry?.nextProjection &&
            typeof lastEntry.nextProjection.revision === "number"
          ) {
            this.revisions.set(sessionId, lastEntry.nextProjection.revision);
          }
        }
      }
      this.seq = Math.max(this.seq, maxSeq);
      this.lastFlushedSeq = this.seq;
    } catch {
      // Fail-open on corrupt or unreadable historical snapshot.
    }
  }

  record(
    terminalSessionId: string,
    entry: {
      input: TerminalStateTraceInput;
      env: TerminalStateTraceEnvSnapshot;
      outcome: "applied" | "noop" | "ignored";
      ignoreReason?: string | null;
      reasonDetail?:
        | "subagent_filtered"
        | "agy_waiting_subagents"
        | "osc_child_cleared"
        | null;
      previousProjection: TerminalSessionStateProjection;
      nextProjection: TerminalSessionStateProjection;
      emittedEventKinds: Array<
        | "terminal_state_changed"
        | "terminal_panel_updated"
        | "terminal_session_metadata_changed"
      >;
      at?: string;
    },
  ): TerminalStateTraceEntry {
    const seq = ++this.seq;
    const at = entry.at ?? new Date(entry.env.nowMs).toISOString();
    const record: TerminalStateTraceEntry = {
      seq,
      at,
      input: sanitizeTraceInput(entry.input),
      env: entry.env,
      outcome: entry.outcome,
      ...(entry.ignoreReason !== undefined
        ? { ignoreReason: entry.ignoreReason }
        : {}),
      ...(entry.reasonDetail !== undefined
        ? { reasonDetail: entry.reasonDetail }
        : {}),
      previousProjection: entry.previousProjection,
      nextProjection: entry.nextProjection,
      emittedEventKinds: [...entry.emittedEventKinds],
    };

    const existing = this.traces.get(terminalSessionId);
    if (existing) {
      existing.push(record);
      if (existing.length > this.maxEntriesPerSession) {
        existing.splice(0, existing.length - this.maxEntriesPerSession);
      }
      this.traces.delete(terminalSessionId);
      this.traces.set(terminalSessionId, existing);
    } else {
      this.traces.set(terminalSessionId, [record]);
    }
    if (entry.nextProjection.revision > this.getSessionRevision(terminalSessionId)) {
      this.revisions.set(terminalSessionId, entry.nextProjection.revision);
    }
    this.scheduleFlush();
    return record;
  }

  getTrace(terminalSessionId: string): TerminalStateTraceEntry[] {
    return [...(this.traces.get(terminalSessionId) ?? [])];
  }

  private scheduleFlush(): void {
    if (!this.snapshotFilePath || this.disposed || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush(false);
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  async flush(force = false): Promise<void> {
    if (!this.snapshotFilePath) return;
    this.flushQueue = this.flushQueue
      .catch(() => undefined)
      .then(() => this.flushNow(force));
    return this.flushQueue;
  }

  private async flushNow(force: boolean): Promise<void> {
    if (!this.snapshotFilePath) return;
    if (!force && this.seq === this.lastFlushedSeq) return;
    const snapshotSeq = this.seq;
    const serialized = this.serializeBoundedSnapshot();
    const dir = path.dirname(this.snapshotFilePath);
    const tempFile = `${this.snapshotFilePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const handle = await open(tempFile, "w", 0o600);
      try {
        await handle.writeFile(serialized, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await chmod(tempFile, 0o600);
      await rename(tempFile, this.snapshotFilePath);
      await chmod(this.snapshotFilePath, 0o600).catch(() => undefined);
      this.lastFlushedSeq = snapshotSeq;
    } catch {
      await unlink(tempFile).catch(() => undefined);
    }
  }

  private serializeBoundedSnapshot(): string {
    const snapshot: PersistedTraceSnapshot = {
      version: 1,
      updatedAt: new Date().toISOString(),
      maxSeq: this.seq,
      sessions: {},
    };
    // Budget from newest to oldest. Re-encoding the entire snapshot for each
    // eviction makes a single flush quadratic in the number of sessions.
    let remaining =
      this.maxSnapshotBytes - Buffer.byteLength(JSON.stringify(snapshot));
    const retained: Array<[string, TerminalStateTraceEntry[]]> = [];
    for (const [id, entries] of Array.from(this.traces).reverse()) {
      if (!entries.length) continue;
      // The envelope already includes the braces around sessions.
      const size = (list: TerminalStateTraceEntry[]) =>
        Buffer.byteLength(JSON.stringify({ [id]: list })) - 2;
      let list = entries;
      let bytes = size(list);
      if (retained.length && bytes > remaining) break;
      // Preserve the newest session, halving its history down to one entry.
      while (bytes > remaining && list.length > 1) {
        list = list.slice(Math.ceil(list.length / 2));
        bytes = size(list);
      }
      retained.push([id, list]);
      if (list !== entries) break; // Trimming only starts after all older sessions are evicted.
      remaining -= bytes + 1; // Comma before the next session.
    }
    snapshot.sessions = Object.fromEntries(retained.reverse());
    return JSON.stringify(snapshot);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flush(false);
  }
}
