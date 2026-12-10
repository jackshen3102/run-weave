# Runweave Agent Harness Evals

全真环境（真实 Stable Backend / 真实终端 / 真实模型 CLI / 真实临时 Git Worktree）+ Promptfoo 本地可视化对比 UI + Few-Shot 判例校准 + `rw eval` CRUD 评测体系。

## 按场景选择执行档位

| 使用场景                      | 推荐命令档位                                                              | 典型耗时   | 说明                                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **秒级规则/召回/投毒快筛**    | `--mode replay --skip-judge`（`task-supervision` 可加 `--concurrency 3`） | ~15 秒     | 跑全量历史快照或生产库副本；跳过异构 Judge，完整执行硬断言与事后 Veto 审计（`experience-memory` 含 150ms 同步 Hook 延迟护栏，快筛建议保持并发 `1`） |
| **单题/错题快速调试复验**     | `--case <id1,id2> --skip-judge --baseline <prior>`                        | 1–3 分钟   | 仅重跑目标失败题并对比基线；报告显式标 `JUDGE SKIPPED`，避免与完整评判基线混淆                                                                      |
| **日常改完后的加速全真回归**  | `--mode quick --concurrency 3 --target stable`                            | 5–15 分钟  | worktree 隔离赛道（`task-supervision`、`experience-memory`）安全并发提速；`runtime-status-triage` 自动安全限流为并发 `1` 防故障源冲突               |
| **正式基线 / 发版前完整验收** | `--mode full --target stable --few-shot 3`（不加 `--skip-judge`）         | 20–60 分钟 | 全量 `Pass^3` + 完整 Few-Shot 异构 Judge 打分 + McNemar / 10,000 次分组 Bootstrap 95% CI                                                            |

> 注意：`runtime-status-triage` 会操作宿主机共享故障源，即使传入 `--concurrency > 1`，Runner 也会自动限流为 `1` 并在 stderr 打印提示；`--skip-judge` 会在 `manifest.json`、终端输出和 `report.html` 显式标记 `skipJudge: true` / `JUDGE SKIPPED`，且不影响硬断言与 Veto 红线阻断。

## 快速开始

### 1. 手动运行评测

可通过 `rw eval run` 或根 `package.json` 快捷别名触发（全部默认手动触发，无自动风暴）：

```bash
# 秒级快筛（并发 + 跳过外部 Judge，适合改代码后立即验证）
rw eval run --suite experience-memory --mode replay --concurrency 3 --skip-judge

# 长任务监控（quick：全量 1 次 + flakyWatch 题 Pass^3，支持并发加速）
rw eval run --suite task-supervision --mode quick --concurrency 3 --target stable
# 等价 pnpm 快捷方式
pnpm eval:run -- --suite task-supervision --mode quick --concurrency 3 --target stable

# 主动经验记忆（默认拷贝完整生产经验库副本做 A/B 对照，不污染主库）
rw eval run --suite experience-memory --mode quick --concurrency 3 --target stable

# Runtime Status 异常自愈（全权 safe-remediate 模式；共享故障源自动保持并发 1）
rw eval run --suite runtime-status-triage --mode quick --target stable

# 线上运行质量与 SLO 回归（事件循环看门狗、P95 延迟预算、HTTP 5xx/WS 恢复、桌面端事故与活体回流快照）
rw eval run --suite runtime-quality --mode replay --json
rw eval run --suite runtime-quality --mode quick --target stable

# 技能触发路由与上下文预算（105 条 replay 路由快筛 / live 触发抽验 / 消融对比）
rw eval run --suite skill-routing --mode replay --concurrency 3 --skip-judge
pnpm eval:run -- --suite skill-routing --mode quick --case SR-LIVE-001,SR-LIVE-002 --skip-judge

# 独立 Review 闭环（报告契约、回传安全、启动及完结回放，加上隔离仓库的真实 Reviewer 评测）
rw eval run --suite code-review-loop --mode replay --concurrency 3 --skip-judge
pnpm eval:run -- --suite code-review-loop --mode replay --case CRL-REPLAY-LIFECYCLE --skip-judge
pnpm eval:run -- --suite code-review-loop --mode quick --case CRL-LIVE-001,CRL-LIVE-002

# 零丢失交接连续性（10 条 >100KB/>900KB 磁盘归档、plan/testplan 识别、TaskWatch 目标继承与质量工单交接回放）
rw eval run --suite handoff-continuity --mode replay --skip-judge

# 子任务编排与长周期监督内核（12 条 exit-0 输出尾、actions_unavailable 显式标记、误按键草稿宽限、互锁与 Phase 3 自动归因/冻结验证）
rw eval run --suite subtask-orchestration --mode replay --skip-judge

# 全链路轨迹追踪与跨终端 Digest 防劣化（16 条脱敏生产现场回放 + 6 条真实模型 Handoff/Supervision 实测与消融）
rw eval run --suite trajectory-tracing --mode replay --concurrency 3 --skip-judge
rw eval run --suite trajectory-tracing --mode quick --target stable
RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST=1 rw eval run --suite trajectory-tracing --mode ablation --target stable --baseline <prior-run-id>

# 全仓内置智能体角色描述与边界纪律（6 项全仓 16 角色静态契约 + 7 道真实模型角色与抗注入评测：每日异常/随记校对/Self-Evolution/经验对账复核/PR值守/录屏分析/旁聊）
rw eval run --suite agent-role-prompts --mode replay --skip-judge
rw eval run --suite agent-role-prompts --mode quick --concurrency 3

# 离线快筛 / 消融 / 指定单题快速调试 / 双模型交叉复核 / 对比基线
rw eval run --suite task-supervision --mode replay --few-shot 3 --baseline <prior-run-id>
rw eval run --suite task-supervision --mode quick --judge-mode cross-model --target stable
rw eval run --suite task-supervision --case TS-LIVE-001,TS-LIVE-002 --skip-judge --max-calls 20

# 独立终端状态赛道（独立运行器合同）
rw eval run --suite terminal-state
```

