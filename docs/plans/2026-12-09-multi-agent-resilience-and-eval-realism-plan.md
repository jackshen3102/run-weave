# Multi-Agent 长跑底座韧性、评测去虚向实与自进化闭环落地计划

> **使用场景与成功表现**：当 Runweave 在日常开发与长跑定时任务中运行多 Agent 协作（独立 Code/Plan Review、同 Worktree 子任务派发、`quality-workflow` 每日巡检与 `harness-evolution` 自进化）时，系统能抵御 macOS 休眠/Event-Loop 卡顿与大库清理压力而不永久变砖或误杀 Reviewer、在 `evals/` 中用经身份校验的专用 Dev Session 托管终端和自然口语压测拦截回归、并让 `harness-evolution` 从稳定主仓库路径完成受控 `pr_only` 隔离试跑；成功表现为 `QualityStore` 在超时/崩溃后按代际隔离自动重建且 70MB+ 库 `prune()` 毫秒级完成、`CodeReview` 明确区分质检拦截/人工接管/运行故障且仅补偿完成前休眠、`subtask-orchestration` 与 `code-review-loop` 补齐真实 `live_terminal` 闭环验收且严守隔离写前门禁、以及 `com.runweave.harness-evolution` 脱离临时 worktree 并完成首次 `pr_only` 隔离演练。

- **Date:** `2026-12-09`
- **Status:** Revised (Round 1–3 Plan Review 全部 P1 已修正，待人工审阅确认)
- **粒度:** L2 结构化（`QualityStore` 代际并发重建、`CodeReviewService` 休眠区间时钟、隔离写前校验与子进程绑定按 L3 精确约定边界）

---

## 1. 背景与已实证根因（设计约束）

基于 2026-12-01 至 2026-12-09 本机生产库、Backend 滚动日志与 `evals/` 159 次历史跑批的实证排查，本次改造定向消除 4 项硬伤：

1. **`QualityStore` 一次性自杀锁死 + 大库慢清理**（直接导致 12/8–12/9 变砖 21.5 小时、`quality-workflow` 定时任务 `continuation_limit` 失败）：
   - `backend/src/quality-workflow/store.ts`（L55–64）：任意请求超 `15_000ms` 即永久写入 `this.failure = QualityStoreError(503, "quality_store_timeout")` 并 `worker.terminate()`，无自动重建；12/8 12:19 宿主机 `backend.event_loop.stalled`（73.5s）后 110ms 触发首次 `quality.log_read.failed`，此后每 30s 报错直至次日重启。
   - `backend/src/quality-workflow/database.ts`（L47–88、L251）：生产 `evidence.sqlite` 达 73.6 MB（`events` 43,091 行、`fingerprints` 43,091 行、`state.body` 734 KB），`prune()` 每次做 `NOT IN (SELECT sourceId||':'||streamId||':'||seq FROM events)` 全表拼接、`size()` 扫 5 表并重复 `JSON.stringify(state)`、逐条 `DELETE`，且读路径 `events()` 每次无条件调用 `prune()`。
2. **独立 Review 墙钟误杀 + 阻塞语义混杂**：
   - `backend/src/terminal/code-review/service.ts`（L525–529）：`deadline = record.startedAt + 60m` 纯墙钟判定，笔记本合盖过夜唤醒瞬间触发 `review_timeout` 斩杀正常 Reviewer（生产实证 `c58e2bff` 13.8h、`a85ff3e8` 73h），且延迟观测到的原生完成时间 `finishedInTime` 同样按旧墙钟比较。
   - `backend/src/terminal/code-review/service.ts`（L151–156、L557）、`outcome.ts`（L255–272）与 `plan-snapshot.ts`（L296）：正常质检拦截（`review_goal_failed` / `review_incomplete` / `no_changes` / `review_stale`）、人工接管（`human_control` / `restart_requires_human`）与基础设施崩溃（`review_timeout` / `terminal_unavailable` 等）混用 `phase = "blocked"`，且 `harness-facts` 尚未接入 `CodeReviewRun` 事实源。
3. **评测体系真实度空心 + 隔离写前门禁不足 + 路由过拟合**：
   - `subtask-orchestration` 全赛道仅 1 个 `snapshot_replay` batch（0 `live_service`、0 `live_terminal`），从未测过真实子终端、双 Worker 并行或 `agy` 子任务。
   - `code-review-loop` 的 `CRL-LIVE-001..003` 绕过 `CodeReviewService` / Backend / tmux 直接裸调 CLI 测 10 行玩具文件；`CRL-LIVE-004` 仅覆盖单 Provider `codex` 代码评审，缺跨 Provider（`agy→codex`）Plan Review 实测；且 `evals/core/live-harness.ts` 默认 `target = "stable"`，缺写前专用 Dev Session 身份校验与 `rw` 实例参数绑定。
   - `skill-routing` 对 `terminal-subtask` 的正例照抄 `SKILL.md` 术语，缺少自然口语多任务拆分语料；`quality-workflow` 完全不在评测与韧性回归覆盖内。
4. **`harness-evolution` LaunchAgent 绑死临时 Worktree 且未演练 `pr_only`**：
   - `scripts/harness-evolution/scheduler.mts`（L214）直接使用 `manifest.resolveRepoRoot()`，在 `.worktree/wt-1` 中安装导致 `~/Library/LaunchAgents/com.runweave.harness-evolution.plist` 的 `WorkingDirectory` 硬编码指向临时 worktree（detached HEAD），且 `candidate-prep.mts` 在未传 `canaryUrl` 时直接对 live 候选记 `requires_isolated_canary`，尚未验证从隔离基线准备到独立 Review 再到 Draft PR（或明确门禁拒绝）的多轮 `pr_only` 完整闭环。

---

## 2. 目标与非目标

### 目标

1. **WP1（长跑底座韧性止血）**：消除 `QualityStore` 超时后永久变砖与 70MB+ 库清理慢问题（严格代际隔离、权威指纹保护与稳定游标翻页）；消除 `CodeReviewService` 休眠唤醒误杀（仅补偿完成前挂起时段），并在统一输出边界以向后兼容方式拆分 `quality_gate` / `human_handoff` / `runtime_fault` 并接入 `harness-facts`。
2. **WP2（评测去虚向实）**：补齐写前专用 Dev Session 身份硬门禁与 `rw` 实例参数绑定，为 `subtask-orchestration`、`code-review-loop` 补齐真实托管终端 `live_terminal` 与状态机 `replay` 场景，为 `skill-routing` 补自然口语语料，并新增生产级体量 `QualityStore` 韧性验证脚本。
3. **WP3（自进化闭环迁出与首次 `pr_only` 隔离演练）**：从代码层禁止 LaunchAgent 默认绑定 `.worktree/` 临时目录，打通 `candidate-prep` 托管基线 canary 与 `--fingerprint` 候选绑定，为演练 `rw` 子进程绑定经校验的专用 Dev Session 实例参数，迁移本机调度到主仓库路径，并完成绑定同一候选的多轮有界 `pr_only` 隔离演练。

### 非目标（明确不做什么）

