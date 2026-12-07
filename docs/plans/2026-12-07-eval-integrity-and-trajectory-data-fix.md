# Eval 防假测重构与 Trajectory 轨迹数据修复计划

> **一句话目标**：先在评测框架里加上硬门禁，彻底封死“挂真跑/生产回放标签却手写假数据”的漏洞；再修掉线上 Trajectory 的 5 个真实数据 Bug，最后用真 `agy`/`codex` 托管终端把评测和日常巡检重新跑实。

---

## 一、现状：到底出了哪两类问题？

### 1. 评测体系的 3 个漏洞（为什么之前没测出来）

| 漏洞             | 现状表现                                                                                                                                               | 后果                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------ |
| **假真跑**       | `trajectory-tracing` 的 `TT-LIVE-005/006` 标着 `live_terminal`，但代码绕开了 `live-harness.ts`，只是裸调模型后自己 `postHook` 灌入写死的 `claude` 事件 | 即使真实 Hook 彻底断链，用例依然绿         |
| **假生产回放**   | `agy_camelcase_exit_code` 标着 `production_harvest`，实际没有采集文件，只是代码里手写了真实 `agy` 从未发过的 `{ exitCode: 0 }`                         | 测试的是幻想出来的协议，不是线上真实协议   |
| **运行器零校验** | `cli.mts` 直接相信套件返回的 `trials` 和 `passed`；另 `code-review-loop`(3条) 和 `skill-routing`(4条) 仅调 `invokeModelCli` 却标 `live_terminal`       | 漏报用例、复用会话、自填假结果都能直接通过 |

### 2. 本机 Stable 真实 Trajectory 数据的 5 个 Bug

_观测基准：2026-12-06 17:29 ~ 2026-12-07 14:18 CST，`~/.runweave/activity/activity.sqlite` 共 3,469 条事件。_

| #         | 现象                                                                   | 直接原因                                                                                                            |
| --------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **Bug 1** | `agy` 工具调用 **99.6% 是 `unknown`**（885 NULL / 4 失败 / 0 成功）    | `agy` `PostToolUse` 靠读 `transcript.jsonl` 拿结果，但一次读取未刷盘就返回空，且命中 `DONE` 也没设 `isError: false` |
| **Bug 2** | `agy` 提问数膨胀 **~7 倍**（529 次 submit vs 76 次 response）          | `agy` 每次调完工具回模型都触发 `PreInvocation`，旧映射直接把它当成新一轮 `UserPromptSubmit`                         |
| **Bug 3** | `codex` 生命周期事件 `correlation_id` 写了 UUID 而非 `traj_*`（9 条）  | `agent-lifecycle.ts` 硬编码了 `correlationId: threadId`，没取 `session.trajectoryId`                                |
| **Bug 4** | 大轨迹 4 KiB 摘要把已注入经验全裁空（6 → 0），且子 span 时间早于根终端 | 截断时最先删光 `injectedExperiences` 且提取留旧弃新；跨窗口 `handoff`/`supervision` 起点未对齐窗口下界              |
| **Bug 5** | 约一半 `browser.*` 事件未关联轨迹                                      | 仅查当前活跃会话，未区分“后台无终端定时任务”和“刚关闭/重绑的交互终端”                                               |

---

## 二、整体解法（3 条主线）

```mermaid
flowchart TB
  M1["主线 A：封死假评测（Phase 1）<br/>CI 静态禁 mock + 运行器独立核销与裁决 + 独立采集清单"]
  M2["主线 B：修掉 5 个数据 Bug（Phase 2）<br/>agy 工具结果/提问去重 + codex 生命周期 + 摘要/时间序 + 浏览器归属"]
  M3["主线 C：真终端重跑 + 线上巡检（Phase 3 & 4）<br/>重建 TT-LIVE-005/006 真跑 + 真实快照回放 + rw eval audit-reality"]
  M1 --> M2 --> M3
```

### 不做什么（范围边界）

