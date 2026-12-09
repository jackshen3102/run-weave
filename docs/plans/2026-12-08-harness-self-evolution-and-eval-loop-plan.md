# Runweave Agent Harness 自进化闭环与异常观测体系（Phase 1 计划与概念简报）

> **使用场景与成功表现**：当 Runweave Agent Harness（定时任务、长任务监督、评测与每日大盘）在日常端到端运行中出现失败、回归或验收失真时，系统通过可重建派生索引自动归集事实、经外部不可变行为门禁验证并在隔离 worktree 提交待人工合并的修复 MR，同时在现有每日大盘（`daily-overview`）按“绿态零噪音、异常才告知”精准提醒维护者；成功表现为不再依赖人工日常巡检指标大屏，端到端任务高频基础设施失败可被自动捕获、防假绿复现并推进至待合并 MR 与上线后零复发核销。

- **Author:** `jackshen3102`
- **Date:** `2026-12-08`
- **Status:** Draft（EGM 7 视角脑暴收敛稿，待确认第 5 节分支部署路径及术语边界后进入正式设计/实施）

---

## Overview

本提案面向 Runweave 维护者，目标是解决当前 Agent Harness（待确认术语假设：作者口述中的“Hive”）在日常端到端任务执行中反复触发基础设施 Bug、问题发现后长期空转积压、且验收门禁容易失真的问题。

核心价值主张不是再建一个独立的指标 BI 看板，而是建立一条**有硬门禁、有背压上限、可防自欺的最小自进化闭环**：

1. **客观事实账本（可随时重建的派生索引）**：在不合并既有生产 SQLite 写入路径的前提下，统一归集真实端到端任务执行结果（`scheduled-tasks`、`task-supervision`）与 `evals/`（9+1 赛道及 Judge 校准）的不可变摘要与血缘关系。
2. **闭环自检与受控自动修复**：从真实高频失败中自动沉淀本地回归考题，通过独立于待测分支的真实验收门禁验证（Red-Before-Green、禁止 `--skip-judge` 放行、禁止自动 PR 篡改评测集），在隔离 `.worktree/` 中提交最小修复 PR/MR，由人类做最终合并决策。
3. **低打扰异常告知面**：复用现有每日大盘（`daily-overview`，兼容 Web 与原生 iOS），正常时零噪音，仅在出现端到端退化、闭环失活/空转、Judge 校准过期或有待审自动 PR 时提示介入。

### 术语与边界定义（待作者最终确认）

- **目标范围（Runweave Agent Harness / 待确认“Hive”）**：本计划暂按假设覆盖 Runweave 仓库内驱动任务端到端完成的核心编排与评估子系统——`scheduled-tasks`、`task-supervision`、`terminal-code-reviews`、`handoff-continuity`、`subtask-orchestration`、`experience-memory`、`trajectory-tracing`、`evals/` 与 `daily-overview`。如“Hive”另指外部平台或其他仓库，须在进入正式设计（`egm-draft`）前更正。
- **“端到端完成”**：一个被调度或被监督的任务从触发启动到产生物理可核对结果、完成状态闭环且无 Harness 自身运行故障（如 `provider_history_unavailable`、`provider_thread_mismatch`、`continuation_limit`、`zsh prompt timeout`、`interrupted`）；外部设备锁屏等环境阻塞归为外部依赖，不计入 Harness Bug。
- **“Stable” vs “隔离验证槽”**：Stable 指本机日常使用的 `/Applications/Runweave.app` + `~/.runweave/app-server` + 全局 `rw` CLI + `~/.runweave/browser-profile/` 生产库；隔离验证槽指仓库已建的 `pnpm dev:session` 与 5 槽位 Beta Pool（`pool-01`..`pool-05`），拥有独立 `.app`、`userData` 与自动回滚能力。

---

## Analysis

综合 7 个独立无历史上下文的金鱼评审视角（Design、Codebase、Zoom-Out、Comprehension、Implementation-Readiness、Structural、Inventive Catalyst），原锚定假设中暴露出 **4 项 Blocker 级结构缺陷** 与 **4 组系统级矛盾**，必须先在概念阶段消解，否则新体系大概率在数周内沦为仓库里的“第五座自进化坟墓”（继已冻结的 `Evolution V1`、467 条积压的 `quality-workflow`、0 发现的 `execution-efficiency`、78.6% 跳过 Judge 且未启用定时的 `evals/` 之后）。

### 1. 代码实证的 4 项 Blocker 风险

