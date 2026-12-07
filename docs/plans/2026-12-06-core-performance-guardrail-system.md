# Runweave 核心性能防劣化体系（评测 + 监控双闭环）实施计划

> **使用场景与成功表现**：在修复核心终端性能问题之前以及后续所有涉及终端渲染、输入、连接恢复和 Backend 热路径的迭代中，开发者与 Agent 先用统一的使用分布基线锚定核心负载，再通过「静态双层棘轮门禁 + 隔离离线预算基准 + 生产可观测闭环」验证改动；核心 P0/P1 性能退化在 PR 合入前被静态门禁和路径触发的预算基准拦截，合入后在真实使用中被独立 `perf-telemetry` 存储、`quality-workflow` 日报与每日大盘按明确阈值检出并拆解到具体阶段，且两端任意回滚均不破坏既有质量流水线。

---

## 1. 目标与非目标

### 目标（仅聚焦核心 P0/P1，确保可长期维持）

建立面向 **终端渲染、终端输入、连接/快照恢复、Backend 主线程与 tmux 热路径** 的四件套（1 份使用分布锚点 + 3 层防劣化机制）：

1. **使用分布锚点（`pnpm perf:usage-profile`）**：从现有业务与埋点数据（`activity`、`quality`、`terminal`、`quick-input`、`scheduled-task`）输出带明确时间窗、来源、分母与覆盖缺口的真实使用画像，用于证明「平时主要在用什么」并作为基准负载参数的输入依据。
2. **Layer 1 · 静态双层棘轮门禁（`pnpm perf:guard`，CI + 本地 < 1 秒）**：复用 `scripts/architecture/legacy-baseline.mjs` 的双层校验（当前债务与工作基线严格一致 + 工作基线相对基准分支单向收紧），锁死 4 条核心 P0/P1 反模式，防止写回或调高基线绕过。
3. **Layer 2 · 隔离离线核心评测与合入前预算门禁（`pnpm perf:check`）**：修复已失效的 `pnpm perf:terminal`，建立隔离 Backend + Frontend 核心基准，补齐正常恢复协议（`delivery` 分支）下的四阶段回显探针，接入 `scripts/quality/gate.mjs` 与 `.github/workflows/ci.yml` 按核心变更路径（含实际处理 HTTP 输入的路由）强制执行预算红线。
4. **Layer 3 · 生产运行时监控与自动退化告警（独立 `perf-telemetry.sqlite` 旁路存储 + 复用 `quality-workflow` 日报与 `daily-overview`）**：
   - 将所有新增客户端性能遥测（`terminal_output_paint`、`terminal_render_jank`、`connection_recover_stages`）物理隔离在独立的 `quality-workflow/perf-telemetry.sqlite` 与独立上传通道 `POST /api/quality-workflow/perf-batches` 中，**绝不向旧 `evidence.sqlite` 的 `events` 表写入任何新 action 或新 stage**，从架构根源保证双向回滚零污染、跨页零断链、容量零互相挤占；
   - 同时补齐 Electron 慢探针数值投影与 Backend Event Loop / 快照容量拒绝告警，统一接入 `rw quality latency`、`daily.mjs` 与 `DailyAiAnalysisService`。

### 非目标（明确不做）

- **不覆盖 P2/P3 细枝末节**：暂不将 Monaco 滚动、LowDB 全文件写放大、scrollback 内存淘汰、Codex 文件轮询、Preview 文件搜索等纳入核心红线。
- **不覆盖下阶段主题**：Agent 交接（`context-handoff` / `terminal-tasks`）、定时任务（`scheduled-tasks`）、`app-server` 事件库、`terminal-code-reviews` 磁盘清理留到下一阶段单独立项。
- **不引入单元测试**：严守仓库零单元测试门禁（`pnpm quality:no-unit-tests`），不新增任何 `*.test.*` / `*.spec.*` 文件；前端基准以独立脚本调用 Playwright 库驱动隔离后端托管的真实 `frontend/dist`，不占用 `frontend/tests/*.spec.ts`，不改变 `pnpm test:e2e` 现有合同。
- **本计划不顺手做业务性能优化**：仅允许与评测/监控直接必需的最小生产插桩改动（如 `logTerminalPerf` 支持 thunk、`use-output-stream.ts` 的 `delivery` 探针、`terminal-output-recovery.ts` 发送恢复就绪与保留错误原因），所有 P0/P1 业务优化留到本体系验收通过并锁定基线后执行。

---

## 2. 真实使用分布与前置事实（锚定基准负载）

### 2.1 本机 `stable / local` 真实使用分布快照（采集时刻 `2026-12-06 18:15–18:21 +08:00`）

| 数据源                   | 时间窗 / 口径                                        | 观测结果（含分母）                                                                                                                                                                                                                                         | 覆盖缺口（明确披露）                                                                                           |
| ------------------------ | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `rw terminal list`       | 当前运行快照                                         | 运行中终端 **18 个**（跨 5 个项目/worktree，单面板 18/18）；活跃命令：`agy` 10、`codex` 6、纯 shell 2；来源：常规 11、`context-handoff` 5、`scheduled-task` 2                                                                                              | 仅反映当前在线终端，不含历史已关闭终端                                                                         |
| `rw activity sources`    | 累计全量 boot（203 次启动）                          | `backend` 126 次启动累计 **197,654** 条事实；`desktop` 77 次启动累计 **21,020** 条事实；库体积 `activity.sqlite` **973 MB**（总 offset `996,705`）                                                                                                         | `verification.*` 已禁用；前端界面交互不在 activity 事实内                                                      |
| `rw activity facts`      | 最近 1,000 条样本（`09:30–10:19 UTC`，49 分钟）      | `agent.tool.completed` **460 (46.0%)**、`agent.tool.requested` **455 (45.5%)**、`user.query.submit_requested` **60 (6.0%)**、其余生命周期事件 25 (2.5%)                                                                                                    | 仅覆盖最近 49 分钟高频开发窗口，不代表全天均值                                                                 |
| `rw quality latency`     | 近 30 天内全部 `confirmed` 样本（总计 **2,880 条**） | `ios / connection_recover` **1,906 (66.2%)**、`ios / terminal_send` **573 (19.9%)**、`desktop / connection_recover` **275 (9.5%)**、`web / connection_recover` **111 (3.9%)**、`web / terminal_send` **10 (0.3%)**、`desktop / terminal_send` **5 (0.2%)** | 桌面/Web 直接 xterm 键盘输入走 WS，完全不在 `terminal_send` 分母内；且 `operation_durations` 排除失败/取消操作 |
| `rw quick-input list`    | 历史累计（50 条，总计 **618 次**使用）               | `/clear` 328 (`ios_quick_reply`)、`更新桌面端` 85 (`web`, `backgroundRuntime: terminal`)、`github-pr` 63 (`ios`)、`rebase` 51 (`ios`)、`继续` 39 (`api`)                                                                                                   | 仅记录快捷指令使用，不含自由输入                                                                               |
| `rw scheduled-task list` | 当前配置快照                                         | 7 个任务全启用（`codex` 6、`agy` 1），集中凌晨 `00:00–04:30`                                                                                                                                                                                               | 定时任务性能与晚启延迟归下阶段重点                                                                             |

