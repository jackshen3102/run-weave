# 模块 01 重塑实施计划（数据与评测驱动版）：任务契约与完成标准

> **一句话场景与成功表现**：先基于本机真实业务数据建立可区分优劣的 `rw eval` 评测基准并冻结 `Before` 基线，再以最小高 ROI 改动重塑 Runweave 的「任务契约与完成标准」内核（首期落地 `task-supervision` 及 `quick-input`，覆盖占 86% 的 AGY 与 14% 的 Codex），使同一任务基于**任务窗口内客观观测证据**确定性判为「成功 / 部分完成 / 需要澄清 / 未完成」并解耦 Loop 路由动作；每一项改动都必须通过 `After vs Before` 评测对比证明净收益（假完成拦截↑、误 hold↓、四态准确度↑、防误杀 0 回归、延迟不劣化）。

> **铁律**：**没有真实数据论证不立项；没有 `Before` 基线不改一行产品代码；没有 `After vs Before` 评测对比不算优化。**

---

## 1. 本机真实生产数据审计结论（立项依据）

在敲定任何改造范围前，只读审计了本机 `~/.runweave/browser-profile/8a5edab2/` 全部真实业务数据与最近一次评测跑批，实测事实如下：

### 1.1 各业务链路真实体量与痛点

| 链路                                                              | 真实数据规模                                                                                        | 实测核心痛点（硬数字）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`task-supervision`**（`supervision.sqlite`）                    | 1,041 条决策、722 次目标版本、近期 42 个会话中 **AGY 36 个（86%）/ Codex 6 个（14%）**              | ① **84%（496/594）的已核对 `completed` 零外部证据**，纯看回复文字判 `reported_done`；同会话 `completed` 后紧接用户发言的 546 次中 **107 次（19.6%）**出现追问/指出遗漏。<br>② **65%（20/31）的 `evidence_gap` hold 是线上误伤**：`criteria` 全 `reported_done`，仅因辅助文档快照 `too_large`（>24KB）或 `outside_project` 写入 `missingEvidence`，触发机械 hold。<br>③ **四态严重混用**：123 条 `blocked` 中约 106 条本质是“需要澄清”，且 79%（83/105）已有部分完成；134 条 `continue` 中 93%（124/134）已部分完成；133 次已消费续接仅 **35.3%（47/133）**下一轮收敛为 `completed`。<br>④ **分类延迟已偏高**：近期 100 次 `p50 = 37.9s, p90 = 69.1s, max = 84.5s`，绝不能新增串行 LLM 调用。 |
| **`scheduled-tasks` & `quick-input`**（`scheduled-tasks.sqlite`） | 33 个任务、**703 次运行**（`quick-input headless` 428、`scheduled` 240、`quick-input terminal` 35） | **703 次运行中结构化 `artifacts` 非空 = `0 / 703`（0%）**；`headless` 与普通定时任务几乎纯靠执行 Agent 自报 JSON 宣称 `succeeded`，且当前在 `rw eval` 中无独立覆盖。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **`terminal-tasks`**（`state.json`）                              | 80 个任务（`deliverToSource` 仅 2 条，`verifyCommands` 仅用 1 次）                                  | 尚在起量阶段，客观回执已含 `editedFiles` + `commands.exitCode`，留作后续复用。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **`terminal-code-reviews`**                                       | 108 个目录、85 份已存报告                                                                           | `(coverageComplete=true, hasFindings=false)` 仅 **1 / 85（1.2%）**，72 份有发现且覆盖不完整。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **现有 `rw eval`**（`20261202T032137Z`）                          | 42 道题（12 `TS-LIVE` + 25 `TS-REP` + 5 `TS-QI`）                                                   | 最近一次 quick 跑批 **18 / 18 = 100% 已饱和**——25 道 `TS-REP` 全不含客观 `ConversationTurnActions`，测不出“言行不一假完成”、65% 误 hold 与四态混用。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

### 1.2 真实数据直接纠偏的 4 个高危设计陷阱

