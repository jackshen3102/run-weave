# Runtime Status 监控异常 AI 自动排查与分级自愈实施计划

> **一句话目标与成功表现**：当 Runweave 节点上的 Runtime Status 根因异常（默认仅 `error`，可选包含 `warning`）持续超过设定宽限期（默认 10 分钟，可配置）仍未自行恢复时，Backend 自动拉起受控后台 AI 排查任务，在分级权限边界内完成诊断或可逆运维修复并复验；自动恢复后用户无需介入，仅在触及高风险红线需确认或多次尝试仍未恢复时通知人工并直达排查详情。

- **需求来源**：随记任务 `9580adb8-7526-4ff2-99de-cbf1d2e5a053`（含后续补充的右侧运行状态抽屉 UI/交互聚焦重构要求）
- **计划粒度**：L2–L3 混合（状态机、权限安全边界、并发/防风暴与持久化采用 L3 级明确契约；常规 UI/路由胶水代码采用 L2 级结构化约束）
- **可视化交互原型**：[docs/prototypes/runtime-status-redesign/index.html](../prototypes/runtime-status-redesign/index.html)（含改造前后对比、3-Tab 抽屉交互演示与源码映射）
- **配套测试计划**：[runtime-status-ai-triage.testplan.yaml](../testing/platform/runtime-status-ai-triage.testplan.yaml)

---

## 1. 目标与非目标

### 目标

1. **Runtime Status 持续异常监控状态机**：在 Backend 侧周期观测 `RuntimeStatusRegistry` 快照，按根因项精确追踪异常持续时长，实现可配置的单阶段延迟触发（默认 10 分钟），并内置启动预热、短时恢复防抖（flapping guard）、上游 `blocked` 过滤与同源合并。
2. **防循环与防风暴保护**：全局单并发自动排查、单事件周期内有限重试 + 指数退避冷却、滚动 24 小时总配额上限、跨重启持久化冷却与配额账本，以及按事件/按项静默（snooze/ignore）。
3. **分级自动修复（`read-only` / `safe-remediate`）**：复用现有 `scheduled-tasks` 后台 Codex 执行器与结构化结果合同，允许在 `safe-remediate` 模式下执行可逆运维恢复并二次复验；涉及源码修改、凭据变更、杀非托管进程、升级安装或重启当前 Backend 自身时必须停下并返回 `needs-input` + `confirmation` 等待人工确认。
4. **可观测与低打扰交付**：在运行状态面板展示每个异常项的倒计时、排查进展、自动修复结果和手动操作入口（立即排查/静默/查看详情）；自动修复成功默认低打扰记录，需确认或升级时推送桌面与手机通知，点击直达 `/background-runs/:runId` 复用已有“允许并继续”与终端接管能力。

### 非目标（本阶段不做）

- **不覆盖 System Monitor 资源告警（高耗电/4 GiB 内存）与 Device Monitor 低电量告警**：保持各自独立边界，不自动终止用户进程。
- **不处理 Backend 自身完全宕机或进程挂死**：本检测器运行在 Backend 内，Backend 不可达由外部 launchd/systemd/Electron 守护处理，不引入额外独立看门狗进程。
- **不做两阶段升级（异常即刻触发只读 + 10 分钟再升级）**：采用已对齐的单阶段延迟触发，避免短暂抖动空耗模型额度。
- **不修改既有 Runtime Status owner 健康判定逻辑与协议枚举**：不侵入 `RuntimeStatusReport` 生产端，不自动修改用户业务代码仓库，也不新增单元测试文件（遵循仓库 `AGENTS.md` 约束）。

---

## 2. 总体架构与数据流

```text
RuntimeStatusRegistry (现有只读快照源)
        │ 每 15s 轮询 getSnapshot() + serviceManagementSnapshot()
        ▼
RuntimeStatusTriageService (backend/src/runtime-status-triage/)
  ├── 启动预热 (60s) & 根因过滤 (跳过上游已异常的 blocked)
  ├── 状态机与防抖 (observing → dispatching → triaging → cooldown/awaiting_confirmation/escalated/resolved)
  ├── 同源合并 & 全局单并发 & 24h 配额 & 跨重启持久化 (state.json, 0600)
  └── Prompt Builder (脱敏快照 + 候选配置域 + 分级权限白名单/红线 + runweave-management 规范)
        │ createRuntimeStatusTriageRun()
        ▼
ScheduledTaskSubsystem (现有 SQLite 队列 + Codex headless 执行器)
  ├── 私有隔离工作目录 (task-workspace, 不挂用户业务仓库)
  ├── 复用结构化输出 (outcome / summary / reason / recovery.confirmation)
  └── 复用 /background-runs/:runId 详情、人工回复续接与终端接管
        │ Run 终态回读 + 二次状态复验 (60s 观察窗)
        ▼
RuntimeStatusTriageService 推进事件状态 + ScheduledTaskAlerts (分级通知: 需确认/失败/升级强提醒)
```