- **不改变 `evidence.sqlite` 与 `perf-telemetry.sqlite` 的 `user_version = 1` 契约**，不引入破坏回退兼容的单向表结构迁移（仅允许 `CREATE INDEX IF NOT EXISTS` 与查询/清理逻辑优化）。
- **不破坏 `CodeReviewPhase` 既有枚举值**（仍保持 `"blocked"`），不强制同步改动 iOS 原生 UI 布局（Swift DTO 宽容忽略新增可选字段 `blockKind`）。
- **不把耗时的 `live_terminal` 全真评测直接塞进 `scheduled-tasks` 单槽调度器**（避免饿死 `daily-record` / `quality-workflow`），也不在未人工确认前将本机 LaunchAgent 自动切为无人值守 `pr_only` 长期常驻。
- **不修改既有生产 SQLite 活库中的历史数据**，也不在未合并 `main` 前部署分支代码到 Stable `/Applications/Runweave.app`。
- **不新增任何单元测试文件**（严守仓库零单测硬约束，所有验证通过独立 `scripts/verify/*.mts`、`evals/` 与 `.testplan.yaml` 完成）。

---

## 3. 分阶段实施设计

3 个工作包按 **WP1 → WP2 → WP3** 推进，每个工作包均可独立提交 PR 与独立验收（WP1A 与 WP1B 之间文件完全互斥，可并行开发）。

---

### WP1 · 长跑底座韧性止血

#### WP1A：`QualityStore` 代际隔离自动重建、休眠感知超时与大库 `prune()` 提速

**涉及文件**

- `backend/src/quality-workflow/store.ts`：代际隔离 Worker 容器、可恢复故障受限重建与滑窗熔断、关闭交接互斥、统一休眠/stall 宽限检测。
- `backend/src/quality-workflow/database.ts`：新增复合索引、重写 `prune()`（严守“指纹过期且正文不存在”双条件 + 稳定游标翻页避免饥饿）、读路径清理节流、优化 `size()`。
- `backend/src/quality-workflow/sqlite-worker.ts`：确保 `close` 与异常错误码区分致命错误（含 `evidence.sqlite` 与 `perf-telemetry.sqlite` 两库版本错误）与瞬态错误。
- `backend/src/quality-workflow/runtime.ts`：`quality.log_read.failed` 补齐结构化原因字段（`errorCode`、`restartCount`、`generation`），便于后续大盘与日志归因。

**关键接口与状态契约**

1. **代际隔离与故障分级（对齐 `backend/src/activity/recording/store.ts` 模式）**：
   - 将原共享 `pending` 与单一 `failure` 改造为代际隔离容器：
     ```ts
     interface WorkerGeneration {
       readonly generation: number;
       readonly worker: Worker;
       readonly pending: Map<number, PendingRequest>;
       readonly exit: Promise<void>;
       failed: boolean;
     }
     ```
   - 单调递增 `private generation = 0`，当前活跃代际为 `private active: WorkerGeneration | null = null`，正在初始化中的单飞 Promise 为 `private spawning: Promise<WorkerGeneration> | null = null`。
   - **致命错误清单（不可恢复，写入 `private fatalFailure: Error | null`）**：
     - `unsupported_quality_schema`（`evidence.sqlite` 版本不兼容）
     - `unsupported_perf_telemetry_schema`（`perf-telemetry.sqlite` 版本不兼容，见 `backend/src/quality-workflow/perf-database.ts:85`）
     - `backend_mismatch`
     - `quality_store_closed`
   - **严格代际隔离与旧 Worker 退出门槛**：
     - 每个 Worker 注册的 `message`、`error`、`exit` 回调**仅作用于其闭包捕获的 `gen: WorkerGeneration`**（只清理 `gen.pending`，只在其仍为 `this.active === gen` 时置空 `this.active = null`），迟到的旧代际 `exit`/`error` 绝不触碰新一代 `WorkerGeneration` 的 `ready` 或业务请求。
     - 触发超时或异常需要回收旧代际 `oldGen` 时：
       1. 立即标记 `oldGen.failed = true`、解绑 `if (this.active === oldGen) this.active = null`、仅 reject `oldGen.pending` 中在途请求；
       2. 记录结构化日志 `quality.store.worker_recycled`（含 `generation`、`reason`、`inFlightCount`、`restartCountInWindow`）；
       3. 调用 `oldGen.worker.terminate()` 并保存 `this.retiringExit = oldGen.exit`。
     - 下一次请求进入 `ensureWorker()` 准备拉起新代际前：
       1. **必须先等待 `this.retiringExit` 在 3,000ms 内完成退出**；**若超过 3,000ms 旧 Worker 仍未退出，立刻中止替换、不拉起新 Worker，并向调用方返回 `503 quality_store_unavailable`**（严禁双 Worker 同时持有同一 SQLite 文件句柄；待后续 `oldGen.exit` 真正完成后自动清除 `this.retiringExit`，下一请求方可再尝试重建）。
       2. 校验滑窗熔断器：`restartTimestamps`（保留最近 `5 * 60_000ms` 内的自动重建时间）达到 **3 次**后开启 **60 秒**冷却熔断（`circuitOpenUntil`），冷却期内直接返回 `503 quality_store_unavailable`，冷却结束后半开允许重建。
   - **`dispose()` 与 `ensureWorker()` 关闭互斥交接**：
     - `dispose()` 置 `this.closing = true`，先等待 `this.spawning?.catch(() => undefined)` 落定；
     - `ensureWorker()` 在新代际 `ready` 返回后发布 `this.active = nextGen` 之前必须二次检查 `if (this.closing || this.fatalFailure)`——若已进入关闭或致命态，立刻对该新代际发送 `close` / `terminate` 并抛 `quality_store_closed`，绝不泄漏孤儿 Worker；
     - 随后 `dispose()` 关闭并等待当前 `active` 与 `retiringExit` 完成退出，最终置 `fatalFailure ??= new QualityStoreError(503, "quality_store_closed")`。
   - 验证注入选项：`QualityStore.create(..., options?: { requestTimeoutMs?: number; maxRestartsInWindow?: number; restartWindowMs?: number; circuitCooldownMs?: number; stallGraceMs?: number; heartbeatIntervalMs?: number; wakeGapThresholdMs?: number; retireTimeoutMs?: number })`，生产默认 `15_000 / 3 / 300_000 / 60_000 / 15_000 / 2_000 / 5_000 / 3_000`。

2. **回调顺序无关的休眠 / Event-Loop Stall 宽限检测**：
   - `QualityStore` 维护 `lastLoopTickAt = Date.now()`（由 `heartbeatIntervalMs` 默认 2s 的 `unref()` 定时器刷新）与 `lastWakeAt = 0`。
   - 提供统一共享检测函数 `detectWakeGap(now: number): boolean`：
     ```ts
     private detectWakeGap(now: number): boolean {
       if (now - this.lastLoopTickAt > this.wakeGapThresholdMs) {
         this.lastWakeAt = now;
         this.lastLoopTickAt = now;
         return true;
       }
       return false;
     }
     ```
   - 心跳回调中调用 `this.detectWakeGap(now); this.lastLoopTickAt = now;`。
   - **请求超时回调触发时，先主动调用 `this.detectWakeGap(Date.now())`**，再判断是否满足 `this.lastWakeAt >= req.startedAt && !req.extended`：
     - 若满足：置 `req.extended = true`，为该请求重设**唯一一次** `stallGraceMs` 定时器（无论超时回调早于还是晚于心跳回调触发，都能稳定获得且**至多获得 1 次**宽限）；
     - 若不满足（未发生唤醒跳变，或已延展过 1 次仍未响应）：立即判定 `quality_store_timeout` 并回收该代际 Worker。

