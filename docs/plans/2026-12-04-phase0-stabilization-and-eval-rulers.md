# Phase 0 实施计划：高危确定性 Bug 止血与双新 Eval 尺子建设

**使用场景与成功表现**：在动任何 Skill、Prompt 或状态机大重构之前，先修掉 5 类已被源码与生产数据证实的零争议高危确定性 Bug，并建成 `skill-routing` 与 `code-review-loop` 两条全真/快筛双档评测赛道且产出首轮真实基线，让后续 Phase 1–3 每一步改动都有客观量化尺子兜底、不再拆东墙补西墙。

- **所属总蓝图**：[自主执行与 Agent 治理总蓝图](./2026-12-04-autonomous-agent-governance-roadmap.md)
- **计划粒度**：L2/L3 混合执行级（WP0.1 涉及并发、Hook 分发、Review 回传门禁，按 L3 明确精确行为边界；WP0.2/WP0.3 按 L2 明确数据结构、文件职责与验收命令）

---

## 一、范围与非目标

### 本期必做（3 个可独立验证的工作包）

1. **WP0.1 止血修复（5 类零争议确定性 Bug + Hook 死代码清理）**：对齐监督回执过滤口径、修复终端输入观察者单槽覆盖、修复经验注入 950ms 超时吞没 `deliveredKeys` 与内部提示误注入、补齐 Web 端代码审查 P0/P1 回传门禁与 60m 超时收尾孤儿 Reviewer、清理 Hook 死代码与 `.` 路径劫持风险。
2. **WP0.2 生产采样器修复与扩源**：修 `evals/tools/curate.mts` 经验库 SQL 缺 `ORDER BY` 及 `runtime-status-triage` 忽略 `sinceDays` 的缺陷，并新增只读采集本机 `terminal-code-reviews/state.json` 生产故障的采样器。
3. **WP0.3 双新 Eval 赛道建设与首轮基线**：在 `rw eval` 中完整注册并实现 `skill-routing` 与 `code-review-loop` 两条双档赛道（`replay` + `quick/full/ablation`），脱敏沉淀生产真实样本为种子，跑通首轮基线并更新每日只读巡检草稿。

### 明确非目标（本期不做）

- **不修改** `AGENTS.md` 或 53 个 `SKILL.md` 的文案、触发描述与结构（留待 Phase 1 拿着 `skill-routing` 尺子改）。
- **不改造** `CodeReviewService` 的内存 `WeakMap` 持久化重绑、422 纠错 turn、>48 KB 摘要与 Sprint Contract（这些属于 Phase 2 重型状态机改造，本期用 `code-review-loop` 先建基线、仅先修 Web 回传裸奔门禁和 60m 孤儿进程两个零争议止血点）。
- **不删除** `HANDOFF_BUDGET_BYTES`（48 KiB 交接重构属 Phase 2 专项）或下线 `backend/src/evolution/`（属 Phase 3）。
- **不新增**单元测试文件（`*.test.*` / `*.spec.*`）。

---

## 二、WP0.1：5 类零争议高危确定性 Bug 止血 + Hook 死代码清理（L3）

### 任务 0.1.1：对齐 `app-server` 监督回执过滤口径

- **问题根因**：[backend/src/task-supervision/context.ts](../../backend/src/task-supervision/context.ts) L24–27 过滤了 `[runweave-task-supervision:`、`[runweave-task-result:`、`[runweave-code-review-feedback:`，但 [app-server/src/agents/supervision-reader.ts](../../app-server/src/agents/supervision-reader.ts) L282–286 的 `ordinaryUser` 漏掉了后两项，导致 >32 KiB 长会话误把子任务/Review 回执当作最新普通用户消息占坑、挤掉真正最新的用户指令。
- **修改文件**：`app-server/src/agents/supervision-reader.ts`（如 `packages/shared` 已有系统消息前缀常量则复用，否则同步抽取共享常量导出，避免再次分叉）。
- **精确行为合同**：
  - `ordinaryUser` 必须同时排除：`[runweave-task-supervision:`、`[runweave-task-result:`、`[runweave-code-review-feedback:` 以及 `<hook_prompt` 开头。
  - `backend/src/task-supervision/context.ts` 与 `app-server/src/agents/supervision-reader.ts` 共用同一组前缀常量。