**使用分布如何锚定本阶段基准负载**：

- 多终端长驻（18 个运行中 tmux 会话、主跑 `agy`/`codex`）+ 高频工具输出 → 前端基准模拟 **4 个已缓存终端（含 2,000 行历史输出与后台持续输出流）**，Backend 基准模拟 **6 个独立 tmux 会话（跨独立 screen）** 与活跃命令态 metadata sync。
- iOS 与桌面端高频 `connection_recover`（2,181 条）与 `terminal_send`（578 条）→ Backend 基准重点测 **32B & 10KB HTTP `prompt_paste`** 与 **6 路跨 screen 并发快照重连**。
- 桌面直接输入无生产数据（仅 5 条 HTTP 样本）→ 生产监控补齐确定性 `terminal_output_paint` + `terminal_render_jank`，精确按键回显归因由离线 marker 基准保障；同时提供可重复脚本 `scripts/performance/usage-profile.mjs`（`pnpm perf:usage-profile`），每次调整基准负载前先生成最新分布报告。

### 2.2 现网关键痛点与基线预测信号

- 线上质量台账与每日大盘已暴露：`desktop connection_recover` P90 升至 `2,869 ms (+137.9%)`、`ios terminal_send` P90 升至 `1,477 ms (+93.6%)`、`wt-1` 23 次 tmux 运输触及 1 MiB 配额、同一 tmux socket 3 次 5,000 ms 超时、桌面主线程 `main.stalled`（3,005 ms）。
- 隔离 Backend 预测信号：短输入 32B P50 = `329.4 ms`（`6.8` 次 tmux spawn）、10KB 输入 P50 = `834.3 ms`（`26` 次 tmux spawn）、稳态每 viewer `1.04` 次 tmux spawn/秒、Event Loop Max Lag = `235.4 ms`。

---

## 3. 核心架构与详细契约

### 3.1 Layer 1：静态双层棘轮门禁（`pnpm perf:guard`）

使用 TypeScript AST 解析（复用根 `devDependencies` 的 `typescript`），只盯 4 条核心 P0/P1 规则：

| 规则 ID                                | 扫描范围                                                                                      | 拦截模式                                                                    | 合法替换写法                                                                          | 当前存量基线 |
| -------------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------ |
| `no-sync-subprocess`                   | `backend/src/**`, `packages/pty-host/src/**`                                                  | `execSync` / `execFileSync` / `spawnSync`                                   | 改用异步 `execFile` / `spawn`                                                         | 13 处        |
| `no-background-polling-without-optout` | `frontend/src/{components,features}/terminal/**`                                              | 含非 `false` 的 `refetchInterval` 但缺 `refetchIntervalInBackground: false` | 显式声明 `refetchIntervalInBackground: false`                                         | 7 处         |
| `no-per-frame-text-encoder`            | `frontend/src/features/terminal/connection/**`, `frontend/src/components/terminal/surface/**` | 函数体内 `new TextEncoder()`                                                | 提升为模块级单例 `const textEncoder = new TextEncoder()`                              | 2 处         |
| `no-eager-perf-chunk-summary`          | `frontend/src/{components,features}/terminal/**`                                              | `logTerminalPerf` 第二参非函数且直接调 `summarizeTerminalChunk()`           | 传懒求值 thunk：`logTerminalPerf("...", () => ({ ...summarizeTerminalChunk(data) }))` | 10 处        |

**双层棘轮与前端支持**：

1. **前端 `logTerminalPerf` 支持懒求值 thunk**：修改 `frontend/src/features/terminal/output/performance.ts`，将签名升级为 `logTerminalPerf(event: string, details: Record<string, unknown> | (() => Record<string, unknown>))`（与 `backend/src/terminal/runtime/perf-logging.ts:16-30` 对齐），仅在 `isTerminalPerfLoggingEnabled()` 为真时才调用 thunk；同时缓存开关结果（监听 `storage` 事件失效），消除每帧同步 `localStorage.getItem`。
2. **双层棘轮校验**（复用 `scripts/architecture/legacy-baseline.mjs` 模式）：
   - **第一层（工作区严格一致）**：当前扫描结果必须与 `scripts/performance/guard-baseline.json` **完全相等**。新增违规报错；修掉违规但未同步收紧基线也报错（提示执行 `node ./scripts/performance/guard.mjs --write-baseline`）。
   - **第二层（相对基准分支单向收紧）**：读取 `--base-ref`（默认 `PERF_GUARD_BASE_REF` 或 `origin/main`；PR CI 传 `--base-ref=HEAD^1`）中的历史 `guard-baseline.json`，校验工作基线中任意 `(rule, file)` 计数均 **≤ 基准分支计数**且无新增文件键；同步调高基线文件同样失败。
   - **粒度约定**：按 `(rule, file)` 计数约束（与 `architecture/legacy-baseline.mjs` 的 `fileSize` 粒度一致），避免代码行号移动触发无意义基线抖动；同文件内将一处存量违规替换为另一处同规则违规时计数不变属于显式接受的粒度权衡。

---

### 3.2 Layer 2：隔离离线核心评测台与合入前预算门禁（`pnpm perf:check`）

#### 3.2.1 修复前端正常输出路径的离线回显探针

现状：`use-connection.ts:383-393` 在默认 `includeSnapshot=true` 且服务端返回 `range` 时总是向 `onOutput` 传入 `delivery`，而 `use-output-stream.ts:356-381` 处理完 `if (delivery)` 后直接 `return`，绕过了第 399–460 行的 `terminal.output.{received,rendered,painted}` 探针。

**改造契约（`frontend/src/components/terminal/surface/use-output-stream.ts`）**：