3. **SQLite `prune()` 与 `size()` 优化（严守 `user_version = 1`、权威指纹语义与完整游标翻页）**：
   - 建表阶段补充幂等索引：
     - `CREATE INDEX IF NOT EXISTS fingerprints_at_key ON fingerprints(at, key);`
     - `CREATE INDEX IF NOT EXISTS events_received_at ON events(receivedAt);`
   - **权威回执指纹不可违反的双条件 + 无饥饿游标翻页**：
     - 容量淘汰可以在保留期内删除 `events` 正文，此时其 `fingerprints` 仍是去重、`sequence_conflict` 与断序补齐（`receivedSequences`）的唯一权威记录；**严禁删除未过期指纹**。
     - 清理 `fingerprints` **严格限定**同时满足两个条件：**`fingerprints.at < cutoff`（已过保留期）AND 对应事件正文在 `events` 表中已不存在**；
     - 为防止前 1,000 条“过期但正文仍被 `pinned` 保留”的指纹永远遮挡第 1,001 条可删孤儿指纹，在单个 `prune()` 周期内按复合索引 `fingerprints_at_key` 用稳定游标 `(cursorAt, cursorKey)` **翻页扫完所有 `at < cutoff` 分区**：
       ```sql
       -- 首页
       SELECT key, at FROM fingerprints WHERE at < ? ORDER BY at, key LIMIT 1000
       -- 续页（直至返回空集）
       SELECT key, at FROM fingerprints
       WHERE at < ? AND (at > ? OR (at = ? AND key > ?))
       ORDER BY at, key LIMIT 1000
       ```
       每页在 JS 内从右侧按最后两个 `:` 解析 `(sourceId, streamId, seq)` 并通过 `events` 既有唯一索引 `UNIQUE(sourceId, streamId, seq)` 点查 `SELECT 1 FROM events WHERE sourceId=? AND streamId=? AND seq=? LIMIT 1`，对正文不存在的键按每批 ≤ 500 条执行 `DELETE FROM fingerprints WHERE key IN (...)`，随后将 `(cursorAt, cursorKey)` 推进到该页最后一行继续翻页直到遍历完毕。
   - 清理过期/超容 `events` 保持 `pinned`（未关闭问题 `evidenceIds` + `ledger.pending`）完整保留与 `state.cleanedThrough` 单调推进，将逐条 `DELETE FROM events WHERE receiveId=?` 改为每批 ≤ 500 条的批量删除。
   - `size(state)` 在单次 `prune()` 事务内仅序列化计算 `stateBytes` 一次并增量维护，消除循环内反复 `JSON.stringify(734KB)`；读路径 `events()` 仅当距上次 `lastPrunedAt >= 60_000ms` 时才执行轻量过期清理（写路径 `ingest` / `commit` / `recordKnownTerminals` 仍严格执行容量护栏）。

---

#### WP1B：`CodeReview` 休眠区间感知超时、统一 `blockKind` 派生与共用路径事实接入

**涉及文件**

- `packages/shared/src/terminal/code-review.ts`：定义 `CodeReviewBlockKind = "quality_gate" | "runtime_fault" | "human_handoff"`、在 `CodeReviewRun` 新增可选字段 `blockKind?: CodeReviewBlockKind`、导出共享纯函数 `deriveCodeReviewBlockKind(run)`。
- `backend/src/utils/path.ts` 与 `backend/src/bootstrap/terminal-task-monitoring.ts`：在 `StoragePaths` 与 `resolveStoragePaths()` 正式新增共用字段 `terminalCodeReviewsDir: path.join(browserProfileDir, "terminal-code-reviews")`，`terminal-task-monitoring.ts`、事实采集与编排层统一复用，消除拼接漂移。
- `backend/src/terminal/code-review/store.ts`：在 `ReviewRecord` 新增可选字段 `activeElapsedMs?: number`、`lastProgressTickAt?: number`、`sleepAdjustedMs?: number`、`sleepIntervals?: Array<{ startAt: number; endAt: number; adjustedMs: number }>`（向后兼容旧 `state.json`）。
- `backend/src/terminal/code-review/service.ts`：实现无重复扣除的休眠区间时钟、**仅补偿原生完成时刻之前挂起时段**的 `finishedInTime` 判定、24h 绝对墙钟兜底，以及统一写/读输出边界 `syncBlockKind()` / `toPublicRun()`。
- `backend/src/terminal/code-review/outcome.ts` 与 `plan-snapshot.ts`：在落盘结果与刷新过期状态时复用同一 `deriveCodeReviewBlockKind()`，并在 `handleReviewerTimeout` 错误消息中明确超时类型。
- `backend/src/terminal/code-review/prompt.ts`：明确 `目标核验：` 仅在**阻断级用户必需目标未达成**时标 `failed`，纯 P2/P3 非阻塞瑕疵不得拉低 `coverageComplete` 触发 `review_goal_failed`。
- `frontend/src/components/terminal/code-review/status.tsx`：基于 `run.blockKind ?? deriveCodeReviewBlockKind(run)` 区分展示质检拦截（`quality_gate`）、人工接管（`human_handoff`）与运行故障（`runtime_fault`）。
- `scripts/harness-facts/refresh.mts`、`scripts/harness-evolution/orchestrator.mts`、`scripts/harness-evolution/incidents.mts` 与 `backend/src/daily-overview/harness-facts-reader.ts`：新增只读 `code_review` 事实采集源（默认读取 `path.join(resolveStoragePaths().terminalCodeReviewsDir, "state.json")`，支持 `--code-reviews-state <path>` 覆盖），按 `deriveCodeReviewBlockKind(run)` 归类并仅将 `runtime_fault` 计入 Review 基础设施故障计数。

**关键接口与状态契约**

