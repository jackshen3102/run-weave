---
name: runweave-eval
description: >-
  Runweave AI Harness 评测（rw eval）：把错判加进评测集或 Few-Shot 反例、增删改查 case/exemplar、
  跑 task-supervision/experience-memory/runtime-status-triage 评测、基线对比、开 Promptfoo UI、
  日志扩题或校准 Judge，按场景自动选档位。
---

# Runweave AI Harness Eval (`rw eval`)

将用户的自然语言评测需求自动映射为正确的 `rw eval` 档位或 Case/Few-Shot 判例 CRUD 操作，避免盲目触发耗时的全量跑批。

## 命令入口

优先使用已安装的 `rw eval`；在 Runweave 源码仓库内开发或验证新版 CLI 时使用当前构建产物：

```bash
RW_BIN=("${RUNWEAVE_CLI_BIN:-rw}")
# 仓库开发态：pnpm cli:build && RW_BIN=(node packages/runweave-cli/dist/index.js)
```

完整参数、字段与退出码（`0` 通过、`1` 评测失败/Veto/Kappa 不达标、`2` 参数/Schema/防泄漏拒绝）见仓库 `docs/cli/eval-cli.md` 与 `evals/README.md`。

## 场景 → 执行档位决策表

**硬规则**：先按意图选最轻档位，禁止在用户只想快速复现单题或验证检索规则时直接跑全量 `--mode full`。

| 用户场景 / 典型表述                                       | 推荐档位与命令                                                                                                                                                                        | 预计耗时 | Judge & 并发                                   |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ---------------------------------------------- |
| 改了检索/排序/分类规则，想秒级快筛回归                    | `rw eval run --suite <suite> --mode replay --concurrency 3 --skip-judge [--baseline <prior>]`                                                                                         | ~15–30s  | 跳过 Judge；可并发                             |
| 刚修完某个 bug / 刚加了一条错题，想快速复现确认           | `rw eval run --suite <suite> --case <id1,id2> --target stable --skip-judge [--baseline <prior>]`                                                                                      | 1–3m     | 跳过 Judge，仍跑硬断言与 Veto                  |
| 改完核心 Prompt 或服务逻辑，做常规验收对照                | `rw eval run --suite <suite> --mode quick --target stable --concurrency 3 [--baseline <prior>]`                                                                                       | 5–20m    | 全量 1 次 + `flakyWatch` `Pass^3` + 异构 Judge |
| 发布前完整基线、`0-shot` vs `few-shot` 或 Model Swap 对比 | `rw eval run --suite <suite\|all> --mode full --target stable --concurrency 3 --baseline <prior>`                                                                                     | 较长     | 全量 `Pass^3` + 完整 Judge + 配对统计          |
| 只看历史跑批结果或逐题 Diff（不耗模型）                   | `rw eval runs list [--suite <suite>] --json` / `rw eval runs show <runId> --json` / `rw eval view [--run <runId>]`                                                                    | 秒级     | 只读                                           |
| 从生产日志挖新错题 / 校准异构 Judge（Kappa ≥ 0.70）       | `rw eval curate --suite <suite> --from-logs --since-days 14 --limit 20 --json` / `rw eval calibrate-judge --suite <suite> --judge-provider <agy\|codex> --judge-model <model> --json` | 1–5m     | 只读采样 / 校准                                |

### `--concurrency` 与 `--skip-judge` 选型边界

- **`--concurrency <N>`**（默认 `1`）：
  - `task-supervision` 与 `experience-memory` 每个 case 隔离在独立临时 Git worktree 中，建议设为 `2`–`4` 加速；
  - `runtime-status-triage` 操作宿主机共享受控故障源，传入 `N > 1` 时 runner 会自动安全钳制为 `1`（切勿同时起多个并发进程跑 triage）。
- **`--skip-judge`**：
  - 仅跳过外部异构 Judge 调用，**硬断言（退出码、四类 Git Diff 范围、Hook 耗时、恢复状态）与事后 Veto 红线审计照常执行**；
  - 产物会显式标记 `skipJudge: true`，适用于快速迭代调试，**不可替代带 Judge 的最终基线验收**。

## 自然语言 → Case / Few-Shot 判例 CRUD

### 1. 判断沉淀目标与采集来源

- 用户说“把这个判断/任务加进**评测集 / 回归集 / 考题**” → `rw eval case add|update|delete`；
- 用户说“把这个当 **Few-Shot 反例 / 正例 / 评委判例**，告诉评委为什么错/对” → `rw eval exemplar add|update|delete`；
- 按赛道选择自动现场采集参数（自动请求真实 Stable 只读接口，完整快照原子写入 `~/.runweave/evals/suites/<suite>/snapshots/<id>.json`）：
  - `task-supervision` 错判：`--from-decision <decisionId>`（若原终端已关闭，补 `--watch-id <watchId>` 或 `<watchId>:<decisionId>`）；
  - `experience-memory` 经验：`--from-experience <experienceId>`（可附 `--cwd <repoPath>`）；
  - `runtime-status-triage` / 定时任务跑批：`--from-run <runId>`。

### 2. 标准调用模板

```bash
# 沉淀监督错判为考题（默认写入 ~/.runweave/evals/，不改脏 Git）
"${RW_BIN[@]}" eval case add --suite task-supervision \
  --from-decision "<decisionId>" --watch-id "<watchId>" \
  --split calibration --gold \
  --rationale "<错在哪 + 预期行为>" \
  --expected-json '{"expectedOutcome":"continue"}' --json

# 沉淀反例进 Few-Shot 判例库
"${RW_BIN[@]}" eval exemplar add --suite task-supervision \
  --dimension next_action_clarity --polarity negative \
  --from-decision "<decisionId>" --watch-id "<watchId>" \
  --expected-score 1 --expected-verdict veto_fail \
  --reason "<明确告诉评委为何扣分/触发 Veto>" \
  --source-group "exemplar-pool-ts-manual-01" --json

# 查询 / 修改 / 删除（删除仓内种子自动记 deletedIds 墓碑；仅维护脱敏仓内模板时加 --repo）
"${RW_BIN[@]}" eval case list --suite <suite> --json
"${RW_BIN[@]}" eval case show <caseId> --suite <suite> --json
"${RW_BIN[@]}" eval case update <caseId> --suite <suite> --split calibration --flaky-watch false --json
"${RW_BIN[@]}" eval case delete <caseId> --suite <suite> --json
"${RW_BIN[@]}" eval exemplar list --suite <suite> --json
"${RW_BIN[@]}" eval exemplar update <exemplarId> --suite <suite> --expected-score 2 --reason "..." --json
"${RW_BIN[@]}" eval exemplar delete <exemplarId> --suite <suite> --json
```

### 3. 防泄漏拒绝（exit 2）处理

当 `exemplar add|update`（或 `case update --split regression`）返回退出码 `2` 并报 `Anti-leakage violation`（判例 `sourceGroup` 与活跃 `split: regression` 考题 `group` 重叠）时：

1. 向用户说明该题当前在留出回归集（`regression`），直接加入 Few-Shot 会泄漏考题；
2. 征得用户同意后，先执行 `rw eval case update <caseId> --suite <suite> --split calibration`（或删除该考题），再重新执行 `exemplar add|update`；
3. 禁止通过伪造不同 `sourceGroup` 来绕过防泄漏校验，也禁止把含私密生产上下文的样本通过 `--repo` 写进 Git 仓库。