- 不改 `activity.sqlite` 表结构，不修改历史数据（保持只追加、向后兼容）。
- 不新增单元测试文件（遵循全仓零单元测试规则）。
- 不动旧计划 `docs/plans/2026-12-06-core-performance-guardrail-system.md` 和工作区无关改动。
- 不自动发包或更新桌面端/Server。

---

## 三、待你拍板的 3 个选择（默认按推荐项执行）

> [!IMPORTANT]
> 确认这 3 项后即可按计划开工：

1. **`agy` 真实提问去重依据**：按「面板 + 线程 + `transcript.jsonl` 原生 `USER_INPUT` 步骤号」识别新轮次（**推荐**，连续发相同文案也不误杀）；还是仅用分面板输入序号？
2. **存量 `code-review-loop`(3条) 和 `skill-routing`(4条) 仅调模型却标 `live_terminal` 的用例**：本轮先诚实改标为 `live_service` 并修正 runner 硬编码（**推荐**）；还是本轮同步改造成走真实托管终端？
3. **真实数据巡检入口**：同时提供 `pnpm trajectory:audit-live` 和 `rw eval audit-reality` CLI 命令（**推荐**）；还是先只留 npm 脚本？

---

## 四、分步任务清单

### Phase 1：立住 Eval 防假测硬门禁

#### 任务 1.1：让运行器掌管 `live_terminal` 裁决权（禁止套件自报通过）

- **要解决什么**：堵住“漏报试次、`trials: []`、跨试次复用终端、或自填假 `passed: true`”四类绕过。
- **怎么改**：
  1. 套件声明每个 `live_terminal` 用例的预期具名分支（`expectedArms`，如 `["live_terminal"]` 或 A/B 的 `["memory_off", "memory_on"]`）。
  2. 运行器（`cli.mts`）为每个分支签发进程内不可伪造的租约，只接受经 `live-harness.ts` `createLiveTerminal` 真实创建的独占 `sessionId`。
  3. **写 `trials.jsonl` 之前**，运行器按调度清单逐一核销：漏报、重复、跨臂复用一律失败退出码 `2`；且对**全部** `live_terminal` 套件统一核验“本试次时间窗内该会话存在真实 Hook 事实（`observedHookFactCount > 0`）”，防止任何套件开空终端假过；`trajectory-tracing` 在此基础上额外由运行器独立裁定完整工具与轨迹契约。
  4. 顺手修好 `live-harness.ts`：`createTempWorktree` 中途报错自动回滚、`close()` 删除失败不吞错，并封装统一分页查询 `fetchAllActivityFacts` 与隔离 Hook 启动机制（见任务 3.1）。
- **涉及文件**：`evals/core/types.ts`、`evals/core/live-harness.ts`、`evals/tools/cli.mts`、`evals/core/stats.ts`、`evals/core/report.ts`、`evals/core/manifest.ts`。

#### 任务 1.2：加 CI 静态门禁 + 对齐全仓 9 个套件

- **要解决什么**：防止以后再有人在 `evals/suites/` 里私造 Express/`postHook` 假后端，或手写数据冒充 `production_harvest`。
- **怎么改**：
  1. 新增 `scripts/quality/eval-integrity.mjs`（接入 `package.json`、`ci.yml`、`gate.mjs`）：禁止套件导入内部 Hook 路由/自建 `ActivityStore`/`postHook`；要求所有 `live_terminal` 套件走 `live-harness.ts`；要求 `production_harvest` 快照通过**独立采集清单**（`curated-manifest.json`）校验摘要与脱敏。
  2. 对齐存量套件：`code-review-loop`/`skill-routing` 诚实改标 `live_service` & 去掉 runner 硬编码；`task-supervision`/`experience-memory` 透传租约（含 A/B 双臂与 `cloned_prod` 来源核验），保证 9 个套件全绿。
- **涉及文件**：`scripts/quality/eval-integrity.mjs`、`package.json`、`.github/workflows/ci.yml`、`scripts/quality/gate.mjs`、`scripts/quality/gate-matchers.mjs`、以及 4 个存量套件的 YAML/runner。

---

### Phase 2：修掉 Trajectory 5 个真实数据 Bug

