# 进化飞轮修复闭环解死锁与每日大盘异常收敛实施计划

> **使用场景与成功表现**：面向日常无人值守运行的 Runweave 自进化飞轮与每日大盘运维，打通「线上回流 → 自动修复 → 红转绿验证 → PR 合码」链路并消除假性告警；完成后，单题修复不再被存量故障活体题连坐阻断、静态快照题可通过防作弊的双树哨兵复现合约诚实验证、超时不再丢失根因或误报隐私门禁、无 P0 飞轮巡检不再被 0-edit 误拦且 `daily` 与 `cycle` 具备确定性错峰与租约让行、超期 `observing` 质量单具备合法可执行的后端核销协议与定期提醒入口。

---

## 1. 背景与实测根因（截至 2026-12-11 08:58）

基于本机 `/api/daily-overview`、进化飞轮账本 `ledger.sqlite`、定时任务运行日志与 10 份 `agy` 修复会话实测证据，当前大盘暴露的问题归结为 4 类可定位缺陷：

1. **P0 · 自进化修复通道 0 产出（6/6 全部进入冷却）**：
   - 仅 1 项（`be-log:66dc770d64567668`）为 PR #1233 合并前的 `agy -p --dangerously-skip-permissions` 旧错误；其余 5 项均已正常启动 `agy`。
   - **死锁 A（`core_anchor_regression` 存量连坐）**：[`verify.mts`](../../scripts/evolution-loop/repair/verify.mts#L240-L259) 与 [`verify.mts`](../../scripts/evolution-loop/repair/verify.mts#L400-L423) 在 `mode: "core_anchors"` 下执行整套 `pnpm eval:run -- --suite <suite> --mode replay --json` 并要求 `exitCode === 0`。由于套件合并了本机 `evalHome` 下 48 条未修复的 `failure_harvest` 历史故障题，即使 Attempt 1（`codex`）已过静态门禁与目标题 `red_to_green`（如 `dc828701`），依然必挂。
   - **死锁 B（静态快照题无法因改业务代码转绿）**：[`living-corpus.mts`](../../scripts/evolution-loop/harvester/living-corpus.mts#L150-L174) 回流的活体用例（普通赛道 `suites/<suite>/cases/living-cases.yaml` 与 `terminal-state/living-cases.json`）均为 `executionKind: "snapshot_replay"`，[`living-replay.ts`](../../evals/core/living-replay.ts#L443-L469) 仅静态重读磁盘历史快照 JSON 而不运行候选代码；同时 `living-corpus.mts` 写入的 `expectedOutcome: "failure_detected"` 触发 [`living-replay.ts`](../../evals/core/living-replay.ts#L326-L334) 缺失字段误判，[`experience-review-triage.mts`](../../scripts/evolution-loop/harvester/sources/experience-review-triage.mts#L268) 亦把 `state === "disabled"` 服务误采为故障。
   - **超时吞错与误报连锁**：10 次 `agy` 修复对话有 9 次在 14m14s~14m55s 触及 `timeoutMs: 900_000` 被 `SIGTERM` 强杀；[`git-ops.mts`](../../scripts/evolution-loop/repair/git-ops.mts#L47-L53) 将 `code: null, stderr: ""` 回退成 `exitCode: 1` 与含完整 prompt 的 `errObj.message`，再经 [`worker.mts`](../../scripts/evolution-loop/repair/worker.mts#L326) `.slice(0, 300)` 截断后，丢失超时事实且因 prompt 含 `secrets/tokens` 触发 [`summary.mts`](../../scripts/evolution-loop/summary.mts#L82) 误报「触发敏感信息或路径门禁」；3 题 × 3 轮 × ~15m ≈ 2h15m 也直接撑爆每日闭环 120 分钟定时上限。
2. **P1 · 定时任务 0-edit 误拦与租约冲突**：
   - 飞轮任务的代码改动发生在 `pnpm evolution-loop` 子进程管理的隔离 worktree 中，外层调度 Agent 的 `actions.editedFiles` 结构上恒为 `0`；[`command-specs.ts`](../../backend/src/task-contract/command-specs.ts#L166-L185) 未将 `pnpm evolution-loop -- <cycle|daily|weekly>` 识别为绑定命令，而 [`scheduled-verification.ts`](../../backend/src/task-contract/scheduled-verification.ts#L294-L304) 对无 P0 巡检误触 `missing_observed_file_edit`（06:00、08:00 连续 2 轮被判 `failed / blocked`）。
   - [`schedule.ts`](../../backend/src/scheduled-tasks/schedule.ts#L68-L75) 的 `interval` 按 UTC 纪元对齐：`everyMinutes: 120` 落点为上海时间每个偶数整点（`00/02/04/06/08/...`），`everyMinutes: 240` 落点为上海时间 `00/04/08/12/16/20`（现网任务于 12-11 07:25 由 `120` 调为 `240`，而仓库 [`migrate-schedules.mts`](../../scripts/evolution-loop/migrate-schedules.mts#L82) 仍为 `120`）。[`cli.mts`](../../scripts/evolution-loop/cli.mts#L348-L357) 中 `daily` 仅等待 `900s` 租约，超时即 `lease_busy` 跳过当天整轮。
3. **P1 · 旧质量台账超期 `observing` 孤儿积压（08:58 实测已增至 134 条）**：
   - [`migrate-schedules.mts`](../../scripts/evolution-loop/migrate-schedules.mts#L52-L56) 下线原 `每日质量巡检` 任务后，`quality-workflow` 台账 469 条 `observing`（134 条已过 `nextReviewAt`，其中仅 16 条有 `fixVersion`，118 条 `fixVersion === null`）失去定期核销入口。
   - 现有 [`database.ts`](../../backend/src/quality-workflow/database.ts#L503-L518) 的 `confirm_close` 仅接受带 `fixVersion` 且有 `verification` 的 `awaiting_confirmation` 条目，或单条 `open + hypothesis` 条目（附 `notReproduced`），直接提交 `observing` 条目会返回 `409 issue_not_ready_for_confirmation`，且 [`validation.ts`](../../backend/src/quality-workflow/validation.ts#L34-L41) 限制 `confirmedIssueIds` 每批最多 20 条。
4. **P2 · 现网仓库滞后与残留分支**：
   - 主仓库当前 `main` 落后 `origin/main` 2 个 commit，且残留 6 个未推进的 `evolve/*` 本地分支。

---

## 2. 目标与非目标

### 目标（按优先级分 4 个独立工作包）

- **WP1（P0）**：解开进化飞轮修复验证死锁（复用现有 `eval-replay.mts` 做逐题 diff 回归门禁 + 防作弊双树哨兵复现合约 + 采集去噪 + 结构化超时透传与批时间预算 + 精确摘要归类）。
- **WP2（P1）**：修正 `scheduled-verification.ts` 与 `command-specs.ts` 判定分支（飞轮子进程编排任务豁免 `editedFiles`、强绑 `pnpm evolution-loop` 退出码 0 与摘要一致性；修复普通任务的 `requiresWrite` 漏洞），并采用基于 `nextOccurrences` 验证的错峰配置 + 租约互斥让行策略。
- **WP3（P1）**：扩展后端 `quality-workflow` 合约支持 `confirm_close` 合法批量核销超期 `observing` 条目（每批 ≤20 条，不伪造 `fixVersion`），配套审计核销脚本并接入 `daily` 只读提醒入口防止再次积压。
- **WP4（P2）**：代码合入部署后，完成主仓库快进、空分支清理、定时任务迁移与冷却队列受控恢复验证。

### 非目标（本计划明确不做）

- **不**在本计划内直接修复具体业务性能退化（如 iOS 连接恢复 P90 上升至 1,517 ms、桌面终端 `terminal_render_jank`、`SCREEN_ANALYSIS_TICK_FAILED` 等）；本计划负责修通自进化修复通道，让后续飞轮或独立专项 PR 处理业务缺陷。
- **不**核查或补采 12 月 4–5 日知乎 / YouTube 历史浏览数据（属个人浏览同步数据核验，独立处理）。
- **不**放松或绕过仓库硬门禁：继续严格遵守零单元测试（禁止 `*.test.*` / `*.spec.*` / `__tests__/`）、严禁直推 `main`、严禁篡改本机 `evalHome` 静态快照文件或降低 `eval:integrity` 完整性约束。
- **不**修改 Harness 评测框架的 `eval:run --mode replay` 既有 CLI 退出码契约（存在失败回归题时仍返回 `1`，保持与 `p1-repro-cases.mts` 及 `p1-cycle-metabolism-regressions.mts` 兼容）。

---

## 3. 工作包拆分与详细设计（L2/L3 结构化）

### WP1（P0）：打通自进化修复-验收闭环

#### WP1.1：核心锚点与回归门禁改为 Baseline vs Candidate 逐题 Diff（解除死锁 A）

- **涉及文件**：
  - 修改：[`eval-replay.mts`](../../scripts/evolution-loop/metabolism/eval-replay.mts)（复用既有 `readTrialsFromRunDir` / `aggregateCaseOutcomes`，不再新建重复模块）
  - 修改：[`verify.mts`](../../scripts/evolution-loop/repair/verify.mts)
- **接口与业务规则**：
  1. **对齐逐题数据结构（复用 `eval-replay.mts`）**：
     - 扩展 `AggregatedCaseOutcome` 增加 `livingHarvest: boolean`（从 `trial.metadata?.livingHarvest` 或 `trial.arm === "living_replay"` 解析）与 `judgeSkipped: boolean`（从 `trial.judgeSkipped` 解析），并导出只读比对函数 `compareSuiteOutcomes(baseline, candidate)`。
     - `EvalRunnerOutcome` 增加可选字段 `caseOutcomes?: Map<string, AggregatedCaseOutcome>`；当自定义 `options.evalRunner`（如 `repair-pr-deploy.mts` 的测试桩）未返回 `caseOutcomes` 时，**回退使用其布尔 `passed` 字段**，100% 兼容既有单测桩与回调调用方。
  2. **逐题零退化判定规则**：
     - 默认 `runDefaultEvalCheck` 在 `mode === "core_anchors"` 时执行 `pnpm eval:run -- --suite <suite> --mode replay --skip-judge --json`（超时与 `ablation-eval.mts` 对齐为 `600_000`ms），解析 `runDir/trials.jsonl` 填充 `caseOutcomes`。
     - 分别获取 `baseline` 与 `candidate` 的全套件 `caseOutcomes` 后执行 `compareSuiteOutcomes`：
       - **非空与完整性硬门禁**：若 `baseline.size === 0`、`candidate.size === 0` 或 `candidate.size < baseline.size`（命令崩溃或静默丢题），直接判 `core_anchor_regression` 失败。
       - **逐题退化判定**：遍历 `baseline` 中所有 `passed === true && !judgeSkipped` 的用例；只要其中任意一条在 `candidate` 中缺失或 `passed === false`，立即判 `coreAnchorsPassed = false`、`failedStep = "core_anchor_regression"`，并在 `diagnostics` 列出全部退化 `caseId`。
       - **存量失败题隔离**：`baseline` 中原本就是 `passed === false` 的无关存量 `failure_harvest` 活体题不再连坐阻断单题修复。
       - **跳过 Judge 的语义题边界**：因本步带 `--skip-judge`，`cross_model_consensus` 用例在 `baseline` 与 `candidate` 均 `judgeSkipped === true` 且不会形成假通过；显式记录跳过数量于诊断日志，不误报退化也不冒充通过。
  3. **按 `(baseCommit, suite)` 缓存基线套件结果与复用 detached worktree**：
     - `verifyCandidateWorktree` 支持传入可选 `baselineSuiteCache?: Map<string, EvalRunnerOutcome>`（由 `runRepairForIssue` 在 3 轮 attempt 间及同批次共享），同一 `(baseCommit, suite)` 只在 detached `baseline` worktree 上跑一次全套件 replay，避免 3 轮 attempt 重复消耗时间预算；且复用同一份 detached `baseline` worktree 完成目标题基线检查与套件基线检查。

#### WP1.2：静态 `livingHarvest` 快照题的防作弊双树哨兵复现合约与采集去噪（解除死锁 B）

- **涉及文件**：
  - 修改：[`living-corpus.mts`](../../scripts/evolution-loop/harvester/living-corpus.mts)
  - 修改：[`experience-review-triage.mts`](../../scripts/evolution-loop/harvester/sources/experience-review-triage.mts)
  - 修改：[`living-replay.ts`](../../evals/core/living-replay.ts)
  - 修改：[`worker.mts`](../../scripts/evolution-loop/repair/worker.mts)
  - 修改：[`verify.mts`](../../scripts/evolution-loop/repair/verify.mts)
  - 修改：[`pr-shipper.mts`](../../scripts/evolution-loop/repair/pr-shipper.mts)
- **关键规则与合约**：
  1. **清理 `expectedOutcome` 幽灵断言**：
     - [`living-corpus.mts`](../../scripts/evolution-loop/harvester/living-corpus.mts#L167-L174)：`buildLivingCaseDoc` 不再无条件为 `failure_harvest` 写入 `expectedOutcome: "failure_detected"`；仅当 `candidate.oracle` 显式提供 `expectedOutcome`（如 `supervision-scheduled.mts` 的 `completed`）或 `candidate.expectedHealthy === true` 时才写入。
     - [`living-replay.ts`](../../evals/core/living-replay.ts#L326-L334)：向后兼容本机已有旧活体清单（含 `living-cases.yaml` 与 `terminal-state/living-cases.json`）：当 `expectedOutcome === "failure_detected"` 且快照无 `outcome/decision/status` 字段但已存在其他硬断言（如 `forbiddenErrorCodes` / `maxP95Ms` / `living_signal_healthy`）时跳过该幽灵项；未修复故障仍由硬断言稳定判失败（保持 `p1-repro-cases.mts#L328` 通过）。
  2. **清理 `disabled` 状态误采集**：
     - [`experience-review-triage.mts`](../../scripts/evolution-loop/harvester/sources/experience-review-triage.mts#L268)：改为 `const unhealthy = (item.state !== "healthy" && item.state !== "disabled") || (Boolean(item.attention) && item.attention !== "none");`，`disabled`（未启用服务）不再生成故障 issue 或 `failure_harvest` 用例。
  3. **静态快照题的双树哨兵复现合约（彻底堵住“基线导入崩溃冒充红”漏洞）**：
     - **判定静态快照题**：通过 `getLivingCasesFilePath(evalHome, suite)` 同时兼容 `suites/<suite>/cases/living-cases.yaml` 与 `terminal-state/living-cases.json` 读取目标 `caseId` 元数据（含 `oracle` 字段）；仅当 `executionKind === "snapshot_replay" && input.livingHarvest === true` 且未注入自定义 `options.evalRunner` 时启用 **Diff-Verified Repro 模式**，约定复现脚本路径为 `scripts/verify/evolution-repro/<suite>-<fingerprintSlug12>.mts`。
     - **从 `livingCase` / `issue` 提取必需故障特征集合 `expectedFeatures`**：优先收集 `oracle.forbiddenErrorCodes`、`oracle.forbiddenLogSignatures`、`oracle.metricName` 及 `issue.failureClass`（至少非空 1 项），随 prompt 告知 Agent。
     - **双树专用退出码与结构化哨兵协议（区分受控断言失败与崩溃）**：
       - **基线合法红**：在 detached `baseline` worktree 中执行 `pnpm --dir backend exec tsx ../<reproRelPath>`（`timeoutMs: 120_000`），**退出码必须严格等于 `42`**（任何 `1`、`2`、信号终止、模块/导出缺失、语法错误或未捕获异常一律判 `repro_baseline_crashed` 失败！），**且** stdout 必须包含单行哨兵：
         `REPRO_FAILED:<issue.fingerprint>:<matchedFeature>`
         其中 `<matchedFeature>` 必须精确命中 `expectedFeatures` 之一。
       - **候选合法绿**：在 `candidate` worktree 中执行同一命令，**退出码必须严格等于 `0`**，且 stdout 必须包含单行哨兵：
         `REPRO_PASSED:<issue.fingerprint>`
     - **静态与符号级防作弊硬门禁（任一失败即拒绝进入 `ready_for_pr`）**：
       1. **强制产品源码改动**：`changedFiles` 必须同时包含约定路径的复现脚本与至少 1 个非 `scripts/verify/evolution-repro/` 且非纯文档的产品/配置/脚本源码文件。
       2. **强制仅依赖基线已有符号**：使用 TypeScript AST/正则提取复现脚本中的全部相对路径 `import` / `export ... from` 模块及其具名导入符号，核验：① 被导入的相对模块文件在 `baseCommit` 中必须全部存在（禁止 import 候选新建文件）；② 在 `baseline` worktree 运行 `tsx` 时若 stderr 出现 `ERR_MODULE_NOT_FOUND`、`SyntaxError`、`does not provide an export named`、`ReferenceError`、`is not a function` 或退出码 `!== 42`，一律判 `repro_invalid_baseline_crash` 失败。
       3. **禁止路径/版本作弊与本机路径引用**：扫描复现脚本源码，禁止读取 git 提交/分支（`rev-parse`、`.git/`、`git log`）、判断 worktree 路径（`rw-evolve-baseline`、`__dirname` 匹配分支名）或引用 `evalHome` 与本机状态目录；测试输入必须使用仓库内脱敏 fixture 数据。
     - **裁判防自改与 PR 降级保护（`pr-shipper.mts`）**：
       - 若候选 `changedFiles` 触及裁判/门禁核心路径（`evals/core/`、`scripts/evolution-loop/repair/verify.mts`、`scripts/quality/`），`shipRepairPr` 强制以 **`--draft`** 建 PR 并暂停自动合并（状态记 `cooled_down`，`blockReason: "judge_code_requires_human_review"`），严禁自动修复 Agent 自改裁判后自动合码。
       - 其余经 Diff-Verified Repro 验证的普通业务修复 PR：在 PR body 中附上双树哨兵输出、基线 `exit=42` 证据与改动文件清单，同时提供 `RepairWorkerOptions.reproPrDraftMode?: boolean` 配置开关（默认 `false` 保持飞轮全自动，开启后可将该模式 PR 全部降级为 Draft 供人工审阅）。

#### WP1.3：结构化超时透传、合理预算与精确摘要归类

- **涉及文件**：
  - 修改：[`git-ops.mts`](../../scripts/evolution-loop/repair/git-ops.mts)
  - 修改：[`worker.mts`](../../scripts/evolution-loop/repair/worker.mts)
  - 修改：[`summary.mts`](../../scripts/evolution-loop/summary.mts)
  - 修改：[`cli.mts`](../../scripts/evolution-loop/cli.mts)
- **接口与行为规则**：
  1. **`ExecResult` 结构化超时字段**（`git-ops.mts`）：
     ```ts
     export interface ExecResult {
       exitCode: number;
       stdout: string;
       stderr: string;
       timedOut?: boolean;
       signal?: NodeJS.Signals | null;
     }
     ```

     - 在 `execFile` 回调中，以 `const timedOut = Boolean(errObj.killed && errObj.signal);` 判定超时强杀，设置 `timedOut` 与 `signal: errObj.signal ?? null`。
     - 严禁把含完整命令行与 prompt 正文的 `errObj.message` 塞入 `stderr`：当真实 `stderr` 非空时保留其尾部最多 1200 字；当真实 `stderr` 为空时，若 `timedOut` 返回 `command timed out after ${timeoutMs}ms (signal=${signal ?? "SIGTERM"})`，否则返回 `command exited with code ${exitCode} (signal=${signal ?? "none"})`。
  2. **`worker.mts` 诊断与耗时收敛**：
     - `defaultAgentExecutor` 遇到 `res.timedOut` 时返回 `${ctx.provider} timed_out after ${Math.round(timeoutMs / 1000)}s (${res.signal ?? "SIGTERM"})`，不再带入 prompt 正文。
     - `buildFullAccessAgentCommand` 对 `agy` 显式追加 `--effort high`（支持 `RepairWorkerOptions.agyEffort` 覆盖，并同步更新 `repair-pr-deploy.mts` 中对 `agy` argv 的断言）。
     - `RepairWorkerOptions` 新增 `agentTimeoutMs?: number`（默认 `600_000`ms = 10 分钟）与 `deadlineMs?: number`（绝对截止时间戳；启动下一轮 attempt 或全套件验证前若剩余时间不足 120 秒，则体面提前收敛而非新启子进程）。
  3. **`cli.mts` 批级时间预算（含验证开销）**：
     - `runRepairAndShipBatch` 为 `daily` 设置总修复+验证时间预算 **`60 分钟`**（加上 harvest/evaluate ~10 分钟、prSync/deploy ~15 分钟，总耗时稳定控制在 **85 分钟以内**，远低于外层 120 分钟定时上限，杜绝强杀与孤儿进程）；`cycle` 默认批预算 **`30 分钟`**。
  4. **`summary.mts` 精确归类**：
     - [`summary.mts`](../../scripts/evolution-loop/summary.mts#L77-L85) 中 L81 原本已将超时正则排在隐私正则之前，但旧正则 `/timed?\s*out/i` 无法匹配下划线形式的 `timed_out`，且 L82 `/leaks?|secret/i` 过于宽泛误匹配 prompt 文本。修改为：
       - L81：`/timed?[\s_-]*out|ETIMEDOUT|timeout/i` → `"修复超时未收敛"`；
       - L82：`/privacy_leak_scan|\bleak\(/i` → `"触发敏感信息或路径门禁"`。

---

### WP2（P1）：定时任务防 0-edit 误拦与确定性错峰让行

#### WP2.1：修正 `command-specs.ts` 与 `scheduled-verification.ts` 的精确判定分支

- **涉及文件**：
  - 修改：[`command-specs.ts`](../../backend/src/task-contract/command-specs.ts)
  - 修改：[`scheduled-verification.ts`](../../backend/src/task-contract/scheduled-verification.ts)
  - 修改：[`migrate-schedules.mts`](../../scripts/evolution-loop/migrate-schedules.mts)
- **精确代码分支改造（对齐现有 L294-L304 与 L344-L361）**：
  1. **绑定命令识别（`command-specs.ts`）**：
     - 在 `extractVerificationSpecs` 中新增对 `pnpm (?:run )?evolution-loop(?: --)? (cycle|daily|weekly)` 的提取规则，产出 `{ label: "pnpm evolution-loop -- <subcommand>", match: (cmd) => /\bevolution-loop\b/.test(cmd) && new RegExp(\`\\b\${subcommand}\\b\`).test(cmd) }`，使三条飞轮定时任务天然绑定主执行命令的客观退出码核验。
  2. **拆分判定分支（`scheduled-verification.ts`）**：
     - **新增判定 `isFlywheelOrchestrationPrompt`**：当 `params.prompt` 明确要求运行 `pnpm evolution-loop -- (cycle|daily|weekly)` 时判定为子进程编排任务。
       - 因为真实代码改动永远发生在子进程 worktree 内、外层调度 Agent 的 `actions.editedFiles` 结构上恒为 `0`，对该类任务设置 `requiresWrite = false`（豁免外层本地 `editedFiles` 校验）。
       - **硬性绑定命令校验（绝不跳过）**：L344 修改为——`isFlywheelOrchestrationPrompt` 永远执行 `specs` 校验，要求客观命令流中必须存在 `pnpm evolution-loop -- <subcommand>` 且最新 `exitCode === 0`；若未运行或非 0 退出，立即按 `missing_bound_command` / `bound_command_failed` 拦截。
       - **摘要与客观事实一致性校验**：对 `isFlywheelOrchestrationPrompt` 新增防虚假宣称检查——若摘要声称已新建或合并 PR（命中 `/已(?:创建|新建|打开|合并)\s*(?:PR|#\d+)|merged\s+PR/iu`）或声称已触发部署（命中 `/已触发.*自动部署|部署成功/u`），则要求摘要中必须包含可核验的 PR 编号/URL 或部署 ID 且客观命令流中观测到 `evolution-loop` 退出码 `0`（若同时摘要又包含“无合并 PR / 未触发部署”等否定词不误判，纯缺证据宣称合并/部署时拦 `blocked`）。
     - **修复普通允许无改动任务的漏洞（修改原 L294-L304 与 L344）**：
       - 原代码 L303 只要 `!NO_CHANGE_ALLOWED_PROMPT_RE.test(params.prompt)` 就会在摘要声称已修改文件时也把 `requiresWrite` 关掉；改为：
         ```ts
         const summaryClaimsWrite =
           /(?:已(?:修改|修复|更新|新增|写入|重构|提交).*(?:源码|代码|文件|配置|脚本))/u.test(
             params.parsed.summary,
           );
         const noChangeAllowedAndDeclared =
           NO_CHANGE_ALLOWED_PROMPT_RE.test(params.prompt) &&
           NO_CHANGE_DECLARED_SUMMARY_RE.test(params.parsed.summary) &&
           !summaryClaimsWrite;
         const requiresWrite =
           !pureExplanation &&
           !isReadOnly &&
           !isFlywheelOrchestrationPrompt &&
           !noChangeAllowedAndDeclared &&
           CODE_OR_FILE_WRITE_PROMPT_RE.test(params.prompt);
         ```
       - 扩展 `NO_CHANGE_DECLARED_SUMMARY_RE` 覆盖 `无代码改动|未发起自动修复|无可执行\s*P0`；
       - 修改 L344：`noChangeAllowedAndDeclared` 不再跳过显式运行命令的 `specs` 校验（仅当 prompt 要求“修改并验证”且任务声明无需修改时才豁免编译/校验类 spec，对显式要求运行主命令的任务仍强制校验退出码 0）。
  3. **同步飞轮 Prompt（`migrate-schedules.mts`）**：
     - 在三条飞轮任务 Prompt 中明确追加：`若本轮无可执行缺陷或无需改动，允许无代码改动并如实汇报；若遇 daily 持有全局租约返回 lease_busy，按正常互斥跳过汇报。`

#### WP2.2：基于 `schedule.ts` 真实落点的错峰配置 + 确定性租约互斥让行

- **涉及文件**：
  - 修改：[`migrate-schedules.mts`](../../scripts/evolution-loop/migrate-schedules.mts)
  - 修改：[`cli.mts`](../../scripts/evolution-loop/cli.mts)
- **基于 `nextOccurrences` 的实测落点与双层防冲突策略**：
  1. **统一标准调度网格（与 `schedule.ts` L68-L75 UTC 纪元对齐一致）**：
     - [`migrate-schedules.mts`](../../scripts/evolution-loop/migrate-schedules.mts#L82)：将 `进化飞轮 · 高频回流与 P0 止血` 的 `everyMinutes` 统一为 **`240`**（与现网最新配置一致；经 `nextOccurrences` 计算，上海时间真实落点为 **`00:00 / 04:00 / 08:00 / 12:00 / 16:00 / 20:00`**）。
     - [`migrate-schedules.mts`](../../scripts/evolution-loop/migrate-schedules.mts#L92)：将 `进化飞轮 · 每日深度闭环与自动上线` 调整至上海时间 **`01:30`**（位于 `00:00` 与 `04:00` 之间：距前序 `00:00` `cycle` 留出 90 分钟，配合 WP1.3 的 30 分钟 `cycle` 批预算充裕无重叠；自身总耗时受控在 ~85 分钟内，预计 **`02:55` 前收尾**，距后续 `04:00` `cycle` 留出 ≥60 分钟缓冲）。
  2. **确定性互斥让行策略（不依赖墙钟猜测，即使改回 `120` 网格或人工临时触发也不丢单）**：
     - **租约记录持有者命令类型**：[`cli.mts`](../../scripts/evolution-loop/cli.mts#L347-L358) 在 `acquireGlobalCycleLease` 的 `ownerToken` 中编入命令前缀（如 `daily:<pid>:<uuid>` / `cycle:<pid>:<uuid>`）。
     - **`daily` 充分等锁**：将 `daily` 默认 `waitLeaseSeconds` 从 `900s`（15 分钟）提升至 **`2400s`（40 分钟）**，大于单轮 `cycle` 的 30 分钟修复预算，确保即使前序 `cycle` 正在运行，`daily` 也能等到锁释放并完整执行，不会轻易 `lease_busy` 跳过当天整轮。
     - **`cycle` 主动礼让 `daily`**：当 `cycle` 触发时：① 若当前处于 `daily` 持锁运行中（`lease.holder.ownerToken.startsWith("daily:")`），`cycle` 立即体面退出，返回 `status: "lease_busy"`、`yieldedTo: "daily"`、退出码 `0`、`humanSummary.needsAttention: false`（明确说明「已由每日深度闭环接管，跳过本轮」）；② 该体面跳过不作为异常失败计入大盘。

---

### WP3（P1）：旧质量台账超期 `observing` 合法核销与定期防积压

- **涉及文件**：
  - 修改：[`quality-workflow.ts`](../../packages/shared/src/monitoring/quality-workflow.ts)（类型注释/常量同步，如有）
  - 修改：[`validation.ts`](../../backend/src/quality-workflow/validation.ts)
  - 修改：[`database.ts`](../../backend/src/quality-workflow/database.ts)
  - 新建：`scripts/evolution-loop/quality-observing-audit.mts`
  - 修改：[`cli.mts`](../../scripts/evolution-loop/cli.mts)（在 `daily` 汇总中只读附带超期观察候选计数，恢复定期提醒入口）
- **合法状态迁移与协议设计（零 409、不伪造 `fixVersion`）**：
  1. **补齐后端 `confirm_close` 对超期 `observing` 的合法核销分支（`database.ts` L503-L518）**：
     - 现状实测：本机 134 条超期 `observing` 中有 118 条 `fixVersion === null`，不能伪造假版本号。
     - 在 [`database.ts`](../../backend/src/quality-workflow/database.ts#L503-L518) 的 `request.phase === "confirm_close"` 中，明确支持三条合法关闭路径：
       - **路径 A（既有）**：不传 `notReproduced`，要求 `issue.status === "awaiting_confirmation" && Boolean(issue.fixVersion) && issue.verification.length > 0`。
       - **路径 B（既有）**：传 `notReproduced` 且单条 `issue.status === "open"`，维持原规则（`confirmedIssueIds.length === 1 && issue.attribution === "hypothesis" && !issue.fixVersion`）。
       - **路径 C（新增 · 超期观察无复发关闭）**：传 `notReproduced` 且 `confirmedIssueIds` 中**全部条目**均满足 `issue.status === "observing" && issue.nextReviewAt !== null && Date.parse(issue.nextReviewAt) < Date.parse(now)`（支持每批 `1..20` 条，仍遵守 `validation.ts` L37 `confirmedIssueIds.max(20)` 上限）：
         - 逐条校验 `issue.verification.length < 100`（否则 `409 issue_verification_full`）；
         - 写入 `issue.verification.push({ at: now, version: request.notReproduced.version, result: \`超期观察无复发关闭。\${request.notReproduced.result}\`, evidenceIds: [] })`；
         - 清空 `issue.nextReviewAt = null`，迁移 `issue.status = "closed"`。
         - 若同一批次混入非超期 `observing` 或混入 `open` 与 `observing`，直接抛 `409 issue_not_ready_for_confirmation`，保证语义纯净。
  2. **核验与分批提交脚本（`scripts/evolution-loop/quality-observing-audit.mts`）**：
     - **只读盘点模式（`--dry-run --json`）**：
       - 调用 `GET /api/quality-workflow/ledger` 读取 `backendId`（若响应未返回则从 `GET /api/quality-workflow/capabilities` 读取）、`revision` 与全部 `status === "observing" && nextReviewAt < now` 条目；
       - 交叉检查近 7 天本机 `quality-workflow/evidence.sqlite`（在 `lastAt` 之后是否存在同 `groupKey` / 同故障特征的新事件）与 `evolution-loop/ledger.sqlite` 活跃非 `verified` 问题：
         - **近 7 天无新复发** → 归入 `noRecurrenceClosable`；
         - **近 7 天仍有复发** → 归入 `stillRecurring`（严禁关闭，提示保留观察或交由飞轮跟踪）。
     - **受控分批核销模式（`--apply-close --confirm`）**：
       - 仅处理 `noRecurrenceClosable`，按 **每批最多 20 条**切分；
       - 严格构造符合 [`validation.ts`](../../backend/src/quality-workflow/validation.ts#L34-L42) 的请求体：`{ schemaVersion: 1, backendId, runKey, commitKey: "<runKey>-batch-<i>", expectedRevision, phase: "confirm_close", confirmedIssueIds: batchIds, notReproduced: { version: liveBackendVersion, result: "近 7 日证据库无新复发，经人工确认批量关闭。" }, summary }`；
       - 串行提交并从每次响应更新 `expectedRevision = resp.revision`；若遇 `409 revision_conflict`，自动重读最新 ledger、重新过滤仍为超期 `observing` 的剩余 ID 后重试（单批最多重试 3 次）。
  3. **防止未来再次积压（定期提醒入口）**：
     - 在 `evolution-loop` 的 `daily` 流程末尾增加轻量只读盘点（调用同一只读逻辑统计 `overdueObservingClosableCount` / `overdueObservingRecurringCount`），输出到 `daily` 摘要与大盘提示，提醒人工执行确认核销（严格遵守 `user_confirmation_required`，飞轮不越权静默关闭）。
  4. **本机一次性清理（代码部署并经用户确认后执行）**：
     - 先跑 `--dry-run --json` 向用户展示 134 条超期项的分类报告；经用户确认后运行 `--apply-close --confirm`，验证 `/api/daily-overview` 中 `overdueObservingCount` 收敛至真实复发项数。

---

### WP4（P2）：合并后本机运维收尾与端到端冒烟

（须在 WP1–WP3 代码经标准 Git PR 合并进 `origin/main` 并部署 Stable 后执行）

1. **同步主仓库与清理空分支**：
   - 在主仓库根目录执行 `git fetch origin && git merge --ff-only origin/main` 对齐最新 `main`；
   - 删除 6 个零新增提交的本地残留 `evolve/*` 分支（删除前逐个用 `git rev-list --count main..<branch>` 确认等于 `0`）。
2. **同步新版飞轮定时任务**：
   - 执行 `pnpm --dir backend exec tsx ../scripts/evolution-loop/migrate-schedules.mts --dry-run` 核对变更（`cycle` `everyMinutes: 240`、`daily` `01:30`、Prompt 追加零改动与礼让说明），确认无误后执行 `--apply`。
3. **冷却队列恢复与真实验证**：
   - 执行 `pnpm evolution-loop -- cycle --dry-run --json` 核对采集去噪（`disabled` 项不再入故障队列、无 `expectedOutcome` 幽灵报错）；
   - 待冷却到期或经用户确认手动唤醒 1 条可复现缺陷后，观察一次完整修复流程产出合法 PR 并验证双树哨兵与 `core_anchors` 逐题 diff 门禁。

---

## 4. 风险、安全边界与回滚方案

| 风险点                                                           | 潜在影响                             | 缓解措施                                                                                                                                                                                                                                                              | 回滚方式                                                     |
| ---------------------------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Diff-Verified Repro 被基线导入崩溃平凡满足或伪造差异             | 误判 `red_to_green` 自动合入无效修复 | ① 强制基线退出码严格等于 `42` + stdout 哨兵 `REPRO_FAILED:<fingerprint>:<feature>`（崩溃 `exit 1/2` 一律判无效）；② 静态校验所有相对 import 文件在 `baseCommit` 存在；③ 强制包含真实产品码改动 + 禁读 git/worktree 信息；④ 触及裁判核心文件时强制 Draft PR 交人工审阅 | 在 `verify.mts` 切换开关即可回退，零数据迁移                 |
| `core_anchors` 逐题 diff 时 `eval:run` 崩溃产出空 `trials.jsonl` | 0 退化误放行                         | 硬断言 `trials.jsonl` 非空且 `candidateOutcomes.size >= baselineOutcomes.size > 0`，否则判失败                                                                                                                                                                        | 同上                                                         |
| 调整 `scheduled-verification.ts` 豁免飞轮 `editedFiles`          | 飞轮任务未跑完或虚报 PR 漏拦         | 飞轮分支强制校验绑定命令 `pnpm evolution-loop -- <subcommand>` 客观存在且 `exitCode === 0`，叠加摘要 PR/部署宣称核验；普通任务仅在声明无改动且无改动宣称时豁免 `requiresWrite`                                                                                        | 单文件回滚 `scheduled-verification.ts` 与 `command-specs.ts` |
| `confirm_close` 批量关闭超期 `observing` 条目                    | 误关仍在复发或未到期条目             | 后端逐条硬校验 `status === "observing"` 且 `nextReviewAt < now`，批次上限 20；脚本先 `--dry-run` 交叉比对近 7 日 `evidence.sqlite`，仅人工显式确认后关闭无复发项                                                                                                      | 历史记录完整保留，复发证据到来自动重建单；后端分支可独立回退 |
| `daily` 等锁时间提升至 40 分钟后遇异常长耗时 `cycle`             | `daily` 总耗时接近 120m 外层上限     | `cycle` 批修复预算收紧至 30m + `daily` 批修复预算收紧至 60m + 排程错峰（`cycle` 00:00 / `daily` 01:30 / `cycle` 04:00），极端等锁后通过 `deadlineMs` 自动压缩 `daily` 批预算保证总时长 < 110m                                                                         | 参数配置一键恢复                                             |

---

## 5. 验收标准与验证方式

### 配套测试计划

本轮已同步更新同主题测试计划并通过格式校验：

- 增量覆盖计划：[`autonomous-evolution-loop.testplan.yaml`](../testing/platform/autonomous-evolution-loop.testplan.yaml)（`AEL-009` ~ `AEL-012`，覆盖存量活体题不连坐、静态快照双树哨兵防崩溃作弊与采集去噪、超时透传与摘要精确归类、飞轮绑定命令放行与错峰让行）
- 大盘超期观察数验证引用既有计划：[`daily-overview.testplan.yaml`](../testing/platform/daily-overview.testplan.yaml)

### 自动化验证命令与预期输出

实施阶段每完成一个工作包须在对应验证脚本（`scripts/verify/evolution-loop/`、`scripts/verify/task-contract/`、`scripts/verify/quality-store-resilience.mts`）中补齐回归断言并执行（严格遵守零单元测试原则）：

1. **WP1 验证**：

   ```bash
   pnpm --dir backend exec tsx ../scripts/verify/evolution-loop/harvester-and-corpus.mts
   pnpm --dir backend exec tsx ../scripts/verify/evolution-loop/repair-pr-deploy.mts
   ```

   - **预期输出**：现有用例（`AEL-002` ~ `AEL-008`、P1 回归）与新增 `AEL-009` / `AEL-010` / `AEL-011` 断言（含：基线导入缺失崩溃 `exit 1` 被拒、合法 `exit 42` + 哨兵通过、触及裁判代码强制 Draft、超时透传 `timed_out` 不误报隐私门禁）全部打印 `PASS`，退出码 `0`。

2. **WP2 验证**：

   ```bash
   pnpm task-contract:verify
   pnpm scheduled-tasks:verify-runtime
   ```

   - **预期输出**：新增用例全部通过（飞轮任务观测到 `pnpm evolution-loop -- cycle --json` `exit=0` 且无改动声明放行；缺少绑定命令或虚报 PR 拦截；普通允许无改动任务声称修改代码但 0 edit 拦截；`nextOccurrences` 验证 `everyMinutes: 240` 与 `daily 01:30` 无整点重叠且 `cycle` 遇 `daily` 租约礼让退出码 `0`），退出码 `0`。

3. **WP3 验证**：

   ```bash
   pnpm verify:quality-store-resilience
   pnpm --dir backend exec tsx ../scripts/evolution-loop/quality-observing-audit.mts --dry-run --json
   ```

   - **预期输出**：`quality-store-resilience` 覆盖 `confirm_close + notReproduced` 批量关闭超期 `observing`（≤20 条成功、未到期 `observing` 返 409、混入 `open` 返 409、>20 条校验失败）全部通过；审计脚本 `--dry-run --json` 退出码 `0`，输出 `overdueTotal`、`noRecurrenceClosable` 与 `stillRecurring` 分类；经用户确认执行 `--apply-close --confirm` 后，复查 `/api/daily-overview` 确认 `qualityAnomalies.overdueObservingCount` 下降至真实复发项数且无 `409` 未处理异常。

4. **全仓静态与架构门禁（提 PR 前必过）**：
   ```bash
   pnpm typecheck && pnpm lint && pnpm architecture:check && pnpm quality:no-unit-tests && pnpm eval:integrity && pnpm docs:check && pnpm testplan:validate docs/testing/platform/autonomous-evolution-loop.testplan.yaml
   ```

   - **预期输出**：全部命令退出码 `0`，无新增 `*.test.*` / `*.spec.*` 文件，无敏感路径泄漏。

### 端到端上线后观测验收（WP4 后）

- 观察下一轮无 P0 高频回流：任务状态为 `completed / succeeded`（不再触发 `missing_observed_file_edit`）。
- 观察 `01:30` 每日深度闭环与 `00:00 / 04:00` 高频回流：`daily` 在 120 分钟内正常结束，若遇重叠 `cycle` 按互斥礼让退出码 `0` 不报异常；修复失败时大盘与摘要显示准确根因（不再出现 `agy exited 1: Command failed: agy -p ...` 或误报「触发敏感信息或路径门禁」）。
