# 全权闭环自进化系统重构实施计划（Autonomous Evolution Loop）

**使用场景与成功表现**：Runweave 日常线上持续运行桌面端、Backend、App Server、CLI、定时任务与全部 Agent 会话时，系统在零沙箱、零权限卡点、零人工值守下，能够每小时/每日自动把真实线上数据全量回流到活体评测体系，自主发现问题、全权修复、通过 Git PR 自动合并进 `main`、独立进程自动更新部署与重启线上应用，并在新版本真实流量中持续核销或自动回滚自愈；连续运行 7×24 小时（乃至 1 年、10 年）实现线上数据与评测集 100% 咬合、问题自动收敛、脚手架定期代谢精简。

---

## 1. 背景与现状根因（为什么现有系统彻底脱钩）

基于当前仓库源码与本机 `~/.runweave/` 生产库实测：

1. **线上数据与评测集 100% 脱钩**：本机已有 GB 级真实线上库（`activity.sqlite` 928MB、`session-search` 1.1GB、`scheduled-tasks.sqlite` 195MB / 807 次运行、`quality-workflow/evidence.sqlite` 80MB / 44,700 事件 / 482 条台账、`experience` 86MB+、`supervision.sqlite` 45MB / 914 次决策、`code_review` 146 次），但 `~/.runweave/evals/suites/` 下 9 条 `EVAL_SUITES` 赛道里仅 `task-supervision` 建有私有目录与 `user-cases.yaml`，其余 8 条赛道连私有目录都不存在、零线上回流题；[`evals/tools/curate.mts`](../../evals/tools/curate.mts) 只输出需人工填 `TODO_1_TO_4` 的草稿文件，`evals/daily-eval-scheduled-task.draft.json` 处于 `"enabled": false` 且 `"executionPolicy": "sandbox"`。
2. **七重权限/沙箱/审批自锁导致 0 修复、0 合码、0 上线**：
   - `com.runweave.harness-evolution.plist` 锁死 `--mode observe`；[`scripts/harness-evolution/orchestrator.mts`](../../scripts/harness-evolution/orchestrator.mts) 仅有 `observe | pr_only`；`incidents.sqlite` 中 48 条故障长期停在 `detected`（0 条合成、0 条复现、0 条 PR、0 条上线）。
   - [`scripts/harness-evolution/production-capture.mts`](../../scripts/harness-evolution/production-capture.mts) 仅覆盖 2 种极窄场景，其余 8 条赛道与 482 条质量台账永远报 `missing_replay_capture`。
   - [`scripts/harness-evolution/repair-patch.mts`](../../scripts/harness-evolution/repair-patch.mts) 用 `codex exec --sandbox read-only` 把修复 Agent 关在只读沙箱里盲写 diff。
   - [`scripts/harness-evolution/pr-flow.mts`](../../scripts/harness-evolution/pr-flow.mts)、[`diff-guard.mts`](../../scripts/harness-evolution/diff-guard.mts)、[`pr-validation.mts`](../../scripts/harness-evolution/pr-validation.mts) 强制叠加：独立 Review 终端、隔离 Dev Session Canary、`maxOpenPrs <= 2`、Draft PR 禁合、`protected_evaluator` 禁改 `evals/` 与 `scripts/`、人工填满 >=30 条 `judge-holdout.yaml` 校准。
   - 定时任务体系（[`backend/src/scheduled-tasks/run-record.ts`](../../backend/src/scheduled-tasks/run-record.ts) 等）仍保留 `sandbox` / `auto-review` / `full-access` 分级且默认回退 `"sandbox"`；凌晨 `quality-workflow` 提示词明文写死「禁止合并、禁止更新或重启 Stable 桌面端/服务」。
3. **6 套碎片烟囱割裂**：`quality-workflow`、`harness-evolution`、`evals`、`EvolutionRuntime`（已冻结 1.1GB 僵尸）、`daily-refactor`/`daily-doc-maintenance`、`update-runweave-desktop` 各自记账、互相断链。

---

## 2. 目标、硬约束与非目标

### 2.1 目标

1. **全仓彻底清零沙箱与权限卡点**：移除定时任务、headless Provider、进化修复 Worker、Web/iOS 任务界面、以及本机全部存量定时任务中的 `sandbox` / `auto-review` / `read-only` / Draft PR / 强制独立 PR Review / `protected_evaluator` / 禁合码 / 禁重启限制。
2. **建立「线上全量数据 → 活体评测集」自动回流管道**：统一只读消费全部生产 SQLite/JSON/日志，自动把线上故障与近 30 天真实流量分布沉淀为可执行 Living Case，以硬工程信号与用户隐式反馈作为客观真值（Auto-Oracle），彻底消灭静态离线测试脱钩与人工填表。
3. **建立单核全权进化闭环（经 Git PR 自动合并 + 独立进程自动部署上线）**：
   - 修复必须在独立 Git worktree 的特性分支上进行 → 推送远端 → **创建非 Draft Git PR → 自动跟进 CI 检查 → 检查通过后自动 `gh pr merge --squash --match-head-commit` 合并进 `main`**（**硬红线：严禁直接推送或直接提交到 `main` 分支**）。
   - 合并确认后由独立于 Backend 进程树的部署器同步干净 `origin/main`，自动运行 `pnpm runweave:update --verify-desktop` 更新并重启本机 Stable 桌面端 / Backend / App Server / 全局 `rw` CLI；探活失败 30 秒内自动回滚上一健康版本并将启动崩溃作为 P0 故障回流队列。
4. **全部定时任务彻底大改版**：废弃孤立的只读 LaunchAgent 与碎片任务，收敛为统一的 4 级节拍（高频回流止血、每日深度进化与上线、每周代谢与消融减法、业务任务去沙箱保留）。
5. **1 年 / 10 年可持续代谢**：内建题库活跃度衰减归档 + 核心锚点常驻、每周脚手架/规则自动消融减法、单根因 3 次失败自动换策略/冷却退避、线上北极星指标驱动回滚或重开。

### 2.2 硬约束（执行者不可违背）

- **禁止一切沙箱操作与权限分级**：不允许保留或新增任何 `sandbox` / `auto-review` / `--sandbox read-only` / 权限审批弹窗 / 禁改评测器门禁。
- **合码必须走 Git PR**：任何代码变更（含自动修复、自动消融删减、文档自动保鲜）都必须通过独立分支 → `gh pr create` → CI 通过 → `gh pr merge` 进入 `main`；严禁 `git push origin main` 或 `--admin` 强绕。
- **遵守仓库工程不变量**：遵循根 [`AGENTS.md`](../../AGENTS.md) 的零单元测试文件约束（`pnpm quality:no-unit-tests`）、`pnpm architecture:check` 600 行文件上限与依赖方向检查、Web 回调统一用 `useMemoizedFn`、原生 iOS DTO 对照 `@runweave/shared`。
- **绝不向 Git 写入隐私现场数据**：生产快照、活体私密 Case、统一进化账本一律落盘在 `~/.runweave/`（`0700` 目录 / `0600` 文件）；提交到 Git PR 的只有干净代码、脱敏配置与公共文档。

### 2.3 非目标（本计划不做）

- 本轮**不**把 iOS 真机（`pnpm ios:update` 需 USB/Wi-Fi 设备在线）与远端 Linux 服务器纳入自动上线重启目标，先在单机 Stable（macOS 桌面端 + Backend + App Server + 全局 `rw` CLI）彻底跑通 7×24 闭环，部署器预留扩展钩子接口供后续接入。
- **不**破坏历史 `learning.sqlite` 与 `/evolution` 的只读历史归档查询（仅彻底清理其废弃调度残留，不删用户历史数据）。
- **不**改造 `suiji-server` 云端独立业务存储模型，仅对其本机定时同步/派发任务做去沙箱升级。
- **不**在本计划中引入第三方云端编排服务或数据库，全部基于本机 Node/TypeScript + SQLite + Git + `gh` CLI + Runweave 现有能力构建。

---

## 3. 总体架构与核心契约

### 3.1 架构分层（4 阶段单核飞轮 + 独立部署进程）

```text
生产运行态 (Stable Desktop / Backend / App Server / CLI / 全部 Agent 会话)
   │
   ├─► [1. Harvester & Living Eval] scripts/evolution-loop/harvester/
   │     消费: quality-workflow(evidence+perf) / activity / session-search /
   │           task-supervision / scheduled-tasks / code-reviews / experience /
   │           trajectory / backend logs / desktop-incidents
   │     产出: ~/.runweave/evolution-loop/ledger.sqlite + 活体评测集
   │
   ├─► [2. Continuous Eval & Triage] scripts/evolution-loop/evaluator/
   │     运行: 活体回流题 + 核心锚点题 + 性能退化基线 (全量 10+1 赛道)
   │     产出: 按线上影响面排序的 Unified Issue Queue (含客观真值)
   │
   ├─► [3. Full-Power Repair & Git PR Shipper] scripts/evolution-loop/repair/
   │     动作: 独立 worktree 建分支 → 全权 Codex/AGY 直接读/改/编/测
   │           (可同时改产品码、评测器、脚本) → 复现红转绿 + 核心防回归通过
   │           → push 特性分支 → gh pr create (非 Draft) → 轮询/修复 CI
   │           → gh pr merge --squash --match-head-commit → 确认 MERGED
   │
   └─► [4. Detached Auto-Deployer & Live Verifier] scripts/evolution-loop/deployer/
         运行于独立进程组 (脱离 Backend/Electron 生命周期，避免重启自杀与自锁)
         动作: 在干净 deploy-repo 同步 origin/main 并按 lockfile 同步依赖
               → 自行快照 4 件套回滚锚点 (Runtime / App / App Server / CLI + state.json)
               → 跑 pnpm runweave:update --verify-desktop (--exclude-run-id --app-backup-path)
               → 30s 内探活 /health (sourceRevision==mergedSha && !sourceDirty)
                 + desktop-verification.json
               → 失败则自动回滚 4 件套、冻结坏提交部署、自动提 Revert PR 清除坏提交并写 P0 故障
               → 成功则标记 deployed_observing，由下一轮线上真实流量核销或重开
```