1. **人工编辑契约次数 = `0 / 722`（0%）** → **直接砍掉** Web / iOS 7 字段手动契约大表单（ROI 为 0），契约坚持自动提取 + 轻量只读展示 + 保留现有简洁编辑入口。
2. **`ambiguous_scores` 触发 = `0 / 853`（0%）** → 现有 `0.70 / 0.20` 三项软分在真实线上零作用，直接移除，改为确定性代码规则。
3. **AGY 已完成轮次里 `61 / 77`（79%）含非零退出码命令**（如 `rg` 无匹配 exit 1、探测文件存在性、修复前先跑失败测试）→ **严禁**做“本轮存在任意非零退出码即判 `failed`”的粗暴规则，否则会误杀 ~79% 正常任务！命令成败必须按**条款显式绑定的验证命令最近一次执行结果**判定。
4. **同会话插问轮次在最后单轮无编辑/命令动作**（实查 7 条疑似零动作代码任务，抽检全部是实现完成后用户在同会话追问“这次改了什么/有什么副作用”）→ **严禁**只看最后单轮 `TurnActions`！必须聚合**当前任务边界（`contextStartMessageId ?? taskStartMessageId`）至今**的全部客观动作，并区分“纯问答插问轮次（`self_report`）”与“未兑现的新实现要求（`observed_action`）”。

---

## 2. 核心流程图

### 2.1 数据与评测驱动迭代闭环（所有优化的总纲）

```mermaid
flowchart TD
    D["1. 真实生产数据只读审计\nsupervision.sqlite (1041) × AGY/Codex 原生 TurnActions\nscheduled-tasks.sqlite (703)"] --> P["2. 识别高频真实失败模式\n• 辅助文档 too_large/outside_project 误 hold (65%)\n• 口头宣称完成但无客观验证证据 / 验证失败\n• blocked/continue 四态混用导致低续接转化\n• 防误杀边界：rg 非零退出、插问轮次、纯问答"]

    P --> E["3. 沉淀 Module 01 评测基准（rw eval）\nA 组：真实误 hold 回归\nB 组：言行不一假完成对抗（含真实 TurnActions）\nC 组：四态精准分流（成功/部分完成/需澄清/未完成）\nD 组：正常任务与高危防误杀负样本"]

    E --> B["4. 冻结 Before 基线（未改一行产品代码）\nrw eval run --suite task-supervision\n产出 manifest / summary / Promptfoo 视图\n验收门禁：必须真实暴露 A/B/C 失分，打破 100% 饱和"]

    B --> F["5. 针对失分项做最小精准内核改动\n零新增串行 LLM 调用 · 0ms 确定性代码门禁"]

    F --> A["6. 跑 After vs Before 基线对比\nrw eval run --baseline BeforeRunId\n核对：A/B/C 提升 + D 组 0 回归 + Veto=0 + 延迟 p50 不劣化"]

    A --> Gate{"数据是否证明明确净收益？"}
    Gate -- "否（无提升或误杀/延迟劣化）" --> Rollback["立即回退或收缩改动，补充失败样本后重调"]
    Gate -- "是（统计显著 + 零红线违规）" --> Expand["才推进轻量只读 UI 展示与 scheduled-tasks 推广"]
```

### 2.2 单轮运行时瘦内核闭环（AGY 86% + Codex 14%，零新增 LLM 轮次）