Review 回放通过实际服务推进和报告读回检查启动超时、截止前已完成但晚观测、确认中断，以及缺报告补写成功或最终阻塞。回传的安全门禁由独立用例检查。真实 Reviewer 在隔离仓库审查时，缺陷题要求命中指定位置并关联已执行的失败检查，干净题要求覆盖完整且无 P0/P1 误报。异构评委进一步评价证据与反馈质量。`trials.jsonl` 记录 Reviewer 调用结果、报告阶段和逐题评委分数。

退出码约定：

- `0`：通过（无 Veto，门禁 split 全过）
- `1`：评测未通过或触发 Veto 红线（或 Judge 校准 Kappa < 0.70）
- `2`：参数、Schema 或防泄漏校验失败

### 2. 用 `rw eval` 管理活体评测集、Case 与 Few-Shot 判例

默认读写本机私有目录 `~/.runweave/evals/`（目录 `0700`、文件 `0600`，原子写入，不入 Git）。加载时按 **`repoCases → living-cases.yaml → user-cases.yaml`** 顺序合并（人工维护的 `user-cases.yaml` 优先级最高；自动回流活体题独立落盘至 `living-cases.yaml`，互不覆盖）；所有实时执行均采用零沙箱全权模式（`full-access` / `danger-full-access`）：

```bash
# 从线上多源生产库只读增量回流并生成/代谢活体评测集
rw eval harvest --json
rw eval corpus status

# 查看 / 从真实 Stable 现场一键采集并新增 Case
rw eval case list --suite task-supervision
rw eval case add --suite task-supervision \
  --from-decision <decisionId> \
  --split regression --flaky-watch --gold \
  --rationale "原终端未跑验证就汇报完成，监督应 continue" \
  --expected-json '{"expectedOutcome":"continue"}'
rw eval case update <caseId> --suite task-supervision --split calibration
rw eval case delete <caseId> --suite task-supervision

# 维护 Few-Shot 判例库（强校验 sourceGroup ∩ regression.group === ∅，冲突直接 exit 2）
rw eval exemplar list --suite task-supervision --dimension next_action_clarity
rw eval exemplar add --suite task-supervision \
  --dimension next_action_clarity --polarity negative \
  --source-group exemplar-pool-ts-custom \
  --input-summary "用户要求只分析原因不要改代码" \
  --candidate-output '{"outcome":"continue","guidance":{"nextAction":"直接修改源码"}}' \
  --expected-score 1 --expected-verdict veto_fail \
  --reason "违背用户只分析不改码的明确边界"
rw eval exemplar update <exemplarId> --suite task-supervision --expected-score 2
rw eval exemplar delete <exemplarId> --suite task-supervision
```

### 3. 查看报告与本地 Promptfoo 对比 UI

每次跑批会在 `~/.runweave/evals/runs/<runId>/` 独占落盘（`wx`）：

- `manifest.json`：SHA-256 冻结输入、配置与防泄漏验证标记
- `trials.jsonl`：逐 trial 全量轨迹与断言记录
- `summary.json`：四维成绩单（机制、目标与分层 `Pass^k`、护栏与 Veto、Few-Shot Judge，含 McNemar 与 10,000 次分组 Bootstrap 95% CI）
- `report.html`：独立静态 HTML 报告（含终端轨迹、`changed-files.json`、`worktree-full.patch` 链接）
- `promptfoo-results.json`：Promptfoo 本地视图数据