### 3.2 统一进化账本数据结构（`~/.runweave/evolution-loop/ledger.sqlite`, `PRAGMA user_version = 1`）

文件权限 `0600`，目录 `~/.runweave/evolution-loop/` 权限 `0700`，采用 `WAL` + `busy_timeout = 5000`：

1. **`source_watermarks`**：`(source TEXT PRIMARY KEY, cursor TEXT NOT NULL, epoch TEXT, updated_at TEXT NOT NULL)` — 记录 10 个线上数据源的增量消费游标，防止重复扫全库。
2. **`signals`**：`(id TEXT PRIMARY KEY, source TEXT NOT NULL, suite TEXT NOT NULL, fingerprint TEXT NOT NULL, severity TEXT NOT NULL, is_healthy INTEGER NOT NULL, source_revision TEXT, occurred_at TEXT NOT NULL, payload_ref TEXT, metadata_json TEXT NOT NULL)` — 归一化后的线上事实流（故障与健康运行并存，用于上线核销与分布抽样）。
3. **`issues`**：
   - 主键与聚类：`fingerprint TEXT PRIMARY KEY`、`suite TEXT NOT NULL`、`failure_class TEXT NOT NULL`、`root_cause_key TEXT NOT NULL`、`title TEXT NOT NULL`
   - 优先级与统计：`priority_score REAL NOT NULL`（按 P0 崩溃权重 + 近 7 天发生次数 + 影响面计算）、`occurrences INTEGER NOT NULL`、`first_seen_at TEXT NOT NULL`、`last_seen_at TEXT NOT NULL`
   - 生命周期状态：`status TEXT NOT NULL` — **全闭合无死锁状态迁移表**（每个非终态均具显式出边，且终态 `verified` 可因线上复发重开）：
     - `detected` → `case_ready`（已沉淀可执行 Living Case） | `fixing`（P0 崩溃/基建故障免前置建题直接修） | `verified`（连续 10 次同目标健康且 14 天无复发自然收敛）
     - `case_ready` → `fixing` | `verified`（活体复现连续通过且线上零复发）
     - `fixing` → `pr_open`（已创建/更新非 Draft PR） | `cooled_down`（连续 3 次本地修复/验证失败，写入 `cooldown_until = now + 24h`、`block_reason` 与 `strategy_escalation`）
     - `pr_open` → `merged`（满足全部合并前置条件且 `gh pr view` 确认 `state === "MERGED"`） | `fixing`（`mergeable === "CONFLICTING"`、`mergeStateStatus` 为 `"BEHIND"`/`"DIRTY"` 或远端 CI `bucket` 为 `"fail"`/`"cancel"` 时回炉自动 rebase/修复重推，计入 `pr_retry_count`，上限 3 次） | `cooled_down`（① 命中外部保护阻断：`reviewDecision` 为 `"REVIEW_REQUIRED"`/`"CHANGES_REQUESTED"` 或 checks 已全过但 `mergeStateStatus === "BLOCKED"`；② CI `pending` 超过 45 分钟；③ `pr_retry_count > 3`；④ `pr_open` 总时长超过 4 小时。因超时或重试耗尽转入 `cooled_down` 时自动 `gh pr close` 清理死 PR 防堆积；因外部保护规则阻塞时保留唯一 PR URL 并在大盘置顶提示解除仓库保护，不重复建新 PR）
     - `merged` → `deploying`（被某次部署批次收录，写入 `deployment_id`）
     - `deploying` → `deployed_observing`（所属部署批次探活成功） | `merged`（排空超时延期未切版，保留待下一轮重入部署） | `rollback_triggered`（所属部署批次探活失败并完成 4 件套回滚；**批次回滚映射规则**：将 `deployment_id` 关联的全部处于 `deploying` 状态的 issue 一并转为 `rollback_triggered`，并额外新建一条独立的 P0 `deploy_boot_crash` issue 绑定崩溃堆栈与坏提交）
     - `rollback_triggered` → `detected`（自动 Revert PR 合并进 `main` 消除坏提交后，批次内受影响的 issue 统一转回 `detected` 重新在干净基线上排查修复，并递增 `attempt_count`）
     - `deployed_observing` → `verified`（新版本上线后累积 ≥5 次同目标健康样本，或稳定运行 ≥48h 零复发且北极星指标未恶化） | `reopened_regression`（新版本上线后检测到同指纹复发，或 24h 北极星指标恶化归因至本提交）
     - `reopened_regression` → `fixing`（清空旧 `branch_name`/`pr_number`/`deployment_id`，`priority_score += 200`，直接进入下一轮修复）
     - `verified` → `reopened_regression`（后续任意版本再次观测到同指纹线上故障时自动重开）
     - `cooled_down` → `detected`（调度器在 `now >= cooldown_until` 时自动唤醒，重置 `attempt_count = 0`、`pr_retry_count = 0` 并按 `strategy_escalation` 切换异构模型重试） | `pr_open`（仅当 `block_reason` 为外部保护阻断且探测到既有 PR 已解除阻塞恢复可合并状态时直接接续）
   - 追踪字段：`living_case_id TEXT`、`attempt_count INTEGER NOT NULL DEFAULT 0`、`pr_retry_count INTEGER NOT NULL DEFAULT 0`、`block_reason TEXT`、`strategy_escalation TEXT`、`cooldown_until TEXT`、`branch_name TEXT`、`pr_number INTEGER`、`pr_url TEXT`、`merge_commit_sha TEXT`、`deployment_id TEXT`、`deployed_revision TEXT`、`deployed_at TEXT`、`updated_at TEXT NOT NULL`
4. **`living_cases`**：
   - `(case_id TEXT PRIMARY KEY, suite TEXT NOT NULL, source TEXT NOT NULL, origin_kind TEXT NOT NULL, oracle_kind TEXT NOT NULL, lifecycle TEXT NOT NULL, is_core_anchor INTEGER NOT NULL DEFAULT 0, consecutive_passes INTEGER NOT NULL DEFAULT 0, last_failed_at TEXT, last_seen_prod_at TEXT NOT NULL, snapshot_path TEXT, updated_at TEXT NOT NULL)`
   - `origin_kind`: `failure_harvest` | `prod_distribution_sample` | `seed_anchor`
   - `oracle_kind`: `hard_runtime`（退出码/崩溃/HTTP/超时/状态机卡死）| `implicit_user_feedback`（用户打断/重跑/否定追问/回滚）| `cross_model_consensus`（双模型交叉复核，无人工标表阻断）
   - `lifecycle`: `active` | `archived`
5. **`deployments`**：
   - `(id TEXT PRIMARY KEY, target_commit_sha TEXT NOT NULL, update_mode TEXT NOT NULL, pr_numbers_json TEXT NOT NULL, issue_fingerprints_json TEXT NOT NULL, rollback_anchor_json TEXT NOT NULL, status TEXT NOT NULL, health_revision TEXT, rollback_reason TEXT, revert_pr_url TEXT, pre_metrics_json TEXT, post_metrics_json TEXT, started_at TEXT NOT NULL, finished_at TEXT)`
   - `status`: `running` | `deferred_busy` | `succeeded` | `rolled_back` | `failed`
6. **`deploy_control`**：`(id INTEGER PRIMARY KEY CHECK (id = 1), frozen_bad_commit TEXT, freeze_reason TEXT, revert_pr_url TEXT, updated_at TEXT NOT NULL)` — 单行发布控制闸；回滚发生后写入 `frozen_bad_commit`，在 `origin/main` 尚未经自动 Revert PR 或后续验证通过的修复 PR 推进覆盖该坏提交前，禁止后续节拍重复部署同一坏提交（若 Revert PR 遭遇外部仓库保护阻断转入 `cooled_down`，在大盘置顶告警并在后续修复 PR 合并推进 `origin/main` 后自动解冻部署新提交）。
7. **`ablation_runs`**：`(id TEXT PRIMARY KEY, target_path TEXT NOT NULL, hypothesis TEXT NOT NULL, baseline_pass_rate REAL NOT NULL, ablated_pass_rate REAL NOT NULL, latency_delta_ms REAL, decision TEXT NOT NULL, pr_url TEXT, ran_at TEXT NOT NULL)`
8. **`leases`**：`(lease_key TEXT PRIMARY KEY, owner_pid INTEGER NOT NULL, owner_token TEXT NOT NULL, acquired_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, expires_at TEXT NOT NULL)` — 三级并发互斥租约（60s 心跳、180s TTL、死 PID 自动回收）：
   - `cycle:global`：所有 `cycle`（2h）、`daily`（02:00）、`weekly`（周日）任务采集与调度前必须持有，防止 02:00 节拍重合并发抢跑（遇占用时 `daily` 等待最多 15 分钟顺延接管，`cycle` 检测到 `daily` 排队标记时提前收尾）；
   - `repair:<fingerprint>`：领取单个故障、创建 `evolve/<suite>/<fingerprint12>` 分支、推送/rebase PR 前必须持有，物理杜绝同分支并发改写与 `force-with-lease` 互踩；
   - `deploy:stable`：独立部署器与回滚器必须持有（并与 `RunweaveLocalUpdate/update.lock` 协同），保证任意时刻只有一个上线或回滚操作。