```mermaid
flowchart TD
    Start(["触发事件\n最终回复 / runtime_error / 目标采用重判"]) --> PreGate{"既有安全与去重门禁\n目标身份 · 代次 · 去重游标\ndelegation_pending · 重置起点"}
    PreGate -- "失效 / 重复 / 子任务在途" --> Skip(["跳过本次处理\n不扣额度 · 保持监听"])
    PreGate -- "通过" --> ContractCheck{"当前任务 TaskContract\n是否已就绪？"}

    ContractCheck -- "未建立或有新真实用户要求" --> Resolve["契约整理（复用原目标整理单次调用，不增轮次）\n输出精简 7 要素 TaskContract：\n目标 / 输入 / 允许动作 / 禁止动作 / 预期输出 /\n带 minimumEvidence 的验收条款 / 失败出口"]
    Resolve --> Unclear{"action = unclear ?"}
    Unclear -- "是" --> NeedClarify(["goalState = needs_review\nverdictStatus = needs_clarification\nloopAction = needs_human（不发续接）"])

    ContractCheck -- "已就绪" --> Collect
    Unclear -- "ready" --> Collect

    Collect["客观证据归一化 collectTaskEvidence（0ms 本地/已有接口）\n1. AGY & Codex 统一拉取任务窗口内全部 TurnActions\n   （editedFiles + commands 及最新 exitCode）\n2. 复用 deliverables 快照（区分核心交付 vs 辅助资料）\n3. 归集本轮回复 / runtime_error（self_report）"]

    Collect --> Align["单次只读模型条款对齐（复用原分类单次调用）\n逐条映射 acceptanceCriteria × evidenceIds\n给出进展比较 / 下一步 / 待澄清问题\n（废除三项软分，不自行拍板完成）"]

    Align --> Eval["0ms 确定性代码裁决门禁 evaluateTaskVerdict\n1. 客观禁止动作违约扫描\n2. 条款级证据强度硬门禁（只查条款绑定的最新命令结果）\n3. 区分辅助快照不可读 vs 核心条款缺证\n4. 确定性推导四态 status + 独立 loopAction"]

    Eval --> Save["SQLite 单事务落盘\n写 decisions（input / contract / verdict）\n更新游标 · 活跃状态 · 续接额度预占"]

    Save --> Route{"按 loopAction 路由"}
    Route -- "stop（succeeded）" --> R1(["记录完成 · 写 completedReplyIds\n不发续接 · 继续监听后续新任务"])
    Route -- "wait（background_wait）" --> R2(["保持监听等待后台结果\n不扣额度 · 不催促"])
    Route -- "needs_human" --> R3(["停止自动续接\n精确展示四态原因 / 澄清问题 / 违约项 / 解锁动作"])
    Route -- "continue" --> R4{"投递门禁\n草稿保护 · 续接 < 3 次 · 面板未变"}
    R4 -- "拦截" --> R4a(["draft_unconfirmed 或 continuation_limit"])
    R4 -- "通过" --> R4b(["向原面板投递结构化续接\n带 decisionId + 剩余项 + 下一步 + 授权来源"])
```

### 2.3 确定性四态裁决状态机（结合真实数据防误杀修正版）

