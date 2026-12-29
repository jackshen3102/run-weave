# 质量体系概览

本文描述 Runweave 当前质量体系的目标与边界，避免实现级细节。

## 目的

- 让变更后可以验证关键用户路径。
- 能区分产品回归与环境噪声。
- 用最小验证集形成可靠结论。

## 非目标

- 不是替代所有 E2E。
- 不是覆盖所有外部网站变体。
- 不追求一次性完整自动化。
- 不维护单元测试、Vitest、Node test、live test 或 coverage 门槛。

## 分层思路（概念级）

- **文档层**：`pnpm docs:check` 检查 L1/L2 必需入口和受治理 Markdown 中实际链接、图片的本地相对路径，跳过行内代码和代码块中的语法示例。
- **架构层**：`pnpm architecture:check` 检查 600 行 ratchet、循环依赖、反向依赖和共享根导入债务。
- **E2E 层**：只允许 `frontend/tests/*.spec.ts` 的 Playwright 自动化；当前没有受 Git 管理的 spec，
  因此该层会以 `No tests found` 阻塞。终端、App、Electron 行为按测试计划用
  `$playwright-cli` / `$computer-use` 真实取证。
- **静态/构建层**：backend、shared、electron、Runweave CLI、App 通过 typecheck、lint、build 或手工冒烟验证。

具体命名与映射见：`docs/testing/layers.md`

## 入口命令（概览）

- `pnpm run test:e2e`：前端 Playwright 入口；当前无 tracked spec，预期以 `No tests found` 非零退出。
- `pnpm test`：等同于 `pnpm run test:e2e`。
- `pnpm docs:check`：校验文档入口与仓库内相对链接。
- `pnpm architecture:report`：生成 `artifacts/architecture-report.json`，报告当前结构债务。
- `pnpm run quality:gate`：按变更选择 docs、architecture、typecheck/lint 和 Playwright E2E；当前
  E2E 资产为空时不会把该层误报为通过。

## 验收材料

用户需要查看本次改动时，使用 [`toolkit:acceptance`](../../plugins/toolkit/skills/acceptance/SKILL.md)
统一选择图文、视频或原始录屏。普通测试与提交请求不自动生成材料。
材料是供用户复核的证据层，不代替真实行为验收；当前合同见[验收材料与录屏证据](./acceptance-materials.md)。

## Harness 故障与修复验证

`pnpm harness-facts:refresh` 从各领域的存储、评测归档与统一进化账本 `~/.runweave/evolution-loop/ledger.sqlite`
收集摘要，写入可重建的派生索引；`/daily-overview` 同时读取异常摘要与自进化飞轮单屏战报（`evolutionLoop`，
不设人工审批按钮）。原始运行记录、活体评测快照与进化账本一律保留在本机 `~/.runweave/`（目录 `0700`、
文件 `0600`），不写入 Git。

全权闭环自进化系统位于 `scripts/evolution-loop/`，统一入口为
`pnpm evolution-loop -- <harvest|evaluate|cycle|daily|weekly|deploy|status>`（替代旧 `scripts/harness-evolution/`
的 `observe`/`pr_only` 路径，并通过 `scripts/evolution-loop/migrate-schedules.mts` 卸载旧 macOS LaunchAgent
`com.runweave.harness-evolution.plist`，收敛为 3 个原生全权定时任务：每 4 小时 240 分钟 `interval` 高频回流止血、
每日 `01:30` 深度闭环上线与每周日 `03:30` 代谢消融；`cycle` 遇 `daily` 持有全局租约时主动礼让跳过，`daily` 最长等锁 40 分钟）：

