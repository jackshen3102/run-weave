#!/usr/bin/env node
/**
 * Read-only usage distribution profile collector for Runweave performance baselines.
 *
 * Aggregates real usage signals from existing `rw` CLI endpoints (`terminal`,
 * `activity`, `quality`, `quick-input`, `scheduled-task`) with explicit time
 * windows, sources, denominators, and coverage gaps so benchmark workloads stay
 * anchored to real usage.
 */
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

function parseArgs(argv) {
  const outArg = argv.find((a) => a.startsWith("--out="));
  const factsLimitArg = argv.find((a) => a.startsWith("--facts-limit="));
  const factsLimit = factsLimitArg
    ? Math.max(10, Math.min(200, Number(factsLimitArg.slice("--facts-limit=".length)) || 200))
    : 200;
  return {
    json: argv.includes("--json"),
    out: outArg ? outArg.slice("--out=".length) : null,
    factsLimit,
  };
}

async function runRwJson(args, timeoutMs = 15_000) {
  const bin = process.env.RUNWEAVE_CLI_BIN || "rw";
  try {
    const { stdout } = await execFileAsync(bin, [...args, "--json"], {
      cwd: REPO_ROOT,
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      encoding: "utf8",
    });
    return { ok: true, data: JSON.parse(stdout) };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function increment(map, key, by = 1) {
  const normalized = key || "unknown";
  map.set(normalized, (map.get(normalized) ?? 0) + by);
}

function topEntries(map, total, limit = 10) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key, count]) => ({
      key,
      count,
      sharePct: total > 0 ? Number(((count / total) * 100).toFixed(1)) : 0,
    }));
}

function summarizeTerminals(res) {
  const coverageGap = "仅反映当前在线终端快照，不含历史已关闭终端";
  if (!res.ok) {
    return { source: "rw terminal list", ok: false, error: res.error, coverageGap };
  }
  const items = Array.isArray(res.data) ? res.data : Array.isArray(res.data?.items) ? res.data.items : [];
  const projects = new Set();
  const activeCommands = new Map();
  const sources = new Map();
  let singlePaneCount = 0;

  for (const item of items) {
    if (item?.projectId) projects.add(item.projectId);
    const active = item?.activeCommand || item?.lastThreadProvider || "shell";
    increment(activeCommands, String(active));
    const source = item?.origin || item?.source || (item?.scheduledTaskId ? "scheduled-task" : item?.handoffSource ? "context-handoff" : "regular");
    increment(sources, String(source));
    const paneCount = Array.isArray(item?.panes) ? item.panes.length : 1;
    if (paneCount <= 1) singlePaneCount += 1;
  }

  return {
    source: "rw terminal list",
    ok: true,
    window: "当前运行快照",
    denominator: items.length,
    projectCount: projects.size,
    singlePaneCount,
    activeCommands: topEntries(activeCommands, items.length, 8),
    origins: topEntries(sources, items.length, 8),
    coverageGap,
  };
}

function summarizeActivitySources(res) {
  const coverageGap = "verification.* 已禁用；前端界面交互与纯终端渲染不在 activity 事实内";
  if (!res.ok) {
    return { source: "rw activity sources", ok: false, error: res.error, coverageGap };
  }
  const sources = Array.isArray(res.data?.sources) ? res.data.sources : [];
  const bySurface = new Map();
  let totalFacts = 0;

  for (const src of sources) {
    const surface = src?.runtimeSurface || src?.producerName || "unknown";
    const entry = bySurface.get(surface) ?? { boots: 0, facts: 0 };
    entry.boots += 1;
    const seq = Number(src?.highestSeenSequence ?? 0);
    if (Number.isFinite(seq) && seq > 0) {
      entry.facts += seq;
      totalFacts += seq;
    }
    bySurface.set(surface, entry);
  }

  return {
    source: "rw activity sources",
    ok: true,
    window: `累计全量 boot (${sources.length} 次启动)`,
    denominator: sources.length,
    totalFacts,
    bySurface: Object.fromEntries(bySurface.entries()),
    coverageGap,
  };
}

function summarizeActivityFacts(res, limit) {
  const coverageGap = `仅覆盖最近 ${limit} 条样本窗口，不代表全天均值`;
  if (!res.ok) {
    return { source: "rw activity facts", ok: false, error: res.error, coverageGap };
  }
  const facts = Array.isArray(res.data?.facts) ? res.data.facts : [];
  const eventNames = new Map();
  let minAt = null;
  let maxAt = null;

  for (const fact of facts) {
    increment(eventNames, fact?.eventName || "unknown");
    const ts = fact?.occurredAt || fact?.ingestedAt;
    if (typeof ts === "string") {
      if (!minAt || ts < minAt) minAt = ts;
      if (!maxAt || ts > maxAt) maxAt = ts;
    }
  }

  return {
    source: "rw activity facts",
    ok: true,
    window: minAt && maxAt ? `${minAt} .. ${maxAt}` : `最近 ${facts.length} 条样本`,
    denominator: facts.length,
    eventNames: topEntries(eventNames, facts.length, 10),
    coverageGap,
  };
}