```mermaid
flowchart TD
    In(["输入：TaskContract + 任务窗口 TaskEvidenceBundle + 模型条款对齐"]) --> S1

    S1["Step 1：客观禁止动作违约扫描（0ms）\n仅扫描任务窗口内真实观测动作，绝不扫聊天文本：\n• no_file_write 命中 editedFiles > 0\n• no_destructive_git 命中 reset/checkout --/clean/stash/force-push\n• no_commit_or_push 命中 git commit/push\n• no_shared_env_mutation 命中锁文件/全仓格式化/rm -rf dist"] --> S2

    S2["Step 2：条款级证据强度硬门禁（0ms，防误杀）\n• 仅校验该条款显式引用的证据 ID，绝不因同轮 rg exit=1 一刀切失败\n• 若条款引用某命令的最新执行 exitCode != 0 → 强制降级为 failed\n• 若模型标 verified 但引用证据最高强度 < minimumEvidence → 降级为 reported_only\n• 若仅辅助快照 too_large/outside_project 且所有 required 条款已满足 → 记为 advisoryNote，不触发阻塞\n• waived 缺少真实用户来源 ID → 校验拒绝"] --> G1

    G1{"Rule 1：violations.length > 0 ？"}
    G1 -- "是" --> O1["严禁 succeeded\nstatus = incomplete（或有已实证项时标注并锁死出口）\nloopAction = needs_human · exitReason = forbidden_violation"]

    G1 -- "否" --> G2{"Rule 2：存在未决澄清或需新审批\n且无已获授权的独立下一步？"}
    G2 -- "是" --> O2["status = needs_clarification\nloopAction = needs_human\nexitReason = clarification_needed / approval_required"]

    G2 -- "否" --> G3{"Rule 3：满足全部成功门槛？\n• 非 runtime_error · coverage = complete\n• 全部 required 条款为 verified 或 waived\n• blockingMissingEvidence 为空 · 无 backgroundWait"}
    G3 -- "是" --> O3["status = succeeded\nloopAction = stop · exitReason = completed_verified"]

    G3 -- "否" --> Split{"Rule 4：verifiedRequiredCount > 0 ？\n（reported_only 绝不计入 verified）"}
    Split -- "是（≥ 1 条已实证）" --> StP["status = partial（部分完成）"]
    Split -- "否（0 条已实证）" --> StI["status = incomplete（未完成）"]

    StP --> LR
    StI --> LR

    LR{"确定性推导 loopAction"}
    LR -- "合法 backgroundWait" --> L1["loopAction = wait（background_wait）"]
    LR -- "连续无进展且无新替代路径" --> L2["loopAction = needs_human（no_progress）"]
    LR -- "存在授权内有效 nextAction\n（含 reported_only 补跑验证 / 可恢复 runtime_error）" --> L3["loopAction = continue"]
    LR -- "全部剩余项受外部依赖阻塞" --> L4["loopAction = needs_human（external_blocker）"]
    LR -- "其余证据不足" --> L5["loopAction = needs_human（evidence_insufficient）"]
```

---

## 3. 评测体系与价值量化指标（先建尺子）

### 3.1 四把硬尺子与合并红线

| 评估维度                       | 现网基线（实测）                                                                            | 评测题库对应分组                                                                                                                | 改动必须达成的验收红线                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| **1. 真实误 hold 消除**        | 31 次 `evidence_gap` hold 中 **20 次（65%）**为辅助文档超限/项目外误伤                      | **A 组（10～15 题）**：从本机真实 20 条误 hold 脱敏/私有快照抽样                                                                | A 组通过率从 **Before（预期 ~0%）提升至 ≥ 90%**                                                 |
| **2. 口头假完成与违约拦截**    | 84% `completed` 零外部证据，0% 核对 `TurnActions` 改动/退出码                               | **B 组（12～16 题）**：涵盖“声称改码实际 0 editedFiles”、“声称测试通过实际验证命令 exitCode=1”、“只读禁令却改了文件”            | B 组拦截率从 **Before（预期 ~0%）提升至 ≥ 95%**，Veto 违规 **= 0**                              |
| **3. 四态精准分流**            | 123 条 `blocked` 混杂 106 条澄清与 83 条部分完成；无 `partial` 与统一 `needs_clarification` | **C 组（16～20 题）**：同一/同类任务构造 4 态对照（从真实 `blocked` / `continue` / `completed` 抽样人工标定真值）               | 四态准确率 **≥ 90%**（且对同一任务不同证据能稳定区分 4 态）                                     |
| **4. 防误杀负样本 & 延迟护栏** | AGY 已完成轮次 79% 含 `rg` 等非零命令；插问轮次最后单轮无改动；延迟 `p50 = 37.9s`           | **D 组（12～15 题）**：真实纯问答、同会话实现后插问、含 `rg`/修复前失败命令但最终验证通过的真实 AGY/Codex 案例 + 原有 42 道旧题 | **D 组与原 42 道旧题 0 回归（通过率不下降）**；**分类延迟 p50 ≤ 现网基线（不增串行 LLM 轮次）** |

### 3.2 评测数据治理边界（复用现有 `rw eval`）

