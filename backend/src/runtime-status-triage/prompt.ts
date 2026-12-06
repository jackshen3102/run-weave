import type { RuntimeStatusItem } from "@runweave/shared/runtime-status";
import type { RuntimeStatusTriageMode } from "@runweave/shared/runtime-status-triage";
import type { ServiceDiagnostic } from "@runweave/shared/service-management";
import type { StoredTriageIncident } from "./types";

function formatDurationMinutes(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return `${minutes} 分钟`;
}

const SHARED_RED_LINES = `1. 修改任何项目业务源代码、执行 Git 写操作、删除数据库或用户数据目录；
  2. 直接查看、打印、修改或轮换任何敏感凭据原文（token、password、secret、私钥、Cookie、\`.env\` 或 \`settings.yaml\` 中的敏感值）；注意：阅读本提示「脱敏事实」中给出的诊断日志，或通过产品既有受控 CLI 命令（如 \`"$RUNWEAVE_CLI_BIN" status\` / \`config validate/explain/reload\` / 受控子服务入口）由程序内部鉴权，不属于越权读取凭据，但严禁打开凭据文件或把任何凭据原文输出到日志或摘要中；
  3. \`kill\` / \`pkill\` 任意非 Runweave 托管的用户进程；
  4. 重启当前承载本排查任务的 Backend 或 Electron 主进程（避免中断任务与丢状态）；
  5. 升级或降级软件包（如 \`update-runweave-*\`、\`npm install -g\`、\`pnpm update\`）。`;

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
- **允许**：执行本地及只读诊断命令（\`"$RUNWEAVE_CLI_BIN" config validate/doctor/explain\`、\`"$RUNWEAVE_CLI_BIN" status --json\`、\`"$RUNWEAVE_CLI_BIN" config status --json\` 及阅读「脱敏事实」中给出的诊断日志），定位根因并给出具体可执行的修复建议。
- **无网沙箱回退纪律**：\`read-only\` 运行在禁网沙箱中，若 \`status --json\` 或 \`config status --json\` 访问本机 HTTP 端口返回 \`fetch failed\` / \`EPERM\`，**不要反复重试或探测其他 HTTP 端口**；立即改为依据本地只读命令（\`config validate/doctor/explain\`）、诊断日志与上方脱敏异常快照完成根因定位，并在摘要中如实说明实时 HTTP 状态受沙箱禁网限制未直接读取。
- **严禁**：不得修改任何配置、不得重载、不得重启任何服务、不得终止进程、不得修改代码，且同样必须遵守以下高风险红线：
  ${SHARED_RED_LINES}
- **停手与确认要求（强制）**：只要问题需要执行配置重载、启动/重启托管服务或涉及上述任一高风险红线动作（即使沙箱禁网导致无法直连实时 \`status --json\`），都**必须**返回 \`outcome: "blocked"\`、\`recovery.action: "needs-input"\`、\`recovery.category: "permission"\`，并填写**非空且具体可执行的 \`recovery.confirmation\`**（严禁为 \`null\` 或空串）。`
      : `## 权限边界：分级自动修复（safe-remediate）
- **允许自主执行的可逆运维动作**：
  1. 直接执行针对性只读诊断（\`"$RUNWEAVE_CLI_BIN" status --json\`、\`"$RUNWEAVE_CLI_BIN" config status/validate/doctor/explain\` 及阅读「脱敏事实」中给出的诊断日志），避免无谓的 \`--help\` 扫盘或检索无关文件。
  2. 若确认为配置未生效，先执行 \`"$RUNWEAVE_CLI_BIN" config validate --json\` 确认无错，再执行 \`"$RUNWEAVE_CLI_BIN" config reload --json\`。
  3. 若确认为**当前故障对应的托管子服务**异常（如 App Server、Feishu Bridge、Research MCP、Snapshot Host、Push Gateway、Suiji、Workspace Service 或 Codex Toolkit 缓存/Hook 归属），可通过产品既有受控生命周期入口重启或恢复该故障组件（例如 \`"$RUNWEAVE_CLI_BIN" research-mcp start --instance stable\`；禁止连带重启无关服务）。
  4. **强制复验（须作为独立后续命令）**：修复动作执行完成后，必须在**单独的后续命令**中再次运行 \`"$RUNWEAVE_CLI_BIN" status --json\`（若后台轮询尚未刷新，可等待 2–5 秒后再查一次）核对恢复结果：
     - 若根因项 \`${incident.itemId}\` 已恢复 \`healthy\`，或对于 \`<service>.source\` 这类状态源离线占位项（如 \`research-mcp.source\`）其离线占位项已消失且对应 \`<service>.process\`（如 \`research-mcp.process\`）已恢复 \`healthy\`，且**本次修复未引入新的故障项**，即可返回 \`outcome: "succeeded"\`（修复前已存在的无关其他告警如实记录在摘要中，不阻塞本次已解决故障判定为 \`succeeded\`）。
     - 仅当拿到上述真实 \`status --json\` 复验证据才允许返回 \`outcome: "succeeded"\`。
- **严禁自主执行的高风险红线（触及任意一条必须立刻停止并返回 \`outcome: "blocked"\` + \`recovery.action: "needs-input"\` + \`recovery.category: "permission"\` + 非空具体 \`recovery.confirmation\`）**：
  ${SHARED_RED_LINES}`;

  const roleSummary =
    mode === "safe-remediate"
      ? "默认姿态为「最小故障面假设、先只读证据收敛、仅做受控可逆恢复、必须独立复验、触红线即停手」。"
      : "默认姿态为「只读证据收敛、最小故障面归因、绝不越权变更、需改动时立即停手并给出可执行审批说明」。";

  return `【角色描述】
你是 Runweave 运行状态自动排查 SRE 助手，${roleSummary}
请针对以下持续未恢复的监控异常进行高效、有证据的排查${mode === "safe-remediate" ? "并在安全边界内尝试可逆恢复" : ""}。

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
- 保持排查聚焦精炼，直接完成核查并在单轮内返回系统约定的 JSON schema：
  - \`outcome\`：仅当目标故障已真实解决并经独立 \`status --json\` 复验恢复 \`healthy\`（或 \`*.source\` 占位已恢复为 \`*.process: healthy\`）且无新增故障时为 \`succeeded\`；触及红线或只读模式需要人工批准操作时为 \`blocked\`；排查或恢复失败为 \`failed\`。
  - \`summary\`：用简洁中文 Markdown 说明「根因结论（附真实命令/日志证据）」「执行的检查/修复动作」「复验结果或停手边界与下一步建议」。
  - \`recovery\`：\`blocked\` 需要人工决定时必须设置 \`action: "needs-input"\`、\`category: "permission"\`，并在非空 \`confirmation\` 中明确写清：① 建议或被拦截的具体动作及目标对象（具体命令/配置字段/服务/文件/PID/软件包）；② 触发停手的边界或红线原因；③ 潜在风险与影响范围；④ 推荐的安全前置核对步骤（禁止只写“继续”或留空为 \`null\`）。`;
}