- 抽取共享探针记录 helper，在 `if (delivery)` 写入分支与旧分支共用：
  1. 收到 `nextChunk` 时调用 `recordTerminalPerfProbeEvent("terminal.output.received", nextChunk, ...)`（`window.__terminalPerfProbeEvents` 未定义时 O(1) 早退，生产零开销）；
  2. 在 `terminal.write(nextChunk, () => { ... })` 前记录 `renderStartedAt = performance.now()`；
  3. 回调内**严格保持原提交顺序**：先执行 `delivery.commit(); resolve();`，再记录 `terminal.output.rendered`（含 `renderDurationMs`），并在随后的双 `requestAnimationFrame` 中记录 `terminal.output.painted`（含 `paintDelayMs`、`sinceLastInputMs`）。

#### 3.2.2 精确指标清单：区分「原始指标 / 预算指标 / 缺测失败 / 有效零值」

**Backend 基准（`scripts/performance/backend-bench.mjs`）**：共采集 **12 项原始指标**（**9 项参加预算**、3 项辅助参考），创建 **6 个独立 tmux 会话（6 个独立 `TerminalOutputScreen`）**，防止同一 screen 的 `snapshotFlight` 合并掩盖跨 screen `pendingSnapshots >= 2` 上限：

| 指标                                                                    | 参加预算 | 初始红线（本地 / CI） | 目标值 | 缺测 / 零值语义                                                                          |
| ----------------------------------------------------------------------- | :------: | --------------------- | ------ | ---------------------------------------------------------------------------------------- |
| `httpInputShortP95Ms`                                                   |    是    | `<= 500` / `<= 900`   | `120`  | 缺测（样本 < 5）失败；须 `> 0`                                                           |
| `tmuxSpawnsPerShortInput`                                               |    是    | `<= 8` / `<= 8`       | `3`    | 确定性计数，本地/CI 同值；有 tmux 时须 `> 0`                                             |
| `httpInput10kbP95Ms`                                                    |    是    | `<= 1200` / `<= 2200` | `200`  | 缺测（样本 < 3）失败；须 `> 0`                                                           |
| `tmuxSpawnsPer10kbInput`                                                |    是    | `<= 28` / `<= 28`     | `4`    | 确定性计数，本地/CI 同值                                                                 |
| `steadyTmuxSpawnsPerSecPerViewer`                                       |    是    | `<= 1.6` / `<= 1.6`   | `0.25` | 确定性速率，本地/CI 同值；**0 为有效理想值**                                             |
| `concurrentReconnect6SuccessRatePct`                                    |    是    | `>= 100` / `>= 100`   | `100`  | 必须使用 **6 个不同 session/screen** 并发发起；< 100% 即暴露跨 screen 快照容量拒绝或超时 |
| `concurrentReconnect6P95Ms`                                             |    是    | `<= 1500` / `<= 2800` | `400`  | 成功样本须为 6/6；缺测失败                                                               |
| `eventLoopLagP95Ms`                                                     |    是    | `<= 50` / `<= 120`    | `20`   | 须 `eventLoopLag.count > 0`（否则缺测失败）                                              |
| `eventLoopLagMaxMs`                                                     |    是    | `<= 350` / `<= 600`   | `80`   | 须 `eventLoopLag.count > 0`                                                              |
| `httpInputShortP50Ms` / `httpInput10kbP50Ms` / `steadyTmuxSpawnsPerSec` |    否    | 参考输出              | —      | 用于 `--compare` 前后对比                                                                |

**Frontend 基准（`scripts/performance/frontend-bench.mjs`）**：共采集 **11 项原始指标**（**7 项参加预算**、4 项辅助参考），托管真实 `frontend/dist`、打开 4 个含 2,000 行历史输出的会话：

| 指标                                                                                       | 参加预算 | 初始红线（本地 / CI）   | 目标值 | 缺测 / 零值语义                                                                                                            |
| ------------------------------------------------------------------------------------------ | :------: | ----------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------- |
| `terminalOpenMs`                                                                           |    是    | `<= 3000` / `<= 6000`   | `1200` | 须 `> 0`                                                                                                                   |
| `echoPaintP95Ms`                                                                           |    是    | `<= 80` / `<= 180`      | `40`   | 须 `probeSamples === 20`（全部 20 次 `BV_` marker 均具备 `captured/received/rendered/painted` 四阶段；缺任何样本直接失败） |
| `outputRenderDurationP95Ms`                                                                |    是    | `<= 20` / `<= 50`       | `5`    | 须 `probeSamples === 20`                                                                                                   |
| `longTaskCount`                                                                            |    是    | `<= 5` / `<= 12`        | `0`    | **0 是有效理想值**（以 `longTaskObserverInstalled === true` 区分有效零与缺测）                                             |
| `longTaskMaxMs`                                                                            |    是    | `<= 250` / `<= 450`     | `80`   | `longTaskCount === 0` 时 **0 是有效理想值**                                                                                |
| `hiddenSurfaceDomMutations`                                                                |    是    | `<= 20000` / `<= 20000` | `0`    | 须 `hiddenObservedSurfaces >= 3`（确认确实挂载 ≥3 个隐藏 `.xterm` 观察器）；满足前提下 **0 是有效理想值**                  |
| `jsHeapUsedMb`                                                                             |    是    | `<= 250` / `<= 300`     | `120`  | Chromium `--enable-precise-memory-info` 下须 `> 0`                                                                         |
| `mountedSurfaceCount` / `echoPaintP50Ms` / `outputReceivedP95Ms` / `outputPaintDelayP95Ms` |    否    | 参考输出                | —      | 用于 `--compare` 前后对比                                                                                                  |

#### 3.2.3 合入前必经检查与路径触发策略

写入 `scripts/quality/gate-matchers.mjs`、`scripts/quality/gate.mjs` 与 `.github/workflows/ci.yml`：

1. **所有 PR**：必跑 `pnpm perf:guard`（CI 传 `--base-ref=HEAD^1`）。
2. **命中核心 Backend / 路由 / PTY / WS 路径**（`isPerfBackendFile` 明确覆盖）：
   - `backend/src/terminal/**`
   - `backend/src/ws/**`
   - `backend/src/routes/terminal/**`（覆盖实际处理 HTTP 输入的 `backend/src/routes/terminal/input/index.ts`、领票路由 `ticket.ts` 及会话路由 `index.ts`）
   - `packages/pty-host/**`
   - `scripts/performance/**`
   - 本地 `pnpm quality:gate` 与 CI 均触发必经步骤 `perf-backend-budget`：`pnpm perf:check -- --suite=backend --profile=ci --enforce-budget`（CI `ubuntu-latest` 安装 `tmux` 保证 `hasTmux === true`）。
