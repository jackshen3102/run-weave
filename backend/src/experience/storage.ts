import { configuration, configurationPath } from "@runweave/config-node";
import { chmodSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type Database from "better-sqlite3";

const require = createRequire(import.meta.url);

export interface ExperienceStorage {
  home: string;
  namespace: string;
}

export function resolveExperienceStorage(): ExperienceStorage {
  const { kind, instanceId } = configuration().context;
  return { home: configurationPath("storage.experienceDirectory", "experience"), namespace: kind === "stable" ? "production" : instanceId };
}

type Bucket =
  | "records"
  | "revisions"
  | "lookups"
  | "feedback"
  | "candidates"
  | "jobs"
  | "maintenance-reviews"
  | "maintenance-review-heads"
  | "learning-checkpoints"
  | "sleep-watermarks";

/** Only short synchronous transactions hold SQLite locks; evidence I/O happens outside. */
export function withExperienceStore<T>(
  directory: string,
  operation: (store: ExperienceStore) => T,
  readOnly = false,
): T {
  const store = openExperienceStore(directory, readOnly);
  try {
    return operation(store);
  } finally {
    store.close();
  }
}

/** A runtime owner may reuse the connection, but must close it when stopped. */
export function openExperienceStore(directory: string, readOnly = false): ExperienceStore {
  if (!readOnly) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, "store.sqlite");
  // Packaged Backend lives in app.asar; native modules are staged outside it.
  const Driver = require(
    process.env.RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR ?? "better-sqlite3",
  ) as typeof Database;
  const database = new Driver(file, {
    timeout: 5000,
    readonly: readOnly,
    fileMustExist: readOnly,
    nativeBinding: process.env.RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING,
  });
  try {
    if (!readOnly) {
    chmodSync(file, 0o600);
    database.pragma("journal_mode = WAL");
    database.pragma("synchronous = NORMAL");
    database.exec(`CREATE TABLE IF NOT EXISTS documents (
      bucket TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY (bucket, id)
    )`);
    // Existing stores gain the index on first open; idle polls need not parse checkpoint bodies.
    database.exec(`CREATE INDEX IF NOT EXISTS experience_checkpoint_expiry_idx
      ON documents(bucket, json_extract(value, '$.expiresAt'))
      WHERE bucket = 'learning-checkpoints'`);
    // Partial index for active jobs so 5s idle polls never scan historical completed/skipped/failed rows.
    database.exec(`CREATE INDEX IF NOT EXISTS experience_active_jobs_idx
      ON documents(bucket, json_extract(value, '$.status'), json_extract(value, '$.updatedAt'))
      WHERE bucket = 'jobs' AND json_extract(value, '$.status') IN ('queued', 'running')`);
    // Partial indexes so repository job listing and sourceDigest dedupe avoid scanning historical job payloads.
    database.exec(`CREATE INDEX IF NOT EXISTS experience_jobs_repo_idx
      ON documents(bucket, json_extract(value, '$.repositoryId'), id)
      WHERE bucket = 'jobs'`);
    database.exec(`CREATE INDEX IF NOT EXISTS experience_jobs_repo_digest_idx
      ON documents(bucket, json_extract(value, '$.repositoryId'), json_extract(value, '$.sourceDigest'))
      WHERE bucket = 'jobs' AND json_extract(value, '$.status') IN ('completed', 'skipped')`);
    }
    return new ExperienceStore(database, readOnly);
  } catch (error) {
    database.close();
    throw error;
  }
}

export class ExperienceStore {
  constructor(
    private readonly database: Database.Database,
    readonly readOnly = false,
  ) {}

  close(): void {
    if (this.database.open) this.database.close();
  }