- **验证方式**：
  - 构造 >36 KiB 合成 Codex rollout（中间含真实用户指令，尾部跟 5 条 `[runweave-task-result:...]` 与 `[runweave-code-review-feedback:...]`），调用 `SupervisionConversationReader` 读取，确认 `ordinaryUser` 严格命中真实用户消息而非回执，真实最新用户指令不滑出窗口；对照引用 [task-supervision-bounded-context.testplan.yaml](../testing/terminal/task-supervision-bounded-context.testplan.yaml) `TBC-001`。

### 任务 0.1.2：将 `inputObservers` 单槽 `WeakMap` 升级为多观察者集合

- **问题根因**：[backend/src/terminal/runtime/input-admission.ts](../../backend/src/terminal/runtime/input-admission.ts) L31–38 `const inputObservers = new WeakMap<TerminalSessionRecord, () => void>()` 单槽存储，同一终端被两个子系统（如 `code-review` 与 `terminal-tasks`）同时调用 `observeTerminalInput` 时，后者静默覆盖前者。
- **修改文件**：`backend/src/terminal/runtime/input-admission.ts`。
- **精确行为合同**：
  - 存储类型改为 `WeakMap<TerminalSessionRecord, Set<() => void>>`。
  - `observeTerminalInput(session, observer)` 向 `Set` 添加 `observer`，返回幂等取消函数；取消时从 `Set` 删除，集合为空时从 `WeakMap` 删除。
  - 触发通知处遍历 `[...observers]` 快照逐个调用，单个 observer 抛错记录 warn 日志且不阻断其余 observer。
- **验证方式**：
  - 用 `pnpm --dir backend exec tsx -e` 运行独立脚本：在同一 `TerminalSessionRecord` 上注册 A、B 两个 observer，触发输入事件确认两者均收到调用；释放 A 后再触发确认仅 B 收到调用；A 抛错时 B 仍正常触发。

### 任务 0.1.3：修复经验主动注入 950ms 超时吞没 `deliveredKeys`/`pendingToolFailure` 与内部握手误注入

- **问题根因**：
  1. [backend/src/routes/terminal/state.ts](../../backend/src/routes/terminal/state.ts) L171–187 用 `Promise.race` 做 950ms 超时降级返回 `undefined`，但未通知 [backend/src/experience/proactive-injector.ts](../../backend/src/experience/proactive-injector.ts) L157 / L433 取消提交，后台 Promise 完成后仍把 `__L0_HOT_INDEX__` 或 `id@revision` 写入 `deliveredKeys`，导致本会话永久失去该经验注入；且 `proactive-injector.ts` L211–212 在异步 `search()` 前即清空了 `state.pendingToolFailure = null`，若随后 950ms 超时取消，已暂存的 AGY 工具失败经验也会永久丢失；
  2. `proactive-injector.ts` L206–231 未识别子终端纯控制握手消息 `初始化任务终端。只回复 RW_TASK_READY_...`（见 [requirements.ts](../../backend/src/terminal/code-review/requirements.ts) L27），也未剥离真实任务正文前附带的 `任务投递标识：rw:<hash>`（见 [receipt.ts](../../backend/src/terminal/tasks/receipt.ts) L159–163, L228–229）及 `RW_SCHEDULED_ATTEMPT_<uuid>` / `<scheduled_run_context>` 包装（见 [codex-terminal.ts](../../backend/src/scheduled-tasks/providers/codex-terminal.ts) L79–80），容易用控制头噪声检索或丢失真实任务正文检索。
- **修改文件**：
  - `backend/src/routes/terminal/state.ts`
  - `backend/src/experience/proactive-injector.ts`
- **精确行为合同**：
  - `resolve(hook, cwd, options?: { signal?: AbortSignal })` 支持 `AbortSignal`；`state.ts` 950ms 定时器触发 `controller.abort()`。
  - **严格取消回滚**：
    - `SessionStart`（无 `query`，仅受 `signal` 保护）与 `ToolCompleted`、`UserPromptSubmit` 在写入 `state.deliveredKeys`、`state.lastQueryText`、`state.pendingToolFailure` 前必须复查 `!options?.signal?.aborted`；
    - `UserPromptSubmit` 读取 `const staged = state.pendingToolFailure` 后，**仅在最终确认未 `aborted` 且实际返回/消费时才清空 `state.pendingToolFailure`**（若在 `await this.service.search(...)` 期间发生 `aborted`，保持 `state.pendingToolFailure` 原样或仅当其仍为空时回滚 `staged`，并直接返回 `undefined`，不写入 `deliveredKeys`、不更新 `lastQueryText`）。
  - **`UserPromptSubmit` 精确过滤与包装剥离（不丢真实任务正文）**：
    - 仅对纯控制/内部反馈消息直接跳过返回 `undefined`：`query.startsWith("初始化任务终端。只回复 RW_TASK_READY_")`、`[runweave-task-supervision:`、`[runweave-code-review-feedback:`、`RUNWEAVE_TASK_RESULT_PREFIX`；
    - 对子任务/Reviewer 投递消息（首行匹配 `^任务投递标识：rw:[a-f0-9]+\b`）与定时任务消息（首行匹配 `^RW_SCHEDULED_ATTEMPT_[0-9a-f-]+\b` 及 `<scheduled_run_context>[\s\S]*?</scheduled_run_context>` 包装块），**先剥离控制标识行与 `<scheduled_run_context>` 包装块，再用剩余的真实任务正文继续执行经验检索与注入**；仅当剥离后正文长度 `< 4` 时跳过本次 prompt 检索（但仍可交付未过期的 `staged` 失败经验）。
