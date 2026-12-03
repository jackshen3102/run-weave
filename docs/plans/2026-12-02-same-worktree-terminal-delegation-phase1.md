# 同工作区子任务自动回传实施计划（Phase 1a：扩展 TerminalTask）

> **使用场景与成功表现**：当用户在 Runweave 终端使用主力 **Codex** 或 **AGY** 处理复杂目标时，主 Agent 可通过新增 `toolkit` Skill 调用扩展后的 `rw terminal task create --deliver-to-source` 与 `send --prompt-file`，在**当前同一 Worktree** 内非阻塞拉起最多 6 个同构/异构 `codex | agy` 子终端分工干活；子终端直接继承既有 `TerminalTask` 的 120s 启动握手、多轮派发与人工接管账本，单轮完成后立即将三段式客观证据回执自动送回无新人工输入的父终端唤醒主 Agent（若绑定后父终端出现新输入或草稿则立即转为 `manual_only` 零终端写入，可通过 `rw terminal task list --source-terminal` 随时回查），并在静默闲置满 30 分钟后自动回收子终端进程。

---

## 1. 分期路线与本期边界（Phase 1a / Phase 1b / 独立 PR）

为避免单次改动横跨五层代码，整体多 Agent 能力拆分为三个独立演进单元，**本计划仅交付第一步（Phase 1a）**：

1. **Phase 1a（本期交付 · 纯后端内核 + CLI + Skill 闭环，零前端改动）**：
   - **不新建平行 `delegate` 命令组、不新建第二套任务状态账本**，直接在现有 `TerminalTask`（`rw terminal task`）上扩展 `--deliver-to-source` 非阻塞首轮派发与单条即时回传、`rw terminal task list --source-terminal` 只读发现、三段式客观回执归档、30 分钟闲置进程回收、带 30 分钟上限的 `task-supervision` 分类前 `skip("delegation_pending")`、活跃 `deliverToSource` 子任务期间拦截 `terminal review` 及精确二级防套娃护栏。
   - 桌面上子终端沿用既有 `relation: "task"` 普通终端 Tab 与来源跳转链接显示（注：Phase 1a 无回收前 UI 提示横幅，若用户仅点开未敲过键的 `supervisor` 子终端 Tab 静默满 30 分钟，会话会被自动回收关闭；敲任意键切入 `control = "human"` 或将 `idleRecycleMinutes` 设为 `0` 即可阻止回收，该行为明确写入 CLI 文档与 Skill）。
2. **Phase 1b（后续独立 PR · 桌面 Web 交互与合批增强）**：
   - 在 Phase 1a 稳定运行后，补齐带最长等待超时上限（`maxBatchWaitSeconds`）的多子任务合批唤醒、桌面顶栏「待送入」胶囊与手动 `deliver-now`（一并定稿 `parent_had_input` 下的轻量提醒呈现）、桌面头部「快捷派发」弹窗、父 Tab 右侧轻折叠角标与关闭父 Tab 时的「一并关闭 / 解绑保留为独立终端（含清除 `session.source` 接口）」确认弹窗。
3. **后续独立 PR（Phase 2 原生 iOS 对齐 & 独立代码 Review 异构选模）**：
   - 原生 iOS 父子归组与胶囊对齐单独交付；独立代码 Review 的异构选模作为无关小 PR 独立推进（设计约束存档于本文 **§8**）。

---

## 2. 用户可见行为、状态矩阵与生命周期契约

### 2.1 状态映射、并发名额与监督等待完备表

子终端自身运行与控制权完全沿用既有 `TerminalTask`（`phase` + `control`），仅在开启 `deliverToSource: true` 的 `TerminalTaskDispatch` 上维护单轮回传状态 `sourceDelivery.state`：

