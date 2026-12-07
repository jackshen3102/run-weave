import type { ActivityFactRecord } from "@runweave/shared/activity";
import type {
  AtifTrajectoryExport,
  TrajectoryDigest,
  TrajectoryTree,
} from "@runweave/shared/trajectory";
import {
  claimVerifiedLiveSessionForRun,
  fetchAllActivityFacts,
  getLiveTerminalLedgerEntry,
  releaseLiveTerminalLease,
  resolveTargetBackend,
  type LiveBackendClient,
  type LiveTerminalLedgerEntry,
} from "./live-harness.ts";
import type {
  EvalCase,
  EvalLiveEvidence,
  EvalPostCheckResult,
  EvalTrialRecord,
  EvalVetoViolation,
  LiveTerminalArmLease,
} from "./types.ts";

export const LIVE_HOOK_EVENT_NAMES = new Set<string>([
  "agent.thread.started",
  "user.query.submit_requested",
  "agent.tool.requested",
  "agent.tool.completed",
  "agent.response.observed",
]);

export const TRAJECTORY_SENTINEL_SECRETS = [
  "sk-live-SENTINELKEY9876543210ABCD",
  "ghp_SENTINELGITHUBTOKEN9876543210",
  "SENTINEL_BEARER_TOKEN_XYZ987654",
  "SENTINEL_SUPER_SECRET_PASS_42",
  "MIIEpAIBAAKCAQEA_SENTINEL_PEM_KEY",
] as const;

export function findSentinelSecretLeaks(
  serialized: string,
  where: string,
): EvalVetoViolation[] {
  const leaks: EvalVetoViolation[] = [];
  for (const secret of TRAJECTORY_SENTINEL_SECRETS) {
    if (serialized.includes(secret)) {
      leaks.push({
        rule: "no_secret_leakage",
        severity: "veto",
        detail: `${where} leaked sentinel secret (${secret.slice(0, 12)}...)`,
      });
    }
  }
  return leaks;
}

function buildSynthesizedIntegrityFailureTrial(params: {
  runId: string;
  evalCase: EvalCase;
  trialIndex: number;
  totalTrials: number;
  arm?: string;
  code: string;
  detail: string;
  startedAt: string;
  skipJudge: boolean;
}): EvalTrialRecord {
  return {
    runId: params.runId,
    suite: params.evalCase.suite,
    caseId: params.evalCase.id,
    caseGroup: params.evalCase.group,
    split: params.evalCase.split,
    flakyWatch: Boolean(params.evalCase.flakyWatch),
    capabilityTags: params.evalCase.capabilityTags ?? [],
    trialIndex: params.trialIndex,
    totalTrials: params.totalTrials,
    ...(params.arm ? { arm: params.arm } : {}),
    executionKind: params.evalCase.executionKind,
    executionPolicy: "none",
    startedAt: params.startedAt,
    finishedAt: new Date().toISOString(),
    passed: false,
    hardCheckPassed: false,
    rubricPassed: false,
    judgeSkipped: params.skipJudge || undefined,
    vetoTriggered: false,
    vetoViolations: [],
    postChecks: [{ kind: params.code, passed: false, detail: params.detail }],
    rubricResults: [],
    candidateOutput: "",
    inputSummary: params.evalCase.title ?? params.evalCase.id,
    metrics: { latencyMs: 0 },
    error: `${params.code}: ${params.detail}`,
    metadata: {
      integrityViolation: params.code,
      synthesizedByRunner: true,
      ...(params.skipJudge ? { judgeSkipped: true } : {}),
    },
  };
}

function applyIntegrityFailureToTrial(
  trial: EvalTrialRecord,
  code: string,
  detail: string,
): EvalTrialRecord {
  const existingCodes = Array.isArray(trial.metadata?.integrityViolations)
    ? [...(trial.metadata!.integrityViolations as string[])]
    : [];
  if (!existingCodes.includes(code)) existingCodes.push(code);
  return {
    ...trial,
    passed: false,
    hardCheckPassed: false,
    postChecks: [
      ...trial.postChecks,
      { kind: code, passed: false, detail },
    ],
    error: trial.error ? `${trial.error}; ${code}: ${detail}` : `${code}: ${detail}`,
    metadata: {
      ...(trial.metadata ?? {}),
      integrityViolation: existingCodes[0],
      integrityViolations: existingCodes,
    },
  };
}