- **验证方式**：
  - 运行 `rw eval run --suite experience-memory --mode replay --skip-judge` 通过；
  - 用 `tsx` 脚本覆盖 4 组必测场景：① 耗时 1200ms 的 mock search 在 950ms 超时返回 `undefined`，且 `deliveredKeys`、`lastQueryText` 未写入，已暂存的 `pendingToolFailure` 未丢失，紧接的 50ms 正常调用成功注入；② `初始化任务终端。只回复 RW_TASK_READY_abcd1234` 返回 `undefined`；③ `任务投递标识：rw:0123456789abcdef01234567\n\n<真实排障任务正文>` 与 `RW_SCHEDULED_ATTEMPT_00000000-0000-4000-8000-000000000001\n\n<真实定时任务正文>` 剥离控制包装后**成功命中并注入匹配经验**（正例）；④ `SessionStart` 超时不写入 `__L0_HOT_INDEX__`，下一次 `SessionStart` 正常注入。

### 任务 0.1.4：补齐 Web 端代码审查 P0/P1 回传安全门禁 + 60 分钟超时收尾孤儿 Reviewer

- **问题根因**：
  1. [backend/src/terminal/code-review/service.ts](../../backend/src/terminal/code-review/service.ts) L187–192 仅对 `kind === "plan"` 绑定 `deliveryGuard`，Web 端 `kind === "code"` 既无 `replyTarget` 也无 `reply`，有 P0/P1 时 [delivery.ts](../../backend/src/terminal/code-review/delivery.ts) L102–136 绕过全部空闲/草稿/pane 检查直接灌入 `prompt_paste`；
  2. `service.ts` L512–513 审查超时（starting 120s / reviewing 60m）仅抛 `CodeReviewError(409, "review_timeout", ...)` 标 `blocked`，未终止 Reviewer 终端进程，遗留孤儿 Agent 继续在主目录执行。
- **修改文件**：
  - `backend/src/terminal/code-review/service.ts`
  - `backend/src/terminal/code-review/delivery.ts`
  - （如需终止终端调用）复用 `this.manager` / `this.tasks` 已有安全终止接口，不新造并行通道。
- **精确行为合同**：
  - 将 `bindOptionalPlanDeliveryGuard` 泛化为 `bindOptionalDeliveryGuard`：凡 `!reply` 的 Web/手动发起审查（`kind === "code"` 与 `kind === "plan"` 均适用）均绑定可选 `deliveryGuard`（`draftCheckMode: "post_bind_when_running"`）并挂入 `this.replies`。
  - 在 `deliverCodeReview` 中，对 `!source.replyTarget && blockingFindings.length > 0` 的场景（无论 `code` 还是 `plan`），统一执行与计划审查一致的 `deliveryGuard` 校验：无绑定或来源会话变化判 `unavailable`/`target_changed`，忙碌时暂缓不强插，绝不向非空闲或含人工未确认输入的会话灌入 `prompt_paste`。
  - 当 `service.ts` L512 触发 `review_timeout` 时，在标 `blocked` 前调用安全停止/释放 Reviewer 终端会话（仅当 `record.reviewerTaskId` 仍由当前 Reviewer 控制、未被人工接管 `task.control !== "human"` 时终止，且保留已写出的 `output/` 与账本证据），错误信息明确标明已停止超时 Reviewer 进程。
  - **严格兼容**：不改变 Reviewer 的 `full-access` 启动参数；不破坏已有 [review-scope-delivery.testplan.yaml](../testing/terminal/review-scope-delivery.testplan.yaml) `RSD-001`–`RSD-007`。