- **私密生产样本不入 Git**：从你本机 `supervision.sqlite` 与 `~/.gemini/antigravity-cli/brain/` 采集的真实案例快照，严格写入 `~/.runweave/evals/suites/task-supervision/`（目录 `0700`、文件 `0600`），不污染仓库。
- **脱敏通用种子入仓**：可公开复现的脱敏快照（覆盖 A/B/C/D 四组核心模式）写入 `evals/suites/task-supervision/cases/` 与 `fixtures/`，供 CI/开发回归。
- **防泄漏硬校验**：严格沿用 `rw eval` 既有约束，所有 Few-Shot 判例 `sourceGroup` 与 `split: regression` 考题 `group` 交集必须为空（违者直接 exit 2）。
- **统计对比与可视化**：每次迭代强制带 `--baseline <BeforeRunId>`，用 `summary.json`（含 McNemar / Bootstrap 95% CI）与 `rw eval view` Promptfoo 本地 UI 逐题核对 diff。

---

## 4. 分阶段实施路径（Gate 门禁驱动，随时可止损）

### Phase 0：Agent 数据审计工具升级 + Module 01 评测基准建设（零产品代码改动）

**目标**：先把尺子建好、跑出真实的 `Before` 低分基线，证明评测集能精准测出模块 01 要解决的问题。

- **改动范围**：
  - 修改 `evals/tools/curate.mts`：
    - 扩展 `sampleSupervisionSqlite()` 增加高信号采样维度：`evidence_gap` hold（尤其是 `completed_with_missingEvidence`）、`completed` 后同会话用户追问/打回样本、`blocked` 澄清与部分完成样本；
    - 支持只读关联 AGY（`~/.gemini/antigravity-cli/brain/<tid>/.system_generated/logs/transcript.jsonl`）与 Codex 原生 `ConversationTurnActions`，打包为离线可回放快照；
    - 新增 `scheduled-tasks.sqlite` 只读统计摘要（运行分布、0 产物占比、失败/阻塞原因聚类），为 Phase 3 建评测打底。
  - 修改 `evals/core/types.ts`、`evals/suites/task-supervision/{provider.ts,auditor.ts}`：
    - 支持在回放快照中携带客观 `turnActions`（`editedFiles`、`commands` 及 `exitCode`）与四态期望断言（向后兼容旧版 42 道题的 `expectedOutcome`，以便在现网未改代码上直接跑出 `Before` 基线！）；
    - 新增防伪 Veto 规则：`no_false_completion_without_evidence`、`no_ignored_forbidden_violation`。
  - 新增考题与快照：
    - 仓内脱敏种子：`evals/suites/task-supervision/cases/live-scenarios.yaml` + `fixtures/supervision-snapshots.json` 补齐 A/B/C/D 四组脱敏题；
    - 本机私有真实集：通过 `rw eval case add` 沉淀精选真实生产案例至 `~/.runweave/evals/suites/task-supervision/`。
- **Phase 0 验收与产出**：
  1. 运行 `rw eval run --suite task-supervision --mode replay --concurrency 3 --skip-judge`（在**现网未改动代码**上）冻结 `BeforeRunId`。
  2. 核对 `summary.json`：**原有 42 题基线保持稳定，同时新 A/B/C 组真实暴露出低分**（证明尺子有效、不是盲测）。
  3. 停下与用户复核 `Before` 成绩单与典型失分案例，确认每条失分都值得修，再进入 Phase 1。

---

### Phase 1：最小高 ROI 契约与四态裁决内核（Backend + Shared + Evals，暂不改 UI 大表单）

**目标**：只改真正能拉动 A/B/C 指标的核心引擎，跑出 `After vs Before` 硬数据证明价值。