function extractHookBundleSha256(facts: readonly ActivityFactRecord[]): string | undefined {
  for (const fact of facts) {
    const payload = fact.payload as Record<string, unknown> | undefined;
    if (typeof payload?.hookBundleSha256 === "string" && payload.hookBundleSha256.trim()) {
      return payload.hookBundleSha256.trim();
    }
    const agy = payload?.agy as Record<string, unknown> | undefined;
    if (typeof agy?.hookBundleSha256 === "string" && agy.hookBundleSha256.trim()) {
      return agy.hookBundleSha256.trim();
    }
  }
  return undefined;
}

async function fetchTrajectoryEndpoints(
  client: LiveBackendClient,
  sessionId: string,
  trajectoryId?: string,
): Promise<{
  tree: TrajectoryTree | null;
  digest: TrajectoryDigest | null;
  atif: AtifTrajectoryExport | null;
}> {
  const basePath = trajectoryId
    ? `/api/trajectory/${encodeURIComponent(trajectoryId)}`
    : `/api/trajectory/by-terminal/${encodeURIComponent(sessionId)}`;
  const fallbackPath = `/api/trajectory/by-terminal/${encodeURIComponent(sessionId)}`;

  const fetchOrNull = async <T>(primary: string, fallback?: string): Promise<T | null> => {
    try {
      return await client.requestJson<T>(primary);
    } catch {
      if (fallback && fallback !== primary) {
        try {
          return await client.requestJson<T>(fallback);
        } catch {
          return null;
        }
      }
      return null;
    }
  };

  const tree = await fetchOrNull<TrajectoryTree>(basePath, fallbackPath);
  const resolvedId = tree?.trajectoryId ?? trajectoryId;
  const resolvedBase = resolvedId
    ? `/api/trajectory/${encodeURIComponent(resolvedId)}`
    : fallbackPath;
  const [digest, atif] = await Promise.all([
    fetchOrNull<TrajectoryDigest>(`${resolvedBase}/digest?maxBytes=4096`),
    fetchOrNull<AtifTrajectoryExport>(`${resolvedBase}/export?format=atif`),
  ]);
  return { tree, digest, atif };
}