#### 任务 2.1：修 `agy` 工具 99.6% `unknown`（绝不盲猜成功）

- **要解决什么**：正常工具落 `succeeded`，延迟刷盘的失败工具不误判为成功。
- **怎么改**：
  1. 先实采一次真实 `agy` 成功/失败工具的 Hook stdin 与 transcript 刷盘时机（**同步实采 `PreInvocation` 与 `USER_INPUT` 写入 `transcript.jsonl` 的刷盘时序**，供任务 2.2 使用）。
  2. `readTranscriptToolOutcome` 增加有界补读（≤ 400ms）；读到 `DONE` 且无非零退出码返回 `isError: false`，读到 `ERROR/FAILED` 或非零退出码返回 `isError: true`；**仍未刷盘则返回 `null` 不盲猜**。
  3. 未刷盘的未决调用在下一条相邻 Hook 回读补发一条带权威结果的追加事实，并在 `span-mappers.ts` 合并同 `toolUseId` 时优先采用非 `unknown` 结果。
  4. **必须构建同步**：执行 `pnpm agents:build` 分发到 Toolkit/Electron 副本，并用 `pnpm toolkit:verify-hooks` 验收。
- **涉及文件**：`packages/agent-bridge/hooks/runweave-hook-payload.cjs`、`runweave-hook-bridge.cjs`、`backend/src/routes/terminal/state-activity.ts`、`backend/src/trajectory/span-mappers.ts`。

#### 任务 2.2：修 `agy` `PreInvocation` 提问膨胀

- **要解决什么**：1 条用户提问只记 1 次 `user.query.submit_requested`，同时不影响终端运行状态和经验注入，也不误杀“2 秒内连续发相同文案”或“并行分屏”。
- **怎么改**：
  1. 从 `agy` `transcript.jsonl` 读取最新 `USER_INPUT` 的 `step_index` 作为 `userInputStepIndex`，端到端打通 DTO → 序列化（含旧 Backend 400 降级）→ 严格 Zod 校验。
  2. 输入槽按面板隔离（不再全会话共享单槽），2 秒旧去重键纳入 `panel` 与 `step`。去重采用 **fail-open 策略（绝不吞掉真实提问）**：`userInputStepIndex` 缺失（未读到）或小于上次值、或该面板刚消费到新输入槽时，一律**照常录制**；**仅当**同一 `(session, panel, thread)` 下 `userInputStepIndex === lastRecordedStepIndex` 且无新输入槽时才跳过内部续跑。
- **涉及文件**：`packages/shared/src/terminal/runtime/events.ts`、`packages/agent-bridge/hooks/{runweave-hook-payload,runweave-hook-bridge,runweave-hook-completion}.cjs`、`backend/src/routes/terminal/{state,state-activity}.ts`、`backend/src/terminal/manager/manager.ts`、`backend/src/terminal/application/input-dispatcher.ts`。

#### 任务 2.3：修 `codex` 生命周期事件 `correlation_id` 写 `threadId`

- **要解决什么**：`agent.lifecycle.observed` 稳定归属 `traj_*`，会话关闭竞态下绝不回退写 UUID。
- **怎么改**：入口取得 `session` 后先同步获取/生成 `traj_*`；拿不到则留空 `correlationId`（保留 `scope.threadId`）。
- **涉及文件**：`backend/src/app-server/handlers/agent-lifecycle.ts`。

#### 任务 2.4：修大轨迹摘要裁空经验 + 跨窗口时间倒挂

- **要解决什么**：4 KiB 摘要至少保留 1 条最新注入经验；任意子 span 起点不早于根起点。
- **怎么改**：
  1. `digest.ts`：精简长绝对路径、过滤 scratch 草稿路径；经验提取改为保留全树最新条目；截断时按 UTF-8 实测字节为至少 1 条最新经验预留空间。
  2. `tree-builder.ts` / `span-mappers.ts` / `graph-scope.ts`：统一 `handoff`、`supervision` 等跨窗口 span 的可见区间（保留原始起点于 `details.originStartedAt`，展示起点不早于 `rootStartedAt` 且 `endedAt >= startedAt`）。