3. **命中核心 Frontend 终端路径**（`isPerfFrontendFile` 明确覆盖）：
   - `frontend/src/components/terminal/**`
   - `frontend/src/features/terminal/**`
   - `scripts/performance/frontend-bench.mjs`、`scripts/performance/harness.mjs`、`scripts/performance/budgets.json`、`scripts/performance/check.mjs`
   - CI 触发必经步骤 `perf-frontend-budget`：先执行 `pnpm --filter @runweave/frontend build` 与 Playwright Chromium 安装（带缓存），再执行 `pnpm perf:check -- --suite=frontend --profile=ci --enforce-budget`。本地 `pnpm quality:gate` 命中时同样执行；若缺 `frontend/dist/index.html` 直接失败报错，绝不静默跳过。
4. **失败语义**：`hasTmux === false`、任意必需前置样本不足（`probeSamples < 20`、`hiddenObservedSurfaces < 3`、`eventLoopLag.count === 0`）、静态门禁报错、或任意预算指标超红线，均非零退出阻断合入。

---

### 3.3 Layer 3：生产运行时监控与退化告警（独立 `perf-telemetry.sqlite` + 复用日报/大盘）

#### 3.3.1 架构核心：物理隔离 `perf-telemetry.sqlite`（彻底根治回滚、分页撕裂与水位污染）

旧 `evidence.sqlite` 的 `events` 表由旧 Backend `events()` 与 `daily.mjs checkpoint` 整页读取并通过旧 `commitSchema` 严格校验，且共用单一单调 `cleanedThrough` 游标与 100 MiB 存储预算。因此，**绝不向 `evidence.sqlite` 的 `events` 表写入任何新 action 或新 stage！**

采用 **同 Worker 管理的独立物理库 `quality-workflow/perf-telemetry.sqlite` + 独立上传路由 `POST /api/quality-workflow/perf-batches`**：

1. **`evidence.sqlite` 保持 100% 纯 V1 契约**：
   - `QUALITY_ACTIONS`（`terminal_send`、`connection_recover`、`backend_incident`、`desktop_incident`）、`QUALITY_STAGES`（原 10 阶段）、`events` 表、`commitSchema`、`cleanedThrough`、100 MiB 预算均**零污染、零迁移**。
   - **Backend 任意回滚安全**：即使新 Backend 已经接收大量性能遥测，回滚到旧 Backend 后，旧 Backend 与旧 `daily.mjs` 读取 `evidence.sqlite` 看到的 100% 是合法 V1 事件，`/events` → `checkpoint.pending` → `commitSchema` 全程零 `400 invalid_commit`，不阻塞后续任何旧动作分析；`perf-telemetry.sqlite` 静默留在磁盘，再次升级后无缝恢复。
   - **前端任意回滚安全**：前端维护独立 `QualityPerfQueue`（`localStorage["runweave.quality.perf.v1.<backendId>"]`，独立 `streamId` 与 `seq`），核心队列 `runweave.quality.v1.<backendId>` 仅写 V1 动作与阶段。回滚到旧前端时，旧前端只读核心队列（零混合）；长开新前端页遇到旧 Backend 回滚（`/perf-batches` 返回 `404` 或 `400`）时，自动重查 `GET /api/quality-workflow/capabilities`（检查 `perfTelemetry?.enabled === true`），发现服务端不再支持即**仅暂停 `QualityPerfQueue`**，核心队列持续上传获确认。
2. **每条采样均为单行自包含原子记录（彻底消除 64 条批切分与 1,000 条页切分导致的 `incomplete`）**：
   - 共享协议（`packages/shared/src/monitoring/quality-workflow.ts`）新增 `QualityPerfBatch` 与 `QualityPerfRecord`（`schemaVersion: 1`，固定字段、严格 Zod 校验、零正文/URL/PII）：
     - `kind: "terminal_output_paint"`：`{ seq, at, operationId, launchId, terminalSessionId?, appVersion, buildId, sourceRevision, sourceState, writeMs, paintMs }`（单行原子记录，直接包含 `writeMs` 与完整双 rAF `paintMs`）。
     - `kind: "terminal_render_jank"`：`{ seq, at, operationId, launchId, terminalSessionId?, appVersion, buildId, sourceRevision, sourceState, maxLongTaskMs, countInWindow }`（单行原子记录，仅针对 `duration >= 150 ms` 的合格长任务采样：服务端 Zod 校验要求 `maxLongTaskMs >= 150` 且 `countInWindow >= 1`，低于 `150 ms` 的长任务不计入 `countInWindow` 也不上报）。
     - `kind: "connection_recover_stages"`：`{ seq, at, operationId, launchId, terminalSessionId?, appVersion, buildId, sourceRevision, sourceState, recoveryMode: "snapshot" | "resume" | "live_only", ticketMs?: number, wsHandshakeMs?: number, recoveryMs?: number }`（单行原子记录，仅在连接/恢复实际到达对应边界时发出）。
3. **独立 FIFO 环形容量预算 + 严格幂等重试（绝不破坏 `evidence.sqlite` 的 `cleanedThrough` 与重试语义）**：
   - **客户端单源 24 小时字节预算（`QualityPerfQueue`）**：`terminal_output_paint` 与 `terminal_render_jank` 均为 **60 秒限频**；队列元数据按小时分 24 个字节桶记录滚动 24h 入队总量，**硬上限 `256 KiB / 24h / source`**（超过 256 KiB 后丢弃新的 `terminal_output_paint`，高优 `terminal_render_jank` 封顶 320 KiB），队列本地上限 `512 KiB`。
   - **Backend `perf-telemetry.sqlite` 独立 `16 MiB` 硬上限环形存储**：
     - 表结构与分预算：`perf_streams(sourceId, streamId, client, ackThrough, lastReceivedAt)`、`perf_fingerprints(key PRIMARY KEY, hash, at)`（**72 小时保留 + 独立 `4 MiB` 子预算**）、`perf_records(id INTEGER PRIMARY KEY AUTOINCREMENT, sourceId, streamId, seq, kind, client, appVersion, buildId, sourceRevision, sourceState, at, bytes, body)`（**独立 `12 MiB` 子预算**）；整库逻辑字节硬上限严格 `<= 16 MiB`。
     - **先判幂等、再预留回执空间、满额可重试拒收**：`POST /api/quality-workflow/perf-batches` 在同一 SQLite 事务内执行：
       1. **重复批次优先幂等确认**：若批次内所有 `seq` 均命中 `perf_fingerprints` 且 `hash` 一致，直接返回 `200` 幂等 `duplicateCount` + `ackThrough`（即使库已满额也绝不拒收重传）；
       2. **写入新序号前预留空间**：先清理超 72 小时的过期 `perf_fingerprints`，并按 `ORDER BY id ASC` FIFO 淘汰最老的 `perf_records`（保留活跃 72h 指纹）为新批次的 `perf_records` + `perf_fingerprints` 预留空间；
       3. **满额可重试拒收**：若所有可清理的 `perf_records` 与过期指纹释放后，活跃 72h 指纹仍占满 `4 MiB` 子预算或整库仍不足以容纳本次新指纹，则**回滚事务、不推进 `ackThrough` 并返回可重试 `503 perf_storage_busy`**（客户端按指数退避重试；已登记指纹的重复批次仍按步骤 1 获 `200` 确认）。
     - `evidence.sqlite` 保持 100% 物理独立，绝不因性能遥测触发 `storage_full`，其 `cleanedThrough` 永不乱序前跳。

