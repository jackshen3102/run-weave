import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  chmodSync,
} from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";

const require = createRequire(import.meta.url);
export const manifest =
  require("../../evals/core/manifest.ts") as typeof import("../../evals/core/manifest.ts");
export const liveHarness =
  require("../../evals/core/live-harness.ts") as typeof import("../../evals/core/live-harness.ts");
export const { EVAL_SUITES } =
  require("../../evals/core/types.ts") as typeof import("../../evals/core/types.ts");
export const stateHome = () => path.join(homedir(), ".runweave");
export const incidentPath = (root: string) => path.join(root, "harness-evolution", "incidents.sqlite");

export function assertPrivateDestination(file: string) {
  // Check resolved ancestors before mkdir/chmod, including symlinks and other Git checkouts.
  manifest.assertPathOutsideRepoForPrivateData(file);
  let ancestor = path.resolve(file);
  while (!existsSync(ancestor)) ancestor = path.dirname(ancestor);
  manifest.assertPathOutsideRepoForPrivateData(realpathSync(ancestor));
  for (let dir = realpathSync(ancestor); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, ".git"))) throw new Error("Private data destination is inside Git");
    if (dir === path.dirname(dir)) break;
  }
}
export function openIncidentDb(root: string) {
  const file = incidentPath(root);
  assertPrivateDestination(file);
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("Invalid incident directory");
  chmodSync(dir, 0o700);
  if (existsSync(file) && (!lstatSync(file).isFile() || lstatSync(file).nlink !== 1))
    throw new Error("Invalid incident database path");
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      db.exec(`CREATE TABLE observations (
        id TEXT PRIMARY KEY, targetKey TEXT NOT NULL, suite TEXT NOT NULL, failureClass TEXT NOT NULL,
        codeOrRule TEXT, fingerprint TEXT, at TEXT NOT NULL, healthy INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX observations_fp ON observations(fingerprint, at);
      CREATE INDEX observations_target ON observations(targetKey, at);
      CREATE TABLE incidents (
        failureFingerprint TEXT PRIMARY KEY, suite TEXT NOT NULL, failureClass TEXT NOT NULL, codeOrRule TEXT NOT NULL,
        targetKey TEXT NOT NULL, status TEXT NOT NULL, occurrences INTEGER NOT NULL, firstSeenAt TEXT NOT NULL,
        lastSeenAt TEXT NOT NULL, updatedAt TEXT NOT NULL, caseId TEXT, beforeRunId TEXT, prUrl TEXT
      ) WITHOUT ROWID;
      PRAGMA user_version=1`);
    } else if (version !== 1) throw new Error("Unsupported incidents schema");
    db.exec("COMMIT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
