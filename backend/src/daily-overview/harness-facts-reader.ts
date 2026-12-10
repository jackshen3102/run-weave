import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type {
  DailyHarnessAnomalies,
  DailyHarnessAnomalyItem,
  DailyOverviewWindowHours,
} from "@runweave/shared/daily-overview";
import {
  deriveCodeReviewBlockKind,
  type CodeReviewPhase,
} from "@runweave/shared/terminal/code-review";

export interface HarnessFactsOptions {
  harnessIndexPath?: string;
  harnessStaleAfterMs?: number;
  evolutionLedgerPath?: string;
  configRoot?: string;
  currentRevision?: string | null;
}
interface Projection {
  healthyHarnessEvalCount?: number;
  anomalies?: DailyHarnessAnomalies;
}

const HOUR = 3_600_000;
const suites = new Set([
  "task-supervision",
  "experience-memory",
  "runtime-status-triage",
  "skill-routing",
  "code-review-loop",
  "handoff-continuity",
  "subtask-orchestration",
  "trajectory-tracing",
  "agent-role-prompts",
  "runtime-quality",
  "terminal-state",
  "all",
]);

// Source IDs, incident summaries and error messages can contain private text.
// Only project known labels, canonical timestamps, opaque IDs and public PR references.
export function harnessReviewUrl(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.length > 512 ||
    /gh[pousr]_|github_pat_|glpat-|\/sk-|\/Users\/|\/home\/|\s/i.test(value)
  )
    return null;
  return /^https:\/\/(?:github\.com\/[\w-]+\/[\w.-]+\/pull|gitlab\.com\/(?:[\w.-]+\/)+-\/merge_requests)\/[1-9]\d*$/.test(
    value,
  ) && !value.split("/").some((part) => part === "." || part === "..")
    ? value
    : null;
}

function emptyHealth(): DailyHarnessAnomalies["evalHealth"] {
  return {
    failedRunCount: 0,
    abandonedIncompleteCount: 0,
    integrityFailedCount: 0,
    skipJudgeRunCount: 0,
    staleOrFailedCalibrationCount: 0,
    codeReviewRuntimeFaultCount: 0,
  };
}

interface Row {
  id: string;
  source: "eval" | "calibration" | "incident" | "code_review";
  suite: string | null;
  status: string | null;
  passed: number | null;
  overallPassed: number | null;
  skipJudge: number | null;
  freshness: string | null;
  prUrl: string | null;
  blockKind: string | null;
  errorCode: string | null;
  phase: string | null;
  at: string | null;
}