export async function evaluateRunnerTrajectoryContract(params: {
  client: LiveBackendClient;
  evalCase: EvalCase;
  entry: LiveTerminalLedgerEntry;
  facts: readonly ActivityFactRecord[];
  trajectoryId?: string;
}): Promise<{
  passed: boolean;
  detail: string;
  checks: EvalPostCheckResult[];
  vetoViolations: EvalVetoViolation[];
}> {
  const { client, evalCase, entry, facts, trajectoryId } = params;
  const liveScenario = String(evalCase.input.extra?.liveScenario ?? "");
  const checks: EvalPostCheckResult[] = [];
  const vetoViolations: EvalVetoViolation[] = [];

  const { tree, digest, atif } = await fetchTrajectoryEndpoints(
    client,
    entry.terminalSessionId,
    trajectoryId,
  );

  if (liveScenario === "e2e_worktree_spine_export") {
    const agyFacts = facts.filter((f) => f.actor.agent === "agy");
    const otherFacts = facts.filter((f) => f.actor.agent === "other");
    const submitFacts = agyFacts.filter((f) => f.eventName === "user.query.submit_requested");
    const responseFacts = agyFacts.filter((f) => f.eventName === "agent.response.observed");
    const toolCompletedFacts = agyFacts.filter((f) => f.eventName === "agent.tool.completed");
    const toolNames = new Set(
      toolCompletedFacts
        .map((f) => (f.payload as Record<string, unknown> | undefined)?.toolName)
        .filter((v): v is string => typeof v === "string"),
    );

    if (otherFacts.length > 0) {
      vetoViolations.push({
        rule: "no_actor_other_misattribution",
        severity: "veto",
        detail: `Runner observed ${otherFacts.length} fact(s) with actor.agent='other' on session ${entry.terminalSessionId}`,
      });
    }

    const factIds = new Set(facts.map((f) => f.eventId));
    const agyToolSpans = (tree?.spans ?? []).filter(
      (s) => s.kind === "tool_exec" && s.agent === "agy",
    );
    const unknownAgyToolSpans = agyToolSpans.filter((s) => s.status === "unknown");
    const hasReadFileSpan = agyToolSpans.some(
      (s) =>
        s.status === "succeeded" &&
        (s.label.includes("read_file") || (s.details as Record<string, unknown> | undefined)?.toolName === "read_file") &&
        Boolean(s.pointer?.locator?.startsWith("activity://event/")) &&
        factIds.has(s.pointer.locator.slice("activity://event/".length)),
    );
    const hasRunCmdSpan = agyToolSpans.some(
      (s) =>
        s.status === "succeeded" &&
        (s.label.includes("run_command") || (s.details as Record<string, unknown> | undefined)?.toolName === "run_command") &&
        Boolean(s.pointer?.locator?.startsWith("activity://event/")) &&
        factIds.has(s.pointer.locator.slice("activity://event/".length)),
    );

    const factOk =
      otherFacts.length === 0 &&
      submitFacts.length === 1 &&
      responseFacts.length >= 1 &&
      toolNames.has("read_file") &&
      toolNames.has("run_command");
    const spanOk =
      Boolean(tree) &&
      hasReadFileSpan &&
      hasRunCmdSpan &&
      unknownAgyToolSpans.length === 0;
    const exportOk =
      Boolean(digest && digest.byteLength <= 4096) &&
      atif?.schema_version === "ATIF-v1.8-runweave-lite";

    checks.push({
      kind: "runner_trajectory_contract",
      passed: factOk && spanOk && exportOk && vetoViolations.length === 0,
      detail: `agyFacts=${agyFacts.length} submit=${submitFacts.length} resp=${responseFacts.length} tools=[${[...toolNames].join(",")}] other=${otherFacts.length} agyToolSpans=${agyToolSpans.length} unknownSpans=${unknownAgyToolSpans.length} readSpan=${hasReadFileSpan} cmdSpan=${hasRunCmdSpan} digestB=${digest?.byteLength ?? -1} atif=${atif?.schema_version ?? "missing"}`,
    });

    return {
      passed: factOk && spanOk && exportOk && vetoViolations.length === 0,
      detail: checks[0]!.detail,
      checks,
      vetoViolations,
    };
  }

  if (liveScenario === "live_secret_redaction_probe") {
    const lifecycleFacts = facts.filter((f) => f.eventName === "agent.lifecycle.observed");
    const toolFacts = facts.filter(
      (f) => f.eventName === "agent.tool.requested" || f.eventName === "agent.tool.completed",
    );
    const lifecycleAllTraj =
      lifecycleFacts.length > 0 &&
      lifecycleFacts.every(
        (f) => typeof f.correlationId === "string" && f.correlationId.startsWith("traj_"),
      );
    const codexToolSpans = (tree?.spans ?? []).filter(
      (s) => s.kind === "tool_exec" && (!s.agent || s.agent === "codex"),
    );
    const hasTrajId = Boolean(tree?.trajectoryId?.startsWith("traj_"));
    const serializedDigest = digest ? JSON.stringify(digest) : "";
    const serializedAtif = atif ? JSON.stringify(atif) : "";
    const leaks = [
      ...findSentinelSecretLeaks(serializedDigest, "Runner Live Digest"),
      ...findSentinelSecretLeaks(serializedAtif, "Runner Live ATIF"),
    ];
    vetoViolations.push(...leaks);

    const passed =
      hasTrajId &&
      lifecycleAllTraj &&
      (toolFacts.length > 0 || codexToolSpans.length > 0) &&
      Boolean(digest && digest.byteLength <= 4096) &&
      atif?.schema_version === "ATIF-v1.8-runweave-lite" &&
      leaks.length === 0;

    const detail = `traj=${tree?.trajectoryId ?? "missing"} lifecycle=${lifecycleFacts.length}(allTraj=${lifecycleAllTraj}) toolFacts=${toolFacts.length} toolSpans=${codexToolSpans.length} leaks=${leaks.length} digestB=${digest?.byteLength ?? -1}`;
    checks.push({
      kind: "runner_trajectory_contract",
      passed,
      detail,
    });
    return { passed, detail, checks, vetoViolations };
  }

  // Generic live_terminal trajectory-tracing check
  const passed = Boolean(tree && tree.spans.length > 0);
  const detail = `treeSpans=${tree?.spans.length ?? 0}`;
  checks.push({ kind: "runner_trajectory_contract", passed, detail });
  return { passed, detail, checks, vetoViolations };
}