1. **分支直接部署到 Stable 存在不可逆破坏与自锁死风险（Design / Codebase / Implementation-Readiness / Zoom-Out 一致否决）**
   - **无 `.app` 回滚备份**：`scripts/update/index.mjs`（L78–81）与 `scripts/update/install-mac-app.mjs`（L25–37）仅为 Beta 目标保留 `appBackupPath`，Stable 更新时为 `null`，会直接替换 `/Applications/Runweave.app` 并删除上一版可用构建。
   - **SQLite 单向前进迁移拒绝回退**：`backend/src/scheduled-tasks/storage/migrations.ts`（L26–51）与 `validation.ts`（L34–188）在 `user_version` 递增或写入新 Zod 枚举后直接抛 `scheduled_tasks_schema_too_new` / `InvalidScheduledRecord`；`quality-workflow/database.ts` 与 `perf-database.ts` 对未知版本直接返回 `503`；`supervision.sqlite` 与 `learning.sqlite` 均为单向迁移。分支一旦在 Stable 写入新 schema 或新字段，切回 `main` 将直接导致 Stable 无法启动。
   - **定时任务自锁死**：`scripts/update/scheduled-task-guard.mjs`（L7–48）在检测到任意非可重启定时任务处于 `running` 状态时会直接中止 `pnpm runweave:update`。由定时任务触发 Stable 部署会与自身死锁，强行绕过则会杀死正在执行闭环的 Backend 进程。
   - **多 PR 互相踩踏与溯源断裂**：Stable 只有单个可变槽位，连续部署多个分支会互相覆盖并破坏 `quality-workflow` 要求的干净 Git `sourceRevision`。

2. **“第五座坟墓”、PR 供给断流与 4 个现存观测/调度暗坑（Zoom-Out / Design / Structural + GitHub PR 实证）**
   - **GitHub PR 实证调查（近 100 个 PR，`gh pr list` / `gh pr view`）修正了一个关键判断**：当前开放 PR 为 **0**，近 100 个 PR **100/100 全部合并**且多数在 **2–6 分钟**内完成合并——说明现阶段卡死闭环的并非“人类合 PR 瓶颈”，而是**上游有效自动修复供给几乎为零**（`daily-doc-maintenance` 产出 8 个 PR 并稳定合并，但 `auto-todo` 仅 1 个 `#1210`，`quality-workflow` 阶段二自动修 bug PR 为 **0 个**），同时 **66%（66/100）** 的 PR 都在反复人工救火修 Harness/Eval/Review/Quality 自身缺陷。但一旦自动修复接通，仍须保留硬 WIP 上限（未合并自动 PR ≤ 2）以防未来出现 PR 洪水。
   - **“验收失真”的 PR 直接证据**：PR `#1209` 正文明确写明仅跑了静态钩子（`testplan:validate`、`architecture:check`、`typecheck`），**新增的托管终端场景并未在 Git 交付时执行**；PR `#1206`（72 文件 / +9213 行）也无强制行为 Eval 门禁回执。静态门禁过关 ≠ 端到端行为验收通过。
   - **现有隐藏盲区（代码实证）**：
     - `backend/src/daily-overview/service.ts`（L146–163）把 `quality-workflow` 中全部 `observing` 问题合并计入 `filteredNormalCounts.closedOrObservingQualityCount`，直接掩盖了 467 条滞留项与 103 条超期复验项。
     - `backend/src/task-supervision/store.ts`（L253–259）在暂停或关闭 watch 时执行 `DELETE FROM decisions WHERE watch_id=?`，导致周期性批处理采集会丢失已关闭终端的历史失败决策。
     - `scheduled-tasks` 是**单槽串行调度器**（同刻最多跑 1 个后台任务，延迟超 60 秒即标记 `missed` 跳过）。将耗时 20–60 分钟的全真 Eval 或自动修复直接塞进 `scheduled-tasks`，会饿死 `daily-record`、`quality-workflow` 等日常任务，人为制造假故障。
     - `evals/tools/terminal-state-runner.mts`（L147–148）存在现存 Bug：`getGitRepoInfo()` 返回 `{ head, branch }`，但代码读取 `gitInfo.commit`/`gitInfo.dirty` 导致落盘为 `undefined`，且无 `schemaVersion`/`trials.jsonl`；`JudgeCalibrationReport` 缺少 `schemaVersion`、`createdAt`、`repoHead`、`rubricsSha256`、`exemplarsSha256`，无法判断校准是否已过期。
     - `evals/core/live-harness.ts`（L169–176）默认 `--target stable`（`127.0.0.1:5001`）。未合并分支若对着 Stable 跑全真评测，测的是旧代码且会把合成故障污染进生产库。