  ensureFtsTable(): boolean {
    const cols = this.database
      .prepare("PRAGMA table_info(experience_fts)")
      .all() as Array<{ name: string }>;
    const hasRevisionCol = cols.some((col) => col.name === "revision");
    if (this.readOnly) {
      return hasRevisionCol;
    }
    if (cols.length > 0 && !hasRevisionCol) {
      this.database.exec("DROP TABLE IF EXISTS experience_fts");
    }
    this.database.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS experience_fts USING fts5(
      id UNINDEXED,
      revision UNINDEXED,
      title_tok,
      triggers_tok,
      body_tok,
      paths_tok,
      tokenize = 'unicode61'
    )`);
    return true;
  }

  listFtsRevisions(): Map<string, string> {
    if (!this.ensureFtsTable()) return new Map();
    const rows = this.database
      .prepare("SELECT id, revision FROM experience_fts")
      .all() as Array<{ id: string; revision: string }>;
    return new Map(rows.map((row) => [row.id, row.revision]));
  }

  deleteFtsRow(id: string): void {
    if (this.readOnly || !this.ensureFtsTable()) return;
    this.database.prepare("DELETE FROM experience_fts WHERE id = ?").run(id);
  }

  upsertFtsRow(row: {
    id: string;
    revision: string;
    titleTok: string;
    triggersTok: string;
    bodyTok: string;
    pathsTok: string;
  }): void {
    if (this.readOnly || !this.ensureFtsTable()) return;
    this.database
      .prepare("DELETE FROM experience_fts WHERE id = ?")
      .run(row.id);
    this.database
      .prepare(
        "INSERT INTO experience_fts (id, revision, title_tok, triggers_tok, body_tok, paths_tok) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        row.id,
        row.revision,
        row.titleTok,
        row.triggersTok,
        row.bodyTok,
        row.pathsTok,
      );
  }

  queryFts(
    matchExpr: string,
    limit = 24,
  ): Array<{ id: string; bm25Score: number }> {
    if (!matchExpr.trim() || !this.ensureFtsTable()) return [];
    const rows = this.database
      .prepare(
        `SELECT id, bm25(experience_fts, 0.0, 0.0, 4.5, 5.5, 1.2, 3.5) AS bm25Score
         FROM experience_fts
         WHERE experience_fts MATCH ?
         ORDER BY bm25Score ASC
         LIMIT ?`,
      )
      .all(matchExpr, limit) as Array<{ id: string; bm25Score: number }>;
    return rows;
  }

  get<T>(bucket: Bucket, id: string): T | undefined {
    const row = this.database
      .prepare("SELECT value FROM documents WHERE bucket = ? AND id = ?")
      .get(bucket, id) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  list<T>(bucket: Bucket): T[] {
    const rows = this.database
      .prepare("SELECT value FROM documents WHERE bucket = ? ORDER BY id")
      .all(bucket) as Array<{ value: string }>;
    return rows.map((row) => JSON.parse(row.value) as T);
  }

  listActiveJobs<T>(): T[] {
    const rows = this.database
      .prepare(
        `SELECT value FROM documents
         WHERE bucket = 'jobs' AND json_extract(value, '$.status') IN ('queued', 'running')
         ORDER BY json_extract(value, '$.updatedAt') ASC, id ASC`,
      )
      .all() as Array<{ value: string }>;
    return rows.map((row) => JSON.parse(row.value) as T);
  }

  listJobsByRepository<T>(repositoryId: string): T[] {
    const rows = this.database
      .prepare(
        `SELECT value FROM documents
         WHERE bucket = 'jobs' AND json_extract(value, '$.repositoryId') = ?
         ORDER BY id`,
      )
      .all(repositoryId) as Array<{ value: string }>;
    return rows.map((row) => JSON.parse(row.value) as T);
  }

  hasDuplicateSourceDigest(
    repositoryId: string,
    sourceDigest: string,
    excludeJobId: string,
  ): boolean {
    return Boolean(
      this.database
        .prepare(
          `SELECT 1 FROM documents
           WHERE bucket = 'jobs'
             AND json_extract(value, '$.repositoryId') = ?
             AND json_extract(value, '$.sourceDigest') = ?
             AND json_extract(value, '$.status') IN ('completed', 'skipped')
             AND id != ?
           LIMIT 1`,
        )
        .get(repositoryId, sourceDigest, excludeJobId),
    );
  }

  /** Fast index-only SQLite fingerprint of mutable knowledge state (excludes lookups & watermarks). */
  knowledgeFingerprint(): string {
    const rows = this.database
      .prepare(
        `SELECT bucket, COUNT(*) AS cnt, COALESCE(MAX(rowid), 0) AS maxRowId, COALESCE(SUM(rowid), 0) AS sumRowId
         FROM documents
         WHERE bucket IN ('records', 'revisions', 'feedback')
         GROUP BY bucket
         ORDER BY bucket`,
      )
      .all() as Array<{
      bucket: string;
      cnt: number;
      maxRowId: number;
      sumRowId: number;
    }>;
    return rows
      .map((row) => `${row.bucket}:${row.cnt}:${row.maxRowId}:${row.sumRowId}`)
      .join("|");
  }

  /** Counts revision entries per record ID without deserializing archived evidence payloads. */
  countRevisionsByRecordId(): Map<string, number> {
    const rows = this.database
      .prepare(
        `SELECT json_extract(value, '$.id') AS recordId, COUNT(*) AS cnt
         FROM documents
         WHERE bucket = 'revisions'
         GROUP BY recordId`,
      )
      .all() as Array<{ recordId: string | null; cnt: number }>;
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (typeof row.recordId === "string" && row.recordId) {
        counts.set(row.recordId, row.cnt);
      }
    }
    return counts;
  }

  page<T>(bucket: Bucket, after: string, limit: number, repositoryId?: string): Array<{ id: string; value: T }> {
    const rows = this.database.prepare(
      `SELECT id, value FROM documents WHERE bucket = ? AND id > ?
       ${repositoryId ? "AND json_extract(value, '$.repositoryId') = ?" : ""}
       ORDER BY id LIMIT ?`,
    ).all(bucket, after, ...(repositoryId ? [repositoryId] : []), limit) as Array<{ id: string; value: string }>;
    return rows.map(row => ({ id: row.id, value: JSON.parse(row.value) as T }));
  }

  put(bucket: Bucket, id: string, value: unknown): void {
    this.database
      .prepare(
        "INSERT OR REPLACE INTO documents (bucket, id, value) VALUES (?, ?, ?)",
      )
      .run(bucket, id, JSON.stringify(value));
  }

  deleteCheckpointPrefix(prefix: string): void {
    if (!prefix) return;
    const lastCode = prefix.charCodeAt(prefix.length - 1);
    if (lastCode < 0xffff) {
      const upper = prefix.slice(0, -1) + String.fromCharCode(lastCode + 1);
      this.database
        .prepare("DELETE FROM documents WHERE bucket = ? AND id >= ? AND id < ?")
        .run("learning-checkpoints", prefix, upper);
      return;
    }
    this.database
      .prepare("DELETE FROM documents WHERE bucket = ? AND substr(id, 1, ?) = ?")
      .run("learning-checkpoints", prefix.length, prefix);
  }

  hasExpiredCheckpoints(nowMs = Date.now()): boolean {
    return Boolean(
      this.database
        .prepare(
          "SELECT 1 FROM documents WHERE bucket = 'learning-checkpoints' AND json_extract(value, '$.expiresAt') <= ? LIMIT 1",
        )
        .get(nowMs),
    );
  }

  expireCheckpoints(): void {
    this.database
      .prepare("DELETE FROM documents WHERE bucket = ? AND json_extract(value, '$.expiresAt') <= ?")
      .run("learning-checkpoints", Date.now());
  }

  transaction<T>(operation: () => T): T {
    return this.database.transaction(operation).immediate();
  }
}
