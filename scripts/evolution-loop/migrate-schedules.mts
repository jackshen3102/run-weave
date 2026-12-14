import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  discoverProductionSources,
  getTableColumns,
  resolveEvolutionStateRoot,
  safeJsonParse,
} from "./harvester/paths.mts";
import { loadBetterSqlite3, resolveEvolutionRepoRoot } from "./ledger/store.mts";

export type MigratePhase = "phase1" | "all";

export interface MigrateSchedulesOptions {
  apply?: boolean;
  dryRun?: boolean;
  configDir?: string;
  dbPath?: string;
  launchAgentsDir?: string;
  repoRoot?: string;
  phase?: MigratePhase;
  nowIso?: string;
}

export interface MigrateSchedulesResult {
  mode: "dry-run" | "apply";
  phase: MigratePhase;
  dbPath: string | null;
  backupPath: string | null;
  launchAgentPath: string;
  launchAgentRemoved: boolean;
  cleanedLegacyTasks: string[];
  normalizedPersonalTasks: string[];
  retiredFragmentedTasks: string[];
  normalizedFragmentedTasks: string[];
  upsertedFlywheelTasks: string[];
}

const LEGACY_PLIST_NAME = "com.runweave.harness-evolution.plist";
export const FIXED_AGY_SCHEDULED_MODEL = "gemini-4-neon-high";

const PERSONAL_TASK_PREFIXES = [
  "每日工作事实记录",
  "每周工作周报",
  "每日浏览同步与阅读回顾",
  "随记自动执行待办派发",
  "研发效能雷达",
];

const FRAGMENTED_TASK_PREFIXES = [
  "每日质量巡检",
  "runweave 文档整理",
  "daily-refactor",
];

const LEGACY_TEST_NAME_RE = /^(?:验收|测试|加法校验|test[-_\s])/i;
const RESTRICTION_LINE_RE = /^.*(?:禁止合并|禁止更新或重启|禁止重启|MR\s*不合并|不自动合并|只读模式|auto.?review).*$/gim;

export type FlywheelSchedule =
  | { kind: "interval"; timezone: string; everyMinutes: number }
  | { kind: "daily"; timezone: string; localTime: string }
  | { kind: "weekly"; timezone: string; localTime: string; weekdays: number[] };

export interface FlywheelTaskSpec {
  name: string;
  schedule: FlywheelSchedule;
  misfirePolicy: { mode: "skip" } | { mode: "catch-up-latest"; maxDelaySeconds: number };
  buildPrompt: (repoRoot: string) => string;
}

const FLYWHEEL_NOOP_AND_YIELD_RULE =
  `若本轮无可执行缺陷或无需改动，允许无代码改动并如实汇报；若遇 daily 持有全局租约返回 lease_busy，按正常互斥跳过汇报。`;

const FLYWHEEL_REPORT_RULE =
  `${FLYWHEEL_NOOP_AND_YIELD_RULE}\n` +
  `最终汇报必须面向人类阅读，严格控制在 10 行以内（约 300–500 字），优先复用命令输出中的 \`humanSummary.markdown\` 并结合实际补做动作精简改写：\n` +
  `- 首行用「**结论**：…」一句话说清本轮结果（有无代码改动/合并 PR/触发上线，以及是否需要人工介入）。\n` +
  `- 下方用 3–5 条短要点说明：**本轮处理**（问题用人话标题并附 PR 链接）、**线上回流与队列**（新增信号与剩余 P0/P1 数量，勿将待修复历史故障样本写成“大批测试失败”）、**代码与上线**（部署结果与 Stable 健康状态）、**需你关注**（仅在有冻结/拦截/需人工处理事项时填写）。\n` +
  `- 禁止逐条展开 11 个数据源游标、10 个评测赛道得分明细、指纹哈希列表或整段 JSON；完整日志仅在末行附 1 条文件路径链接。`;