| 对象与状态                                                                                                        | 是否占单父终端并发名额（默认上限 `6`）                                                                                                                                                           | 是否触发父会话 `skip("delegation_pending")`                                             | 状态迁移与业务语义                                                                                                                                                                                                                                                                                                                                                                                                            |
| :---------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **子终端存活判定**：`task.deliverToSource === true` 且 `task.terminalSessionId` 对应的 `TerminalSession` 仍未删除 | **占 1 个名额**（无论处于 `creating / created / starting / ready`、`agent_idle / shell_idle`、启动失败还是 `control === "human"`；仅当子终端被 `rw terminal delete` 或闲置回收删除后才释放名额） | 视在途 `dispatch.sourceDelivery.state` 与运行时长而定（见下）                           | 仅统计 `deliverToSource === true` 子任务（不含 Reviewer 或普通 Dots 任务）；若 `create` 内创建底层会话同步失败（`phase === "unavailable"`），直接清理记录并返回 `503 terminal_unavailable`；超限时 409 返回当前占坑子任务列表                                                                                                                                                                                                 |
| `sourceDelivery.state = "not_ready"`                                                                              | （随子终端存活计）                                                                                                                                                                               | **是（自该轮创建时间起 `<= 30` 分钟内）**；超过 30 分钟自动解除跳过防永久卡死父终端监督 | 该轮 `dispatch`（含 `create` 时立即入账的 `status = "queued"` 首轮派发）尚在等待子终端后台启动握手或轮次执行收口，且未发生启动/执行异常，父面板自绑定后也未发生新人工输入或会话变化                                                                                                                                                                                                                                           |
| `sourceDelivery.state = "pending"`                                                                                | （随子终端存活计）                                                                                                                                                                               | **是**                                                                                  | **本轮结果或后台失败回执已落盘**——包含：① 原生 `turn` 已结束（`completed` 或 `failed`），② **子终端后台启动或 120s 握手失败**（`status = "failed_before_send"`，`outcome = "startup_failed"`），③ **后台首轮写入失败或子进程在轮次收口前异常退出**（`outcome = "dispatch_failed" \| "execution_failed"`）——正等待父面板从 `"busy"`（仅指父 Agent 仍在执行轮次尚未回到 `agent_idle`）恢复为 `"ready"` 后立即单条投递唤醒父终端 |
| `sourceDelivery.state = "writing"`                                                                                | （随子终端存活计）                                                                                                                                                                               | **是**                                                                                  | 已持有父面板 `beginSupervisorDelivery` 独占锁，正在执行 `prompt_paste` 写入                                                                                                                                                                                                                                                                                                                                                   |
| `sourceDelivery.state = "delivered"`                                                                              | （随子终端存活计）                                                                                                                                                                               | **否（退出等待）**                                                                      | 成功回执或后台失败回执已写入父面板（若子终端非运行中且 `control === "supervisor"`，开始计算 30 分钟闲置回收倒计时）                                                                                                                                                                                                                                                                                                           |
| `sourceDelivery.state = "manual_only"`                                                                            | （随子终端存活计）                                                                                                                                                                               | **否（退出等待）**                                                                      | 自动投递已终止（结果保留在回执文件，可通过 `rw terminal task list --source-terminal` 与 `observe` 读取），附精确 `manualReason`（见 §2.2）                                                                                                                                                                                                                                                                                    |

> **`task-supervision` 跳过与恢复规则**：在 `backend/src/task-supervision/reply-processing.ts` 调用分类器前检查当前父会话 `(terminalSessionId, panelId, threadId)` 关联的 `deliverToSource === true` 任务中，是否存在未超 30 分钟上限且 `sourceDelivery.state ∈ { "not_ready", "pending", "writing" }` 的派发；命中则记录 `skip("delegation_pending")` 返回 `ALLOW` 且不扣 `continuationCount`。一旦全部关联派发均已进入 **`delivered` 或 `manual_only`**（或单轮 `not_ready` 已满 30 分钟超时上限），跳过条件立即解除。

### 2.2 父终端草稿/输入判定与 `manual_only` 原因边界

1. **草稿与人工输入统一归为 `"human"`（防 `submit-not-correlated` 历史残留误判）**：
   - 对齐现有 `code-review/delivery.ts`：未提交草稿与已提交新消息均属于 `"human"`，命中时**立即转为 `manual_only ("parent_had_input")` 零终端写入，绝不在 `pending` 等待**。
   - **修复绑定前残留草稿标记误伤（`input-admission.ts:72-81`）**：用户在原生 TUI 逐字敲键回车触发主 Agent 时，因无 `submissions` 关联，`pendingUserInput` 可能在主 Agent 运行期间持续保留为 `true`。因此抽离的通用 `bindSourceReply(manager, options, source, locator, hasHumanControl, { draftCheckMode })` 支持两种模式：
     - `CodeReviewService` 沿用默认 `"strict_current"`（保持既有 `hasPendingTerminalInput` 行为零变更）；
     - `deliverToSource` 子任务使用 `"post_bind_when_running"`：若绑定时刻父面板处于 `agent_running`，仅以 `captureTerminalPaneInput(session, paneId)` 快照为准——**只认绑定之后新产生的任何按键、草稿编辑或粘贴**（一旦 `inputChanged() === true` 立即判 `"human"`）；若绑定时刻父面板本身处于 `agent_idle` 且已有 `hasPendingTerminalInput(session, paneId)`，仍判 `"human"` 保护现存草稿。