#### 3.3.2 生产渲染指标（诚实命名）与无快照/有快照重连边界

1. **生产渲染绘制指标 `terminal_output_paint`**：
   - 明确边界：原生 WS `input` 无回显关联 ID（后台输出插队、按键合并、无回显提示都会导致误配），因此精确按键→回显归因保留给 Layer 2 `BV_` marker 基准；生产端只测 100% 确定性的活跃可见终端 `terminal.write(chunk)` → `writeCallback (writeMs)` → 双 `requestAnimationFrame (paintMs)`。
   - 若双 rAF 前终端卸载、切后台或超过 5 秒未完成，直接在内存中取消丢弃（不发半截事件，不产生任何孤立记录）；双 rAF 完成后一次性生成单条 `terminal_output_paint` 原子记录入 `QualityPerfQueue`。
2. **`connection_recover` 真实领票与恢复完成边界（覆盖 `includeSnapshot=true` 与 `snapshot=0` 无快照分支）**：
   - **协议物理路径**：`packages/shared/src/terminal/runtime/websocket.ts`（通过 `packages/shared/package.json` 导出为 `@runweave/shared/terminal/websocket`）新增可选服务端消息 `{ type: "recovery_ready"; mode: "snapshot" | "resume" }`。
   - **Backend（`backend/src/ws/terminal-output-recovery.ts:120-162`）**：
     - **仅当 `includeSnapshot === true` 时**，在完成 `screen.snapshot()`（快照模式）或 `buffer.read(head)` + `tail.frames` + `pending` 回放（游标续传模式）并置 `ready = true` 之前发送 `{ type: "recovery_ready", mode: resume ? "resume" : "snapshot" }`；
     - **当 `includeSnapshot === false`（`snapshot=0` 无快照连接）时**，跳过 `screen.snapshot()` 且**绝不发送 `mode: "snapshot"`**，不发出 `recovery_ready`。
   - **Frontend（`frontend/src/features/terminal/connection/use-connection.ts`）**：
     - 核心 `beginDiagnosticAction("connection_recover", ...)` 保持原有 V1 阶段不变（`started` → `request_started` → `response_received` (`ws.open`) → `confirmed` (`connected`) → `state_updated`，继续进核心队列，保证历史口径与 `established_then_lost` / `failed_before_established` 语义连续）；
     - 同时在连接闭包内记录单调计时点：`tRequestStart`、`tTicketReceived`（`createTerminalWsTicket` 返回）、`tWsOpen`（`ws.open`）、`tConnected`（`connected`）、`tSnapshotCommitted`（`onSnapshot` 的 `delivery.commit(true)` 回调）、`tRecoveryReady`（收到 `recovery_ready`）；
     - 发射 `connection_recover_stages` 原子记录的精确时机：
       - `includeSnapshot === false`：收到 `connected` 时即发射 `{ recoveryMode: "live_only", ticketMs: tTicketReceived - tRequestStart, wsHandshakeMs: tWsOpen - tTicketReceived }`（不含 `recoveryMs`，绝不挂等快照提交）；
       - `includeSnapshot === true` 且 `recovery.mode === "resume"`：收到 `{ type: "recovery_ready", mode: "resume" }` 时发射 `{ recoveryMode: "resume", ticketMs, wsHandshakeMs, recoveryMs: tRecoveryReady - tWsOpen }`；
       - `includeSnapshot === true` 且 `recovery.mode === "snapshot"`：当 `snapshot` 已提交（`tSnapshotCommitted`）**且** `recovery_ready` 已到达（取 `max(tSnapshotCommitted, tRecoveryReady)`）时发射 `{ recoveryMode: "snapshot", ticketMs, wsHandshakeMs, recoveryMs: readyAt - tWsOpen }`；
       - 失败或取消发生在完成前则不发 `connection_recover_stages`。

#### 3.3.3 从 `perf-telemetry.sqlite` 到日报与每日大盘的完整消费契约

1. **`GET /api/quality-workflow/latency-baselines`（`backend/src/quality-workflow/database.ts` + `perf-database.ts`）**：
   - 返回保持 `schemaVersion: 1`：
     - `buckets[]`：保留原有 `terminal_send`、`connection_recover` 桶；新增来自 `perf-telemetry.sqlite` 的 `terminal_output_paint` 桶（`p50Ms`/`p90Ms`/`maxMs` 均为完整 `paintMs`，`sampleEvidenceIds: []`，附加 `samplePerfRecordIds`）；
     - 为每个桶按 `(client, appVersion, buildId, sourceRevision, sourceState)` 附加可选 `stages?: Record<string, { count: number; p50Ms: number; p90Ms: number; maxMs: number }>`：
       - `connection_recover`：`ticketMs`、`wsHandshakeMs`、`snapshotRecoveryMs`（仅 `recoveryMode === "snapshot"`）、`resumeRecoveryMs`（仅 `recoveryMode === "resume"`）；无对应 `perf_records` 的旧版本/旧连接不计入 `stage.count`（绝不算 0 ms）；
       - `terminal_output_paint`：`writeMs`、`paintDelayMs`；
       - `terminal_send`：`requestMs`、`uiMs`（从 `evidence.sqlite` 已有 V1 阶段聚合）。
     - 新增可选 `jankSummaries?: QualityRenderJankSummary[]`：在 `perf-telemetry.sqlite` 上按 **滚动 24 小时窗口** 对 `kind = "terminal_render_jank"` 且 **`maxLongTaskMs >= 150`** 的合格样本按 `(client, appVersion, buildId, sourceRevision, sourceState)` 聚合（`count24h` 仅累计合格样本数，`severe500Count24h` 仅累计 `maxLongTaskMs >= 500` 的样本数），返回 `{ client, appVersion, buildId, sourceRevision, sourceState, count24h, severe500Count24h, maxMs24h, firstAt, lastAt, samplePerfRecordIds }`（彻底消除 1,000 条分页割裂 `2 + 1 = 3` 的问题！）。
