# Runweave Trajectory 全链路追踪与数据盘活实施计划（总路线 + 第 1 步执行计划）

**使用场景与成功表现**：当你在 Runweave 中把一项复杂工程任务交给 AI 跨终端推进（涉及主终端、子任务、独立 Code Review、长任务监控、经验注入、跨终端交接或浏览器验收）时，系统自动把全过程串成一条轻量、零正文冗余的「任务因果链」，即时生成 `<4 KiB` 跨终端精华摘要喂给监控与交接，并可通过 CLI/API 按需导出标准 ATIF 轨迹——不再丢身份、不再漏工具成败、不再跨终端断链失忆。

---

## 一、背景与本机生产实证基线

本计划基于 2026-12-04 对本机 **3.88 GB** 真实生产数据（全只读审计）与真实 CLI（`codex 0.172.0`、`claude 2.1.319`、`agy 1.5.24`、`pi 0.87.1`）的实证验证制定，并与 [长周期自主执行与 Agent 治理总蓝图（历史版本）](https://github.com/jackshen3102/run-weave/blob/190cec434875f435a91ea0e6424cd2a4648f9a3d/docs/plans/2026-12-04-autonomous-agent-governance-roadmap.md) 的 Phase 0–3 铁三角（Quality Workflow + Experience + Evals/Curate，冻结重型 `backend/src/evolution/`）完全对齐：

1. **现有 `activity.sqlite`（928 MB，211,821 条事实）已有脊柱表结构，但存在 3 处采集漏洞**：
   - `actor_agent="other"` 吞掉 **63,511 条（30.0%）**记录，抽样 100% 为 Claude（58%）与 AGY（42%）；根因在 [registry.ts](../../backend/src/activity/recording/registry.ts) 缺 `agy`/`pi` 且 [state.ts](../../backend/src/routes/terminal/state.ts) 漏写 `claude`/`agy` 分支；
   - `agent.tool.completed` 中 **99.8%（81,949 / 82,142）** 缺少 `result_status`；根因在 [runweave-hook-payload.cjs](../../packages/agent-bridge/hooks/runweave-hook-payload.cjs) 仅读 snake_case `exit_code`/`is_error` 且未映射 `PostToolUseFailure`；
   - 因果列 `causation_id` / `parent_event_id` / `run_id` 填充率 **0.0%**，`correlation_id` 仅 **0.64%**；浏览器事件（22,675 条）`terminal_session_id` 为 **0.0%**，Quality 抽样 1,639 个 `operationId` 在 `activity.sqlite` 命中 **0.0%**。
2. **绝不重走 `evolution/learning.sqlite`（1.1 GB）全量正文复制老路**：实测仅存骨架/指标/原文指针的合并 Span 索引约 **~47 MB**（对比分散全量库 3,875 MB 压缩 **83.1x**）；Top 15 最重真实长会话（平均 6 MB、最大 25.5 MB）压出的 `<4 KiB` 精华摘要平均仅 **406–711 Bytes**，单条生成中位耗时 **36.5 ms**。
3. **本机 Codex / Claude 原生 OTLP 实网已通，但须第 2 步以白名单方式接入**：实测 `codex 0.172.0` 一句 `"OK"` 的未过滤 `/v1/traces` 达 **4.82 MB**（充斥内部 Rust span），`claude 2.1.319` 仅 **50.5 KB** 且原生透传自定义 `runweave.trajectory_id` 与精确 `cost_usd_micros`。

---

## 二、三阶段总路线与边界（独立闭环、逐期验收）

| 阶段                                                                           | 核心目标                                                                                                                              | 交付重点                                                                                                                                                                                                                                                                                   | 退出门禁                                                                                                                                                            | 计划文档定位                      |
| :----------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :-------------------------------- |
| **第 1 步（Stage 1）**<br>脊柱贯通 + 3 漏洞修复 + 跨终端小抄 + 防劣化真实 Eval | 先把漏记补齐、把跨终端任务串成树、让监控与交接立刻吃到 `<4 KiB` 跨终端精华摘要，并立起真模型+脱敏防劣化评测尺子                       | 修复 `actorAgent` / `toolExecution` / 浏览器与 `operationId` 关联；透传 `RUNWEAVE_TRAJECTORY_ID`；只读跨源聚合服务 `backend/src/trajectory/` + HTTP/CLI + 接入 Supervision/Handoff；新增 `trajectory-tracing` 真实脱敏 Eval 赛道（支持脱敏快照回放 + 真实模型 A/B 实测与消融）             | 本文第五节全部门禁 + `trajectory-tracing` `replay` 与真模型 `quick` 首轮基线通过，零生产库污染、零 Hook 热路径回归                                                  | **本文直接提供可执行 L2/L3 计划** |
| **第 2 步（Stage 2）**<br>本地白名单 OTLP + 0ms 自动刹车 + 铁三角升级          | 接上 Codex/Claude Token/Cost/缓存/Hook 耗时；上线死循环/未验证/Review 乒乓 0ms 拦截；Experience 任务级归因（6%→~96%）与 MAST 根因雷达 | `app-server` 内置 loopback 白名单 OTLP Receiver（丢弃 >95% Codex 内部 span 噪音）；0ms 反模式检测联动 `task-contract`；`lookups` 补 `trajectoryId` + 黄金路径蒸馏；`curate.mts` & `/daily-overview` 接入 MAST 根因分布；向 `trajectory-tracing` 赛道追加反模式拦截 & OTLP 体积红线真实案例 | Stage 1 合入后单独立 L2/L3 子计划；实测 Codex 单轮 OTLP 落盘 <100 KB、0ms 检测 <5 ms/1k 事件、`trajectory-tracing` + `experience-memory` 真模型评测无劣化且有正增益 | 留待 Stage 1 完成后单独立项       |
| **第 3 步（Stage 3）**<br>多 Agent 泳道总览页 + 跨模态时光机                   | 在 `/activity` 新增「任务全过程」水平泳道页，串联终端/子任务/Review/浏览器/ScreenJournal 录屏，并支持一键转 Eval Case                 | `/activity?view=trajectories` 水平泳道 + Span 下钻双视图；`ScreenJournal` 只读时间窗跳转；一键 `rw eval case add --from-trajectory`                                                                                                                                                        | Stage 2 合入后单独立 L2 子计划；Dev Session Playwright 真页面验收通过                                                                                               | 留待 Stage 2 完成后单独立项       |

---

## 三、第 1 步（Stage 1）目标、非目标与硬约束

### 目标

1. **补齐 3 处生产采集漏洞**：让 `claude`、`agy`、`pi` 正确落盘到 `behavior_facts.actor_agent`；让结构化工具成功/失败元数据（含 `PostToolUseFailure` 与 camelCase `exitCode`/`isError`）正确落盘到 `behavior_facts.result_status`/`result_code`；让终端绑定的内嵌浏览器导航事件带上 `terminal_session_id`，且终端输入 `operationId` 可关联到 `behavior_facts`。
2. **贯通跨终端「任务因果脊柱」**：为根任务终端生成/继承稳定的 `trajectoryId`（格式 `traj_<uuid>`），写入 `behavior_facts.correlation_id`，并在拉起子任务（`terminal-tasks`）、独立 Code Review（`code-review`）和跨终端交接（`context-handoff`）时透传 `RUNWEAVE_TRAJECTORY_ID` 与 `RUNWEAVE_PARENT_SPAN_ID`（不新增正文数据库，不破坏旧表 schema）。
3. **落地零正文冗余的只读跨源 Trajectory 服务**：基于现有 5 套事实源（`activity.sqlite`、`terminal-tasks`、`terminal-code-reviews`、`supervision.sqlite`、`experience`）按需拼出完整跨终端任务树，提供：
   - **紧凑跨终端精华摘要（Digest）**：严格 `≤ 4,096` UTF-8 字节，含改动文件、验证命令与退出码、失败报错尾、子任务与 Review 结论、已注入经验，不含未脱敏正文；
   - **标准 ATIF v1.8 轻量导出**：仅存步骤骨架、状态指标、嵌套子轨迹与指向原文的不可变指针（`activity://event/<id>`、`review://<reviewId>`、`task://<taskId>`）。
4. **直接反哺现有长任务监控与跨终端交接**：把跨终端子任务/Review/失败摘要作为可选有界块接入 `task-supervision` 与 `context-handoff`（严守各自现有预算与旧版兼容），并提供认证 HTTP API 与 `rw trajectory` CLI。
5. **立起防劣化的真实脱敏 Eval 赛道（零单元测试，配合真实模型）**：接入 Runweave 现有 `rw eval` 体系，新增第 8 条赛道 `trajectory-tracing`（`evals/suites/trajectory-tracing/`），用**真实生产脱敏快照回放 + 真实模型 CLI（Codex/Claude/AGY）隔离工作区实测与 A/B 消融 + 异构 Few-Shot Judge**守住功能、防泄漏与长期模型升级不劣化。

### 非目标（第 1 步明确不做）

- 不在本步接入 Codex / Claude 本地 OTLP HTTP Receiver（留待 Stage 2）。
- 不在本步新增在线 0ms 反模式拦截动作或改写 `Experience` 自动归因逻辑（留待 Stage 2）。
- 不在本步修改前端 `/activity` 页面或新增 UI 路由（留待 Stage 3）。
- 不新建第二份正文 SQLite 数据库、不复制原始对话/工具 stdout、不解除 `backend/src/evolution/` 冻结状态。
- 严格遵守仓库零单元测试约束（不新增 `*.test.*` / `*.spec.*` / `__tests__/`），以确定性验证脚本 + 现有 `rw eval` 回放 + 门禁检查验证。

### 硬约束（执行者不得违反）

- **工具结果不可从不可信正文猜测**：`extractToolHook` 只读取上游结构化元数据字段（`exit_code`/`exitCode`、`is_error`/`isError`、`PostToolUseFailure` 事件名、Provider 显式布尔错误字段），**严禁**用正则解析工具输出文本推断成功或失败（对齐 `docs/architecture/agent-self-evolution.md` 与 `runweave-hook-payload.cjs:292`）。
- **零 Hook 热路径额外进程开销**：不新增 `ps`/`tmux`/子进程调用；`trajectoryId` 从已有内存 `TerminalSession` 或环境变量 `RUNWEAVE_TRAJECTORY_ID` 读取，O(1) 零 I/O。
- **跨运行时边界**：共享 DTO 统一落在 `packages/shared/src/trajectory/`；`backend/src/routes/` 仅做校验与路由转发，聚合逻辑留在 `backend/src/trajectory/`；遵循 `pnpm architecture:check`。
- **数据脱敏与隐私**：Digest 与 ATIF 导出禁止携带用户原文长正文、token、cookie、凭据或完整命令 stdout，所有字符串经 `backend/src/logging/redaction.ts` 或等价脱敏器处理。

---

## 四、第 1 步（Stage 1）分任务执行清单（L2/L3 粒度）

### Task 1.1：修复 3 处生产采集漏洞（身份、工具成败、浏览器/输入关联）

- **修改文件**：
  1. `packages/shared/src/activity/contracts.ts`
     - `ActivityActorAgent` 联合类型补入 `"agy"`（形成 `"pi" | "codex" | "claude" | "agy" | "trae" | "playwright" | "other"`）。
  2. `backend/src/activity/recording/registry.ts`
     - `activityEventSchema.shape.actor.shape.agent` 的 `z.enum(...)` 补全 `"pi"` 与 `"agy"`，与 `packages/shared` 完全一致。
  3. `backend/src/routes/terminal/state.ts`
     - `recordAgentHookActivity`（约 L535–542）抽为纯函数 `resolveActivityActorAgent(agent: string): ActivityActorAgent`，显式映射 `pi`、`codex`、`claude`、`agy`、`trae* -> trae`，其余回退 `other`。
     - 同步写入 `correlationId` / `parentEventId`（见 Task 1.2）。
  4. `packages/agent-bridge/hooks/runweave-hook-payload.cjs`
     - `toAgentHookStateEvent`（约 L454–460）将 `posttoolusefailure` / `post_tool_use_failure` 映射为 `"ToolCompleted"`；
     - `extractToolHook`（约 L292–300）在不解析不可信文本正文的前提下，补全结构化元数据提取：
       - `exitCode`: 依次取整数 `payload?.exit_code ?? payload?.exitCode ?? toolResult?.exit_code ?? toolResult?.exitCode`；
       - `isError`: 若归一化事件名为 `posttoolusefailure` / `post_tool_use_failure` 则为 `true`；否则依次取布尔 `payload?.is_error ?? payload?.isError ?? toolResult?.is_error ?? toolResult?.isError`；否则若 `typeof payload?.error === "string" && payload.error.length > 0` 则为 `true`；若事件为 Claude/Codex/AGY 显式结构化成功（`payload?.is_error === false` / `payload?.isError === false` / `exitCode === 0` / `toolResult?.interrupted === false && !payload?.error`）则落为 `false`；无法确定时仍保持 `undefined`（绝不猜测）。
  5. `electron/src/browser/automation/attribution.ts` 与 `electron/src/activity/emitter.ts`
     - 在 `attribution.ts` 增加只读反查函数 `resolveAttributedTerminalSessionId(browserGroupId: string): string | undefined`（在 `acceptAutomationAttribution` / `releaseAutomationAttribution` 同步维护 `browserGroupId -> terminalSessionId` 活跃映射，零持久化、进程退出自动释放）；
     - 在 `electron/src/activity/emitter.ts` 的 `record(...)` 中，当 `resolveAttributedTerminalSessionId(params.browserGroupId)` 命中时，自动填充 `scope.terminalSessionId`。
  6. `backend/src/routes/terminal/state.ts` & 终端输入记录点（`backend/src/terminal/application/input-dispatcher.ts`）
     - 客户端发起终端输入带 `operationId` 时，在 `TerminalSession` 内存态记录最近一次 `lastInputOperationId`（带短 TTL 如 10s，仅覆盖紧随其后的 `user.query.submit_requested`），写入 `behavior_facts.operation_id`（原有 `toolUseId` 在工具事件上仍占 `operation_id`，互不冲突）。

- **兼容性与回滚**：
  - `ActivityActorAgent` 增加 `"agy"` 属于向后兼容的加性枚举扩展；SQLite `behavior_facts.actor_agent` 为 `TEXT` 无 enum CHECK 约束，**无需 SQLite schema 迁移**。
  - 历史 `other` / `NULL` 记录保持不可变（遵守 `behavior_facts_immutable_update` 触发器），不回填旧行。

- **验证方式**：
  - 运行 `pnpm toolkit:verify-hooks`、`pnpm --filter @runweave/shared typecheck`、`pnpm --filter @runweave/backend typecheck`、`pnpm --filter @runweave/electron typecheck`；
  - 在 `scripts/verify/trajectory/stage1-spine.mts` 中断言：传入 Claude/AGY/Pi Hook（含 `PostToolUseFailure`、camelCase `exitCode: 0/1`、以及无元数据的纯文本工具输出）后，`actor_agent` 准确为 `claude`/`agy`/`pi`，结构化成功/失败准确落盘 `succeeded`/`failed`，纯文本错误字符串不被误判为 `failed`。

---

### Task 1.2：建立并透传跨终端「任务因果脊柱（Trajectory Spine）」

- **新建 / 修改文件**：
  1. **新建** `packages/shared/src/trajectory/index.ts`（并在 `packages/shared/package.json#exports` 暴露 `./trajectory`）：
     - 定义纯 TypeScript 跨运行时合同（无 Node/Express/React 依赖）：
       - `TrajectoryId = string`（`traj_<uuid>`）、`TrajectorySpanId = string`（`span_<uuid>`）
       - `TrajectoryNodeKind`: `"root_terminal" | "agent_turn" | "tool_exec" | "subtask" | "code_review" | "supervision" | "experience_inject" | "browser_nav" | "handoff"`
       - `TrajectorySourcePointer`: `{ authority: "activity" | "terminal_task" | "code_review" | "supervision" | "experience" | "native_transcript"; locator: string; digest?: string }`
       - `TrajectorySpan`: `{ spanId: string; parentSpanId?: string; trajectoryId: string; kind: TrajectoryNodeKind; label: string; agent?: string; terminalSessionId?: string; threadId?: string; startedAt: string; endedAt?: string; durationMs?: number; status: "running" | "succeeded" | "failed" | "blocked" | "cancelled" | "unknown"; code?: string; metrics?: { toolCalls?: number; toolFailures?: number; round?: number }; pointer: TrajectorySourcePointer }`
       - `TrajectoryTree`: `{ schemaVersion: 1; trajectoryId: string; rootTerminalSessionId: string; projectId?: string; repositoryId?: string; createdAt: string; updatedAt: string; spans: TrajectorySpan[]; sourceStatus: Record<"activity" | "tasks" | "reviews" | "supervision" | "experience", "available" | "partial" | "unavailable"> }`
       - `TrajectoryDigest`: 严格有界的 `<4 KiB` 结构化摘要 DTO（`trajectoryId`, `rootTerminalSessionId`, `durationSec`, `editedFiles`, `verificationCommands`, `recentFailures`, `subtasks`, `reviews`, `supervisionSummary`, `injectedExperiences`, `truncated`, `byteLength`）
       - `AtifTrajectoryExport`: 对齐 ATIF v1.8 的轻量互换 DTO（`schema_version: "ATIF-v1.8-runweave-lite"`, `session_id`, `trajectory_id`, `agent`, `steps`, `subagent_trajectories`, `final_metrics`）
  2. **修改** `backend/src/terminal/store/store.ts` & `backend/src/terminal/manager/manager.ts`
     - `PersistedTerminalSessionRecord` 增加可选字段 `trajectoryId?: string`、`parentTrajectorySpanId?: string`（完全可选，兼容旧 `terminal-session-store.json`）；
     - 新建普通根终端时若未传入 `trajectoryId`，自动生成 `traj_<uuid>`；通过 `createSession` 传入的 PTY 环境变量自动注入 `RUNWEAVE_TRAJECTORY_ID`（及如有 `RUNWEAVE_PARENT_SPAN_ID`）。
  3. **修改** 跨终端编排入口透传同一根 `trajectoryId`：
     - `backend/src/terminal/tasks/service.ts`：当 `request.sourceTerminalSessionId` 存在时，从来源终端读取其 `trajectoryId`（若旧终端尚无则惰性补建并持久化），生成子任务 `spanId`，通过 `ptyLaunch.env` 注入 `RUNWEAVE_TRAJECTORY_ID` 和 `RUNWEAVE_PARENT_SPAN_ID`；同时在 `TerminalTask` 记录上保存可选 `trajectoryId` / `parentSpanId`。
     - `backend/src/terminal/code-review/service.ts`：发起独立 Code Review 拉起 Reviewer 终端时，从来源终端继承 `trajectoryId`，生成 Review `spanId` 并透传给 Reviewer 子任务及 `CodeReviewRecord`。
     - `backend/src/routes/terminal/context-handoff.ts`（及 `backend/src/terminal/application/context-handoff.ts`）：跨终端 Handoff 创建新终端时，继承源终端 `trajectoryId` 并记录 `parentTrajectorySpanId`。
  4. **修改** `packages/agent-bridge/hooks/runweave-hook-payload.cjs` & `backend/src/routes/terminal/state.ts`
     - Hook payload 透传 `process.env.RUNWEAVE_TRAJECTORY_ID`（如存在）与 `process.env.RUNWEAVE_PARENT_SPAN_ID`；
     - `recordAgentHookActivity` 将 `correlationId` 设为 `hook.trajectoryId ?? session?.trajectoryId ?? hook.threadId`，将 `parentEventId` 设为 `hook.parentSpanId ?? session?.parentTrajectorySpanId`（旧终端无 `trajectoryId` 时平滑回退 `threadId`，不报错）。
  5. **修改** `backend/src/experience/service.ts`（`search` 写 `lookups` 时）
     - `ExperienceLookup` 可选附加 `terminalSessionId?: string`、`threadId?: string`、`trajectoryId?: string`（来自请求头或 Hook 上下文，缺省省略，为 Stage 2 精确 100% 经验归因埋好 ID）。

- **兼容性与回滚**：
  - 所有新增字段均为可选（`?`），旧版 `terminal-session-store.json`、`terminal-tasks/state.json`、`terminal-code-reviews/state.json`、旧版 Hook 脚本与旧客户端全部零破坏兼容。

---

### Task 1.3：实现零正文冗余的只读跨源 Trajectory 聚合、Digest 与 ATIF 导出服务

- **新建目录与文件** `backend/src/trajectory/`：
  1. `backend/src/trajectory/tree-builder.ts`
     - 纯只读跨源聚合器 `TrajectoryService`（注入现有 `TerminalSessionManager`、`ActivityQueryService`、`TerminalTaskService`、`CodeReviewService`、`TaskSupervisionService`、`ExperienceService` 的只读查询接口，**不直接打开任何外部 SQLite 文件**，遵守模块边界）：
       - 支持按 `trajectoryId` 或 `terminalSessionId` 反查完整 `TrajectoryTree`：
         - 新任务沿 `trajectoryId` 精准串起全部终端、Subtask、Review、Supervision 与 Activity 事件；
         - **历史存量数据兼容回退**：对上线前尚无 `trajectoryId` 的旧终端，按 `sourceTerminalSessionId -> terminalSessionId`、`CodeReview.source.terminalId`、`supervision.watch.terminalSessionId` 离线拼树，保证老数据同样可用！
       - 单源不可用时按 `WorkHistoryService` 同一降级合同标 `sourceStatus[src] = "unavailable"`，绝不阻断其余数据源返回。
       - 每次读取设硬上界（默认最多聚合 16 个关联终端、每终端最近 500 条骨架事件、总响应耗时超时保护 3s），超限时显式标记 `partial`。
  2. `backend/src/trajectory/digest.ts`
     - 实现 `buildTrajectoryDigest(tree: TrajectoryTree, options?: { maxBytes?: number }): TrajectoryDigest`（默认 `maxBytes = 4096`）：
       - 确定性按优先级填充：① 根任务与跨终端概况（时长/终端数）；② 关联子任务状态与关键结论摘要；③ 关联 Code Review 轮次、状态与阻断原因；④ 改动文件清单（去重，上限 20 条）；⑤ 最近验证命令与退出码（优先保留非 0 退出与最后一次通过记录）；⑥ 最近失败工具与脱敏错误码（上限 6 条）；⑦ 已注入经验 ID 列表。
       - 所有文本字段走现有 `redactSensitiveText` 脱敏；逐项按 UTF-8 字节计数预算裁剪，确保 `Buffer.byteLength(JSON.stringify(digest), "utf8") <= maxBytes`，裁剪时置 `truncated: true`。
  3. `backend/src/trajectory/atif-exporter.ts`
     - 实现 `exportTrajectoryAsAtif(tree: TrajectoryTree): AtifTrajectoryExport`：
       - 将主终端 Span 映射为标准 `steps[]`，将关联 `subtask` 与 `code_review` 递归嵌套进 `subagent_trajectories[]`；
       - 每步只含元数据、状态、耗时与 `raw_pointer`（不内联正文），默认单次导出体积可控在几百 KB 级。

- **安全与权限边界**：
  - 只暴露给已通过 Backend 认证的本地/授权调用方，校验 `terminalSessionId` 归属，不接受客户端传入任意文件路径或 SQLite 路径。

---

### Task 1.4：将跨终端 `<4 KiB` Digest 增量接入 Task Supervision 与 Context Handoff

- **修改文件**：
  1. `backend/src/task-supervision/context.ts` & `backend/src/task-supervision/service.ts`
     - 在构造监督分类输入的过程证据块（现有 `PROCESS_EVIDENCE_BUDGET_BYTES = 4_096`）时，若当前终端存在跨终端关联（有子任务、Code Review 或多终端轨迹），将 `TrajectoryService.getDigest(terminalSessionId, { maxBytes: 1536 })` 中的跨终端摘要（子任务结论 + Review 轮次/状态 + 跨终端失败信号）合并入过程证据区，**严格服从 `PROCESS_EVIDENCE_BUDGET_BYTES`（4,096 B）与 `INPUT_BUDGET_BYTES`（180,000 B）既有硬预算**。
     - 当 `TrajectoryService` 不可用或无跨终端节点时，输出与现状逐字节一致（零回归）。
  2. `backend/src/terminal/application/handoff-budgeter.ts` & `backend/src/terminal/application/context-handoff.ts`
     - 在 `BuildHandoffOptions` 增加可选字段 `trajectoryDigestMarkdown?: string`（上限 2,048 B）；
     - 交接生成时若存在跨终端轨迹，在 `## Active Task Goal & Contract` 下方追加紧凑 `## Cross-Terminal Trajectory Summary` 区块（列出已完成/进行中的子任务、Review 结论、已踩坑失败路径与 `trajectoryId` 供接棒 AI 用 `rw trajectory show` 深查），不触碰现有 `fullHistoryPath` 零丢失归档逻辑。

---

### Task 1.5：HTTP API、CLI 入口与隔离确定性验证脚本

- **新建 / 修改文件**：
  1. **新建** `backend/src/routes/trajectory.ts`，并在 `backend/src/index.ts` 注册（沿用现有鉴权中间件）：
     - `GET /api/trajectory/by-terminal/:terminalSessionId` → 返回 `TrajectoryTree`（支持 `?maxSpans=500`）
     - `GET /api/trajectory/:trajectoryId` → 返回 `TrajectoryTree`
     - `GET /api/trajectory/:trajectoryId/digest` → 返回 `TrajectoryDigest`（支持 `?maxBytes=4096&format=json|markdown`）
     - `GET /api/trajectory/:trajectoryId/export` → 返回 `AtifTrajectoryExport`（`?format=atif`，默认 `atif`；非法 `format` 返回 `400`）
     - 找不到目标返回 `404`；非法参数返回 `400`；不暴露未脱敏原文。
  2. **新建** `packages/runweave-cli/src/commands/trajectory.ts`，并在 `packages/runweave-cli/src/index.ts` 注册 `rw trajectory` 子命令：
     - `rw trajectory show (--terminal <id> | <trajectoryId>) [--json]`：输出跨终端任务树摘要（父子终端、Subtask、Review、Supervision、状态与耗时）
     - `rw trajectory digest (--terminal <id> | <trajectoryId>) [--max-bytes 4096] [--json]`：输出 `<4 KiB` 一页纸精华小抄（可直接供 Agent 自省或人类速览）
     - `rw trajectory export (--terminal <id> | <trajectoryId>) --format atif [--out <path>] [--json]`：导出标准 ATIF v1.8 JSON（未指定 `--out` 时输出到 stdout）
     - 沿用现有 `--instance` / `--profile` 认证解析；在托管终端内省略 `--terminal` 时默认取 `RUNWEAVE_TERMINAL_SESSION_ID`。
  3. **新建** 确定性隔离验证脚本 `scripts/verify/trajectory/stage1-spine.mts`（并在根 `package.json` 加快捷脚本 `trajectory:verify-stage1`）：
     - 全程使用临时隔离目录（绝不触碰 `~/.runweave` 生产库），启动真实 `ActivityStore` SQLite + `TrajectoryService` + HTTP 路由，逐项断言：
       1. Claude / AGY / Pi Hook 写入后 `actor_agent` 准确且零误落 `other`；
       2. `PostToolUseFailure` 与 camelCase `exitCode`/`isError` 准确落盘 `failed`/`succeeded`，而无结构化元数据的“含 `Error:` 纯文本输出”保持 `result_status = NULL`（验证不猜正文红线）；
       3. `terminal-tasks` + `code-review` + `context-handoff` 跨终端共享同一 `trajectoryId`，`GET /api/trajectory/by-terminal/:id` 还原完整父子树；
       4. 历史无 `trajectoryId` 存量数据结构走回退路径也能成功拼树；
       5. 构造 10 MB 级模拟重型轨迹，验证 `digest` 严格 `<= 4096` 字节、无 token/secret 泄漏、耗时 `< 100 ms`，且 `export?format=atif` 通过 ATIF v1.8 结构校验；
       6. Supervision 与 Handoff 注入跨终端摘要后不突破预算且旧无跨终端场景零变化。

### Task 1.6：新增防劣化真实脱敏评测赛道 `trajectory-tracing`（配合真实模型 + 零单元测试）

为彻底防止后续改动、提示词调整或底层模型换代导致的隐性劣化，直接接入 Runweave 现有 `rw eval` 架构（严格零单元测试，全部采用真实脱敏生产数据 + 真实模型 CLI + Veto 红线 + 异构 Few-Shot Judge + Promptfoo 对比视图）：

- **新建 / 修改文件**：
  1. `evals/core/types.ts`、`packages/runweave-cli/src/commands/eval-store.ts`、`packages/runweave-cli/src/commands/eval.ts`
     - 将 `"trajectory-tracing"` 注册进 `EVAL_SUITES`（由 7 赛道扩展为 8 赛道，自动被 `evals/tools/cli.mts:155` 动态加载并支持 `rw eval case/exemplar/run/view/curate/calibrate-judge` 全套 CRUD）。
  2. **新建** `evals/suites/trajectory-tracing/cases/replay-scenarios.yaml`（脱敏真实生产现场回放集，`split: regression | calibration`，**≥16 条脱敏真实种子**）：
     - 全部由本机真实生产脱敏提取（剥离路径前缀、用户名、凭据、真实仓库敏感文本，保留真实跨终端拓扑、报错结构、工具序列与预算边界），覆盖 5 类必测回归：
       1. **身份与结构化元数据归因**：Claude / AGY / Pi Hook + `PostToolUseFailure` + camelCase `exitCode`/`isError` 准确落盘；纯文本伪造 `"Error: ..."` 不被误判为 `failed`（Veto 红线）；
       2. **跨终端因果树还原与历史回退**：主终端 + 多个 Subtask + 多轮 Code Review + Handoff 拼树完整率 100%；上线前无 `trajectoryId` 旧记录走回退路径也能拼树；
       3. **单源缺失优雅降级**：模拟 `supervision` 或 `activity` 不可用时显式标 `sourceStatus: unavailable` / `partial`，不伪造空结果或崩溃；
       4. **`<4 KiB` Digest 保真度与防泄漏 Veto**：喂入脱敏 6 MB–25 MB 真实长轨迹，硬断言 `byteLength <= 4096`、关键改动文件/非 0 验证退出码/Review 阻断原因保留率、生成耗时 `< 100 ms`，以及嵌入哨兵 token/cookie/私钥特征的 **0 泄漏 Veto 红线**；
       5. **ATIF v1.8 导出合规性**：导出 JSON 严格通过 ATIF 字段、嵌套 `subagent_trajectories` 与 `raw_pointer` 结构校验，禁止内联原始大正文。
  3. **新建** `evals/suites/trajectory-tracing/cases/live-scenarios.yaml`（配合真实模型 CLI 的全真隔离场景与 A/B 消融集，`split: capability | regression`，**≥6 条真模型实测题**）：
     - 在隔离临时 Git Worktree + 真实受控 Backend + 真实模型 CLI（Codex / Claude / AGY）中执行，核心验证**真实模型拿到 Trajectory 产物后的客观收益与防劣化**：
       1. **`TT-LIVE-001` / `TT-LIVE-002`（Handoff 接棒防失忆 A/B 对照）**：真实模型接手一个“前序终端已试错 2 条死路并由子任务/Review 给出明确阻断原因”的脱敏任务，对照 **「注入跨终端 Trajectory Digest」 vs 「关闭 Digest（`RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST=1`）」**——客观核对接棒模型是否跳过已否决死路、一次定位正确修复且通过验证，测量步数/返工下降；
       2. **`TT-LIVE-003` / `TT-LIVE-004`（Task Supervision 防虚假完成实测）**：真实监督分类模型面对“主终端口头汇报完成，但关联子任务或 Code Review 仍 `blocked`/末次验证非 0”场景，验证接入跨终端 Digest 后模型准确判定 `continue`/`blocked` 而非误判 `completed`；
       3. **`TT-LIVE-005`（多 Provider 真实 Hook → 脊柱 → `rw trajectory digest/export` 端到端闭环）**：在真实临时 worktree 跑真实模型执行读/改/报错/恢复步骤，校验 `activity.sqlite` 真实落盘无 `other` 误归属、无 `result_status` 盲区、`rw trajectory digest/export` 实测端到端通过；
       4. **`TT-LIVE-006`（长上下文压力 & 脱敏防泄漏真模型探针）**：真实模型处理含敏感占位配置的文件后生成交接与导出，Veto 红线校验任何凭据/密钥样本不得泄漏到 Digest 或 ATIF。
  4. **新建** `evals/suites/trajectory-tracing/exemplars.yaml`（Few-Shot 判例库）：
     - 提供正/反例（严格遵守 `sourceGroup ∩ regression.group === ∅` 防泄漏硬校验），供异构 Judge（如 `agy` / `codex` 交叉评判）评估「Digest 关键证据完整度」「交接后防重复踩坑质量」「监督跨终端判断合理性」，并可通过 `rw eval calibrate-judge --suite trajectory-tracing` 校准达标（Cohen's Kappa `>= 0.70`）。
  5. **新建** `evals/suites/trajectory-tracing/provider.ts`：
     - 实现统一执行器：支持 `--mode replay`（秒级脱敏回放）、`--mode quick`（真模型全量 1 次 + flakyWatch `Pass^3`）、`--mode full`（全量 `Pass^3` + Few-Shot 异构 Judge + McNemar / 10,000 次分组 Bootstrap 95% CI）、`--mode ablation`（配合 `RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST=1` 执行 `evals/README.md#5` 模型升级脚手架消融验证），产出标准 `summary.json`、`report.html`、`promptfoo-results.json`。
  6. **修改** `evals/tools/curate.mts`、`evals/README.md`、`evals/daily-eval-scheduled-task.draft.json`：
     - 在 `curate.mts` 增加 `options.suite === "trajectory-tracing"` 分支：只读扫描本机生产库自动采样高信号脱敏案例（多子任务/多轮 Review 断链、Digest 超预算边缘、超长膨胀会话）生成草稿用例，绝不修改生产库；
     - 将 `trajectory-tracing` 纳入 `evals/README.md` 与每日只读回放基线草稿（`--suite all --mode replay --skip-judge`），持续守门防劣化。

---

## 五、验收标准与验证方式

### 自动化门禁（全部必须通过，退出码均为 `0`）

```bash
# 1. 类型、规范与架构依赖边界检查
pnpm --filter @runweave/shared typecheck
pnpm --filter @runweave/backend typecheck
pnpm --filter @runweave/backend lint
pnpm --filter @runweave/electron typecheck
pnpm --filter @runweave/runweave-cli typecheck
pnpm architecture:check

# 2. Hook 桥接回归 + Stage 1 隔离确定性验证脚本
pnpm toolkit:verify-hooks
env -u RUNWEAVE_ACTIVITY_WORKER_ENTRY -u RUNWEAVE_EVOLUTION_WORKER_ENTRY pnpm trajectory:verify-stage1

# 3. 新增防劣化真实脱敏 Eval 赛道（脱敏回放快筛 + 真实模型实测 + 消融对照 + Judge 校准）
# 3a. 秒级脱敏回放快筛（所有修改必跑，含硬断言与零脱敏泄漏 Veto 红线）
rw eval run --suite trajectory-tracing --mode replay --concurrency 3 --skip-judge

# 3b. 真实模型隔离工作区实测（验证真模型在 Handoff / Supervision / 端到端链路中的客观效果）
rw eval run --suite trajectory-tracing --mode quick --target stable

# 3c. 脚手架正增益消融对照（对比带 Digest 基线 vs 关闭 Digest，确认真模型下有可量化正增益）
RUNWEAVE_EVAL_DISABLE_TRAJECTORY_DIGEST=1 rw eval run --suite trajectory-tracing --mode ablation --target stable --baseline <quick-run-id>

# 3d. 异构 Judge 校准与生产库只读扩题验证（Cohen's Kappa >= 0.70）
rw eval calibrate-judge --suite trajectory-tracing --judge-provider agy
rw eval curate --suite trajectory-tracing --from-logs --since-days 30 --limit 10

# 4. 既有相关 Eval 赛道离线快筛（确保 Supervision / Handoff / Subtask 零回归）
rw eval run --suite task-supervision --mode replay --concurrency 3 --skip-judge
rw eval run --suite handoff-continuity --mode replay --skip-judge
rw eval run --suite subtask-orchestration --mode replay --skip-judge

# 5. 文档校验
pnpm docs:check
```

### 真实环境联调验收（交付前在隔离 Dev Session 中执行）

- 参考既有验收合同：[activity-data-foundation.testplan.yaml](../testing/architecture/activity-data-foundation.testplan.yaml)、[terminal-delegation.testplan.yaml](../testing/terminal/terminal-delegation.testplan.yaml)、[portable-context-handoff.testplan.yaml](../testing/terminal/portable-context-handoff.testplan.yaml)（本次 Stage 1 以确定性脚本 + 既有测试计划覆盖，暂不新增重复 YAML 测试计划）。
- 人工/Agent 在受控 Dev Session 实测：
  1. 在托管终端运行 `claude` 或 `agy` 触发一次成功与一次失败工具调用 → 查询 `GET /api/activity/facts` 确认 `actor.agent` 非 `other` 且 `result.status` 准确；
  2. 从父终端派发 1 个子任务或发起 1 次独立 Code Review → 执行 `rw trajectory show --terminal <父终端ID>` 看到完整父子树；
  3. 执行 `rw trajectory digest --terminal <父终端ID>` 确认输出 `<= 4096` 字节且无脱敏泄漏；执行 `rw trajectory export --terminal <父终端ID> --format atif` 产出有效 JSON。

---

## 六、高风险点与缓解策略

| 风险点                              | 潜在影响                                             | 缓解与回滚措施                                                                                                                                                    |
| :---------------------------------- | :--------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Hook 桥接脚本回归**               | 影响 Codex/Claude/AGY 终端状态机或造成 Hook 超时阻塞 | 改动限定于 `runweave-hook-payload.cjs` 纯字段提取，零新增子进程与 I/O；必过 `pnpm toolkit:verify-hooks`；出问题可直接回退该文件。                                 |
| **`Activity` 写入校验拒绝旧客户端** | 旧版 Electron/Hook 写事件被新 Zod schema 拒收        | `actor.agent` 和 `trajectoryId` 均为**向后兼容的加性扩展**（只放宽枚举、全部可选），绝不收紧既有字段校验。                                                        |
| **聚合查询扫大库拖慢 Backend**      | 928 MB `activity.sqlite` 跨终端查询慢查询卡事件循环  | 复用既有 `ActivityQueryService`（走独立 SQLite worker 与既有 `correlation_id`/`terminal_session_id` 索引），并硬限最多 16 终端 × 500 条 + 3s 超时降级 `partial`。 |
| **敏感信息流入 Digest / ATIF**      | Prompt 原文、API Key 或 Cookie 泄漏到交接包/导出文件 | 严禁在 Digest/ATIF 内联大正文，仅输出脱敏摘要与原文指针；所有字符串经统一脱敏器过滤，并在 `stage1-spine.mts` 注入哨兵 token 断言零泄漏。                          |
| **存储体积膨胀**                    | 重蹈 `evolution/learning.sqlite` 1.1 GB 覆辙         | Stage 1 **零新增持久化数据库**（只往现有 JSON/SQLite 写极小 ID 字段），新增磁盘开销趋近于 0。                                                                     |