- **涉及文件**：`backend/src/trajectory/{digest,tree-builder,span-mappers,graph-scope}.ts`。

#### 任务 2.5：修 `browser.*` 归属（区分后台无终端任务与关闭/重绑终端）

- **要解决什么**：刚关闭的交互终端残留导航能归属到原轨迹，同时不把后台无终端 Codex 定时任务或旧事件错归给后续重绑终端。
- **怎么改**：按 `browserGroupId` 记录带起止时间的绑定区间表，按事件 `occurredAtMs` 精准匹配；后台无终端定时任务与全局组保持未归属。
- **涉及文件**：`backend/src/trajectory/browser-attribution.ts`、`backend/src/routes/activity/index.ts`。

---

### Phase 3：重建真实 Trajectory 评测 + 同实例巡检命令

#### 任务 3.1：彻底删掉 `trajectory-tracing` 假代码，重建真跑与真实回放

- **要解决什么**：`TT-LIVE-005`（真 `agy`）和 `TT-LIVE-006`（真 `codex`）真正跑在托管终端里，回放用例真正消费脱敏采集文件。
- **怎么改**：
  1. 删除 `provider.ts` 里的 `createIsolatedHookHarness`、`postHook` 和全部假 `production_harvest` 分支。
  2. **隔离注入新版 Hook 与真实断链机制**（零污染本机 Stable）：
     - 正常真跑：在 `createLiveTerminal` 建好的托管 shell 里以 `RUNWEAVE_TOOLKIT_PLUGIN_ROOT="<repoRoot>/plugins/toolkit"` 启动 `agy`/`codex`（已核实 `~/.gemini/config/plugins/toolkit/hooks/hooks.json` 与 `environment.ts` 均优先读该变量），并在 Hook 负载记录实际执行脚本的 `hookBundleSha256` 供核对；
     - 断链负向验收（`disableHooks: true`）：托管 shell 内以 `env -u RUNWEAVE_COMPLETION_HOOK_ENDPOINT -u RUNWEAVE_HOOK_TOKEN` 启动 CLI，真实切断 Hook 上报。
  3. `TT-LIVE-005` 真实启动 `agy` 托管终端做 `read_file` + `run_command`：事实层（翻页读完 `page.facts`）验证 1 次提交、≥1 次响应、两条预期工具事实；Span 层按顶层 `span.agent === "agy"` 验证两条 `succeeded` 且 0 `unknown`。
  4. `TT-LIVE-006` 真实启动 `codex` 托管终端读脱敏哨兵文件：验证真实 `agent.lifecycle.observed` 与 `tool_exec` 均归属 `traj_*` 且导出零泄漏。
  5. 用 `curate.mts` 采集 3 份分层脱敏快照 + 独立 `curated-manifest.json`（`raw_hook` 层另存独立脱敏源文件验证，`activity_facts`/`trajectory_tree` 层支持从源 `activity.sqlite` 重算核验）。
- **涉及文件**：`evals/tools/curate.mts`、`evals/suites/trajectory-tracing/{provider.ts,cases/*.yaml,snapshots/**}`。

#### 任务 3.2：新增同实例真实数据巡检（`pnpm trajectory:audit-live` / `rw eval audit-reality`）

- **要解决什么**：随时用 1 条命令对指定实例（Stable 或 Dev Session）做轨迹数据体检。
- **怎么改**：
  1. 调根路径 `GET /health` 核对实例身份（`serviceInstanceId`/`environment`，`sourceRevision` 可选），绑定**同一实例**的 `activity.sqlite` 与 Backend API（交叉核对会话事实，防跨读 Stable）。
  2. 支持 `--from/--to` 与 `--session-ids`，空窗口报 `NO_DATA_IN_WINDOW`；工具未决率按 `(session, toolUseId)` 取权威完成记录计算（`< 5%`），原始 `NULL` 行单列为延迟指标 `captureLagRatio`。
  3. 同步 `rw eval` 白名单、`EVAL_USAGE` 与 `docs/cli/` 文档。