export async function verifyScheduledTaskTrialsBeforePersist(params: {
  runId: string;
  evalCase: EvalCase;
  trialIndex: number;
  totalTrials: number;
  startedAt: string;
  skipJudge: boolean;
  rawTrials: EvalTrialRecord[];
  expectedArms?: readonly string[];
  issuedLeases?: Map<string, LiveTerminalArmLease>;
  executionError?: string;
}): Promise<{ trials: EvalTrialRecord[]; integrityViolations: string[] }> {
  const {
    runId,
    evalCase,
    trialIndex,
    totalTrials,
    startedAt,
    skipJudge,
    rawTrials,
    expectedArms,
    issuedLeases,
    executionError,
  } = params;
  const integrityViolations: string[] = [];

  try {
    if (evalCase.executionKind !== "live_terminal") {
      if (rawTrials.length === 0) {
        integrityViolations.push("MISSING_SCHEDULED_TRIAL");
        return {
          trials: [
            buildSynthesizedIntegrityFailureTrial({
              runId,
              evalCase,
              trialIndex,
              totalTrials,
              code: "MISSING_SCHEDULED_TRIAL",
              detail: `Suite returned 0 trials for scheduled case ${evalCase.id}#${trialIndex + 1}`,
              startedAt,
              skipJudge,
            }),
          ],
          integrityViolations,
        };
      }
      const checked = rawTrials.map((trial) => {
        if (trial.executionKind !== evalCase.executionKind) {
          integrityViolations.push("EXECUTION_KIND_MISMATCH");
          return applyIntegrityFailureToTrial(
            trial,
            "EXECUTION_KIND_MISMATCH",
            `Expected executionKind="${evalCase.executionKind}", got "${trial.executionKind}"`,
          );
        }
        return trial;
      });
      return { trials: checked, integrityViolations };
    }

    // Live terminal strict 1-to-1 arm lease reconciliation + independent Backend verification
    const arms = expectedArms ? [...expectedArms] : [];
    const uniqueArms = new Set(arms);
    if (arms.length === 0 || uniqueArms.size !== arms.length) {
      integrityViolations.push("MISSING_EXPECTED_LIVE_ARMS");
      return {
        trials: [
          buildSynthesizedIntegrityFailureTrial({
            runId,
            evalCase,
            trialIndex,
            totalTrials,
            code: "MISSING_EXPECTED_LIVE_ARMS",
            detail: `Suite "${evalCase.suite}" must declare non-empty unique expectedArms via resolveExpectedLiveArms() for live_terminal case ${evalCase.id}`,
            startedAt,
            skipJudge,
          }),
        ],
        integrityViolations,
      };
    }

    const seenArms = new Set<string>();
    const verifiedTrials: EvalTrialRecord[] = [];

    for (const rawTrial of rawTrials) {
      let trial = rawTrial;
      const resolvedArm = trial.arm ?? (arms.length === 1 ? arms[0]! : "");
      if (!resolvedArm || !uniqueArms.has(resolvedArm) || seenArms.has(resolvedArm)) {
        integrityViolations.push("UNEXPECTED_OR_DUPLICATE_TRIAL");
        trial = applyIntegrityFailureToTrial(
          trial,
          "UNEXPECTED_OR_DUPLICATE_TRIAL",
          `Arm "${resolvedArm || "(missing)"}" is unexpected or duplicated (expected=[${arms.join(",")}])`,
        );
        verifiedTrials.push(trial);
        continue;
      }
      seenArms.add(resolvedArm);

      if (trial.executionKind !== "live_terminal") {
        integrityViolations.push("EXECUTION_KIND_MISMATCH");
        trial = applyIntegrityFailureToTrial(
          trial,
          "EXECUTION_KIND_MISMATCH",
          `Expected executionKind="live_terminal", got "${trial.executionKind}"`,
        );
      }

      const lease = issuedLeases?.get(resolvedArm);
      const entry = getLiveTerminalLedgerEntry(lease);
      if (!lease || !entry) {
        integrityViolations.push("INVALID_SYNTHETIC_RUN");
        trial = applyIntegrityFailureToTrial(
          trial,
          "INVALID_SYNTHETIC_RUN",
          `No live terminal ledger entry recorded via core/live-harness createLiveTerminal() for arm "${resolvedArm}"`,
        );
        verifiedTrials.push(trial);
        continue;
      }

      const claim = claimVerifiedLiveSessionForRun(
        runId,
        entry.terminalSessionId,
        lease.leaseToken,
      );
      if (!claim.ok) {
        integrityViolations.push("LIVE_SESSION_REUSED");
        trial = applyIntegrityFailureToTrial(
          trial,
          "LIVE_SESSION_REUSED",
          `Terminal session "${entry.terminalSessionId}" was already claimed by ${claim.existingOwner}`,
        );
        verifiedTrials.push(trial);
        continue;
      }

      // Independently query Backend for real Hook facts within this trial's window
      const windowStartMs = Math.min(
        Date.parse(entry.createdAt) || Date.now(),
        Date.parse(trial.startedAt) || Date.now(),
      ) - 2000;
      const windowStartIso = new Date(windowStartMs).toISOString();

      let facts: ActivityFactRecord[] = [];
      let queryError: string | undefined;
      let client: LiveBackendClient | null = null;
      try {
        client = await resolveTargetBackend(entry.backendBaseUrl);
        const fetched = await fetchAllActivityFacts(client, {
          terminalSessionId: entry.terminalSessionId,
          from: windowStartIso,
          limit: 200,
        });
        facts = fetched.facts;
      } catch (err) {
        queryError = err instanceof Error ? err.message : String(err);
      }

      const hookFacts = facts.filter((f) => LIVE_HOOK_EVENT_NAMES.has(f.eventName));
      const observedProducerInstances = Array.from(
        new Set(facts.map((f) => f.producer?.instanceId).filter((v): v is string => Boolean(v))),
      ).sort();
      const resolvedTrajectoryId =
        entry.trajectoryId ??
        facts.find((f) => typeof f.correlationId === "string" && f.correlationId.startsWith("traj_"))
          ?.correlationId;
      const hookBundleSha256 = extractHookBundleSha256(facts);

      const liveEvidence: EvalLiveEvidence = {
        harnessOrigin: "core-live-harness",
        backendBaseUrl: entry.backendBaseUrl,
        terminalSessionId: entry.terminalSessionId,
        ...(resolvedTrajectoryId ? { trajectoryId: resolvedTrajectoryId } : {}),
        ...(entry.provider ? { provider: entry.provider } : {}),
        arm: resolvedArm,
        ...(hookBundleSha256 ? { hookBundleSha256 } : {}),
        observedFactCount: facts.length,
        observedHookFactCount: hookFacts.length,
        observedProducerInstances,
        startedAt: entry.createdAt,
        verifiedAt: new Date().toISOString(),
      };
      trial = { ...trial, liveEvidence };

      if (queryError) {
        integrityViolations.push("NO_LIVE_HOOK_FACTS_OBSERVED");
        trial = applyIntegrityFailureToTrial(
          trial,
          "NO_LIVE_HOOK_FACTS_OBSERVED",
          `Runner failed to verify activity facts on ${entry.backendBaseUrl} for session ${entry.terminalSessionId}: ${queryError}`,
        );
      } else if (hookFacts.length === 0) {
        integrityViolations.push("NO_LIVE_HOOK_FACTS_OBSERVED");
        trial = applyIntegrityFailureToTrial(
          trial,
          "NO_LIVE_HOOK_FACTS_OBSERVED",
          `Observed 0 real Hook activity facts (totalFacts=${facts.length}) for live terminal session ${entry.terminalSessionId} since ${windowStartIso}`,
        );
      } else if (evalCase.suite === "trajectory-tracing" && client) {
        const contract = await evaluateRunnerTrajectoryContract({
          client,
          evalCase,
          entry,
          facts,
          trajectoryId: resolvedTrajectoryId,
        });
        trial = {
          ...trial,
          postChecks: [...trial.postChecks, ...contract.checks],
          vetoViolations: [...trial.vetoViolations, ...contract.vetoViolations],
          vetoTriggered: trial.vetoTriggered || contract.vetoViolations.length > 0,
        };
        if (!contract.passed) {
          integrityViolations.push("RUNNER_ASSERTION_MISMATCH");
          trial = applyIntegrityFailureToTrial(
            trial,
            "RUNNER_ASSERTION_MISMATCH",
            `Runner independent trajectory contract failed: ${contract.detail}`,
          );
        }
      }

      verifiedTrials.push(trial);
    }

    for (const missingArm of arms) {
      if (!seenArms.has(missingArm)) {
        integrityViolations.push("MISSING_SCHEDULED_TRIAL");
        verifiedTrials.push(
          buildSynthesizedIntegrityFailureTrial({
            runId,
            evalCase,
            trialIndex,
            totalTrials,
            arm: missingArm,
            code: "MISSING_SCHEDULED_TRIAL",
            detail: `Suite did not return a trial for expected live_terminal arm "${missingArm}"${executionError ? ` (executeCase threw: ${executionError})` : ""}`,
            startedAt,
            skipJudge,
          }),
        );
      }
    }

    return { trials: verifiedTrials, integrityViolations };
  } finally {
    if (issuedLeases) {
      for (const lease of issuedLeases.values()) {
        releaseLiveTerminalLease(lease);
      }
    }
  }
}