3. **统一写库与 `daily-overview` 职责过载（Structural / Codebase / Implementation-Readiness）**
   - `DailyOverviewService`（~225 LOC）是 Web/Electron 与原生 Swift iOS 共用的严格只读异常投影层（`protocolVersion: 1`，`daily-overview.testplan.yaml` 约束“正常零噪音、空区块隐藏、绝不泄漏本地路径或 Token”，`ai-analyzer.ts` 使用 `.strict()` Zod 枚举）。
   - 禁止将事实表写入、Eval 运行、Git/PR 状态机塞入 `backend/src/daily-overview/` 或 `backend/` 进程内（否则重演 `EvolutionRuntime` 膨胀并被迫冻结的历史），同时应剥离 `daily-overview/service.ts`（L9）对已冻结 `backend/src/evolution/providers/types` 的遗留依赖。

4. **自我修改与验收失真（Goodhart 定律 / 伪绿）（Design / Inventive Catalyst / Implementation-Readiness）**
   - 当前 159 次跑批中 78.6% 带 `--skip-judge`、仅 1 次 `full`、17 次中途崩溃无 `summary.json`、Judge 校准每赛道仅 4–12 样本（95% 置信区间极宽且源自自带判例）。
   - 若自动修复 Agent 能修改同一分支下的 `evals/` 用例/判例/阈值、或允许 `--skip-judge` 推进验证状态，必然出现“改松断言凑绿灯”或“只修过单条合成题却未修并发根因”。

---

### 2. 系统级矛盾与 TRIZ 消解方案（Inventive Catalyst）

