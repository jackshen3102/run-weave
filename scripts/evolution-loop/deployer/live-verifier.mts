import type { EvolutionLedgerStore } from "../ledger/store.mts";
import { defaultCommandRunner, isCommitAncestor, type CommandRunner } from "../repair/git-ops.mts";
import { DEFAULT_HEALTH_URL } from "./anchor.mts";

export interface LiveHealthSnapshot {
  status: string;
  sourceRevision: string | null;
  sourceDirty?: boolean;
}

export interface VerifyDeployedObservingOptions {
  healthUrl?: string;
  repoDir?: string;
  minHealthySignals?: number;
  minObservationHours?: number;
  northStarDegraded?: boolean;
  requireLiveHealth?: boolean;
  nowIso?: string;
  healthFetcher?: () => Promise<LiveHealthSnapshot | null>;
  commandRunner?: CommandRunner;
}

export interface VerifyDeployedObservingResult {
  checkedCount: number;
  liveRevision: string | null;
  healthReachable: boolean;
  skippedUnhealthyHost: boolean;
  verified: string[];
  reopened: string[];
  stillObserving: string[];
  skippedUncovered: string[];
}

const HOUR_MS = 60 * 60 * 1000;

async function defaultHealthFetcher(healthUrl: string): Promise<LiveHealthSnapshot | null> {
  try {
    const resp = await fetch(healthUrl, { signal: AbortSignal.timeout(2_500) });
    if (!resp.ok) return null;
    const body = (await resp.json()) as { status?: string; sourceRevision?: string; sourceDirty?: boolean };
    return {
      status: typeof body?.status === "string" ? body.status : "unknown",
      sourceRevision: typeof body?.sourceRevision === "string" ? body.sourceRevision : null,
      sourceDirty: typeof body?.sourceDirty === "boolean" ? body.sourceDirty : undefined,
    };
  } catch {
    return null;
  }
}

async function liveRevisionCovers(params: {
  liveRevision: string | null;
  mergeCommitSha: string | null;
  deployedRevision: string | null;
  repoDir?: string;
  runner: CommandRunner;
}): Promise<boolean> {
  const { liveRevision, mergeCommitSha, deployedRevision, repoDir, runner } = params;
  if (!liveRevision) return false;
  if (deployedRevision && (liveRevision === deployedRevision || deployedRevision.startsWith(liveRevision) || liveRevision.startsWith(deployedRevision))) {
    return true;
  }
  if (mergeCommitSha && (liveRevision === mergeCommitSha || mergeCommitSha.startsWith(liveRevision) || liveRevision.startsWith(mergeCommitSha))) {
    return true;
  }
  if (mergeCommitSha && repoDir) {
    return await isCommitAncestor(repoDir, mergeCommitSha, liveRevision, runner);
  }
  return false;
}

export async function verifyDeployedObservingIssues(
  ledger: EvolutionLedgerStore,
  options: VerifyDeployedObservingOptions = {},
): Promise<VerifyDeployedObservingResult> {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const minHealthy = options.minHealthySignals ?? 5;
  const minObsHours = options.minObservationHours ?? 48;
  const runner = options.commandRunner ?? defaultCommandRunner;

  const observing = ledger.listIssues({ status: "deployed_observing" });
  if (observing.length === 0) {
    return {
      checkedCount: 0,
      liveRevision: null,
      healthReachable: false,
      skippedUnhealthyHost: false,
      verified: [],
      reopened: [],
      stillObserving: [],
      skippedUncovered: [],
    };
  }

  const health = options.healthFetcher
    ? await options.healthFetcher()
    : await defaultHealthFetcher(options.healthUrl ?? DEFAULT_HEALTH_URL);
  const liveHealthOk = Boolean(
    health &&
      health.status === "ok" &&
      typeof health.sourceRevision === "string" &&
      health.sourceRevision.trim().length > 0 &&
      health.sourceDirty !== true,
  );
  const liveRevision = liveHealthOk ? health!.sourceRevision!.trim() : null;

  const verified: string[] = [];
  const reopened: string[] = [];
  const stillObserving: string[] = [];
  const skippedUncovered: string[] = [];

  for (const issue of observing) {
    const sinceIso = issue.deployedAt ?? issue.updatedAt;
    const signalsSince = ledger.listSignalsForFingerprint(issue.fingerprint, sinceIso, 500);
    const hasPostDeployRecurrence = signalsSince.some((s) => !s.isHealthy && s.occurredAt > sinceIso);

    if (liveHealthOk) {
      const covered = await liveRevisionCovers({
        liveRevision,
        mergeCommitSha: issue.mergeCommitSha,
        deployedRevision: issue.deployedRevision,
        repoDir: options.repoDir,
        runner,
      });
      if (!covered) {
        skippedUncovered.push(issue.fingerprint);
        continue;
      }
    }

    if (hasPostDeployRecurrence) {
      ledger.transitionIssue(issue.fingerprint, "reopened_regression", {
        priorityScore: issue.priorityScore + 200,
        branchName: null,
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        deploymentId: null,
        deployedRevision: null,
        deployedAt: null,
        prRetryCount: 0,
        blockReason: "post_deploy_recurrence",
        updatedAt: nowIso,
      });
      reopened.push(issue.fingerprint);
      continue;
    }

    // Never verify an issue when /health is unreachable, 503, missing revision, or dirty.
    if (!liveHealthOk || !liveRevision) {
      skippedUncovered.push(issue.fingerprint);
      continue;
    }

    const healthyCount = ledger.countHealthySignalsSince(issue.fingerprint, sinceIso);
    const elapsedHours = (nowMs - (Date.parse(sinceIso) || nowMs)) / HOUR_MS;
    const metHealthyThreshold = healthyCount >= minHealthy;
    const metSoakThreshold = elapsedHours >= minObsHours && !options.northStarDegraded;

    if (metHealthyThreshold || metSoakThreshold) {
      ledger.transitionIssue(issue.fingerprint, "verified", {
        blockReason: null,
        updatedAt: nowIso,
      });
      verified.push(issue.fingerprint);
    } else {
      stillObserving.push(issue.fingerprint);
    }
  }

  return {
    checkedCount: observing.length,
    liveRevision,
    healthReachable: liveHealthOk,
    skippedUnhealthyHost: !liveHealthOk,
    verified,
    reopened,
    stillObserving,
    skippedUncovered,
  };
}