- **统一账本与四领域只读采集**：`~/.runweave/evolution-loop/ledger.sqlite`（`user_version = 1`、WAL、
  `cycle:global` / `repair:<fingerprint>` / `deploy:stable` 三级互斥租约）记录增量水位、故障状态机、活体题库、
  发布记录与发布冻结闸。四领域只读采集器覆盖全部 10 条 `EVAL_SUITES`（含新增的 `runtime-quality`）及独立
  `terminal-state`，排除 `disabled` 服务、Review `quality_gate` / `human_handoff` 门禁、Triage `awaiting_confirmation` 待人工确认、监控草稿保护/正常 `blocked` 裁决及普通交互命令 `exit_code:<n>` 等非故障状态。
  历史 Review 按原始信号逐条回查，证据不齐时保留原记录。已确认的误报和已重新分类的旧条目进入 `archived`，不计入修复时长。投递结果为 `unknown` 时独立记录 `delivery_unknown`。按三层客观真值（Auto-Oracle：`hard_runtime`、
  `implicit_user_feedback`、`cross_model_consensus`）自动沉淀可执行活体用例到
  `~/.runweave/evals/suites/<suite>/cases/living-cases.yaml`，绝不覆盖人工维护的 `user-cases.yaml`。
- **全权 Worktree 修复与严格 Git PR 合并**：`scripts/evolution-loop/repair/{worker,verify,pr-shipper}.mts`
  在隔离 `.worktree/` 特性分支（`evolve/*`）中以统一全权模式修复。同赛道回归采用基线与候选逐题零退化比对（隔离无关存量未修活体题连坐）；
  静态 `snapshot_replay` 活体故障题采用双树哨兵复现合约（基线退出码严格为 `42` 且命中故障特征哨兵、候选退出码 `0` 且包含真实产品代码改动）。
  若改动触及裁判或质量门禁核心路径则强制建 Draft PR 待人工审阅；其余修复经无隐私路径检查后推送远端，创建非 Draft Git PR、
  自动跟进 CI，并在全绿可合时执行 `gh pr merge --squash --match-head-commit`（严禁直推 `main`）。单根因第 2 次失败自动切换异构模型，
  连续失败 3 次转 `cooled_down` 冷却 24 小时并自动唤醒，不阻塞队列其他故障。
- **独立进程自动部署、四件套回滚与 Revert PR**：`scripts/evolution-loop/deployer/{index,live-verifier}.mts`
  在脱离 Backend 进程树的独立进程组同步干净 `origin/main` 后，部署前自主快照 4 件套回滚锚点（Desktop Runtime、
  唯一带时间戳 `--app-backup-path` 的 macOS App、App Server、全局 `rw` CLI 与 `state.json`），再调用
  `pnpm runweave:update --verify-desktop`（传入 `--exclude-run-id` 避免自锁、`--wait-drain-seconds` 排空超时返回退出码
  `75` `deferred_busy` 延期重试而不强杀活跃用户运行）。30 秒内若 `/health`（`sourceRevision === mergedSha` 且
  `!sourceDirty`）或桌面验活失败，立即调用 [rollback-stable.mjs](../../scripts/update/rollback-stable.mjs) 原子回滚 4 件套，
  写入 `deploy_control.frozen_bad_commit` 阻断坏提交循环部署、登记 P0 `deploy_boot_crash` 故障，并通过标准 Git PR
  自动合并 Revert PR 后解冻；上线成功后由 `live-verifier.mts` 按真实线上流量核销（`deployed_observing` → `verified`）
  或复发重开（`reopened_regression`）。
- **长期代谢、北极星裁判与超期观察复核**：`scripts/evolution-loop/metabolism/{ablation,north-star}.mts` 维护每赛道 80 题活跃上限
  （非 `core_anchor` 连续通过 ≥10 次且 30 天线上无复发自动归档降温），每周在隔离 worktree 定向消融脚手架/规则
  （回归与锚点零退化即经 Git PR 精简合并），并每日计算 5 项线上北极星指标（崩溃/故障率、一次完成率、核心交互 P95、
  活体评测覆盖与通过率、平均闭环 MTTR），上线后退化超阈值时自动归因重开或发起 Revert PR。同时，`daily` 与 `/daily-overview`
  通过 `backend/src/quality-workflow/observing-recurrence.ts` 与 `scripts/evolution-loop/quality-observing-audit.mts`
  统一按故障组只读盘点质量台账中的超期 `observing` 条目（区分无复发可核销组、待复核组与匹配到复发的故障组；跨来源、跨版本或仅标题相似的证据留待复核），
  人工确认后可通过 `confirm_close` 分批（每批 ≤20 条）合法核销无复发到期记录。