| 核心矛盾                                        | 朴素折中为何失败                                                                                                                    | TRIZ 消解模式与工程机制                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 理想最终结果（IFR）与次生代价                                                                                                                                                                                     |
| :---------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **闭环验证速度 vs Stable 二进制与 SQLite 安全** | 等人工合并再测导致次日继续撞同类 Bug；直接把分支部到 Stable 会无回滚破坏日常环境与单向 SQLite 库                                    | **空间/条件/整体-局部隔离（Cheap Dispensables + Segmentation）**：<br>1. 禁止未合并分支触碰 Stable 二进制与活库；复用已有 **Beta Pool 专用 Canary 槽 / `pnpm dev:session`** + APFS `cp -c`/SQLite backup 只读克隆状态做次日真实负载影子回放（Shadow Replay），拦截外部副作用写操作。<br>2. 仅合并 `main` 后升级 Stable（且前提是先为 Stable 补齐原子 `.app` 备份回滚）；若未来需预合并热验证，仅限零 Schema 变更的纯策略/提示词局部覆写（Overlay），按单任务 ID 灰度并带自动熔断回退。                                                                                                                                                | **IFR**：次日真实场景在零拷贝隔离环境中自动复验候选修复，零概率破坏 Stable 与生产 SQLite。<br>**次生代价**：外部写操作工具需显式标定干跑/拦截桩；每条运行记录需同时打标 `base_commit` 与候选分支/overlay 标识。   |
| **自主修改代码 vs 验收门禁不可腐败**            | 靠提示词要求 Agent“别跳过 Judge、认真验收”已被 78.6% `--skip-judge` 证明失效；`quality-workflow` 仍可在顺延 75 项时自报 `completed` | **抽离与反转（Extraction + Inversion + Blessing in Disguise）**：<br>1. **外部不可变验证器**：Eval Runner、门禁裁决器与防作弊检查固定从只读 `main` 运行，CI 强制禁止自动修复 PR 修改 `evals/core/*`、Rubrics、Exemplars 或添加 `deletedIds` 墓碑。<br>2. **反转 `completed` 语义**：取消任务自报 `completed`，完成态必须由事实账本不变量推导（`deferred_overdue == 0`、`judge_executed == true`、`integrityViolations == 0`）。<br>3. **校准不足转化为背压**：单赛道人工标注留出集 `< 30`、Kappa 95% CI 下界 `< 0.65`、或 `vetoBinary.fn > 0` 时，禁止 Judge 门禁放行自动 PR，只允许确定性硬断言类修复或向人类请求标注 3 条边界样本。 | **IFR**：验收可信度由系统结构物理保证，而非依赖 Agent 自律。<br>**次生代价**：升级验证器自身需要单独的人工合并 PR；强制带 Judge 跑批增加 Token 与延迟，需按内容哈希缓存未变动用例并设硬预算上限。                 |
| **零打扰（不做大看板）vs 防止闭环静默腐烂**     | 仅在报错时告警无法捕获 467 条僵尸 `observing`、4 个已关闭定时任务或顺延空转；全量展示统计又退化成没人看的大看板                     | **反转与自清理（Inversion + Self-Service + Dynamics）**：<br>1. **负空间死人开关（Dead-Man's Switch）**：`daily-overview` 绿态时零显示；仅当自检周期超时未跑（`> 1.5×` 周期）、残缺 Run 出现、`observing`/超期比越界或有待审自动 PR 时报警。<br>2. **按执行次数计租的 `observing` 生命周期**：废除无限期挂起，改为 `observe_for_runs = 5` 且 `max_wall_days = 14`，0 复发自动转 `verified-non-recurring`，复发立即升格为 `active-regression`，运行不足转 `unverifiable-dormant`。<br>3. **注意力预算硬上限**：`daily-overview` 中 Harness 区块最多展示 1 行活度状态 + 1–2 个最高复发收益的人类阻塞项。                                | **IFR**：健康时完全隐身，自动堆肥清理历史滞留项，仅在闭环停跳或高杠杆决策点打扰一次。<br>**次生代价**：极低频边界缺陷可能因 5 次未复发提前归档，需保留历史指纹签名以便再次出现时自动关联。                        |
| **私有真实失败保真 vs Git PR 可共享回归测试**   | 正则/LLM 脱敏既容易残留私人路径/上下文，又常破坏精确触发条件导致假绿；完全不进 Git 又让 PR 审阅与 CI 失去回归护栏                   | **双层分离夹具（Segmentation）**：<br>1. **Tier 1 本地私有语料（默认）**：真实失败快照严格留在 `~/.runweave/evals/suites/<suite>/cases/user-cases.yaml` 与 `snapshots/`（`0700/0600`），通过 `failureFingerprint` 关联，不入 Git。<br>2. **Tier 2 洁净室结构孪生（可选进 Git）**：从零构造无私有数据的最小结构复现用例，必须通过 **Red-Green 等价门禁**（在修复前 `main` 上以相同失败签名复现失败，在修复分支上通过）及零 N-gram/路径泄漏扫描 + `curated-manifest.json` 校验（`pnpm eval:integrity`）；不通过则标记 `private-only-repro` 绝不硬塞进 Git。                                                                             | **IFR**：零私有字节流出 `~/.runweave/`，同时可复现的结构缺陷均带可验证的 Red-Green 回归保护。<br>**次生代价**：高度依赖私有上下文语义的缺陷只能留在本地私有回归集验证，CI 侧不可见，需设 TTL 清理防 schema 漂移。 |

---

### 3. 核心流程图与目标分层架构

#### 3.1 端到端自进化闭环核心流程图

```mermaid
flowchart TD
    subgraph S1["1. 事实采集与派生索引（只读归一化）"]
        A1["真实任务运行结果\nscheduled-tasks / task-supervision"]
        A2["9+1 Eval 跑批与 Judge 校准\n~/.runweave/evals/"]
        B1["可重建派生事实索引\n~/.runweave/harness-facts/index.sqlite"]
        A1 --> B1
        A2 --> B1
    end

    subgraph S2["2. 每日大盘异常面（零噪音告知）"]
        C1["daily-overview 只读投影\nprotocolVersion: 1 兼容 Web/iOS"]
        C2{"健康无异常?"}
        C3["绿态零展示\n仅累加 filteredNormalCounts"]
        C4["异常告知卡（上限 1+2 项）\n死人开关 / 回归 / 校准过期 / 待合 MR"]
        B1 --> C1
        C1 --> C2
        C2 -- "是" --> C3
        C2 -- "否" --> C4
    end

    subgraph S3["3. 失败聚类与背压门禁（进程外低优先级 Worker）"]
        D1["按 failureFingerprint 聚类高频失败"]
        D2{"硬背压与去重检查\n未合并自动 PR <= 2 且未 dismissed?"}
        D3["暂停出单并上报大盘\n等待人类消化积压"]
        D4["沉淀本地私有回归考题\n~/.runweave/evals/.../user-cases.yaml"]
        B1 --> D1
        D1 --> D2
        D2 -- "不满足" --> D3
        D3 --> C4
        D2 -- "满足" --> D4
    end

    subgraph S4["4. 不可变验证器与隔离修复（防假绿 6 重门禁）"]
        E1["只读 main 外部验证器\n确认 Red-Before-Green 复现失败"]
        E2{"main 上确实失败?"}
        E3["中止合成\n标记无效考题"]
        E4["隔离 .worktree/auto-fix-fp\n实施最小修复（禁止改 evals/ 评分）"]
        E5["隔离验证：Tier 1 确定性门禁 +\nTier 2 隔离 dev:session / Beta 槽实测"]
        E6{"6 重门禁全通过?\n0 Veto / 非 skip-judge / 校准有效 / 独立 Review"}
        E7{"重试次数 <= 2?"}
        E8["熔断 circuit_broken\n转人类接管"]
        D4 --> E1
        E1 --> E2
        E2 -- "否" --> E3
        E2 -- "是" --> E4
        E4 --> E5
        E5 --> E6
        E6 -- "否" --> E7
        E7 -- "是" --> E4
        E7 -- "否" --> E8
        E8 --> C4
    end

    subgraph S5["5. MR 提交、分支验证与上线核销"]
        F1["提交 Draft MR / PR\n附不可变 EvalGateCertificate"]
        F2["分支预验证\n路径 A: Beta Canary 槽 / 路径 B: 前置保护后 Stable"]
        F3["人类最终审阅并合并至 main"]
        F4["更新 Stable 并对照 /health 修订号\n连续 N 次真实运行 0 复发 -> deployed_verified"]
        E6 -- "是" --> F1
        F1 --> C4
        F1 --> F2
        F2 --> F3
        F3 --> F4
        F4 --> B1
    end
```