- **涉及文件**：`evals/tools/trajectory-reality-audit.mts`、`evals/tools/cli.mts`、`packages/runweave-cli/src/commands/eval.ts`、`package.json`、`docs/cli/`。

---

### Phase 4：清理遗留脚本与测试计划

- 更新 `scripts/verify/trajectory/stage1-spine.mts`（移除手写 `{ exitCode: 0 }` 假想断言，对齐新契约）。
- 核查并按需更新 `docs/testing/architecture/activity-data-foundation.testplan.yaml`，运行 `pnpm testplan:validate`。

---

## 五、怎么验收（一眼看懂）

| 验收维度              | 操作 / 命令                                                                                                                                                                                                                                                                      | 预期结果                                                                   |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **改前必红**          | 改动前跑 `pnpm eval:integrity`；对 `2026-12-06~07` 固定窗跑 `pnpm trajectory:audit-live`                                                                                                                                                                                         | 均**必红**，精准报出假 mock、假标签与 5 项数据缺陷                         |
| **防伪负向必红**      | 分别注入：用例返回 `trials: []`、A/B 漏报单臂、并发复用会话、**任意 `live_terminal` 套件开空终端假报 `passed: true`**、`env -u` 切断 Hook 上报、`snapshot.json` 数据+内置摘要一起替换                                                                                            | 全部**必红（exit 2 或用例失败）**；无一放行                                |
| **Hook 分发一致**     | `pnpm agents:build && pnpm toolkit:verify-hooks`                                                                                                                                                                                                                                 | 副本一致通过，真跑记录实际加载的 `hookBundleSha256`                        |
| **全仓基础门禁**      | `pnpm eval:integrity && pnpm quality:no-unit-tests && pnpm lint && pnpm typecheck && pnpm testplan:validate:all && pnpm terminal:verify-state -- --require-zero-expected-fail`                                                                                                   | 全绿，0 失败                                                               |
| **回放与兼容**        | `pnpm --dir backend exec tsx ../scripts/verify/trajectory/stage1-spine.mts`；跑 `trajectory-tracing` replay 及抽跑 `task-supervision`（具名单臂正例）/`code-review-loop`/`skill-routing`/`experience-memory`                                                                     | 全绿，无误杀                                                               |
| **真跑 + 同实例巡检** | 在隔离 Dev Session（或更新后 Stable）跑 `pnpm eval:run -- --suite trajectory-tracing --mode quick --target <同实例>`；随后 `pnpm cli:build` 并对同实例新 `sessionId` 跑 `rw eval audit-reality --target <同实例> --session-ids <id5>,<id6> --require-providers agy,codex --json` | `TT-LIVE-005/006` 全绿；`audit-reality` 返回退出码 `0` 且 7 项不变量全通过 |

---

## 附录：精确技术契约（供执行与审查核对，不干扰主线阅读）

<details>
<summary>展开查看全部接口类型、边界规则与细粒度验收清单</summary>

### A. 运行器租约与落盘前核销契约

- `SuiteModule.resolveExpectedLiveArms(evalCase, options): readonly string[]`：
  - `task-supervision` `live_terminal` → `["live_terminal"]`（与 `live-runner.ts:413` 的 `arm: "live_terminal"` 对齐）；
  - `experience-memory` A/B `live_terminal` → `["memory_off", "memory_on"]`（并发调用 `acquireArmLease("memory_off")` / `acquireArmLease("memory_on")`）；
  - `trajectory-tracing` `live_terminal` → `["live_terminal"]`。
