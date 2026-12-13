import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { QUALITY_LIMITS, type QualityBatch, type QualityEvent } from "@runweave/shared/quality-workflow";
import type { QualityStore } from "./store";
const MAX_CHUNKS_PER_FILE_PER_POLL = 8;
const ROTATION_EXPIRY_GRACE_MS = 2.5 * 86_400_000;

function isExpectedRollingLogExpiry(
  kind: "backend" | "desktop",
  previous: { identity: string; offset: number; missing?: boolean; fileName?: string; mtimeMs?: number; size?: number },
  nowMs: number,
  hasNewerFiles: boolean,
): boolean {
  // Never silently retire a rotated file that still had unread bytes at last observation;
  // losing unread tail records must emit log_missing so coverage gaps remain visible.
  if (previous.size !== undefined && previous.offset < previous.size) {
    return false;
  }
  if (kind === "desktop") {
    return previous.fileName === "events.jsonl.1" || hasNewerFiles;
  }
  if (previous.mtimeMs !== undefined && nowMs - previous.mtimeMs >= ROTATION_EXPIRY_GRACE_MS) {
    return true;
  }
  const dateMatch = previous.fileName?.match(/^backend-(\d{4}-\d{2}-\d{2})/);
  if (dateMatch) {
    const fileDayMs = Date.parse(`${dateMatch[1]}T23:59:59.999Z`);
    if (Number.isFinite(fileDayMs) && nowMs - fileDayMs >= ROTATION_EXPIRY_GRACE_MS) {
      return true;
    }
  }
  // Historical offsets written before fileName/mtimeMs tracking: if newer rolling files exist,
  // treat disappeared older inode entries as normal DailyRotateFile cleanup instead of log_missing.
  return previous.fileName === undefined && previous.mtimeMs === undefined && hasNewerFiles;
}