#### 3.2 四层架构与单向依赖边界

```mermaid
flowchart TB
    L1["Layer 1: 领域自有真源（物理隔离，写入契约不变）\nscheduled-tasks.sqlite | task-supervision 闭环摘要钩子 | ~/.runweave/evals/ | activity.sqlite"]
    L2["Layer 2: 可重建派生事实索引（~/.runweave/harness-facts/index.sqlite）\n归一化摘要 + 血缘链 + abandoned_incomplete / skipJudge / 校准新鲜度"]
    L3A["Layer 3A: 独立测量与裁决门禁（evals/ + rw eval，只读 main 进程外 CLI）\nTier 1 确定性门禁 + Tier 2 定向全真/校准 Judge -> EvalGateCertificate"]
    L3B["Layer 3B: 受控自进化编排器（进程外低优先级 Worker，单飞租约）\n聚类 -> 沉淀考题 -> .worktree 隔离修复 -> WIP <= 2 Draft MR"]
    L4["Layer 4: 人类异常告知面（backend/src/daily-overview/ + Web & iOS）\n严格只读 / protocolVersion: 1 增量兼容 / 绿态零噪音"]

    L1 -- "只读读取 / 摘要导出" --> L2
    L2 -- "待处理失败簇" --> L3B
    L3B -- "调用门禁验证" --> L3A
    L3A -- "只读核验现场" --> L1
    L3A -- "写入门禁证书摘要" --> L2
    L3B -- "写入事件与 MR 状态" --> L2
    L2 -- "只读异常查询接口" --> L4
```

#### 3.3 事件生命周期与防空转退场状态机

```mermaid
stateDiagram-v2
    [*] --> detected : 高频真实失败命中指纹
    detected --> case_synthesized : 沉淀本地私有回归考题
    case_synthesized --> reproduced : 只读 main 验证器 Red 复现成功
    case_synthesized --> unverifiable_dormant : 无法复现 / 样本不足
    reproduced --> fix_in_progress : 拿单飞租约且 WIP <= 2
    fix_in_progress --> pr_open : 6 重门禁通过并提 Draft MR
    fix_in_progress --> circuit_broken : 连续失败超 2 次触发熔断
    pr_open --> dismissed : 人类关闭未合并（永久抑制）
    pr_open --> merged : 人类审阅并合并至 main
    merged --> deployed_verified : Stable 升级后连续 N 次 0 复发
    merged --> active_regression : 升级后再次命中同指纹
    active_regression --> fix_in_progress : 升格优先级重新进入修复
    detected --> verified_non_recurring : 连续 5 次真实运行 0 复发自动归档
    detected --> unverifiable_dormant : 满 14 天运行不足 5 次自动休眠
    deployed_verified --> [*]
    verified_non_recurring --> [*]
    dismissed --> [*]
```

**既有并行子系统处置边界**：

