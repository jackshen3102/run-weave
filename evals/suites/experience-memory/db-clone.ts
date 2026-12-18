import { chmodSync, copyFileSync, existsSync, linkSync, mkdtempSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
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
  clonedQueueDbPath: string | null;
  isLiveStore: boolean;
  recordCount: number;
  activeCount: number;
  queueJobCount: number;
  prodMetaBefore: ProdDbSnapshotMeta;
  queueProdMetaBefore: ProdDbSnapshotMeta | null;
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

function readQueueDbFingerprint(dbPath: string): {
  fingerprint: string;
  jobCount: number;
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
        `SELECT bucket, COUNT(*) AS cnt, COALESCE(MAX(rowid), 0) AS maxRowId
         FROM documents
         WHERE bucket IN ('jobs', 'learning-checkpoints')
         GROUP BY bucket
         ORDER BY bucket`,
      )
      .all() as Array<{ bucket: string; cnt: number; maxRowId: number }>;
    const fingerprint = rows
      .map((row) => `${row.bucket}:${row.cnt}:${row.maxRowId}`)
      .join("|");
    const jobsRow = rows.find((r) => r.bucket === "jobs");
    return { fingerprint, jobCount: jobsRow?.cnt ?? 0 };
  } finally {
    db.close();
  }
}

async function cloneSqliteFile(
  prodPath: string,
  destPath: string,
): Promise<void> {
  const Driver = require(
    process.env.RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR ?? "better-sqlite3",
  ) as typeof Database;
  const sourceDb = new Driver(prodPath, {
    readonly: true,
    fileMustExist: true,
    timeout: 5000,
    nativeBinding: process.env.RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING,
  });
  try {
    await sourceDb.backup(destPath);
  } catch {
    copyFileSync(prodPath, destPath);
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${prodPath}${suffix}`;
      if (existsSync(sidecar)) {
        copyFileSync(sidecar, `${destPath}${suffix}`);
      }
    }
  } finally {
    sourceDb.close();
  }
  chmodSync(destPath, 0o600);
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
  options?: {
    liveExperienceStore?: boolean;
    includeQueueStore?: boolean;
    label?: string;
  },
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

  const prodQueueDbPath = path.join(
    storage.home,
    storage.namespace,
    "_queue",
    "store.sqlite",
  );
  const hasProdQueueDb =
    options?.includeQueueStore === true && existsSync(prodQueueDbPath);
  let queueProdMetaBefore: ProdDbSnapshotMeta | null = null;
  let prodQueueJobCount = 0;
  if (hasProdQueueDb) {
    const qStat = statSync(prodQueueDbPath);
    const qMeta = readQueueDbFingerprint(prodQueueDbPath);
    prodQueueJobCount = qMeta.jobCount;
    queueProdMetaBefore = {
      prodDbPath: prodQueueDbPath,
      sizeBytes: qStat.size,
      mtimeMs: qStat.mtimeMs,
      knowledgeFingerprint: qMeta.fingerprint,
    };
  }

  if (options?.liveExperienceStore === true) {
    return {
      storage,
      repositoryId,
      clonedHomeDir: null,
      clonedDbPath: prodDbPath,
      clonedQueueDbPath: hasProdQueueDb ? prodQueueDbPath : null,
      isLiveStore: true,
      recordCount: metaBefore.recordCount,
      activeCount: metaBefore.activeCount,
      queueJobCount: prodQueueJobCount,
      prodMetaBefore,
      queueProdMetaBefore,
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

  await cloneSqliteFile(prodDbPath, clonedDbPath);

  // Stage any local cached ONNX embedding model assets read-only into the disposable clone
  // so offline/replay evals reuse verified local model binaries without redundant downloads.
  const prodModelsDir = path.join(storage.home, "_models", "bge-small-zh-v1.5-q8");
  if (existsSync(prodModelsDir)) {
    const clonedModelsDir = path.join(clonedHomeDir, "_models", "bge-small-zh-v1.5-q8");
    mkdirSync(clonedModelsDir, { recursive: true, mode: 0o700 });
    for (const fileName of readdirSync(prodModelsDir)) {
      if (fileName.includes(".part.")) continue;
      const srcFile = path.join(prodModelsDir, fileName);
      const dstFile = path.join(clonedModelsDir, fileName);
      if (!statSync(srcFile).isFile()) continue;
      try {
        linkSync(srcFile, dstFile);
      } catch {
        copyFileSync(srcFile, dstFile);
        chmodSync(dstFile, 0o600);
      }
    }
  }

  // Ensure FTS index and current partial-index schema exist in the writable clone.
  const cloneCount = withExperienceStore(targetDir, (store) => {
    store.ensureFtsTable();
    return store.countBucket("records");
  });

  let clonedQueueDbPath: string | null = null;
  let queueJobCount = 0;
  if (hasProdQueueDb) {
    const targetQueueDir = path.join(clonedHomeDir, storage.namespace, "_queue");
    mkdirSync(targetQueueDir, { recursive: true, mode: 0o700 });
    clonedQueueDbPath = path.join(targetQueueDir, "store.sqlite");
    await cloneSqliteFile(prodQueueDbPath, clonedQueueDbPath);
    queueJobCount = withExperienceStore(targetQueueDir, (store) =>
      store.countBucket("jobs"),
    );
  }

  // Also check prodDbDir existence just for diagnostics (never written).
  void prodDbDir;

  return {
    storage: { home: clonedHomeDir, namespace: storage.namespace },
    repositoryId,
    clonedHomeDir,
    clonedDbPath,
    clonedQueueDbPath,
    isLiveStore: false,
    recordCount: cloneCount,
    activeCount: metaBefore.activeCount,
    queueJobCount,
    prodMetaBefore,
    queueProdMetaBefore,
    verifyProdUntouched: () => {
      try {
        const afterMeta = readDbKnowledgeFingerprint(prodDbPath);
        if (afterMeta.fingerprint !== prodMetaBefore.knowledgeFingerprint) {
          return {
            untouched: false,
            detail: `prod_knowledge_fingerprint_changed:before=${prodMetaBefore.knowledgeFingerprint},after=${afterMeta.fingerprint}`,
          };
        }
        if (queueProdMetaBefore) {
          const afterQueue = readQueueDbFingerprint(prodQueueDbPath);
          if (afterQueue.fingerprint !== queueProdMetaBefore.knowledgeFingerprint) {
            return {
              untouched: false,
              detail: `prod_queue_fingerprint_changed:before=${queueProdMetaBefore.knowledgeFingerprint},after=${afterQueue.fingerprint}`,
            };
          }
        }
        return {
          untouched: true,
          detail: `prod_db_untouched(records=${afterMeta.recordCount}${queueProdMetaBefore ? `,queueJobs=${prodQueueJobCount}` : ""},fingerprint_unchanged)`,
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
