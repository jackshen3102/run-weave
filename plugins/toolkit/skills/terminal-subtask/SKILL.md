---
name: terminal-subtask
description: 在 Runweave 托管终端同 Worktree 非阻塞派发 codex/agy 子任务、接收自动回执、三角色协同与清理。
---

# 同工作区终端子任务派发（`rw terminal task --deliver-to-source`）

当主 Agent 运行在 Runweave 托管终端（存在 `RUNWEAVE_TERMINAL_SESSION_ID`）且需要在**当前同一 Worktree** 内拉起独立 `codex` 或 `agy` 子终端并行处理大输出调查、跨 CLI 协作、三角色分工或边界清晰的子模块时使用本技能。独立代码审查仍走 [review-agent](../review-agent/SKILL.md)，不得用子任务代替最终独立代码 Review。

## 三角色协同（主 Agent 协调 + Reviewer 审计划/代码 + Worker 开发）

用户要求采用「主 Agent 协调、Worker 开发、Reviewer 审计划与代码」模式时，按三阶段事件驱动推进（每派发完立即结束当前轮，绝不轮询）：

1. **阶段 1 · 方案计划与 Plan Review**：主 Agent 先落盘书面计划（如 `docs/plans/<date>-<topic>.md`），再派发一个**只读**子任务作为 Plan Reviewer（可指定异构 `--agent-profile` / `--model`，提示文件明确零文件修改）审查方案；收到自动回执后采纳修订定稿。
2. **阶段 2 · Worker 开发与热复用**：主 Agent 按互不冲突的文件边界派发 Worker 子任务（带 `--verify "<自检命令>"`）开发实现；收到回执后复核验收。同一 Worker 需局部返工或追问时，优先通过 `rw terminal task send --revision ...` **复用原热终端**（避免新建子终端约 25–33s 的冷启动握手开销）。
3. **阶段 3 · 独立 Code Review 闭环**：待所有子任务收口回到空闲并完成本地复核后，调用 `rw terminal review start --request-id <新UUID> --json` 发起独立代码 Review（遵循 [review-agent](../review-agent/SKILL.md)，拿到 `reviewId` 且 `resultDelivery=source_conversation` 后立即结束本轮等自动回传）；仅对回传的 P0/P1 修复（必要时复用 Worker `send`）并复审，无 P0/P1 即交付。

## 同工作区边界与文件切分

所有子任务与父终端共享同一 Worktree，分派前必须划清读写边界：

- **文件独占切分**：并行子任务之间、父终端与子任务之间严禁同时编辑同一文件。只读调研任务明确声明零文件写入。
- **共享环境禁令（Backend 自动写入 `0600` 任务单）**：子终端严禁执行 `git reset`、`git checkout`、`git clean`、`git stash`、`git commit`、`git push`，严禁执行 `pnpm install`（或改锁文件）、全仓格式化（如 `prettier --write .`）、`rm -rf dist` 或启停共享 Dev Session 端口。
- **精确门禁**：
  - 已处于 `deliverToSource` 子终端内（`RUNWEAVE_SUBTASK_DEPTH=1`）时，禁止再次创建二级 `--deliver-to-source` 子任务（`403 subtask_nested_forbidden`）或发起 `rw terminal review start`（`403 review_from_subtask_forbidden`）；经 `context-handoff` 或 `agent-fork` 产生的主终端不受限制。
  - 父终端存在尚在启动或运行中的 `deliverToSource` 子任务时，不要提前调用 `rw terminal review start`（会返回 `409 active_child_tasks` 防止捕获半成品快照），待全部子任务回到空闲收口后再发起 Review。

## 非阻塞派发与结束当前轮等待唤醒

1. **编写独立任务提示文件**：将子任务目标、独占可改文件清单、禁改范围、上下文路径与完成条件写入临时 UTF-8 提示文件（如 `/tmp/rw-subtask-<taskId>-r1.md`，非空且 `<= 64000` 字符，不要写入仓库受跟踪目录）。无需手工拼写 Git/全局禁令或 `[NEEDS_DECISION]` 协议，Backend 会自动生成 `0600` 任务单并注入。
2. **调用非阻塞 `create --deliver-to-source`**：

```bash
RW_BIN="${RUNWEAVE_CLI_BIN:-rw}"
"$RW_BIN" terminal task create <taskId> \
  --deliver-to-source \
  --goal "<简短职责目标>" \
  --provider codex \
  --dispatch-id r1 \
  --prompt-file /tmp/rw-subtask-<taskId>-r1.md \
  --verify "<可选最小验证命令>" \
  --json
```