---

## 3. 核心业务规则与状态机契约

### 3.1 监控范围与根因收敛

1. **关注级别过滤**：
   - `includeWarnings === false`（默认）：仅追踪 `runtimeStatusItemAttention(item.capabilityId, item.state) === "error"` 的项。
   - `includeWarnings === true`：追踪 `attention === "error" || attention === "warning"` 的项。
   - 始终忽略 `ignoredItemIds` 命中的项以及 `state` 为 `disabled` / `healthy` / `checking` 的项。
2. **上游 `blocked` 过滤**：
   - 复用 `@runweave/shared/runtime-status` 的依赖规则：当某条目 `state === "blocked"` 且 `item.dependsOn` 中存在当前快照里处于 `unhealthy` 或 `blocked` 的上游条目时，该条目不计为独立根因，不单独创建 Incident。
3. **启动预热期**：
   - `RuntimeStatusTriageService.start()` 记录 `startedAt`；在 `now - startedAt < 60_000` 期间仅采集不计入连续异常，避免桌面/子服务冷启动阶段误触发。
4. **同源合并派发（Source Coalescing）**：
   - 每个根因 `itemId` 独立维护观测计时；
   - 当某根因 `itemId` 满足触发条件（持续异常 ≥ `gracePeriodSeconds`）准备派发时，收集同一 `sourceId` 下当前所有满足关注级别的异常项作为同批关联上下文（`relatedItemIds`），**合并启动 1 个后台 AI Run**，并把同源未在 `triaging` 中的活跃 Incident 绑定到同一个 `activeRunId`，防止同一服务故障并发拉起多轮 AI。

### 3.2 Incident 状态迁移

```text
healthy
  │ 首次观测到异常 (error / 可选 warning)
  ▼
observing ──(连续 healthy ≥ 60s)──► resolved / healthy
  │ 异常累计时长 ≥ gracePeriodSeconds
  │ 且未静默、未超单并发、未超 24h 配额
  ▼
triaging (持有 activeRunId)
  ├── Run 结束且复验 60s 内恢复 healthy ──────────► resolved (记录 lastResolvedAt, 进入 5m 短防抖)
  ├── Run 返回 blocked + recovery.action=needs-input ► awaiting_confirmation (暂停自动重试, 强提醒)
  │     └── 用户回复继续 → triaging；或监控项连续 healthy ≥ 60s → resolved
  ├── Run 结束但仍异常 & attempts < maxAttempts ──► cooldown (退避: base * 2^(attempts-1))
  │     └── 冷却到期且仍异常 → triaging；冷却期间连续 healthy ≥ 60s → resolved
  └── Run 结束仍异常 & attempts ≥ maxAttempts ────► escalated (停止自动介入, 强提醒人工)
        └── 监控项连续 healthy ≥ 60s → resolved
```

**关键防抖与边界规则**：

- **短时闪断不重置计时（Flapping Guard）**：在 `observing` 状态中，若监控项短暂回到 `healthy` 但持续不足 `60s` 又恢复异常，**保留原 `firstUnhealthyAt`**；只有连续 `healthy` 满 `60s` 才结束本次异常周期。
- **冷却退避**：第 1 次未恢复等待 `cooldownMinutes`（默认 30 分钟），第 2 次起按 `min(cooldownMinutes * 2^(attempts-1), 240)` 分钟退避；默认 `maxAttemptsPerEpisode = 2`，耗尽后进入 `escalated` 不再自动触发，直至该项真正恢复并稳定 60 秒后新开周期。
- **全局并发与 24h 配额**：
  - 同一时刻最多 `1` 个处于 `triaging` 的 Run；若已有其他 Incident 正在排查，新到期 Incident 保持 `observing`（标记 `pendingReason: "concurrency_busy"`），待前一个 Run 结束后下一轮 tick 立即接棒（按 `firstUnhealthyAt` 最早优先）。
  - 滚动 24 小时内最多启动 `maxRunsPer24Hours`（默认 6）次自动排查（手动点击“立即排查”不计入自动触发阻断，但受单并发约束）；超限时标记 `rate_limited` 并发送一次提醒，不再静默重放。