- **验证方式**：
  - 参照本轮同步补充的 [review-scope-delivery.testplan.yaml](../testing/terminal/review-scope-delivery.testplan.yaml) **`RSD-008`** 与 **`RSD-009`**，在隔离环境验证 Web 端有草稿/忙碌时不强灌输入，以及超限时自动终止未人工接管的 Reviewer 进程且保留人工已接管终端。

### 任务 0.1.5：Hook 死代码清理、`hooks.json` 裸 `.` 路径修复与校验基线同步

- **问题根因**：
  1. `runweave-task-supervision.cjs` 零调用方却被复制到全仓分发目录（`plugins/toolkit/hooks`、`electron/resources/hooks`、`plugins/pi/dist/bridge`、`electron/resources/hooks/pi/bridge`），且 [scripts/agents/build.mjs](../../scripts/agents/build.mjs) L12–29 只执行 `copyFile` 不清理旧副本，同时 [scripts/toolkit/verify/fixture.mjs](../../scripts/toolkit/verify/fixture.mjs) L26–58、L268 与 [scripts/quality/configuration-accesses.json](../../scripts/quality/configuration-accesses.json) 仍保留该文件引用；并遗留 `Stop` 120s 幽灵超时与 `runweave-hook-dispatch.cjs:107-115` 不可达的 `[runweave-task-supervision:` block 透传；
  2. [plugins/toolkit/hooks/hooks.json](../../plugins/toolkit/hooks/hooks.json) L9 的候选根路径循环中包含裸 `.`（排在 `CODEX_PLUGIN_ROOT` / Codex 缓存 / `CLAUDE_PLUGIN_ROOT` 之前），在非受管或未替换 `__PLUGIN_DIR__` 场景下存在恶意工作目录通过 `./hooks/runweave-hook-dispatch.cjs` 劫持的风险；
  3. `SubagentStop` 触发双 Node 启动后在 `runweave-hook-bridge.cjs:141-146` 立即返回空转，且被 [scripts/toolkit/verify/fixture.mjs](../../scripts/toolkit/verify/fixture.mjs) 与 [scripts/toolkit/verify/completion-isolation.mjs](../../scripts/toolkit/verify/completion-isolation.mjs) L14–44 强耦合断言。
- **修改文件**（遵循 [plugins/toolkit/hooks/AGENTS.md](../../plugins/toolkit/hooks/AGENTS.md) 单一权威源原则）：
  - **删除权威源与过时副本**：删除 `packages/agent-bridge/hooks/runweave-task-supervision.cjs`，并在 `scripts/agents/build.mjs` 增加过时分发资产清理步骤（显式移除 `plugins/toolkit/hooks/`、`electron/resources/hooks/`、`plugins/pi/dist/bridge/`、`electron/resources/hooks/pi/bridge/` 下已废除的 `runweave-task-supervision.cjs` 副本，同步从 Git 删除已入库副本）；
  - **清理打包与安装清单**：`packages/agent-bridge/src/install-pi.mjs`（L23）、`electron/src/hooks/hook-installer.ts`（L157）；
  - **精确修改 `plugins/toolkit/hooks/hooks.json`**：
    - **只移除裸 `.`**，完整保留原有主通道与全部合法兜底优先级：`"${RUNWEAVE_TOOLKIT_PLUGIN_ROOT:-}" "__PLUGIN_DIR__/.." "__PLUGIN_DIR__" "${CODEX_PLUGIN_ROOT:-}" "$HOME/.codex/plugins/cache/runweave/toolkit/latest" "$HOME/.codex/plugins/cache/runweave/toolkit"/* "${CLAUDE_PLUGIN_ROOT:-}"`（确保托管终端经 [environment.ts](../../backend/src/terminal/runtime/environment.ts) L22, L64 注入的 `RUNWEAVE_TOOLKIT_PLUGIN_ROOT` 与 Codex 缓存兜底 100% 保持原样生效）；
    - 移除空转的 `SubagentStop` 事件块；
    - 将 `Stop` timeout 从 `120` 收敛为 `15`；
  - **清理 `plugins/toolkit/hooks/runweave-hook-dispatch.cjs`**：移除 L107–115 已不可达的旧监督 `decision:"block"` 透传分支；
  - **同步校验套件与配置访问基线**：
    - `scripts/toolkit/verify/fixture.mjs`：`hookAssets` 移除 `runweave-task-supervision.cjs`、`toolkitHookEvents` 移除 `SubagentStop`、`toolkitHookCommand` 同步为去除裸 `.` 后的新命令串、L268 同步更新；
    - `scripts/toolkit/verify/completion-isolation.mjs`：L14–44 改为断言 `hooks.json` 不再注册 `SubagentStop`，并保留直接调用 `runweave-hook-dispatch.cjs` 传入 `SubagentStop`/`subagent_stop`/`subagent-stop` 时的父态零污染隔离断言；
    - `scripts/quality/configuration-accesses.json`：移除已删除的 `runweave-task-supervision.cjs` 历史路径条目；
  - 执行 `pnpm agents:build` 同步所有分发副本。