- 在托管终端内省略 `--source-terminal`、`--project-id`、`--cwd` 时，CLI 自动绑定当前 `RUNWEAVE_TERMINAL_SESSION_ID`、所属项目与工作目录及当前面板（`TMUX_PANE` / `RUNWEAVE_TERMINAL_PANEL_ID`）；也可通过 `--agent-profile <id>`、`--provider codex|agy`、`--model <m>`、`--effort <e>` 选择同构或异构执行器。
- `create --deliver-to-source` 会将首轮派发记为 `status: "queued"`（`sourceDelivery.state: "not_ready"`）并**立即返回**，后台异步完成子终端启动、120s 握手与任务单投递（若后台启动或握手失败，也会自动生成 `outcome: "startup_failed"` 回执投递回父终端，不会静默挂起）。

3. **派发后立即结束当前轮**：同一轮内可连续创建多个并行子任务（单父终端默认上限 `6` 个存活子终端），汇报已派发的 `taskId` 后**立即结束当前轮回到空闲**，等待 Backend 自动回传唤醒。**严禁循环调用 `observe` 或 `rw terminal task wait` 阻塞等待**（占住父终端会阻止自动回传写入）。

## 接收回执、处理 `[NEEDS_DECISION]` 与多轮追问

Backend 在父终端空闲且绑定后无新人工输入时，自动写入 `[runweave-task-result:<taskId>:<dispatchId>]` 三段式客观回执（含工作区 Git 快照、观测到的 `actions.editedFiles` / `actions.commands`、子任务末轮净结论、`needsDecision` 与 `receiptPath`）：

- 注意回执中的工作区未提交文件数为**全工作区口径**（含父终端与其他并行任务改动），核对该子任务实际改动以回执 `actions.editedFiles` 与 `receiptPath` 为准。
- 子终端首轮完成后保持 `agent_idle` 热待命。当回执标记 `needsDecision: true`（子任务输出了独立行 `## [NEEDS_DECISION]`）或需在同一子任务上下文继续追问/返工时，先通过 `observe`（或 `list`）读取最新 `task.revision`，写入新提示文件后调用 `send` 并再次结束本轮等待自动回传：

```bash
REV="$("$RW_BIN" terminal task observe <taskId> --json | jq -r '.task.revision')"
"$RW_BIN" terminal task send <taskId> \
  --revision "$REV" \
  --dispatch-id r2 \
  --prompt-file /tmp/rw-subtask-<taskId>-r2.md \
  --verify "<可选验证命令>" \
  --json
```

## `/clear` 或 `manual_only` 后的只读找回

派发绑定后若用户在父终端敲键/留有草稿/发新消息（`parent_had_input`）、父终端 `/clear` 切换会话（`parent_target_changed`）、父终端被删（`parent_deleted`）、用户在子终端敲键接管（`child_human_control`）、中断/关闭（`interrupted_or_closed`）或 Backend 重启（`backend_restarted` / `delivery_unknown`），该轮 `sourceDelivery.state` 会立即转为 `manual_only` 且零终端写入。

接手新会话、用户插话后继续原工作，或发现回传未自动到达时，统一执行：

```bash
"$RW_BIN" terminal task list \
  --source-terminal "$RUNWEAVE_TERMINAL_SESSION_ID" \
  --deliver-to-source \
  --json
```

从返回结果检查各子任务的存活状态、`phase`、`control` 及 `dispatches[].sourceDelivery`（`state`、`manualReason`、`receipt.receiptPath`），直接读取对应 `receiptPath` 文件或运行 `"$RW_BIN" terminal task observe <taskId> --json` 获取完整轮次记录。

## 并发名额释放与 30 分钟自动回收

- **并发上限与清理（`409 max_active_subtasks_exceeded`）**：同一父终端下所有底层 `TerminalSession` 仍未删除的 `deliverToSource` 子任务（含空闲、启动失败和 `control === "human"`）均占并发名额（`terminal.task.maxActivePerSource` 默认 `6`）。名额满或子任务已验收完毕不再追问时，先用上方 `list` 命令确认状态，再对已完成或已失败且 **`control === "supervisor"`** 的无用子终端执行清理以释放名额（`TerminalTask` 账本与 `receiptPath` 仍保留）：

```bash
"$RW_BIN" terminal delete <childTerminalSessionId> --json
```

- **严禁擅删人工接管终端**：对 `control === "human"` 的子终端，**必须先询问用户确认**，绝不擅自执行 `rw terminal delete`。
- **30 分钟静默自动回收与 `409 terminal_unavailable` 续建**：当 `deliverToSource` 子终端保持 `control === "supervisor"`、处于非运行空闲态（`agent_idle` 或失败/退出后的 `shell_idle`）且全部派发已进入 `delivered | manual_only` 满 `terminal.task.idleRecycleMinutes`（默认 **30 分钟**）时，Backend 会无提示自动删除子 `tmux` 终端（仅点开桌面 Tab 查看但未敲键不会阻止回收；敲任意键切为 `control = "human"` 或将配置 `terminal.task.idleRecycleMinutes` 设为 `0` 可阻止回收）。若回收后再对旧 `taskId` 调用 `send` 返回 **`409 terminal_unavailable`**，不要尝试恢复原终端，按需调用 `create --deliver-to-source` 新建子任务并在新提示文件中引用旧 `receiptPath` 续接。