2. **`daily.mjs` & `classify.mjs` 消费与台账提交兼容**：
   - `detectLatencyRegressions(latency.buckets, ledger.issues, backendId)`：按动作配置阈值——`terminal_send` / `connection_recover` 维持 `ratio >= 1.5 && delta >= 300 ms`；**`terminal_output_paint` 使用 `ratio >= 1.5 && delta >= 50 ms`**（clean 构建 `count >= 20`），35 ms → 160 ms 稳定触发 `latency_regression`；
   - 新增 `detectRenderJankRegressions(latency.jankSummaries, ledger.issues, backendId)`：当 `sourceState === "clean"` 且（`severe500Count24h >= 1 || count24h >= 3`）时生成 `classification: "render_jank"` 候选组；
   - **台账 `evidenceIds` 零冲突约束**：因 `database.ts:435` 强校验 `issue.evidenceIds` 必须指向 `evidence.sqlite` 的 `events.receiveId`，纯来自 `perf-telemetry.sqlite` 的 `terminal_output_paint` 回归与 `render_jank` 候选组在生成 `QualityIssue` 时保持 `evidenceIds: []`（符合旧版与新版 `issueSchema`，回滚旧 Backend 仍合法），将具体 `perfRecordIds` 与数值对比写入 `issue.supporting[]` 与 `candidateGroup.perfEvidence`；去重逻辑按 `groupKey` + `perfRecordIds` 标记（`daily.mjs` 排序与 `processedEvidenceIds` 兼容 `group.evidence` 为空数组的情况）。
3. **`QualityStore.latencyWindowComparison` & `DailyAiAnalysisService`**：
   - `QualityLatencyWindowComparisonItem["action"]` 扩展为 `"terminal_send" | "connection_recover" | "terminal_output_paint"`（从 `perf-telemetry.sqlite` 补齐 `terminal_output_paint` 的 24h vs 7d 窗口对比）；
   - `buildDailyOverviewAnalysisPrompt`（`backend/src/daily-overview/ai-analyzer.ts:222`）明确纳入 `terminal_output_paint`（24h P90 较 7d 基线上升 > 80% 且绝对增幅 ≥ 50 ms 且样本 ≥ 5），以及 `openQualityIssues` 中已建账的 `render_jank`。

#### 3.3.4 Electron 慢探针数值投影与 Backend 快照容量拒绝区分

1. **Electron 探针与慢探针上报**：
   - `electron/src/desktop/responsiveness-probe.ts`：隔离 world (`1002`) 内用 `PerformanceObserver({ type: "longtask" })` 累加 `longTaskCount` / `maxLongTaskMs`，每次探针读取后清零。
   - `electron/src/desktop/responsiveness.ts`：`probeDurationMs >= 500` 且距上次 `renderer.slowProbe` ≥ 60 秒时写入 `renderer.slowProbe`（`details` 含 `{ durationMs: probeDurationMs, probeDurationMs, maxLongTaskMs, longTaskCount, terminalSurfaceCount }`）；`renderer.probeTimeout` 触发时写入 `details.durationMs = 5000`。
2. **`QualityLogReader` 数值提取（`backend/src/quality-workflow/log-reader.ts`）**：
   - 桌面日志白名单放行 `"renderer.probeTimeout"` 与 `"renderer.slowProbe"`（仍投影为 V1 `action: "desktop_incident"`，回滚旧 Backend 完全兼容）。
   - `fromLog` 提取耗时时兼容 `details` 嵌套：`const rawDetails = raw.details && typeof raw.details === "object" ? raw.details as Record<string, unknown> : undefined; const rawDuration = raw.durationMs ?? rawDetails?.durationMs ?? rawDetails?.probeDurationMs;`，保证 `main.stalled`、`renderer.probeTimeout`（5000 ms）与 `renderer.slowProbe` 均保留真实非零 `elapsedMs`。
   - 对 `renderer.slowProbe`，按 `rawDetails?.maxLongTaskMs` 映射到固定 `failureCode`（`>= 500` → `RENDERER_SLOW_PROBE_LONGTASK_500MS`、`>= 150` → `RENDERER_SLOW_PROBE_LONGTASK_150MS`、否则 `RENDERER_SLOW_PROBE`），不修改 `QualityEvent` DTO。
3. **Backend 快照容量拒绝精准捕获（`backend/src/ws/terminal-output-recovery.ts:162-167`）**：
   - 将无参 `catch` 改为 `catch (error)`：识别 `error instanceof Error && error.message.includes("snapshot capacity reached")` 后限频（30s/session）输出 `logger.warn("terminal.snapshot.capacity_rejected", { terminalSessionId, runtimeId })`；其余恢复失败输出限频 `logger.warn("terminal.recovery.failed", { terminalSessionId, runtimeId })`；**保留原 `closeSlowTerminalSocket(socket, "Terminal recovery unavailable; reconnect")` 重连语义完全不变**。
4. **Backend Event Loop 看门狗（`backend/src/terminal/runtime/perf-watchdog.ts`）**：
   - 挂载到 `backend/src/bootstrap/runtime-services.ts` 并登记 `ResourceScope` 幂等清理；使用 `monitorEventLoopDelay({ resolution: 20 })` 每 10 秒检查并 `reset()`，`maxMs >= 250` 时 60 秒限频输出 `logger.warn("backend.event_loop.stalled", { durationMs: maxMs, p99Ms })`，自动被 `QualityLogReader` 投影为 V1 `backend_incident`（`failureCode: "BACKEND_EVENT_LOOP_STALLED"`，`elapsedMs: maxMs`）。

---

## 4. 分步实施清单与精确文件职责

### 阶段 0 · 真实使用分布锚点

- `scripts/performance/usage-profile.mjs`（新建）+ `package.json`（新增 `perf:usage-profile`）：只读聚合 `rw` CLI 数据，输出带时间窗/来源/分母/缺口的使用分布报告。

### 阶段 A · Layer 1 静态双层棘轮门禁

- `frontend/src/features/terminal/output/performance.ts`（修改）：`logTerminalPerf` 支持 thunk 并缓存开关。
- `scripts/performance/guard.mjs`（更新）：AST 扫描 + 双层棘轮（工作基线严格一致 + 相对 `--base-ref` 单向收紧）。
- `scripts/performance/guard-baseline.json`（新建/校验）：初始存量基线（32 项）。
- `package.json`、`scripts/quality/gate.mjs`、`.github/workflows/ci.yml`（修改）：接入 `pnpm perf:guard`（CI 传 `--base-ref=HEAD^1`）。