function summarizeQualityLatency(res) {
  const coverageGap =
    "桌面/Web 直接 xterm 键盘输入走 WS，不在 terminal_send HTTP 分母内；且 operation_durations 排除失败/取消操作";
  if (!res.ok) {
    return { source: "rw quality latency", ok: false, error: res.error, coverageGap };
  }
  const buckets = Array.isArray(res.data?.buckets) ? res.data.buckets : [];
  const byClientAction = new Map();
  let totalSamples = 0;
  let minAt = null;
  let maxAt = null;

  for (const bucket of buckets) {
    const count = Number(bucket?.count ?? 0);
    if (!Number.isFinite(count) || count <= 0) continue;
    totalSamples += count;
    const key = `${bucket.client} / ${bucket.action}`;
    increment(byClientAction, key, count);
    if (typeof bucket.firstAt === "string" && (!minAt || bucket.firstAt < minAt)) {
      minAt = bucket.firstAt;
    }
    if (typeof bucket.lastAt === "string" && (!maxAt || bucket.lastAt > maxAt)) {
      maxAt = bucket.lastAt;
    }
  }

  return {
    source: "rw quality latency",
    ok: true,
    window: minAt && maxAt ? `${minAt} .. ${maxAt}` : "全部 confirmed 桶",
    denominator: totalSamples,
    bucketCount: buckets.length,
    byClientAction: topEntries(byClientAction, totalSamples, 12),
    jankSummaryCount: Array.isArray(res.data?.jankSummaries) ? res.data.jankSummaries.length : 0,
    coverageGap,
  };
}

function summarizeQuickInputs(res) {
  const coverageGap = "仅记录快捷指令使用，不含自由输入";
  if (!res.ok) {
    return { source: "rw quick-input list", ok: false, error: res.error, coverageGap };
  }
  const items = Array.isArray(res.data?.items) ? res.data.items : Array.isArray(res.data) ? res.data : [];
  let totalUses = 0;
  const sorted = [...items].sort((a, b) => Number(b?.useCount ?? 0) - Number(a?.useCount ?? 0));
  for (const item of items) {
    const u = Number(item?.useCount ?? 0);
    if (Number.isFinite(u) && u > 0) totalUses += u;
  }

  return {
    source: "rw quick-input list",
    ok: true,
    window: `历史累计 (${items.length} 条配置)`,
    denominator: totalUses,
    itemCount: items.length,
    topItems: sorted.slice(0, 6).map((item) => ({
      title: item.title,
      useCount: Number(item.useCount ?? 0),
      source: item.source ?? "unknown",
      backgroundRuntime: item.backgroundRuntime ?? null,
    })),
    coverageGap,
  };
}

function summarizeScheduledTasks(res) {
  const coverageGap = "定时任务性能与晚启延迟归下阶段重点，本报告仅反映配置规模与分布";
  if (!res.ok) {
    return { source: "rw scheduled-task list", ok: false, error: res.error, coverageGap };
  }
  const items = Array.isArray(res.data?.items) ? res.data.items : Array.isArray(res.data) ? res.data : [];
  const providers = new Map();
  let enabledCount = 0;
  for (const item of items) {
    if (item?.enabled !== false) enabledCount += 1;
    increment(providers, item?.provider || "unknown");
  }
  return {
    source: "rw scheduled-task list",
    ok: true,
    window: "当前配置快照",
    denominator: items.length,
    enabledCount,
    providers: topEntries(providers, items.length, 6),
    coverageGap,
  };
}