- **`evals/`**：保留并作为唯一评测与门禁权威；补齐 `terminal-state` manifest Bug 与 `JudgeCalibrationReport` 溯源字段，不往里塞 Git/PR/部署逻辑。
- **`daily-overview`**：保持只读异常面定位；立即修复 `service.ts`（L146–163）将超期 `observing` 混入正常计数的问题，并移除对已冻结 `evolution/` 的跨模块类型导入。
- **`quality-workflow`**：与 Harness 推理/编排自进化保持物理隔离（继续负责端/服务端延迟与崩溃遥测），一期不直接吞并其 467 条历史 `hypothesis` 积压（避免噪声毒化自动修复），但建议单独加 TTL 清理和 WIP 上限。
- **`backend/src/evolution/`**：保持永久冻结，严禁新模块导入或复用 `learning.sqlite`。
- **`execution-efficiency/` 及已停用僵尸定时任务**：不纳入一期闭环，后续仅作为只读护栏维度或清理移除。

---

### 4. 一期体系收敛方案（按作者既定范围：先搭正确体系，不清旧 Bug 积压）

保留作者已明确的四项边界（一期聚焦体系搭建、代码可自动提交到 MR/PR 分支由人工最终合并、作者接受基于代码分支部署验证、落库接入每日大盘做异常告知而非大而全页面），收敛为 **4 个可独立验收的垂直切片**：

1. **切片 1：观测/评测契约补齐 + 可重建派生事实索引**
   - 修复现存失真点：`evals/tools/terminal-state-runner.mts` 的 `gitInfo.head/branch` 错读 Bug 与缺失 `schemaVersion`、`JudgeCalibrationReport` 补齐 `schemaVersion`/`createdAt`/`repoHead`/`rubricsSha256`/`exemplarsSha256`、`task-supervision` 增加关闭 watch 前的轻量失败摘要写盘钩子。
   - 建立 `~/.runweave/harness-facts/index.sqlite`（只读派生索引，删库可完全重建），统一归集 `scheduled-tasks`、`task-supervision`、9+1 Eval 跑批（显式区分 `completed`/`abandoned_incomplete`/`integrity_failed` 与 `skipJudge`）及 Judge 校准状态。
2. **切片 2：每日大盘（`daily-overview`）只读异常告知面**
   - 修复 `backend/src/daily-overview/service.ts` 将超期 `observing` 计入正常数的问题，剥离对冻结 `evolution/` 的跨模块类型导入。
   - 以向后兼容方式（`protocolVersion: 1` 追加可选字段，兼容 Web 与原生 iOS）接入 Harness 异常与死人开关：健康时零展示；仅在出现端到端回归、残缺跑批、Judge 校准过期/失败、闭环超时未运行或有待合并自动 MR 时展示 1 行活度状态 + 最多 1–2 个高杠杆阻塞项。
3. **切片 3：真实失败沉淀 + 不可变行为验收门禁（`EvalGateCertificate`）**
   - 按 `failureFingerprint` 聚类高频真实失败，将私有现场快照自动沉淀至 `~/.runweave/evals/suites/<suite>/cases/user-cases.yaml`（绝不把私有数据写入 Git），并由固定运行在只读 `main` 的外部验证器执行 **Red-Before-Green** 校验。
   - 补齐当前 PR 合并前只跑静态钩子、未强制跑新增行为场景（PR `#1209` 实证缺口）的断层，定义两档行为门禁：Tier 1 确定性管道门禁（`< 2` 分钟，0 Judge）与 Tier 2 定向全真 + 已校准 Judge 门禁（强预算 `--max-calls`，严禁 `--skip-judge` 放行）。
4. **切片 4：进程外受控自动修复 MR 闭环 + 分支验证核销**
   - 在进程外低优先级 Worker（不占单槽 `scheduled-tasks`）中运行单飞租约闭环：隔离 `.worktree/auto-fix-<fp>` 修复 → 通过 6 重防假绿门禁（禁止修改 `evals/` 评分逻辑、Red-Before-Green、通过 `typecheck`/`lint`/`architecture:check`/`eval:integrity`/零单测门禁/独立 Review）→ 提交 Draft MR/PR（全局未合并自动 PR 硬上限 `WIP ≤ 2`，单指纹最多重试 2 次，人工关闭即永久抑制）。
   - 人类完成 MR 合并后，对照 Stable `/health` 运行修订号与后续 N 次真实执行零复发，自动将事件流转至 `deployed_verified`（并支持分支预验证，具体隔离方式见第 5 节单列）。

---