1. **三分类 `blockKind` 与统一写/读边界（100% 覆盖历史记录与全部故障路径）**：
   - `deriveCodeReviewBlockKind(run: Pick<CodeReviewRun, "phase" | "error">): CodeReviewBlockKind | undefined`：
     - `run.phase === "completed"` 且 `run.error?.code === "review_stale"` → `"quality_gate"`（计划在审查期间或之后变更而过期，属质检失效而非运行故障）；
     - `run.phase === "blocked"`：
       - `review_goal_failed`、`review_incomplete`、`no_changes`、`no_reviewable_changes`、`review_stale` → `"quality_gate"`；
       - `human_control`、`restart_requires_human` → `"human_handoff"`（人工接管/重启需人工确认，独立于运行故障与质检拦截）；
       - 其余所有 `blocked` 错误码（`review_timeout`、`terminal_unavailable`、`target_changed`、`reviewer_unavailable`、`reviewer_launch_failed`、`reviewer_hooks_unavailable`、`report_invalid`、`dispatch_unknown`、`final_unavailable`、`review_unavailable`、`active_child_tasks` 等）→ `"runtime_fault"`；
     - `run.phase === "failed"` → `"runtime_fault"`；
     - 其余 `phase`（`preparing` / `starting` / `reviewing` / 无 `review_stale` 的 `completed` / `cancelled`）→ `undefined`。
   - **统一输出与落盘边界**：
     - 写边界：`service.ts` 的 `touch(record)` 与 `applyStalePlanReviewUpdates()` 持久化前统一执行 `record.run.blockKind = deriveCodeReviewBlockKind(record.run)`（覆盖 `wake()` catch 写入的 `no_changes` / `review_timeout` / `review_unavailable`、`advance()` 写入的 `failed`、`outcome.ts` 写入的 `review_goal_failed` / `review_incomplete` / `review_stale`、以及 `plan-snapshot.ts` 的后置 `review_stale`）；
     - 读边界：`service.ts` 的 `toPublicRun(run)`（在 `create`、`close`、`list`、`detail`、`listRunsSnapshot` 全部复用）对缺失 `blockKind` 的历史旧记录自动派生 `blockKind = deriveCodeReviewBlockKind(run)`。
   - **`harness-facts` 实际数据源接入**：
     - 在 `backend/src/utils/path.ts` 的 `StoragePaths` 新增 `terminalCodeReviewsDir: path.join(browserProfileDir, "terminal-code-reviews")`，`backend/src/bootstrap/terminal-task-monitoring.ts` 直接消费该字段；
     - `scripts/harness-facts/refresh.mts` 新增 `collectCodeReviews(codeReviewsStateFile, put)`，默认路径为 `path.join(resolveStoragePaths().terminalCodeReviewsDir, "state.json")`（`orchestrator.mts` 同步透传，CLI 支持 `--code-reviews-state <path>` 覆盖供隔离测试注入），只读解析 `state.json` 的 `records`，对每条记录统一调用 `deriveCodeReviewBlockKind(record.run)` 写入 `source = "code_review"`；统计与异常聚合仅将 `blockKind === "runtime_fault"` 计为基础设施故障。

2. **无重复扣除的休眠区间时钟 + 仅补偿完成前挂起时段（杜绝“先超时完成、后休眠免死”）**：
   - 在 `CodeReviewServiceTimeouts` 新增可选配置（及可选 `now?: () => number` 注入用于确定性验证）：
     - `sleepGapThresholdMs?: number`（默认 `30_000`）
     - `sleepGapClampedStepMs?: number`（默认 `5_000`）
     - `maxWallClockMs?: number`（默认 `24 * 60 * 60_000`）
   - 阶段进入 `starting` 或切换至 `reviewing` 时：初始化 `record.startedAt = now`、`record.activeElapsedMs = 0`、`record.lastProgressTickAt = now`、`record.sleepAdjustedMs = 0`、`record.sleepIntervals = []`。
   - 每次 `advance(record)` 采样时（含定时器与终端事件唤醒），**无条件推进 `record.lastProgressTickAt = now`**，并在单轮生命周期内完整保留 `sleepIntervals`（受 `maxWallClockMs = 24h` 与 `sleepGapThresholdMs = 30s` 物理封顶，单轮理论上限 ≤ 2,880 段、日常仅数段；**严禁按固定段数如 64 段截断丢弃早期休眠区间**，避免第 65 段挤掉先前补偿导致按时完成被误杀）：
     ```ts
     if (record.lastProgressTickAt === undefined) {
       record.activeElapsedMs = Math.max(0, now - record.startedAt);
       record.sleepAdjustedMs = 0;
       record.sleepIntervals = [];
       record.lastProgressTickAt = now;
     } else {
       const prev = record.lastProgressTickAt;
       const rawDelta = Math.max(0, now - prev);
       if (rawDelta > this.sleepGapThresholdMs) {
         const adjustedMs = rawDelta - this.sleepGapClampedStepMs;
         record.activeElapsedMs =
           (record.activeElapsedMs ?? 0) + this.sleepGapClampedStepMs;
         record.sleepAdjustedMs = (record.sleepAdjustedMs ?? 0) + adjustedMs;
         record.sleepIntervals = [
           ...(record.sleepIntervals ?? []),
           { startAt: prev, endAt: now, adjustedMs },
         ];
       } else {
         record.activeElapsedMs = (record.activeElapsedMs ?? 0) + rawDelta;
       }
       record.lastProgressTickAt = now;
     }
     ```
   - **仅补偿原生完成时刻 `completedMs` 之前可归属的挂起时段**：
     ```ts
     function sleepAdjustedBefore(
       intervals: ReadonlyArray<{
         startAt: number;
         endAt: number;
         adjustedMs: number;
       }>,
       completedMs: number,
       clampedStepMs: number,
     ): number {
       let total = 0;
       for (const seg of intervals) {
         if (seg.startAt >= completedMs) continue; // 完成之后的休眠绝不追溯补偿
         if (seg.endAt <= completedMs) {
           total += seg.adjustedMs;
         } else {
           const overlap = completedMs - seg.startAt;
           total += Math.max(
             0,
             Math.min(seg.adjustedMs, overlap - clampedStepMs),
           );
         }
       }
       return total;
     }
     ```

     - 令 `budgetMs = run.phase === "starting" ? this.startingTimeoutMs : this.reviewingTimeoutMs`；
     - 若 `completedAt !== null`：
       `const completedMs = Date.parse(completedAt);`
       `const priorSleepMs = sleepAdjustedBefore(record.sleepIntervals ?? [], completedMs, this.sleepGapClampedStepMs);`
       `const activeAtCompletion = Math.max(0, completedMs - record.startedAt - priorSleepMs);`
       `const finishedInTime = Number.isFinite(completedMs) && activeAtCompletion <= budgetMs && (completedMs - record.startedAt) <= this.maxWallClockMs;`
     - 反例核验（先超时完成、后休眠）：`startedAt = 0`，`59:59` 活跃 tick，`60:01` 完成，`60:02` 起休眠 2 小时后观测 → `seg.startAt (60:02) >= completedMs (60:01)` → `priorSleepMs = 0` → `activeAtCompletion = 60:01 > 60:00` → **`finishedInTime = false` → 触发 `review_timeout`**；
     - 正例核验（先休眠 2 小时、再按时完成）：`startedAt = 0`，`10:00–2:10:00` 休眠（`adjustedMs = 2h - 5s`），唤醒后 `2:25:00` 完成 → `seg.endAt <= completedMs` → `priorSleepMs = 2h - 5s` → `activeAtCompletion = 25m05s <= 60:00` → **`finishedInTime = true` → 正常 `completed`**。
     - 超时触发条件：`const exceededActiveBudget = (record.activeElapsedMs ?? 0) > budgetMs;` 与 `const exceededMaxWallClock = now - record.startedAt > this.maxWallClockMs;`；当 `(exceededActiveBudget || exceededMaxWallClock) && !finishedInTime` 时触发 `handleReviewerTimeout(...)`。
   - 持久化节流：仅当 `activeElapsedMs` 距上次落盘增长 `>= 15_000ms` 或刚发生休眠跳变（`rawDelta > this.sleepGapThresholdMs`）时执行 `this.touch(record)`。

---