export async function readHarnessFacts(
  options: HarnessFactsOptions,
  now: number,
  windowHours: DailyOverviewWindowHours,
): Promise<Projection> {
  const file = options.harnessIndexPath ?? path.join(homedir(), ".runweave", "harness-facts", "index.sqlite");
  let indexUpdatedAt: string | null = null;
  let db: Database.Database | undefined;
  try {
    let modified;
    try {
      modified = (await stat(file)).mtime;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    indexUpdatedAt = modified.toISOString();
    db = new Database(file, { readonly: true, fileMustExist: true, timeout: 10 });
    if (db.pragma("user_version", { simple: true }) !== 1) throw new Error("Unsupported index version");

    const stale = now - modified.getTime() > (options.harnessStaleAfterMs ?? 36 * HOUR);
    const evalHealth = emptyHealth();
    const items: Array<{ rank: number; item: DailyHarnessAnomalyItem }> = [];
    function offer(rank: number, item: DailyHarnessAnomalyItem) {
      items.push({ rank, item });
      items.sort(
        (a, b) =>
          a.rank - b.rank ||
          b.item.updatedAt.localeCompare(a.item.updatedAt) ||
          a.item.id.localeCompare(b.item.id),
      );
      if (items.length > 2) items.pop();
    }

    const staleReason = stale ? "索引未按期刷新" : null;
    if (stale)
      offer(0, {
        id: "harness-stale",
        kind: "liveness_stale",
        suite: null,
        title: "索引刷新超期",
        summary: "请检查事实索引刷新任务。",
        prUrl: null,
        updatedAt: indexUpdatedAt,
      });

    let healthyHarnessEvalCount = 0;
    // Incidents stay actionable until their status changes, even outside the selected eval window.
    const query =
      db.prepare(`SELECT source, id, json_extract(body,'$.suite') suite, json_extract(body,'$.status') status,
      json_extract(body,'$.passed') passed, json_extract(body,'$.overallPassed') overallPassed,
      json_extract(body,'$.skipJudge') skipJudge, json_extract(body,'$.freshness') freshness,
      json_extract(body,'$.prUrl') prUrl,
      json_extract(body,'$.blockKind') blockKind, json_extract(body,'$.errorCode') errorCode,
      json_extract(body,'$.phase') phase,
      coalesce(json_extract(body,'$.updatedAt'),json_extract(body,'$.createdAt')) at
      FROM facts WHERE source IN ('eval','calibration','incident','code_review')
      AND ((source='incident' AND status IN ('pr_open','circuit_broken'))
        OR (source<>'incident' AND julianday(at) BETWEEN julianday(?) AND julianday(?)))`);
    const since = new Date(now - windowHours * HOUR).toISOString();
    for (const row of query.iterate(since, new Date(now).toISOString()) as Iterable<Row>) {
      const add = (rank: number, kind: DailyHarnessAnomalyItem["kind"], title: string, summary: string) => {
        const time = Date.parse(row.at ?? "");
        offer(rank, {
          id: createHash("sha256")
            .update(row.source + ":" + row.id)
            .digest("hex"),
          kind,
          suite: row.suite && suites.has(row.suite) ? row.suite : null,
          title,
          summary,
          prUrl: kind === "evolution_mr_pending" ? harnessReviewUrl(row.prUrl) : null,
          updatedAt: Number.isFinite(time) ? new Date(time).toISOString() : modified.toISOString(),
        });
      };
      if (row.source === "incident") {
        if (row.status === "pr_open") add(2, "evolution_mr_pending", "修复请求待审", "请审阅待合并的修复。");
        else add(1, "evolution_circuit_broken", "自动修复已暂停", "重试已停止，需要人工检查。");
      } else if (row.source === "code_review") {
        const blockKind =
          row.blockKind ??
          (row.phase
            ? deriveCodeReviewBlockKind({
                phase: row.phase as CodeReviewPhase,
                error: row.errorCode ? { code: row.errorCode, message: "" } : null,
              })
            : undefined);
        if (blockKind === "runtime_fault") {
          evalHealth.codeReviewRuntimeFaultCount = (evalHealth.codeReviewRuntimeFaultCount ?? 0) + 1;
          add(4, "eval_regression", "独立 Review 运行故障", "检测到独立 Review 基础设施运行故障。");
        }
      } else if (row.source === "calibration") {
        if (row.passed === 0 || row.freshness === "stale") {
          evalHealth.staleOrFailedCalibrationCount++;
          add(
            5,
            "calibration_stale",
            "Judge 校准需复核",
            row.passed === 0 ? "校准未通过。" : "评分规则或判例已变化。",
          );
        }
      } else {
        if (row.status === "running") continue;
        if (row.overallPassed === 0) evalHealth.failedRunCount++;
        if (row.skipJudge === 1) evalHealth.skipJudgeRunCount++;
        if (row.status === "integrity_failed") {
          evalHealth.integrityFailedCount++;
          add(3, "eval_regression", "评测归档完整性失败", "请核对本次跑批的归档记录。");
        } else if (row.status === "abandoned_incomplete") {
          evalHealth.abandonedIncompleteCount++;
          add(4, "incomplete_run", "评测跑批未完成", "缺少本次跑批的完成摘要。");
        } else if (row.overallPassed === 0)
          add(3, "eval_regression", "评测未通过", "请查看本次跑批的失败结果。");
        else if (row.skipJudge === 1)
          add(6, "eval_regression", "评测跳过 Judge", "本次跑批缺少 Judge 结果。");
        else if (row.status === "completed" && row.overallPassed === 1) healthyHarnessEvalCount++;
      }
    }
    if (!items.length) return { healthyHarnessEvalCount };
    return {
      healthyHarnessEvalCount,
      anomalies: {
        liveness: { status: stale ? "stale" : "healthy", indexUpdatedAt, staleReason },
        evalHealth,
        items: items.map((entry) => entry.item),
      },
    };
  } catch {
    const reason = "无法读取当前版本的事实索引";
    return {
      anomalies: {
        liveness: { status: "unreadable", indexUpdatedAt, staleReason: reason },
        evalHealth: emptyHealth(),
        items: [
          {
            id: "harness-unreadable",
            kind: "liveness_stale",
            suite: null,
            title: "索引不可读",
            summary: reason,
            updatedAt: indexUpdatedAt ?? new Date(now).toISOString(),
            prUrl: null,
          },
        ],
      },
    };
  } finally {
    db?.close();
  }
}