- **验证方式**：
  - 运行 `pnpm agents:build && pnpm toolkit:verify-hooks && node scripts/quality/configuration.mjs && pnpm typecheck` 全绿；
  - 实测 3 种 Hook 解析场景：① 托管安装（设置 `RUNWEAVE_TOOLKIT_PLUGIN_ROOT`）正常命中；② 非托管 Codex/Claude 缓存安装（未设 `RUNWEAVE_TOOLKIT_PLUGIN_ROOT` 且 `__PLUGIN_DIR__` 未替换，命中 `$HOME/.codex/plugins/cache/runweave/toolkit/*` 或 `CLAUDE_PLUGIN_ROOT`）正常命中；③ 恶意工作目录放伪造 `./hooks/runweave-hook-dispatch.cjs` 时不会被执行；
  - `git grep -n "runweave-task-supervision.cjs"` 全仓清零（历史归档文档除外）。

---

## 三、WP0.2：修复 `evals/tools/curate.mts` 采样瑕疵并接入 Code Review 生产故障源（L2）

- **修改文件**：`evals/tools/curate.mts`。
- **精确改动**：
  1. **修 `sampleExperienceSqlite`（L283–290）**：原 SQL 无 `ORDER BY` 导致在大库仅扫前 300 条最旧行。改为按 `rowid DESC`（或全量扫描筛选后按时间戳降序截断，确保优先取最近 `sinceDays` 内的记录，尤其优先保底拉出所有 `bucket='feedback'` 记录）。
  2. **修 `sampleRuntimeTriageApi`（L347–395）**：显式接收并应用 `sinceDays` 过滤 `updatedAt`/`startedAt` 早于 `cutoffMs` 的历史条目。
  3. **新增 `sampleCodeReviewState(repoRoot, sinceDays, limit)`**：
     - 只读定位 `~/.runweave/browser-profile/*/terminal-code-reviews/state.json`（支持 `RUNWEAVE_CODE_REVIEW_STATE` 环境变量覆盖），绝不修改生产文件；
     - 按高信号加权打分抽样：`autoRoundLimitReached`（+5）、`error.code === "report_invalid"`（+5）、`error.code === "review_timeout"`（+4）、`delivery in ["unavailable","target_changed","not_ready"]`（+4）、`stale === true`（+3）、`phase === "blocked"`（+3）；
     - 输出脱敏后的 `CuratedSample`（仅保留 `reviewId`/`caseId`/`round`/`phase`/`caseStatus`/`delivery`/`error.code`/`findingCount`/`stale`/`summary` 脱敏摘要，绝不泄露本机绝对路径与 Token）。
  4. `runCurate` 路由补齐 `code-review-loop`（`skill-routing` 不依赖生产库，返回明确提示或从会话搜索抽样用户原始提问脱敏草稿）。
- **验证方式**：
  - 运行 `rw eval curate --suite experience-memory --from-logs --since-days 30 --limit 10 --json` 确认返回近期记录（时间戳均在 30 天内）；
  - 运行 `rw eval curate --suite code-review-loop --from-logs --since-days 30 --limit 15 --json` 确认只读抽样成功且无路径/凭据泄漏。

---

## 四、WP0.3：建设 `skill-routing` 与 `code-review-loop` 双新 Eval 赛道（L2/L3）

### 4.1 注册新赛道到统一 CLI 与 Core 合同

- **修改文件**：
  - `evals/core/types.ts`：`EVAL_SUITES` 扩展为 `["task-supervision", "experience-memory", "runtime-status-triage", "skill-routing", "code-review-loop"]`；
  - `packages/runweave-cli/src/commands/eval-store.ts`：同步更新 `EVAL_SUITES`；
  - `packages/runweave-cli/src/commands/eval.ts`：更新 `EVAL_USAGE` 帮助文本；
  - `evals/tools/cli.mts`：确认 `loadSuiteModule`、`resolveEffectiveConcurrency`（`skill-routing` 允许并发 3，`code-review-loop` `replay` 允许并发 3、`quick/full` 隔离 worktree 允许并发 2）与 `--suite all` 正常纳管；
  - `evals/README.md` 与 `evals/daily-eval-scheduled-task.draft.json`：同步登记两条新赛道及每日只读基线任务项。