### WP2 · 评测体系去虚向实（专用 Dev Session 写前门禁、真终端闭环、口语路由与大库韧性回归）

**涉及文件**

- `evals/core/live-harness.ts`：新增写前专用 Dev Session 硬门禁 `assertIsolatedDevSessionTarget()` 及实例化 `rw` 参数生成器 `buildIsolatedRwArgs()`。
- `evals/suites/subtask-orchestration/live-runner.ts`（新建）、`provider.ts`、`cases/live-scenarios.yaml`（新增 `SO-LIVE-001`、`SO-LIVE-002`）。
- `evals/suites/code-review-loop/live-runner.ts`、`replay-runner.ts`、`provider.ts`、`cases/live-scenarios.yaml`（新增 `CRL-LIVE-005` 走 `live_terminal`、`CRL-REPLAY-SLEEP-AND-BLOCK` 走 `replay-runner.ts` 显式 batch，并在 `CRL-LIVE-001..003` 报告中显式标记 `probeOnly: true`）。
- `evals/suites/skill-routing/cases/replay-routing.json` & `cases/live-scenarios.yaml`（新增 6 条自然口语正/负例与 `SR-LIVE-005`）。
- `scripts/verify/quality-store-resilience.mts`（新建）与 `package.json`（新增 `verify:quality-store-resilience` 脚本入口）。
- 配套测试计划（本轮已同步更新并通过 `pnpm testplan:validate`）：
  - `docs/testing/quality/closed-loop-and-latency.testplan.yaml`（`QCL-007`、`QCL-008`）
  - `docs/testing/terminal/independent-code-review-lifecycle.testplan.yaml`（`ICL-010`、`ICL-011`）
  - `docs/testing/platform/harness-self-evolution.testplan.yaml`（`EVOLVE-006`）

**写前专用 Dev Session 身份校验与 `rw` 实例绑定（对齐实际 `dev` 契约）**

1. 在 `evals/core/live-harness.ts` 实现 `assertIsolatedDevSessionTarget(target, options?: { expectedRepoHead?: string; requireCleanSource?: boolean })`，与 `scripts/harness-evolution/pr-validation.mts`（`validateCanary` / `verifyDevSessionCanary`）保持同一权威口径：
   - 若 `target` 缺省、为空或等于 `"stable"`，直接抛出错误拒绝执行（首次写操作前即中止，零写入）；
   - 请求 `${origin}/health`（其中 `origin = new URL(baseUrl).origin`），强制校验：
     1. `health.environment?.kind === "dev"`（实际 Dev Session `/health` 返回 `"dev"`，严禁 `"stable"`）；
     2. `health.environment?.instanceId` 非空、不等于 `"stable"` 且匹配安全标识 `/^[a-zA-Z0-9._-]{1,80}$/`；
     3. `health.environment?.configRoot` 非空，经 `realpath` 解析后：**绝不等于本机 Stable 根目录 `~/.runweave`**，且必须位于合法隔离路径（`~/.runweave/dev-sessions/<instanceId>` 或独立临时隔离根目录，并与 `instanceId` 对应）；
     4. 通过 `pnpm --silent dev:status --session <instanceId> --json` 核实：`state === "ready"`、`devSessionId === instanceId`、`services.backend.ownership === "dedicated"`、`services.backend.url` 归一化后等于 `origin`；
     5. 若传入 `expectedRepoHead`，核对 `health.sourceRevision === expectedRepoHead`（且在 `requireCleanSource` 时 `source.dirty === false`）。
   - **子进程实例绑定（严禁依赖 `rw` 不读取的 `RUNWEAVE_BASE_URL`）**：
     - 普通 `rw` CLI 的 `resolveRunweaveBaseUrl()`（`packages/runweave-cli/src/config/profile-store.ts:141-165`）通过 `--instance`、`--config-dir`、`--backend-port` 解析配置与地址；
     - 导出 `buildIsolatedRwArgs(verifiedTarget)` 返回 `["--instance", verifiedTarget.instanceId, "--config-dir", verifiedTarget.configRoot, "--backend-port", String(verifiedTarget.port)]`；
     - 所有外部 `rw` 写命令（`terminal project/create/task/review`）均强制拼入 `buildIsolatedRwArgs(verifiedTarget)`；拉起受控父/子终端时，通过隔离 Dev Session Backend 自身启动的终端会话及显式 `--instance <id> --config-dir <configRoot> --backend-port <port>` 调用 `rw`，确保所有写客户端严格命中同一个 `dedicated` 实例。

**新增核心用例清单**

1. **`subtask-orchestration` 真托管终端闭环（`SO-LIVE-001`、`SO-LIVE-002`）**：
   - **`SO-LIVE-001`（`executionKind: live_terminal`，`split: regression`）**：先过 `assertIsolatedDevSessionTarget()`，在专用 Dev Session + 临时 Git worktree 的真实托管父终端中并发派发 **2 个** `codex` `--deliver-to-source` 子任务（分别独占修改不同文件），验证：两个子终端真实完成握手、互不踩踏文件、两条 `[runweave-task-result:...]` 自动回执完整送达父终端且 `actions.editedFiles` 准确无交叉、最终安全清理释放名额。
   - **`SO-LIVE-002`（`executionKind: live_terminal`，`split: capability`）**：同样过隔离写前门禁，使用 `--provider agy` 派发同 Worktree 子任务，首轮完成后通过 `rw terminal task send --revision` 发起第二轮热复用追问，验证两轮自动回执送达且复用同一子终端/线程（零冷启动重建）。