- **跨重启恢复语义**：
  - `state.json` 原子写入（临时文件 + `fsync` + `rename`，目录 `0700`，文件 `0600`）。
  - 重启时：`observing` 项重置 `firstUnhealthyAt = null`（重新观测，防止电脑休眠/关机 2 小时被算作持续故障）；`triaging` 项查询 `ScheduledTaskStore.getRun(activeRunId)`，若 Run 已结束或因重启变为 `interrupted`，立即同步状态进入 `cooldown` / `resolved` / `awaiting_confirmation`；`cooldown`、`snoozedUntil`、`escalated`、`recentRunTimestamps` 跨重启保留。

### 3.3 分级自动修复权限与安全边界

| 模式                     | 底层 `executionPolicy`                                                         | 允许的动作                                                                                                                                                                                                                                                                                                                             | 必须停下并请求人工确认的红线                                                                                                                                                                                                                                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `read-only`              | `sandbox`                                                                      | 仅只读诊断：`rw status --json`、`rw config status/validate/doctor/explain`、读取对应组件日志；输出根因、证据与修复步骤                                                                                                                                                                                                                 | 任何写配置、reload、重启服务、进程操作均禁止执行；若需修复，输出 `outcome: "blocked"`、`recovery.action: "needs-input"` 与清晰 `confirmation`                                                                                                                                                                                                                |
| `safe-remediate`（默认） | `full-access`（仅当用户显式开启本能力且本机 Codex 探测支持时可用，不静默降级） | 上述只读诊断 + **可逆运维恢复**：1) `rw config validate` & `rw config reload`；2) 通过产品既有生命周期入口重启**故障对应的托管子服务**（App Server、Feishu Bridge、Research MCP、Snapshot Host、Push Gateway、Suiji、Workspace Service）或修复 Codex Toolkit 缓存/Hook 归属；3) **修复后必须复验** `rw status --json` 确认为 `healthy` | 1) 修改任何业务源码、Git 写操作、删除数据库或数据目录；2) 读取/修改/轮换任何敏感凭据（token/password/secret/私钥）；3) `kill`/`pkill` 非 Runweave 托管用户进程；4) 重启当前承载本排查任务的 Backend 或 Electron 主进程；5) 升级/降级软件包。触及红线必须停止操作并返回 `outcome: "blocked"`、`recovery.action: "needs-input"` 及具体 `recovery.confirmation` |

**额外硬约束**：

- **默认关闭**：`runtimeStatusTriage.enabled` 默认 `false`，升级后不会未经用户同意自动消耗 Codex 额度或重启服务。
- **模型必须显式配置**：启用前须配置有效 `runtimeStatusTriage.model`（与 `scheduledTasks.quickInputDefaults.model` 同模式，使用 `probeCodexCatalog` 校验）；未配置时在 `GET /api/runtime-status/triage` 返回明确 `readiness: "model_required"`，并在前端提示配置。
- **工作目录隔离**：排查任务强制使用 `task-workspace` 私有空目录，不挂载任何用户项目目录作为 `cwd`。
- **快照脱敏**：注入 Prompt 的状态项仅来自已脱敏的 `RuntimeNodeStatusSnapshot` 与 `ServiceDiagnostic`（不含凭据、终端内容、完整环境变量）。
- **人工确认闭环**：用户通过 `/background-runs/:runId` 点击「允许并继续」或输入明确回复时，走现有 `POST /api/scheduled-tasks/runs/:runId/continue` 恢复同一 Codex `threadId` 继续执行，同时 `RuntimeStatusTriageService` 将该 Incident 状态同步回 `triaging`。

---

## 4. 配置项与数据契约

### 4.1 新增配置键（`packages/shared/src/configuration/fields.ts`）

所有字段归属 `domain: "runtimeStatusTriage"`、`owner: "backend/runtime-status-triage"`、`apply: "reload"`、`storage: "settings.yaml"`：

