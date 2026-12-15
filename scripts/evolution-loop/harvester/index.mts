import { pathToFileURL } from "node:url";
import {
  defaultEvolutionLedgerPath,
  openEvolutionLedger,
  resolveEvolutionRepoRoot,
  type EvolutionLedgerStore,
} from "../ledger/store.mts";
import type { EvolutionSignalRecord, HarvestRunResult, HarvestSourceStats } from "../types.mts";
import { runCorpusMetabolism, syncLivingCorpus } from "./living-corpus.mts";
import {
  discoverProductionSources,
  resolveEvolutionEvalHome,
  resolveEvolutionStateRoot,
  type DomainHarvestOutput,
  type HarvestedIssueDraft,
  type HarvestedLivingCandidate,
} from "./paths.mts";
import { harvestActivityAndSessionSearch } from "./sources/activity-implicit-oracle.mts";
import { harvestExperienceReviewAndTriage } from "./sources/experience-review-triage.mts";
import { harvestQualityAndPerf } from "./sources/quality-perf.mts";
import { harvestSupervisionAndScheduled } from "./sources/supervision-scheduled.mts";

export interface EvolutionHarvestOptions {
  stateRoot?: string;
  profileDir?: string;
  evalHome?: string;
  ledgerPath?: string;
  repoRoot?: string;
  ledger?: EvolutionLedgerStore;
  maxBatchPerSource?: number;
  maxActivePerSuite?: number;
  runMetabolism?: boolean;
  nowIso?: string;
}

function runHarvesterIsolated(
  domainName: string,
  fn: () => DomainHarvestOutput,
): DomainHarvestOutput {
  try {
    return fn();
  } catch (err) {
    return {
      stats: [
        {
          source: domainName,
          available: false,
          path: null,
          previousCursor: null,
          nextCursor: null,
          signalsIngested: 0,
          issuesUpserted: 0,
          livingCasesCandidate: 0,
          error: err instanceof Error ? err.message : String(err),
        },
      ],
      signals: [],
      issues: [],
      candidates: [],
      watermarks: [],
    };
  }
}

function isRetiredNonFaultIssue(suite: string, failureClass: string, rootCauseKey: string): boolean {
  if (rootCauseKey.endsWith(":agent.tool.completed") && (failureClass === "agent.tool.completed" || /^exit_code:\d+$/i.test(failureClass))) return true;
  if (suite === "runtime-status-triage" && (failureClass === "runtime_disabled" || failureClass === "triage_awaiting_confirmation" || failureClass === "triage_dismissed" || failureClass === "triage_ignored")) return true;
  if (suite === "task-supervision" && (failureClass === "supervision_blocked" || failureClass === "delivery_draft_unconfirmed" || failureClass === "delivery_not_sent")) return true;
  return false;
}

function reconcileNonFaultHistoricalIssues(
  ledger: EvolutionLedgerStore, nowIso: string, reclassified: Set<string>, currentFaults: Set<string>,
): number {
  let archivedCases = 0;
  for (const issue of ledger.listIssues({ status: ["detected", "case_ready", "verified"] })) {
    if (issue.status === "verified" && issue.blockReason !== "reconciled_non_fault_guardrail") continue;
    if (currentFaults.has(issue.fingerprint)) continue;
    const replaced = reclassified.has(issue.fingerprint);
    if (!replaced && !isRetiredNonFaultIssue(issue.suite, issue.failureClass, issue.rootCauseKey)) continue;
    ledger.transitionIssue(issue.fingerprint, "archived", {
      blockReason: replaced ? "review_reclassified" : "reconciled_non_fault_guardrail",
      updatedAt: nowIso,
    });
    if (issue.livingCaseId && ledger.archiveLivingCase(issue.livingCaseId, nowIso)) {
      archivedCases += 1;
    }
  }
  return archivedCases;
}

