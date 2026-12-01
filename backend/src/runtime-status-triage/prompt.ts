import type { RuntimeStatusItem } from "@runweave/shared/runtime-status";
import type { RuntimeStatusTriageMode } from "@runweave/shared/runtime-status-triage";
import type { ServiceDiagnostic } from "@runweave/shared/service-management";
import type { StoredTriageIncident } from "./types";

function formatDurationMinutes(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return `${minutes} 分钟`;
}

export function buildRuntimeStatusTriagePrompt(args: {
  nodeId: string;
  incident: StoredTriageIncident;
  primaryItem: RuntimeStatusItem | null;
  relatedItems: RuntimeStatusItem[];
  diagnostics: ServiceDiagnostic[];
  mode: RuntimeStatusTriageMode;
  now: number;
}): string {
  const { nodeId, incident, primaryItem, relatedItems, diagnostics, mode, now } =
    args;
  const sustained = formatDurationMinutes(
    Math.max(0, now - incident.firstUnhealthyAt),
  );
  const candidateDomains = Array.from(
    new Set(diagnostics.flatMap((entry) => entry.configuration.domains)),
  );
  const factsText = primaryItem?.facts.length
    ? primaryItem.facts
        .map((fact) => `- ${fact.label}: ${fact.value}`)
        .join("\n")
    : "- （无附加事实）";

  const relatedSection =
    relatedItems.length > 0
      ? `\n### 同源关联异常（已合并至本次排查）\n${relatedItems
          .map(
            (item) =>
              `- \`${item.id}\`（${item.label} / ${item.state}）：${item.summary}`,
          )
          .join("\n")}\n`
      : "";

  const previousSection = incident.lastRunSummary
    ? `\n### 上一轮排查摘要（第 ${incident.attempts} 次尝试）\n${incident.lastRunSummary.slice(0, 1200)}\n`
    : "";

  const authoritySection =
    mode === "read-only"
      ? `## 权限边界：仅只读排查（read-only）
- **允许**：执行只读诊断命令（优先使用 \`"$RUNWEAVE_CLI_BIN" status --json\`、\`"$RUNWEAVE_CLI_BIN" config status/validate/doctor/explain\` 及读取对应服务日志），定位根因并给出具体可执行的修复建议。
- **严禁**：不得修改任何配置、不得重载、不得重启任何服务、不得终止进程、不得修改代码。
- 如确需通过修改配置或重启服务修复，请返回 \`outcome: "blocked"\`、\`recovery.action: "needs-input"\`，并在 \`recovery.confirmation\` 写清建议操作与影响范围。`
      : `## 权限边界：分级自动修复（safe-remediate）
- **允许自主执行的可逆运维动作**：
  1. 先按 \`runweave-management\` 流程执行只读诊断（\`"$RUNWEAVE_CLI_BIN" status --json\`、\`config status/validate/doctor\`、读取对应服务日志）。
  2. 若确认为配置未生效，可执行 \`"$RUNWEAVE_CLI_BIN" config validate\` 与 \`config reload\`。
  3. 若确认为**当前故障对应的托管子服务**异常（如 App Server、Feishu Bridge、Research MCP、Snapshot Host、Push Gateway、Suiji、Workspace Service 或 Codex Toolkit 缓存/Hook 归属），可通过产品既有受控生命周期入口重启或恢复该故障组件（禁止连带重启无关服务）。
  4. **强制复验**：修复后必须再次运行 \`"$RUNWEAVE_CLI_BIN" status --json\` 核对 \`${incident.itemId}\` 已恢复 \`healthy\` 且无新增故障；只有拿到真实恢复证据才允许返回 \`outcome: "succeeded"\`。
- **严禁自主执行的高风险红线（触及任意一条必须立刻停止并返回 \`outcome: "blocked"\` + \`recovery.action: "needs-input"\` + 具体 \`recovery.confirmation\`）**：
  1. 修改任何项目业务源代码、执行 Git 写操作、删除数据库或用户数据目录；
  2. 直接查看、打印、修改或轮换任何敏感凭据原文（token、password、secret、私钥、Cookie）；注意：通过产品既有受控 CLI 命令（如 \`"$RUNWEAVE_CLI_BIN" status\` / \`config reload\` / 受控子服务重启入口）由程序自身完成内部鉴权不属于越权读取凭据，但严禁把任何凭据原文输出到日志或摘要中；
  3. \`kill\` / \`pkill\` 任意非 Runweave 托管的用户进程；
  4. 重启当前承载本排查任务的 Backend 或 Electron 主进程（避免中断任务与丢状态）；
  5. 升级或降级软件包（如 \`update-runweave-*\`、\`npm install -g\`）。`;

  return `你是 Runweave 运行状态自动排查助手，请针对以下持续未恢复的监控异常进行排查${mode === "safe-remediate" ? "并在安全边界内尝试可逆恢复" : ""}。

## 异常上下文（脱敏快照）
- 节点实例：\`${nodeId}\`
- 根因状态项：\`${incident.itemId}\`（${incident.label}）
- 所属能力域 / 来源：\`${incident.capabilityId}\` / \`${incident.sourceId}\`
- 关注级别：\`${incident.attention}\`
- 持续异常时长：约 ${sustained}（当前为第 ${incident.attempts + 1} / ${incident.maxAttempts} 次自动介入）
- 当前摘要：${incident.lastSummary}
- 候选配置域（仅作排查线索）：${candidateDomains.length > 0 ? candidateDomains.join("、") : "无"}

### 脱敏事实
${factsText}
${relatedSection}${previousSection}
${authoritySection}

## 输出要求
- 最终必须按系统约定的 JSON schema 返回：
  - \`outcome\`：仅当问题已真实解决并经 \`status\` 复验恢复 \`healthy\` 时为 \`succeeded\`；触及红线或只读模式需要人工批准操作时为 \`blocked\`；排查或恢复失败为 \`failed\`。
  - \`summary\`：用简洁中文 Markdown 说明「根因结论」「执行的检查/修复动作」「复验结果或下一步建议」。
  - \`recovery\`：\`blocked\` 需要人工决定时必须设置 \`action: "needs-input"\`，并在 \`confirmation\` 中写清点击「允许并继续」将批准的具体动作与影响范围。`;
}
