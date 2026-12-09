import type { DatabaseSync } from "node:sqlite";

const leaseName = "harness-self-evolve-v1";
export function transaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
export function prepareCycleStore(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS cycleLease (leaseName TEXT PRIMARY KEY, ownerPid INTEGER NOT NULL,
      fencingToken INTEGER NOT NULL, acquiredAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS incidentProgress (fingerprint TEXT PRIMARY KEY REFERENCES incidents(failureFingerprint),
      attempts INTEGER NOT NULL DEFAULT 0, mergeCommitSha TEXT, observedRevision TEXT, observedAt TEXT,
      phase TEXT, baseCommit TEXT, candidateCommit TEXT, reviewRequest TEXT, reviewId TEXT, reviewFingerprint TEXT);
    CREATE TABLE IF NOT EXISTS repairResources(fingerprint TEXT PRIMARY KEY,archiveNonce TEXT,reviewRequest TEXT,sourceTerminal TEXT);`);
}
function alive(pid: number) {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}
export function acquireLease(db: DatabaseSync, ttlMs = 300_000) {
  prepareCycleStore(db);
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error("Invalid lease duration");
  const token = transaction(db, () => {
    const now = Date.now();
    const row = db.prepare("SELECT * FROM cycleLease WHERE leaseName=?").get(leaseName);
    if (row && Number(row.expiresAt) > now && alive(Number(row.ownerPid))) return null;
    const next = Number(row?.fencingToken ?? 0) + 1;
    db.prepare("INSERT OR REPLACE INTO cycleLease VALUES(?,?,?,?,?)").run(
      leaseName,
      process.pid,
      next,
      now,
      now + ttlMs,
    );
    return next;
  });
  if (token === null) return null;
  const check = () => {
    if (
      !db
        .prepare(
          "UPDATE cycleLease SET expiresAt=? WHERE leaseName=? AND ownerPid=? AND fencingToken=? AND expiresAt>?",
        )
        .run(Date.now() + ttlMs, leaseName, process.pid, token, Date.now()).changes
    )
      throw new Error("Lease ownership lost");
  };
  const timer = setInterval(
    () => {
      try {
        check();
      } catch {
        clearInterval(timer);
      }
    },
    Math.max(1, Math.floor(ttlMs / 3)),
  ).unref();
  return {
    leaseName,
    fencingToken: token,
    check,
    release: () => {
      clearInterval(timer);
      db.prepare("UPDATE cycleLease SET expiresAt=0,ownerPid=0 WHERE leaseName=? AND fencingToken=?").run(
        leaseName,
        token,
      );
    },
  };
}
export type Lease = NonNullable<ReturnType<typeof acquireLease>>;