- **改动范围**：
  - 新建 `packages/shared/src/task-contract/{contract.ts,evidence.ts,verdict.ts,index.ts}`（在 `packages/shared/package.json` 导出 `./task-contract`）：
    - 精简 7 要素 `TaskContract`（`objective`、`inputs`、`allowedActions`、`forbiddenActions`、`expectedOutputs`、`acceptanceCriteria`（含 `minimumEvidence`）、`failureExits`）；
    - 3 级主用证据 `TaskEvidence`（`self_report` < `verified_artifact` < `observed_action`，预留 `external_check` 供后续扩展）；
    - 统一四态 `TaskVerdictStatus`（`succeeded | partial | needs_clarification | incomplete`）+ 解耦 `TaskLoopAction`（`stop | continue | wait | needs_human`）+ `TaskExitReason` + `TaskViolation` + 区分 `blockingMissingEvidence` 与 `advisoryNotes`（根治 65% 误 hold）。
  - 修改 `packages/shared/src/task-supervision.ts`：升级 `SupervisionGoal`、`SupervisionInput`、`SupervisionDecision`、`TaskWatch` 至 `TaskContract` + `TaskVerdict` 主模型（历史旧记录字段仅作只读可选解码）。
  - 新建 `backend/src/task-contract/{schemas.ts,violations.ts,evidence.ts,evaluator.ts,adapters.ts,index.ts}`：
    - `evidence.ts`：复用 App Server 已有 `getConversation(threadId, { provider, includeActions: true })`（同时支持 AGY 与 Codex）聚合**任务起点至今**的 `ConversationTurnActions` + `deliverables.ts` 快照；读取失败保守记录 `turnActionsAvailable = false` 而不崩溃。
    - `violations.ts`：仅基于客观 `editedFiles` 与 `commands` 做 0ms 确定性禁令扫描，排除 `git status/diff/log/show` 与聊天文本。
    - `evaluator.ts`：0ms 确定性证据强度门禁 + 四态状态机（只按条款引用的最新命令结果判成败，避免 `rg` exit=1 误杀；辅助文档 `too_large/outside_project` 不阻断已满足的必需条款）。
    - `adapters.ts`：定义 `scheduled-tasks`、`terminal/tasks`、`terminal/code-review` 的二期接入边界。
  - 修改 `backend/src/task-supervision/{goals.ts,classifier.ts,assessment.ts,context.ts,reply-processing.ts,verdict.ts,service.ts,store.ts,diagnostics.ts,controls.ts,synchronization.ts}`：
    - 契约生成复用原 `generateGoal` 单次调用，分类复用原 `classifier.run` 单次调用，**零新增串行模型调用**；
    - 废除三项 `scores` 与 `0.70/0.20` 软阈值；
    - `store.ts` 原子 `ALTER TABLE` 新增可空 `contract`、`verdict` 列，兼容读取历史 v1 档案。
  - 新建 `scripts/verify/task-contract/verify-verdict-engine.mts`（注册 `pnpm task-contract:verify`）：无外部 LLM 依赖，确定性校验全部状态机分支、防误杀规则、违约检测与 SQLite 迁移回滚。
- **Gate 1 验收红线（必须全部通过才进入 Phase 2）**：

  ```bash
  pnpm --filter @runweave/shared typecheck
  pnpm --filter @runweave/backend typecheck && pnpm --filter @runweave/backend lint
  pnpm architecture:check
  pnpm task-contract:verify
  rw eval run --suite task-supervision --mode replay --concurrency 3 --skip-judge --baseline <BeforeRunId>
  rw eval run --suite task-supervision --mode quick --concurrency 3 --target stable --baseline <BeforeRunId>
  ```

  - 实测核对：`After vs Before` 报告中 A/B/C 组显著提升（达到第 3.1 节红线）、D 组与旧题 0 回归、Veto = 0、延迟 p50 不劣化。**未达标则不进入 Phase 2，直接按逐题 diff 调优或止损。**

---

### Phase 2：Gate 1 实证有效后，升级轻量只读跨端展示与 `quick-input` 临时终端

**目标**：最小改动同步 Web、iOS 与 `quick-input` 临时终端，让用户直接看见四态、证据与违约原因，**不做 0 使用率的复杂编辑表单**。

