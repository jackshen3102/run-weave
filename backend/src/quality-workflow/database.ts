import Database from "better-sqlite3";
import { mkdirSync, chmodSync } from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { QUALITY_LIMITS, qualityCanonical, type QualityBatch, type QualityContextRequest, type QualityEvidence, type QualityLatencyBaselinesResponse, type QualityLatencyBucket, type QualityLatencyStageStats, type QualityLedger, type QualityLedgerCommit, type QualityRange } from "@runweave/shared/quality-workflow";

export class QualityError extends Error {
  constructor(readonly status: number, readonly code: string, readonly details?: unknown) { super(code); }
}
interface Stream { sourceId: string; streamId: string; client: QualityBatch["client"]; ackThrough: number; lastReceivedAt: string; droppedRanges: QualityRange[] }
interface State { storageBlocked?: boolean; epoch: string; backendId: string; cleanedThrough: number; streams: Stream[]; gaps: { kind: string; at: string; sourceId?: string }[]; offsets: Record<string, { identity: string; offset: number; missing?: boolean; fileName?: string; mtimeMs?: number; size?: number }>; ledger: QualityLedger }
interface Row { receiveId: number; body: string; hash: string; bytes: number }
interface DurationRow { opKey: string; client: "desktop" | "web" | "ios"; action: "terminal_send" | "connection_recover"; appVersion: string; buildId: string; sourceRevision: string; sourceState: "clean" | "modified" | "unknown"; elapsedMs: number; receiveId: number; at: string; live: number }
export interface LogCheckpoint { key: string; identity: string; offset: number; gap?: string; missing?: boolean; retired?: boolean; fileName?: string; mtimeMs?: number; size?: number }
export class QualityDatabase {
  private db: Database.Database;
  private lastPrunedAt = 0;
  constructor(file: string, private backendId: string, private maxBytes: number = QUALITY_LIMITS.storageBytes, private retentionDays: number = QUALITY_LIMITS.retentionDays) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new Database(file);
    chmodSync(file, 0o600);
    const version = this.db.pragma("user_version", { simple: true });
    if (version !== 0 && version !== 1) { this.db.close(); throw new QualityError(503, "unsupported_quality_schema"); }
    this.db.pragma("journal_mode = WAL"); this.db.pragma("synchronous = FULL"); this.db.pragma("busy_timeout = 5000");
    this.db.exec(`CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (receiveId INTEGER PRIMARY KEY AUTOINCREMENT, sourceId TEXT NOT NULL, streamId TEXT NOT NULL, seq INTEGER NOT NULL, receivedAt TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE(sourceId,streamId,seq));
      CREATE INDEX IF NOT EXISTS events_operation ON events(sourceId, json_extract(body,'$.launchId'), json_extract(body,'$.action'), json_extract(body,'$.operationId'), receiveId);
      CREATE INDEX IF NOT EXISTS events_received_at ON events(receivedAt);
      CREATE TABLE IF NOT EXISTS commits (key TEXT PRIMARY KEY, hash TEXT NOT NULL, revision INTEGER NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS fingerprints (key TEXT PRIMARY KEY, hash TEXT NOT NULL, at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS fingerprints_at_key ON fingerprints(at, key);
      CREATE TABLE IF NOT EXISTS operation_durations (opKey TEXT PRIMARY KEY, client TEXT NOT NULL, action TEXT NOT NULL, appVersion TEXT NOT NULL, buildId TEXT NOT NULL, sourceRevision TEXT NOT NULL, sourceState TEXT NOT NULL, elapsedMs INTEGER NOT NULL, receiveId INTEGER NOT NULL, at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS operation_durations_bucket ON operation_durations(client, action, appVersion, buildId, sourceRevision, sourceState, at);
      CREATE TABLE IF NOT EXISTS known_terminals (terminalSessionId TEXT PRIMARY KEY, projectId TEXT, updatedAt TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS known_terminals_updated ON known_terminals(updatedAt);`);
    this.db.pragma("user_version = 1");
    if (!(this.db.prepare("SELECT 1 FROM known_terminals LIMIT 1").get())) {
      this.db.prepare(`INSERT OR IGNORE INTO known_terminals(terminalSessionId, projectId, updatedAt)
        SELECT json_extract(body, '$.terminalSessionId'), json_extract(body, '$.projectId'), MAX(receivedAt)
        FROM events WHERE json_extract(body, '$.terminalSessionId') IS NOT NULL
        GROUP BY json_extract(body, '$.terminalSessionId')`).run();
    }
    if (!this.db.prepare("SELECT 1 FROM state WHERE id=1").get()) this.save({ storageBlocked: false, epoch: randomUUID(), backendId, cleanedThrough: 0, streams: [], gaps: [], offsets: {}, ledger: {
      schemaVersion: 1, revision: 0, issues: [], readCursor: null, analysisCursor: null, pending: [], lease: null, reports: [],
    } });
    if (this.state().backendId !== backendId) { this.db.close(); throw new QualityError(409, "backend_mismatch"); }
  }
  private state(): State { return JSON.parse((this.db.prepare("SELECT body FROM state WHERE id=1").get() as { body: string }).body); }
  private save(state: State) { this.db.prepare("INSERT OR REPLACE INTO state VALUES(1,?)").run(JSON.stringify(state)); }
  private indexedBytes() {
    return (this.db.prepare("SELECT (SELECT coalesce(sum(bytes),0) FROM events) + (SELECT coalesce(sum(length(key)+length(hash)+length(at)),0) FROM fingerprints) + (SELECT coalesce(sum(length(key)+length(hash)+length(at)+8),0) FROM commits) + (SELECT coalesce(sum(length(opKey)+length(client)+length(action)+length(appVersion)+length(buildId)+length(sourceRevision)+length(sourceState)+length(at)+16),0) FROM operation_durations) + (SELECT coalesce(sum(length(terminalSessionId)+coalesce(length(projectId),0)+length(updatedAt)),0) FROM known_terminals) AS n").get() as { n: number }).n;
  }
  private size(state: State = this.state()) {
    return this.indexedBytes() + Buffer.byteLength(JSON.stringify(state));
  }
  private deleteInBatches(table: "events" | "fingerprints" | "operation_durations" | "known_terminals", column: string, values: readonly (string | number)[]) {
    const chunkSize = 500;
    for (let i = 0; i < values.length; i += chunkSize) {
      const chunk = values.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(",");
      this.db.prepare(`DELETE FROM ${table} WHERE ${column} IN (${placeholders})`).run(...chunk);
    }
  }
  private receivedSequences(sourceId: string, streamId: string, after: number): number[] {
    const prefix = `${sourceId}:${streamId}:`;
    // Receipt fingerprints remain authoritative even when retention removed an event body.
    return (this.db.prepare("SELECT cast(substr(key, ?) AS INTEGER) AS seq FROM fingerprints WHERE key>=? AND key<? AND cast(substr(key, ?) AS INTEGER)>? ORDER BY seq")
      .all(prefix.length + 1, prefix, prefix + "\uffff", prefix.length + 1, after) as { seq: number }[]).map(row => row.seq);
  }
  private latest() { return (this.db.prepare("SELECT coalesce(max(receiveId),0) AS n FROM events").get() as { n: number }).n; }
  private prune(state: State, reserve = 0) {
    const nowMs = Date.now();
    this.lastPrunedAt = nowMs;
    const pinned = new Set([...state.ledger.issues.filter(i => i.status !== "closed").flatMap(i => i.evidenceIds), ...state.ledger.pending.map(e => e.receiveId)]);
    const cutoff = new Date(nowMs - this.retentionDays * 86400_000).toISOString();

    // Pass 1: delete expired unpinned events first so newly orphaned expired fingerprints can be cleaned in the same cycle.
    const expiredEventIds: number[] = [];
    for (const row of this.db.prepare("SELECT receiveId FROM events WHERE receivedAt<? ORDER BY receiveId").iterate(cutoff) as Iterable<{ receiveId: number }>) {
      if (pinned.has(row.receiveId)) continue;
      expiredEventIds.push(row.receiveId);
      state.cleanedThrough = Math.max(state.cleanedThrough, row.receiveId);
    }
    if (expiredEventIds.length) this.deleteInBatches("events", "receiveId", expiredEventIds);

    // Clean fingerprints ONLY when BOTH expired (at < cutoff) AND event body no longer exists.
    // Paginate with stable cursor (at, key) over fingerprints_at_key so pinned expired rows never starve later orphans.
    const firstFpPage = this.db.prepare("SELECT key, at FROM fingerprints WHERE at < ? ORDER BY at, key LIMIT 1000");
    const nextFpPage = this.db.prepare("SELECT key, at FROM fingerprints WHERE at < ? AND (at > ? OR (at = ? AND key > ?)) ORDER BY at, key LIMIT 1000");
    const hasEventBody = this.db.prepare("SELECT 1 FROM events WHERE sourceId=? AND streamId=? AND seq=? LIMIT 1");
    let cursorAt: string | null = null;
    let cursorKey: string | null = null;
    for (;;) {
      const page = (cursorAt === null
        ? firstFpPage.all(cutoff)
        : nextFpPage.all(cutoff, cursorAt, cursorAt, cursorKey)) as { key: string; at: string }[];
      if (!page.length) break;
      const orphanKeys: string[] = [];
      for (const row of page) {
        const parsed = parseFingerprintKey(row.key);
        if (!parsed || !hasEventBody.get(parsed.sourceId, parsed.streamId, parsed.seq)) {
          orphanKeys.push(row.key);
        }
      }
      if (orphanKeys.length) this.deleteInBatches("fingerprints", "key", orphanKeys);
      const last = page[page.length - 1]!;
      cursorAt = last.at;
      cursorKey = last.key;
      if (page.length < 1000) break;
    }

    this.db.prepare("DELETE FROM commits WHERE at<?").run(cutoff);
    this.db.prepare("DELETE FROM operation_durations WHERE at<?").run(cutoff);
    this.db.prepare("DELETE FROM known_terminals WHERE updatedAt<?").run(cutoff);

    // Compute stateBytes once and maintain size incrementally across capacity evictions.
    const stateBytes = Buffer.byteLength(JSON.stringify(state));
    let size = this.indexedBytes() + stateBytes;

    // Pass 2: capacity eviction of unexpired unpinned events (fingerprints remain authoritative until retention expiry).
    if (size + reserve > this.maxBytes) {
      const evictEventIds: number[] = [];
      for (const row of this.db.prepare("SELECT receiveId, bytes FROM events ORDER BY receiveId").iterate() as Iterable<{ receiveId: number; bytes: number }>) {
        if (size + reserve <= this.maxBytes) break;
        if (pinned.has(row.receiveId)) continue;
        evictEventIds.push(row.receiveId);
        const previousBoundaryBytes = String(state.cleanedThrough).length;
        state.cleanedThrough = Math.max(state.cleanedThrough, row.receiveId);
        size -= row.bytes;
        size += String(state.cleanedThrough).length - previousBoundaryBytes;
      }
      if (evictEventIds.length) this.deleteInBatches("events", "receiveId", evictEventIds);
    }

    if (size + reserve > this.maxBytes) {
      const evictOpKeys: string[] = [];
      for (const row of this.db.prepare("SELECT opKey, (length(opKey)+length(client)+length(action)+length(appVersion)+length(buildId)+length(sourceRevision)+length(sourceState)+length(at)+16) AS bytes FROM operation_durations ORDER BY at, opKey").iterate() as Iterable<{ opKey: string; bytes: number }>) {
        if (size + reserve <= this.maxBytes) break;
        evictOpKeys.push(row.opKey);
        size -= row.bytes;
      }
      if (evictOpKeys.length) this.deleteInBatches("operation_durations", "opKey", evictOpKeys);
    }

    if (size + reserve > this.maxBytes) {
      const evictTerminalIds: string[] = [];
      for (const row of this.db.prepare("SELECT terminalSessionId, (length(terminalSessionId)+coalesce(length(projectId),0)+length(updatedAt)) AS bytes FROM known_terminals ORDER BY updatedAt, terminalSessionId").iterate() as Iterable<{ terminalSessionId: string; bytes: number }>) {
        if (size + reserve <= this.maxBytes) break;
        evictTerminalIds.push(row.terminalSessionId);
        size -= row.bytes;
      }
      if (evictTerminalIds.length) this.deleteInBatches("known_terminals", "terminalSessionId", evictTerminalIds);
    }

    return size + reserve <= this.maxBytes;
  }
  private syncOperationDurations(sourceId: string, client: QualityBatch["client"], events: QualityBatch["events"]) {
    if (client !== "desktop" && client !== "web" && client !== "ios") return;
    const touched = new Map<string, { launchId: string; action: "terminal_send" | "connection_recover"; operationId: string }>();
    for (const event of events) {
      if (event.action === "terminal_send" || event.action === "connection_recover") {
        touched.set(`${sourceId}|${event.launchId}|${event.action}|${event.operationId}`, { launchId: event.launchId, action: event.action, operationId: event.operationId });
      }
    }
    const query = this.db.prepare(`SELECT receiveId, body FROM events WHERE sourceId=? AND json_extract(body,'$.launchId')=? AND json_extract(body,'$.action')=? AND json_extract(body,'$.operationId')=? ORDER BY receiveId`);
    const upsert = this.db.prepare(`INSERT OR IGNORE INTO operation_durations(opKey,client,action,appVersion,buildId,sourceRevision,sourceState,elapsedMs,receiveId,at) VALUES(?,?,?,?,?,?,?,?,?,?)`);
    const remove = this.db.prepare(`DELETE FROM operation_durations WHERE opKey=?`);
    for (const [opKey, op] of touched) {
      const rows = query.all(sourceId, op.launchId, op.action, op.operationId) as { receiveId: number; body: string }[];
      const parsed = rows.map(r => ({ ...(JSON.parse(r.body) as QualityBatch["events"][number]), receiveId: r.receiveId }));
      if (parsed.some(e => e.stage === "failed" || e.stage === "rejected" || e.stage === "unknown")) { remove.run(opKey); continue; }
      const started = parsed.find(e => e.stage === "started");
      const confirmed = parsed.find(e => e.stage === "confirmed");
      if (started && confirmed && confirmed.elapsedMs > 0 && confirmed.elapsedMs <= 120_000) {
        upsert.run(opKey, client, op.action, confirmed.appVersion, confirmed.buildId, confirmed.sourceRevision, confirmed.sourceState, confirmed.elapsedMs, confirmed.receiveId, confirmed.at);
      }
    }
  }
  ingest(batch: QualityBatch, projects: Record<string, string | null>, checkpoint?: LogCheckpoint) {
    try { return this.db.transaction(() => {
      const state = this.state(); const receivedAt = new Date().toISOString();
      let stream = state.streams.find(s => s.sourceId === batch.sourceId && s.streamId === batch.streamId);
      if (!stream && state.streams.length >= 1000) throw new QualityError(503, "source_capacity_reached");
      if (!stream) { stream = { sourceId: batch.sourceId, streamId: batch.streamId, client: batch.client, ackThrough: 0, lastReceivedAt: receivedAt, droppedRanges: [] }; state.streams.push(stream); }
      if (stream.client !== batch.client) throw new QualityError(409, "source_conflict");
      let duplicateCount = 0;
      const unique = new Map<number, QualityBatch["events"][number]>();
      for (const event of batch.events) {
        const prior = unique.get(event.seq);
        if (prior && qualityCanonical(prior) !== qualityCanonical(event)) throw new QualityError(409, "sequence_conflict");
        if (prior) { duplicateCount++; continue; } unique.set(event.seq, event);
      }
      const incoming: { event: QualityBatch["events"][number]; hash: string; body: string }[] = [];
      for (const event of unique.values()) {
        const hash = createHash("sha256").update(qualityCanonical(event)).digest("hex");
        const key = `${batch.sourceId}:${batch.streamId}:${event.seq}`;
        const old = this.db.prepare("SELECT hash FROM fingerprints WHERE key=?").get(key) as { hash: string } | undefined;
        if (old) { if (old.hash !== hash) throw new QualityError(409, "sequence_conflict"); duplicateCount++; continue; }
        if (event.seq <= stream.ackThrough || stream.droppedRanges.some(r => r.from <= event.seq && r.through >= event.seq)) throw new QualityError(409, "sequence_dropped");
        const body = JSON.stringify({ ...event, receivedAt, backendId: this.backendId, sourceId: batch.sourceId, streamId: batch.streamId, client: batch.client, projectId: projects[event.terminalSessionId ?? ""] ?? null });
        incoming.push({ event, hash, body });
      }
      const received = this.receivedSequences(batch.sourceId, batch.streamId, stream.ackThrough);
      for (const range of batch.droppedRanges) {
        if (incoming.some(e => e.event.seq >= range.from && e.event.seq <= range.through)) throw new QualityError(409, "range_conflict");
        // A lost receipt can make a client evict events already persisted here. Only
        // the still-missing portions are gaps; never overwrite received evidence.
        let from = Math.max(range.from, stream.ackThrough + 1);
        for (const seq of received) {
          if (seq < from) continue;
          if (seq > range.through) break;
          if (seq > from) stream.droppedRanges.push({ ...range, from, through: seq - 1 });
          from = seq + 1;
        }
        if (from <= range.through) stream.droppedRanges.push({ ...range, from });
      }
      stream.droppedRanges = mergeRanges(stream.droppedRanges);
      const seqs = [...received, ...incoming.map(item => item.event.seq)].sort((a, b) => a - b);
      let changed = true;
      while (changed) {
        changed = false;
        const gap = stream.droppedRanges.find(r => r.from <= stream!.ackThrough + 1 && r.through > stream!.ackThrough);
        if (gap) { stream.ackThrough = gap.through; changed = true; }
        for (const seq of seqs) {
          if (seq <= stream.ackThrough) continue;
          if (seq !== stream.ackThrough + 1) break;
          stream.ackThrough = seq; changed = true;
        }
      }
      stream.lastReceivedAt = receivedAt;
      if (checkpoint) {
        if (checkpoint.retired) {
          delete state.offsets[checkpoint.key];
          state.streams = state.streams.filter(
            (s) =>
              !(
                s.sourceId === batch.sourceId &&
                (s.streamId === batch.streamId || s.streamId === checkpoint.key)
              ),
          );
        } else {
          state.offsets[checkpoint.key] = {
            identity: checkpoint.identity,
            offset: checkpoint.offset,
            ...(checkpoint.missing ? { missing: true } : {}),
            ...(checkpoint.fileName ? { fileName: checkpoint.fileName } : {}),
            ...(checkpoint.mtimeMs !== undefined ? { mtimeMs: checkpoint.mtimeMs } : {}),
            ...(checkpoint.size !== undefined ? { size: checkpoint.size } : {}),
          };
          if (checkpoint.gap) state.gaps.push({ kind: checkpoint.gap, at: receivedAt });
        }
      }
      state.storageBlocked = false; state.gaps = state.gaps.slice(-1000);
      const reserve = incoming.reduce((bytes, item) => bytes + Buffer.byteLength(item.body) + Buffer.byteLength(`${batch.sourceId}:${batch.streamId}:${item.event.seq}`) + item.hash.length + receivedAt.length, 0);
      const durationReserve = (batch.client === "desktop" || batch.client === "web" || batch.client === "ios")
        ? incoming.filter(item => item.event.action === "terminal_send" || item.event.action === "connection_recover").length * 240
        : 0;
      const knownEntries = Object.entries(projects);
      const knownReserve = knownEntries.reduce((bytes, [id, projectId]) => bytes + id.length + (projectId?.length ?? 0) + receivedAt.length, 0);
      if (!this.prune(state, reserve + durationReserve + knownReserve)) throw new QualityError(503, "storage_full");
      const upsertKnownTerminal = this.db.prepare("INSERT INTO known_terminals(terminalSessionId, projectId, updatedAt) VALUES(?,?,?) ON CONFLICT(terminalSessionId) DO UPDATE SET projectId=excluded.projectId, updatedAt=excluded.updatedAt");
      for (const [terminalSessionId, projectId] of knownEntries) {
        upsertKnownTerminal.run(terminalSessionId, projectId, receivedAt);
      }
      for (const { event, hash, body } of incoming) {
        this.db.prepare("INSERT INTO events(sourceId,streamId,seq,receivedAt,hash,bytes,body) VALUES(?,?,?,?,?,?,?)").run(batch.sourceId, batch.streamId, event.seq, receivedAt, hash, Buffer.byteLength(body), body);
        this.db.prepare("INSERT INTO fingerprints VALUES(?,?,?)").run(`${batch.sourceId}:${batch.streamId}:${event.seq}`, hash, receivedAt);
      }
      this.syncOperationDurations(batch.sourceId, batch.client, incoming.map(item => item.event));
      if (this.size(state) > this.maxBytes && !this.prune(state, 0)) throw new QualityError(503, "storage_full");
      this.save(state);
      return { ackThrough: stream.ackThrough, acceptedCount: incoming.length, duplicateCount, receivedAt };
    })(); } catch (error) {
      if (error instanceof QualityError && error.code === "storage_full") {
        const state = this.state(); state.storageBlocked = true;
        if (this.size(state) <= this.maxBytes) this.save(state);
      }
      throw error;
    }
  }
  resolveKnownTerminals(ids: string[]): Record<string, string | null> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return {};
    const rows = this.db.prepare(
      `SELECT k.terminalSessionId, k.projectId FROM json_each(?) AS target JOIN known_terminals AS k ON k.terminalSessionId=target.value`,
    ).all(JSON.stringify(unique)) as { terminalSessionId: string; projectId: string | null }[];
    const result: Record<string, string | null> = {};
    for (const row of rows) result[row.terminalSessionId] = row.projectId ?? null;
    return result;
  }
  recordKnownTerminals(entries: { terminalSessionId: string; projectId: string | null }[]) {
    const valid = entries.filter(entry => Boolean(entry.terminalSessionId));
    if (!valid.length) return;
    const updatedAt = new Date().toISOString();
    this.db.transaction(() => {
      const state = this.state();
      const reserve = valid.reduce((bytes, entry) => bytes + entry.terminalSessionId.length + (entry.projectId?.length ?? 0) + updatedAt.length, 0);
      if (!this.prune(state, reserve)) return;
      const upsert = this.db.prepare("INSERT INTO known_terminals(terminalSessionId, projectId, updatedAt) VALUES(?,?,?) ON CONFLICT(terminalSessionId) DO UPDATE SET projectId=excluded.projectId, updatedAt=excluded.updatedAt");
      for (const entry of valid) upsert.run(entry.terminalSessionId, entry.projectId ?? null, updatedAt);
      this.save(state);
    })();
  }
  private cursor(state: State, after: number, upper = 0) { return Buffer.from(JSON.stringify({ epoch: state.epoch, after, upper })).toString("base64url"); }
  private parseCursor(state: State, cursor?: string, allowPruned = false) {
    if (!cursor) return { after: 0, upper: 0 };
    let value: { epoch: string; after: number; upper: number };
    try { value = JSON.parse(Buffer.from(cursor, "base64url").toString()); } catch { throw new QualityError(400, "invalid_cursor"); }
    if (!value || !Number.isSafeInteger(value.after) || value.after < 0 || !Number.isSafeInteger(value.upper) || value.upper < 0) throw new QualityError(400, "invalid_cursor");
    if (value.epoch !== state.epoch || !allowPruned && value.after < state.cleanedThrough) throw new QualityError(409, "cursor_expired", { earliestCursor: this.cursor(state, state.cleanedThrough), cleanedThrough: state.cleanedThrough });
    if (value.after > this.latest() && value.after > state.cleanedThrough || value.upper && value.upper < value.after) throw new QualityError(400, "invalid_cursor");
    return value;
  }
  events(cursor?: string, limit = 200) {
    if (Date.now() - this.lastPrunedAt >= 60_000) {
      this.db.transaction(() => {
        const state = this.state();
        // Reads remain available when pinned evidence exhausts the write budget.
        // Retention can still clean unpinned data, but capacity is a write boundary.
        this.prune(state); this.save(state);
      })();
    }
    return this.db.transaction(() => {
      const state = this.state();
      if (!cursor && state.cleanedThrough) throw new QualityError(409, "cursor_expired", { earliestCursor: this.cursor(state, state.cleanedThrough), cleanedThrough: state.cleanedThrough });
      const parsed = this.parseCursor(state, cursor); const upper = parsed.upper || Math.max(this.latest(), state.cleanedThrough);
      const rows = this.db.prepare("SELECT receiveId,body FROM events WHERE receiveId>? AND receiveId<=? ORDER BY receiveId LIMIT ?").all(parsed.after, upper, limit + 1) as Row[];
      const hasMore = rows.length > limit;
      const events = rows.slice(0, limit).map(r => ({ ...JSON.parse(r.body), receiveId: r.receiveId })) as QualityEvidence[];
      const after = hasMore ? events.at(-1)!.receiveId : upper;
      return { schemaVersion: 1, epoch: state.epoch, events, nextCursor: this.cursor(state, after, hasMore ? upper : 0), hasMore, snapshotUpper: upper };
    })();
  }
  context(request: QualityContextRequest) {
    return this.db.transaction(() => {
      const state = this.state();
      if (request.readCursor !== state.ledger.readCursor) throw new QualityError(409, "context_checkpoint_changed");
      // Historical context may straddle retention gaps; return retained rows and the boundary explicitly.
      const through = this.parseCursor(state, request.readCursor, true).after;
      const after = request.after ?? 0; const limit = request.limit ?? 1000;
      if (after > through) throw new QualityError(400, "invalid_context_range");
      const operations = [...new Map(request.operations.map(operation => [qualityCanonical(operation), operation])).values()];
      const rows = this.db.prepare(`SELECT e.receiveId,e.body FROM json_each(?) AS operation JOIN events AS e
        ON e.sourceId=json_extract(operation.value,'$.sourceId')
        AND json_extract(e.body,'$.launchId')=json_extract(operation.value,'$.launchId')
        AND json_extract(e.body,'$.action')=json_extract(operation.value,'$.action')
        AND json_extract(e.body,'$.operationId')=json_extract(operation.value,'$.operationId')
        WHERE e.receiveId>? AND e.receiveId<=? ORDER BY e.receiveId LIMIT ?`)
        .all(JSON.stringify(operations), after, through, limit + 1) as Row[];
      const events = rows.slice(0, limit).map(row => ({ ...JSON.parse(row.body), receiveId: row.receiveId })) as QualityEvidence[];
      return { schemaVersion: 1, events, through, cleanedThrough: state.cleanedThrough, nextAfter: rows.length > limit ? events.at(-1)!.receiveId : null };
    })();
  }
  coverage() {
    const state = this.state(); const bytes = this.size();
    return { schemaVersion: 1, backendId: this.backendId, epoch: state.epoch, earliestReceiveId: (this.db.prepare("SELECT coalesce(min(receiveId),0) n FROM events").get() as { n: number }).n, latestReceiveId: Math.max(this.latest(), state.cleanedThrough), cleanedThrough: state.cleanedThrough, earliestCursor: this.cursor(state, state.cleanedThrough),
      storageBytes: bytes, storageState: state.storageBlocked || bytes >= this.maxBytes ? "storage_full" : "available", sources: state.streams, gaps: state.gaps, clientQueueState: "unknown", offlineCoverage: "unknown",
      logSources: [{ kind: "backend", state: "configured" }, { kind: "desktop", state: "unconfigured" }] };
  }
  ledger(issueId?: string) { const ledger = this.state().ledger; return issueId ? { ...ledger, issues: ledger.issues.filter(i => i.issueId === issueId) } : ledger; }
  latencyBaselines(): QualityLatencyBaselinesResponse {
    return this.db.transaction(() => {
      const rows = this.db.prepare(`SELECT d.opKey,d.client,d.action,d.appVersion,d.buildId,d.sourceRevision,d.sourceState,d.elapsedMs,d.receiveId,d.at,
        EXISTS(SELECT 1 FROM events e WHERE e.receiveId=d.receiveId) AS live
        FROM operation_durations d ORDER BY d.at ASC, d.receiveId ASC`).all() as DurationRow[];
      const grouped = new Map<string, { meta: Omit<QualityLatencyBucket, "firstAt" | "lastAt" | "count" | "p50Ms" | "p90Ms" | "maxMs" | "sampleEvidenceIds">; firstAt: string; lastAt: string; durations: number[]; liveIds: number[] }>();
      for (const row of rows) {
        const key = [row.client, row.action, row.appVersion, row.buildId, row.sourceRevision, row.sourceState].join("|");
        let bucket = grouped.get(key);
        if (!bucket) {
          bucket = { meta: { client: row.client, action: row.action, appVersion: row.appVersion, buildId: row.buildId, sourceRevision: row.sourceRevision, sourceState: row.sourceState }, firstAt: row.at, lastAt: row.at, durations: [], liveIds: [] };
          grouped.set(key, bucket);
        }
        if (row.at < bucket.firstAt) bucket.firstAt = row.at;
        if (row.at > bucket.lastAt) bucket.lastAt = row.at;
        bucket.durations.push(row.elapsedMs);
        if (row.live) bucket.liveIds.push(row.receiveId);
      }
      const buckets: QualityLatencyBucket[] = [...grouped.values()].map(item => {
        const sorted = [...item.durations].sort((a, b) => a - b);
        const count = sorted.length;
        return {
          ...item.meta, firstAt: item.firstAt, lastAt: item.lastAt, count,
          p50Ms: sorted[Math.floor((count - 1) * 0.5)]!,
          p90Ms: sorted[Math.floor((count - 1) * 0.9)]!,
          maxMs: sorted[count - 1]!,
          sampleEvidenceIds: [...new Set(item.liveIds)].slice(-5),
        };
      }).sort((a, b) => b.lastAt.localeCompare(a.lastAt) || b.firstAt.localeCompare(a.firstAt)).slice(0, 200);
      return { schemaVersion: 1 as const, backendId: this.backendId, buckets };
    })();
  }
  terminalSendStageStats(): Map<string, Record<string, QualityLatencyStageStats>> {
    return this.db.transaction(() => {
      const rows = this.db.prepare(
        `SELECT body FROM events WHERE json_extract(body,'$.action')='terminal_send' AND json_extract(body,'$.client') IN ('desktop','web','ios') ORDER BY receiveId ASC`,
      ).all() as { body: string }[];
      const ops = new Map<string, { bucketKey: string; requestStarted?: number; responseReceived?: number; confirmed?: number; uiUpdated?: number; failed?: boolean }>();
      for (const row of rows) {
        let ev: QualityEvidence;
        try { ev = JSON.parse(row.body) as QualityEvidence; } catch { continue; }
        const opKey = `${ev.sourceId}|${ev.launchId}|${ev.operationId}`;
        let op = ops.get(opKey);
        if (!op) {
          op = { bucketKey: [ev.client, ev.appVersion, ev.buildId, ev.sourceRevision, ev.sourceState].join("|") };
          ops.set(opKey, op);
        }
        if (ev.stage === "failed" || ev.stage === "rejected" || ev.stage === "unknown") op.failed = true;
        else if (ev.stage === "request_started" && op.requestStarted === undefined) op.requestStarted = ev.elapsedMs;
        else if (ev.stage === "response_received" && op.responseReceived === undefined) op.responseReceived = ev.elapsedMs;
        else if (ev.stage === "confirmed" && op.confirmed === undefined) op.confirmed = ev.elapsedMs;
        else if (ev.stage === "ui_updated" && op.uiUpdated === undefined) op.uiUpdated = ev.elapsedMs;
      }
      const grouped = new Map<string, { requestMs: number[]; uiMs: number[] }>();
      for (const op of ops.values()) {
        if (op.failed || op.confirmed === undefined) continue;
        let acc = grouped.get(op.bucketKey);
        if (!acc) { acc = { requestMs: [], uiMs: [] }; grouped.set(op.bucketKey, acc); }
        const reqEnd = op.responseReceived ?? op.confirmed;
        if (op.requestStarted !== undefined && reqEnd >= op.requestStarted && reqEnd - op.requestStarted <= 120_000) {
          acc.requestMs.push(reqEnd - op.requestStarted);
        }
        if (op.uiUpdated !== undefined && op.uiUpdated >= op.confirmed && op.uiUpdated - op.confirmed <= 120_000) {
          acc.uiMs.push(op.uiUpdated - op.confirmed);
        }
      }
      const summarize = (values: number[]): QualityLatencyStageStats | null => {
        if (!values.length) return null;
        const sorted = [...values].sort((a, b) => a - b);
        const n = sorted.length;
        return { count: n, p50Ms: sorted[Math.floor((n - 1) * 0.5)]!, p90Ms: sorted[Math.floor((n - 1) * 0.9)]!, maxMs: sorted[n - 1]! };
      };
      const result = new Map<string, Record<string, QualityLatencyStageStats>>();
      for (const [key, acc] of grouped) {
        const stages: Record<string, QualityLatencyStageStats> = {};
        const req = summarize(acc.requestMs);
        const ui = summarize(acc.uiMs);
        if (req) stages.requestMs = req;
        if (ui) stages.uiMs = ui;
        if (Object.keys(stages).length) result.set(key, stages);
      }
      return result;
    })();
  }
  latencyWindowComparison(recentSinceIso: string, baselineSinceIso: string) {
    return this.db.transaction(() => {
      const rows = this.db.prepare(
        `SELECT client, action, elapsedMs, at FROM operation_durations WHERE at >= ? ORDER BY elapsedMs ASC`,
      ).all(baselineSinceIso) as { client: "desktop" | "web" | "ios"; action: "terminal_send" | "connection_recover"; elapsedMs: number; at: string }[];
      const grouped = new Map<string, { client: "desktop" | "web" | "ios"; action: "terminal_send" | "connection_recover"; recent: number[]; baseline: number[] }>();
      for (const row of rows) {
        const key = `${row.client}|${row.action}`;
        let item = grouped.get(key);
        if (!item) {
          item = { client: row.client, action: row.action, recent: [], baseline: [] };
          grouped.set(key, item);
        }
        if (row.at >= recentSinceIso) item.recent.push(row.elapsedMs);
        else item.baseline.push(row.elapsedMs);
      }
      const stat = (values: number[]) => {
        if (!values.length) return null;
        const n = values.length;
        return {
          count: n,
          p50Ms: values[Math.floor((n - 1) * 0.5)]!,
          p90Ms: values[Math.floor((n - 1) * 0.9)]!,
          maxMs: values[n - 1]!,
        };
      };
      return [...grouped.values()].map(item => ({
        client: item.client,
        action: item.action,
        recent24h: stat(item.recent),
        priorBaseline: stat(item.baseline),
      }));
    })();
  }
  eventsByIds(ids: number[]) {
    return this.db.transaction(() => {
      const unique = [...new Set(ids.filter(id => Number.isSafeInteger(id) && id > 0))].slice(0, 1000);
      if (!unique.length) return { events: [] as QualityEvidence[], expiredCount: 0 };
      const rows = this.db.prepare("SELECT receiveId,body FROM events WHERE receiveId IN (SELECT value FROM json_each(?)) ORDER BY receiveId DESC").all(JSON.stringify(unique)) as Row[];
      const expiredCount = Math.max(0, unique.length - rows.length);
      const events = rows.slice(0, 50).reverse().map(r => ({ ...JSON.parse(r.body), receiveId: r.receiveId })) as QualityEvidence[];
      return { events, expiredCount };
    })();
  }
  offsets() { return this.state().offsets; }
  commit(request: QualityLedgerCommit) {
    return this.db.transaction(() => {
      const state = this.state(); const ledger = state.ledger;
      const hash = createHash("sha256").update(qualityCanonical(request)).digest("hex");
      const key = `${request.runKey}:${request.commitKey}`;
      const previous = this.db.prepare("SELECT hash,revision FROM commits WHERE key=?").get(key) as { hash: string; revision: number } | undefined;
      if (previous) { if (previous.hash !== hash) throw new QualityError(409, "commit_conflict"); return { revision: previous.revision, replayed: true }; }
      if (ledger.revision !== request.expectedRevision) throw new QualityError(409, "revision_conflict");
      const now = new Date().toISOString();
      if (ledger.lease && ledger.lease.runKey !== request.runKey && ledger.lease.expiresAt > now) throw new QualityError(409, "ledger_busy");
      if (!["acquire", "confirm_close", "mark_fixed"].includes(request.phase) && ledger.lease?.runKey !== request.runKey) throw new QualityError(409, "lease_required");
      if ((request.confirmedIssueIds || request.notReproduced) && request.phase !== "confirm_close") throw new QualityError(400, "invalid_confirmation_phase");
      if ((request.fixedIssueIds || request.fixVersion || request.nextReviewAt) && request.phase !== "mark_fixed") throw new QualityError(400, "invalid_mark_fixed_phase");
      if (request.phase === "confirm_close") {
        if (!request.confirmedIssueIds?.length || !request.summary || request.pending || request.issues || request.readCursor || request.analysisCursor) throw new QualityError(400, "invalid_confirmation");
        if (request.notReproduced && request.confirmedIssueIds.length !== 1) throw new QualityError(400, "single_issue_verification_required");
        for (const id of request.confirmedIssueIds) {
          const issue = ledger.issues.find(item => item.issueId === id);
          if (!issue) throw new QualityError(409, "issue_not_ready_for_confirmation");
          if (request.notReproduced) {
            if (issue.status !== "open" || issue.attribution !== "hypothesis" || issue.fixVersion) throw new QualityError(409, "issue_not_open_hypothesis");
            if (issue.verification.length >= 100) throw new QualityError(409, "issue_verification_full");
            issue.verification.push({ at: now, version: request.notReproduced.version, result: `未复现关闭。${request.notReproduced.result}`, evidenceIds: [] });
            issue.nextReviewAt = null;
          } else if (issue.status !== "awaiting_confirmation" || !issue.fixVersion || !issue.verification.length) {
            throw new QualityError(409, "issue_not_ready_for_confirmation");
          }
          issue.status = "closed";
        }
      } else if (request.phase === "mark_fixed") {
        if (!request.fixedIssueIds?.length || !request.fixVersion || !request.summary || request.pending || request.issues || request.readCursor || request.analysisCursor || request.confirmedIssueIds) {
          throw new QualityError(400, "invalid_mark_fixed");
        }
        const reviewAt = request.nextReviewAt ?? new Date(Date.parse(now) + 86_400_000).toISOString();
        for (const id of request.fixedIssueIds) {
          const issue = ledger.issues.find(item => item.issueId === id);
          if (!issue || issue.status === "closed") throw new QualityError(409, "issue_not_open_for_fix");
          issue.status = "observing";
          issue.fixVersion = request.fixVersion;
          issue.nextReviewAt = reviewAt;
        }
      } else if (request.phase === "acquire") {
        if (request.pending || request.issues || request.readCursor || request.analysisCursor) throw new QualityError(400, "invalid_acquire");
      } else if (request.phase === "recovery") {
        if (ledger.pending.length || request.pending || request.issues || request.analysisCursor || request.readCursor !== this.cursor(state, state.cleanedThrough) || !request.summary) throw new QualityError(400, "invalid_recovery");
        state.gaps.push({ kind: "analysis_cursor_expired", at: now });
        ledger.readCursor = request.readCursor;
      } else if (request.phase === "checkpoint") {
        if (request.issues || request.analysisCursor || ledger.pending.length || !request.readCursor || !request.pending) throw new QualityError(400, "invalid_checkpoint");
        const next = this.parseCursor(state, request.readCursor); const prior = this.parseCursor(state, ledger.readCursor ?? undefined);
        if (next.after < prior.after) throw new QualityError(409, "watermark_regression");
        const expected = this.db.prepare("SELECT receiveId,body FROM events WHERE receiveId>? AND receiveId<=? ORDER BY receiveId").all(prior.after, next.after) as Row[];
        const actual = expected.map(r => ({ ...JSON.parse(r.body), receiveId: r.receiveId }));
        if (qualityCanonical(actual) !== qualityCanonical(request.pending)) throw new QualityError(409, "checkpoint_mismatch");
        ledger.pending = request.pending; ledger.readCursor = request.readCursor;
      } else if (request.phase === "analysis") {
        if (!request.pending || request.readCursor || request.analysisCursor && request.analysisCursor !== ledger.readCursor) throw new QualityError(400, "invalid_analysis");
        if (request.pending.length && request.analysisCursor) throw new QualityError(400, "pending_analysis_watermark");
        for (const event of request.pending) if (!ledger.pending.some(e => qualityCanonical(e) === qualityCanonical(event))) throw new QualityError(409, "pending_mismatch");
        for (const issue of request.issues ?? []) {
          if (issue.status === "closed") throw new QualityError(400, "user_confirmation_required");
          const old = ledger.issues.find(i => i.issueId === issue.issueId);
          if (old && (old.firstAt !== issue.firstAt || old.evidenceIds.some(id => !issue.evidenceIds.includes(id)))) throw new QualityError(409, "issue_history_missing");
          if (old && old.groupKey !== issue.groupKey || ledger.issues.some(i => i.groupKey === issue.groupKey && i.issueId !== issue.issueId)) throw new QualityError(409, "issue_identity_conflict");
          // Existing references remain historical facts after closed-issue retention. Only newly
          // added references require a live body; otherwise a legitimate recurrence cannot reopen.
          const historical = new Set(old?.evidenceIds ?? []);
          for (const id of issue.evidenceIds) if (!historical.has(id) && !this.db.prepare("SELECT 1 FROM events WHERE receiveId=?").get(id)) throw new QualityError(409, "evidence_expired");
          ledger.issues = [...ledger.issues.filter(i => i.issueId !== issue.issueId), issue];
        }
        ledger.pending = request.pending;
        if (request.analysisCursor) ledger.analysisCursor = request.analysisCursor;
      } else if (request.pending || request.issues || request.readCursor || request.analysisCursor) throw new QualityError(400, "invalid_release");
      ledger.lease = request.phase === "release" || request.phase === "confirm_close" || request.phase === "mark_fixed" ? null : { runKey: request.runKey, expiresAt: new Date(Date.now() + 3600_000).toISOString() };
      if (request.summary) ledger.reports = [...ledger.reports, { runKey: request.runKey, at: now, summary: request.summary }].slice(-90);
      ledger.revision++;
      const commitBytes = Buffer.byteLength(key) + hash.length + now.length + 8;
      if (!this.prune(state, commitBytes)) throw new QualityError(503, "storage_full");
      this.save(state); this.db.prepare("INSERT INTO commits VALUES(?,?,?,?)").run(key, hash, ledger.revision, now);
      return { revision: ledger.revision, replayed: false };
    })();
  }
  close() { this.db.close(); }
}
function parseFingerprintKey(key: string): { sourceId: string; streamId: string; seq: number } | null {
  const lastColon = key.lastIndexOf(":");
  if (lastColon <= 0) return null;
  const prevColon = key.lastIndexOf(":", lastColon - 1);
  if (prevColon <= 0) return null;
  const seqRaw = key.slice(lastColon + 1);
  if (!/^\d+$/.test(seqRaw)) return null;
  const seq = Number(seqRaw);
  if (!Number.isSafeInteger(seq)) return null;
  return {
    sourceId: key.slice(0, prevColon),
    streamId: key.slice(prevColon + 1, lastColon),
    seq,
  };
}
function mergeRanges(ranges: QualityRange[]): QualityRange[] {
  const merged: QualityRange[] = [];
  for (const item of [...ranges].sort((a, b) => a.from - b.from)) {
    const last = merged.at(-1);
    if (last && item.from <= last.through + 1 && item.reason === last.reason) last.through = Math.max(last.through, item.through);
    else merged.push({ ...item });
  }
  return merged;
}
