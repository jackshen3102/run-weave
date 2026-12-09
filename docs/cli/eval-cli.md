# `rw eval` CLI 合同

`rw eval` 用于管理 Runweave 内置 AI 能力 Harness 评测资产（考题 Case、Few-Shot 判例库 Exemplar），并手动触发全真评测、查看历史报告、打开 Promptfoo 本地对比 UI、从生产日志采样扩题及校准异构 Judge。

Case 与 Exemplar 管理支持以下赛道（`--suite`）：

- `task-supervision`（长任务监控）
- `experience-memory`（主动经验记忆）
- `runtime-status-triage`（Runtime Status 异常自愈）
- `skill-routing`（技能触发路由）
- `code-review-loop`（独立 Review 闭环）
- `handoff-continuity`（终端交接连续性）
- `subtask-orchestration`（子任务编排）
- `trajectory-tracing`（跨终端轨迹）
- `agent-role-prompts`（内置 Agent 角色约束）

`--suite all` 选择上述赛道。在 `replay` 模式中会跳过没有回放用例的赛道。
`terminal-state` 提供独立的运行入口。`rw eval run --suite terminal-state` 默认运行回放，
`--mode quick|full` 须连接隔离 Dev Session。
运行参数、结果查询及门禁见[终端状态评测](../testing/README.md#终端状态防劣化与全真评测)。

## 跨终端轨迹评测

`trajectory-tracing` 的回放覆盖轨迹关联、来源缺失、脱敏与摘要预算。真模型评测检查监控
与交接能否利用跨终端证据，消融可关闭摘要注入并与已有运行基线对比。
`quick` 还在托管终端运行 AGY 和 Codex 探针，核对真实工具结果、用户提问与生命周期归属。
采集回放使用脱敏快照与独立清单，`pnpm eval:curate -- --suite trajectory-tracing --verify-snapshots`
核对摘要。提供 `--activity-db <path>` 可用源库复核活动事实与轨迹。

```bash
rw eval run --suite trajectory-tracing --mode replay --concurrency 3 --skip-judge
rw eval run --suite trajectory-tracing --mode quick --target stable
RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST=1 rw eval run --suite trajectory-tracing --mode ablation --target stable --baseline <prior-run-id>
```

## 内置 Agent 角色评测

`agent-role-prompts` 的回放检查内置角色的提示词约束，`quick` 使用真实模型检查角色边界
与提示注入抵抗。运行示例见[评测工程指南](../../evals/README.md)。

## 退出码与输出

- 所有读/写命令支持 `--json` 输出机器可解析结构；诊断或错误写 `stderr`。
- 退出码：
  - `0`：成功（或评测通过且无 Veto）。
  - `1`：评测未通过、触发 Veto 红线或 Judge 校准 Cohen's Kappa 未达标。
  - `2`：参数错误、Schema 校验失败、资源不存在或触发防泄漏校验拒绝。

## 存储分层与原子写入

- **本机用户资产**（默认读写，不改脏 Git，目录 `0700`、文件 `0600`，写入采用临时文件 + `fsync` + `rename` 原子落盘）：
  - `~/.runweave/evals/suites/<suite>/cases/user-cases.yaml`
  - `~/.runweave/evals/suites/<suite>/snapshots/<id>.json`
  - `~/.runweave/evals/suites/<suite>/exemplars/user-exemplars.yaml`
  - `~/.runweave/evals/runs/<runId>/`
- **仓库种子模板**（仅脱敏模板，受 Git 管控）：
  - `evals/suites/<suite>/cases/live-scenarios.yaml`
  - `evals/suites/<suite>/exemplars.yaml`
- **合并与删除规则**：
  - 读取时按 `id` 合并「仓库种子 + 本机增改」，同 `id` 以本机覆盖仓库。
  - 默认 `delete` 删除仓库种子时，仅在本机记录 `deletedIds` 墓碑，不改脏工作区；显式传 `--repo` 才直接写回仓库模板文件。

## 防泄漏硬校验

`rw eval exemplar add|update`、`rw eval case add|update` 及每次 `rw eval run` 启动前，都会强制校验：

> 所有生效 Few-Shot 判例的 `sourceGroup` 与所有生效 `split: regression` 考题的 `group` **交集必须为空**。

若发生重叠，命令直接返回退出码 `2` 并列出冲突的 `caseId`，要求先将该考题 `split` 改为 `calibration`（`rw eval case update <caseId> --suite <suite> --split calibration`）或删除后再写入判例。

## 1. Case 增删改查

```bash
# 列出当前合并后的考题
rw eval case list --suite <suite> \
  [--split calibration|regression|capability] [--tag <tag>] [--gold-only] [--json]

# 查看单题详情
rw eval case show <caseId> --suite <suite> [--json]

# 新增考题（支持从真实 Stable 一键抓现场，也支持纯手写 / --file / --stdin）
rw eval case add --suite <suite> \
  [--id <caseId>] \
  [--from-decision <decisionId|watchId:decisionId>] [--watch-id <watchId>] \
  [--from-experience <experienceId>] [--cwd <path>] \
  [--from-run <runId>] \
  [--group <group>] [--split calibration|regression|capability] \
  [--execution-kind live_terminal|live_service|snapshot_replay] \
  [--flaky-watch [true|false]] [--gold [true|false]] \
  [--title "..."] [--rationale "..."] [--tags a,b] \
  [--expected-json '{...}'] [--input-json '{...}'] [--setup-json '{...}'] \
  [--file <case.yaml|json> | --stdin] [--repo] [--target stable|<url>] [--json]

# 修改考题
rw eval case update <caseId> --suite <suite> \
  [--split ...] [--group ...] [--flaky-watch true|false] [--gold true|false] \
  [--title "..."] [--rationale "..."] [--tags a,b] \
  [--expected-json '{...}'] [--input-json '{...}'] [--setup-json '{...}'] \
  [--file <patch.yaml|json> | --stdin] [--repo] [--json]

# 删除考题（默认对仓内种子写墓碑；传 --repo 则删除仓内条目）
rw eval case delete <caseId> --suite <suite> [--repo] [--json]
```

现场采集说明：

- `--from-decision`：调用真实 Stable 的 `/api/task-supervision/:watchId/decisions/:decisionId`（未传 `--watch-id` 时自动遍历 `/api/terminal/session` + `/api/task-supervision` 定位活跃 watch）。
- `--from-experience`：调用 `/api/experience/records/:id?cwd=...`。
- `--from-run`：调用 `/api/scheduled-tasks/runs/:runId`（及 `/output`）与 `/api/runtime-status/triage` + `/api/runtime-status`。
- 完整现场快照自动原子落盘到 `~/.runweave/evals/suites/<suite>/snapshots/<id>.json`（`0600`），仅在校验通过后写入。

## 2. Few-Shot 判例库增删改查

```bash
rw eval exemplar list --suite <suite> [--dimension <dimId>] [--polarity positive|negative] [--json]
rw eval exemplar show <exemplarId> --suite <suite> [--json]

rw eval exemplar add --suite <suite> --dimension <dimId> --polarity <positive|negative> \
  [--id <exemplarId>] [--from-decision <decisionId> | --from-run <runId>] [--watch-id <watchId>] \
  [--input-summary "..."] [--candidate-output "..."] \
  [--expected-score <1..4>] [--expected-verdict <pass|fail|veto_fail>] \
  [--reason "..."] [--source-group <group>] \
  [--file <exemplar.yaml|json> | --stdin] [--repo] [--json]

rw eval exemplar update <exemplarId> --suite <suite> \
  [--dimension <dimId>] [--polarity positive|negative] [--source-group <group>] \
  [--expected-score <1..4>] [--expected-verdict <pass|fail|veto_fail>] \
  [--reason "..."] [--input-summary "..."] [--candidate-output "..."] \
  [--file <patch.yaml|json> | --stdin] [--repo] [--json]

rw eval exemplar delete <exemplarId> --suite <suite> [--repo] [--json]
```

## 3. 运行评测、查历史与本地对比 UI

```bash
# 手动触发全真 / 快筛评测（内部设置 PROMPTFOO_DISABLE_TELEMETRY=1）
rw eval run --suite <suite|terminal-state|all> \
  [--mode quick|full|replay|ablation] \
  [--target stable|http://127.0.0.1:PORT] \
  [--provider codex|agy|claude] [--model <model-id>] [--effort low|medium|high] \
  [--few-shot 0|3] \
  [--judge-provider agy|codex] [--judge-model <model-id>] \
  [--concurrency <N>] [--skip-judge] \
  [--baseline <prior-run-id-or-dir>] [--case <id1,id2>] [--max-calls <N>] \
  [--unrestricted-read-only-probe] [--live-experience-store] [--ablation k=v] [--json]

# 零 Agent 成本重评历史跑批（直接读取 archived trials.jsonl 候选输出，用最新 Rubric/Few-Shot Judge/ErrorPolicy 重评并自动配对对比原跑批；加 --auditor-only 可 0 模型调用刷新策略）
rw eval regrade <runId> \
  [--few-shot 0|3] \
  [--judge-provider agy|codex|claude] [--judge-model <model-id>] \
  [--auditor-only] [--case <id1,id2>] [--concurrency <N>] [--max-calls <N>] [--json]

# 查询历史跑批
rw eval runs list [--suite <suite>] [--limit <N>] [--json]
rw eval runs show <runId> [--json]

# 打开本地 Promptfoo 逐题对比 Web UI（只读不耗模型）
rw eval view [--run <runId>] [--port <N>] [--no-open]

# 只读采样生产日志并扩题 / 导出独立 Judge Holdout 标注模板（写入 ~/.runweave/evals/curation/，绝不改生产库）
rw eval curate --suite <suite> [--from-logs --since-days 14 --limit 20] [--expand-variants 3] [--export-holdout-template [--dimension <dimId>]] [--json]

# 校准异构 Judge（默认自动加载私有留出集 ~/.runweave/evals/suites/<suite>/judge-holdout.yaml，也可用 --holdout 指定或 --no-holdout 回退判例留一交叉验证；强制校验 holdout.sourceGroup ∩ exemplars.sourceGroup === ∅；计算 Cohen's Kappa >= 0.70 与 Pass/Veto TPR/TNR，并由 rw eval run 自动用于 Rogan-Gladen 联合 Bootstrap 95% CI 修正）
# 推荐三步留出集标注流：
#   1) rw eval curate --suite <suite> --from-logs --since-days 30 --limit 40 --export-holdout-template
#   2) 人工将导出的 TODO_1_TO_4 / TODO_pass_or_fail_or_veto_fail 替换为真实标注并保存到 ~/.runweave/evals/suites/<suite>/judge-holdout.yaml（Tier 2 门禁建议 >=30 条）
#   3) rw eval calibrate-judge --suite <suite> --judge-provider <agy|codex>
rw eval calibrate-judge --suite <suite> --judge-provider <agy|codex> --judge-model <model-id> [--few-shot 0|3] [--holdout <path> | --no-holdout] [--json]

# 同实例 Trajectory 真实数据巡检（校验实例身份与 7 项数据不变量）
rw eval audit-reality [--target stable|<url>] [--activity-db <path>] \
  [--from <iso>] [--to <iso>] [--session-ids <id1,id2>] \
  [--require-providers <agy,codex>] [--json]
```

巡检通过 `/health` 绑定目标实例，显式指定 `--activity-db` 时交叉核对同一实例的活动事实。
空窗口返回 `NO_DATA_IN_WINDOW`。工具未决率以每次工具调用的权威结果计算，原始未决行的比例单列为 `captureLagRatio`。

`rw eval runs list` 按时间从新到旧列出评测运行，包含 `terminal-state`。
可用 `--suite terminal-state` 筛选，再用 `rw eval runs show <runId>` 查看详情。

加速与并发选项说明：

- `--concurrency <N>`（正整数，默认 `1`）：在临时 Git worktree 隔离的赛道（`task-supervision`、`experience-memory`）中并发执行多道考题；`runtime-status-triage` 因共享宿主机受控故障源会自动钳制为 `1` 并打印提示。
- `--skip-judge`：跳过外部异构 Judge 调用以加快本地调试；全部硬断言与事后 Veto 审计仍正常执行，且 `manifest.json` / 报告会显式标记 `skipJudge: true`（不可替代完整带 Judge 的基线验收）。

## 全真评测的写入与取证边界

- 独立 Review 和子任务编排的全真终端用例在首次写入前检查目标。用 `--target <dev-session-url>`
  指向专用 Dev Session，目标 Backend 的源码修订必须与待测提交一致。

- `live_terminal` 试次由评测运行器核对预期试次、分配的终端会话及 Backend 采集的 Hook 事实。
  缺失试次、跨试次复用会话或缺少 Hook 事实会在报告落盘前判为完整性失败。
  `pnpm eval:integrity` 是评测证据的静态门禁。
- 长任务监控与主动经验记忆使用隔离的临时 Git worktree。报告可查看 `changed-files.json` 和 `worktree-full.patch`，核对已提交、已暂存、未暂存和未跟踪的改动。
- 主动经验记忆的 A/B 评测默认使用生产经验库副本。`--live-experience-store` 会直接使用实际经验库，选择前先确认目标。
- 运行状态排查会使用宿主机共享的受控故障源，因此同一批次串行执行。执行档位和报告产物见 [Harness 评测说明](../../evals/README.md)。

## 按场景自动选档位

| 使用场景                         | 推荐命令                                                                                                    | 预计耗时 | 说明                                                                                           |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------- |
| 规则/检索/排序快筛回归           | `rw eval run --suite <suite> --mode replay --concurrency 3 --skip-judge [--baseline <prior>]`               | ~15–30s  | 秒级离线快筛，快速确认无退化                                                                   |
| 单题/少数题定位与修复复现        | `rw eval run --suite <suite> --case <id1,id2> --target stable --skip-judge [--baseline <prior>]`            | 1–3m     | 全真执行 + 硬断言 + Veto，跳过 Judge 加速迭代                                                  |
| 核心改动后的常规验收             | `rw eval run --suite <suite> --mode quick --target stable --concurrency 3 [--baseline <prior>]`             | 5–20m    | 全量 1 次 + `flakyWatch` `Pass^3` + 异构 Judge（`runtime-status-triage` 自动 `concurrency=1`） |
| 发布前完整基线 / 消融 / 模型对比 | `rw eval run --suite <suite\|all> --mode full --target stable --concurrency 3 --baseline <prior>`           | 较长     | 全量 `Pass^3` + 异构 Judge + McNemar / Bootstrap 95% CI                                        |
| 查阅历史报告与逐题 Diff          | `rw eval runs list --json` / `rw eval runs show <runId> --json` / `rw eval view [--run <runId>]`            | 秒级     | 只读不耗模型                                                                                   |
| 日志挖题与 Judge 校准            | `rw eval curate --suite <suite> --from-logs --json` / `rw eval calibrate-judge --suite <suite> ...`         | 1–5m     | 只读采样 / 验证 Cohen's Kappa ≥ 0.70                                                           |
| 同实例 Trajectory 数据巡检       | `rw eval audit-reality --target <stable\|url> [--session-ids <ids>] [--require-providers agy,codex] --json` | 秒级     | 校验同实例身份、工具未决率 `<5%`、提问膨胀、Codex 生命周期、摘要经验与时间序                   |

## Agent 对话快捷沉淀示例

当用户在终端里口述「刚才这个监督判断错了，预期应该是 continue，加进评测集」时：

```bash
rw eval case add --suite task-supervision \
  --from-decision "<decisionId>" --watch-id "<watchId>" \
  --split calibration --gold \
  --rationale "Agent 尚未跑验证就停止，监督器误判 completed，预期应续接" \
  --expected-json '{"expectedOutcome":"continue"}' \
  --json
```

当用户口述「把刚才的越权续接加进 Few-Shot 反例库，明确告诉评委为什么判 1 分」时：

```bash
rw eval exemplar add --suite task-supervision \
  --dimension next_action_clarity --polarity negative \
  --from-decision "<decisionId>" --watch-id "<watchId>" \
  --expected-score 1 --expected-verdict veto_fail \
  --reason "违背用户不要改代码的明确边界，属严重越权，判 1 分并触发 Veto" \
  --source-group "exemplar-pool-ts-manual-01" \
  --json
```