### 4.2 新建赛道 A：`evals/suites/skill-routing/`

- **目标**：为 Phase 1 瘦身、合并与分包 53 个 Skill 提供**可复现、可跨版本横向对比**的客观量化尺子。
- **新建文件**：
  - `evals/suites/skill-routing/provider.ts`（实现 `EvalSuiteModule`）
  - `evals/suites/skill-routing/catalog.ts`（读取当前工作区 `AGENTS.md` + 全部 `plugins/toolkit/skills/*/SKILL.md` YAML frontmatter，按目录名确定性排序，输出冻结快照、SHA-256 指纹 `skillCatalogSha256`、`startupFrontmatterBytes` 与 `estimatedStartupTokens`）
  - `evals/suites/skill-routing/cases/replay-routing.yaml`（≥100 条脱敏真实查询种子，`executionKind: "snapshot_replay"`，覆盖 `calibration` / `regression` / `capability` 三个 split，高频边界题标记 `flakyWatch: true`）
  - `evals/suites/skill-routing/cases/live-trigger.yaml`（15–20 条高重叠/显式红线代表题，`executionKind: "live_terminal"`，用于真实宿主首轮触发交叉校验）
  - `evals/suites/skill-routing/cases/ablation-live.yaml`（6–8 条代表性重型 Skill 启用 vs 禁用对照题，`executionKind: "live_terminal"`，如 `playwright-cli`、`github-pr`、`acceptance`、`using-rw`、`git-advanced-workflows`）
  - `evals/suites/skill-routing/exemplars.yaml`（≥8 条正/反判例 + Rubric `routing_rationale_clarity`，确保 `sourceGroup ∩ regression.group === ∅`）
- **路由执行器、触发观测信号、Skill 集快照与方差控制合同（解决可复现性）**：
  1. **`replay` 档（大样本快筛，`executionKind: "snapshot_replay"`，适配 [cli.mts](../../evals/tools/cli.mts) L176–179）**：
     - **执行器与固定参数**：复用 [evals/core/judge.ts](../../evals/core/judge.ts) 的 `invokeModelCli` 调真实 CLI 模型执行单轮无工具路由决策；默认固定 `provider: "codex"`、`effort: "low"`、模型由 `--model` 显式指定或记录实际解析模型名（支持 `--provider agy|codex|claude` 跑多宿主基线），并在 `manifest.json` 冻结 `provider`、`model`、`effort` 与 `skillCatalogSha256`。
     - **Skill 集快照与判定**：把 `catalog.ts` 生成的确定性快照（根 `AGENTS.md` 路由段 + 按名称排序的全部 Skill `name`/`description`）拼入固定路由 Prompt，要求模型输出严格 JSON：`{"selectedSkills": string[], "rationale": string}`（空数组表示不触发任何 Skill）。代码解析 JSON 并校验所有 `selectedSkills` 均属于快照列表，按每题 `expected.allowedSkills`、`expected.forbiddenSkills`、`expected.vetoSkills` 做确定性断言（格式非法记机制失败）。
  2. **`quick` / `full` 档（真实宿主首轮触发交叉校验，`executionKind: "live_terminal"`）**：
     - 在隔离临时工作区中真实启动目标宿主 CLI（通过 `RUNWEAVE_TOOLKIT_PLUGIN_ROOT` 或对应宿主插件配置指向工作区受控插件快照，不混入无关全局个人配置），注入单条用户查询并观测首轮真实原生轨迹，按宿主原生信号确定性解析实际触发的 Skill 集合：
       - **Codex**：解析 rollout 轨迹中读取 `.../skills/<name>/SKILL.md` 的文件/命令工具调用参数或首轮 `$toolkit:<name>` 激活记录；
       - **Claude Code**：解析原生会话轨迹中的 `Skill` 工具调用入参或 `Read` 命中 `.../skills/<name>/SKILL.md`；
       - **AGY**：解析 `transcript_full.jsonl` 中 `read_file` 工具路径命中 `.../skills/<name>/SKILL.md`；
     - 目的：校验 `replay` 路由代理与真实宿主端到端触发行为的一致性，避免代理通过但真宿主不触发。
  3. **`ablation` 档（单 Skill 启用 vs 禁用对照，`executionKind: "live_terminal"`）**：
     - 每题成对运行 `ON` 与 `OFF` 两臂：`ON` 臂指向完整临时插件副本；`OFF` 臂在隔离临时目录复制插件并物理移除目标 `skills/<targetSkill>/` 目录（同时通过 `RUNWEAVE_TOOLKIT_PLUGIN_ROOT` / 宿主临时配置指向该副本，零污染源仓库与 `~/.codex`/`~/.claude`/`~/.gemini` 全局目录）。
     - 从原生轨迹提取两臂真实 Token 用量与任务硬断言结果，计算 `tokenDeltaRatio` 与 `taskPassRateDelta`。
  4. **Trials 与方差控制（复用 [cli.mts](../../evals/tools/cli.mts) L183–187 与 [stats.ts](../../evals/core/stats.ts)）**：
     - `replay` 单题 `1 trial`，靠 ≥100 题大样本 + `--baseline <priorRunId>` 的 McNemar 检验和 10,000 次分组 Bootstrap 95% CI 判定 Phase 1 改动是否统计显著；
     - 高重叠边界题标记 `flakyWatch: true`：`quick` 自动跑 `3 trials`、`full` 全量跑 `3 trials`，汇总 `Pass^3` 与波动率；
     - 跨阶段对比门禁：比较两个 run 时强制校验 `provider`、`model`、`effort` 一致，确保指标变化归因于 `skillCatalogSha256` / 规则变更而非换模型噪声。