| 配置键                                      | 类型            | 默认值             | `remote` | 约束与说明                                                                                                      |
| ------------------------------------------- | --------------- | ------------------ | -------- | --------------------------------------------------------------------------------------------------------------- |
| `runtimeStatusTriage.enabled`               | `boolean`       | `false`            | `true`   | 是否启用运行状态异常 AI 自动排查                                                                                |
| `runtimeStatusTriage.mode`                  | `string`        | `"safe-remediate"` | `false`  | 权限档位：`read-only` 或 `safe-remediate`（涉及本机执行权限，限制本地配置或按现有安全策略校验，不放开远端提权） |
| `runtimeStatusTriage.includeWarnings`       | `boolean`       | `false`            | `true`   | 是否把 `warning` 级别项纳入自动排查                                                                             |
| `runtimeStatusTriage.gracePeriodSeconds`    | `integer`       | `600`              | `true`   | 异常持续满多少秒后触发 AI（`60..3600`）                                                                         |
| `runtimeStatusTriage.cooldownMinutes`       | `integer`       | `30`               | `true`   | 未恢复时的首次冷却分钟数（`5..1440`）                                                                           |
| `runtimeStatusTriage.maxAttemptsPerEpisode` | `integer`       | `2`                | `true`   | 单次连续异常周期内最多自动介入次数（`1..5`）                                                                    |
| `runtimeStatusTriage.maxRunsPer24Hours`     | `integer`       | `6`                | `true`   | 滚动 24 小时全局自动排查上限（`1..24`）                                                                         |
| `runtimeStatusTriage.model`                 | `string`        | `null`             | `true`   | 排查使用的 Codex 模型（附 `modelSelection` 元数据关联 `effort`）                                                |
| `runtimeStatusTriage.effort`                | `string`        | `null`             | `true`   | 推理强度                                                                                                        |
| `runtimeStatusTriage.ignoredItemIds`        | `array<string>` | `[]`               | `true`   | 永久跳过自动排查的 `RuntimeStatusItem.id` 列表                                                                  |

> **注意**：`runtimeStatusTriage.mode` 设为 `remote: false`（与 `backend.taskSupervision.enabled`、`storage.*` 一致，防止远端会话单方面把只读模式提升为 `safe-remediate`）。修改 `fields.ts` 后必须运行 `pnpm configuration:docs` 并通过 `pnpm configuration:check`。

### 4.2 共享 DTO（`packages/shared/src/monitoring/runtime-status-triage.ts`）

导出路径建议加入 `packages/shared/package.json#exports`（`./runtime-status-triage`）：

```ts
export type RuntimeStatusTriageMode = "read-only" | "safe-remediate";

export type RuntimeStatusTriageIncidentState =
  | "observing"
  | "triaging"
  | "awaiting_confirmation"
  | "cooldown"
  | "escalated"
  | "resolved"
  | "snoozed";

export type RuntimeStatusTriageReadiness =
  | "ready"
  | "disabled"
  | "model_required"
  | "provider_unavailable"
  | "policy_unavailable";

export interface RuntimeStatusTriageIncident {
  id: string;
  itemId: string;
  relatedItemIds: string[];
  sourceId: string;
  capabilityId: RuntimeStatusCapabilityId;
  label: string;
  attention: "warning" | "error";
  state: RuntimeStatusTriageIncidentState;
  firstUnhealthyAt: number;
  lastUnhealthyAt: number;
  lastSummary: string;
  graceDeadlineAt: number;
  attempts: number;
  maxAttempts: number;
  nextEligibleAt: number | null;
  snoozedUntil: number | null;
  snoozeUntilRecovered: boolean;
  activeRunId: string | null;
  lastRunId: string | null;
  lastRunOutcome: "succeeded" | "blocked" | "failed" | null;
  lastRunSummary: string | null;
  confirmation: string | null;
  pendingReason: "concurrency_busy" | "rate_limited" | null;
  resolvedAt: number | null;
  updatedAt: number;
}

export interface RuntimeStatusTriageSnapshot {
  protocolVersion: 1;
  revision: number;
  generatedAt: number;
  readiness: RuntimeStatusTriageReadiness;
  readinessMessage: string | null;
  policy: {
    enabled: boolean;
    mode: RuntimeStatusTriageMode;
    includeWarnings: boolean;
    gracePeriodSeconds: number;
    cooldownMinutes: number;
    maxAttemptsPerEpisode: number;
    maxRunsPer24Hours: number;
    model: string | null;
    effort: string | null;
    ignoredItemIds: string[];
  };
  quota: {
    usedInLast24Hours: number;
    limitPer24Hours: number;
    activeTriageCount: number;
  };
  incidents: RuntimeStatusTriageIncident[];
}
```

