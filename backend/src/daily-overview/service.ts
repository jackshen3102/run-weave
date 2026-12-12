import { setting } from "@runweave/config-node";
import { DailyReportingScope } from "./reporting-scope";
import type {
  DailyObservationGroup,
  DailyOpenQualityIssue,
  DailyOverviewResponse,
  DailyOverviewWindowHours,
  TriggerDailyAiAnalysisRequest,
} from "@runweave/shared/daily-overview";
import { readHarnessFacts, type HarnessFactsOptions } from "./harness-facts-reader";
import { readEvolutionLoopOverview, resolveEvolutionLedgerPath } from "./evolution-loop-reader";
import {
  classifyOverdueObservingBreakdown,
  readActiveEvolutionIssueRefs,
} from "../quality-workflow/observing-audit";
import type { QualityIssue } from "@runweave/shared/quality-workflow";
import type { QualityService } from "../quality-workflow/service";
import type { ScheduledTaskService } from "../scheduled-tasks/service";
import {
  DailyAiAnalysisService,
  type DailyAiBaselineInput,
  type DailyAnalysisProvider,
} from "./ai-analyzer";

const HOUR_MS = 3_600_000;
const BASELINE_DAYS = 7;

function normalizeTaskOverview(
  value: Awaited<ReturnType<ScheduledTaskService["dailyOverviewRuns"]>> | undefined,
): Awaited<ReturnType<ScheduledTaskService["dailyOverviewRuns"]>> {
  if (!value || typeof value !== "object") {
    return {
      totalEnabledTaskCount: 0,
      succeededTaskCount: 0,
      abnormalTasks: [],
      baselineRuns: [],
    };
  }
  return {
    totalEnabledTaskCount: Number.isFinite(value.totalEnabledTaskCount)
      ? value.totalEnabledTaskCount
      : 0,
    succeededTaskCount: Number.isFinite(value.succeededTaskCount)
      ? value.succeededTaskCount
      : 0,
    abnormalTasks: Array.isArray(value.abnormalTasks) ? value.abnormalTasks : [],
    baselineRuns: Array.isArray(value.baselineRuns) ? value.baselineRuns : [],
  };
}