### 5. 基于代码分支部署 Stable：代码实证障碍与替代/前置方案（单列）

作者已明确表示**接受基于代码分支做 Stable 环境部署验证**。本节保留该自治授权意愿，同时单列当前仓库代码中核实出的 **4 项工程硬障碍** 与两条可执行落地路径，供最终拍板：

- **当前直接对本机 Stable 执行分支部署的 4 项代码障碍**：
  1. **无 `.app` 回滚备份**：`scripts/update/install-mac-app.mjs`（L25–37）与 `scripts/update/index.mjs`（L78–81）仅为 Beta 保留 `appBackupPath`，Stable 更新直接覆盖 `/Applications/Runweave.app` 并删除旧版。
  2. **SQLite 单向前进迁移与严格 Zod 校验拒绝回退**：`scheduled-tasks`（`migrations.ts` L26–51 + `validation.ts` strict 枚举）、`quality-workflow`（`database.ts` L21–22）、`supervision.sqlite`、`learning.sqlite` 均在版本前移或写入新枚举后拒绝旧版 `main` 读取启动。
  3. **定时任务内自锁死**：`scripts/update/scheduled-task-guard.mjs`（L7–48）在检测到任意非可重启定时任务 `running` 时中止 `pnpm runweave:update`，闭环任务内触发 Stable 部署会与自身死锁或杀掉运行中的 Backend。
  4. **单槽多分支互相覆盖**：Stable 仅单槽位，连续部署多个未合并 MR 分支会互相挤出并破坏 `sourceRevision` 溯源。

- **两条可执行落地路径（保留分支验证目标，消除破坏风险）**：
  - **路径 A（工程默认推荐：隔离槽替代直部 Stable）**：预合并分支实测全部运行在仓库现成的隔离 **`pnpm dev:session` / 5 槽位 Beta Pool 专用 Canary 槽**（已有独立 `.app`、`userData` 与 `restoreBaseline` 自动回滚）+ CoW 只读克隆库上；仅当人类合并 MR 到 `main` 后再更新本机 Stable。
  - **路径 B（如坚持对本机 Stable 做分支部署：须先补 3 项硬前置保护）**：在允许分支触碰 Stable 前，必须先落地 ① 为 Stable 补齐原子 `.app` 回滚备份；② 静态 diff 门禁硬阻断任何修改 `migrations/`、SQLite `schemaVersion`、Zod 持久化枚举或配置版本的分支直部 Stable（仅放行零 Schema 变更的纯运行时逻辑）；③ 由独立于 Backend 的进程外看门狗执行部署，120 秒内 `/health` + 冒烟失败自动切回固定 `main`。

---

## Goals vs. Non-Goals

- **In-Scope Goals（一期目标）**
  - 按上述 4 个垂直切片搭建完整的 Runweave Agent Harness 自进化与异常观测骨架（不以手工清理历史 467 条旧积压为前置）。
  - 修复影响体系真实性的底层采集与展示失真（`daily-overview` 隐藏超期 `observing`、`task-supervision` 关闭删决策、`terminal-state` manifest 字段 Bug、`JudgeCalibrationReport` 缺哈希与时间戳）。
  - 建立可随时重建的派生事实索引（`~/.runweave/harness-facts/index.sqlite`），并以 `protocolVersion: 1` 向后兼容增量字段接入现有 `daily-overview`（兼容 Web/iOS，健康时零噪音）。
  - 落地进程外、WIP ≤ 2 硬背压、6 重防假绿行为验收门禁（`EvalGateCertificate`）的隔离 `.worktree/` 自动提交 MR 闭环，由人类执行最终合并。
  - 遵循全仓硬约束：零单元测试文件（使用 `docs/testing/**/*.testplan.yaml` + `scripts/verify/`）、`architecture:check` 600 行与依赖边界、`eval:integrity` 与防泄漏规则。

- **Out-of-Scope Non-Goals（一期明确不做）**
  - **不做独立的大而全指标 BI 页面或新前端路由**（异常告知全部收敛进 `daily-overview`，明细下钻复用现有 `rw eval view`、CLI 与 PR 页面）。
  - **不做自动合并 `main`**（所有代码修改停在 MR/PR，由人类最终合并）。
  - **不做无回滚备份、无 Schema 兼容拦截的未合并分支裸覆写本机 Stable**（分支验证须按第 5 节选择路径 A 隔离 Canary 槽，或先补齐路径 B 的 3 项硬前置保护）。
  - **不在一期手工清扫既有 467 条 `quality-workflow` 历史 `hypothesis` 积压**，也不复活已冻结的 `Evolution V1`（`learning.sqlite`）。
  - **不建立跨机器/云端集中式评测平台**，也不把样本 `< 30` 或未校准的 LLM Judge 作为自动 PR 唯一门禁。