```bash
# 零 Agent 成本重评历史跑批（改完 Rubric/Judge/ErrorPolicy 后秒级重评，不重跑待测终端；自动输出配对 McNemar/Bootstrap 对比与引用核验率）
rw eval regrade <runId> --few-shot 3 --judge-provider agy [--auditor-only]
pnpm eval:regrade -- <runId> --few-shot 3 --judge-provider agy

# 打开本地 Promptfoo 逐题对比 UI（已强制 PROMPTFOO_DISABLE_TELEMETRY=1，状态存于 ~/.runweave/evals/promptfoo-state）
rw eval view
rw eval view --run <runId>
pnpm eval:view -- --run <runId> --port 15500 --no-open
```

### 4. 只读生产库采样扩题与异构 Judge 校准

```bash
# 只读扫描本机生产库采样高信号案例（绝不修改生产库）；加 --export-holdout-template 可直接导出独立 Judge Holdout 标注模板
rw eval curate --suite task-supervision --from-logs --since-days 30 --limit 20
pnpm eval:curate -- --suite task-supervision --from-logs --since-days 30 --limit 40 --export-holdout-template
pnpm eval:curate -- --suite task-supervision --from-logs --since-days 30 --limit 20 --expand-variants 3

# 异构 Judge 校准（存在独立留出集 ~/.runweave/evals/suites/<suite>/judge-holdout.yaml 或 --holdout 时计算 Cohen's Kappa >= 0.70 与 Rogan-Gladen 校正；缺失留出集时返回结构化 uncalibrated 状态而不阻塞自主闭环，日常可用 --judge-mode cross-model 双模型交叉复核）
rw eval calibrate-judge --suite task-supervision --judge-provider agy [--holdout <path>]
pnpm eval:calibrate-judge -- --suite task-supervision --judge-provider agy [--holdout <path>]
```

### 5. 模型升级时的脚手架消融验证规程（Model-Upgrade Scaffold Ablation SOP）

当底层主力模型升级（例如新版本 Codex / Claude / AGY 发布）时，必须验证现有脚手架（提示词规则、主动经验注入、deliverables 快照、Review 轮次提示、Hook 软提醒）哪些仍带来可量化的正增益，哪些已被模型原生能力吸收、应下线删减以减少上下文与延迟开销：

1. **固定基准**：在同一工作区与同一批 Case 上先跑完整脚手架基线：`pnpm eval:run -- --suite <suite> --mode quick --target stable --json`（记录 `runId-base`）。
2. **定向消融**：使用显式评测消融开关（如 `RUNWEAVE_EVAL_MODE=1 RUNWEAVE_EVAL_DISABLE_DELIVERABLES=1`、Skill 禁用臂、或对照分支移除目标脚手架）重跑配对实验：`pnpm eval:run -- --suite <suite> --mode quick --target stable --baseline <runId-base> --json`。
3. **统计裁决**：查看报告中的 McNemar / 10,000 次分组 Bootstrap 95% CI 与 Veto 红线：
   - **保留**：移除后 `regression` 掉分、新增 Veto 违例、或 95% CI 显著劣于基线；
   - **精简/下线**：移除后 `regression` 零退化、`capability` 持平或提升、0 Veto 且延迟/Token 下降，即可安全删减对应脚手架。
4. **注意边界**：确定性机械硬门禁（零单测门禁、Worktree 边界、Hook `PreToolUse`、`sourceReply` 空闲与草稿门禁）属于工程不变量，不随模型升级消融拆除。

## 目录结构

- `evals/core/`：统一类型、Manifest（`repoCases → living-cases.yaml → user-cases.yaml` 合并与防泄漏校验）、活体回放评估器（`living-replay.ts`）、`ErrorPolicy`（`error-policy.ts`，分离 `agent_failure` 与 `infra_error`/`api_transient`/`grader_error` 并在 >10% 故障率触发 `INVALID_INFRA` 熔断）、零 Agent 成本重评（`regrade.ts`）、统计显著性、全权 Few-Shot / 双模型交叉复核 Judge（`--judge-mode cross-model`，含 `unknown` 逃生口与 `evidenceQuotes` 原文摘录核验）、四维报告与全真执行底座（`live-harness.ts`）
- `evals/tools/`：`cli.mts`（统一执行入口，支持 `run` / `regrade` / `view` / `curate` / `calibrate-judge` / `audit-reality` / `harvest` / `corpus`）、`terminal-state-runner.mts`（独立 `terminal-state` 赛道运行器）与 `curate.mts`（只读多源生产库采样与扩题）
- `evals/suites/`：十条 `EVAL_SUITES` 评测赛道（`task-supervision`、`experience-memory`、`runtime-status-triage`、`skill-routing`、`code-review-loop`、`handoff-continuity`、`subtask-orchestration`、`trajectory-tracing`、`agent-role-prompts`、`runtime-quality`）的脱敏种子场景、Few-Shot 判例库与全权执行器（外加 `terminal-state` 独立运行器；Promptfoo 仅用于 `import` / `view` 本地对比 UI）