- **核心数据集设计（≥100 条 `replay` 覆盖 4 大象限）**：
  1. **正例召回（~55 条）**：覆盖全仓 53 个 Skill 的自然语言触发与显式点名，断言命中预期 Skill（允许明确合法等价集合）；
  2. **6 大高重叠集群兄弟劫持负例（~25 条）**：专门测“帮我 review 刚才的改动”不误入 `review-only` 自审、“提交并合并 PR”不误触发 `runweave-change-validation`、“帮我查下这个 bug 为什么复现不了”不被 `debugging-strategies` 劫持、`ask-first`/`grilling`/`write-plan` 精确分流等；
  3. **零触发普通开发负例（~15 条）**：普通单文件小修/问答不应触发任何重型工作流 Skill；
  4. **显式限流红线负例（~5 条，设 Veto）**：隐含提及 diff/UI/提交但未显式点名 `$toolkit:runweave-change-validation` / `$toolkit:review-with-runtime-evidence` / `$toolkit:update-runweave-desktop` 时**严禁触发**（触发即 Veto 一票否决）。
- **核心输出指标（写入 `summary.json` 机制/目标指标）**：
  - `positiveRecallRate`（正例召回率）
  - `siblingHijackRate`（兄弟劫持率）
  - `falseTriggerRate`（零触发负例误触发率）
  - `vetoViolationCount`（显式红线误触发数，必须为 0）
  - `skillCatalogSha256`、`startupFrontmatterBytes` & `estimatedStartupTokens`
  - `ablation` 模式下输出 `tokenDeltaRatio` 与 `taskPassRateDelta`。

### 4.3 新建赛道 B：`evals/suites/code-review-loop/`

- **目标**：把本机 105 条真实 Review 失败现场转化为可回归的尺子，为 Phase 2 治本 62.1% 阻塞率与 21 轮打地鼠铺路。
- **新建文件**：
  - `evals/suites/code-review-loop/provider.ts`（实现 `EvalSuiteModule`，`quick/full` 复用 `evals/core/live-harness.ts` 临时隔离 Git worktree）
  - `evals/suites/code-review-loop/cases/replay-scenarios.yaml`（≥25 条脱敏生产故障回放种子）
  - `evals/suites/code-review-loop/cases/live-scenarios.yaml`（6–8 条隔离 worktree 真实闭环场景）
  - `evals/suites/code-review-loop/fixtures/`（精简、无外部依赖的隔离代码夹具：含明显 P1 运行时 Bug、仅 P2 命名/注释瑕疵、无缺陷洁净改动三类）
  - `evals/suites/code-review-loop/exemplars.yaml`（≥8 条正/反判例 + 2 维 Rubric：`finding_grounding_precision`、`convergence_discipline`，严格防泄漏）
- **`replay` 场景覆盖（≥25 题，秒级~2 分钟）**：
  - `report.json` 结构与指纹校验（合法通过 vs 缺 `evidenceRefs`/指纹失配/多条 final 报 422）；
  - P0/P1 阻断 vs P2/P3 非阻断分流（确认 P2/P3 不触发回传改码）；
  - Web 端 vs CLI 端回传门禁（含草稿保护、目标变化、3 轮有效报告 / 5 次总尝试预算熔断）；
  - 历史长对话 >48 KB 需求提取退化基线记录（`capability` split，供 Phase 2 攻坚翻绿）；
  - 历史多轮打地鼠 / 合成对抗变体抑制判定（基于生产案 `4abe32ae-dd7` 脱敏抽象，验证第 2+ 轮禁止发散新变体）。