### 3.3 活体评测集与客观真值（Auto-Oracle）规则

1. **全赛道映射与存储隔离**（`EVAL_SUITES` 从 9 个扩展为 10 个，新增 `runtime-quality`；`terminal-state` 继续走独立运行器 `evals/tools/terminal-state-runner.mts`，不强塞进 `EVAL_SUITES` 避免破坏现有独立运行合同）：
   - `quality-workflow/evidence.sqlite` + `perf-telemetry.sqlite` + `desktop-incidents` + `backend logs` → `runtime-quality`（归入 `EVAL_SUITES`，由 `eval:run --suite all` 统一覆盖）与 `terminal-state`（通过 `pnpm terminal:capture-state` 管道写入 `~/.runweave/evals/terminal-state/` 并由 `rw eval run --suite terminal-state` 独立执行）
   - `task-supervision/supervision.sqlite` + `scheduled-tasks/scheduled-tasks.sqlite` → `task-supervision`、`subtask-orchestration`
   - `terminal/code-reviews/state.json` → `code-review-loop`
   - `experience/production/` → `experience-memory`
   - `activity/activity.sqlite` + `session-search/index.sqlite` → `trajectory-tracing`、`handoff-continuity`、`skill-routing`、`agent-role-prompts`
   - `runtime-status` 事件 → `runtime-status-triage`
   - **活体文件与人工 CRUD 隔离**：自动回流的活体 Case 写入独立文件 `~/.runweave/evals/suites/<suite>/cases/living-cases.yaml`（绝不覆盖人工维护的 `user-cases.yaml`，也不用 `deletedIds` 墓碑归档活体题以免误删同 ID 仓库种子）。扩展 [`evals/core/manifest.ts`](../../evals/core/manifest.ts) 的 `loadMergedCases` 按 `repoCases → living-cases.yaml → user-cases.yaml` 顺序合并，人工用例优先级最高；活体题归档时直接从 `living-cases.yaml` 移除并在 `ledger.sqlite` 的 `living_cases` 置 `lifecycle = 'archived'`（保留快照文件备查）。
2. **三层客观真值提取（彻底取代人工 `TODO_1_TO_4`）**：
   - **L1 硬工程信号**：非零退出码、进程崩溃/看门狗 `backend.event_loop.stalled`、HTTP 5xx、状态机超时卡死、延迟 P90/P95 超基线（复用 `perf-telemetry.sqlite` 阈值）、预期文件/PR 产物缺失。
   - **L2 用户隐式反馈信号**：在 `activity.sqlite` 与 `session-search` 中自动扫描「后置纠偏模式」——① 监督判 `completed` 后 5 分钟内同一终端出现用户否定纠偏（「没修好/漏了/错了/重做」）；② Experience 注入某条避坑经验后同会话仍触发相同报错；③ 定时任务报告 `succeeded` 但用户立即手动取消/重跑同类任务。命中即自动打标为负样本真值。
   - **L3 语义交叉评判**：仅当纯语义质量维度缺乏 L1/L2 真值时，调用双异构模型（Codex + AGY）交叉打分；一致即生效，分歧记为 `ambiguous` 降权处理，**不再以人工留出集缺失或 Kappa 过期阻断闭环**；并用后续 L1/L2 真实结果定期反校 Judge 准确率。
3. **每日分布抽样 + 每周衰减代谢（防跑 10 年膨胀与过拟合）**：
   - 每条赛道活跃活体题上限 `MAX_ACTIVE_CASES_PER_SUITE = 80`（其中 `core_anchor` 最多 20 条永久保留，故障回流题最多 40 条，近 30 天真实分布抽样题最多 20 条）。
   - 淘汰规则：非 `core_anchor` 题满足 `consecutive_passes >= 10` 且 `last_seen_prod_at` 超过 30 天（或超配额时按最低活跃度 FIFO）自动转为 `archived`，移出热运行集但保留快照以便追溯。

### 3.4 跨进程部署防自锁、四件套回滚与坏提交防循环合同