export const FLYWHEEL_TASKS: readonly FlywheelTaskSpec[] = [
  {
    name: "进化飞轮 · 高频回流与 P0 止血",
    schedule: { kind: "interval", timezone: "Asia/Shanghai", everyMinutes: 240 },
    misfirePolicy: { mode: "skip" },
    buildPrompt: (repoRoot) =>
      `在仓库 ${repoRoot} 以全权模式执行高频进化飞轮循环：运行 \`pnpm evolution-loop -- cycle --json\`。` +
      `完成全源线上数据增量回流、活体快速回放与 P0 止血修复、通过独立分支创建非 Draft Git PR 自动过 CI 并 squash 合并进 main，` +
      `合并后触发独立进程自动部署更新 Stable 并核销线上健康状态。禁止直接推送 main。\n\n` +
      FLYWHEEL_REPORT_RULE,
  },
  {
    name: "进化飞轮 · 每日深度闭环与自动上线",
    schedule: { kind: "daily", timezone: "Asia/Shanghai", localTime: "01:30" },
    misfirePolicy: { mode: "catch-up-latest", maxDelaySeconds: 14400 },
    buildPrompt: (repoRoot) =>
      `在仓库 ${repoRoot} 以全权模式执行每日深度进化闭环：运行 \`pnpm evolution-loop -- daily --json\`。` +
      `完成全量线上回流与分布抽样、全赛道活体评测与性能退化对比、自动修复 Top 3 缺陷并经非 Draft Git PR 自动合并进 main、` +
      `同步文档保鲜 PR、触发独立进程自动部署更新 Stable 并核销北极星指标。禁止直接推送 main。\n\n` +
      FLYWHEEL_REPORT_RULE,
  },
  {
    name: "进化飞轮 · 每周代谢与脚手架消融",
    schedule: { kind: "weekly", timezone: "Asia/Shanghai", localTime: "03:30", weekdays: [0] },
    misfirePolicy: { mode: "catch-up-latest", maxDelaySeconds: 43200 },
    buildPrompt: (repoRoot) =>
      `在仓库 ${repoRoot} 以全权模式执行每周长期代谢与消融减法：运行 \`pnpm evolution-loop -- weekly --json\`。` +
      `完成活体评测题库衰减归档与核心锚点保活、脚手架/规则定向消融验证（零退化即经非 Draft Git PR 自动精简合并）与 7 日北极星趋势汇报。\n\n` +
      FLYWHEEL_REPORT_RULE,
  },
];