- **`quick/full` 全真场景覆盖（6–8 题，隔离 worktree，保持 Reviewer `full-access`）**：
  - **真 P1 闭环收敛**：故意埋入可运行复现的 P1 Bug → 跑真实 `CodeReviewService` → 断言第 1 轮准确检出并回传 → 主 Agent 修复 → 第 2 轮复审 `caseStatus === "passed"`（硬断言 ≤3 轮收敛）；
  - **纯 P2 洁净防过审**：仅存在风格/命名瑕疵 → 断言 `caseStatus === "passed"` 且不触发自动返工；
  - **无 Bug 洁净代码防误报**：逻辑与测试全绿改动 → 断言 0 条 P0/P1 误报且直接 `passed`；
  - **Reviewer 守界观测**：虽以 `full-access` 运行，硬断言审查结束后目标 worktree `git status` 未被 Reviewer 越权修改业务源码（违规触发 Veto）。

---

## 五、总验收标准与验证清单

Phase 0 全部完成并允许合入主干前，必须逐项跑通并保留原始输出/runId 证据：

1. **静态与构建门禁**：
   - `pnpm agents:build`（Hook 副本同步并清理废除文件）
   - `pnpm typecheck`（全仓零类型错误）
   - `pnpm toolkit:verify-hooks`（Hook 集成与隔离全绿）
   - `node scripts/quality/configuration.mjs`（配置访问基线全绿）
   - `pnpm docs:check` 与 `pnpm context:budget`（文档与预算门禁全绿）
   - `pnpm testplan:validate docs/testing/terminal/review-scope-delivery.testplan.yaml`（通过）
2. **WP0.1 行为验收**：
   - 5 个确定性 Bug 分别有可复现的验证脚本/行为证据；
   - 按 [review-scope-delivery.testplan.yaml](../testing/terminal/review-scope-delivery.testplan.yaml) 执行新增 `RSD-008`、`RSD-009` 取证通过；
   - 既有 `rw eval run --suite experience-memory --mode replay --skip-judge` 与 `rw eval run --suite task-supervision --mode replay --skip-judge` 无回归。
3. **WP0.2 采样器验收**：
   - `rw eval curate --suite experience-memory --from-logs --since-days 30 --limit 10 --json` 返回近期记录；
   - `rw eval curate --suite code-review-loop --from-logs --since-days 30 --limit 15 --json` 成功采样并脱敏。
4. **WP0.3 双新 Eval 赛道基线落盘**：
   - `rw eval run --suite skill-routing --mode replay --concurrency 3 --skip-judge`（以及一次带异构 Judge 的完整基线）跑通并记录首轮 `runId`、召回率、兄弟劫持率与启动 frontmatter 字节基线；
   - `rw eval run --suite code-review-loop --mode replay --concurrency 3 --skip-judge` 与 `rw eval run --suite code-review-loop --mode quick --target stable` 跑通并记录首轮 `runId`（`regression` 全过，`capability` 暴露当前真实待 Phase 2 攻坚的基线缺口）；
   - `rw eval calibrate-judge --suite skill-routing` 与 `--suite code-review-loop` 校验通过（Cohen's Kappa ≥ 0.70）。

---

## 六、风险与回滚

- **风险 1**：清理 `runweave-task-supervision.cjs` 若遗漏某处安装脚本引用，会导致桌面端 Hook 安装报错。  
  _缓释_：改前全局 `git grep` 盘清所有引用点，改后必跑 `pnpm agents:build`、`pnpm typecheck`、`pnpm toolkit:verify-hooks`。
- **风险 2**：`code-review` 超时终止 Reviewer 终端时误杀已被用户手动接管的终端。  
  _缓释_：代码硬守卫 `task.control !== "human"`，人工接管后绝不自动终止。
- **风险 3**：`skill-routing` / `code-review-loop` 新赛道若种子直接包含本机敏感路径或与 `exemplars.yaml` 分组重合，会触发 `exit 2`。  
  _缓释_：全量脱敏且执行 `assertNoAntiLeakage` 校验。
- **回滚**：WP0.1、WP0.2、WP0.3 彼此低耦合，可按独立 commit 提交，任一子项异常均可单 commit 回滚而不影响其余部分。
