import { DatabaseSync } from "node:sqlite";
import { classify, failureFingerprint, transitionIncident, type EvolutionIncident } from "./incidents.mts";
import { command, fullSha, isAncestor } from "./commands.mts";
import { transaction, type Lease } from "./lease.mts";

export const stableHealth = "http://127.0.0.1:5001/health";
export function healthUrl(value: string, isolated = false) {
  const u = new URL(value);
  if (
    u.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !["/", "/health"].includes(u.pathname) ||
    (isolated && (!u.port || u.port === "5001"))
  )
    throw new Error("Invalid isolated or local health URL");
  u.pathname = "/health";
  return u;
}
export async function readHealth(url: URL) {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error("Backend health unavailable");
  const h = await res.json();
  if (
    h.status !== "ok" ||
    h.service !== "runweave-backend" ||
    !fullSha(h.sourceRevision) ||
    !h.environment?.kind ||
    typeof h.environment.instanceId !== "string" ||
    !h.environment.instanceId
  )
    throw new Error("Invalid Backend health identity");
  return {
    sourceRevision: String(h.sourceRevision),
    sourceDirty: typeof h.sourceDirty === "boolean" ? h.sourceDirty : null,
    kind: String(h.environment.kind),
    instance: String(h.environment.instanceId),
    configRoot: typeof h.environment.configRoot === "string" ? h.environment.configRoot : null,
  };
}
export async function syncPrStates(db: DatabaseSync, repo: string, lease: Lease) {
  const summary = { checked: 0, merged: 0, dismissed: 0, reconciled: 0 };
  // A remote create can succeed before the local receipt is persisted. Reconcile before
  // applying WIP limits, including when a human has already closed or merged the PR.
  const pending = db
    .prepare(
      "SELECT i.*,p.candidateCommit FROM incidents i JOIN incidentProgress p ON p.fingerprint=i.failureFingerprint WHERE i.status='fix_in_progress' AND p.phase='publishing'",
    )
    .all() as unknown as (EvolutionIncident & { candidateCommit: string })[];
  for (const row of pending) {
    const branch = "auto-evolve/" + row.suite + "/" + row.failureFingerprint.slice(0, 24);
    const owner = JSON.parse(await command(repo, "gh", ["repo", "view", "--json", "owner"])).owner.login;
    const results = JSON.parse(
      await command(repo, "gh", [
        "pr",
        "list",
        "--state",
        "all",
        "--head",
        branch,
        "--base",
        "main",
        "--json",
        "url,headRefOid,headRepositoryOwner",
        "--limit",
        "100",
      ]),
    );
    const existing = results.find(
      (p: { headRefOid: string; headRepositoryOwner?: { login?: string } }) =>
        p.headRefOid === row.candidateCommit && p.headRepositoryOwner?.login === owner,
    );
    if (existing) {
      lease.check();
      transitionIncident(db, row.failureFingerprint, "fix_in_progress", "pr_open", { prUrl: existing.url });
      summary.reconciled++;
    }
  }
  const rows = db
    .prepare("SELECT * FROM incidents WHERE status='pr_open'")
    .all() as unknown as EvolutionIncident[];
  for (const row of rows) {
    if (!row.prUrl || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(row.prUrl))
      throw new Error("Missing GitHub PR identity");
    const pr = JSON.parse(
      await command(repo, "gh", ["pr", "view", row.prUrl, "--json", "state,mergedAt,mergeCommit,closedAt"]),
    );
    summary.checked++;
    if (pr.state === "OPEN") continue;
    lease.check();
    transaction(db, () => {
      if (pr.state === "MERGED" && pr.mergedAt && fullSha(pr.mergeCommit?.oid)) {
        db.prepare(
          `INSERT INTO incidentProgress(fingerprint,mergeCommitSha) VALUES(?,?) ON CONFLICT(fingerprint) DO UPDATE SET
          mergeCommitSha=excluded.mergeCommitSha, observedRevision=NULL,observedAt=NULL,attempts=0,phase=NULL`,
        ).run(row.failureFingerprint, pr.mergeCommit.oid);
        transitionIncident(db, row.failureFingerprint, "pr_open", "merged");
        summary.merged++;
      } else if (pr.state === "CLOSED" && pr.closedAt && !pr.mergedAt) {
        transitionIncident(db, row.failureFingerprint, "pr_open", "dismissed");
        summary.dismissed++;
      } else throw new Error("Unconfirmed PR state");
    });
  }
  return summary;
}
function runsSince(index: DatabaseSync, row: EvolutionIncident, at: string, revision: string, until: string) {
  const runs = [];
  for (const fact of index
    .prepare(
      "SELECT source,body FROM facts WHERE source IN ('scheduled','eval','supervision','supervision_success')",
    )
    .iterate()) {
    const body = JSON.parse(String(fact.body));
    const signal = classify(String(fact.source), body);
    if (!signal || signal.targetKey !== row.targetKey || typeof signal.time !== "string") continue;
    // Do not attribute pre-deployment work that merely finished after the observation.
    const started = body.startedAt ?? body.scheduledFor ?? signal.time;
    if (
      !(
        Date.parse(started) > Date.parse(at) &&
        Date.parse(signal.time) >= Date.parse(started) &&
        Date.parse(signal.time) <= Date.parse(until)
      )
    )
      continue;
    if (fact.source === "eval" && (body.repoHead !== revision || body.stableTarget !== true)) continue;
    const fp =
      signal.code && failureFingerprint(signal.suite, signal.failureClass, signal.code, signal.targetKey);
    runs.push({
      at: Date.parse(signal.time),
      recurrence: fp === row.failureFingerprint,
      healthy: signal.healthy,
    });
  }
  runs.sort((a, b) => a.at - b.at || Number(b.healthy) - Number(a.healthy));
  let streak = 0;
  for (const r of runs) streak = r.healthy ? streak + 1 : 0;
  return { recurrence: runs.some((r) => r.recurrence), streak };
}
export async function verifyDeployedIncidents(
  db: DatabaseSync,
  repo: string,
  indexPath: string,
  url: string,
  n: number,
  lease: Lease,
) {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("Invalid required run count");
  const health = await readHealth(healthUrl(url));
  if (health.kind !== "stable" || health.instance !== "stable") throw new Error("Expected Stable Backend");
  const now = new Date().toISOString();
  const counts = { checked: 0, awaitingDeployment: 0, observing: 0, verified: 0, regressions: 0 };
  const index = new DatabaseSync(indexPath, { readOnly: true });
  try {
    index.exec("BEGIN");
    const rows = db
      .prepare(
        `SELECT i.*,p.mergeCommitSha,p.observedRevision,p.observedAt FROM incidents i LEFT JOIN incidentProgress p ON p.fingerprint=i.failureFingerprint WHERE i.status='merged'`,
      )
      .all() as unknown as (EvolutionIncident & {
      mergeCommitSha: string | null;
      observedRevision: string | null;
      observedAt: string | null;
    })[];
    const local = new Map<string, boolean>();
    async function available(sha: string) {
      if (!local.has(sha))
        local.set(
          sha,
          fullSha(sha) &&
            !!(
              await command(repo, "git", ["rev-parse", "--verify", "--quiet", sha + "^{commit}"], {
                accepted: [1],
              })
            ).trim(),
        );
      return local.get(sha);
    }
    for (const row of rows) {
      counts.checked++;
      const deployed =
        health.sourceDirty === false &&
        row.mergeCommitSha &&
        (await available(row.mergeCommitSha)) &&
        (await available(health.sourceRevision)) &&
        (await isAncestor(repo, row.mergeCommitSha, health.sourceRevision));
      lease.check();
      if (!deployed || row.observedRevision !== health.sourceRevision || !row.observedAt) {
        db.prepare("UPDATE incidentProgress SET observedRevision=?,observedAt=? WHERE fingerprint=?").run(
          deployed ? health.sourceRevision : null,
          deployed ? now : null,
          row.failureFingerprint,
        );
        if (deployed) counts.observing++;
        else counts.awaitingDeployment++;
        continue;
      }
      const { recurrence, streak } = runsSince(index, row, row.observedAt, health.sourceRevision, now);
      if (recurrence) {
        transitionIncident(db, row.failureFingerprint, "merged", "active_regression");
        counts.regressions++;
      } else if (streak >= n) {
        transitionIncident(db, row.failureFingerprint, "merged", "deployed_verified");
        counts.verified++;
      } else counts.observing++;
    }
  } finally {
    index.close();
  }
  return { sourceRevision: health.sourceRevision, sourceDirty: health.sourceDirty, ...counts };
}