2. **`code-review-loop` 跨 Provider Plan Review 与休眠/分类状态机验证**：
   - **`CRL-LIVE-005`（`executionKind: live_terminal`，`split: regression`）**：在专用 Dev Session 中拉起真实 `agy` 来源终端并落盘一份含明确矛盾的 Markdown 计划文件（如 `docs/plans/eval-plan-sample.md`），通过经实例绑定的真实 CLI 参数发起跨 Provider 独立 Plan Review（**使用 `start` 实际接受的 `--plan`，严禁使用 `list` 专用的 `--kind`**）：
     ```bash
     rw terminal review start <sourceTerminalId> \
       --instance <devSessionId> \
       --config-dir <devConfigRoot> \
       --backend-port <devPort> \
       --request-id <uuid-r1> \
       --plan "docs/plans/eval-plan-sample.md" \
       --provider codex \
       --json
     ```
     收到第 1 轮 P1 反馈后修订计划文件，再以同一 `<sourceTerminalId>`、同一 `--plan` 路径和新的 `--request-id <uuid-r2>` 发起第 2 轮复审；硬断言：`source.replyTarget.provider === "agy"`、`run.reviewerProvider === "codex"`、两轮共享同一 `caseId`、第 2 轮 `snapshot.fingerprint` 相对第 1 轮变化、最终 `caseStatus === "passed"` 且两轮均关联 `trajectoryId`。
   - **`CRL-REPLAY-SLEEP-AND-BLOCK`（`executionKind: snapshot_replay`，`replayBatch: "sleep_and_block_classification"`，显式注册在 `evals/suites/code-review-loop/replay-runner.ts`）**：包含 **6 个显式编号子场景**（写入 `trials.jsonl` 时 `caseId` 为各自子场景 ID，`metrics.extra.replayBatch === "sleep_and_block_classification"`）：
     - `CRL-SLEEP-001`：跨预算休眠跳变（2 小时 > 60 分钟默认预算）后再连续推进 3 个 1 秒正常 tick，验证 `activeElapsedMs === 5_000 + 3_000 = 8_000`（不重复扣除、不误杀）；
     - `CRL-SLEEP-002`：**先休眠再按时完成（含 >64 段多段休眠不截断验证）**——① `10:00–2:10:00` 休眠 2 小时、唤醒后 `2:25:00` 延迟观测到原生 `completedAt`，验证 `priorSleepMs = 2h - 5s`、`finishedInTime === true` 且进入 `completed`；② 同一轮经历 **65 次各 60 秒休眠跳变**、实际活跃 59 分 30 秒完成并在 40 秒后延迟观测原生历史，验证完整保留全部 65 段补偿、`finishedInTime === true` 不误判 `review_timeout`；
     - `CRL-SLEEP-003`：**先超时完成后休眠（防追溯免死）**——`59:59` 活跃 tick、`60:01` 超时完成、`60:02` 起休眠 2 小时后唤醒观测，验证 `priorSleepMs === 0`、`finishedInTime === false` 且准确触发 `review_timeout`；
     - `CRL-SLEEP-004`：无休眠持续活跃超过预算，以及超过 24 小时绝对墙钟兜底上限，均触发 `review_timeout` 且 `blockKind === "runtime_fault"`；
     - `CRL-BLOCK-001`：`wake()` catch 抛 `no_changes` / `review_timeout`、`advance()` 落盘 `failed`、`outcome.ts` 落盘 `review_incomplete` / `review_goal_failed`、`plan-snapshot.ts` 标记 `completed + review_stale`、`human_control` / `restart_requires_human`、以及无 `blockKind` 字段的历史记录读取，全部精确派生 `quality_gate` / `human_handoff` / `runtime_fault`；
     - `CRL-BLOCK-002`：分别通过默认路径（临时 `browserProfileDir` 经 `resolveStoragePaths().terminalCodeReviewsDir`）与 `--code-reviews-state` 覆盖参数运行 `refreshHarnessFacts()`，注入 1 条真实 `runtime_fault` 与 1 条 `quality_gate` 记录，核对 `index.sqlite` 的 `code_review` 事实写入与最终故障计数仅计入 `runtime_fault` 1 条。
3. **`skill-routing` 去过拟合**：
   - 在 `replay-routing.json` 增加 **6 条自然口语**（不含“非阻塞派发 / Worktree / codex 子任务 / 回执”等术语）：4 条正例（多模块并行拆分并最后统一 review → 允许 `subagent-split-check` / `terminal-subtask`）+ 2 条负例（单文件拼写修改 → 禁止 `terminal-subtask`）。
   - 在 `live-scenarios.yaml` 新增 `SR-LIVE-005`（真实 CLI 宿主在自然口语多模块拆分请求下首轮触发 `terminal-subtask` 或 `subagent-split-check`）。
4. **`scripts/verify/quality-store-resilience.mts`（大库性能 + 代际隔离 + 权威指纹翻页 + 回调顺序压测）**：
   - 场景 1（大库性能 + 权威指纹 + 1,001 条游标翻页）：构造 45,000 行 `events` + 45,000 行 `fingerprints` + ~700 KB `state.body` 的隔离库，硬断言单次 `ingest()` + `prune()` `< 500ms`；构造**未过期但触发容量淘汰**的 `events` 删除，验证其 `fingerprints` 完整保留、同序号重传返回 `duplicateCount === 1`（不报 `sequence_dropped`、断序不重复入库）、冲突载荷报 `409 sequence_conflict`、`pinned` 证据不删且 `cleanedThrough` 准确推进；另构造 **1,000 条过期但正文仍被 `pinned` 保留的指纹 + 第 1,001 条过期孤儿指纹**，执行一次 `prune()` 确认前 1,000 条全保留、第 1,001 条在单次清理周期内被准确删除。
   - 场景 2（代际隔离 + 迟到 `exit` + 关闭交接 + 双库致命版本）：验证并发读场景下超时回收旧 Worker 后自动重建恢复可读；注入旧 Worker 迟到 `exit` 不拒绝新一代 `ready`/业务请求；验证旧 Worker 超 3s 未退出时拒绝强行发布双 Worker；验证 `dispose()` 与 `spawning` 竞态不泄漏 Worker；分别构造 `evidence.sqlite`（`user_version = 99`）与 `perf-telemetry.sqlite`（`user_version = 99`）验证两者均判定为不可恢复致命错误；验证滑窗 3 次崩溃触发熔断及冷却后恢复。
   - 场景 3（两种回调顺序的休眠宽限）：按比例缩短 `heartbeatIntervalMs` / `requestTimeoutMs` / `wakeGapThresholdMs`，分别在“心跳先触发”与“**请求超时回调早于心跳触发**”两种次序下验证均获得且至多获得 1 次宽限，真正卡死请求在 1 次宽限后准确超时回收。

---

### WP3 · `harness-evolution` 迁离临时 Worktree 并完成首次 `pr_only` 隔离演练

**涉及文件**

- `scripts/harness-evolution/scheduler.mts`：新增 `resolveCanonicalMainRepoRoot(startDir)`（通过 `git rev-parse --git-common-dir` 解析主仓库稳定根目录）与 `.worktree/` 拒绝门禁（显式传入位于 `.worktree/` 下的 `repoRoot` 且未传 `allowWorktree: true` 时拒绝安装）。
- `scripts/harness-evolution/pr-validation.mts`：导出 `withCanary()` 与 `verifyDedicatedDevSession()` 供 `candidate-prep.mts` 与 `pr-flow.mts` 复用。
- `scripts/harness-evolution/candidate-prep.mts`：首次准备 `live_*` 候选时不再在缺少 `canaryUrl` 时直接记 `requires_isolated_canary` 跳过，而是支持复用的基线托管 canary（`withCanary(verifier, row, mainCommit, lease, options.canaryUrl, ...)` 按干净 `main` SHA 自动启停专属基线 canary 完成 `baselineRun()`）；并支持可选 `options.fingerprint` 精确筛选目标事件。
- `scripts/harness-evolution/orchestrator.mts` & `cli.mts`：
  - `schedule install` 补 `--repo-root` 与 `--allow-worktree` 参数透传（回显 `repoRoot` 与 `isMainWorktree`）；
  - `cycle` 新增可选 `--fingerprint <failureFingerprint>`（绑定同一目标候选，防止多轮续跑按全库排序漂移）与 `--review-backend-url <url>`（隔离演练承载独立 Review 的专用 Dev Session，与基线/候选 canary 分离）；
  - **`orchestrator.mts` 两处 `ready()` 检查（调用 `prepareCandidate` 前与判断 `requires_clean_main` 前）在传入 `options.fingerprint` 时必须附加 `AND failureFingerprint = ?`**，防止全库中无关的 `reproduced` 候选 B 遮蔽目标 `detected` 候选 A 导致跳过 `prepareCandidate` 并在 `advanceRepair` 返回 `no_candidate`；
  - `orchestrator.mts` 同步透传 `codeReviewsState`（默认取 `path.join(resolveStoragePaths().terminalCodeReviewsDir, "state.json")`）。