2. **`manual_only` 完整原因枚举**：
   - `"parent_had_input"`：派发绑定后父面板发生过人工按键、草稿编辑或新对话输入（Phase 1a 零终端写入；轻量提醒采用顶栏胶囊还是单行提示留待 Phase 1b 定稿）；
   - `"parent_target_changed"`：父面板执行 `/clear` 切换了 `threadId`、切换了 Agent provider 或面板已不可用；
   - `"parent_deleted"`：父终端通过 CLI、Web 或 iOS 被删除（**不连带强杀运行中或含现场的子 `tmux` 终端**，仅将未送达回执置为 `manual_only`）；
   - `"child_human_control"`：用户在子终端敲入普通键盘输入，`task.control` 同步变为 `"human"`，未送达回执立即转为 `manual_only` 且禁用该子终端闲置回收；
   - `"interrupted_or_closed"`：调用了 `rw terminal task interrupt`（或 `turn.status === "interrupted"`）或子终端已被显式删除；
   - `"backend_restarted"` / `"delivery_unknown"`：Backend 重启时 `TerminalTaskStore.initialize()` 将所有 `task.control` 置为 `"human"`，同步将残留 `status === "queued"` 置为 `"failed_before_send"`、残留 `not_ready | pending` 置为 `manual_only ("backend_restarted")`、残留 `writing` 置为 `manual_only ("delivery_unknown")`；此外第 2 轮起由父终端同步调用 `rw terminal task send` 时若 `sendInputToSession` 写入报错，立即将该轮置为 `manual_only ("delivery_unknown")` 并由 CLI 非零退出把错误直接返回给调用方；存活子 `tmux` 终端继续运行、可 `observe` 且不会因闲置定时器被误删。
3. **后台启动、握手与执行失败主动回执通知规则（防止父终端静默空等）**：
   - 凡子终端尚未由人工接管（`task.control === "supervisor"`）且非主动 `interrupt` / 删子终端时，以下后台异常**一律生成三段式失败回执落盘，并将 `dispatch.sourceDelivery.state` 转入 `"pending"` 自动通知父终端**（若父面板已发生人工输入或会话变更则按常规转 `manual_only`）：
     - **后台启动或握手失败（`outcome = "startup_failed"`，`dispatch.status = "failed_before_send"`，证明业务任务单从未写入 PTY）**：① 新建子面板超过 **15s** 未进入 `shell_idle`；② `tasks.start()` 抛错（如 AGY Hook 预检失败、二进制不存在）或产生 `task.error && !task.launchOperationId`；③ 通过 `TMUX_AGENT_PREPARE_EXIT_OPTION` 检测到 `exit:<launchOperationId>:<exitCode>` 启动进程提前退出；④ `task.phase === "unavailable"` 或 `observation.availability === "target_changed"`；⑤ 自创建起超过 **120s** 仍未完成 `RW_TASK_READY_*` 握手进入 `ready + agent_idle`。
     - **后台首轮派发写入失败（`outcome = "dispatch_failed"`）**：子终端就绪后后台自动发送首轮 `0600` 任务单时 `sendInputToSession` 失败（保留 `dispatch.status = "delivery_unknown"` 绝不自动重放，回执写明未确认写入原因）。
     - **轮次执行异常（`outcome = "execution_failed" | "turn_failed"`）**：① 原生 `turn.status === "failed"`；② `dispatch.status === "written"` 超过 **60s** 未匹配原生 `turn` 且子终端不在运行中；③ 子 Agent 进程在原生 `turn` 收口前意外退出（`exit:<launchOperationId>:*`、回落 `shell_idle`、`task.phase === "unavailable"` 或 `target_changed`）。

### 2.3 只读发现入口、闲置回收与名额释放

1. **按父终端列出子任务与回执路径（解决 `/clear` 或 `manual_only` 后找回问题）**：
   - 扩展 `GET /api/terminal/tasks?sourceTerminalSessionId=<id>&deliverToSource=true` 与 `rw terminal task list [--source-terminal <id>] [--deliver-to-source] --json`（在托管终端内传 `--deliver-to-source` 且未显式指定 `--source-terminal` 时，自动取环境变量 `RUNWEAVE_TERMINAL_SESSION_ID`），返回该父终端关联的所有子任务、`terminalSessionId`（及会话是否仍存活）、`phase`、`control` 以及每轮 `dispatch` 的 `status`、`sourceDelivery.state`、`manualReason` 与 `receiptPath`。
   - `terminal-subtask` Skill 明确要求：新会话接手或遇到 `manual_only` / `409 max_active_subtasks_exceeded` 时，先调用 `rw terminal task list --source-terminal "$RUNWEAVE_TERMINAL_SESSION_ID" --deliver-to-source --json` 查看全部历史回执路径并清理已完结/已失败的无用子终端（调用 `rw terminal delete <childTerminalSessionId>` 释放并发名额；对 `control === "human"` 的终端先询问用户，不擅自删除）。