function shanghaiDateString(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export class DailyOverviewService {
  private readonly scope = new DailyReportingScope(setting<string[]>("backend.dailyOverview.retiredSourceAliases", []) ?? []);
  private readonly aiAnalyzer: DailyAiAnalysisService;

  constructor(
    directory: string,
    private readonly scheduledTaskService: ScheduledTaskService,
    private readonly qualityService: QualityService,
    provider?: DailyAnalysisProvider,
    private readonly options: HarnessFactsOptions & { now?: () => number } = {},
  ) {
    this.aiAnalyzer = new DailyAiAnalysisService(
      directory,
      (suijiDailyDigest) => this.buildAiBaseline(suijiDailyDigest),
      this.scope,
      provider,
    );
  }

  start(): void {
    this.aiAnalyzer.start();
  }

  dispose(): Promise<void> {
    return this.aiAnalyzer.dispose();
  }

  async overview(
    windowHours: DailyOverviewWindowHours = 24,
  ): Promise<DailyOverviewResponse> {
    const now = this.options.now?.() ?? Date.now();
    const windowSince = new Date(now - windowHours * HOUR_MS).toISOString();
    const baselineSince = new Date(
      now - BASELINE_DAYS * 24 * HOUR_MS,
    ).toISOString();

    const [rawTaskOverview, quality, aiAnalysis, harness, evolutionLoop] = await Promise.all([
      this.scheduledTaskService
        .dailyOverviewRuns(windowSince, baselineSince)
        .catch(() => undefined),
      this.readQualityAnomalies(now),
      this.aiAnalyzer.getSnapshot(),
      readHarnessFacts(this.options, now, windowHours),
      readEvolutionLoopOverview(this.options, now),
    ]);
    const taskOverview = normalizeTaskOverview(rawTaskOverview);

    return {
      protocolVersion: 1,
      generatedAt: new Date(now).toISOString(),
      windowHours,
      filteredNormalCounts: {
        succeededTaskCount: taskOverview.succeededTaskCount,
        totalEnabledTaskCount: taskOverview.totalEnabledTaskCount,
        closedOrObservingQualityCount: quality.closedOrObservingCount,
        ...(harness.healthyHarnessEvalCount !== undefined && { healthyHarnessEvalCount: harness.healthyHarnessEvalCount }),
      },
      ...(harness.anomalies && { harnessAnomalies: harness.anomalies }),
      ...(evolutionLoop && { evolutionLoop }),
      aiAnalysis,
      abnormalTasks: taskOverview.abnormalTasks
        .filter(task => !this.scope.mentionsRetiredSource(task.name))
        .map(task => ({ ...task, run: {
          ...task.run, summary: this.scope.summary(task.run.summary),
          errorMessage: this.scope.summary(task.run.errorMessage),
        } })),
      qualityAnomalies: {
        storageFull: quality.storageFull,
        openIssues: quality.openIssues,
        observationGroups: quality.observationGroups,
        ...(quality.overdueObservingCount > 0 && { overdueObservingCount: quality.overdueObservingCount }),
        ...(quality.overdueObservingClosableCount !== undefined && {
          overdueObservingClosableCount: quality.overdueObservingClosableCount,
        }),
        ...(quality.overdueObservingRecurringCount !== undefined && {
          overdueObservingRecurringCount: quality.overdueObservingRecurringCount,
        }),
      },
    };
  }

  triggerAnalysis(request?: TriggerDailyAiAnalysisRequest) {
    return this.aiAnalyzer.triggerAnalysis(
      "manual",
      request?.suijiDailyDigest,
    );
  }

  private async readQualityAnomalies(now: number): Promise<{
    storageFull: boolean;
    openIssues: DailyOpenQualityIssue[];
    closedOrObservingCount: number;
    observationGroups?: DailyObservationGroup[];
    overdueObservingCount: number;
    overdueObservingClosableCount?: number;
    overdueObservingRecurringCount?: number;
  }> {
    if (!this.qualityService.capabilities().enabled) {
      return {
        storageFull: false,
        openIssues: [],
        closedOrObservingCount: 0,
        overdueObservingCount: 0,
      };
    }
    try {
      const [ledger, coverage] = await Promise.all([
        this.qualityService.ledger(),
        this.qualityService.coverage(),
      ]);
      const openIssues: DailyOpenQualityIssue[] = [];
      const overdueObservingIssues: QualityIssue[] = [];
      let closedOrObservingCount = 0;
      for (const issue of ledger.issues) {
        if (
          issue.status === "open" ||
          issue.status === "awaiting_confirmation"
        ) {
          const summary = this.scope.summary(issue.summary);
          if (!summary && this.scope.mentionsRetiredSource(issue.summary)) continue;
          openIssues.push({
            issueId: issue.issueId,
            status: issue.status,
            attribution: issue.attribution,
            summary: summary ?? issue.summary,
            impact: this.scope.summary(issue.impact) ?? "",
            nextAction: this.scope.summary(issue.nextAction) ?? "",
            lastAt: issue.lastAt,
          });
        } else if (issue.status === "observing" && issue.nextReviewAt && Date.parse(issue.nextReviewAt) < now) {
          overdueObservingIssues.push(issue);
        } else {
          closedOrObservingCount += 1;
        }
      }
      openIssues.sort((a, b) => b.lastAt.localeCompare(a.lastAt));

      let observationGroups: DailyObservationGroup[] | undefined;
      let overdueObservingClosableCount: number | undefined;
      let overdueObservingRecurringCount: number | undefined;
      if (
        overdueObservingIssues.length > 0 &&
        typeof this.qualityService.recentFaults === "function"
      ) {
        try {
          const sinceIso = new Date(now - BASELINE_DAYS * 24 * HOUR_MS).toISOString();
          const recentFaults = await this.qualityService.recentFaults(sinceIso);
          const evoRefs = readActiveEvolutionIssueRefs(
            resolveEvolutionLedgerPath(this.options),
            sinceIso,
          );
          if (evoRefs.ok) {
            const breakdown = classifyOverdueObservingBreakdown({
              overdueIssues: overdueObservingIssues,
              recentFaults,
              activeEvoIssues: evoRefs.issues,
            });
            observationGroups = breakdown.groups;
            overdueObservingClosableCount = breakdown.closableCount;
            overdueObservingRecurringCount = breakdown.recurringCount;
          }
        } catch {
          // best-effort breakdown; never fail overview if auxiliary audit errors
        }
      }

      return {
        storageFull: coverage.storageState === "storage_full",
        openIssues,
        closedOrObservingCount,
        observationGroups,
        overdueObservingCount: overdueObservingIssues.length,
        ...(overdueObservingClosableCount !== undefined && { overdueObservingClosableCount }),
        ...(overdueObservingRecurringCount !== undefined && { overdueObservingRecurringCount }),
      };
    } catch {
      return {
        storageFull: false,
        openIssues: [],
        closedOrObservingCount: 0,
        overdueObservingCount: 0,
      };
    }
  }

  private async buildAiBaseline(
    suijiDailyDigest?: TriggerDailyAiAnalysisRequest["suijiDailyDigest"],
  ): Promise<DailyAiBaselineInput> {
    const now = this.options.now?.() ?? Date.now();
    const recent24hSince = new Date(now - 24 * HOUR_MS).toISOString();
    const baselineSince = new Date(
      now - BASELINE_DAYS * 24 * HOUR_MS,
    ).toISOString();

    const [rawTaskOverview, quality, rawLatencyWindows] = await Promise.all([
      this.scheduledTaskService
        .dailyOverviewRuns(recent24hSince, baselineSince)
        .catch(() => undefined),
      this.readQualityAnomalies(now),
      this.qualityService.capabilities().enabled
        ? this.qualityService
            .latencyWindowComparison(recent24hSince, baselineSince)
            .catch(() => [])
        : Promise.resolve([]),
    ]);
    const taskOverview = normalizeTaskOverview(rawTaskOverview);
    const latencyWindows = Array.isArray(rawLatencyWindows)
      ? rawLatencyWindows
      : [];

    return {
      generatedAt: new Date(now).toISOString(),
      shanghaiDate: shanghaiDateString(new Date(now)),
      scheduledTaskRuns7d: taskOverview.baselineRuns
        .filter(run => !this.scope.mentionsRetiredSource(run.taskName))
        .map(run => ({
          ...run,
          summaryExcerpt: this.scope.summary(run.summaryExcerpt),
          errorMessage: this.scope.summary(run.errorMessage),
        })),
      qualityLatencyWindows: latencyWindows,
      openQualityIssues: quality.openIssues.map((issue) => ({
        issueId: issue.issueId,
        status: issue.status,
        summary: issue.summary,
        lastAt: issue.lastAt,
      })),
      ...(suijiDailyDigest ? { suijiDailyDigest } : {}),
    };
  }
}
