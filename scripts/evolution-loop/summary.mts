import type { EvolutionLedgerStore } from "./ledger/store.mts";
import type {
  AblationRunRecord,
  DeployControlRecord,
  EvolutionDeploymentRecord,
  EvolutionIssueRecord,
  HarvestRunResult,
  LeaseRecord,
  LivingCorpusStatusReport,
  NorthStarMetricsSnapshot,
} from "./types.mts";
import type { RunDeploymentResult } from "./deployer/index.mts";
import type { VerifyDeployedObservingResult } from "./deployer/live-verifier.mts";
import type { WeeklyAblationResult } from "./metabolism/ablation.mts";
import type { RunLivingEvalReplayResult } from "./metabolism/eval-replay.mts";
import type { PostDeployNorthStarEvaluation } from "./metabolism/north-star.mts";
import type { ShipPrResult } from "./repair/pr-shipper.mts";

export interface HumanSummary {
  headline: string;
  needsAttention: boolean;
  attentionReasons: string[];
  bullets: string[];
  markdown: string;
}

export interface RepairSummaryEntry {
  fingerprint: string;
  title?: string;
  suite?: string;
  status: string;
  blockReason?: string | null;
  cooldownUntil?: string | null;
}

export interface RepairBatchSummary {
  selected: unknown[];
  repaired: RepairSummaryEntry[];
  shipped: ShipPrResult[];
  skippedDueToBudget?: string[];
}

export interface OverdueObservingReminder {
  overdueTotal: number;
  noRecurrenceClosableCount: number;
  needsReviewCount: number;
  stillRecurringCount: number;
}

export interface LedgerQueueSnapshot {
  openP0Count: number;
  openP1Count: number;
  cooledDownCount: number;
  openPrCount: number;
  mergedWaitingDeployCount: number;
  observingCount: number;
  externalBlockedIssues: Array<{ fingerprint: string; title: string; prNumber: number | null; prUrl: string | null }>;
  deployControl: DeployControlRecord;
  latestDeployment: EvolutionDeploymentRecord | null;
  issuesByFingerprint: Map<string, EvolutionIssueRecord>;
}

const EXTERNAL_PROTECTION_REASON = "external_protection_blocked";
const EXTERNAL_REPO_PROTECTION_REASON = "external_repo_protection_blocked";
const JUDGE_CODE_REVIEW_REASON = "judge_code_requires_human_review";
const REPRO_DRAFT_REVIEW_REASON = "repro_draft_requires_human_review";

function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 8) : "未知";
}

function cleanText(text: string, maxLen = 56): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatPrRef(prNumber: number | null | undefined, prUrl?: string | null): string {
  if (!prNumber) return "PR";
  return prUrl ? `[PR #${prNumber}](${prUrl})` : `PR #${prNumber}`;
}

function formatPercent(value: number | null | undefined): string {
  if (typeof value !== "number" || Number.isNaN(value)) return "暂无";
  return `${(value * 100).toFixed(1)}%`;
}