### 阶段 B · Layer 2 离线核心评测台与合入前预算门禁

- `frontend/src/components/terminal/surface/use-output-stream.ts`（修改）：`delivery` 正常写入分支补齐四阶段 `recordTerminalPerfProbeEvent`（严格保持 `delivery.commit()` 顺序）。
- `scripts/performance/event-loop-probe.mjs`、`harness.mjs`、`backend-bench.mjs`（更新：并发重连改为 6 个独立 session/screen）、`frontend-bench.mjs`（更新：显式校验 `probeSamples === 20`、`hiddenObservedSurfaces >= 3`、`longTaskObserverInstalled === true`）、`budgets.json`（区分 `local` 与 `ci` 阈值）、`check.mjs`（支持 `--profile=local|ci`、`--compare`、`--enforce-budget` 与缺测失败判定）、`terminal.mjs`（切到 `frontend-bench.mjs`）。
- `scripts/quality/gate-matchers.mjs`、`scripts/quality/gate.mjs`、`.github/workflows/ci.yml`（修改）：新增 `isPerfBackendFile`（含 `backend/src/routes/terminal/**`）与 `isPerfFrontendFile`，触发 `perf-backend-budget` / `perf-frontend-budget` 必经检查。

### 阶段 C · Layer 3 生产运行时监控闭环

- `packages/shared/src/terminal/runtime/websocket.ts`（修改）：新增可选服务端消息 `{ type: "recovery_ready"; mode: "snapshot" | "resume" }`。
- `packages/shared/src/monitoring/quality-workflow.ts`（修改）：保持 V1 `QUALITY_ACTIONS` / `QUALITY_STAGES` / `evidenceSchema` 零破坏，新增 `QualityCapabilities.perfTelemetry`、`QualityPerfBatch`、`QualityPerfRecord`、`QualityLatencyBucket.stages`、`QualityRenderJankSummary`。
- `backend/src/quality-workflow/perf-database.ts`（新建）+ `sqlite-worker.ts`、`store.ts`、`service.ts`、`validation.ts`、`routes/diagnostics/quality-workflow.ts`（修改）：实现独立 `perf-telemetry.sqlite`（整库 `16 MiB` 硬上限：`12 MiB` FIFO `perf_records` + `4 MiB` / 72h `perf_fingerprints` 子预算、预留校验与满额 `503` 可重试拒收、重复批满额仍 `200` 幂等确认）、`POST /api/quality-workflow/perf-batches`、`capabilities().perfTelemetry`、以及 `latencyBaselines()` / `latencyWindowComparison()` 合并聚合。
- `backend/src/quality-workflow/log-reader.ts`（修改）：白名单放行 `renderer.probeTimeout` / `renderer.slowProbe`，兼容 `raw.details.durationMs` / `probeDurationMs`，编码 `maxLongTaskMs` 严重度。
- `backend/src/ws/terminal-output-recovery.ts`（修改）：仅 `includeSnapshot === true` 时发送 `recovery_ready`；`catch (error)` 区分 `terminal.snapshot.capacity_rejected` 与其他恢复失败并保持原重连语义。
- `backend/src/terminal/runtime/perf-watchdog.ts`（新建）+ `backend/src/bootstrap/runtime-services.ts`（修改）：Event Loop 停顿看门狗，挂载 `ResourceScope` 幂等释放。
- `backend/src/daily-overview/ai-analyzer.ts`（修改）：Prompt 纳管 `terminal_output_paint`。
- `plugins/toolkit/skills/quality-workflow/scripts/classify.mjs` & `daily.mjs`（修改）：按动作阈值的 `detectLatencyRegressions`（`terminal_output_paint` `>= 50% && >= 50 ms`）、基于 `jankSummaries` 的 `detectRenderJankRegressions`（`severe500 >= 1 || count24h >= 3`）、兼容纯性能候选组 `evidence: []` 与 `perfEvidence`。
- `frontend/src/features/diagnostic-logs/quality-perf-queue.ts`（新建）+ `quality-uploader.ts`（修改）：实现独立 `QualityPerfQueue`（256 KiB/24h 单源字节预算、独立 `streamId`/连续 `seq`、404/400 重协商降级），并暴露轻量 `recordPerfTelemetry()`。
- `frontend/src/features/terminal/connection/use-connection.ts`（修改）：按 `includeSnapshot` 与 `recovery_ready` / `snapshot` 提交边界准确记录 `connection_recover_stages`（覆盖 `snapshot`、`resume`、`live_only` 及失败/取消不发）。
- `frontend/src/components/terminal/surface/use-output-stream.ts` & `frontend/src/components/terminal/workspace/shell.tsx`（修改）：60s 限频 `terminal_output_paint` 与 60s 限频 `terminal_render_jank`（仅累计并上报 `duration >= 150 ms` 的合格长任务）上报。
- `electron/src/desktop/responsiveness-probe.ts` & `responsiveness.ts`（修改）：采集 `longTaskCount`/`maxLongTaskMs` 并上报 `renderer.slowProbe`（≥ 500 ms）与 `renderer.probeTimeout`（5000 ms）。

### 阶段 D · 文档同步与初始基线锁定

- `docs/quality/terminal-performance-optimization.md`、`docs/quality/desktop-responsiveness.md`、`docs/cli/quality-workflow.md`（修改）：同步三层防劣化体系、命令入口、`perf-telemetry.sqlite` 隔离边界与回滚合同。
- 实跑 `pnpm perf:usage-profile` 与 `pnpm perf:check -- --suite=all --out=artifacts/perf/baseline.json --enforce-budget`，记录初始基线并校核 `budgets.json`。

---

## 5. 验收标准与验证清单

### 5.1 静态与构建门禁（全部必过）

```bash
pnpm perf:guard
pnpm quality:no-unit-tests
pnpm architecture:check
pnpm docs:check
pnpm configuration:check
pnpm --filter @runweave/shared typecheck
pnpm --filter @runweave/backend typecheck && pnpm --filter @runweave/backend lint
pnpm --filter @runweave/frontend typecheck && pnpm --filter @runweave/frontend lint && pnpm --filter @runweave/frontend build
pnpm --filter @runweave/electron typecheck && pnpm --filter @runweave/electron lint
pnpm backend:verify-lifecycle
```

### 5.2 核心机制红绿验证（每条必须真实执行取证）