/** Reads only the configured host's backend log directory. Never opens device exports. */
export class QualityLogReader {
  constructor(private store: QualityStore, private backendId: string, private directory: string, private projectForTerminal: (id: string) => string | null | undefined, private kind: "backend" | "desktop" = "backend") {}
  async poll(): Promise<void> {
    const offsets = await this.store.offsets();
    const nowMs = Date.now();
    const retentionCutoffMs = nowMs - QUALITY_LIMITS.retentionDays * 86_400_000;
    let files: string[];
    try { files = (await readdir(this.directory)).filter(f => this.kind === "backend" ? /^backend-.*\.jsonl$/.test(f) : /^events\.jsonl(?:\.1)?$/.test(f)).sort(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; files = []; }
    const prefix = `${this.kind}-${createHash("sha256").update(this.directory).digest("hex").slice(0, 16)}-`;
    const sourceId = `${this.kind}-logs-${this.backendId.slice(0, 32)}`;
    const observed = new Set<string>();
    for (const file of files) {
      const full = path.join(this.directory, file); const info = await stat(full);
      if (!info.isFile()) continue;
      const baseIdentity = `${info.dev}-${info.ino}-${info.birthtimeMs}`;
      const key = prefix + createHash("sha256").update(baseIdentity).digest("hex");
      const previous = offsets[key];
      // Skip untracked historical rolling files already outside the retention window.
      if (!previous && info.mtimeMs < retentionCutoffMs) continue;
      observed.add(key);
      let identity = previous?.identity.startsWith(baseIdentity) ? previous.identity : baseIdentity;
      let offset = previous?.identity === identity ? previous.offset : 0;
      let gap: string | undefined = previous && previous.identity !== identity ? "log_rotated" : undefined;
      if (info.size < offset) { offset = 0; identity = `${baseIdentity}-${Date.now()}`; gap = "log_truncated"; }
      if (info.size === offset && !gap && !previous?.missing) continue;
      const handle = await open(full, "r");
      try {
        const streamId = createHash("sha256").update(`${key}:${identity}`).digest("hex");
        const coverage = await this.store.coverage();
        let seq = (coverage.sources.find(s => s.sourceId === sourceId && s.streamId === streamId)?.ackThrough ?? 0) + 1;
        for (let chunk = 0; chunk < MAX_CHUNKS_PER_FILE_PER_POLL; chunk++) {
          const remaining = info.size - offset;
          if (remaining <= 0 && !gap && !previous?.missing) break;
          const buffer = Buffer.alloc(Math.min(256 * 1024, Math.max(0, remaining)));
          const { bytesRead } = buffer.length > 0 ? await handle.read(buffer, 0, buffer.length, offset) : { bytesRead: 0 };
          const bytes = buffer.subarray(0, bytesRead); let consumed = 0;
          const events: QualityEvent[] = []; const projects: Record<string, string | null> = {};
          for (let start = 0; start < bytes.length && events.length < 64;) {
            const end = bytes.indexOf(10, start); if (end < 0) break;
            consumed = end + 1;
            try {
              const raw = JSON.parse(bytes.subarray(start, end).toString("utf8"));
              const event = fromLog(raw, seq, `${streamId}-${offset + start}`, this.kind, retentionCutoffMs);
              if (event) {
                if (event.terminalSessionId) projects[event.terminalSessionId] = this.projectForTerminal(event.terminalSessionId) ?? null;
                events.push(event); seq++;
              }
            } catch { gap = "log_parse_failed"; }
            start = end + 1;
          }
          if (!consumed && bytesRead === 256 * 1024) { consumed = bytesRead; gap = "log_record_oversized"; }
          const nextOffset = offset + consumed;
          const batch: QualityBatch = { schemaVersion: 1, backendId: this.backendId, sourceId, streamId, client: "backend", uploadedAt: new Date().toISOString(), events, droppedRanges: [] };
          await this.store.ingest(batch, projects, { key, identity, offset: nextOffset, gap, fileName: file, mtimeMs: info.mtimeMs, size: info.size });
          gap = undefined;
          offset = nextOffset;
          if (consumed === 0 || offset >= info.size) break;
        }
      } finally { await handle.close(); }
    }
    const hasNewerFiles = files.length > 0;
    for (const key of Object.keys(offsets)) {
      if (key.startsWith(prefix) && !observed.has(key)) {
        const previous = offsets[key];
        if (!previous) continue;
        const streamId = createHash("sha256").update(`${key}:${previous.identity}`).digest("hex");
        if (isExpectedRollingLogExpiry(this.kind, previous, nowMs, hasNewerFiles)) {
          await this.store.ingest(
            { schemaVersion: 1, backendId: this.backendId, sourceId, streamId, client: "backend", uploadedAt: new Date().toISOString(), events: [], droppedRanges: [] },
            {},
            { key, identity: previous.identity, offset: previous.offset, retired: true },
          );
          continue;
        }
        if (previous.missing) continue;
        await this.store.ingest(
          { schemaVersion: 1, backendId: this.backendId, sourceId, streamId, client: "backend", uploadedAt: new Date().toISOString(), events: [], droppedRanges: [] },
          {},
          { key, identity: previous.identity, offset: previous.offset, missing: true, gap: "log_missing", fileName: previous.fileName, mtimeMs: previous.mtimeMs, size: previous.size },
        );
      }
    }
  }
}
function fromLog(raw: Record<string, unknown>, seq: number, position: string, kind: "backend" | "desktop", retentionCutoffMs: number): QualityEvent | null {
  if (!raw || typeof raw !== "object" || typeof raw.event !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(raw.event)) return null;
  // observer.gap means the observer itself was unscheduled (including sleep).
  if (kind === "desktop" && !["main.stalled", "renderer.unresponsive", "renderer.probeFailed", "renderer.probeTimeout", "renderer.slowProbe", "renderer.gone"].includes(raw.event)) return null;
  const correlated = kind === "backend" && raw.event.startsWith("terminal.input.") && typeof raw.operationId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(raw.operationId);
  if (kind === "backend" && !correlated && raw.level !== "error" && raw.level !== "warn") return null;
  if (raw.event.startsWith("quality.")) return null;
  const rawTimestamp = raw.timestamp ?? raw.at;
  const parsedMs = typeof rawTimestamp === "string" ? Date.parse(rawTimestamp) : Number.NaN;
  if (Number.isFinite(parsedMs) && parsedMs < retentionCutoffMs) return null;
  const identifier = (v: unknown) => typeof v === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(v) ? v : undefined;
  const metadata = (v: unknown) => typeof v === "string" && /^[a-zA-Z0-9._+ -]{1,128}$/.test(v) ? v : "unknown";
  const sourceState: QualityEvent["sourceState"] =
    raw.sourceState === "clean" || raw.sourceState === "modified" || raw.sourceState === "unknown"
      ? raw.sourceState
      : "unknown";
  const terminalSessionId = identifier(raw.terminalSessionId);
  const rawDetails = raw.details && typeof raw.details === "object" ? raw.details as Record<string, unknown> : undefined;
  const rawDuration = raw.durationMs ?? rawDetails?.durationMs ?? rawDetails?.probeDurationMs;
  const elapsedMs = typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration >= 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.round(rawDuration)) : 0;
  let failureCode = raw.event.toUpperCase().replace(/[.-]/g, "_");
  if (kind === "desktop" && raw.event === "renderer.slowProbe") {
    const maxLongTaskMs = typeof rawDetails?.maxLongTaskMs === "number" && Number.isFinite(rawDetails.maxLongTaskMs) ? rawDetails.maxLongTaskMs : 0;
    if (maxLongTaskMs >= 500) failureCode = "RENDERER_SLOW_PROBE_LONGTASK_500MS";
    else if (maxLongTaskMs >= 150) failureCode = "RENDERER_SLOW_PROBE_LONGTASK_150MS";
    else failureCode = "RENDERER_SLOW_PROBE";
  }
  const stage = raw.event === "terminal.input.accepted" ? "confirmed" : raw.event === "terminal.input.requested" ? "request_started" : "failed";
  return { seq, at: Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : new Date().toISOString(),
    action: correlated ? "terminal_send" : kind === "backend" ? "backend_incident" : "desktop_incident", stage,
    operationId: correlated ? raw.operationId as string : createHash("sha256").update(position).digest("hex"),
    launchId: identifier(raw.launchId) ?? "log-source", elapsedMs,
    // Rolling files can contain older builds. Use build metadata stamped on the line itself; never label with the reader's build.
    appVersion: metadata(raw.appVersion), buildId: metadata(raw.buildId), sourceRevision: metadata(raw.sourceRevision), sourceState,
    ...(terminalSessionId ? { terminalSessionId } : {}), ...(identifier(raw.attemptId) ? { attemptId: identifier(raw.attemptId) } : {}),
    ...(stage === "failed" ? { failureCode } : {}),
  };
}