export function describeBlockReason(reason: string | null | undefined): string {
  if (!reason) return "未通过验证";
  if (reason === EXTERNAL_PROTECTION_REASON || reason === EXTERNAL_REPO_PROTECTION_REASON) {
    return "受仓库保护规则拦截，需人工合并";
  }
  if (reason === JUDGE_CODE_REVIEW_REASON) return "触及裁判核心文件，已建 Draft PR 待人工审阅";
  if (reason === REPRO_DRAFT_REVIEW_REASON) return "双树复现模式已建 Draft PR 待人工审阅";
  if (reason === "flow_control_capped") return "进行中 PR 已达上限，暂缓提交";
  if (/timed?[\s_-]*out|ETIMEDOUT|timeout/i.test(reason)) return "修复超时未收敛";
  if (/privacy_leak_scan|\bleak\(/i.test(reason)) return "触发敏感信息或路径门禁";
  if (/100-step|step[\s_-]*limit|max[\s_-]*steps/i.test(reason)) return "触及单轮 100 步上限未收敛";
  if (/RESOURCE_EXHAUSTED|\b429\b|quota|rate[\s_-]*limit/i.test(reason)) return "模型配额或限流（429）";
  if (/\bNOT_FOUND\b|code\s*404|\b404\b/i.test(reason)) return "模型或接口 404 不可用";
  if (/UNAUTHENTICATED|PERMISSION_DENIED|\b401\b|\b403\b|authentication_required/i.test(reason)) return "模型鉴权异常";
  if (/no commits ahead of base/i.test(reason)) return "子代理未产出代码提交";
  const verifyMatch = /^verify\(([a-z0-9_:-]+)\)/i.exec(reason.trim());
  if (verifyMatch?.[1]) return `验证未通过（${verifyMatch[1]}）`;
  const exitDetailMatch = /^(codex|agy)\s+exited\s+(\d+):\s*(.+)$/is.exec(reason.trim());
  if (exitDetailMatch) {
    const [, provider, code, rawDetail] = exitDetailMatch;
    const detail = rawDetail!.trim();
    if (detail && !/^command exited with code \d+/i.test(detail)) {
      return `子代理异常退出（${provider} exit ${code}：${cleanText(detail, 28)}）`;
    }
  }
  if (/exited\s+\d+|Command failed/i.test(reason)) return "自动修复执行未收敛";
  return cleanText(reason, 40);
}

function describeDeployStatus(status: string): string {
  switch (status) {
    case "succeeded":
      return "成功";
    case "rolled_back":
      return "已自动回滚";
    case "failed":
      return "失败";
    case "deferred_busy":
      return "因有活跃任务延后";
    case "running":
      return "进行中";
    default:
      return status;
  }
}

function issueLabel(
  fingerprint: string,
  snapshot: LedgerQueueSnapshot,
  fallbackTitle?: string,
): string {
  const title = fallbackTitle ?? snapshot.issuesByFingerprint.get(fingerprint)?.title;
  return title ? `「${cleanText(title, 48)}」` : fingerprint;
}

function finalizeSummary(headlineBase: string, bullets: string[], attentionReasons: string[], dryRun = false): HumanSummary {
  const needsAttention = attentionReasons.length > 0;
  const suffix = dryRun
    ? ""
    : needsAttention
      ? "（需人工关注）"
      : "（无需人工介入）";
  const headline = `${headlineBase}${suffix}`;
  const finalBullets = [...bullets];
  if (needsAttention) {
    finalBullets.push(`**需你关注**：${attentionReasons.join("；")}`);
  }
  const markdown = [`**结论**：${headline}`, ...finalBullets.map((b) => `- ${b}`)].join("\n");
  return { headline, needsAttention, attentionReasons, bullets: finalBullets, markdown };
}

export function collectLedgerQueueSnapshot(ledger: EvolutionLedgerStore): LedgerQueueSnapshot {
  const allIssues = ledger.listIssues({ limit: 5000 });
  const issuesByFingerprint = new Map<string, EvolutionIssueRecord>();
  let openP0Count = 0;
  let openP1Count = 0;
  let cooledDownCount = 0;
  let openPrCount = 0;
  let mergedWaitingDeployCount = 0;
  let observingCount = 0;
  const externalBlockedIssues: LedgerQueueSnapshot["externalBlockedIssues"] = [];

  for (const issue of allIssues) {
    issuesByFingerprint.set(issue.fingerprint, issue);
    if (issue.status === "detected" || issue.status === "case_ready" || issue.status === "reopened_regression") {
      if (issue.priorityScore >= 500 || issue.status === "reopened_regression") openP0Count += 1;
      else openP1Count += 1;
    } else if (issue.status === "cooled_down") {
      cooledDownCount += 1;
      if (issue.blockReason === EXTERNAL_PROTECTION_REASON || issue.blockReason === EXTERNAL_REPO_PROTECTION_REASON) {
        externalBlockedIssues.push({
          fingerprint: issue.fingerprint,
          title: issue.title,
          prNumber: issue.prNumber,
          prUrl: issue.prUrl,
        });
      }
    } else if (issue.status === "pr_open") {
      openPrCount += 1;
    } else if (issue.status === "merged") {
      mergedWaitingDeployCount += 1;
    } else if (issue.status === "deployed_observing") {
      observingCount += 1;
    }
  }

  return {
    openP0Count,
    openP1Count,
    cooledDownCount,
    openPrCount,
    mergedWaitingDeployCount,
    observingCount,
    externalBlockedIssues,
    deployControl: ledger.getDeployControl(),
    latestDeployment: ledger.getLatestDeployment(),
    issuesByFingerprint,
  };
}

function collectSharedAttentionReasons(snapshot: LedgerQueueSnapshot): string[] {
  const reasons: string[] = [];
  if (snapshot.deployControl.frozenBadCommit) {
    const reason = snapshot.deployControl.freezeReason ? `：${cleanText(snapshot.deployControl.freezeReason, 40)}` : "";
    const revert = snapshot.deployControl.revertPrUrl ? `（回滚 PR：${snapshot.deployControl.revertPrUrl}）` : "";
    reasons.push(`自动部署已冻结于坏提交 \`${shortSha(snapshot.deployControl.frozenBadCommit)}\`${reason}${revert}`);
  }
  if (snapshot.externalBlockedIssues.length > 0) {
    const refs = snapshot.externalBlockedIssues
      .slice(0, 2)
      .map((item) => (item.prNumber ? formatPrRef(item.prNumber, item.prUrl) : `「${cleanText(item.title, 32)}」`));
    reasons.push(`${snapshot.externalBlockedIssues.length} 个 PR 受分支保护拦截待人工合并（${refs.join("、")}）`);
  }
  return reasons;
}

function formatHarvestAndQueueBullet(
  harvest: HarvestRunResult,
  evaluate: RunLivingEvalReplayResult | null,
  snapshot: LedgerQueueSnapshot,
): string {
  const parts: string[] = [
    `新增采集 ${harvest.totalSignals} 条线上信号（更新 ${harvest.totalIssuesUpserted} 条问题）`,
  ];
  const queueParts = [`待修 P0 剩 ${snapshot.openP0Count} 条`, `P1 共 ${snapshot.openP1Count} 条`];
  if (snapshot.cooledDownCount > 0) queueParts.push(`冷却中 ${snapshot.cooledDownCount} 条`);
  parts.push(`当前${queueParts.join("、")}`);
  if (evaluate && !evaluate.skipped && !evaluate.dryRun && evaluate.updatedCases > 0) {
    const passed = evaluate.runs.reduce((sum, r) => sum + r.passedCount, 0);
    const failed = evaluate.runs.reduce((sum, r) => sum + r.failedCount, 0);
    parts.push(`活体回放更新 ${evaluate.updatedCases} 条用例（${passed} 通过，${failed} 条为待修复线上故障样本）`);
  }
  return `**线上回流与队列**：${parts.join("；")}`;
}

function formatDeployBullet(
  deploySpawned: Record<string, unknown> | null,
  snapshot: LedgerQueueSnapshot,
): string {
  if (deploySpawned) {
    const pid = deploySpawned.pid ? `（独立进程 PID ${String(deploySpawned.pid)}）` : "";
    return `**代码与上线**：已触发本机 Stable 自动更新部署${pid}`;
  }
  if (snapshot.deployControl.frozenBadCommit) {
    return `**代码与上线**：未部署（部署通道已冻结于 \`${shortSha(snapshot.deployControl.frozenBadCommit)}\`）`;
  }
  if (snapshot.mergedWaitingDeployCount > 0) {
    return `**代码与上线**：当前有 ${snapshot.mergedWaitingDeployCount} 个已合并修复待部署`;
  }
  const latest = snapshot.latestDeployment;
  const latestNote = latest
    ? `；最近一次自动部署 \`${shortSha(latest.targetCommitSha)}\`（${describeDeployStatus(latest.status)}）`
    : "";
  return `**代码与上线**：未触发新部署${latestNote}`;
}

export function buildCycleOrDailyHumanSummary(params: {
  command: "cycle" | "daily";
  dryRun: boolean;
  harvest: HarvestRunResult;
  liveVerification: VerifyDeployedObservingResult;
  evaluate: RunLivingEvalReplayResult;
  northStar: NorthStarMetricsSnapshot | null;
  postDeployCheck: PostDeployNorthStarEvaluation | null;
  prSync: ShipPrResult[];
  repairs: RepairBatchSummary;
  deploySpawned: Record<string, unknown> | null;
  snapshot: LedgerQueueSnapshot;
  overdueObserving?: OverdueObservingReminder | null;
}): HumanSummary {
  const { command, dryRun, harvest, liveVerification, evaluate, northStar, postDeployCheck, prSync, repairs, deploySpawned, snapshot, overdueObserving } = params;
  const attentionReasons = collectSharedAttentionReasons(snapshot);

  const allShipEvents = [...prSync, ...repairs.shipped];
  const mergedPrs = allShipEvents.filter((s): s is Extract<ShipPrResult, { status: "merged" }> => s.status === "merged");
  const openedPrs = allShipEvents.filter((s): s is Extract<ShipPrResult, { status: "pr_open" }> => s.status === "pr_open");
  const cappedPrs = allShipEvents.filter((s): s is Extract<ShipPrResult, { status: "flow_control_capped" }> => s.status === "flow_control_capped");
  const cooledRepairs = repairs.repaired.filter((r) => r.status === "cooled_down");
  const cooledPrs = allShipEvents.filter((s): s is Extract<ShipPrResult, { status: "cooled_down" }> => s.status === "cooled_down");
  const busyRepairs = repairs.repaired.filter((r) => r.status === "lease_busy");

  if (postDeployCheck?.regressed) {
    attentionReasons.push(`部署后指标退化（${postDeployCheck.reasons.slice(0, 2).join("；")}）`);
  }
  if (liveVerification.reopened.length > 0) {
    attentionReasons.push(`${liveVerification.reopened.length} 个已上线修复在线上复发并已重新打开`);
  }
  const humanReviewDraftPrs = cooledPrs.filter(
    (c) => c.blockReason === JUDGE_CODE_REVIEW_REASON || c.blockReason === REPRO_DRAFT_REVIEW_REASON,
  );
  if (!dryRun && humanReviewDraftPrs.length > 0) {
    const refs = humanReviewDraftPrs
      .slice(0, 2)
      .map((c) => (c.prNumber ? formatPrRef(c.prNumber, c.prUrl) : issueLabel(c.fingerprint, snapshot)));
    attentionReasons.push(`${humanReviewDraftPrs.length} 个 Draft 修复 PR 需人工审阅（${refs.join("、")}）`);
  }
  if (
    !dryRun &&
    repairs.repaired.length > 0 &&
    cooledRepairs.length === repairs.repaired.length &&
    mergedPrs.length === 0 &&
    openedPrs.length === 0 &&
    cappedPrs.length === 0
  ) {
    attentionReasons.push(
      `本轮自动修复全员未收敛进入冷却（${cooledRepairs.length}/${repairs.repaired.length}，0 PR 产出），请排查修复通道`,
    );
  } else if (
    !dryRun &&
    snapshot.cooledDownCount >= 3 &&
    mergedPrs.length === 0 &&
    openedPrs.length === 0 &&
    !deploySpawned
  ) {
    attentionReasons.push(
      `累计 ${snapshot.cooledDownCount} 项故障处于冷却且无推进中的修复 PR，请排查修复通道是否受阻`,
    );
  }

  let headlineBase: string;
  if (dryRun) {
    headlineBase = `${command === "daily" ? "每日" : "高频"}巡检预演完成（未修改代码或触发部署）`;
  } else if (postDeployCheck?.regressed) {
    headlineBase = "检测到上线后指标退化，已触发回滚/重开止血";
  } else if (mergedPrs.length > 0 && deploySpawned) {
    headlineBase = `已自动合并 ${mergedPrs.length} 个修复 PR 并触发本机 Stable 更新`;
  } else if (mergedPrs.length > 0) {
    headlineBase = `已自动合并 ${mergedPrs.length} 个修复 PR，暂未触发部署`;
  } else if (openedPrs.length > 0) {
    headlineBase = `已提交 ${openedPrs.length} 个修复 PR 等待 CI，暂未触发部署`;
  } else if (cappedPrs.length > 0) {
    headlineBase = `已有 ${cappedPrs.length} 个修复就绪，因并发 PR 达上限暂缓提交`;
  } else if (deploySpawned) {
    headlineBase = "已触发本机 Stable 自动更新（上线既有已合并修复）";
  } else if (cooledRepairs.length > 0 || cooledPrs.length > 0) {
    const count = cooledRepairs.length + cooledPrs.length;
    headlineBase = `尝试修复 ${count} 个问题未收敛，已冷却等待重试；无代码改动、未部署`;
  } else {
    headlineBase = "正常巡检完成，无代码改动、未触发部署";
  }

  const actionParts: string[] = [];
  if (mergedPrs.length > 0) {
    const items = mergedPrs.slice(0, 3).map((m) => `${formatPrRef(m.prNumber, m.prUrl)} ${issueLabel(m.fingerprint, snapshot)}`);
    actionParts.push(`合并 ${items.join("、")}`);
  }
  if (openedPrs.length > 0) {
    const items = openedPrs.slice(0, 2).map((o) => `${formatPrRef(o.prNumber, o.prUrl)} ${issueLabel(o.fingerprint, snapshot)}`);
    actionParts.push(`待 CI 合并 ${items.join("、")}`);
  }
  if (cooledRepairs.length > 0) {
    const items = cooledRepairs
      .slice(0, 2)
      .map((r) => `${issueLabel(r.fingerprint, snapshot, r.title)}（${describeBlockReason(r.blockReason)}，已冷却）`);
    actionParts.push(`修复未收敛：${items.join("、")}`);
  }
  if (cooledPrs.length > 0) {
    const items = cooledPrs
      .slice(0, 2)
      .map((c) => {
        const ref = c.prNumber ? `${formatPrRef(c.prNumber, c.prUrl)} ` : "";
        return `${ref}${issueLabel(c.fingerprint, snapshot)}（${describeBlockReason(c.blockReason)}）`;
      });
    actionParts.push(`PR 流程冷却：${items.join("、")}`);
  }
  if (cappedPrs.length > 0) {
    actionParts.push(`${cappedPrs.length} 个已就绪修复因并发 PR 上限暂缓提交`);
  }
  if (busyRepairs.length > 0) {
    actionParts.push(`${busyRepairs.length} 个问题正由其他进程修复中`);
  }
  if (dryRun && repairs.selected.length > 0) {
    const names = repairs.selected
      .slice(0, 2)
      .map((item) => {
        if (typeof item === "string") return issueLabel(item, snapshot);
        const rec = item as { fingerprint?: string; title?: string };
        return rec.fingerprint ? issueLabel(rec.fingerprint, snapshot, rec.title) : null;
      })
      .filter((x): x is string => Boolean(x));
    const detail = names.length > 0 ? `：${names.join("、")}${repairs.selected.length > 2 ? " 等" : ""}` : "";
    actionParts.push(`预演选中 ${repairs.selected.length} 条待修候选${detail}`);
  }
  if (repairs.skippedDueToBudget && repairs.skippedDueToBudget.length > 0) {
    actionParts.push(`批时间预算已满，延后 ${repairs.skippedDueToBudget.length} 条至下轮`);
  }
  if (actionParts.length === 0) {
    actionParts.push(command === "cycle" ? "当前无可执行 P0 问题，未发起自动修复" : "本轮无待处理修复项");
  }
  if (liveVerification.checkedCount > 0) {
    actionParts.push(
      `线上观察核销：通过 ${liveVerification.verified.length} / 复发 ${liveVerification.reopened.length} / 观察中 ${liveVerification.stillObserving.length}`,
    );
  }

  const bullets: string[] = [
    `**本轮处理**：${actionParts.join("；")}`,
    formatHarvestAndQueueBullet(harvest, evaluate, snapshot),
    formatDeployBullet(deploySpawned, snapshot),
  ];

  if (northStar) {
    const p95 = northStar.coreInteractionP95Ms != null ? ` · P95 延迟 ${Math.round(northStar.coreInteractionP95Ms)}ms` : "";
    bullets.push(
      `**核心指标（近 24h）**：失败率 ${formatPercent(northStar.crashFailureRate)} · 首过率 ${formatPercent(northStar.firstPassSuccessRate)}${p95}`,
    );
  }

  if (overdueObserving && overdueObserving.overdueTotal > 0) {
    bullets.push(
      `**质量观察提醒**：超期 observing 共 ${overdueObserving.overdueTotal} 条（无复发可核销 ${overdueObserving.noRecurrenceClosableCount} 条 / 待复核 ${overdueObserving.needsReviewCount} 条 / 仍有复发 ${overdueObserving.stillRecurringCount} 条），可按需运行 \`quality-observing-audit.mts\` 人工确认核销`,
    );
  }

  return finalizeSummary(headlineBase, bullets, attentionReasons, dryRun);
}

export function buildWeeklyHumanSummary(params: {
  dryRun: boolean;
  metabolism: { archivedCaseIds: string[]; activeBySuite: Record<string, number> };
  harvest: HarvestRunResult;
  northStar: NorthStarMetricsSnapshot;
  ablation: WeeklyAblationResult;
  snapshot: LedgerQueueSnapshot;
}): HumanSummary {
  const { dryRun, metabolism, harvest, northStar, ablation, snapshot } = params;
  const attentionReasons = collectSharedAttentionReasons(snapshot);
  const activeTotal = Object.values(metabolism.activeBySuite).reduce((sum, n) => sum + n, 0);
  const merged = ablation.runs.filter((r: AblationRunRecord) => r.decision === "pr_merged");
  const opened = ablation.runs.filter((r: AblationRunRecord) => r.decision === "pr_opened");
  const kept = ablation.runs.filter((r: AblationRunRecord) => r.decision === "kept_scaffolding");
  const skipped = ablation.runs.filter((r: AblationRunRecord) => r.decision === "skipped" || r.decision === "failed");

  let headlineBase: string;
  if (dryRun) {
    headlineBase = `每周代谢预演完成：可归档 ${metabolism.archivedCaseIds.length} 条旧用例，扫描 ${ablation.candidatesScanned} 处消融候选`;
  } else if (merged.length > 0) {
    headlineBase = `每周代谢完成：归档 ${metabolism.archivedCaseIds.length} 条旧用例，精简合并 ${merged.length} 处脚手架`;
  } else if (opened.length > 0) {
    headlineBase = `每周代谢完成：归档 ${metabolism.archivedCaseIds.length} 条旧用例，提交 ${opened.length} 个精简 PR 待合并`;
  } else {
    headlineBase = `每周代谢完成：归档 ${metabolism.archivedCaseIds.length} 条旧用例，无脚手架精简改动`;
  }

  const p95 = northStar.coreInteractionP95Ms != null ? ` · P95 延迟 ${Math.round(northStar.coreInteractionP95Ms)}ms` : "";
  const bullets = [
    `**题库代谢**：归档 ${metabolism.archivedCaseIds.length} 条已稳定旧用例，当前活跃活体用例 ${activeTotal} 条`,
    `**脚手架消融**：评估 ${ablation.runs.length} 处候选（合并 ${merged.length} / 待合并 ${opened.length} / 保留 ${kept.length} / 跳过 ${skipped.length}）`,
    `**线上回流与队列**：新增采集 ${harvest.totalSignals} 条信号；待修 P0 剩 ${snapshot.openP0Count} 条、P1 共 ${snapshot.openP1Count} 条`,
    `**趋势指标**：失败率 ${formatPercent(northStar.crashFailureRate)} · 首过率 ${formatPercent(northStar.firstPassSuccessRate)}${p95}`,
  ];
  return finalizeSummary(headlineBase, bullets, attentionReasons, dryRun);
}

export function buildLeaseBusyHumanSummary(
  command: string,
  holder: LeaseRecord,
  yieldedTo?: string | null,
): HumanSummary {
  if (command === "cycle" && (yieldedTo === "daily" || holder.ownerToken.startsWith("daily:"))) {
    return finalizeSummary(
      "已由每日深度闭环接管，跳过本轮高频巡检（无代码改动、未触发部署）",
      [`**互斥礼让**：当前由 daily 持有全局租约（PID ${holder.ownerPid}，预计到期 ${holder.expiresAt}），本轮 cycle 正常跳过`],
      [],
    );
  }
  return finalizeSummary(
    `已有另一轮进化任务正在运行，本轮 ${command} 跳过`,
    [`**冲突租约**：持有进程 PID ${holder.ownerPid}，预计到期 ${holder.expiresAt}`],
    [],
  );
}

export function buildSimpleCommandHumanSummary(params:
  | { command: "harvest"; harvest: HarvestRunResult; liveVerification: VerifyDeployedObservingResult; snapshot: LedgerQueueSnapshot }
  | { command: "evaluate"; evaluate: RunLivingEvalReplayResult; snapshot: LedgerQueueSnapshot }
  | { command: "deploy"; dryRun?: boolean; spawned?: Record<string, unknown>; result?: RunDeploymentResult; pendingCount?: number; snapshot?: LedgerQueueSnapshot }
  | { command: "status"; totalIssues: number; livingCorpus: LivingCorpusStatusReport; snapshot: LedgerQueueSnapshot },
): HumanSummary {
  if (params.command === "harvest") {
    const attentionReasons = collectSharedAttentionReasons(params.snapshot);
    return finalizeSummary(
      `线上数据回流完成：新增 ${params.harvest.totalSignals} 条信号，更新 ${params.harvest.totalIssuesUpserted} 条问题`,
      [
        formatHarvestAndQueueBullet(params.harvest, null, params.snapshot),
        `**线上核销**：检查 ${params.liveVerification.checkedCount} 条（通过 ${params.liveVerification.verified.length} / 复发 ${params.liveVerification.reopened.length}）`,
      ],
      attentionReasons,
    );
  }
  if (params.command === "evaluate") {
    const passed = params.evaluate.runs.reduce((s, r) => s + r.passedCount, 0);
    const failed = params.evaluate.runs.reduce((s, r) => s + r.failedCount, 0);
    return finalizeSummary(
      params.evaluate.skipped
        ? "活体评测已跳过（当前环境未配置评测套件）"
        : `活体回放完成：更新 ${params.evaluate.updatedCases} 条用例（${passed} 通过 / ${failed} 待修复故障样本）`,
      [`**覆盖范围**：共 ${params.evaluate.runs.length} 个赛道，活跃活体用例 ${params.evaluate.activeLivingCases} 条`],
      [],
      params.evaluate.dryRun,
    );
  }
  if (params.command === "deploy") {
    if (params.spawned) {
      return finalizeSummary(
        `已启动独立进程执行本机 Stable 部署（PID ${String(params.spawned.pid ?? "未知")}）`,
        ["**说明**：部署将在后台独立进程完成并自动探活，异常自动回滚"],
        [],
      );
    }
    if (params.dryRun) {
      return finalizeSummary(
        `部署预演完成：待部署已合并问题 ${params.pendingCount ?? 0} 条`,
        [formatDeployBullet(null, params.snapshot!)],
        params.snapshot ? collectSharedAttentionReasons(params.snapshot) : [],
        true,
      );
    }
    const res = params.result!;
    const attention: string[] = [];
    let headline = `部署状态：${res.status}`;
    if (res.status === "succeeded") headline = `本机 Stable 部署成功（版本 \`${shortSha(res.targetCommitSha)}\`）`;
    else if (res.status === "nothing_to_deploy") headline = "无新增已合并修复，跳过部署";
    else if (res.status === "deferred_busy") headline = "检测到活跃定时任务，本轮部署已延后";
    else if (res.status === "lease_busy") headline = "已有部署进程运行中，跳过重复部署";
    else if (res.status === "frozen_bad_commit") {
      headline = `部署已冻结于坏提交 \`${shortSha(res.frozenBadCommit)}\``;
      attention.push(res.freezeReason ? cleanText(res.freezeReason, 60) : "请确认坏提交并处理回滚 PR");
    } else {
      headline = `部署失败并已触发自动回滚（${res.status}）`;
      attention.push("新版本探活失败，已执行自动回滚，请检查部署日志与回滚 PR");
    }
    return finalizeSummary(headline, [`**部署结果**：${res.status}`], attention);
  }

  const attentionReasons = collectSharedAttentionReasons(params.snapshot);
  return finalizeSummary(
    `当前台账共 ${params.totalIssues} 条问题，待修 P0 ${params.snapshot.openP0Count} 条、P1 ${params.snapshot.openP1Count} 条`,
    [
      `**活体题库**：覆盖 ${params.livingCorpus.coveredSuites}/${params.livingCorpus.totalSuites} 个赛道，活跃 ${params.livingCorpus.totalActiveLivingCases} 条`,
      formatDeployBullet(null, params.snapshot),
    ],
    attentionReasons,
  );
}