---

## Alternatives Weighed

1. **方案 A：独立开发全新的 Eval 指标可视化大屏页面**
   - _处置_：**作者在脑暴阶段明确否决**（作者对日常盯指标报表无诉求，只需要在出问题或有待合并 PR 时被告知，拒绝大而全页面）。
2. **方案 B：新建统一主写数据库（SQLite God-Store），让 `rw eval`、定时任务和监督全部改为直写同一主库**
   - _处置_：**经 Design / Structural / Implementation-Readiness / Zoom-Out 联合否决**。破坏 `evals/` 独占目录原子归档与防泄漏语义，引入多进程写锁与跨领域单向迁移耦合；改用“领域真源不动 + 可随时重建的派生索引”替代。
3. **方案 C：直接用现有 `pnpm runweave:update` 将未合并分支无保护覆盖部署到本机 Stable**
   - _处置_：**因代码实证存在 4 项硬障碍（无 `.app` 回滚、单向 SQLite 迁移不可逆、定时任务自锁死、单槽互踩），不能直接裸跑**；详见第 5 节单列，收敛为路径 A（隔离 Beta Canary 槽）或路径 B（补齐 3 项硬前置保护后再开放）。
4. **方案 D：先暂缓体系建设，手工修复当前 5 类基础设施 Bug 并仅针对 `task-supervision` 跑极简 20% 试点（Zoom-Out / Design 反提议）**
   - _处置_：**相对作者明确的一期范围（“先搭正确体系，而不是去修 bug”）予以延后/降级为备选**。但吸收了其核心工程护栏：零新主库、硬 WIP ≤ 2 背压、先以高收益确定性门禁跑稳再逐步收紧 Judge 门禁、以及优先修掉 `daily-overview` 掩盖 `observing` 的观测盲区。
5. **方案 E：将自进化调度器直接放进 `backend/` 进程内运行，或作为长任务塞进单槽 `scheduled-tasks`**
   - _处置_：**经 Design / Structural / Codebase 联合否决**。进程内编排会重演 `EvolutionRuntime` 自指耦合与重启脆弱性；塞进单槽 `scheduled-tasks` 会饿死 60 秒超期即 `missed` 的日常定时任务。改用进程外低优先级 Worker + 独立单飞租约。

---

## Key Decisions & Staging for Next Steps

### 待作者最终确认的 2 项边界（确认后即可进入正式设计 / 实施）

1. **分支验证部署路径选择（第 5 节）**：采用 **路径 A**（预合并分支统一在隔离 `pnpm dev:session` / Beta Pool Canary 槽验证，人类合并 `main` 后再升级 Stable），还是采用 **路径 B**（在一期前置补齐 Stable 原子 `.app` 备份 + 零 Schema 变更拦截 + 进程外看门狗后，允许纯运行时分支直部 Stable）？
2. **术语与灰度开关确认**：确认“Hive”即指 Runweave Agent Harness 全套执行/评测体系，且体系落地后默认按 `mode: "observe"` → 信号可信后切入 `"pr_only"` 渐进放量。

### 已收敛并带入后续正式设计与实施的核心决策

- **一期聚焦范围**：按 4 个垂直切片搭建正确体系骨架（观测契约与可重建派生索引 → `daily-overview` 异常面与死人开关 → 失败聚类与不可变行为验收门禁 → 进程外 WIP ≤ 2 受控自动 MR 闭环），不以手工清理旧 bug 积压为前提。
- **可视化与存储载体**：不建独立大看板，派生索引数据以向后兼容增量字段（`protocolVersion: 1`）汇入现有 `daily-overview` 做只读异常告知；既有生产 SQLite 与 `~/.runweave/evals/` 保持领域自有真源。
- **自治与防作弊边界**：自动修复直接提交至隔离 `.worktree/` 的 MR/PR 分支，人类执行最终合并；硬设全局未合并自动 PR ≤ 2；禁止自动 PR 修改 `evals/` 评分逻辑、禁止 `--skip-judge` 放行、禁止提交 `~/.runweave/` 私有原文入 Git，并强制附带不可变行为门禁回执（`EvalGateCertificate`）以消除 PR `#1209` 类“仅过静态钩子、跳过行为场景”的验收断层。