export function runEvolutionHarvest(options: EvolutionHarvestOptions = {}): HarvestRunResult {
  const ranAt = options.nowIso ?? new Date().toISOString();
  const stateRoot = resolveEvolutionStateRoot(options.stateRoot);
  const evalHome = resolveEvolutionEvalHome(options.evalHome, stateRoot);
  const repoRoot = options.repoRoot ?? resolveEvolutionRepoRoot();
  const ledgerPath = options.ledger?.ledgerPath ?? options.ledgerPath ?? defaultEvolutionLedgerPath(stateRoot);
  const ownsLedger = !options.ledger;
  const ledger = options.ledger ?? openEvolutionLedger(ledgerPath, { repoRoot });

  try {
    const sources = discoverProductionSources({ stateRoot, profileDir: options.profileDir });
    const harvestOpts = { maxBatchPerSource: options.maxBatchPerSource, nowIso: ranAt };

    const domainResults: DomainHarvestOutput[] = [
      runHarvesterIsolated("domain:quality-perf", () => harvestQualityAndPerf(ledger, sources, harvestOpts)),
      runHarvesterIsolated("domain:supervision-scheduled", () => harvestSupervisionAndScheduled(ledger, sources, harvestOpts)),
      runHarvesterIsolated("domain:activity-implicit-oracle", () => harvestActivityAndSessionSearch(ledger, sources, harvestOpts)),
      runHarvesterIsolated("domain:experience-review-triage", () => harvestExperienceReviewAndTriage(ledger, sources, harvestOpts)),
    ];

    const allStats: HarvestSourceStats[] = [];
    const allSignals: EvolutionSignalRecord[] = [];
    const allIssues: HarvestedIssueDraft[] = [];
    const allCandidates: HarvestedLivingCandidate[] = [];
    const allWatermarks: Array<{ source: string; cursor: string; epoch?: string | null }> = [];

    for (const res of domainResults) {
      allStats.push(...res.stats);
      allSignals.push(...res.signals);
      allIssues.push(...res.issues);
      allCandidates.push(...res.candidates);
      allWatermarks.push(...res.watermarks);
    }

    const totalSignals = ledger.upsertSignals(allSignals);

    // Map fingerprint -> candidate caseId so newly created/updated issues link directly to their Living Case.
    const caseIdByFp = new Map<string, string>();
    for (const c of allCandidates) {
      if (!caseIdByFp.has(c.fingerprint)) caseIdByFp.set(c.fingerprint, c.caseId);
    }

    let totalIssuesUpserted = 0;
    const seenIssueSignalIds = new Set<string>();
    for (const draft of allIssues) {
      if (seenIssueSignalIds.has(draft.signal.id)) continue;
      seenIssueSignalIds.add(draft.signal.id);
      const caseId = caseIdByFp.get(draft.signal.fingerprint) ?? null;
      ledger.upsertIssueFromSignal({
        signal: draft.signal,
        failureClass: draft.failureClass,
        rootCauseKey: draft.rootCauseKey,
        title: draft.title,
        impactScore: draft.impactScore,
        livingCaseId: caseId,
        now: ranAt,
      });
      totalIssuesUpserted += 1;
    }

    for (const wm of allWatermarks) {
      ledger.setWatermark(wm.source, wm.cursor, wm.epoch ?? null, ranAt);
    }

    const reconciledArchived = reconcileNonFaultHistoricalIssues(
      ledger, ranAt, new Set(domainResults.flatMap((r) => r.reclassifiedReviewIssues ?? [])),
      new Set(allIssues.map((i) => i.signal.fingerprint)),
    );

    const corpusResult = syncLivingCorpus(ledger, allCandidates, {
      evalHome,
      stateRoot,
      repoRoot,
      nowIso: ranAt,
      maxActivePerSuite: options.maxActivePerSuite,
    });

    let archivedCount = reconciledArchived + corpusResult.archivedCount;
    if (options.runMetabolism) {
      const extra = runCorpusMetabolism(ledger, {
        evalHome,
        stateRoot,
        repoRoot,
        nowIso: ranAt,
        maxActivePerSuite: options.maxActivePerSuite,
      });
      archivedCount += extra.archivedCaseIds.length;
    }

    return {
      schemaVersion: 1,
      ranAt,
      stateRoot,
      evalHome,
      ledgerPath,
      totalSignals,
      totalIssuesUpserted,
      livingCasesWritten: corpusResult.writtenCount,
      livingCasesArchived: archivedCount,
      coveredSuites: corpusResult.coveredSuites,
      sources: allStats,
    };
  } finally {
    if (ownsLedger) ledger.close();
  }
}

function parseCliArgs(argv: string[]): EvolutionHarvestOptions & { json?: boolean } {
  const opts: EvolutionHarvestOptions & { json?: boolean } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--state-root" && argv[i + 1]) opts.stateRoot = argv[++i];
    else if (arg === "--profile-dir" && argv[i + 1]) opts.profileDir = argv[++i];
    else if (arg === "--eval-home" && argv[i + 1]) opts.evalHome = argv[++i];
    else if (arg === "--ledger-path" && argv[i + 1]) opts.ledgerPath = argv[++i];
    else if (arg === "--max-batch" && argv[i + 1]) opts.maxBatchPerSource = Number(argv[++i]);
    else if (arg === "--metabolism") opts.runMetabolism = true;
    else if (arg === "--json") opts.json = true;
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseCliArgs(process.argv.slice(2));
  const result = runEvolutionHarvest(args);
  if (args.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(
      `[evolution-harvest] signals=${result.totalSignals} issues=${result.totalIssuesUpserted} livingWritten=${result.livingCasesWritten} coveredSuites=${result.coveredSuites.length} (${result.coveredSuites.join(", ")})`,
    );
  }
}