- `scripts/harness-evolution/pr-flow.mts`：
  - 支持 `options.fingerprint` 精确匹配目标候选；
  - 调用 `nativeReviewTerminal()` 与 `rw terminal review start/show` 时，若传入 `--review-backend-url`（或隔离演练模式），先执行 `assertIsolatedDevSessionTarget()` 校验其为 `dedicated` `dev` 实例，再将 `buildIsolatedRwArgs(verifiedReviewTarget)`（`--instance <id> --config-dir <configRoot> --backend-port <port>`）显式传入每一次 `rw` 子进程（绝不依赖 `RUNWEAVE_BASE_URL` 或继承指向 Stable 的默认配置）；
  - 候选验证阶段不沿用基线 URL，继续使用 `withCanary(work, row, head, lease, undefined, ...)` 按候选提交 SHA 从候选 worktree 启停专属 canary。
- `scripts/verify/harness-evolution-scheduler.mts`：补充 `.worktree/` 防护断言（默认解析主仓库 + 显式临时路径拒绝安装）。

**本机运维迁移与首次 `pr_only` 多轮隔离演练步骤（WP1+WP2+WP3 代码合入 `main` 且主仓库同步后执行）**

1. **同步稳定主仓库**：确认稳定主仓库根目录（`<main-repo-root>`）处于干净 `main`（非 `.worktree/*` 临时目录）。
2. **重装 LaunchAgent（保持 `observe`）**：
   ```bash
   pnpm harness-evolution -- schedule install --mode observe --load --state-root ~/.runweave
   plutil -lint ~/Library/LaunchAgents/com.runweave.harness-evolution.plist
   ```
   核对 `WorkingDirectory` 指向主仓库且不含 `.worktree/`；执行 `schedule run-once --trigger manual --mode observe` 确认回执写入且 `error: null`。
3. **首次受控 `pr_only` 多轮有界隔离演练（不改 LaunchAgent 常驻模式）**：
   - 先启动一个专用 Dev Session 承载演练独立 Review（获取 `<isolated-review-url>`，演练前校验其 `/health` 为 `environment.kind === "dev"`、`ownership === "dedicated"` 且 `configRoot` 位于 `~/.runweave/dev-sessions/<id>`）；
   - 从当前 `incidents.sqlite` 选定一个明确目标候选指纹 `<target-fp>`（或隔离验证场景下构造的可复现候选），通过 `--fingerprint <target-fp>` 绑定该候选；
   - 基线准备由 `candidate-prep.mts` 通过 `withCanary()` 按 `main` SHA 自动启停专属基线 canary（或显式传入匹配 `main` SHA 的 `--canary-url` 仅用于基线阶段），后续候选验证由 `validateCandidate()` 通过 `withCanary()` 按候选提交 SHA 自动启停专属候选 canary，避免单 URL SHA 冲突；
   - 绑定同一 `<target-fp>` 有界续跑（最多 3 次 `cycle`，每轮续跑前查询 `incidentProgress.fingerprint` 与 `incidentProgress.reviewId` 确认与目标一致，必要时对照 `incidents.failureFingerprint`）：
     ```bash
     pnpm harness-evolution -- cycle --mode pr_only \
       --fingerprint "<target-fp>" \
       --max-open-prs 1 --max-prepare-candidates 1 \
       --review-backend-url "<isolated-review-url>" \
       --state-root ~/.runweave
     ```

     - 第 1 次 `cycle` 若返回 `repair.status === "awaiting_review"`（附 `reviewId`），等待该独立 Review 结束后，核对 `incidentProgress.fingerprint === <target-fp>` 且 `incidentProgress.reviewId` 与上一轮一致再续跑第 2/3 次 `cycle`，直至离开中间态进入终态；
     - **严禁以 `no_candidate` 或中间态 `awaiting_review` 冒充出单验证通过**：分别留证门禁拒绝分支与实际 Draft PR 出单分支（出单分支核对 `repair.url` 指向真实 Draft PR）；
   - **演练后必查 3 项状态**：
     1. 查询 `~/.runweave/harness-evolution/incidents.sqlite` 的 `cycleLease` 表确认无残留活租约；
     2. 查询专用 Review 实例确认演练终端/Review 均落在其隔离 `configRoot`；
     3. 对比演练前后本机 Stable `terminal-session-store.json`、`terminal-tasks/state.json`、`terminal-code-reviews/state.json` 的记录数与修改时间，证明 Stable **零写入**。
4. **演练通过后由用户拍板**：再决定是否将 LaunchAgent 切为 `--mode pr_only --interval-seconds 21600`。

---

## 4. 验收标准与验证方式

### 关联测试计划（已同步更新并通过 `pnpm testplan:validate`）

- `docs/testing/quality/closed-loop-and-latency.testplan.yaml`：**`QCL-007`**（代际隔离自动重建、旧 Worker 退出门槛、迟到 `exit`、关闭交接、双库致命版本、滑窗熔断及两种回调次序的休眠宽限）、**`QCL-008`**（45k 行生产体量清理 `< 500ms`、未过期容量淘汰后权威指纹保留、`cleanedThrough` 推进及 1,000 条固定 + 第 1,001 条过期孤儿指纹完整翻页删除）。
- `docs/testing/terminal/independent-code-review-lifecycle.testplan.yaml`：**`ICL-010`**（跨预算休眠跳变 + 连续 tick 不重复扣除 + 先休眠再按时完成通过 + 先超时完成后休眠不免死 + 24h 兜底）、**`ICL-011`**（统一输出边界 `blockKind` 三分类、历史记录无损派生及 `harness-facts` 默认/覆盖双路径 `code_review` 事实准确计数）。
- `docs/testing/platform/harness-self-evolution.testplan.yaml`：**`EVOLVE-006`**（LaunchAgent 默认绑定主仓库并拒绝 `.worktree/` 路径）。

### 分工作包验证命令与硬核对标准（禁止跳题假绿）

> **按赛道与执行类型分层的 `manifest.json` + `trials.jsonl` 核对硬规则**：
>
> 1. **`code-review-loop` 回放批次**（`CRL-REPLAY-SLEEP-AND-BLOCK`）：① 先查 `~/.runweave/evals/runs/<runId>/manifest.json` 确认 `caseIds` 包含父批次 ID；② 再查 `trials.jsonl` 确认 `metrics.extra.replayBatch === "sleep_and_block_classification"` 且**全部 6 个预期子场景 ID**（`CRL-SLEEP-001..004`、`CRL-BLOCK-001..002`）均精确命中、`executionKind === "snapshot_replay"` 且 `passed === true`。
> 2. **`skill-routing` 回放批次**（`SR-REPLAY-*`）：① 查 `manifest.json` 的 `caseIds` 含对应父批次 ID；② 查 `trials.jsonl` 按 `caseGroup` 与各子题 `caseId`（即 `replay-routing.json` 的 `item.id`，覆盖全部 6 条新增自然口语正/负例）核对 `executionKind === "snapshot_replay"`、`passed === true`（`skill-routing` 回放不写 `metrics.extra.replayBatch`）。
> 3. **`skill-routing` 宿主触发单题**（`live_service`，`SR-LIVE-005`）：核对 `manifest.json` 的 `caseIds` 与 `trials.jsonl` 中原 `caseId === "SR-LIVE-005"` 的 `executionKind === "live_service"`、`passed === true`、CLI 工具轨迹提取的 `observedSkills` 与全部 `postChecks`（不套用 `live_terminal` 专属的 `liveEvidence.backendBaseUrl` 与 Hook 计数）。
> 4. **托管终端真测单题**（`live_terminal`，`SO-LIVE-001`、`SO-LIVE-002`、`CRL-LIVE-005`）：核对 `manifest.json` 的 `caseIds` 与 `trials.jsonl` 中对应原 `caseId` 的 `executionKind === "live_terminal"`、`passed === true`、`liveEvidence.backendBaseUrl === isolatedOrigin` 及真实 Hook 观测数 `> 0`。