核心交互 P95 的日报趋势使用滚动 24 小时窗口。同一次连接恢复只计一次。客户端、版本、启动 ID 和操作 ID
都相同时，使用完整耗时 `connection_recover`，仅在没有匹配的完整耗时时才计入阶段耗时 `recoveryMs`。
原库没有交互样本时，台账回放沿用相同的配对和批次规则。旧台账若只记录握手与恢复的最大值，
无法还原 `recoveryMs`，该值仅用于预算告警。渲染卡顿也不计入交互耗时。
滚动窗口和部署后新增交互均保留所有客户端版本。
新增交互中若有明确属于其他 Git 版本的样本，另记排除这些样本后的统计 `postDeployInteraction.revisionCompatible`。
短 SHA 按前缀匹配，缺少版本信息的旧样本仍参与判定。
同一次断线可能让多个终端并发重连。日报保留逐终端耗时，部署归因还会对版本相符或未知的新增交互
按恢复批次复算 P95（`postDeployInteraction.byRecoveryBatch`）。同来源、客户端、版本和启动 ID 下，
以每批首个完成时刻为界，取该时刻已开始且尚未结束的并发恢复与首个恢复中的最长耗时。
仅合并有完整操作标识和耗时的恢复，其他交互逐次计入。
滚动、部署后全量、版本筛选后及按批次复算的 P95 都比部署前总体基线升高至少 30% 时，
再按数据来源、客户端和操作比较版本筛选后逐次交互与部署前的 P95。
至少一组升高 30% 才判定延迟回归，避免仅因较慢的交互占比增加而重开问题。
新组沿用部署前总体基线。旧快照缺少分组时，只有原窗口的样本数与总体 P95 都能复现才使用回放分组，
否则沿用总体判定。没有新增交互时不据此重开问题。

北极星故障率按快照时间回溯 24 小时，统计窗口内创建且截至快照已结束的定时运行和窗口内收到的质量证据。
回放历史快照时，后续收到的事件、定时运行结果和兜底台账信号不计入当时的基线。
终端输入的请求和接受回执不算失败，观察线程失去调度的
`observer.gap` 只保留在桌面诊断日志。事件循环看门狗、模型目录探测和渲染慢探针的滚动日志
只投影异常样本，没有对应的成功采样。每个统计窗口按来源、版本、构建、启动标识和故障码计一次故障，
重复次数记入 `sampleCounts.repeatedMonitorSamples`，质量采集仍逐条保留。崩溃、HTTP 5xx 和业务失败逐次计数。

完整验证见 [全权闭环自进化系统验收](../testing/platform/autonomous-evolution-loop.testplan.yaml)。

## 行为验收

需要围绕用户目标发现未知问题时，可显式使用
[`product-exploration`](../../plugins/toolkit/skills/product-exploration/SKILL.md)。
它只负责探索、取证与报告，不随提交自动执行，也不生成回归测试资产；具体权限与预算由该 Skill 维护。
Skill 文件存在或通过格式检查不等于已完成新线程加载及真实产品探索验证。

登录、Terminal Workspace、创建会话、输入回执、重连恢复、Terminal Browser、App 和 Electron
必须执行对应 `docs/testing/*` 的真实环境用例。只有仓库重新加入明确的 Playwright spec 后，
这些 spec 才能作为补充自动化证据，不能由命令入口本身代替。

详细选择策略见：`docs/testing/command-matrix.md`