- 非 `live_terminal` 多子项回放用例至少校验 `trials.length >= 1`；所有 `live_terminal` 用例严格 1-to-1 核销 `expectedArms`，漏报合成 `MISSING_SCHEDULED_TRIAL`，多报/重复记 `UNEXPECTED_OR_DUPLICATE_TRIAL`，`executionKind` 不符记 `EXECUTION_KIND_MISMATCH`，无 ledger 记 `INVALID_SYNTHETIC_RUN`，跨试次复用 `sessionId` 记 `LIVE_SESSION_REUSED`。
- **全套件通用最低 Hook 事实门槛**：对**全部** `live_terminal` 套件（含 `task-supervision`、`experience-memory`、`trajectory-tracing`），运行器在落盘前独立调用 `fetchAllActivityFacts(client, { terminalSessionId, from: trialStartedAt })`，校验该会话在本试次窗内存在至少 1 条真实 Hook 事实（`observedHookFactCount > 0`，即 `agent.thread.started` / `user.query.submit_requested` / `agent.tool.*` / `agent.response.observed` 之一），否则记 `NO_LIVE_HOOK_FACTS_OBSERVED`；`trajectory-tracing` 在此基础上额外执行 `evaluateRunnerTrajectoryContract`（不达标记 `RUNNER_ASSERTION_MISMATCH`）。所有错误均在 `appendTrialRecord` 写 `trials.jsonl` 前落判，强制 `passed = false` 且 `cli.mts` 退出码 `2`。
- **隔离 Hook 注入与真实断链**：`runManagedTerminalTrajectoryProbe` 在托管 shell 中以 `RUNWEAVE_TOOLKIT_PLUGIN_ROOT="<repoRoot>/plugins/toolkit"` 启动被测 CLI，确保 Dev Session 真跑直接加载当前 worktree 构建的新 Hook 而零污染全局 `~/.gemini/config/plugins/toolkit/hooks/`（由 `runweave-hook-bridge.cjs` 计算并上报 `hookBundleSha256` 供核对）；`disableHooks: true` 通过 `env -u RUNWEAVE_COMPLETION_HOOK_ENDPOINT -u RUNWEAVE_HOOK_TOKEN` 启动 CLI，真实切断 Hook HTTP 上报。
- `EvalLiveEvidence` 字段：`harnessOrigin: "core-live-harness"`、`backendBaseUrl`、`terminalSessionId`、`trajectoryId?`、`provider?`、`arm?`、`hookBundleSha256?`、`observedFactCount`、`observedHookFactCount`、`observedProducerInstances`、`startedAt`、`verifiedAt`。
- `live-harness.ts` `fetchAllActivityFacts(client, { terminalSessionId, from?, to?, limit: 200 })`：读取 `GET /api/activity/facts` 返回的 `{ facts, asOfActivityOffset, nextCursor? }`，锁定首次 `asOfActivityOffset` 并沿 `cursor=nextCursor` 翻页读完所有 `page.facts`（多页 `limit=2` 场景须单测式脚本验证无漏页）。

### B. 独立采集清单与分层回放验算契约

- 独立清单路径：`evals/suites/trajectory-tracing/snapshots/curated-manifest.json`。
- `captureLayer: "raw_hook"`：保留独立脱敏源 `snapshots/raw-sources/agy-raw-hook-capture.source.json`，清单锚定 `rawSourceRef`、`rawSourceSha256`、`linkedActivityEventIds`、`canonicalPayloadSha256`、`fileSha256`；`curate.mts --verify-snapshots` 核验源摘要、重跑生成摘要，传入 `--activity-db` 时核对 `linkedActivityEventIds` 存在且 `(terminal_session_id, event_name, operation_id)` 匹配。
- `captureLayer: "activity_facts" | "trajectory_tree"`：清单锚定 `sourceEventIds`、`sourceActivityOffsets`、`canonicalPayloadSha256`、`fileSha256`；`curate.mts --verify-snapshots --activity-db <path>` 从源库重提并确定性脱敏核对摘要。
- 既有用例中无本机实采样本的 `Claude`/`Pi` 边界保留 `origin: manual`；`experience-memory` 的 7 条 `cloned_prod` 回放校验真实克隆库路径与摘要。

### C. `userInputStepIndex` 协议与边界契约