| 工作包                                 | 验证命令                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 预期通过标准                                                                                                                                                                                                                                                                                                                                                                                                        | 失败判定                                                                                                                                                          |
| :------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **静态与架构门禁**                     | `pnpm typecheck && pnpm architecture:check && pnpm testplan:validate`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 全部退出码 `0`                                                                                                                                                                                                                                                                                                                                                                                                      | 任一类型错误、跨层导入违规或 testplan schema 失败                                                                                                                 |
| **WP1A（QualityStore）**               | `pnpm --dir backend exec tsx ../scripts/verify/quality-store-resilience.mts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 45k 库清理 `< 500ms`；未过期容量淘汰指纹不丢；1,000 条固定 + 第 1,001 条孤儿单周期删净；代际隔离/迟到 `exit`/关闭互斥/双库致命版本/两种回调顺序宽限/熔断恢复全通过                                                                                                                                                                                                                                                  | 任一子场景失败、第 1,001 条遗留、耗时超标、或出现永久 503 / 重复入库                                                                                              |
| **WP1B（CodeReview + 事实源）**        | `pnpm eval:run -- --suite code-review-loop --mode replay --case CRL-REPLAY-SLEEP-AND-BLOCK --skip-judge`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `manifest.json` 含 `CRL-REPLAY-SLEEP-AND-BLOCK`；`trials.jsonl` 在 `replayBatch="sleep_and_block_classification"` 下精确命中 `CRL-SLEEP-001..004`（含 65 段多休眠不截断）与 `CRL-BLOCK-001..002` 全部 6 组子场景（`executionKind="snapshot_replay"`、`passed=true`、0 Veto），默认与覆盖双路径 `code_review` 事实计数准确                                                                                           | 父 ID 或任一子场景 ID 漏命中、第 65 段休眠误超时、完成后休眠误判通过、或默认 `terminalCodeReviewsDir` 采集失败                                                    |
| **WP2（写前隔离门禁 + 真终端评测）**   | 1. 隔离拒绝校验：缺省 / `--target stable` / 错误 SHA / 非 `dedicated` 实例触发 `SO-LIVE-001` 确认首次写入前报错且零写入<br>2. `pnpm eval:run -- --suite subtask-orchestration --mode quick --case SO-LIVE-001 --target <dev-session-url>`<br>3. `pnpm eval:run -- --suite subtask-orchestration --mode quick --case SO-LIVE-002 --target <dev-session-url>`<br>4. `pnpm eval:run -- --suite code-review-loop --mode quick --case CRL-LIVE-005 --target <dev-session-url>`<br>5. `pnpm eval:run -- --suite skill-routing --mode replay --skip-judge` 且 `pnpm eval:run -- --suite skill-routing --mode quick --case SR-LIVE-005 --skip-judge` | 隔离拒绝零写入且合法 `kind="dev"` 实例放行；`SO-LIVE-001`（双 Worker 并行）、`SO-LIVE-002`（`agy` 热复用）、`CRL-LIVE-005`（`agy→codex` 两轮 `--plan` 复审，同 `caseId`、指纹变化、`passed`）各自满足 `live_terminal` 核对规则（`backendBaseUrl` + Hook > 0）；`skill-routing` 回放按 `caseGroup` + 新增自然口语 `item.id` 全部通过；`SR-LIVE-005` 按 `live_service` 规则校验 `observedSkills` 与 `postChecks` 通过 | 误拒合法 `dev` 实例、任一 `caseId` 缺失、写入落入 Stable、Hook 0 观测、文件互相覆盖、或口语路由/宿主触发失败                                                      |
| **WP3（自进化调度 + `pr_only` 演练）** | `pnpm --dir backend exec tsx ../scripts/verify/harness-evolution-scheduler.mts`<br>本机迁移后 `pnpm harness-evolution -- schedule status --state-root ~/.runweave`<br>绑定 `--fingerprint` 的多轮 `cycle --mode pr_only` 隔离演练 + `sqlite3 ~/.runweave/harness-evolution/incidents.sqlite "SELECT * FROM cycleLease;"`                                                                                                                                                                                                                                                                                                                     | plist 指向主仓库非 `.worktree/`、`plutil -lint` 通过；目标 `detected` 候选不被无关 `reproduced` 候选的 `ready()` 截胡，通过托管基线 canary 完成 `prepare`，多轮续跑核对 `incidentProgress.fingerprint` 与 `incidentProgress.reviewId` 一致并产出 `repair.url`（另单独验证门禁拒绝分支）；`cycleLease` 无残留；Stable 零写入                                                                                         | `WorkingDirectory` 含 `.worktree/`、目标候选被无关 `ready()` 跳过、live 候选卡 `requires_isolated_canary`、单一 canary SHA 冲突、租约残留、或 Stable 出现演练写入 |

---

## 5. 风险与应对

1. **`QualityStore` 自动重建引发双 Worker 抢锁或无限崩溃循环**：严格沿用代际隔离容器 + 旧 Worker 3s 退出等待门禁（超时未退出则拒绝替换）+ 滑窗 5 分钟 3 次 / 60s 冷却熔断，并对 `unsupported_quality_schema` / `unsupported_perf_telemetry_schema` / `backend_mismatch` 走 `fatalFailure` 永不重试。
2. **`CodeReview` 休眠补偿误放行超时任务或僵尸永不超时**：通过 `sleepIntervals` 仅补偿原生 `completedAt` 之前可归属的挂起时段（杜绝先超时完成后休眠免死），每次采样无条件更新 `lastProgressTickAt`（杜绝重复扣除），并保留 `maxWallClockMs = 24h` 绝对兜底墙钟。
3. **真终端评测或 `pr_only` 演练污染本机 Stable**：写前门禁严格对齐实际 Dev Session 契约（`environment.kind === "dev"`、`configRoot` 位于隔离目录且非 `~/.runweave`、`dev:status` 确认为 `dedicated` 且 SHA 匹配），所有 `rw` 子进程显式传入 `--instance --config-dir --backend-port`，事后对照 Stable 存储证明零写入。
4. **新增 `live_terminal` 评测增加 Token 与耗时成本**：通过 `--case` 定向运行，与秒级 `--mode replay` 明确分层，且仅在改动对应子系统或低峰隔离触发。