2. **闲置 30 分钟自动回收与回收后追问**：
   - 当 `task.deliverToSource === true`、`task.control === "supervisor"`、子终端处于非运行空闲态（`agent_idle`，或启动失败/进程退出回落的 `shell_idle`）且所有 `dispatches` 的 `sourceDelivery.state` 均已进入 `delivered | manual_only` 连续满 `terminal.task.idleRecycleMinutes`（默认 **30 分钟**，`0` 禁用）时，自动调用 `deleteTerminalSession` 删除子 `tmux` 终端释放内存与并发名额，保留 `TerminalTask` 账本与 `receiptPath` 文件（启动失败的子终端在回收前保留 30 分钟供排障检查现场，主 Agent 也可在收到 `startup_failed` 回执后立即调用 `rw terminal delete` 清理）。
   - 回收后若再次对该 `taskId` 调用 `rw terminal task send`，沿用 `TerminalTaskService.target()` 现有逻辑返回 **`409 terminal_unavailable`**（不隐式重建终端；主 Agent 按需新建 `task` 并引用旧 `receiptPath` 继续）。

### 2.4 同工作区守则、客观回执与精确防冲突/防套娃规则

1. **唯一任务正文与自动任务单约定（无二选一分支）**：
   - CLI 端读取 `--prompt-file <path>`（或 `--stdin` / `--text`），校验 UTF-8 非空且 `<= 64000` 字符后**统一填入请求 `text` 字段**（不设 `promptFileContent`、`useBriefFile` 或 `--brief-file` 开关）。
   - 只要 `task.deliverToSource === true`，Backend 派发每轮 `dispatch` 时**一律自动落盘 `0600` 任务单文件**（`terminal-tasks/<taskId>/<dispatchId>-brief.md`），固定注入：
     - **禁破坏性 Git 与提交操作**：严禁执行 `git reset`、`git checkout`、`git clean`、`git stash`、`git commit`、`git push`；
     - **禁共享环境全局副作用**：严禁擅自执行 `pnpm install`（或修改锁文件）、全仓代码格式化（如 `prettier --write .`）、清理共享构建目录（如 `rm -rf dist`）或启停/抢占共享 Dev Session 端口；
     - **行首 `[NEEDS_DECISION]` 禁弹窗挂起约定**：遇到需求或方案分歧不调用交互式提问框挂起，在最终回复末尾独立行输出 `## [NEEDS_DECISION]` 列出问题并结束本轮（Backend 先剥离 ` ``` ` / `~~~` 代码块，再按 `/^(?:#{1,6}\s+)?\[NEEDS_DECISION\][ \t]*$/m` 精确匹配）；
     - 可选 `verifyCommands` 与 `text` 原文，随后向子终端发送短路径读取指令。
2. **上游三段式客观证据回执（唯一前缀 `[runweave-task-result:<taskId>:<dispatchId>]`，上限 `<= 24 KiB`）**：
   - ① 工作区 Git 快照：当前分支、`HEAD` 短哈希、及明确标注的**「当前共享工作区总未提交文件数: N（全工作区口径，含父终端及其他并行任务改动；本子任务本轮观测到的改动仅以 `actions.editedFiles` 为准）」**；
   - ② 本轮观测动作摘要：调用公共模块 `backend/src/terminal/application/turn-actions-digest.ts` 的 `formatTurnActionsDigest` 格式化该 `turnId` 的 `ConversationTurnActions`（有改动/命令如实列出，纯分析无改动轮次允许为空数组 `[]`）；
   - ③ 子 Agent 末轮净结论（含 `needsDecision` 布尔标记）与 `receiptPath`。
3. **精确拦截范围（绝不误伤 `context-handoff`、`agent-fork`、Dots 任务与 Reviewer 复用）**：
   - **防套娃拦截（仅针对受控子终端）**：按发起方 `terminalSessionId` 在 `TerminalTaskStore` 中反查：
     - 若发起终端属于某个 `deliverToSource === true` 的 `TerminalTask`（即它本身是自动回传子终端），禁止其再次调用 `create` 创建带 `sourceTerminalSessionId / deliverToSource` 的二级子任务（返回 **`403 subtask_nested_forbidden`**）；
     - 若发起终端属于 `deliverToSource === true` 的子终端（或 `session.source?.relation === "code-review"` 的 Reviewer 终端），禁止其在子终端内调用 `rw terminal review start`（返回 **`403 review_from_subtask_forbidden`**）。
     - **经便携上下文交接（`relation: "context-handoff"`）、分叉（`relation: "agent-fork"`）产生的正常主终端，以及普通终端均完全放行，零回退！** 环境变量 `RUNWEAVE_SUBTASK_DEPTH=1` 仅注入 `deliverToSource === true` 子终端供 CLI 侧提前快速提示。
   - **父终端发起 `rw terminal review` 时的半成品快照保护（仅统计 `deliverToSource === true` 活跃子任务）**：
     - 在 `CodeReviewService.create()` 捕获快照前，仅筛选 `task.sourceTerminalSessionId === terminalId && task.deliverToSource === true` 且对应子 `TerminalSession` 仍存在的任务；
     - 仅当其中存在满足 **`task.dispatches.some(d => d.sourceDelivery?.state === "not_ready")`、或子终端当前有效状态为 `agent_starting | agent_running`** 的活跃子任务时，返回 **`409 active_child_tasks`**。**Reviewer 自身（`deliverToSource !== true`）与外部 Dots 任务不计入，确保复审与 Dots 流程 100% 正常！**

---

## 3. 接口、配置与非阻塞编排明细

### 3.1 实例配置项（`packages/shared/src/configuration/fields.ts` & `packages/config-node`）

| 配置路径                           | 类型     | 默认值 | 说明                                                                                                                                                                  |
| :--------------------------------- | :------- | :----- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `terminal.task.maxActivePerSource` | `number` | `6`    | 同一 `sourceTerminalSessionId` 下同时存活（子 `TerminalSession` 未删除）的 `deliverToSource` 子任务上限，范围 `1..12`，支持热重载                                     |
| `terminal.task.idleRecycleMinutes` | `number` | `30`   | `deliverToSource` 子任务所有派发已进入 `delivered \| manual_only`、处于 `agent_idle` 且 `control === "supervisor"` 时的自动删除回收分钟数（`0` 禁用，范围 `0..1440`） |

### 3.2 `packages/shared/src/terminal/task.ts` 唯一确定契约

```ts
export type TaskSourceDeliveryState =
  | "not_ready"
  | "pending"
  | "writing"
  | "delivered"
  | "manual_only";

export type TaskSourceDeliveryManualReason =
  | "parent_had_input"
  | "parent_target_changed"
  | "parent_deleted"
  | "child_human_control"
  | "interrupted_or_closed"
  | "backend_restarted"
  | "delivery_unknown";

export type TerminalTaskDispatchStatus =
  | "queued"
  | "failed_before_send"
  | "delivery_unknown"
  | "written"
  | "received";

export type TaskDispatchReceiptOutcome =
  | "completed"
  | "turn_failed"
  | "startup_failed"
  | "dispatch_failed"
  | "execution_failed";

export interface TaskDispatchReceiptSummary {
  outcome: TaskDispatchReceiptOutcome;
  error?: { code: string; message: string } | null;
  git: {
    branch: string | null;
    headCommit: string | null;
    workspaceDirtyFilesCount: number;
  };
  actions: {
    editedFiles: string[];
    commands: ConversationTurnCommandAction[];
  };
  needsDecision: boolean;
  finalSummary: string | null;
  receiptPath: string;
  completedAt: string;
}

export interface TaskDispatchSourceDelivery {
  state: TaskSourceDeliveryState;
  manualReason?: TaskSourceDeliveryManualReason | null;
  attemptedAt?: string | null;
  deliveredAt?: string | null;
  receipt?: TaskDispatchReceiptSummary | null;
}

export interface InitialTerminalTaskDispatch {
  dispatchId: string;
  text: string; // 1..64000 字符
  verifyCommands?: string[];
}
```

- `CreateTerminalTaskRequest` 新增可选：
  - `deliverToSource?: boolean`（当 `deliverToSource === true` 时，**强制要求同时传入 `sourceTerminalSessionId` 与 `initialDispatch`**，否则返回 `400`；**不设独立的 `autoStart` 参数**，避免出现无 `dispatchId` 承载启动失败通知的悬空后台任务；普通非 `deliverToSource` 任务保持现有 `create -> start -> send` 行为零变更）
  - `replyTo?: { panelId?: string; tmuxPaneId?: string }`
  - `initialDispatch?: InitialTerminalTaskDispatch`（在 `create` 成功创建底层会话后，立即作为 `task.dispatches[0]` 原子持久化：`status = "queued"`、`sentAt = null`、`sourceDelivery = { state: "not_ready" }`，**`POST /api/terminal/tasks` 不等待 120s 握手立即返回**；若 `createTerminalSession` 在 `create` 内同步失败致 `phase === "unavailable"`，直接清理并返回 `503 terminal_unavailable`。后台 `source-delivery` 随后推进 `start` 与 120s 握手：就绪则落盘 `0600` 任务单发送 `dispatches[0]`，启动/握手/首轮发送失败则直接落盘失败回执并转 `sourceDelivery.state = "pending"` 唤醒父终端）
- `SendTerminalTaskRequest` 新增可选：
  - `verifyCommands?: string[]`
  - `replyTo?: { panelId?: string; tmuxPaneId?: string }`（当 `task.deliverToSource === true` 时刷新本轮来源回传绑定基线）
- `TerminalTask` 新增可选：`deliverToSource?: boolean`、`sourceReplyTarget?: { panelId: string | null; threadId: string } | null`、`idleRecycleAt?: string | null`。
- `TerminalTaskDispatch`：`status` 扩展为 `TerminalTaskDispatchStatus`（`sentAt: string | null`），新增可选 `createdAt?: string`、`sourceDelivery?: TaskDispatchSourceDelivery`、`briefPath?: string`。

### 3.3 `rw terminal task` CLI 命令扩展

```bash
# 1. 非阻塞一键创建 + 后台自动启动 + 首轮派发入账（--deliver-to-source 必填 --dispatch-id 与任务正文，立即返回）
rw terminal task create <taskId> \
  --deliver-to-source [--source-terminal <id>] [--panel-id <id>] \
  [--project-id <id>] [--cwd <dir>] \
  --goal "<简短职责目标>" \
  [--agent-profile <id>] [--provider codex|agy] [--model <m>] [--effort <e>] \
  --dispatch-id <id> (--prompt-file <path> | --stdin | --text "<text>") [--verify "<cmd>"] --json

# 2. 按父终端过滤列出子任务、存活状态与各轮回执路径（/clear 或 manual_only 后找回与清理入口）
rw terminal task list [--source-terminal <id>] [--deliver-to-source] --json

# 3. 多轮追问（CLI 读取 --prompt-file 填入 text，Backend 对 deliverToSource 任务自动生成新一轮 0600 任务单）
rw terminal task send <taskId> --revision <rev> --dispatch-id <roundId> \
  (--prompt-file <path> | --stdin | --text "<text>") [--verify "<cmd>"] [--panel-id <id>] --json
```

---

## 4. 修改与新增文件范围及职责

### 4.1 协议与配置层

- **修改** `packages/shared/src/terminal/task.ts`：新增确定性 `deliverToSource`、`InitialTerminalTaskDispatch`、`TaskDispatchSourceDelivery` 类型。
- **修改** `packages/shared/src/configuration/fields.ts`、`packages/config-node/src/validation.ts`：注册 `terminal.task.maxActivePerSource` 与 `terminal.task.idleRecycleMinutes`。

### 4.2 Backend 层

- **新建公共动作摘要模块** `backend/src/terminal/application/turn-actions-digest.ts`：从 `backend/src/side-chat/context-builder.ts` 下沉纯函数 `formatTurnActionsDigest`，修改 `side-chat/context-builder.ts` 改为引用该公共模块，避免 `terminal/tasks` 跨模块依赖 `side-chat`。
- **新建共用回传模块** `backend/src/terminal/source-reply/index.ts`：从 `backend/src/terminal/code-review/delivery.ts` 抽离通用的 `readSourceBinding`、`bindSourceReply`（支持 `"strict_current"` 与 `"post_bind_when_running"` 草稿模式）及 `writeToSourceConversation`；修改 `code-review/delivery.ts` 以 `"strict_current"` 模式无损复用。
- **新建** `backend/src/terminal/tasks/receipt.ts`：生成 `0600` 任务单（含双禁令与 `[NEEDS_DECISION]` 约定）、剥离代码块匹配行首 `[NEEDS_DECISION]`、采集工作区 Git 快照与 `ConversationTurnActions`（调用 `turn-actions-digest.ts`）落盘正常完成及 `startup_failed / dispatch_failed / execution_failed / turn_failed` 回执 JSON。
- **新建** `backend/src/terminal/tasks/source-delivery.ts`：订阅 `TerminalEventService` 异步推进 `deliverToSource` 任务的后台 `start`、基于 `TMUX_AGENT_PREPARE_EXIT_OPTION` 与 120s 上限的启动握手观测、`dispatches[0] (status="queued")` 自动首轮派发、启动/握手/执行异常与正常轮次结束回执落盘及单条即时回传、`parent_had_input / parent_deleted / child_human_control` 转 `manual_only`、带 30 分钟上限的 `hasPendingAutoSubtask(target)` 查询，以及 30 分钟闲置子终端回收与停机排空。
- **修改** `backend/src/terminal/tasks/{store,service}.ts` 与 `backend/src/routes/terminal/tasks.ts`：
  - `store.ts`：重启初始化时将残留 `status === "queued"` 置为 `"failed_before_send"`，残留 `not_ready | pending` 置为 `manual_only ("backend_restarted")`、`writing` 置为 `manual_only ("delivery_unknown")`；
  - `service.ts`：支持 `list(sourceTerminalSessionId?, deliverToSource?)` 过滤，按 `deliverToSource === true` 精确执行二级套娃拦截（`403 subtask_nested_forbidden`）、必填 `initialDispatch` 校验、单父存活上限校验（`409 max_active_subtasks_exceeded`，附当前存活子任务清单）与底层会话创建失败同步 `503 terminal_unavailable`，注入 `RUNWEAVE_SUBTASK_DEPTH=1`，登记 `status = "queued"` 首轮派发，以及子终端删除时清理内存观察器；
  - `routes/terminal/tasks.ts`：支持 `GET /tasks?sourceTerminalSessionId=` 查询参数及 `create / send` 新增可选字段校验。
- **修改** `backend/src/terminal/code-review/{service,requirements}.ts`：
  - `service.ts`：仅对 `deliverToSource === true` 子终端及 `code-review` 终端发起的 Review 返回 `403 review_from_subtask_forbidden`（放行 `context-handoff` / `agent-fork`）；仅在存在运行中 `deliverToSource === true` 子任务时返回 `409 active_child_tasks`（放行 Reviewer 自身与 Dots 任务）；
  - `requirements.ts`：排除 `[runweave-task-result:` 前缀消息。
- **修改** `backend/src/task-supervision/{reply-processing,service,context}.ts`、`backend/src/terminal/application/agent-hook-processor.ts`、`backend/src/experience/proactive-injector.ts`、`backend/src/bootstrap/runtime-services.ts`：接入 `skip("delegation_pending")`、四处系统前缀排除与服务生命周期装配。

### 4.3 CLI、Toolkit Skill 与文档层

- **修改** `packages/runweave-cli/src/commands/terminal-task.ts` 与 `packages/runweave-cli/src/client/terminal-http-client.ts`：扩展 `create`（`--deliver-to-source`、`--panel-id`、`--dispatch-id`、`--prompt-file`、`--verify`，托管终端自动补齐 `source-terminal / project-id / cwd / tmuxPaneId`）、`list`（`--source-terminal`）、`send`（`--prompt-file`、`--verify`、`--panel-id`）。
- **新建** `plugins/toolkit/skills/terminal-subtask/SKILL.md` 并更新 `plugins/toolkit/skills/subagent-split-check/SKILL.md`：写明拆分子任务准则、非阻塞 `create --deliver-to-source --prompt-file` 后立即结束本轮等唤醒、新对话或 `manual_only` 时用 `list --source-terminal` 查 `receiptPath`、名额满时清理已完成/已失败子终端（不擅删 `human` 终端）、以及 30 分钟无提示自动回收与 `409 terminal_unavailable` 续建规程。
- **更新** `docs/cli/terminal-task-control.md`：同步完整新参数、状态表、闲置回收行为与门禁说明。

---

## 5. 分步实施任务与必跑验证

- [ ] **Task 1：共享合同、配置键、`turn-actions-digest` 下沉与 `source-reply` 抽取**
  - 完成 `packages/shared`、`packages/config-node`、`turn-actions-digest.ts` 与 `source-reply/index.ts`，让 `side-chat` 与 `code-review` 无损切换并验证依赖方向干净。
  - 验证：`pnpm --filter @runweave/shared typecheck && pnpm --filter @runweave/config-node typecheck && pnpm --filter @runweave/backend typecheck && pnpm architecture:check`
- [ ] **Task 2：`TerminalTask` 非阻塞派发、单条即时回传、防误拦门禁与带上限监督跳过**
  - 完成 `tasks/{store,service,receipt,source-delivery}.ts`、路由、`code-review` 精确门禁、`task-supervision` `skip("delegation_pending")`（含 30m 超时解绑）与四处系统前缀过滤。
  - 验证：`pnpm --filter @runweave/backend typecheck && pnpm --filter @runweave/backend lint && pnpm architecture:check && pnpm backend:verify-lifecycle`
- [ ] **Task 3：`rw terminal task` CLI 增强、`terminal-subtask` Skill 与活文档更新**
  - 完成 CLI `create / list / send` 增强、Skill 编写与 `docs/cli/terminal-task-control.md` 更新。
  - 验证：`pnpm --filter @runweave/cli typecheck && pnpm --filter @runweave/cli lint && pnpm cli:build && pnpm context:budget && pnpm docs:check`
- [ ] **Task 4：隔离环境必跑行为验收（强制执行）**
  - 在自有隔离 Backend、临时 Git 仓库与测试终端中，**逐条实际执行并通过** [docs/testing/terminal/terminal-delegation.testplan.yaml](../testing/terminal/terminal-delegation.testplan.yaml) 中全部 `required: true` 用例（`TASKDEL-001` ～ `TASKDEL-013`），收集真实命令输出与回执产物证据。

---

## 6. 高风险点与回滚保障

1. **杜绝误拦正常主终端与外部任务**：防套娃与 `409 active_child_tasks` 均严格按 `TerminalTaskStore` 中 `deliverToSource === true` 判定，`context-handoff`、`agent-fork`、Reviewer 复审及普通 Dots 任务零受影响。
2. **杜绝残留草稿误判与永久卡死监督**：`post_bind_when_running` 模式隔离绑定前 `submit-not-correlated` 陈旧草稿标记，同时保证绑定后任何新按键/草稿立即转 `manual_only`；`not_ready` 满 30 分钟自动解除 `skip("delegation_pending")` 防父终端监督永久挂起。
3. **后台启动失败必达与非阻塞并发**：`create --deliver-to-source` 立即入账 `status = "queued"` 首轮派发并秒级返回，后台无论 `start` 报错、`TMUX_AGENT_PREPARE_EXIT_OPTION` 进程退出还是 120s 握手超时，均自动生成 `startup_failed` 回执经 `pending` 唤醒父终端，绝不静默丢通知；全部新增字段向后兼容，回滚安全。

---

## 7. 验收标准与验证命令

```bash
pnpm testplan:validate docs/testing/terminal/terminal-delegation.testplan.yaml
pnpm docs:check
pnpm context:budget
pnpm --filter @runweave/shared typecheck
pnpm --filter @runweave/config-node typecheck
pnpm --filter @runweave/backend typecheck
pnpm --filter @runweave/backend lint
pnpm --filter @runweave/cli typecheck
pnpm --filter @runweave/cli lint
pnpm cli:build
pnpm architecture:check
pnpm backend:verify-lifecycle
```

配套必跑行为测试计划：[docs/testing/terminal/terminal-delegation.testplan.yaml](../testing/terminal/terminal-delegation.testplan.yaml)。

---

## 8. 附：已拆出后续独立 PR 的「独立代码 Review 异构选模」设计记录

1. **明确优先级链**：`显式指定（--agent-profile / --provider） > 同一未结项 open case 的既有 Reviewer（continuing === true） > agents.defaults.codeReviewProfileId > 异构优先规则 > 默认回退 codex`。
2. **默认策略候选（待该独立 PR 定稿）**：候选一为默认关闭（`false`）；候选二为仅在未配置 `codeReviewProfileId` 时按开关生效，避免升级静默改变现有用户预期。
3. **旧轮次复审兼容（`code-review/service.ts:150-162`）**：`continuing === true` 且未显式覆盖参数时沿用原 `reviewerProvider / reviewerProfileId`，防止误抛 `409 review_in_progress` 或丢失原 Reviewer 复用。
4. **多预设消歧**：存在多个匹配目标异构 provider 的 `agents.profiles` 时不猜选，未显式指明预设时直接使用裸目标 `provider`（`profileId = null`）。
5. **统一命名**：统一使用 `heterogeneous` 命名族（`agents.defaults.codeReviewHeterogeneous`、请求 `heterogeneous?: boolean`、CLI `--heterogeneous` / `--no-heterogeneous`）。