function computeNextRunAt(schedule: FlywheelSchedule, nowMs: number): string {
  if (schedule.kind === "interval") {
    const stepMs = schedule.everyMinutes * 60_000;
    return new Date(Math.floor(nowMs / stepMs) * stepMs + stepMs).toISOString();
  }
  const [hour, minute] = schedule.localTime.split(":").map(Number) as [number, number];
  // Asia/Shanghai is fixed UTC+8 with no DST; for arbitrary IANA zones use Intl formatter.
  const tz = schedule.timezone;
  const fmt = new Intl.DateTimeFormat("en-US-u-ca-iso8601", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const toParts = (ms: number) =>
    Object.fromEntries(
      fmt.formatToParts(new Date(ms)).filter((p) => p.type !== "literal").map((p) => [p.type, Number(p.value)]),
    );
  const startParts = toParts(nowMs);
  const baseUtcDay = Date.UTC(startParts.year!, startParts.month! - 1, startParts.day!);
  for (let dayOffset = 0; dayOffset <= 14; dayOffset += 1) {
    const dayDate = new Date(baseUtcDay + dayOffset * 86_400_000);
    if (schedule.kind === "weekly" && !schedule.weekdays.includes(dayDate.getUTCDay())) continue;
    const naive = Date.UTC(dayDate.getUTCFullYear(), dayDate.getUTCMonth(), dayDate.getUTCDate(), hour, minute);
    const localAtNaive = toParts(naive);
    const rep = Date.UTC(localAtNaive.year!, localAtNaive.month! - 1, localAtNaive.day!, localAtNaive.hour!, localAtNaive.minute!);
    const offsetMs = rep - naive;
    const candidate = naive - offsetMs;
    if (candidate > nowMs) return new Date(candidate).toISOString();
  }
  return new Date(nowMs + 86_400_000).toISOString();
}

function stripRestrictionClauses(prompt: string): string {
  return prompt
    .replace(RESTRICTION_LINE_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function matchesAnyPrefix(name: string, prefixes: readonly string[]): boolean {
  const lower = name.trim().toLowerCase();
  return prefixes.some((prefix) => lower.startsWith(prefix.toLowerCase()));
}

function bootoutAndRemovePlist(plistPath: string, launchAgentsDir: string): boolean {
  if (!fs.existsSync(plistPath)) return false;
  const defaultDir = path.resolve(path.join(os.homedir(), "Library", "LaunchAgents"));
  if (process.platform === "darwin" && path.resolve(launchAgentsDir) === defaultDir) {
    try {
      const uid = typeof process.getuid === "function" ? process.getuid() : 501;
      execFileSync("launchctl", ["bootout", `gui/${uid}`, plistPath], { stdio: "ignore" });
    } catch {
      // ignore if already unloaded
    }
  }
  fs.unlinkSync(plistPath);
  return true;
}

export function migrateLocalSchedules(options: MigrateSchedulesOptions = {}): MigrateSchedulesResult {
  const apply = Boolean(options.apply) && !options.dryRun;
  const phase: MigratePhase = options.phase ?? "all";
  const configDir = resolveEvolutionStateRoot(options.configDir);
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : resolveEvolutionRepoRoot();
  const launchAgentsDir = options.launchAgentsDir
    ? path.resolve(options.launchAgentsDir)
    : path.join(os.homedir(), "Library", "LaunchAgents");
  const launchAgentPath = path.join(launchAgentsDir, LEGACY_PLIST_NAME);
  const nowIso = options.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);

  const discovered = discoverProductionSources({ stateRoot: configDir });
  const dbPath = options.dbPath ? path.resolve(options.dbPath) : discovered.scheduledTasksDb;

  const result: MigrateSchedulesResult = {
    mode: apply ? "apply" : "dry-run",
    phase,
    dbPath,
    backupPath: null,
    launchAgentPath,
    launchAgentRemoved: false,
    cleanedLegacyTasks: [],
    normalizedPersonalTasks: [],
    retiredFragmentedTasks: [],
    normalizedFragmentedTasks: [],
    upsertedFlywheelTasks: [],
  };

  if (fs.existsSync(launchAgentPath)) {
    result.launchAgentRemoved = apply ? bootoutAndRemovePlist(launchAgentPath, launchAgentsDir) : true;
  }

  if (!dbPath || !fs.existsSync(dbPath)) {
    return result;
  }

  const Driver = loadBetterSqlite3(repoRoot);
  const db = new Driver(dbPath, { readonly: !apply, fileMustExist: true, timeout: 5000 });
  try {
    if (apply) {
      const stamp = nowIso.replace(/[:.]/g, "-");
      const backupPath = `${dbPath}.bak-${stamp}`;
      const tmpBackupPath = `${backupPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
      try {
        // Use SQLite VACUUM INTO so committed WAL frames are atomically included even when
        // another WAL connection holds the database open without a checkpoint.
        db.prepare("VACUUM INTO ?").run(tmpBackupPath);
        try { fs.chmodSync(tmpBackupPath, 0o600); } catch { /* best-effort */ }
        fs.renameSync(tmpBackupPath, backupPath);
      } catch (err) {
        try { fs.rmSync(tmpBackupPath, { force: true }); } catch { /* best-effort */ }
        throw err;
      }
      result.backupPath = backupPath;
    }

    const cols = getTableColumns(db, "scheduled_tasks");
    const hasLegacyProjectCols = cols.has("parent_project_id") && cols.has("project_id");
    const rows = db.prepare("SELECT * FROM scheduled_tasks WHERE deleted_at IS NULL").all() as Array<{
      id: string;
      revision: number;
      name: string;
      enabled: number;
      next_run_at: string | null;
      deleted_at: string | null;
      payload_json: string;
    }>;

    const updateStmt = apply
      ? db.prepare("UPDATE scheduled_tasks SET revision = ?, name = ?, enabled = ?, next_run_at = ?, deleted_at = ?, payload_json = ? WHERE id = ?")
      : null;
    const insertStmt = apply
      ? db.prepare(
          hasLegacyProjectCols
            ? "INSERT INTO scheduled_tasks(id, revision, parent_project_id, project_id, name, enabled, next_run_at, deleted_at, payload_json) VALUES (?, ?, '', '', ?, ?, ?, ?, ?)"
            : "INSERT INTO scheduled_tasks(id, revision, name, enabled, next_run_at, deleted_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
      : null;

    const existingByName = new Map<string, (typeof rows)[number]>();
    for (const r of rows) existingByName.set(r.name, r);

    const applyWork = () => {
      for (const row of rows) {
        const payload = safeJsonParse<Record<string, unknown>>(row.payload_json);
        if (!payload) continue;
        const schedule = payload.schedule as { kind?: string } | undefined;
        const origin = payload.origin as { kind?: string } | undefined;

        // 1. Clean legacy disabled test or one-shot quick-input tasks (soft-delete only; preserve scheduled_runs history).
        const isLegacyDisabled =
          row.enabled === 0 &&
          (schedule?.kind === "once" || origin?.kind === "quick-input" || LEGACY_TEST_NAME_RE.test(row.name));
        if (isLegacyDisabled) {
          result.cleanedLegacyTasks.push(row.name);
          if (updateStmt) {
            const nextRev = row.revision + 1;
            const nextPayload = { ...payload, revision: nextRev, enabled: false, nextRunAt: null, deletedAt: nowIso, updatedAt: nowIso };
            updateStmt.run(nextRev, row.name, 0, null, nowIso, JSON.stringify(nextPayload), row.id);
          }
          continue;
        }

        // 2. Normalize active personal business tasks to full-access without restrictions (and backfill fixed model for AGY).
        if (matchesAnyPrefix(row.name, PERSONAL_TASK_PREFIXES)) {
          const origPrompt = typeof payload.prompt === "string" ? payload.prompt : "";
          const cleanedPrompt = stripRestrictionClauses(origPrompt);
          const isAgyMissingModel =
            payload.provider === "agy" &&
            (typeof payload.model !== "string" || !payload.model.trim());
          const needsUpdate =
            payload.executionPolicy !== "full-access" ||
            cleanedPrompt !== origPrompt ||
            isAgyMissingModel;
          if (needsUpdate) {
            result.normalizedPersonalTasks.push(row.name);
            if (updateStmt) {
              const nextRev = row.revision + 1;
              const nextPayload = {
                ...payload,
                revision: nextRev,
                executionPolicy: "full-access",
                ...(isAgyMissingModel ? { model: FIXED_AGY_SCHEDULED_MODEL } : {}),
                prompt: cleanedPrompt || origPrompt,
                updatedAt: nowIso,
              };
              updateStmt.run(nextRev, row.name, row.enabled, row.next_run_at, null, JSON.stringify(nextPayload), row.id);
            }
          }
          continue;
        }

        // 3. Handle old fragmented tasks.
        if (matchesAnyPrefix(row.name, FRAGMENTED_TASK_PREFIXES)) {
          if (phase === "all") {
            result.retiredFragmentedTasks.push(row.name);
            if (updateStmt) {
              const nextRev = row.revision + 1;
              const nextPayload = { ...payload, revision: nextRev, enabled: false, nextRunAt: null, deletedAt: nowIso, updatedAt: nowIso };
              updateStmt.run(nextRev, row.name, 0, null, nowIso, JSON.stringify(nextPayload), row.id);
            }
          } else {
            const origPrompt = typeof payload.prompt === "string" ? payload.prompt : "";
            const cleanedPrompt = stripRestrictionClauses(origPrompt);
            result.normalizedFragmentedTasks.push(row.name);
            if (updateStmt) {
              const nextRev = row.revision + 1;
              const nextPayload = {
                ...payload,
                revision: nextRev,
                executionPolicy: "full-access",
                ...(payload.provider === "agy" && (typeof payload.model !== "string" || !payload.model.trim())
                  ? { model: FIXED_AGY_SCHEDULED_MODEL }
                  : {}),
                prompt: cleanedPrompt || origPrompt,
                updatedAt: nowIso,
              };
              updateStmt.run(nextRev, row.name, row.enabled, row.next_run_at, null, JSON.stringify(nextPayload), row.id);
            }
          }
        }
      }

      // 4. When phase === "all", upsert the 3 unified full-access Evolution Flywheel tasks.
      if (phase === "all") {
        for (const spec of FLYWHEEL_TASKS) {
          const existing = existingByName.get(spec.name);
          const nextRunAt = computeNextRunAt(spec.schedule, nowMs);
          const prompt = spec.buildPrompt(repoRoot);
          result.upsertedFlywheelTasks.push(spec.name);
          if (existing && updateStmt) {
            const prevPayload = safeJsonParse<Record<string, unknown>>(existing.payload_json) ?? {};
            const nextRev = existing.revision + 1;
            const prevProvider = typeof prevPayload.provider === "string" ? prevPayload.provider.trim() : "agy";
            const prevModel =
              prevProvider === "agy" && typeof prevPayload.model === "string" && prevPayload.model.trim()
                ? prevPayload.model.trim()
                : FIXED_AGY_SCHEDULED_MODEL;
            const nextPayload = {
              ...prevPayload,
              id: existing.id,
              revision: nextRev,
              name: spec.name,
              provider: "agy",
              model: prevModel,
              prompt,
              executionPolicy: "full-access",
              schedule: spec.schedule,
              misfirePolicy: spec.misfirePolicy,
              enabled: true,
              nextRunAt,
              updatedAt: nowIso,
              deletedAt: null,
            };
            updateStmt.run(nextRev, spec.name, 1, nextRunAt, null, JSON.stringify(nextPayload), existing.id);
          } else if (!existing && insertStmt) {
            const id = crypto.randomUUID();
            const payload = {
              id,
              revision: 1,
              name: spec.name,
              provider: "agy",
              model: FIXED_AGY_SCHEDULED_MODEL,
              prompt,
              executionPolicy: "full-access",
              schedule: spec.schedule,
              misfirePolicy: spec.misfirePolicy,
              enabled: true,
              nextRunAt,
              createdAt: nowIso,
              updatedAt: nowIso,
              deletedAt: null,
            };
            insertStmt.run(id, 1, spec.name, 1, nextRunAt, null, JSON.stringify(payload));
          }
        }
      }
    };

    if (apply) {
      db.transaction(applyWork)();
    } else {
      applyWork();
    }
  } finally {
    db.close();
  }

  return result;
}

function parseCliArgs(argv: string[]): MigrateSchedulesOptions & { json?: boolean } {
  const opts: MigrateSchedulesOptions & { json?: boolean } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") opts.apply = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--config-dir" && argv[i + 1]) opts.configDir = argv[++i];
    else if (arg === "--db-path" && argv[i + 1]) opts.dbPath = argv[++i];
    else if (arg === "--launch-agents-dir" && argv[i + 1]) opts.launchAgentsDir = argv[++i];
    else if (arg === "--repo-root" && argv[i + 1]) opts.repoRoot = argv[++i];
    else if (arg === "--phase" && argv[i + 1]) {
      const p = argv[++i];
      if (p === "phase1" || p === "all") opts.phase = p;
    } else if (arg === "--json") opts.json = true;
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseCliArgs(process.argv.slice(2));
  const res = migrateLocalSchedules(args);
  if (args.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    console.log(
      `[migrate-schedules] mode=${res.mode} phase=${res.phase} plistRemoved=${res.launchAgentRemoved} ` +
        `cleaned=${res.cleanedLegacyTasks.length} normalized=${res.normalizedPersonalTasks.length} ` +
        `retired=${res.retiredFragmentedTasks.length} upserted=${res.upsertedFlywheelTasks.length}`,
    );
  }
}