- DTO：`packages/shared/src/terminal/runtime/events.ts:502` `AgentHookStateRequest` 增加 `userInputStepIndex?: number`。
- 序列化：`packages/agent-bridge/hooks/runweave-hook-completion.cjs` 写入请求体并将 `"userInputStepIndex"` 加入旧 Backend 400 `legacyFields` 剥离列表。
- 严格校验：`backend/src/routes/terminal/state.ts:86` `agentHookStateSchema` 增加 `userInputStepIndex: z.number().int().min(0).safe().optional()`。
- 分面板与去重：`input-dispatcher.ts` 升级为 `lastInputOperationsByPanel` Map；`state-activity.ts` 2 秒 `buildSemanticDedupKey` 纳入 `panel` 与 `step`，按 `(terminalSessionId, panelId ?? "", threadId ?? "")` 维护 `lastRecordedStepIndex` LRU（512 键）。**Fail-open 规则**：当 `userInputStepIndex` 缺失（`undefined`）、或 `< lastRecordedStepIndex`（新线程/重置）、或刚消费到该面板的新 `inputOperationId`（应对首条 `PreInvocation` 早于 `USER_INPUT` 刷盘）时均**照常录制**；**仅当** `userInputStepIndex === lastRecordedStepIndex` 且无新 `inputOperationId` 时跳过。
- 必须通过真实 `postAgentHook` + `createInternalTerminalAgentHookRouter` 验收：2 秒内快速连续同文提交（`step=7` / `step=11`）记 2 条；`userInputStepIndex` 缺失或 `< last` 时照常录制不吞提交；首条 `PreInvocation` 未刷盘但带新 `inputOperationId` 时照常录制；内部续跑与迟到重投记 0 条；并行 pane 互不覆盖；旧 Backend 400 自动剥离；状态机与经验注入无回归。

### D. `agy` 延迟刷盘、Digest 预留字节、跨窗口时间、浏览器归属与巡检契约

- **`agy` 延迟刷盘**：`readTranscriptToolOutcome` 最多 5 次、总耗时 ≤ 400ms 补读；未匹配返回 `null`；后续相邻 Hook 补发同 `toolUseId` 带权威 `toolExecution` 的追加事实（`state-activity.ts:242` 允许 `previous.hasResult === false && Boolean(result)` 通过 60 秒去重），`span-mappers.ts` 优先取非 `unknown` 结果。必验：延迟到达的非零退出码 `run_command` 与失败 `read_file` 均记 `failed`。
- **`TT-LIVE-005` 事实层 vs Span 层**：事实层按 `fact.actor.agent === "agy"` 与 `fact.payload.toolName`（`read_file`、`run_command`）核验；Span 层按顶层 `span.agent === "agy"` 与 `span.pointer.locator === "activity://event/<eventId>"` 核验两条 `succeeded` span。
- **Digest 保底**：`extractInjectedExperiences` 保留全树最新 `MAX_EXPERIENCES` 条；`maxBytes >= 1024` 且经验非空时按 UTF-8 `measureBytes` 为至少 1 条最新经验 ID 预留空间，先裁其他段，必用超预算 + 多字节 CJK + `> MAX_EXPERIENCES` 样本验证 `byteLength <= 4096 && injectedExperiences.length >= 1`。
- **跨窗口时间**：覆盖 `handoff`/`fork`、`supervision`（按 `updatedAt` 入窗）、`subtask`、`code_review`、`experience_inject`；统一满足 `root.startedAt <= span.startedAt <= (span.endedAt ?? span.startedAt)`。
- **浏览器归属**：按 `browserGroupId` 维护 `{ terminalSessionId, trajectoryId, boundAtMs, unboundAtMs }` 区间表，分别验收后台无终端 Codex 定时任务、已关闭交互终端、重绑定终端与全局组 4 类场景。
- **同实例巡检**：调用根路径 `GET /health`（`backend/src/routes/connection-identity.ts:52`）校验 `serviceInstanceId` / `environment`（`sourceRevision` 可选，缺时标 `"unavailable"`）；显式 `--backend-url` + `--activity-db` 通过会话事实交叉核对防错配；工具未决率按 `(terminal_session_id, COALESCE(operation_id, event_id))` 取权威完成记录计算（`< 5%`），原始行 `NULL` 比例单列为 `captureLagRatio`（用「2 工具、1 直出 + 1 先 NULL 后补录 = 3 行 1 NULL」窗口验证 `unresolvedRatio=0%` 且 `captureLagRatio=33.3%`）。

</details>