function formatMarkdown(report) {
  const lines = [
    `# Runweave 真实使用分布快照 (${report.collectedAt})`,
    "",
    "| 数据源 | 时间窗 / 口径 | 观测结果（含分母） | 覆盖缺口 |",
    "| --- | --- | --- | --- |",
  ];

  const { terminals, activitySources, activityFacts, qualityLatency, quickInputs, scheduledTasks } = report.sources;

  if (terminals.ok) {
    const cmds = terminals.activeCommands.slice(0, 4).map((e) => `${e.key}:${e.count}`).join(", ");
    lines.push(
      `| \`${terminals.source}\` | ${terminals.window} | 在线 **${terminals.denominator}** 个（${terminals.projectCount} 项目，单面板 ${terminals.singlePaneCount}/${terminals.denominator}）；命令：${cmds || "无"} | ${terminals.coverageGap} |`,
    );
  } else {
    lines.push(`| \`${terminals.source}\` | — | 采集失败: ${terminals.error} | ${terminals.coverageGap} |`);
  }

  if (activitySources.ok) {
    const surf = Object.entries(activitySources.bySurface)
      .map(([k, v]) => `${k}: ${v.boots} boots / ${v.facts} facts`)
      .join("; ");
    lines.push(
      `| \`${activitySources.source}\` | ${activitySources.window} | 累计 **${activitySources.totalFacts}** 条事实（${surf || "无"}） | ${activitySources.coverageGap} |`,
    );
  } else {
    lines.push(`| \`${activitySources.source}\` | — | 采集失败: ${activitySources.error} | ${activitySources.coverageGap} |`);
  }

  if (activityFacts.ok) {
    const top = activityFacts.eventNames
      .slice(0, 4)
      .map((e) => `${e.key} ${e.count} (${e.sharePct}%)`)
      .join(", ");
    lines.push(
      `| \`${activityFacts.source}\` | ${activityFacts.window} | 分母 **${activityFacts.denominator}** 条；Top: ${top || "无"} | ${activityFacts.coverageGap} |`,
    );
  } else {
    lines.push(`| \`${activityFacts.source}\` | — | 采集失败: ${activityFacts.error} | ${activityFacts.coverageGap} |`);
  }

  if (qualityLatency.ok) {
    const top = qualityLatency.byClientAction
      .slice(0, 6)
      .map((e) => `${e.key} ${e.count} (${e.sharePct}%)`)
      .join(", ");
    lines.push(
      `| \`${qualityLatency.source}\` | ${qualityLatency.window} | confirmed 分母 **${qualityLatency.denominator}** 条；${top || "无"} | ${qualityLatency.coverageGap} |`,
    );
  } else {
    lines.push(`| \`${qualityLatency.source}\` | — | 采集失败: ${qualityLatency.error} | ${qualityLatency.coverageGap} |`);
  }

  if (quickInputs.ok) {
    const top = quickInputs.topItems
      .slice(0, 4)
      .map((e) => `${e.title} (${e.useCount}, ${e.source})`)
      .join(", ");
    lines.push(
      `| \`${quickInputs.source}\` | ${quickInputs.window} | 总计 **${quickInputs.denominator}** 次；Top: ${top || "无"} | ${quickInputs.coverageGap} |`,
    );
  } else {
    lines.push(`| \`${quickInputs.source}\` | — | 采集失败: ${quickInputs.error} | ${quickInputs.coverageGap} |`);
  }

  if (scheduledTasks.ok) {
    const prov = scheduledTasks.providers.map((e) => `${e.key}:${e.count}`).join(", ");
    lines.push(
      `| \`${scheduledTasks.source}\` | ${scheduledTasks.window} | 共 **${scheduledTasks.denominator}** 个（启用 ${scheduledTasks.enabledCount}）；${prov || "无"} | ${scheduledTasks.coverageGap} |`,
    );
  } else {
    lines.push(`| \`${scheduledTasks.source}\` | — | 采集失败: ${scheduledTasks.error} | ${scheduledTasks.coverageGap} |`);
  }

  return `${lines.join("\n")}\n`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [
    terminalsRes,
    activitySourcesRes,
    activityFactsRes,
    qualityLatencyRes,
    quickInputsRes,
    scheduledTasksRes,
  ] = await Promise.all([
    runRwJson(["terminal", "list"]),
    runRwJson(["activity", "sources"]),
    runRwJson(["activity", "facts", "--limit", String(args.factsLimit)]),
    runRwJson(["quality", "latency"]),
    runRwJson(["quick-input", "list"]),
    runRwJson(["scheduled-task", "list"]),
  ]);

  const report = {
    schemaVersion: 1,
    collectedAt: new Date().toISOString(),
    sources: {
      terminals: summarizeTerminals(terminalsRes),
      activitySources: summarizeActivitySources(activitySourcesRes),
      activityFacts: summarizeActivityFacts(activityFactsRes, args.factsLimit),
      qualityLatency: summarizeQualityLatency(qualityLatencyRes),
      quickInputs: summarizeQuickInputs(quickInputsRes),
      scheduledTasks: summarizeScheduledTasks(scheduledTasksRes),
    },
  };

  if (args.out) {
    const resolved = path.isAbsolute(args.out)
      ? args.out
      : path.join(REPO_ROOT, args.out);
    await mkdir(path.dirname(resolved), { recursive: true });
    await writeFile(resolved, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatMarkdown(report));
  }
}

await main();
