# 主 Agent 控制终端任务

`rw terminal task` 用于 Dots 等外部主控或 Runweave 托管终端内的主 Agent 创建专用子终端、持续交办、读取原生结果、接收同工作区自动回执并记录验收。
通过 `rw terminal task create` 创建的任务可在 tmux 中运行 `codex`（默认）或 `agy`，也可引用实例配置的命名 `agents.profiles` 预设。任务绑定一个终端和固定面板，返工与追问沿用该终端。
主 Agent 决定目标和下一步，Backend 保存执行事实与回执账本，不运行第二个业务调度器。
不需要持久 `taskId`/revision 账本的单次交互编排（`rw terminal send --wait`、`wait-output`、`snapshot --unwrap`、`state --explain`）见 [Agent CLI 控制面](./terminal-cli.md)。
同工作区非阻塞子任务自动回传见[下文](#同工作区子任务自动回传deliver-to-source)；独立 Reviewer 的启动与审查流程见[下文](#原生-cli-与终端页面独立代码-review)。

## 创建、启动、交办

所有命令必须使用同一组 `--instance`、`--profile` 或明确的 Backend 参数，以下省略
这组公共参数。源码验证先 `pnpm cli:build`，将 `rw` 换成
`node packages/runweave-cli/dist/index.js`；目标 Backend 也必须包含本功能。

```bash
rw agent-profile list --json
rw terminal task create issue-123 --project-id PROJECT_ID --cwd /absolute/project/path \
  --goal '修复问题并提供验证证据' [--agent-profile PROFILE_ID] [--provider codex|agy] \
  [--model MODEL_ID] [--effort EFFORT] [--source-terminal TERMINAL_ID] --json
rw terminal task start issue-123 --revision REVISION --json
rw terminal task send issue-123 --revision REVISION --dispatch-id round-1 \
  (--prompt-file /path/to/prompt.md | --stdin | --text '具体目标、边界、验收要求和上下文路径') \
  [--verify '<cmd>'] [--panel-id PANEL_ID] --json
rw terminal task list [--source-terminal TERMINAL_ID] [--deliver-to-source] --json
rw terminal task observe issue-123 --json
```

`REVISION` 取最近返回的 revision（观察响应中为 `task.revision`），用于拒绝旧观察后的
写操作。不要自动重试 revision 冲突。CLI 返回不含凭据的 `connection`，调用方将连接
引用与 taskId 一起保存。taskId 是调用方选择的 Backend 内唯一键，不要求 Dots 内部 ID。

- `create` 同 key、同项目/目录/目标与预设/Provider 参数返回已有记录，参数不同返回冲突。`--agent-profile` 与 `--provider` 冲突时返回 `400 profile_provider_conflict`，非法 `--provider` 返回 `400`；指定模型在当前账号目录不可用时直接返回 `409 model_unavailable`，不静默降级换模型。创建意图先落盘，
  终端 ID 在启动运行时前保存。失败或崩溃遗留记录不会自动再建一个终端。
- 普通任务（不带 `--deliver-to-source`）保持显式 `create -> start -> send` 流程：`start` 只启动一次，默认等待最多 120 秒，`--wait-ms 0..120000` 可调整。
  `waitTimedOut=true` 不代表启动失败。固定面板的原生 bootstrap 完成、Agent idle、启动
  代次与 thread（AGY 为 `rootConversationId`）一致后才进入 ready，业务正文不会提前发送。`provider=agy` 启动前会校验 `agents.agy` 可执行文件与 Runweave 托管 AGY Hooks，默认附带 `--dangerously-skip-permissions` 与 `agents.agy.authMode` 凭据环境规则。
- `--agent-start-command` 可指定 Codex 参数，例如合成验收使用
  `codex -c check_for_update_on_startup=false --sandbox read-only`。
- `send` 默认 `--delivery when_idle`。运行中追加显式使用 `--delivery queue`，使用 TUI
  排队输入，不承诺原生 `turn/steer`。不会清空 composer；正文前添加稳定的派发标记。
- 同 dispatch key、正文、delivery 不会再次写入，内容不同返回冲突。`--prompt-file <path>`、`--stdin` 或 `--text` 三选一传入正文，统一校验为非空 UTF-8 文本且上限 `64000` 字符（请求体统一写入 `text` 字段）。更大上下文使用文件路径和有限摘要。`--verify "<cmd>"` 可重复传入多条验证命令。

## 观察与验收

```bash
rw terminal task wait issue-123 --cursor SNAPSHOT_CURSOR --wait-ms 30000 --json
rw terminal task observe issue-123 --after-turn TURN_ID --json
rw terminal task review issue-123 --revision REVISION --dispatch-id round-1 \
  --review-id review-1 --outcome changes_requested --summary '真实入口仍未通过' \
  --evidence-json '["artifact-path"]' --json
rw terminal task send issue-123 --revision REVISION --dispatch-id round-2 \
  --text '根据验收结果继续修复，保留原目标' --json
```

观察返回固定身份、终端状态、原生 turns、读取时间、partial、可用性及派发和验收记录。
只匹配目标 thread 内实际发送的 user message，不靠终端回显或 assistant 回显标记猜测。
读取复用 App Server reader，不 resume 第二个执行器。

| 派发状态             | 含义                                                                           |
| -------------------- | ------------------------------------------------------------------------------ |
| `queued`             | `create --deliver-to-source` 首轮派发已原子入账（`sentAt=null`），等待后台握手 |
| `failed_before_send` | 子终端后台启动/握手失败或重启前尚未发送，确认业务正文未写入 PTY                |
| `delivery_unknown`   | 意图已保存，是否写入无法确认；不自动重发                                       |
| `written`            | 原终端输入路径返回，尚未找到原生用户消息                                       |
| `received`           | 找到唯一匹配的原生用户消息及 turn；另看 turnStatus                             |

未核对的派发会阻止堆叠输入。发送后断线可用同 key 查询原记录；Backend 不承诺 PTY
与落盘原子执行或 exactly-once。始终无法核对时由主 Agent 请求人工处理原终端。

cursor 是快照摘要，供有界等待比较，不是永久事件日志游标。`--after-turn` 包含该轮本身，
避免漏掉运行中轮次的新回答；游标不存在时返回冲突，需要全量观察。来源不可用时返回
unavailable，不推断完成或失败。顶层 idle 不等于业务任务验收成功。

独立历史读取器可能暂时把运行中 TUI turn 显示为 interrupted。terminalState 仍为
agent_running 时，不能据此认定中断或结束，需继续观察。

review 的 outcome 为 `accepted|changes_requested|blocked`，必须取得对应原生终态且 Agent idle；
accepted 还要求 completed 和非空 evidence。证据真实性、产物是否达标由主 Agent 独立
检查，Backend 不把路径当作已运行验证。同 reviewId、同内容可重试，异内容冲突。
验收针对指定派发，旧轮次 accepted 不代表后来追加的工作完成。

## 接手、恢复与中断

Web/iOS/普通 CLI 的输入立即切换为 human，只暂停自动派发，不停止正在执行的 Codex/AGY。
短暂自动输入期间的普通输入排队保留；文本附件交付也触发接手。Runweave 之外直接操作
tmux 不在检测范围。

```bash
rw terminal task control issue-123 --revision REVISION --to human --json
# 用户完成或清空未发送草稿后，明确交回。
rw terminal task control issue-123 --revision REVISION --to supervisor --draft-cleared --json
rw terminal task interrupt issue-123 --revision REVISION --scope terminal --json
```

draft-cleared 是调用方确认，不是自动 composer 探测，不会自动删除人工草稿。Backend
重启后恢复为 human，保留派发、原生绑定和验收记录，要求重新观察后显式交回。
终端、面板、thread 或启动代次变化时拒绝自动写入，不隐式重建丢失的 tmux 或迁移电脑。

interrupt 作用于任务终端当下的 TUI，发送 Escape；不支持精确取消某个 turn，不保证清理
后台子进程。继续观察原生 interrupted 等结果，不把输入接受当取消完成。验收和中断都
不删除终端。清理使用明确 terminalSessionId 的 `rw terminal delete`；账本保留，避免旧
taskId 被重用后重放。

Dots 可通过现有 MCP run_command 调用这些命令并有界等待。commandId 只是 shell 调用
句柄，持久任务身份是连接引用和 taskId。当前接口不自动建立 Dots 事件订阅。需要事件
唤醒时可适配官方 MCP Events，不能把普通工具调用宣称为 webhook 回调已接通。

## 同工作区子任务自动回传（`--deliver-to-source`）

托管终端内的主力 `codex` 或 `agy`（通过 `terminal-subtask` Skill）可在同一 Worktree 非阻塞拉起受管 `codex | agy` 子终端，由 Backend 异步完成 120s 启动握手、投递 `0600` 任务单，并在单轮收口后将三段式客观证据回执单条送回父终端唤醒主 Agent。

```bash
# 1. 非阻塞创建 + 后台自动启动握手 + 首轮派发入账（必填 --dispatch-id 与正文，立即返回）
rw terminal task create <taskId> \
  --deliver-to-source [--source-terminal <id>] [--panel-id <id>] \
  [--project-id <id>] [--cwd <dir>] \
  --goal "<简短职责目标>" \
  [--agent-profile <id>] [--provider codex|agy] [--model <m>] [--effort <e>] \
  --dispatch-id <id> (--prompt-file <path> | --stdin | --text "<text>") [--verify "<cmd>"] --json

# 2. 按父终端只读列出关联子任务、底层会话存活状态与各轮回执路径（/clear 或 manual_only 后找回入口）
rw terminal task list [--source-terminal <id>] [--deliver-to-source] --json

# 3. 子终端热待命期间多轮追问（刷新父终端回传绑定并自动生成新一轮 0600 任务单）
rw terminal task send <taskId> --revision <rev> --dispatch-id <roundId> \
  (--prompt-file <path> | --stdin | --text "<text>") [--verify "<cmd>"] [--panel-id <id>] --json
```

- **托管终端自动补齐与请求校验**：在 Runweave 托管终端内使用 `--deliver-to-source` 时，若省略 `--source-terminal`、`--project-id`、`--cwd`，CLI 自动从 `RUNWEAVE_TERMINAL_SESSION_ID`、来源终端项目/目录及当前面板（`TMUX_PANE` 或 `RUNWEAVE_TERMINAL_PANEL_ID`）补齐；`list --deliver-to-source` 未传 `--source-terminal` 时同样默认过滤当前 `RUNWEAVE_TERMINAL_SESSION_ID`。开启 `deliverToSource: true` 时强制要求同时具备 `sourceTerminalSessionId` 与 `initialDispatch`（`dispatchId` + `1..64000` 字符 `text`），缺失返回 `400`；若底层终端会话在 `create` 内同步创建失败，直接清理记录并返回 `503 terminal_unavailable`。
- **自动 `0600` 任务单与 `[NEEDS_DECISION]` 约定**：只要 `task.deliverToSource === true`，每轮派发（首轮 `create` 与后续 `send`）均在 Backend 数据目录自动落盘权限为 `0600` 的 `terminal-tasks/<taskId>/<dispatchId>-brief.md`，固定注入：① 禁破坏性 Git 与提交操作（`git reset`、`git checkout`、`git clean`、`git stash`、`git commit`、`git push`）；② 禁共享环境全局副作用（`pnpm install`/改锁文件、全仓格式化如 `prettier --write .`、`rm -rf dist`、启停或抢占共享 Dev Session 端口）；③ 遇到分歧不弹交互框挂起，在回复末尾独立行输出 `## [NEEDS_DECISION]`（Backend 先剥离 ` ``` ` 与 `~~~` 围栏代码块，再按 `/^(?:#{1,6}\s+)?\[NEEDS_DECISION\][ \t]*$/m` 精确识别）；④ 可选 `verifyCommands` 与 `text` 原文。
- **三段式客观证据回执与系统前缀隔离**：单轮完成或后台启动/派发/执行失败后，Backend 落盘回执 JSON 并构造上限 `<= 24 KiB`、带唯一头部 `[runweave-task-result:<taskId>:<dispatchId>]` 的回传消息，包含：① 工作区 Git 快照（分支、`HEAD` 短哈希及全工作区未提交文件数说明——本子任务单轮实际改动仅以 `actions.editedFiles` 为准）；② 经公共 `formatTurnActionsDigest` 格式化的本轮动作摘要（只读轮次允许为空数组 `[]`）；③ 子任务末轮净结论、`needsDecision`、`outcome`（`completed | turn_failed | startup_failed | dispatch_failed | execution_failed`）与 `receiptPath`。该 `[runweave-task-result:` 系统前缀在独立 Code Review 需求冻结（`requirements.json`）、`task-supervision` 上下文、Agent Hook 处理及主动经验注入四处均被排除，不污染用户需求或清掉人工草稿保护。

### `sourceDelivery.state` 与 `manualReason` 状态矩阵

子终端自身生命周期沿用 `TerminalTask`（`phase` + `control`），开启 `deliverToSource: true` 的每轮 `dispatch` 维护 `sourceDelivery`：

| 对象 / `sourceDelivery.state`                                  | 占单父并发名额（`terminal.task.maxActivePerSource`，默认 `6`，范围 `1..12`）                                                 | 触发父会话 `task-supervision` 分类前 `skip("delegation_pending")`       | 状态迁移与语义                                                                                                                                         |
| :------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 存活 `deliverToSource` 子任务（底层 `TerminalSession` 未删除） | **占 1 个名额**（含空闲、启动失败、`shell_idle` 与 `control === "human"`；仅 `rw terminal delete` 或闲置回收删除会话后释放） | 视在途派发状态与时长而定                                                | 仅统计 `deliverToSource === true` 子任务，不含独立 Reviewer 或普通非回传任务                                                                           |
| `not_ready`                                                    | （随存活计）                                                                                                                 | **是（自该轮创建起 `<= 30` 分钟内）**；满 30 分钟自动解除防永久挂起监督 | 等待后台启动握手或轮次执行收口，且父面板自绑定后无新人工输入或目标变化                                                                                 |
| `pending`                                                      | （随存活计）                                                                                                                 | **是**                                                                  | 正常轮次结果或后台失败回执（含 `startup_failed / dispatch_failed / execution_failed / turn_failed`）已落盘，等待父面板回到 `agent_idle` 后立即单条投递 |
| `writing`                                                      | （随存活计）                                                                                                                 | **是**                                                                  | 已持有父面板 `beginSupervisorDelivery` 锁，正在执行 `prompt_paste` 写入                                                                                |
| `delivered`                                                    | （随存活计）                                                                                                                 | **否（解除跳过）**                                                      | 回执已写入父面板；若子终端空闲且 `control === "supervisor"`，开始计算闲置回收倒计时                                                                    |
| `manual_only`                                                  | （随存活计）                                                                                                                 | **否（解除跳过）**                                                      | 自动投递已终止且零父终端写入，结果保留于 `receiptPath`，可通过 `list --source-terminal` 与 `observe` 读取                                              |

命中 `skip("delegation_pending")` 时，`task-supervision` 在调用分类器前直接放行且**不扣减/递增 `continuationCount`**；当关联派发全部进入 `delivered | manual_only`（或 `not_ready` 超过 30 分钟上限）后，后续轮次立即恢复正常监督分类。

绑定草稿检查采用 `post_bind_when_running` 模式：若绑定时父面板正处于 `agent_running`，忽略绑定前因原生 TUI 未关联提交而残留的 `pendingUserInput`，仅以绑定时刻的面板输入快照为准；一旦绑定后产生任何新人工按键、草稿编辑或新对话输入（或绑定时父面板已处于 `agent_idle` 且存在未提交草稿），**立即响应式收敛为 `manual_only`**。完整 `manualReason` 枚举如下：

| `manualReason`          | 触发条件与边界                                                                                                                                                                                                          |
| :---------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parent_had_input`      | 派发绑定后父面板发生人工按键、草稿编辑或提交新消息，立即转 `manual_only`，零终端写入                                                                                                                                    |
| `parent_target_changed` | 父面板执行 `/clear` 切换 `threadId`、切换 provider 或面板不可用                                                                                                                                                         |
| `parent_deleted`        | 父终端被删除；**不连带强杀运行中或保留现场的子 `tmux` 终端**，仅将未送达回执转为 `manual_only`                                                                                                                          |
| `child_human_control`   | 用户向子终端发送普通输入使 `task.control` 变为 `"human"`，停止自动回传并禁用该子终端自动回收                                                                                                                            |
| `interrupted_or_closed` | 调用 `rw terminal task interrupt`（或 `turn.status === "interrupted"`）或子终端已被删除                                                                                                                                 |
| `backend_restarted`     | Backend 重启初始化时将所有 `task.control` 置为 `"human"`，残留 `queued` 置为 `failed_before_send`，残留 `not_ready \| pending` 置为 `manual_only ("backend_restarted")`，存活子 `tmux` 终端继续保留且不被闲置定时器误删 |
| `delivery_unknown`      | Backend 重启时处于 `writing`，或第 2 轮起同步调用 `send` 时 `sendInputToSession` 报错（不自动重放）                                                                                                                     |

### 30 分钟静默自动回收与 `403` / `409` 安全门禁

- **30 分钟静默自动回收（`terminal.task.idleRecycleMinutes`）**：默认 `30` 分钟（范围 `0..1440`，设为 `0` 禁用，支持热重载）。当 `task.deliverToSource === true`、`task.control === "supervisor"`、子终端处于非运行空闲态（`agent_idle`，或启动失败/进程退出回落的 `shell_idle`）且全部 `dispatches` 均已进入 `delivered | manual_only` 连续满配置时长后，Backend 自动调用 `deleteTerminalSession` 关闭子 `tmux` 终端释放内存与并发名额，同时完整保留 `TerminalTask` 账本与 `receiptPath` 文件。桌面端仍在终端页签中打开子终端。若用户仅点开 `supervisor` 子终端 Tab 查看但未敲键，静默满 30 分钟仍会被自动回收；在子终端敲任意键切为 `control = "human"` 或将 `terminal.task.idleRecycleMinutes` 设为 `0` 可阻止自动回收。
- **精确 `403` / `409` 门禁契约**：
  - `403 subtask_nested_forbidden`：发起方终端自身属于 `deliverToSource === true` 的受控子任务（创建时注入 `RUNWEAVE_SUBTASK_DEPTH=1`），禁止再次创建二级子任务。经便携上下文交接（`relation: "context-handoff"`）、会话分叉（`relation: "agent-fork"`）产生的主终端及普通终端完全放行。
  - `403 review_from_subtask_forbidden`：`deliverToSource === true` 子终端或 `relation: "code-review"` Reviewer 终端禁止调用 `rw terminal review start`；`context-handoff` 与 `agent-fork` 主终端完全放行。
  - `409 max_active_subtasks_exceeded`：同一 `sourceTerminalSessionId` 下存活 `deliverToSource` 子终端数已达 `terminal.task.maxActivePerSource`（默认 `6`），错误响应附带当前占坑子任务的 `taskId` 与 `terminalSessionId` 清单。调用 `rw terminal delete <childTerminalSessionId>` 删除已完成/已失败的 `supervisor` 子终端后立即释放名额（对 `control === "human"` 的终端须先征得用户确认）。
  - `409 active_child_tasks`：父终端名下存在底层会话仍存活且（任一派发 `sourceDelivery.state === "not_ready"` 或子终端处于 `agent_starting | agent_running`）的 `deliverToSource === true` 子任务时，拒绝 `rw terminal review start` 以防捕获半成品快照；空闲存活的旧 Reviewer 终端与不带 `--deliver-to-source` 的普通 `TerminalTask` 不计入拦截，复审与普通任务流程不受影响。
  - `409 terminal_unavailable`：子终端已被闲置自动回收或手动删除后再次对该 `taskId` 调用 `rw terminal task send`，不隐式重建终端；调用方按需创建新 `taskId` 并引用历史 `receiptPath` 继续。

配套行为验收计划见 [同工作区子任务自动回传验收](../testing/terminal/terminal-delegation.testplan.yaml)。

### 桌面与 Web 子任务操作

从父终端菜单发起子任务，从父页签的角标查看子任务及其状态。待送回执和需要人工处理的回执显示在父终端，
可打开回执详情或选择「立即送入」。手动送入仍要求父面板空闲，已送达的回执会被拒绝。
如果上次结果不确定，Backend 返回 `409 duplicate_delivery_confirmation_required`，须明确确认后才能重试。

关闭父终端时，可解绑并保留子终端，或一并关闭。客户端在 `POST /api/terminal/session/:id/close`
提交用户确认时的 `expectedChildren`，包括任务 ID、终端 ID 和控制权。
清单或控制权变化时，Backend 返回 `409 child_subtasks_changed` 和最新清单，要求重新确认。
旧版 `DELETE /api/terminal/session/:id` 只删除请求指定的终端。

桌面与 Web 的行为见[子任务交互验收](../testing/terminal/terminal-delegation-web.testplan.yaml)。

### 原生 iOS 子任务操作

从父终端「更多 → 派发子任务…」发起，从工具栏子任务角标查看子任务，从回执条打开详情。
关闭有子终端的父终端时，核对当前清单后选择解绑保留或一并关闭。人工接管的子终端可解绑后继续操作。
验证路径见 [原生 iOS 子任务验收](../testing/app/ios-native-terminal-delegation.testplan.yaml)。

## 实现入口

- [共享合同](../../packages/shared/src/terminal/task.ts)
- [Backend 服务](../../backend/src/terminal/tasks/service.ts)
- [CLI 命令](../../packages/runweave-cli/src/commands/terminal-task.ts)

## 原生 CLI 与终端页面独立代码 Review

原生 CLI 的 `review-agent` Skill 将 `@review` 或明确的独立代码审查请求代发到同一 Backend
Review 服务。当前 Agent 发起后可结束本轮，Backend 将结果回传原会话；独立 Reviewer 执行 `review-only` 职责。
这是提交后的 Skill 调用，不增加原生 CLI 的 @ 自动补全，也不要求打开 Runweave 图形界面。

```sh
rw terminal review start [terminalSessionId] --request-id <uuid> [--plan <relative.md> ...] [--panel-id <id>] \
  [--agent-profile <profileId>] [--provider codex|agy] [--heterogeneous|--no-heterogeneous] --json
rw terminal review list [terminalSessionId] [--kind code|plan] [--before <reviewId>] --json
rw terminal review show <reviewId> --json
```

start/list 默认使用 `RUNWEAVE_TERMINAL_SESSION_ID`；从外部发起时须指定来源终端和 Backend 连接。
原会话内按调用者的 tmux pane 或注入面板 ID 绑定。外部指定的终端有多个运行面板时需提供 `--panel-id`。
来源须有可识别的 Agent 会话。审查范围为来源项目当前改动。相同 requestId 的请求可安全重试，
同一来源会话的重复发起复用活跃轮次；无法绑定到现有轮次时返回冲突。

start 返回 `CodeReviewRun` 和 `resultDelivery: "source_conversation"`，表示已登记后台交卷。
list 返回历史，show 返回状态、快照摘要和完整报告。通过、发现 Bug、验收阻塞、启动或运行失败和中断都产生回传。
交互 Skill 发起后可结束当前轮或继续其他工作。脚本可用
`rw terminal review wait <reviewId> [--wait-ms 30000] --json` 查询审查阶段。等待范围为
0～60000 毫秒，0 表示单次查询。返回 `waitTimedOut: true` 时审查仍可继续，后续用原
reviewId 查询；审查阶段结束也无需等待自动回传。

CLI `terminal review` 是发起独立审查，和 `terminal task review` 给任务提交验收结论是不同操作。

桌面 / Web 与原生 iOS 的终端「更多 → 代码 Review」直接请求 Backend 创建独立的可见
Reviewer 终端，不需要来源 Agent 调用 CLI。它复用本页的任务执行能力，但**不调用
`task review` 登记验收**；单轮执行结束表示独立报告已保存，事项是否结束另由审查结果或用户决定，不自动表示需求符合或可发布，需求与验证结果须逐项核对。
Windows 在专用 PTY 中启动 Reviewer，其他平台通过 tmux 面板启动。Backend 等待
原生会话完成初始化并进入空闲，确认仍可控制原终端和同一原生会话后，才发送冻结审查输入。
Codex Reviewer 在 Windows 要求能解析到 Codex 的 `.exe`，启动前先完成下文的 Hooks 检查。
桌面与 Web 的异构选模、活跃轮次去重和 CLI 可用性检查见
[跨 Provider Review 验收](../testing/terminal/code-review-heterogeneous.testplan.yaml)。

[共享合同](../../packages/shared/src/terminal/code-review.ts)与
[Backend owner](../../backend/src/terminal/code-review/service.ts)定义当前协议。
`POST /api/terminal/session/:id/code-reviews` 按 requestId 去重，按来源终端、原生会话与审查类型隔离进行中的轮次。计划 Review 再按规范化的计划文件集合分组；
`GET /api/terminal/session/:id/code-reviews` 返回终端范围内最近 20 条记录和 `before` 游标，可选 `kind=code|plan`。
`panelId` 指定用于解析当前会话的面板，返回的 `target` 与各记录的 `sourceThreadId` 供客户端匹配。
桌面、Web 与原生 iOS 按当前会话判断进行中 Review 和复审目标，同时保留历史记录入口；
`GET /api/terminal/session/:id/code-reviews/plan-candidates` 返回当前终端会话提及及最近修改的候选 Markdown 计划文件，供桌面/Web 独立计划 Review 入口复用；
`GET /api/terminal/code-reviews/:reviewId` 返回状态、快照摘要和独立报告。

**独立计划 Review（`kind: "plan"` / CLI `--plan <relative.md>`）**：

- 选中工作区内 1～5 份 Markdown（`.md`）文件即可发起审查，不依赖 Git diff，即使工作区完全干净或计划已提交也可单独审查。
- 发起请求返回 `202` 前即同步冻结所选 Markdown 全文与 SHA-256 指纹写入只读 `snapshot.json`（`changeKind: "plan"`）。发审后再原地编辑计划文件，Reviewer 仍严格审查发审时的冻结版本；完成审查或后续读取时比对磁盘指纹，一旦发生变化即标记 `stale: true` 且禁止将旧报告的 `caseStatus` 置为 `passed`（已通过的旧报告在磁盘变更后亦降级为 `open` 并标记 `review_stale`）。
- 计划 Review 允许基于冻结计划行号与只读代码库/需求核查提交 `P0/P1` 阻断问题（`basis: "static"` 或 `"runtime"`，须附同版指纹核查与产物证据）。含 `P0/P1` 的来源回传会提供带原计划路径的复审命令。
- 计划 Review 与代码 Review 拥有独立入口、独立 `caseId` 与独立 Reviewer 会话复用边界，不会相互串用。
  每轮有独立 reviewId、快照和报告，同一事项共用 caseId。零 Bug 且覆盖完整时 caseStatus 为 passed。
  有 Bug 时事项保持 open，回传只列已复现问题的级别、位置、标题、影响及完整报告路径。
  来源实现 Agent 按原任务已有授权核对、修复并验证，用户最新的只读、等待确认、停止或人工接管限制优先。
  零 Bug 但有必需验证缺口时，阶段为 blocked，完整报告保留未执行项和缺失证据。
  菜单入口与发送旧请求的客户端回传已复现 Bug，其他结果从 Review 记录读取。
  此时再次点击 Review 会复用该事项的独立 Reviewer，在新快照上执行新一轮全范围审查，保留旧报告。
  仅复用原会话仍可用、空闲、保有自动控制权且未切换 `provider / profileId` 的 Reviewer；复审显式切换预设、重启后或人工接管时为同一事项新建对应 Reviewer 并保留旧报告，不夺回人工控制权。
  `POST /api/terminal/code-reviews/:reviewId/close` 由用户主动结束当前事项，caseStatus 为 closed；
  不修改问题结论，不代表 Bug 已修复。结束后再次发起 Review 必须新建事项和 Reviewer。
  正在执行或等待回传的一轮不能开始复审或关闭事项；跨端共享 Backend 状态，报告仍可从菜单读取。
  产物通过该路径下 `artifacts/:artifactId` 鉴权读取，客户端不提交文件系统绝对路径。
  旧 Backend 的 404/501 显示能力不支持，不回退为向来源 Agent 发指令。

审查范围与项目变更页一致：staged 是 HEAD→index，working 是 index→working，包含未跟踪
文件，不自动审整个分支。快照对两侧内容和版本进行两次读取核对，最多重捕获一次；
单文件沿用预览限制，本轮文本上限 16 MiB。二进制、大文件、冲突、符号链接及读取失败保留
明确缺口。无变更或全部不可读时停止自动推进，不启动空审查。

来源身份、工作区及回传账本仅存于 Backend。Reviewer prompt 通过白名单模板构造，只包含
本轮编号、代码路径、冻结快照、冻结用户要求、通用规则和自有输出目录。冻结用户要求由
Backend 通过当前终端的会话阅读接口取得，只保留用户消息及其直接引用的项目内计划，
不传入实现者探索、自评或完整对话；Reviewer 不再自行读取来源历史或交接。
每轮自动保存只读 `requirements.json`，最多64条用户消息、5份单份不超过24000字节的计划，
总包不超过48000字节。缺失、不完整、超限或身份漂移时降级为 scope=code，只评价代码覆盖，
summary 与客户端明确“未核验用户目标”；需求缺失本身不阻塞代码审查结束，也不生成目标待办。
需求可用时默认 scope=code_and_goals；用户明确仅审代码、没有可核验业务要求或目标已全部取消时，可在报告中引用用户来源声明 scope=code。不得因目标失败或证据缺失降级范围。必要目标或证据缺口仍使事项保持 open。scope 为可选兼容字段，旧报告不回填。
计划引用并不自动表示采纳；按原文及后续修订判断当前范围。需求包摘要与代码指纹分别保留，
完成时比较代码指纹，code_and_goals 范围另比较需求摘要，变化均标 stale；旧轮次没有需求包时继续按代码审查语义读取。
同一 Reviewer 使用统一 `review-only` 职责，在 checks 中以“目标核验：”记录逐项条件、用户来源、
预期、实际、版本及证据；不再创建第二个核验 Agent。必要条件失败或未执行使 coverageComplete
为 false，缺口本身不伪造为 findings。旧报告保持原文，现有 Web/iOS 验证记录直接展示目标核验。
Reviewer 自行选择审查方法和必要验证。终端最终回复显示结论、已复现问题和关键缺口。
Reviewer 将完整 JSON 写入本轮输出目录，Backend 在同一评审轮次结束后校验并归档报告及证据。
没有待复现疑点或必要运行检查时 checks 可为空；有问题时必须关联已执行的同版复现检查，记录步骤、预期与实际结果及证据。
新 Reviewer 支持 `codex` 与 `agy`（未显式传 `--agent-profile` / `--provider` / `--heterogeneous` / `--no-heterogeneous` 时，未结项 open case 的复审延续原 Reviewer；新开首轮按 `agents.defaults.codeReviewProfileId` → `agents.defaults.codeReviewHeterogeneous` 异构互审 → 裸 `codex` 优先级解析），支持同构及 `agy <-> codex` 异构交叉审查与原会话回传；显式 `--heterogeneous` 在来源非 Codex/AGY 或目标 CLI 缺失时直接返回 `409`（`heterogeneous_source_unsupported` / `provider_unavailable`）不静默自审，全局异构仅在目标为 `agy` 缺失且 `codex` 可用时回退 `codex` 并记录 `reviewerSelectionNote`；模型不可用、缺少原生 thread/final 或工具环境时
明确返回 `409 model_unavailable`、阻塞或记录未执行，不切换模型制造通过。本功能没有新增文件系统安全沙箱。
Codex Reviewer 专用启动参数显式固定 `--sandbox danger-full-access --ask-for-approval never`，
不依赖本机 Codex 权限默认值；通用启动器同时传入 `-c check_for_update_on_startup=false`。AGY Reviewer 启动前核验可执行路径与托管 AGY Hooks，固定传入 `--dangerously-skip-permissions` 与所选预设的 `--model` / `--effort`。

数据保存在 Backend 数据目录的 `terminal-code-reviews/`。冻结输入和保存报告分目录，
原生完成轮次、完整 final 与执行侧 idle 必须同时成立，才校验并保存报告；证据复制到
Backend 管理的白名单目录。文件存在及 JSON 合法不证明语义正确或复现成功。
完成时重新比较范围指纹，漂移则标 stale，原报告仍属于旧快照。用户可在来源状态条打开
报告或 Reviewer；不会自动切走来源页面。Reviewer 终端与历史报告保留。

CLI 回传绑定发起时的面板、会话和执行环境。原 Agent 忙时由 Backend 保留待投递结果，
空闲后检查原会话和人工输入状态再投递。来源面板的人工输入、无法归属面板的输入、人工接管、
来源身份变化或 Backend 重启使本轮自动回传失效，
结果仍可按原 reviewId 查阅。菜单入口的已复现 Bug 继续通过原终端的普通输入路径交付。
写入意图先持久化，投递结果不确定时保留 unknown 和原编号，不重放。written 仅指输入 I/O 接受，
原 Agent 是否已消费要查原生会话。

启动与审查的活跃时间预算分别为 120 秒与 60 分钟，每阶段另有 24 小时墙钟上限。
休眠补偿只计入原生轮次完成前可归属的休眠时段。原生记录延迟落盘时，Backend 若在超时判定前
完整观测到绑定轮次按时完成且执行侧空闲，仍进入报告校验。
API 的 `blockKind` 区分质量门禁（`quality_gate`）、人工接手（`human_handoff`）与运行故障（`runtime_fault`）。
超时后 Backend 尝试清理仍由其控制的 Reviewer 终端并保留已有证据。人工接管的终端继续保留。

自动复审预算仍有余量时，含 `P0/P1` 的回传提供复审命令，适用于从界面或 CLI 发起的首轮。
来源 Agent 在已有授权下修复并验证后，
于提交前用 `"${RUNWEAVE_CLI_BIN:-rw}" terminal review start --request-id <新UUID> --json` 发起同一事项的下一轮。
计划复审使用回传中附带 `--plan` 的命令。收到 `resultDelivery: "source_conversation"` 后结束当前轮，
等待结果自动回传。用户最新的只读、等待确认、停止或人工接管要求优先。

每个事项的自动闭环最多接受 3 轮有报告的审查，累计最多 5 次尝试，包含启动失败和超时。
达到任一上限后，由用户决定是否继续或从界面手动复审。

验收入口为 [独立 Review 计划](../testing/terminal/independent-code-review.testplan.yaml)。
事项闭环见 [Review 生命周期](../testing/terminal/independent-code-review-lifecycle.testplan.yaml)。
构建、API、浏览器与 iOS 交互、真实 Reviewer、自动回传、重启与草稿保护需分别取证；
格式校验通过不代表该计划的 20 个用例已经执行。

Reviewer 启动前通过原生 `hooks/list` 核对工作区配置。默认要求所有已启用的 Hook 都已受信任或由管理员托管。
在实例配置中将 `agents.codex.allowUntrustedReviewerHooks` 设为 `true` 并重启 Backend 后，
该实例新启动的独立 Reviewer 允许执行所有已启用的 Hook，包括新增或内容已变更的 Hook。
预检通过后，Reviewer 使用进程参数 `--dangerously-bypass-hook-trust` 跳过启动审核。
已停用的 Hook 继续停用，Codex 的持久信任记录保留原值。配置不可核验时，Backend 会拒绝启动。
预检解析 `agents.codex.binary`（缺省为 PATH 中的 Codex）后，将同一绝对可执行路径用于
Hooks 查询和 Reviewer 启动，避免预检与实际启动使用不同版本；解析失败时停止启动。
对应行为验收见 [Reviewer Hooks 启动计划](../testing/terminal/independent-code-review-hooks.testplan.yaml) 与 [AGY 预设与任务审查验收](../testing/terminal/agy-profiles-and-task-review.testplan.yaml)。

Review 反馈使用 `[runweave-code-review-feedback:<reviewId>]` 标记，后续 Review 需求冻结和任务监督目标提取都排除该自动反馈，避免把反馈当成用户新增要求。超过48000字节的反馈仅投递明确标记的摘要与完整报告路径，不声称已传递全部条目。written 仍不表示原 Agent 已消费。

报告中每条问题的全部 evidenceRefs 均须由前后指纹匹配冻结快照的已执行检查覆盖；允许
复现、版本和来源检查共同提供证据，不要求单条检查包含全部引用。仅由 not_run、错误指纹
或未登记产物支撑的证据仍被拒绝，不自动补写证据或把问题降为通过。

## 独立计划 Review

用终端界面选择计划，或在 `rw terminal review start` 中传入一个或多个 `--plan`。
在 iOS 终端操作菜单选择「计划 Review」，可搜索 Markdown 文件或输入工作区相对路径，再选择
Reviewer。已有计划报告支持重新发起 Review，当前计划文件由 Backend 重新校验并冻结。

每轮最多冻结 5 份工作区内的相对路径 Markdown 文件，单份上限 2 MiB，总上限 8 MiB。
报告依据冻结的计划与当前仓库事实评估可执行性、范围和验证要求。计划变更后旧报告标记为过期，
需要对当前版本复审。历史可用 `rw terminal review list --kind plan` 查询。