1. **双层静态棘轮验证**：
   - 临时新增一处 `execFileSync` → `pnpm perf:guard` 失败；
   - 临时调高 `guard-baseline.json` 对应计数 → `pnpm perf:guard -- --base-ref=HEAD` 失败；
   - 临时删去一处存量违规但不改基线 → `pnpm perf:guard` 失败并提示收紧基线；全部还原后通过。
2. **合入前预算门禁红绿验证（含输入路由覆盖）**：
   - 仅修改 `backend/src/routes/terminal/input/index.ts`（不改动 `backend/src/terminal/`），核对 `scripts/quality/gate.mjs` 与 `.github/workflows/ci.yml` 均选中 `perf-backend-budget`；
   - 在 `backend/src/routes/terminal/input/index.ts` 临时注入 **1,000 ms** 延迟（不命中任何 AST 规则，且高于本地 `500 ms` 与 CI `900 ms` 红线），验证 `pnpm perf:check -- --suite=backend --profile=local --enforce-budget` 与 `--profile=ci --enforce-budget` 均非零失败；还原后通过。
3. **离线基准完整性验证**：
   - 运行 `pnpm perf:check -- --suite=all --out=artifacts/perf/baseline.json --enforce-budget`，确认 Frontend `probeSamples === 20`（正常 `delivery` 协议下四阶段完整命中）、`hiddenObservedSurfaces >= 3`、`longTaskObserverInstalled === true`；Backend 6 路并发重连使用 6 个不同 session/screen、`eventLoopLag.count > 0`；结束后零残留进程/tmux/临时目录。
4. **重连分段与无快照边界验收**：
   - 分别延迟 `/ws-ticket`（+250 ms）与 `screen.snapshot()`（+350 ms），验证 `rw quality latency --json` 中仅对应 `stages.ticketMs` 与 `stages.snapshotRecoveryMs` 升高；游标续传记入 `stages.resumeRecoveryMs`；
   - 使用 `includeSnapshot=false`（`snapshot=0`）连接，验证服务端不发 `mode: "snapshot"`、前端发 `recoveryMode: "live_only"` 且不挂起等待快照；
   - 旧事件无 `perf_records` 时对应 `stage.count` 不计入该旧事件（绝不记为 0 ms）。
5. **原子采样、跨批次/跨分页 2+1 告警与日报消费对照**（对照 [`docs/testing/quality/closed-loop-and-latency.testplan.yaml`](../testing/quality/closed-loop-and-latency.testplan.yaml) `QCL-001`、`QCL-005`）：
   - `terminal_output_paint`：验证后台输出插队、无回显提示（`stty -echo`）、双 rAF 前切终端卸载，确认零孤立记录、零误配、桶分位等于 `paintMs`；
   - `terminal_render_jank` 跨分页 2+1 验收与 150 ms 下限对照：
     - **低于下限不误报**：构造 3 个连续 60s 窗口分别出现 `90 ms`、`110 ms`、`120 ms` 长任务，确认均被 `>= 150 ms` 下限过滤（前端不上报，若直接注入低于 150 ms 的非法载荷亦被服务端 Zod 400 拒绝），`count24h === 0`，不触发 `render_jank`；
     - **2+1 跨轮次租约闭环验收**：① 第 1 批写入 2 条 `180 ms` jank → 执行第 1 轮 `daily.mjs prepare`（确认 0 条 `render_jank` 候选组）→ 执行 `daily.mjs release` 释放租约（避免下一轮 `409 ledger_busy`）；② 第 2 批再写入 1 条 `180 ms` jank → 执行第 2 轮 `daily.mjs prepare`（确认 24h 滚动聚合 `count24h === 3`，**恰好触发 1 条 `render_jank` 候选组**）→ 执行 `daily.mjs finish` 将该条目以 `evidenceIds: []` 落盘台账并释放租约；③ 第 3 轮执行 `daily.mjs prepare`（核对同一批 `samplePerfRecordIds` 已去重，**不重复触发**候选组）→ 执行 `daily.mjs release`；单条 `550 ms` 在首轮即触发；
   - `terminal_output_paint` 回归对照：clean 基线 35 ms → 新 clean 160 ms（n=20）触发 `latency_regression`；35 ms → 55 ms 不触发；提交 `daily.mjs finish` 确认 `evidenceIds: []` 写入台账成功且零 `evidence_expired`。
6. **慢探针与快照拒绝投影验收**：
   - 注入 1 条嵌套 `details.probeDurationMs=720, maxLongTaskMs=520` 的 `renderer.slowProbe`、1 次跨 screen `pendingSnapshots >= 2` 拒绝与 1 次普通断连，核对 `rw quality events` 中慢探针 `elapsedMs === 720` 且 `failureCode === "RENDERER_SLOW_PROBE_LONGTASK_500MS"`、容量拒绝产出 `TERMINAL_SNAPSHOT_CAPACITY_REJECTED` 且重连关闭码不变、普通断连不误报。
7. **双向回滚、丢失回执重试与独立容量水位验收**：
   - **Backend 回滚后旧日报推进**：先让新动作与新重连分段写入 `perf-telemetry.sqlite`、V1 核心动作写入 `evidence.sqlite`，再用旧 `commitSchema` + 旧 `events()` 校验器运行真实 `daily.mjs prepare` checkpoint，确认 `evidence.sqlite` 零新动作/新阶段污染，旧日报正常推进水位；
   - **前端回滚与长开页遇旧 Backend**：预置核心队列与扩展性能队列交错数据，分别验证旧前端仅消费核心队列不受阻、长开新前端页遇 `/perf-batches` 返回 `404`/`400` 时重协商能力并仅暂停 `QualityPerfQueue`，核心动作持续获 `ackThrough`；
   - **丢失回执重试、整库满额边界与独立水位**：
     - 对 `/perf-batches` 模拟服务端已提交事务但响应丢失，并触发 `perf-telemetry.sqlite` FIFO 淘汰后重传同一批次，确认返回 `200` 幂等 `duplicateCount`（零 `409 sequence_dropped`）；
     - 构造 `perf-telemetry.sqlite` 活跃指纹触顶（缩容 fixture 模拟 `4 MiB` 指纹子预算满额 / `16 MiB` 整库满额），验证：**新序号批次返回可重试 `503 perf_storage_busy` 且整库不超硬上限，同时已登记指纹的重复批次在满额状态下重传仍返回 `200` 幂等确认**；
     - 在 `evidence.sqlite` 预置交错未读核心事件（如 9、10、12）并把 `perf-telemetry.sqlite` 灌满，确认 `evidence.sqlite` 的 `cleanedThrough` 保持不变、未读核心事件 10 完整可读、核心事件持续入库不触及 `storage_full`。