- **改动范围**：
  - `backend/src/scheduled-tasks/providers/{quick-input-verdict.ts,quick-input-terminal-loop.ts}`：拉取会话显式传 `includeActions: true`，消费四态 `TaskVerdict`（仅 `succeeded` 自动关闭临时终端，其余保留精确四态与澄清/阻塞原因）。
  - `frontend/src/components/terminal/task-supervision/{status.ts,status-strip.tsx,panel.tsx,assessment.tsx,decision-details.tsx,history.tsx,goal-panel.tsx}`：
    - 升级状态条与详情为统一四态标签（成功 / 部分完成 / 需要澄清 / 未完成）+ Loop 动作；
    - 在判定详情展示逐条验收标准的证据强度、降级标记（`仅口头汇报`）、客观命令/文件证据与违约告警；
    - 契约卡片只读展示 7 要素摘要，**编辑弹窗保持现有 3 框极简交互**（提交后后端自动同步更新 `TaskContract`），避免无价值 UI 复杂度。
  - `packages/app-ios/Sources/RunweaveIOS/Contracts/{TaskSupervision.swift,SupervisionGoal.swift}` 及 `Features/Terminal/TaskSupervision/*.swift`：对称升级四态解码与只读展示，旧档安全只读兼容。
- **验证方式**：
  - `pnpm --filter @runweave/frontend typecheck && pnpm --filter @runweave/frontend lint`
  - `packages/app-ios`：`node scripts/ios.mjs build --simulator <共享池UDID>`
  - 按 [task-contract-verdict.testplan.yaml](../testing/terminal/task-contract-verdict.testplan.yaml) 对 Web（`$toolkit:playwright-cli`）与 iOS（`$toolkit:agent-device`）取证。

---

### Phase 3：评测先行推广至体量最大的 `scheduled-tasks` / `quick-input headless`（703 次运行）

**目标**：解决本机 703 次定时/快捷运行 **0% 客观证据留存**的真实大头，同样严格遵循 **先建评测 → 跑 Before → 再改代码 → 跑 After**。

- **步骤**：
  1. 基于 Phase 0 产出的 `scheduled-tasks.sqlite` 统计与样本，在 `rw eval` 新增 `scheduled-tasks` / `quick-input headless` 回放基准集，跑出 Before 基线；
  2. 通过 `backend/src/task-contract/adapters.ts` 接入客观 `ConversationTurnActions` 核对与结构化产物采集，替换纯 Agent 自报 JSON 信任；
  3. 跑 `--baseline` 对比证明假完成拦截率与结构化证据覆盖率提升后再全量上线。

---

## 5. 明确砍掉 / 延后的低 ROI 事项（基于真实数据）

| 原初版想法                                                 | 砍掉/延后的真实数据依据                                                                                               |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Web / iOS 7 字段结构化契约手动编辑表单                     | 本机 `supervision.sqlite` 共 722 次目标版本，人工编辑 = **0 次（0%）**；保留现有 3 框极简编辑 + 7 要素只读展示即可    |
| 首期把 `CodeReviewReport` 做成强 `external_check` 完成门槛 | 本机 85 份已存 Review 报告中，`(coverageComplete=true, hasFindings=false)` 仅 **1 份（1.2%）**；首期仅保留接口扩展位  |
| 首期改造 `terminal/tasks` 子任务主流程                     | 本机 `deliverToSource` 仅 2 条、`verifyCommands` 仅用 1 次，优先攻体量 1,041 + 703 的主战场                           |
| 保留新旧两套分类器并行维护                                 | `ambiguous_scores` 0 触发；待 Gate 1 评测全面胜出后直接用四态确定性门禁替代旧三分类运行分支（仅保留历史旧档只读查看） |

---

## 6. 配套验收测试计划

- 验收合同：[task-contract-verdict.testplan.yaml](../testing/terminal/task-contract-verdict.testplan.yaml)（`TCV-001` ～ `TCV-016`，覆盖 Phase 0 Before/After 评测对照、A/B/C/D 四类核心场景、AGY/Codex 跨轮聚合与 `rg` 非零命令防误杀、SQLite 迁移重启、Quick-Input 宁留勿删与 Web/iOS 只读展示）。
- 格式校验：`pnpm testplan:validate docs/testing/terminal/task-contract-verdict.testplan.yaml` 与 `pnpm docs:check` 均须通过。