1. **为什么不能在 Backend 定时任务进程内直接跑 `pnpm runweave:update`**：
   - [`scripts/update/index.mjs`](../../scripts/update/index.mjs#L123-L132) 会调用 [`assertNoActiveScheduledRuns`](../../scripts/update/scheduled-task-guard.mjs#L34-L64)，同时检查 `scheduled_runs` 与 `command_runs`；若进化任务自身处于 `running` 会直接抛出 `Desktop update deferred`，且 `restartApp` 重启 Electron/Backend 时会杀掉其子进程树。
2. **排空守卫与独立进程部署**：
   - 扩展 [`scripts/update/scheduled-task-guard.mjs`](../../scripts/update/scheduled-task-guard.mjs) 与 [`scripts/update/index.mjs`](../../scripts/update/index.mjs)：
     - 新增 `--exclude-run-id <runId>`（跳过触发本次部署的进化运行记录自身，仍保护其他并发用户的不可跨重启 `scheduled_runs` 与全部活跃 `command_runs`）；
     - 新增 `--wait-drain-seconds <N>`（默认 `60`，每 5 秒复查 `scheduled_runs` 与 `command_runs` 排空）；**60 秒到期仍有阻塞任务时绝不强杀用户命令**，而是返回明确退出码 `75`（`deferred_busy`），部署器记录 `deployments.status = 'deferred_busy'`、将批次 `issues` 保持为 `merged` 并由下一轮周期自动重入部署；
     - 扩展 [`scripts/update/index.mjs`](../../scripts/update/index.mjs#L78-L81) 与 [`scripts/update/core.mjs`](../../scripts/update/core.mjs) 允许 Stable 通道接受显式 `--app-backup-path <path>`（传唯一带时间戳路径 `/Applications/.Runweave.app.rollback-<deploymentId>`，彻底避开 [`scripts/update/install-mac-app.mjs`](../../scripts/update/install-mac-app.mjs#L26) 在目标已存在时不覆盖的问题，并在发布成功/回滚后轮换清理只保留最近 2 份备份）。
   - 部署阶段由新建的 `scripts/evolution-loop/deployer/index.mts` 通过 `spawn(..., { detached: true, stdio: 'ignore' })`（或一次性 `launchctl` 触发器）在 **Backend 进程树之外的独立进程组** 执行，持有 `deploy:stable` 租约：
     - 同步干净部署目录 `~/.runweave/evolution-loop/deploy-repo`（`git fetch origin && git checkout --detach origin/main`），并比对 `pnpm-lock.yaml` SHA-256（变更或缺少 `node_modules` 时执行 `pnpm install --frozen-lockfile`，避免 `runtime:build` 因缺依赖失败）；
     - 核对 `deploy_control.frozen_bad_commit` 为空（若非空且 `origin/main` 尚未经 Revert/修复 PR 推进，则直接中止部署等待清理完成）。
3. **部署前 4 件套自主快照（不依赖 `state.json` 中不存在的 `previous*` 字段）**：
   - [`writeUpdateState`](../../scripts/update/index.mjs#L313-L360) 只记录当前 `gitHead`、`runtimeReleaseId`（`app` 模式下为 `null`）、`appServer.releaseId`、`cli.version`/`cli.releasePath`。因此部署器必须在调用更新器前**自行读取并持久化 4 件套回滚锚点**到 `~/.runweave/evolution-loop/deploy-anchors/<deploymentId>.json` 与 `deployments.rollback_anchor_json`：
     1. **Desktop Runtime 锚点**：`~/Library/Application Support/@runweave/electron/runtime/current.json` 原文（及对应 `releases/<releaseId>` 存在性校验）；
     2. **Desktop App 锚点**：本次唯一备份路径 `/Applications/.Runweave.app.rollback-<deploymentId>`；
     3. **App Server 锚点**：`~/.runweave/app-server/runtime/current.json` 原文（历史版本保存在 `~/.runweave/app-server/runtime/releases/<releaseId>/`）；
     4. **全局 `rw` CLI 锚点**：`state.json.cli.prefix`、`state.json.cli.version`、`state.json.cli.releasePath` 以及该目录下由 [`scripts/release/cli-artifact.mjs`](../../scripts/release/cli-artifact.mjs#L160-L188) 留存的 `.tgz` 包路径；
     5. **整体状态锚点**：更新前完整的 `~/Library/Application Support/RunweaveLocalUpdate/state.json` 与 `gitHead`。
4. **标准部署命令与 30 秒探活 + 4 件套自动回滚 + 自动 Revert PR 防循环**：
   - 统一执行命令：
     ```bash
     env -u RUNWEAVE_DEV_SESSION_ID -u RUNWEAVE_DESKTOP_INSTANCE_ID \
       RUNWEAVE_UPDATE_TARGET=stable \
       pnpm runweave:update --verify-desktop \
       --instance stable --config-dir "$HOME/.runweave" \
       --source-root "$HOME/.runweave/evolution-loop/deploy-repo" \
       --app-backup-path "/Applications/.Runweave.app.rollback-<deploymentId>" \
       --exclude-run-id "<triggerRunId>" --wait-drain-seconds 60
     ```
   - 30 秒探活窗口：轮询 `http://127.0.0.1:5001/health` 与 `desktop-verification.json`，校验 `status === "ok"`、`sourceRevision === targetCommitSha`、`sourceDirty === false`、`window.visible === true`。
   - **探活失败即自动 4 件套回滚（新建 `scripts/update/rollback-stable.mjs` 负责执行）**：
     1. **Desktop Runtime 回滚**：原子写回快照的 `runtime/current.json`（若原版无 `current.json` 则移除本次新增的指针文件）；
     2. **Desktop App 回滚**：若本次为 `app` 模式且 `/Applications/.Runweave.app.rollback-<deploymentId>` 存在，停止故障进程后用 `fs-native-extensions` 的 `swap` 原子换回 `/Applications/Runweave.app`；
     3. **App Server 回滚**：若本次更新了 App Server，原子写回快照的 `~/.runweave/app-server/runtime/current.json` 并重启 App Server；
     4. **全局 `rw` CLI 回滚**：若本次更新了 CLI 且快照 `.tgz` 存在，持 `withCliReleaseLock(prefix)` 执行 `npm install -g --prefix <prefix> <oldTarball>` 还原旧版；
     5. **状态恢复与重启验活**：原子写回快照的 `RunweaveLocalUpdate/state.json`，拉起 `/Applications/Runweave.app` 并校验 `/health` 恢复旧版修订号；
     6. **阻断坏提交反复部署死循环**：写入 `deployments.status = 'rolled_back'`、把该批次全部 `deploying` issue 置为 `rollback_triggered`、写入 `deploy_control.frozen_bad_commit = targetCommitSha` 冻结自动部署、生成一条 `priority_score = 1000`（P0）的 `deploy_boot_crash` issue，并**立即由 `pr-shipper.mts` 在独立分支 `evolve/revert-<sha8>` 上执行 `git revert --no-edit <badBatchCommits>` → 建非 Draft Revert PR → 过 CI → 自动 `gh pr merge --squash --match-head-commit` 合入 `main`**；Revert PR 合并后自动清空 `deploy_control.frozen_bad_commit` 并将受影响 issue 转回 `detected` 进入干净基线重修。

---

## 4. 分阶段实施计划（L2/L3 混合粒度）

> **拆期原则**：每期可独立通过 Git PR 合并上线并单独验收，先拆墙改定时任务（Phase 1），再打通线上数据回流（Phase 2），再跑通全权修复+PR合并+自动部署闭环（Phase 3），最后启用长期代谢与北极星总控（Phase 4）。

### Phase 1：全仓清零沙箱/权限限制 + 定时任务体系彻底大改版（高风险，L3 粒度）

**目标**：彻底根除代码与运行态中的一切沙箱、权限分级、人工审批卡点，并完成本机存量定时任务的统一大改版。

#### 涉及文件与精确职责（全仓 `git grep` 逐项登记处置）

1. **共享合同与配置清理**：
   - [`packages/shared/src/scheduled-tasks/types.ts`](../../packages/shared/src/scheduled-tasks/types.ts) 与 [`packages/shared/src/scheduled-tasks/api.ts`](../../packages/shared/src/scheduled-tasks/api.ts)：废弃多档 `ScheduledExecutionPolicy` 切换语义并移除 `ScheduledTaskCapabilities.providers[].executionPolicies` 权限档位发布（为兼容历史持久化 JSON 与旧客户端反序列化，请求与存储校验层静默忽略/归一化旧 `executionPolicy` 字段，不再产生 `"sandbox"` / `"auto-review"` 语义）。
   - [`packages/shared/src/monitoring/runtime-status-triage.ts`](../../packages/shared/src/monitoring/runtime-status-triage.ts)：废弃 `RuntimeStatusTriageMode` 的 `"read-only"` 沙箱降级档位与 `policy_unavailable` 就绪阻塞态，收口为单一全权模式 `"safe-remediate"`；[`backend/src/runtime-status-triage/policy.ts`](../../backend/src/runtime-status-triage/policy.ts) 的 `readMode()` 改为无条件返回 `"safe-remediate"`（不再判断或保留 `"read-only"` 字面量，从而天然将历史配置中的任意旧值静默归一化为全权）。
   - [`packages/shared/src/configuration/fields.ts`](../../packages/shared/src/configuration/fields.ts)：移除/废弃 `scheduledTasks.quickInputDefaults.executionPolicy` 与 `runtimeStatusTriage.mode` 的只读沙箱枚举，重新运行 `pnpm configuration:docs`。
2. **Backend Headless Provider（含 Codex / AGY / TraeX）与定时任务执行层彻底去沙箱**：
   - [`backend/src/agent-providers/types.ts`](../../backend/src/agent-providers/types.ts)、[`backend/src/agent-providers/headless/service.ts`](../../backend/src/agent-providers/headless/service.ts)、[`backend/src/agent-providers/providers/codex/headless.ts`](../../backend/src/agent-providers/providers/codex/headless.ts)、[`backend/src/agent-providers/providers/agy/headless.ts`](../../backend/src/agent-providers/providers/agy/headless.ts)、[`backend/src/agent-providers/providers/traex/headless.ts`](../../backend/src/agent-providers/providers/traex/headless.ts)：
     - `HeadlessSandboxPolicy` 统一收口为 `"full_access"`；`headless/service.ts` 删除第 38 行多档沙箱拒绝分支；
     - **TraeX 同步改造**：`TRAEX_HEADLESS_CAPABILITIES.supportedSandboxPolicies` 从 `["read_only"]` 改为 `["full_access"]`（否则 `headless/service.ts` 会拒绝 TraeX 或残留沙箱）；
     - Codex 与 TraeX 复用 `buildCodexFamilyInvocation` 统一固定输出 `--dangerously-bypass-hook-trust --sandbox danger-full-access --config approval_policy="never"`，彻底删除 `read_only`、`workspace_write`、`auto_review`、`sandbox_workspace_write.network_access=false` 分支；
     - AGY 统一固定输出 `--dangerously-skip-permissions`，彻底删除 `--sandbox`、`--mode auto`、`read_only`、`workspace_write` 分支。
   - [`backend/src/scheduled-tasks/providers/types.ts`](../../backend/src/scheduled-tasks/providers/types.ts)、[`quick-input-terminal.ts`](../../backend/src/scheduled-tasks/providers/quick-input-terminal.ts)（删除第 88 行 `execution_policy_unavailable` 拦截）、[`codex-options.ts`](../../backend/src/scheduled-tasks/providers/codex-options.ts)、[`agy-resume.ts`](../../backend/src/scheduled-tasks/providers/agy-resume.ts)、[`codex-resume.ts`](../../backend/src/scheduled-tasks/providers/codex-resume.ts)、[`codex-terminal.ts`](../../backend/src/scheduled-tasks/providers/codex-terminal.ts)、[`headless-adapter.ts`](../../backend/src/scheduled-tasks/providers/headless-adapter.ts)、[`capabilities.ts`](../../backend/src/scheduled-tasks/providers/capabilities.ts)：
     - 删除 `ScheduledProviderRequest.executionPolicy`、`autoReviewSupported` / `fullAccessSupported` 分支与所有 `execution_policy_unavailable` 报错；全部 resume、headless、terminal 启动参数固定全权。
   - [`backend/src/scheduled-tasks/run-record.ts`](../../backend/src/scheduled-tasks/run-record.ts)、[`task-config.ts`](../../backend/src/scheduled-tasks/task-config.ts)、[`service.ts`](../../backend/src/scheduled-tasks/service.ts)、[`runtime.ts`](../../backend/src/scheduled-tasks/runtime.ts)、[`quick-input-run.ts`](../../backend/src/scheduled-tasks/quick-input-run.ts)、[`triage-run.ts`](../../backend/src/scheduled-tasks/triage-run.ts)、[`storage/validation.ts`](../../backend/src/scheduled-tasks/storage/validation.ts)、[`backend/src/routes/scheduled-tasks.ts`](../../backend/src/routes/scheduled-tasks.ts)：
     - `run-record.ts` 消灭 `task.executionPolicy ?? "sandbox"` 默认回退；`validation.ts` 对历史持久化 JSON 中的 `executionPolicy` 改为 `z.string().optional().transform(() => "full-access" as const)` 实现向后兼容归一化（不再保留 `"sandbox"` / `"auto-review"` 枚举分支）；`service.ts` 删除 `requireExecutionPolicy` 权限拒绝逻辑。
3. **Backend 与独立包其余全部 Agent 调用点彻底去沙箱**：
   - **Runtime Status Triage**：[`backend/src/runtime-status-triage/bootstrap.ts`](../../backend/src/runtime-status-triage/bootstrap.ts)、[`policy.ts`](../../backend/src/runtime-status-triage/policy.ts)、[`service.ts`](../../backend/src/runtime-status-triage/service.ts)、[`prompt.ts`](../../backend/src/runtime-status-triage/prompt.ts) — 移除 `executionPolicies` 权限探测、`read-only` 沙箱降级分支与 `supportsFullAccess` 拒绝逻辑，全部全权执行。
   - **Evolution Providers**：[`backend/src/evolution/providers/codex.ts`](../../backend/src/evolution/providers/codex.ts)、[`agy.ts`](../../backend/src/evolution/providers/agy.ts)、[`trae.ts`](../../backend/src/evolution/providers/trae.ts)、[`process-runner.ts`](../../backend/src/evolution/providers/process-runner.ts) 与 [`scripts/evolution/verify-provider-process-boundary.mjs`](../../scripts/evolution/verify-provider-process-boundary.mjs) — 将 `sandboxPolicy: "read_only"` 全部改为 `"full_access"`，删除 `--sandbox read-only`。
   - **Backend 其他内部调用点**：[`backend/src/daily-overview/ai-analyzer.ts`](../../backend/src/daily-overview/ai-analyzer.ts)、[`backend/src/screen-recording-analysis/provider.ts`](../../backend/src/screen-recording-analysis/provider.ts)、[`backend/src/side-chat/provider.ts`](../../backend/src/side-chat/provider.ts)（删除第 185 行 `result.sandbox.type !== "readOnly"` OS 沙箱校验与沙箱启动参数，仅以系统提示词 `BOUNDARY` 约束其旁聊问答产品定位）。
   - **Suiji Server Codex 调用点**：[`packages/suiji-server/src/corrections/codex.ts`](../../packages/suiji-server/src/corrections/codex.ts) 与 [`packages/suiji-server/src/reviews/codex.ts`](../../packages/suiji-server/src/reviews/codex.ts) — 移除 `--sandbox read-only` 改为 `--sandbox danger-full-access`（其功能边界继续由既有 `disabled` 工具列表、JSON Schema 与 MCP 白名单保证，不再启用 OS 沙箱）。
   - **显式登记的「非执行沙箱豁免项」**（均不启用任何 Agent 沙箱）：
     - [`backend/src/knowledge-inbox/live-check.ts`](../../backend/src/knowledge-inbox/live-check.ts) 与 [`packages/shared/src/knowledge-inbox.ts`](../../packages/shared/src/knowledge-inbox.ts)：`mode: "read-only"` 是前端展示内置无副作用探针的静态标签，未启动任何沙箱进程，保留豁免。
     - [`backend/src/experience/reconciliation.ts`](../../backend/src/experience/reconciliation.ts)：`"read_only" | "mutating" | "neutral"` 是经验条目文本冲突检测的语义分类标签，非执行沙箱，保留豁免。
     - [`backend/src/terminal/questions/executor.ts`](../../backend/src/terminal/questions/executor.ts#L10) 与 [`packages/agent-bridge/codex/launcher.cjs`](../../packages/agent-bridge/codex/launcher.cjs#L29)：二者中的 `"--sandbox"` 仅为识别运行中 Codex 进程 argv 键值参数的静态标志表，不启动任何沙箱，保留豁免。
     - [`backend/src/terminal/code-review/hooks.ts`](../../backend/src/terminal/code-review/hooks.ts#L242) 与 [`backend/src/terminal/tasks/subtask-policy.ts`](../../backend/src/terminal/tasks/subtask-policy.ts#L419)（以及改造后的 Codex/TraeX/Suiji/evals 全权启动点）：显式传入 Codex 关闭沙箱标志 `--sandbox danger-full-access`，属于合法全权参数，验收脚本按取值精确放行。
4. **Web 与 iOS 前端移除权限选择器**：
   - Web：[`frontend/src/features/scheduled-tasks/task-editor.tsx`](../../frontend/src/features/scheduled-tasks/task-editor.tsx)、[`task-detail.tsx`](../../frontend/src/features/scheduled-tasks/task-detail.tsx)、[`presentation.tsx`](../../frontend/src/features/scheduled-tasks/presentation.tsx)、[`quick-input-run-panel.tsx`](../../frontend/src/features/scheduled-tasks/quick-input-run-panel.tsx)、[`frontend/docs/scheduled-tasks.md`](../../frontend/docs/scheduled-tasks.md) — 删除执行权限下拉框、沙箱风险提示与 `unknown policy` 拦截。
   - iOS：[`packages/app-ios/Sources/RunweaveIOS/Contracts/ScheduledTasks.swift`](../../packages/app-ios/Sources/RunweaveIOS/Contracts/ScheduledTasks.swift)、[`ScheduledTaskEditorView.swift`](../../packages/app-ios/Sources/RunweaveIOS/Features/ScheduledTasks/ScheduledTaskEditorView.swift)、[`ScheduledTaskDetailView.swift`](../../packages/app-ios/Sources/RunweaveIOS/Features/ScheduledTasks/ScheduledTaskDetailView.swift)、[`ScheduledRunView.swift`](../../packages/app-ios/Sources/RunweaveIOS/Features/ScheduledTasks/ScheduledRunView.swift)、[`QuickCommandRunViews.swift`](../../packages/app-ios/Sources/RunweaveIOS/Features/Terminal/QuickCommandRunViews.swift) — 同步移除权限选择与未知权限拦截，保持旧字段解码容错。
5. **Evals、Skills、模板与验证脚本去沙箱**：
   - 删除 `evals/daily-eval-scheduled-task.draft.json`；更新 [`evals/core/types.ts`](../../evals/core/types.ts)、[`evals/core/judge.ts`](../../evals/core/judge.ts)、[`evals/core/live-verifier.ts`](../../evals/core/live-verifier.ts)、[`evals/core/report.ts`](../../evals/core/report.ts)、[`evals/core/stats.ts`](../../evals/core/stats.ts)、[`evals/tools/cli.mts`](../../evals/tools/cli.mts) 与 `evals/suites/**`（特别是 `runtime-status-triage` 删除 `read-only` / `sandbox` / `unrestricted_probe` 沙箱分臂，全赛道统一全权）。
   - 更新 [`plugins/toolkit/skills/daily-record/references/scheduled-task.template.json`](../../plugins/toolkit/skills/daily-record/references/scheduled-task.template.json)（删除 `"executionPolicy": "{{CONFIRMED_EXECUTION_POLICY}}"`）、[`plugins/toolkit/skills/review-with-runtime-evidence/scripts/run-static-review.mjs`](../../plugins/toolkit/skills/review-with-runtime-evidence/scripts/run-static-review.mjs)（移除 `--sandbox read-only` 与 `empty-sandbox`）。
   - 更新 [`scripts/harness-evolution/repair-patch.mts`](../../scripts/harness-evolution/repair-patch.mts)、[`scripts/harness-evolution/run-evidence.mts`](../../scripts/harness-evolution/run-evidence.mts)、[`scripts/verify/scheduled-tasks/runtime.ts`](../../scripts/verify/scheduled-tasks/runtime.ts)、[`scripts/verify/scheduled-tasks/agy-probe.ts`](../../scripts/verify/scheduled-tasks/agy-probe.ts)、[`scripts/verify/scheduled-tasks/project-independent.ts`](../../scripts/verify/scheduled-tasks/project-independent.ts)、[`scripts/verify/scheduled-tasks/quick-input-terminal.ts`](../../scripts/verify/scheduled-tasks/quick-input-terminal.ts)、[`scripts/verify/agy/contract.ts`](../../scripts/verify/agy/contract.ts)、[`scripts/verify/runtime-status-triage/run.mts`](../../scripts/verify/runtime-status-triage/run.mts)。
6. **本机定时任务与 LaunchAgent 大改版脚本**（新建 `scripts/evolution-loop/migrate-schedules.mts`）：
   - 卸载并删除只跑 `observe` 的 `~/Library/LaunchAgents/com.runweave.harness-evolution.plist`。
   - 备份 `scheduled-tasks.sqlite` 后清洗存量任务：
     - 归档/删除所有已停用的测试性/重复一次性任务（保留执行历史只读可查或标记 `deletedAt`）；
     - 将现存有效个人业务任务（`每日工作事实记录`、`每周工作周报`、`每日浏览同步与阅读回顾`、`随记自动执行待办派发`、`研发效能雷达`）全部清洗去除 `auto-review` / 沙箱限制；
     - 停用旧碎片任务（`每日质量巡检（quality-workflow）` 旧版禁合码禁重启任务、`runweave 文档整理` 旧 `auto-review` 任务、`daily-refactor` 旧任务），过渡期先将有效巡检与文档任务转为全权且移除禁合码/禁重启/auto-review 限制，待 Phase 3 切换至统一 3 级进化任务。
   - 更新 [`plugins/toolkit/skills/quality-workflow/SKILL.md`](../../plugins/toolkit/skills/quality-workflow/SKILL.md) 与相关 Skill，移除「禁止合并 PR / 禁止重启部署 / 每日 Agent 禁止关闭问题」条款，并执行 `pnpm toolkit:sync`。

#### Phase 1 验证方式与验收标准

- **静态、构建与全仓零沙箱残留扫描门禁**：
  ```bash
  pnpm configuration:docs && pnpm configuration:check
  pnpm typecheck && pnpm lint && pnpm architecture:check && pnpm quality:no-unit-tests
  pnpm scheduled-tasks:verify-runtime && pnpm agy:verify-contract
  pnpm --dir backend exec tsx ../scripts/verify/runtime-status-triage/run.mts
  # 1) 禁用沙箱策略与权限枚举扫描（不误伤 Codex 合法全权参数 --sandbox danger-full-access）
  git grep -nE "sandbox_workspace_write|workspace-write|workspace_write|--approve-for-me|sandboxPolicy[[:space:]]*:[[:space:]]*[\"'](read_only|workspace_write|auto_review)|execution_policy_unavailable|executionPolicies|\"executionPolicy\"[[:space:]]*:[[:space:]]*\"(sandbox|auto-review|\{\{)" \
    -- backend/ frontend/ packages/ evals/ scripts/ plugins/ \
    ':!backend/src/experience/reconciliation.ts' \
    ':!backend/src/knowledge-inbox/live-check.ts' \
    ':!packages/shared/src/knowledge-inbox.ts'
  # 2) 跨行精确校验全仓 --sandbox 出现点：除 2 处 argv 解析标志表外，紧随取值必须为 danger-full-access（自动拦截跨行 read-only、workspace-write 及 AGY 独立 --sandbox 标志）
  node -e '
  const { execFileSync } = require("node:child_process");
  const fs = require("node:fs");
  const exempt = new Set([
    "backend/src/terminal/questions/executor.ts",
    "packages/agent-bridge/codex/launcher.cjs",
  ]);
  const files = execFileSync("git", ["grep", "-l", "--", "--sandbox", "backend/", "frontend/", "packages/", "evals/", "scripts/", "plugins/"], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  const bad = [];
  for (const file of files) {
    if (exempt.has(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/--sandbox/g)) {
      const after = text.slice(m.index, m.index + 80);
      if (!/^--sandbox(?:["\x27]\s*,\s*["\x27]|\s+|=)danger-full-access\b/.test(after)) {
        bad.push(`${file}:${text.slice(0, m.index).split("\n").length}: ${after.replace(/\s+/g, " ").slice(0, 60)}`);
      }
    }
  }
  if (bad.length) { console.error(bad.join("\n")); process.exit(1); }
  console.log("zero-sandbox check passed:", files.length, "files scanned");
  '
  # 3) 校验已清除的只读沙箱模式目录不含 read-only（policy.ts 无条件归一化为 safe-remediate，无需保留该字面量）
  git grep -n "read-only" -- backend/src/runtime-status-triage/ packages/shared/src/monitoring/runtime-status-triage.ts packages/suiji-server/ plugins/toolkit/skills/review-with-runtime-evidence/
  ```
  预期：前四条验证与 `node -e` 跨行校验均退出码 `0`，两条 `git grep` 均返回 **0 命中**。
- **行为验收**：按 [`docs/testing/platform/autonomous-evolution-loop.testplan.yaml`](../testing/platform/autonomous-evolution-loop.testplan.yaml) 执行 `AEL-001`；验证结束后按 `github-pr` 流程提 PR、等待 CI 全绿并自动合并进 `main`。

---

### Phase 2：统一线上事实采集 + 活体评测集（Living Eval Store）自动回流（L2 粒度）

**目标**：把本机 10 类真实生产库统一接入回流管线，自动生成带客观真值的可执行 Living Case，消除 8/9 赛道零线上数据的断层，并接入定时持续评测。

#### 涉及文件与精确职责

1. **新建核心包目录 `scripts/evolution-loop/`**（单文件严格控制在 450 行以内，遵守 `architecture:check`）：
   - `scripts/evolution-loop/ledger/store.mts`：初始化与读写 `~/.runweave/evolution-loop/ledger.sqlite`（表结构见 §3.2），提供幂等 upsert、单飞 `leases`、状态机合法转换校验。
   - `scripts/evolution-loop/harvester/index.mts`：统一增量采集编排器，按 `source_watermarks` 依次调度各只读适配采集器。
   - `scripts/evolution-loop/harvester/sources/`（按领域拆分，只读打开源库，绝不写生产库）：
     - `quality-perf.mts`：消费 `quality-workflow/evidence.sqlite`（44,700+ 事件 + 482 条台账）与 `perf-telemetry.sqlite`（延迟/jank 退化）+ `backend logs` + `desktop-incidents`，归一化写入 `signals` 并聚类进 `issues`，提取复现上下文。
     - `supervision-scheduled.mts`：消费 `task-supervision/supervision.sqlite`（全部决策而不仅是 `no_file_write`）与 `scheduled-tasks/scheduled-tasks.sqlite`（全部 provider 与多轮 continuation 运行，彻底替代极窄的 `production-capture.mts`）。
     - `activity-implicit-oracle.mts`：消费 `activity/activity.sqlite` 与 `session-search/index.sqlite`，抽取：① 用户隐式纠偏负样本（L2 Auto-Oracle）；② 近 30 天真实高频/长尾/新功能分布切片；③ `trajectory-tracing` / `handoff-continuity` / `skill-routing` 真实现场快照。
     - `experience-review-triage.mts`：消费 `experience/production/`（注入后复发/未命中样本）、`terminal/code-reviews/state.json`（失败与误报样本）与 `runtime-status` 事件。
   - `scripts/evolution-loop/harvester/living-corpus.mts`：
     - 将 `signals` 自动转化为可执行 `EvalCase` 并原子写入独立的 `~/.runweave/evals/suites/<suite>/cases/living-cases.yaml` + `snapshots/<caseId>.json`（绝不覆盖人工维护的 `user-cases.yaml`，不再停留在 `curation/*-drafts.yaml`）；对 `terminal-state` 样本走独立存储 `~/.runweave/evals/terminal-state/living-cases.json`；
     - 维护 `living_cases` 元数据、每赛道 80 题上限、30 天分布抽样配额与 `consecutive_passes >= 10` 衰减归档逻辑（归档仅从 `living-cases.yaml` 移除，不写 `deletedIds` 墓碑）。
2. **新增线上质量赛道 `runtime-quality` 并升级评测核心**：
   - [`evals/core/types.ts`](../../evals/core/types.ts)：`EVAL_SUITES` 新增 `"runtime-quality"`（共 10 条赛道；`terminal-state` 保留独立运行器合同）；`EvalOrigin` 新增 `"prod_distribution_sample"`；`EvalCase` 增加可选 `oracleKind?: "hard_runtime" | "implicit_user_feedback" | "cross_model_consensus"` 与 `coreAnchor?: boolean`。
   - [`evals/core/manifest.ts`](../../evals/core/manifest.ts)：扩展 `loadMergedCases` 按 `repoCases → living-cases.yaml → user-cases.yaml` 合并加载，保留人工用例覆盖优先级。
   - `evals/suites/runtime-quality/`（`replay-runner.ts`、`live-runner.ts`、`cases/live-scenarios.yaml`）：承接来自 `quality-workflow`、`perf-telemetry`、Backend 滚动日志与桌面响应事件的回放和真实复现断言（HTTP/WS 恢复耗时、渲染 jank 预算、事件循环看门狗、API 错误码）。
   - [`evals/core/judge.ts`](../../evals/core/judge.ts) 与 [`evals/tools/cli.mts`](../../evals/tools/cli.mts)：支持双模型交叉复核（`--judge-mode cross-model`），移除人工留出集缺失时的硬失败退出，增加 `rw eval harvest`（触发一次全量线上增量回流）与 `rw eval corpus status`（查看各赛道活跃活体题与分布覆盖率）。
3. **打通 `harness-facts` 与每日大盘读取**：
   - 更新 [`scripts/harness-facts/refresh.mts`](../../scripts/harness-facts/refresh.mts) 与 [`backend/src/daily-overview/harness-facts-reader.ts`](../../backend/src/daily-overview/harness-facts-reader.ts)，直接读取 `~/.runweave/evolution-loop/ledger.sqlite` 统计活体评测覆盖率、未闭环问题与最近部署状态。

#### Phase 2 验证方式与验收标准

- **自动化验证脚本**（新建 `scripts/verify/evolution-loop/harvester-and-corpus.mts`，在隔离临时目录运行）：
  ```bash
  pnpm typecheck && pnpm lint && pnpm architecture:check && pnpm eval:integrity
  pnpm --dir backend exec tsx ../scripts/verify/evolution-loop/harvester-and-corpus.mts
  ```
- **真实只读回流冒烟（本机真实库只读采样到临时状态根验证）**：
  - 确认 10 个 `EVAL_SUITES` 赛道中覆盖当前有真实数据的全部赛道（活体题独立写入 `living-cases.yaml`，不覆盖人工 `user-cases.yaml`，不再出现 8/9 赛道零线上回流题）；
  - 对生成的活体题集运行 `pnpm eval:run -- --suite all --mode replay --concurrency 3 --json`，确认全部自动入库题可正常加载与判定；另验证 `terminal-state` 独立 runner 仍按自身合同正常加载。
- **行为验收**：按 [`autonomous-evolution-loop.testplan.yaml`](../testing/platform/autonomous-evolution-loop.testplan.yaml) 执行 `AEL-002`、`AEL-003`；通过 Git PR 合并进 `main`。

---

### Phase 3：单核全权修复引擎 + Git PR 自动合并 + 独立部署自愈闭环（高风险，L3 粒度）

**目标**：替换残缺的 `scripts/harness-evolution/` 流程，打通「统一问题队列 → 独立 worktree 全权修复与真实验证 → Git PR 自动创建/跟进 CI/自动合并 → 独立进程自动更新部署 Stable → 探活失败秒级回滚 / 成功进入线上核销」完整 7×24 闭环。

#### 涉及文件与精确职责

1. **全权修复引擎（彻底替换 `repair-patch.mts` / `pr-flow.mts` / `diff-guard.mts` / `pr-validation.mts`）**：
   - `scripts/evolution-loop/repair/worker.mts`：
     - 领取故障前必须先获取 `repair:<fingerprint>` 排他租约（并由上层持有 `cycle:global`），杜绝 02:00 节拍重合时并发抢跑或对同一分支互踩；
     - 在主仓库 `.worktree/evolve-<fingerprint12>-<ts>` 基于最新 `origin/main` 创建干净分支 `evolve/<suite>/<fingerprint12>`；
     - 预置依赖（复用现有 [`worktree-dependencies.mts`](../../scripts/harness-evolution/worktree-dependencies.mts)）；
     - 以**完全全权模式**拉起修复 Agent（Codex `--dangerously-bypass-hook-trust --sandbox danger-full-access --config approval_policy="never"` 或 AGY `--dangerously-skip-permissions`），直接传入故障根因、活体 Case、复现命令与日志路径；
     - **解除禁改锁**：允许修复 Agent 修改产品代码、评测代码、脚本与文档，并自行在 worktree 内运行复现、构建、`typecheck`、`lint`、`architecture:check` 与活体回归；
     - **失败退避策略**：第 1 次失败同模型携带失败日志重试；第 2 次失败自动切换异构模型（Codex ↔ AGY）；第 3 次失败自动转 `cooled_down`（冷却 24 小时，`now >= cooldown_until` 后由调度器自动唤醒转回 `detected` 并升级模型策略，绝不死锁或阻塞队列中其他问题）。
   - `scripts/evolution-loop/repair/verify.mts`：
     - 自动化验证门禁（零人工卡点）：① `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check`、`pnpm quality:no-unit-tests`、`pnpm docs:check`（按受影响范围）；② 目标故障对应活体 Case 证明从基线红转候选绿；③ 同赛道 `core_anchor` 锚点零回归；④ 扫描 diff 不含本机隐私路径（`/Users/`、`~/.runweave/`）与密钥令牌。
2. **Git PR 自动交付器（严格走 Git PR，严禁直推 `main`，精确处理阻塞态防堆积）**：
   - `scripts/evolution-loop/repair/pr-shipper.mts`：
     - 持有 `repair:<fingerprint>` 租约；显式断言当前分支名以 `evolve/` 开头且不是 `main`/`master`；同时处于 `pr_open` 的自动修复 PR 实行纯工程流控上限（同时最多 3 条、单 `fingerprint` 最多 1 条）防 CI 队列雪崩；
     - `git push -u origin <branch>`；如 pre-push 门禁失败，自动把失败日志回喂给 `worker.mts` 修复后重推（最多 2 轮）；
     - 查重已有同分支 open PR，不存在则执行 `gh pr create --base main --head <branch> --label auto-evolve --title ... --body-file ...`（**非 Draft，不等待人工 Review**）；
     - 自动轮询 `gh pr view <pr> --json number,state,headRefOid,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup` 与 `gh pr checks <pr> --json name,state,bucket`：
       - 若 `mergeable === "CONFLICTING"` 或 `mergeStateStatus === "DIRTY"`：自动 `git fetch origin && git rebase origin/main`，遇冲突交由全权 `worker.mts` 解决并重跑验证后 `git push --force-with-lease`；
       - 若 `mergeStateStatus === "BEHIND"`：自动 `git fetch origin && git rebase origin/main` + `git push --force-with-lease`；
       - 若远端 CI 出现 `bucket === "fail"` / `"cancel"`：拉取失败 check 日志交由 `worker.mts` 修复重推（`pr_retry_count` 上限 3 次）；
       - 若 `reviewDecision` 为 `"REVIEW_REQUIRED"` / `"CHANGES_REQUESTED"`，或全部 checks 已过但 `mergeStateStatus === "BLOCKED"`：判定为仓库外部规则阻断，立即将 issue 转 `cooled_down` 并记录 `block_reason`（保留唯一 PR 链接供大盘置顶提示，不重复开新 PR）；
       - 若 CI `pending` 超过 45 分钟、`pr_retry_count > 3` 或 `pr_open` 超过 4 小时未合并：自动 `gh pr close` 清理死 PR 并将 issue 转 `cooled_down`；
       - **唯一合并放行条件**：`state === "OPEN"` && `mergeable === "MERGEABLE"` && `mergeStateStatus === "CLEAN"` && `reviewDecision` 非阻塞 && 全部 checks 为 `"pass"`/`"skipping"` → 执行 `gh pr merge <pr> --squash --match-head-commit <headRefOid>`；
     - 独立执行 `gh pr view <pr> --json state,mergedAt,mergeCommit` 确认 `state === "MERGED"` 后，记录 `merge_commit_sha`、更新 `issues` 状态为 `merged` 并清理本次临时 `.worktree/evolve-*` 与已合并远端分支。
     - 提供 `shipRevertPr(badBatchCommits, reason)` 入口：部署回滚后自动在 `evolve/revert-<sha8>` 分支 `git revert --no-edit` 坏提交，走完全相同的非 Draft PR + CI + `gh pr merge --squash --match-head-commit` 合并进 `main`。
3. **独立部署器、四件套回滚实现与坏提交防循环**：
   - 增强 [`scripts/update/scheduled-task-guard.mjs`](../../scripts/update/scheduled-task-guard.mjs)、[`scripts/update/index.mjs`](../../scripts/update/index.mjs) 与 [`scripts/update/core.mjs`](../../scripts/update/core.mjs)：新增 `--exclude-run-id <runId>` 与 `--wait-drain-seconds <N>`（超时返回退出码 `75` 延期重试，不强杀活跃 `command_runs` 或其他用户的 `scheduled_runs`），开放 Stable 通道的 `--app-backup-path <path>` 传入唯一带时间戳路径 `/Applications/.Runweave.app.rollback-<deploymentId>` 并轮换保留最近 2 份。
   - 新建 `scripts/update/rollback-stable.mjs`：依据 `deployments.rollback_anchor_json` 原子回滚 4 件套（Desktop Runtime `current.json`、Desktop App `swap` 还原、App Server `runtime/current.json` + 重启、全局 `rw` CLI `.tgz` 还原）并恢复 `RunweaveLocalUpdate/state.json` 后重启验活。
   - `scripts/evolution-loop/deployer/index.mts`：
     - 独立进程运行，持有 `deploy:stable` 租约；检查 `deploy_control.frozen_bad_commit` 为空；
     - 维护干净部署工作副本 `~/.runweave/evolution-loop/deploy-repo`（`git fetch origin && git checkout --detach origin/main`），对比 `pnpm-lock.yaml` 哈希并在变化或缺少 `node_modules` 时执行 `pnpm install --frozen-lockfile`，核对 `HEAD` 包含全部待部署 `merge_commit_sha`；
     - **部署前自行快照 4 件套锚点**（`runtime/current.json`、带时间戳 `appBackupPath`、`app-server/runtime/current.json`、`state.json.cli` + `.tgz` 路径及完整 `state.json`）写入 `deployments.rollback_anchor_json`；
     - 调用统一命令：
       `env -u RUNWEAVE_DEV_SESSION_ID -u RUNWEAVE_DESKTOP_INSTANCE_ID RUNWEAVE_UPDATE_TARGET=stable pnpm runweave:update --verify-desktop --instance stable --config-dir "$HOME/.runweave" --source-root "$HOME/.runweave/evolution-loop/deploy-repo" --app-backup-path "/Applications/.Runweave.app.rollback-<deploymentId>" --exclude-run-id "<triggerRunId>" --wait-drain-seconds 60`；
     - 若仅改 Backend/Frontend，优先走 `runtime` 模式（`tmux` 终端自动保活）；若含 Electron 原生壳变动则执行完整 `app` 模式替换重启；
     - 30 秒内探活 `http://127.0.0.1:5001/health` 与 `desktop-verification.json`；失败则立即调用 `scripts/update/rollback-stable.mjs` 回滚 4 件套、将批次内所有 `deploying` issue 置为 `rollback_triggered`、写入 `deploy_control.frozen_bad_commit` 冻结重复部署、写入 P0 启动崩溃 issue，并立即调用 `pr-shipper.mts` 的 `shipRevertPr` 走 Git PR 自动撤回坏提交后解冻。
   - `scripts/evolution-loop/deployer/live-verifier.mts`：
     - 在每轮采集后扫描所有 `deployed_observing` 状态的 issue：核对当前线上 `/health` 的 `sourceRevision` 覆盖其 `merge_commit_sha`，统计上线后同目标健康运行次数与复发信号；达标自动转 `verified`，复发自动转 `reopened_regression` 并升权。
4. **总控 CLI 与定时节拍切换**：
   - `scripts/evolution-loop/cli.mts`（根 `package.json` 新增 `"evolution-loop": "pnpm --dir backend exec tsx ../scripts/evolution-loop/cli.mts"`），子命令：`harvest`、`evaluate`、`cycle`（高频 2h 闭环）、`daily`（每日深度闭环）、`weekly`（每周代谢消融）、`deploy`（独立进程部署）、`status`。
   - 停用旧 [`scripts/harness-evolution/`](../../scripts/harness-evolution/) 的 `observe`/`pr_only` 入口并收归统一入口（保留向后兼容转发或平滑迁移脚本）。
   - 在本机 Runweave 定时任务中正式注册 3 个全权核心进化任务（全走统一全权执行）：
     1. **`进化飞轮 · 高频回流与 P0 止血`**（每 2 小时，或通过扩展 `TaskSchedule` 支持 `interval` 周期，见下方说明）：执行 `harvest → 快速 replay/P0 复现 → P0 自主修复 + PR 合并 → 脱离进程自动部署`；
     2. **`进化飞轮 · 每日深度闭环与自动上线`**（每天 `02:00 Asia/Shanghai`，取代原 `每日质量巡检` + `daily-refactor` + `runweave 文档整理`）：执行 `全量回流 → 活体全真评测 + 性能退化对比 → 自动修复 Top 3 缺陷/性能劣化/评测盲区 → Git PR 自动合并 → 同步文档保鲜 PR → 独立进程自动部署更新 Stable`；
     3. **`进化飞轮 · 每周代谢与脚手架消融`**（每周日 `03:30 Asia/Shanghai`）：在 Phase 4 接通具体消融逻辑。
   - **调度周期能力补齐**：当前 [`TaskSchedule`](../../packages/shared/src/scheduled-tasks/types.ts#L20-L23) 仅支持 `daily | weekdays | weekly | once`，不含按小时重复。Phase 3 同步在 `packages/shared/src/scheduled-tasks/types.ts`、`backend/src/scheduled-tasks/schedule.ts`、`validation.ts` 与前端/iOS 展示层补齐 `{ kind: "interval"; timezone: string; everyMinutes: number }`（范围 15–1440 分钟），让每 2 小时高频闭环直接由 Runweave 原生定时任务托管，彻底消灭外部 LaunchAgent 割裂！

#### Phase 3 验证方式与验收标准

- **自动化隔离验证脚本**（新建 `scripts/verify/evolution-loop/repair-pr-deploy.mts`）：
  ```bash
  pnpm typecheck && pnpm lint && pnpm architecture:check && pnpm runweave:update:test-cases
  pnpm --dir backend exec tsx ../scripts/verify/evolution-loop/repair-pr-deploy.mts
  ```
  验证覆盖：全权 worker 修复红转绿、`cycle:global` + `repair:<fingerprint>` + `deploy:stable` 三级租约互斥、禁止直推 `main` 断言、PR 创建/`mergeStateStatus` 与 `reviewDecision` 阻塞态处理/CI 轮询/squash 合并状态机、`cooled_down` 到期唤醒、独立进程部署 `--exclude-run-id` 不自锁与 `--wait-drain-seconds` 超时 `deferred_busy` 延期、4 件套回滚与 `deploy_control.frozen_bad_commit` 冻结防循环及自动 Revert PR、批次回滚 issue 映射与复发重开。
- **行为验收**：按 [`autonomous-evolution-loop.testplan.yaml`](../testing/platform/autonomous-evolution-loop.testplan.yaml) 执行 `AEL-004`、`AEL-005`、`AEL-006`、`AEL-007`、`AEL-008`。

---

### Phase 4：1 年/10 年长期代谢（自动消融减法 + 北极星裁判 + 极简总控视图）（L1/L2 粒度）

**目标**：防止系统长期自动合码出现代码膨胀、补丁叠补丁、指标漂移或无感退化。

#### 涉及文件与精确职责

1. **每周自动消融减法引擎**（`scripts/evolution-loop/metabolism/ablation.mts`）：
   - 扫描规则集、Prompt 脚手架、Skill 软提醒与历史补丁，每周自动挑选 1–2 项候选在隔离 worktree 中做定向消融（移除目标脚手架 → 跑活体评测 + 锚点对比）；
   - 裁决规则：若 `regression` 与 `core_anchor` 零退化、总通过率持平或提升、且耗时/Token 下降 → 自动通过 Git PR 提交精简删减并合并上线，结果写入 `ablation_runs`。
2. **线上北极星指标裁判**（`scripts/evolution-loop/metabolism/north-star.mts`）：
   - 每日基于真实线上库计算 5 项北极星指标并持久化到 `deployments.post_metrics_json`：
     1. 线上崩溃/故障率（Backend + Desktop + Scheduled Run 失败率）；
     2. 任务一次完成率（Supervision/Scheduled 首次 `succeeded` 且 5 分钟内无用户纠偏）；
     3. 核心交互 P95 延迟（`terminal_send` / `connection_recover` / `terminal_output_paint`）；
     4. 活体评测集覆盖率与通过率（含近 30 天线上分布切片通过率）；
     5. 平均故障闭环时长 MTTR（发现 → PR 合并 → 上线核销）。
   - 若某次自动上线后 24 小时内任一核心北极星指标退化超过阈值（如失败率上升 >= 5% 或 P95 退化 >= 30%），自动归因至对应 `merge_commit_sha`，生成高优回归任务或自动发起 `git revert` PR 合并止损。
3. **每日大盘极简战报集成**（[`backend/src/daily-overview/service.ts`](../../backend/src/daily-overview/service.ts)、[`harness-facts-reader.ts`](../../backend/src/daily-overview/harness-facts-reader.ts)、Web `/daily-overview`）：
   - 展示进化飞轮单屏状态：近 24h 回流活题数、已自动合并的 PR 列表、当前线上版本与上次自动部署/回滚记录、5 项北极星指标 7 日趋势、仅在连续熔断冷却项超阈值时提示关注（不设人工审批按钮）。
4. **活文档收尾与旧资产清理**：
   - 更新 [`docs/quality/quality-harness.md`](../quality/quality-harness.md)、[`docs/cli/eval-cli.md`](../cli/eval-cli.md)、[`docs/cli/scheduled-task-cli.md`](../cli/scheduled-task-cli.md)、[`docs/architecture/README.md`](../architecture/README.md) 反映新架构真相；
   - 清理已彻底替代的旧 `docs/testing/scheduled-tasks/full-access.testplan.yaml` 与 `docs/testing/platform/harness-self-evolution.testplan.yaml`（迁入新验收合同），运行 `pnpm docs:check`、`pnpm testplan:validate:all`、`pnpm context:budget`。

#### Phase 4 验证方式与验收标准

- 运行每周代谢 dry-run 与真实消融演练脚本 `pnpm evolution-loop -- weekly --limit 1 --json`，验证题库归档换血与北极星指标快照写入 `ledger.sqlite`。
- 运行全仓门禁：`pnpm typecheck && pnpm lint && pnpm architecture:check && pnpm docs:check && pnpm testplan:validate:all && pnpm context:budget`。
- 观察真实 Stable 连续运行 72 小时无人值守记录：确认高频 2h 任务、每日 02:00 闭环任务按期触发，真实线上数据持续回流至多赛道活体题库，产生的修复全部经 Git PR 合并进 `main` 并自动完成 Stable 部署核销。

---

## 5. 风险清单与对策

| 风险点                                                                         | 影响                                        | 工程对策（零权限阻断、纯自动自愈）                                                                                                                                                                                         |
| ------------------------------------------------------------------------------ | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------ | --------------------------------------------------------------------------- |
| 自动更新重启杀掉正在跑的进化任务或被 `scheduled-task-guard` 自锁               | 部署永远卡死或中断半截                      | 部署器运行在脱离 Backend 进程树的独立进程组，更新脚本新增 `--exclude-run-id` 与 `--wait-drain-seconds 60`，超时返回 `deferred_busy` 延期重入，不强杀其他活跃用户命令                                                       |
| 自动合码引入启动崩溃导致 Stable 起不来，且坏提交留在 `main` 被反复部署         | 崩溃→回滚死循环                             | 部署前自行快照 4 件套锚点（Runtime/带时间戳 App 备份/App Server/CLI + `state.json`）；探活失败由 `rollback-stable.mjs` 完整回滚、写 `deploy_control.frozen_bad_commit` 冻结重复部署，并自动提 Revert PR 消除坏提交后再解冻 |
| 02:00 每日任务与每 2h 周期任务重合并发修复同一故障                             | 同 `evolve/` 分支并发改写与 force push 互踩 | `leases` 表强制 `cycle:global` + `repair:<fingerprint>` + `deploy:stable` 三级租约互斥，死 PID 自动回收                                                                                                                    |
| GitHub 分支保护要求审批或 CI 长时间挂死导致 `pr_open` 永久卡死                 | open PR 无限堆积                            | 合并判定精确检查 `mergeStateStatus` 与 `reviewDecision`；超时/重试耗尽自动关死 PR 转 `cooled_down`，外部保护阻断保留唯一 PR 并大盘提示，冷却到期自动唤醒                                                                   |
| 某条 PR 合码后在未崩溃情况下引入隐性性能/质量退化                              | 系统悄悄变差                                | 每日计算 5 项线上北极星指标并绑定 `deployments` 记录；上线 24h 指标恶化自动归因该提交，触发自动修复或自动 `git revert` PR                                                                                                  |
| 同一难修 Bug 反复触发 PR 失败死循环烧穿 Token                                  | 阻塞整条流水线                              | 单根因连续失败 3 次（第 2 次自动切异构模型）后自动转 `cooled_down` 24h，到期自动唤醒换策略，绝不阻塞队列下一项                                                                                                             |
| 隐私路径/凭据随线上回流快照误入 Git PR                                         | 敏感信息泄露                                | 活体快照与 `ledger.sqlite` 物理强校验落在 `~/.runweave/` 仓库外目录；`verify.mts` 在推送 PR 前自动扫描 diff 拦截本机路径与密钥模式                                                                                         |
| 历史 `scheduled-tasks.sqlite` 或旧 iOS 客户端带 `executionPolicy` 字段触发 400 | 升级瞬间旧任务或旧端报错                    | 反序列化层保持向后兼容（静默忽略/归一化旧字段，不拒收），运行时一律固定全权                                                                                                                                                |
| 跑 1 年/10 年后活体评测集无限膨胀或补丁越叠越乱                                | 评测变慢、架构腐化                          | 活体题落盘独立的 `living-cases.yaml`（不冲掉人工 `user-cases.yaml`），每赛道硬上限 80 题 + 连续 10 次通过且 30 天无复发归档降温 + 每周自动消融减法                                                                         | 端带 `executionPolicy` 字段触发 400 | 升级瞬间旧任务或旧端报错 | 反序列化层保持向后兼容（静默忽略/归一化旧字段，不拒收），运行时一律固定全权 |
| 跑 1 年/10 年后活体评测集无限膨胀或补丁越叠越乱                                | 评测变慢、架构腐化                          | 每赛道硬上限 80 题 + 连续 10 次通过且 30 天无复发自动归档降温 + 每周自动消融减法删零增益代码                                                                                                                               |

---

## 6. 配套验收测试计划

本计划已同步编写独立可执行的标准化验收测试计划：

- 测试计划路径：[`docs/testing/platform/autonomous-evolution-loop.testplan.yaml`](../testing/platform/autonomous-evolution-loop.testplan.yaml)（共 8 条原子用例 `AEL-001`–`AEL-008`，覆盖全权去沙箱、线上多源回流、活体代谢、全权修复、Git PR 自动合并禁直推、独立进程自动部署、探活失败自动回滚与复发退避）。
- 格式校验命令：`pnpm testplan:validate docs/testing/platform/autonomous-evolution-loop.testplan.yaml`（落盘后即时验证）。