### 4.3 `ScheduledTaskOrigin` 扩展（`packages/shared/src/scheduled-tasks/types.ts`）

```ts
export interface ScheduledRuntimeStatusTriageOrigin {
  kind: "runtime-status-triage";
  incidentId: string;
  itemId: string;
  sourceId: string;
  capabilityId: RuntimeStatusCapabilityId;
  attention: "warning" | "error";
  mode: RuntimeStatusTriageMode;
}

export type ScheduledTaskOrigin =
  | ScheduledQuickInputOrigin
  | ScheduledRuntimeStatusTriageOrigin;
```

### 4.4 Backend HTTP API（挂在 `/api/runtime-status/triage`，复用 `requireAuth` + `no-store`）

| 接口                                                        | 方法   | 请求体 / 约束                                                         | 行为与错误码                                                                                                                                  |
| ----------------------------------------------------------- | ------ | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/runtime-status/triage`                                | `GET`  | 无                                                                    | 返回 `RuntimeStatusTriageSnapshot`（含当前生效策略、就绪态、24h 配额、活跃与最近 50 条事件）                                                  |
| `/api/runtime-status/triage/incidents/:incidentId/trigger`  | `POST` | Header `Idempotency-Key`（必填）；Body `{ expectedRevision: number }` | 立即跳过宽限/冷却启动一次排查；并发忙返回 `409 triage_busy`，就绪未满足返回 `409 triage_not_ready`，revision 冲突返回 `409 revision_conflict` |
| `/api/runtime-status/triage/incidents/:incidentId/snooze`   | `POST` | `{ expectedRevision: number, mode: "1h" \| "until-recovered" }`       | 暂停该项自动排查；冲突 `409`                                                                                                                  |
| `/api/runtime-status/triage/incidents/:incidentId/unsnooze` | `POST` | `{ expectedRevision: number }`                                        | 恢复自动排查                                                                                                                                  |
| `/api/runtime-status/triage/incidents/:incidentId/dismiss`  | `POST` | `{ expectedRevision: number }`                                        | 将 `resolved` / `escalated` 事件标记为已确认归档；活跃 `triaging` 事件拒绝 `409`                                                              |

---

## 5. 分步实施任务清单

### 任务 1：共享协议与配置字段定义（`packages/shared`）

- **新建文件**：
  - `packages/shared/src/monitoring/runtime-status-triage.ts`：定义 DTO、状态枚举、纯函数（如 `selectRootCauseAnomalyItems(snapshot, includeWarnings, ignoredItemIds)`，确保后端状态机与前端展示复用同一根因筛选规则）。
- **修改文件**：
  - `packages/shared/package.json`：导出 `./runtime-status-triage`。
  - `packages/shared/src/scheduled-tasks/types.ts`：将 `ScheduledTaskConfig.origin` 扩展为 `ScheduledTaskOrigin` 联合类型，增加 `ScheduledRuntimeStatusTriageOrigin`。
  - `packages/shared/src/configuration/fields.ts` 与配置校验规则（`packages/shared/src/configuration/` 对应约束定义）：注册 `runtimeStatusTriage.*` 10 个字段及枚举/整数范围约束。
- **验证方式**：
  - 运行 `pnpm configuration:docs && pnpm configuration:check` 确认生成文档与校验通过；
  - 运行 `pnpm --dir packages/shared run typecheck` 与 `pnpm architecture:check` 零报错。

### 任务 2：复用 `scheduled-tasks` 支持 `runtime-status-triage` 内部运行

- **修改文件**：
  - `backend/src/scheduled-tasks/storage/validation.ts`：校验 `origin` 联合类型，允许 `kind: "runtime-status-triage"`。
  - `backend/src/scheduled-tasks/storage/worker-protocol.ts`、`backend/src/scheduled-tasks/storage/sqlite-worker.ts`、`backend/src/scheduled-tasks/storage/database.ts`、`backend/src/scheduled-tasks/storage/store.ts`：新增 `createRuntimeStatusTriageRun(task, idempotencyKey, requestHash)`，以 `incidentId` 幂等去重、使用 `task-workspace` 私有目录、同 `incidentId` 有未结束运行时返回 `run_busy:<runId>`。
  - `backend/src/scheduled-tasks/service.ts`：
    - `list()` 过滤掉 `task.origin?.kind === "quick-input" || task.origin?.kind === "runtime-status-triage"`，防止污染用户定时任务列表；
    - 暴露内部调用方法 `startRuntimeStatusTriageRun(...)`（校验 Codex provider、model catalog、executionPolicy 能力，禁止静默降级，并触发 `runtime.wake()`）。
  - `backend/src/device-monitor/scheduled-task-alerts.ts`：对 `origin?.kind === "runtime-status-triage"` 按分级降噪策略投递推送——`blocked` / `failed` 必推（正文含异常项名称与原因摘要），`completed + succeeded` 默认静默不打扰（或仅在后续按需配置）。
- **验证方式**：
  - `pnpm --dir backend run typecheck` 通过；
  - `pnpm scheduled-tasks:verify-runtime` 既有运行合同不回归。

### 任务 3：Backend `RuntimeStatusTriage` 核心状态机、存储与 Prompt 构造

- **新建目录**：`backend/src/runtime-status-triage/`
  - `types.ts`：持久化 schema 与内部时钟/依赖接口（支持注入 clock、pollIntervalMs、startupWarmupMs 便于隔离验证）。
  - `store.ts`：`<browserProfileDir>/runtime-status-triage/state.json` 的 0700/0600 原子读写、并发串行更新队列与跨重启迁移/恢复逻辑。
  - `policy.ts`：读取 `configuration()` 中的 `runtimeStatusTriage.*`（热加载 `apply: "reload"`）、核对 Codex 能力与模型目录，产出 `readiness` 状态。
  - `prompt.ts`：构造脱敏的排查 Prompt（含当前根因项、同源关联项、候选配置域、持续时长、历史轮次摘要、`$RUNWEAVE_CLI_BIN` 指引、`runweave-management` 诊断流程、`read-only`/`safe-remediate` 白名单与红线、以及强制复验与 `recovery.confirmation` 要求）。
  - `service.ts`：`RuntimeStatusTriageService`，实现 15s 轮询 tick（single-flight）、60s 启动预热、60s 恢复防抖、同源合并、单并发排队、24h 配额、Run 终态同步、复验判定与优雅 `dispose()`（取消 timer 并等待在途 tick 与落盘排空）。
- **修改文件**：
  - `backend/src/routes/runtime-status.ts` 与 `backend/src/routes/registration/runtime-status.ts`：挂载 `/api/runtime-status/triage` 及 4 个操作端点（严格 zod 输入校验、`expectedRevision` CAS、`Idempotency-Key` 校验）。
  - `backend/src/bootstrap/runtime-services.ts` 与 `backend/src/bootstrap/runtime-services-contract.ts`：在 `runtimeStatus` 与 `scheduledTasks` 之后装配 `RuntimeStatusTriageService`，挂入 `resources.defer` 并在 `services.start()` 启动。
- **验证方式**：
  - 新建隔离验证脚本 `scripts/verify/runtime-status-triage/run.mjs`（不写入单元测试文件，沿用 `scripts/verify/device-monitor/run.mjs` 与 `scripts/verify/resource-monitor/index.mts` 仓库模式），使用缩短的宽限/冷却计时器与受控假异常报告（如通过 `PUT /api/runtime-status/reports/feishu-bridge` + 可控 mock provider 或受控故障注入）验证：
    1. 未满宽限期自愈不触发；
    2. 短暂恢复 <60s 再异常不重置计时；
    3. 满宽限期自动触发且同源多异常仅合并 1 次 Run；
    4. `read-only` / `safe-remediate` 权限映射与能力不足拒绝；
    5. 未恢复进入退避冷却、达 `maxAttemptsPerEpisode` 升级 `escalated`、24h 配额超限阻断；
    6. `blocked + needs-input` 暂停自动重试；
    7. 重启后 `observing` 重置计时、`cooldown`/`quota` 保留；
    8. `snooze` / `unsnooze` / 手动 `trigger` / `dismiss` 与 revision 冲突 `409`。

### 任务 4：右侧运行状态抽屉 UI 重构、AI 排查展示与设置入口（`frontend/`）

> **UI 重构原则**：异常置顶、一处真相、渐进披露、低频移走。消除现抽屉把同一批服务重复展示 3 遍（`RuntimeServices` + `RuntimeVersions` + `CapabilitySection`）以及把 `ConfigurationPanel` / `DesktopConfigurationStatus` 大表单堆在首屏的冗长问题，交互详见 [runtime-status-redesign 原型](../prototypes/runtime-status-redesign/index.html)。

- **新建文件**：
  - `frontend/src/services/runtime-status-triage.ts`：封装 `/api/runtime-status/triage` 的 GET 与 4 个 POST 请求（带连接 scope 与认证头）。
  - `frontend/src/features/runtime-status/use-runtime-status-triage.ts`：复用 React Query（连接切换自动隔离/取消，页面可见时 5–10s 刷新，隐藏时降频/暂停；旧 Backend 返回 404 时优雅降级）。
  - `frontend/src/features/runtime-status/triage-settings.tsx`：「运行异常 AI 自动排查」配置卡片（启用开关、模式选择与仅本机修改提示、是否含 Warning、宽限分钟数、冷却分钟数、最大自动次数、24h 配额、Codex 模型/推理强度级联选择器，走现有配置 CAS 保存 + reload）。
  - `frontend/src/features/runtime-status/triage-incident-card.tsx`：概览首屏的根因异常卡片，内嵌 AI 排查状态（倒计时进度条、排查中动态、待确认 `confirmation` 高亮引文、已升级提示）与操作按钮（「立即排查」「暂停 1h / 恢复」「查看实时进展 / 允许并继续 →」）。
- **修改文件**：
  - `frontend/src/components/runtime-status-panel.tsx`：
    1. **移除抽屉顶部重复的大配置表单**：不再在非 `embedded` 抽屉顶部渲染 `ConfigurationPanel` 与 `DesktopConfigurationStatus`（已在「设置 → 高级 / 桌面」存在），改为头部「自动排查设置」和底栏/版本 Tab 快捷跳转入口；
    2. **顶部紧凑节点切换条**：存在 2 个不同节点（本机 + 远程）时用分段切换替代纵向翻倍展示，单节点时保留合并后的节点标签与一键复制完整地址按钮（严格兼容 `RUI-001` / `RUI-002`）；
    3. **3-Tab 聚焦布局**：
       - **Tab 1「概览」（默认）**：顶部紧凑展示 AI 自愈状态条；有异常时只呈现需要关注的根因异常卡片（`error` 置顶，`warning` 其次，自动抑制下游 `blocked` 并标注影响数）+ 最近 AI 自动修复动态；全部健康时展示简洁绿色状态卡；
       - **Tab 2「能力与服务」**：将原 `RuntimeServices` 的运行版本与 `restart-required` 安装一致性直接融入能力域条目，移除首屏独立重复长列表；顶部提供 `已启用（默认）` / `仅异常与受阻` / `全部含停用` 过滤胶囊，默认隐藏 `disabled` 噪音并保持正常能力域折叠（保留 `data-runtime-status-*`、`data-runtime-service`、`data-runtime-installation` 测试锚点与 `RUI-005`/`RUI-009`/`RUI-013` 全部合同）；
       - **Tab 3「版本与环境」**：归位 `FrontendVersion` + `RuntimeVersions` 紧凑单行表（含待重启置顶提示与复制按钮）以及配置/桌面诊断入口卡；
    4. **固定紧凑底栏**：仅在本机节点存在时展示一行 `CPU / RAM → System Monitor`（兼容 `RUI-011` / `RUI-012`）。
  - `frontend/src/features/runtime-status/services.tsx`、`frontend/src/features/runtime-status/versions.tsx`：重构为服务元数据辅助与紧凑版本表格，消除多行 Build Hash 刷屏。
  - `frontend/src/features/scheduled-tasks/run-details-path.ts`：将 `origin?.kind === "runtime-status-triage"` 路由到 `/background-runs/:runId`。
  - `frontend/src/features/settings/pages/status.tsx`：在「设置 → 状态 → 运行状态」顶部挂入 `TriageSettings`，下方复用重构后的 `RuntimeStatusPanel (embedded)`。
  - `frontend/src/features/scheduled-tasks/use-quick-input-notifications.ts`（或独立 `use-triage-notifications.ts`）：对 `awaiting_confirmation` / `escalated` 事件弹出左下角紧凑提示与桌面通知（前台不弹系统通知，遵循既有 IPC 安全边界）。
- **注意约束**：
  - 稳定回调统一使用 `ahooks` 的 `useMemoizedFn`；
  - 对不支持 `/api/runtime-status/triage` 的旧 Backend（HTTP 404）优雅降级为不展示 AI 排查卡片，不影响重构后的运行状态面板与既有 `RUI-001`–`RUI-013` 全部行为。
- **验证方式**：
  - `pnpm --dir frontend run typecheck` 与 `pnpm --dir frontend run lint`；
  - 在隔离 Dev Session 中使用 `$toolkit:playwright-cli` 同时验收 [runtime-status-ai-triage.testplan.yaml](../testing/platform/runtime-status-ai-triage.testplan.yaml) 与既有 [runtime-status-panel.testplan.yaml](../testing/runbooks/runtime-status-panel.testplan.yaml) 回归。

### 任务 5：活文档更新与全仓静态门禁

- **修改文件**：
  - `docs/architecture/runtime-status.md`：新增「异常自动排查与分级自愈」小节，明确只读状态协议与外部消费边界、默认关闭策略及验收入口链接。
  - `docs/cli/service-management.md`：补充 `runtimeStatusTriage.*` 配置生效与诊断协作说明。
- **验证方式**：
  - 运行全量门禁：
    ```bash
    pnpm configuration:check
    pnpm architecture:check
    pnpm docs:check
    pnpm testplan:validate docs/testing/platform/runtime-status-ai-triage.testplan.yaml
    ```

---

## 6. 高风险点与缓解措施

| 风险                           | 潜在后果                                                        | 缓解措施                                                                                                                                                                                 |
| ------------------------------ | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **无限重启/排查风暴**          | 故障无法自愈时反复拉起 Codex，耗尽额度或反复重启服务造成雪崩    | 1) 默认 10 分钟宽限；2) 同源合并 + 全局单并发；3) 指数退避冷却 + 每周期默认最多 2 次后升级人工；4) 滚动 24h 硬配额且跨重启持久化                                                         |
| **AI 误触破坏性操作**          | 擅自改源码、删库、改凭据、杀用户应用或重启自身 Backend 导致断联 | 1) 默认关闭需显式开启；2) 独立 `task-workspace` 目录不挂代码仓库；3) `mode` 禁止远端修改；4) Prompt 明确白名单/红线 + 强制 `needs-input` 确认合同；5) 禁止重启当前承载自身任务的 Backend |
| **短时网络抖动或电脑休眠误报** | 刚唤醒电脑就把休眠时间计入 10 分钟故障，一唤醒就乱跑 AI         | 1) 启动 60s 预热；2) Backend 重启不沿用旧 `observing` 计时；3) 使用单调间隔检测时间跳跃（单次 tick 间隔 > 5 分钟视为休眠恢复，重置当前 `observing` 计时起点）                            |
| **越权修改或旧客户端兼容问题** | 远端绕过权限提权；旧 Backend 返回 404 导致状态面板崩溃          | 1) `mode` 设为 `remote: false`；2) 所有变更接口走 `requireAuth` + `expectedRevision` CAS；3) 前端对 404 降级，不阻断原状态查看                                                           |

---

## 7. 验收标准与执行入口

1. **静态与配置门禁**：`pnpm configuration:check`、`pnpm architecture:check`、`pnpm docs:check`、`pnpm testplan:validate docs/testing/platform/runtime-status-ai-triage.testplan.yaml` 及 `shared` / `backend` / `frontend` typecheck + lint 全部通过。
2. **Backend 隔离状态机与协议验证**：执行 `node scripts/verify/runtime-status-triage/run.mjs`，全部场景通过。
3. **端到端业务与 UI 验收**：按配套测试计划 [docs/testing/platform/runtime-status-ai-triage.testplan.yaml](../testing/platform/runtime-status-ai-triage.testplan.yaml) 在隔离 Dev Session 中通过 `$toolkit:run-test-cases` 与 `$toolkit:playwright-cli` 逐条取证。
