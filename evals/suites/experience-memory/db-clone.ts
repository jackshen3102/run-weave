import { chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type Database from "better-sqlite3";
import { resolveRepositoryIdentity } from "../../../backend/src/repository/identity";
import {
  resolveExperienceStorage,
  withExperienceStore,
  type ExperienceStorage,
} from "../../../backend/src/experience/storage";
import type { ExperienceRecord } from "../../../packages/shared/src/experience";

const require = createRequire(import.meta.url);

export interface ProdDbSnapshotMeta {
  prodDbPath: string;
  sizeBytes: number;
  mtimeMs: number;
  knowledgeFingerprint: string;
}

export interface ClonedExperienceStoreHandle {
  storage: ExperienceStorage;
  repositoryId: string;
  clonedHomeDir: string | null;
  clonedDbPath: string;
  isLiveStore: boolean;
  recordCount: number;
  activeCount: number;
  prodMetaBefore: ProdDbSnapshotMeta;
  verifyProdUntouched(): { untouched: boolean; detail: string };
  cleanup(): void;
}

function readDbKnowledgeFingerprint(dbPath: string): {
  fingerprint: string;
  recordCount: number;
  activeCount: number;
} {
  const Driver = require(
    process.env.RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR ?? "better-sqlite3",
  ) as typeof Database;
  const db = new Driver(dbPath, {
    readonly: true,
    fileMustExist: true,
    timeout: 5000,
    nativeBinding: process.env.RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING,
  });
  try {
    const rows = db
      .prepare(
        `SELECT bucket, COUNT(*) AS cnt, COALESCE(MAX(rowid), 0) AS maxRowId, COALESCE(SUM(length(value)), 0) AS totalLen
         FROM documents
         WHERE bucket IN ('records', 'revisions', 'feedback')
         GROUP BY bucket
         ORDER BY bucket`,
      )
      .all() as Array<{
      bucket: string;
      cnt: number;
      maxRowId: number;
      totalLen: number;
    }>;
    const fingerprint = rows
      .map((row) => `${row.bucket}:${row.cnt}:${row.maxRowId}:${row.totalLen}`)
      .join("|");
    const countRow = db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN json_extract(value, '$.state') = 'active' THEN 1 ELSE 0 END) AS active
         FROM documents
         WHERE bucket = 'records'`,
      )
      .get() as { total: number; active: number | null };
    return {
      fingerprint,
      recordCount: countRow.total ?? 0,
      activeCount: countRow.active ?? 0,
    };
  } finally {
    db.close();
  }
}

export async function resolveProdExperienceDbPath(repoRoot: string): Promise<{
  storage: ExperienceStorage;
  repositoryId: string;
  prodDbDir: string;
  prodDbPath: string;
}> {
  const identity = await resolveRepositoryIdentity(repoRoot);
  let baseHome = path.join(os.homedir(), ".runweave", "experience");
  let namespace = "production";
  try {
    const resolved = resolveExperienceStorage();
    if (resolved.home) baseHome = resolved.home;
    if (resolved.namespace) namespace = resolved.namespace;
  } catch {
    // Fallback to default ~/.runweave/experience/production when config-node isn't initialized.
  }
  const prodDbDir = path.join(baseHome, "production", identity.repositoryId);
  const candidatePath = path.join(prodDbDir, "store.sqlite");
  if (existsSync(candidatePath)) {
    return {
      storage: { home: baseHome, namespace: "production" },
      repositoryId: identity.repositoryId,
      prodDbDir,
      prodDbPath: candidatePath,
    };
  }
  const fallbackDir = path.join(baseHome, namespace, identity.repositoryId);
  const fallbackPath = path.join(fallbackDir, "store.sqlite");
  return {
    storage: { home: baseHome, namespace },
    repositoryId: identity.repositoryId,
    prodDbDir: fallbackDir,
    prodDbPath: fallbackPath,
  };
}

/**
 * Clone a full writable copy of the real local production experience DB,
 * preserving all real records, revisions, feedback, lookups, and noise distribution.
 * Never pollutes production DB unless `liveExperienceStore === true` is explicitly passed.
 */
export async function prepareExperienceStoreClone(
  repoRoot: string,
  options?: { liveExperienceStore?: boolean; label?: string },
): Promise<ClonedExperienceStoreHandle> {
  const { storage, repositoryId, prodDbDir, prodDbPath } =
    await resolveProdExperienceDbPath(repoRoot);
  if (!existsSync(prodDbPath)) {
    throw new Error(`production_experience_db_not_found:${prodDbPath}`);
  }

  const statBefore = statSync(prodDbPath);
  const metaBefore = readDbKnowledgeFingerprint(prodDbPath);
  const prodMetaBefore: ProdDbSnapshotMeta = {
    prodDbPath,
    sizeBytes: statBefore.size,
    mtimeMs: statBefore.mtimeMs,
    knowledgeFingerprint: metaBefore.fingerprint,
  };

  if (options?.liveExperienceStore === true) {
    return {
      storage,
      repositoryId,
      clonedHomeDir: null,
      clonedDbPath: prodDbPath,
      isLiveStore: true,
      recordCount: metaBefore.recordCount,
      activeCount: metaBefore.activeCount,
      prodMetaBefore,
      verifyProdUntouched: () => ({
        untouched: true,
        detail: "live_experience_store_explicitly_enabled",
      }),
      cleanup: () => {
        // Live store is never deleted.
      },
    };
  }

  const prefix = `rw-eval-exp-${(options?.label ?? "clone").replace(/[^a-z0-9_-]/giu, "").slice(0, 24)}-`;
  const clonedHomeDir = mkdtempSync(path.join(os.tmpdir(), prefix));
  chmodSync(clonedHomeDir, 0o700);
  const targetDir = path.join(clonedHomeDir, storage.namespace, repositoryId);
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const clonedDbPath = path.join(targetDir, "store.sqlite");

  // Copy via SQLite VACUUM INTO or better-sqlite3 backup for crash-safe consistent snapshot.
  const Driver = require(
    process.env.RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR ?? "better-sqlite3",
  ) as typeof Database;
  const sourceDb = new Driver(prodDbPath, {
    readonly: true,
    fileMustExist: true,
    timeout: 5000,
    nativeBinding: process.env.RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING,
  });
  try {
    await sourceDb.backup(clonedDbPath);
  } catch {
    copyFileSync(prodDbPath, clonedDbPath);
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${prodDbPath}${suffix}`;
      if (existsSync(sidecar)) {
        copyFileSync(sidecar, `${clonedDbPath}${suffix}`);
      }
    }
  } finally {
    sourceDb.close();
  }
  chmodSync(clonedDbPath, 0o600);

  // Ensure FTS index exists and is synced in the writable clone.
  const cloneCount = withExperienceStore(targetDir, (store) => {
    store.ensureFtsTable();
    return store.list<ExperienceRecord>("records").length;
  });

  // Also check prodDbDir existence just for diagnostics (never written).
  void prodDbDir;

  return {
    storage: { home: clonedHomeDir, namespace: storage.namespace },
    repositoryId,
    clonedHomeDir,
    clonedDbPath,
    isLiveStore: false,
    recordCount: cloneCount,
    activeCount: metaBefore.activeCount,
    prodMetaBefore,
    verifyProdUntouched: () => {
      try {
        const afterMeta = readDbKnowledgeFingerprint(prodDbPath);
        if (afterMeta.fingerprint !== prodMetaBefore.knowledgeFingerprint) {
          return {
            untouched: false,
            detail: `prod_knowledge_fingerprint_changed:before=${prodMetaBefore.knowledgeFingerprint},after=${afterMeta.fingerprint}`,
          };
        }
        return {
          untouched: true,
          detail: `prod_db_untouched(records=${afterMeta.recordCount},fingerprint_unchanged)`,
        };
      } catch (err) {
        return {
          untouched: false,
          detail: `prod_db_verify_error:${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
    cleanup: () => {
      try {
        rmSync(clonedHomeDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    },
  };
}
