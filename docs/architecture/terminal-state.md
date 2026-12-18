# Terminal 状态模型

Runweave 用后端维护的 `TerminalState` 表达终端里的 AI CLI 当前产品状态。它是 App、CLI 和后端 API 判断 Stop、handoff 和状态展示的权威来源；终端输出、tail 文本和前端本地推断只能作为辅助信息，不能替代它。

## 状态

`TerminalState` 只包含 UI 和外部 agent 需要的最小事实：

```ts
export type TerminalAgentKind =
  | "codex"
  | "claude"
  | "trae"
  | "traex"
  | "pi"
  | "traecli"
  | "agy";

export type TerminalStateValue =
  | "shell_idle"
  | "agent_starting"
  | "agent_idle"
  | "agent_running";

export interface TerminalState {
  state: TerminalStateValue;
  agent: TerminalAgentKind | null;
}
```

语义：

- `shell_idle`：当前终端没有处在受支持 AI CLI 中，`agent=null`。
- `agent_starting`：受支持 AI CLI 已在前台，但 Codex 等 TUI 尚未被 ready detector 确认为可输入。
- `agent_idle`：受支持 AI CLI 在前台，但没有正在执行的一轮任务。支持的 Agent 以共享状态合同为准。
- `agent_running`：受支持 AI CLI 正在处理一轮任务，包括模型生成、工具调用、请求权限或等待工具返回。

`terminalSessionId`、`projectId`、`cwd`、`activeCommand` 仍属于终端 session / metadata 协议，不重复放进 `TerminalState`。

Codex 终端 session 还可以记录 `threadId` 和短 preview。它们用于 App 首页和终端列表展示；在 tmux session 丢失且当前 `activeCommand` 仍是 Codex 时，`threadId` 也可作为 `codex resume <threadId>` 的恢复参数。它们不属于 `TerminalState` 本体，也不能代替 hook / active command 判定。

Terminal session 与 panel metadata 中的 current/last thread 必须同时携带 provider 和 thread ID。Codex、Trae、TraeX、TraeCLI 的 thread ID 不能只作为裸字符串保存或展示；同一 pane 从 Codex 切到 TraeX 时，旧 Codex last thread 与新 TraeX current thread 依靠 provider 字段区分。App Home、Terminal list、panel workspace 和 App Server ThreadRef 查询都只能消费这种 provider-aware identity，不能用 cwd、时间接近度或最近 hook 猜测归属。

公共 Hook bridge 对 Trae、TraeX、TraeCLI 均投递 SessionStart、UserPromptSubmit 和 Stop 生命周期事件，
普通 PTY 无 tmux pane 时按 terminalSessionId 登记 thread。显式 provider 保持原值；从命令推断时识别
Windows 的 `.exe`、`.cmd`、`.bat` 后缀与不区分大小写的命令名；这些新增归一化仅在 Windows 生效，
macOS/Linux 保持原命令识别规则。终端退出只更新运行状态，不清空已保存的 current/last thread。

## iOS 当前终端模型设置

`GET/PUT /api/terminal/session/:id/agent-settings` 面向运行中的 tmux Codex、TraeX 和 AGY 面板。
Backend 从面板元数据核对 provider、threadId 和 pane。仍在前台的空闲 TUI 可使用同一面板的
`lastThreadId/lastThreadProvider`。Pi 和普通 shell 不展示入口。读设置时，Backend 可先返回持久缓存的
模型目录并在后台刷新。iOS 按连接和终端读取本地缓存，再请求最新设置。
Windows Hosted PTY 支持 Codex 和 TraeX，使用当前运行时的屏幕快照与原子输入序列读取或切换设置。

提交时，Backend 在终端输入锁内核对面板身份和设置 revision，并验证所选模型及推理强度。

- Codex 和 TraeX 使用 TUI 的 `/model` 菜单切换，从对应 provider 的 `thread/list` 重新读取确认。
  TraeX 保持原 Max 模式，目标模型不支持时拒绝。
- AGY 把模型与推理强度作为一个模型变体。空闲且输入框没有用户草稿时，Backend 发送
  `/model <variant-id>`，等待当前 pane 明确确认所选变体，再核对原会话身份。读取设置优先使用
  当前 pane 的已选变体，必要时回退到 AGY 原生记录。

无法确认切换时，客户端需要重新读取。此设置接口用于当前交互会话，定时任务仍使用自己的启动配置。

## 独立消息旁聊

桌面终端顶栏「旁聊」按钮、Tab 右键菜单和 iOS 终端页提供「旁聊」；桌面右键未选中的 Tab 时先选择该终端，
再按其当前 panel 打开旁聊，失败时显示原因。旁聊使用独立 HTTP 消息领域，入口见
[共享合同](../../packages/shared/src/side-chat.ts)、[Backend 服务](../../backend/src/side-chat/service.ts)
和[路由](../../backend/src/routes/side-chat.ts)。上层对 AGY / Codex / Claude / Pi / Trae 统一提供只读旁聊：本地同源同模型 Codex 且存在已完成轮次时优先走 `native_fork`（原生 `thread/fork`）；其余来源、跨模型选择或首轮进行中统一走 `portable_snapshot`（经 App Server `includeActions=1` 拉取统一问答 + 轻量动作骨架 + 进行中轮次，经 `SideChatContextBuilder` 按 48 KiB 分区预算裁剪后在独立只读沙箱线程中运行）。支持 `POST /api/side-chats/:id/sync-context` 按需增量同步 16 KiB 主会话进展（下次提问时自动带入，不空烧模型轮次），以及回复级「填入主终端草稿」与 `POST /api/side-chats/:id/inject`（严格核对 `agent_idle` + 无草稿 + 身份一致后直发）。它不调用原生 `/side`、切换 displayed thread、
创建终端或 pane，也不向终端 WS 发送消息。原 surface/socket/controller 保持挂载。
原生 `/side` 与「Fork Codex 到新终端」仍按各自合同工作。

创建核对服务器注册的 terminal/panel、primary thread 和最后一个已完成 turn；真实持久
`thread/fork` 固定该边界。专属 stdio Codex app-server 只 fork/resume 本服务的子分支，
不 resume/start/interrupt 主 thread。执行归属以 Backend 所在电脑为准，支持本地 macOS 和 Linux；
历史已核对 macOS Codex 0.160.1 与 Linux standalone Codex 0.161.0；运行时不按精确版本号拒绝，
仍核对实际初始化响应、来源身份和权限边界。客户端通过远程连接访问该
Backend 不影响本地归属；面板本身只有 SSH shell、来源不完整或权限无法落实时明确不可用。
读取来源和恢复子会话时使用 thread 元数据及分页的轮次消息摘要，保留完整轮次编号，
不把整段工具输出或图片历史装入单条 RPC；fork/resume 也排除完整轮次响应。
摘要只用于来源预览和结果恢复，实际继承上下文仍由 Codex 按固定边界 fork。
官方 CLI 完成轮次后移入 lastThread 的身份，仅在原面板仍为 Codex 空闲态时采用；受管 CLI
始终以实时主会话观测为准，不退回历史猜测。无需切换用户的全局 binary/PATH/daemon。

执行器保留项目/受管规则，覆盖为项目只读、关闭网络、MCP/Apps、Hooks、Browser、
Computer Use、子 Agent、通知及自动目标续接，不接受审批或提权。Codex 的 `:minimal`
包含隐式临时目录权限，因此 macOS 额外拒绝 `/private/tmp`、`/private/var/tmp`，Linux 拒绝
`/tmp`、`/var/tmp`，并拒绝进程配置的临时目录；来源位于这些目录时不启用。Linux 使用
bubblewrap，另外只开放 Codex 可执行文件及其同目录 Code Mode host 的读取，以支持安装在
用户目录的独立运行时；不因此开放整个 Codex 配置目录。命名权限 profile 每进程独立，避免
与用户配置合并后扩大读取范围。

消息和操作保存在 Backend profile 下独立的 `side-chats.sqlite`（schema 1）。事务约束每来源
一个活跃旁聊、每旁聊一个未结束 turn；operation ID 加请求指纹去重，版本竞争返回 409。
只提交成功完成 turn 的 final_answer；phase 缺省仅取本 turn 最后一个完成的 assistant 消息。
过程、推理、工具输出及失败半成品不进入消息 DTO/表/响应日志。

返回不结束、客户端离线不取消；停止仅针对已绑定的子 turn。结束和源 terminal 删除停止本服务
执行器，保留不可续接记录。主 CLI 单独退出/重启不结束旁聊，不改变固定上下文。
Backend 重启只读核对已绑定子历史；已确认完成可补写最终消息，其余标 unknown/unavailable，
不自动重放 fork/start。HTTP 超时不等于未执行，客户端保留回执并只读查询。

两端的视图、草稿/UTF-16 选区和已读记录按客户端隔离。接受回执只清原 chat/原草稿 revision；
轮询由一个数据 owner 合并，可见生成中 1 秒、空闲 3 秒、主视图 5 秒，后台停止。
更旧版本不能覆盖新状态，最新 50 条之外的缺口补分页。来源主任务状态独立读取，旁聊完成
不推进父 completionRevision、摘要、通知或监督。验收合同见
[消息闭环](../testing/terminal/side-chat-messages.testplan.yaml)；源码能力不代表全部用例已验收。

## Codex 会话分叉

桌面终端标签右键菜单、iOS 首页终端长按菜单和终端操作菜单提供「Fork Codex 到新终端」。入口面向当前空闲的 Codex；Backend 使用实际选中的 tmux Pane 或当前 PTY 终端的 provider-aware thread。

客户端先读取 `GET /api/terminal/session/:id/agent/fork-target`，再向 `POST /api/terminal/session/:id/agent/fork` 提交唯一 `operationId`、`panelId`、`expectedThreadId` 和 `expectedRevision`。合同位于 `packages/shared/src/terminal/agent-fork.ts`，iOS 使用对应 Swift DTO。PTY 使用 `default` 作为终端内的面板 ID。Backend 在原生分叉前和启动新终端前重新确认来源 thread 和空闲状态，并核对 tmux 选中 Pane 或 PTY Host 会话绑定。同一个操作 ID 在当前 Backend 进程内保留一小时并复用结果，同一终端内的同一个面板不并发分叉。

新终端继承来源的项目和 cwd，通过 Codex 原生 `thread/fork` 创建新的 thread 并核对 `forkedFromId`，再执行 `codex resume <新 threadId>`。新身份来自原生响应，不等待首次任务才触发的 SessionStart hook；原生分叉身份确认且 resume 命令提交后返回 `status: starting` 并打开新终端；不把命令提交冒充 CLI 就绪。Codex 在首个用户 turn 才触发生命周期 hook，因此继续沿用 hook 推进状态，新终端允许用户输入。复制的是会话历史；文件、工作目录和已有后台进程不会被复制，两个 thread 使用同一个目录。新终端等待用户输入，不自动执行一轮任务，也不向来源 Panel 发送命令。

PTY 将 Codex 作为新终端的初始进程直接启动。Windows 使用 npm 安装的原生 `codex.exe` 执行 app-server 和交互式 resume。

已经发送原生启动命令但未确认结果时，Backend 保留新终端并在错误详情返回它的 ID；客户端刷新列表供用户检查。超时、断线或 App 进入后台均不自动重放分叉请求。用户在等待期间切换连接、项目或终端时，迟到结果不得抢占新的界面上下文。

## 状态来源与唯一写协调器

Backend 通过唯一状态协调器 [TerminalStateCoordinator](../../backend/src/terminal/state/terminal-state-coordinator.ts)
收口全部面板与会话级 `TerminalState` 和 OSC 7501 写入入口；底层写入受限于
[TerminalStateMutationPort](../../backend/src/terminal/state/mutation-port.ts)，并由
`scripts/architecture/import-graph.mjs` 禁止 `bootstrap/` 与 `terminal/state/` 以外模块直接导入。

Backend 与 Web 共用纯投影合同 [@runweave/shared/terminal/state-projection](../../packages/shared/src/terminal/runtime/state-projection.ts)，
在可改变投影的 6 类 WS 事件（`terminal_state_changed`、`terminal_panel_created`、`terminal_panel_updated`、
`terminal_panel_deleted`、`terminal_panel_focused`、`terminal_session_metadata_changed`）及会话退出事件中携带带单调递增 `revision` 的可选
`sessionProjection`。Web 与原生 iOS（[TerminalStateProjection.swift](../../packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalStateProjection.swift)）
仅当 `incoming.revision > currentProjectionRevision` 时原子替换状态投影，丢弃断线 catchup 或乱序旧投影，并在对接旧 Backend 时保留 session 级兼容回退。

CI（`.github/workflows/ci.yml`）与本地质量门禁（`scripts/quality/gate.mjs`）接入 Layer 2 回放门禁
`pnpm terminal:verify-state -- --require-zero-expected-fail`（macOS 下联动 `pnpm terminal:verify-state:ios`），
并自动校验 `AGENT_PROVIDER_MANIFEST_LIST` 中全部已注册 CLI 均具备 `running`、`idle`、`guardOrExit` 和 `readerIdle` 语料覆盖。
`readerIdle` 在面板同步前核对阅读目标。Claude 缺少原生登记时必须拒绝历史线程，其他现有 Agent 完成一轮后应能读到对应线程。
手动启动 AGY 时，即使命令尚未同步或仍是启动包装命令，通过原生根会话校验的 SessionStart 也会将目标面板绑定到 agy。只有单面板时才同步终端命令。
按需回放与隔离 Dev Session 活体评测统一通过 `rw eval run --suite terminal-state --mode replay|quick|full` 执行并落盘。

Terminal 列表、状态 API、App Home 与 Attention 的 working 判断共用
[有效状态投影](../../backend/src/terminal/application/terminal-state-projection.ts)：已退出会话恒为 `shell_idle`；
有 running Panel 时按 `agent_running > agent_starting > agent_idle > shell_idle`、`focused` 优先再按 `panelId` 字典序稳定聚合；
否则读取 `TerminalStateService` 当前值再回退持久 Session。App Home 不再用 `readCodexThreadSnapshot` 旁路覆写 `terminalState`/`displayStatus`，也不再仅凭 `session.activeCommand` 推断活跃 Agent；Staged Launch 包装命令（`.`、`source`、`env`）与 `node` 包装进程均不覆写已绑定受支持 Agent 的 `activeCommand`。

对停留超过 15 秒且未收到 App Server `agent.lifecycle` 的 `agent_running` Codex 面板，Backend 侧
[CodexRunningRolloutReconciler](../../backend/src/app-server/codex-running-rollout-reconciler.ts)
周期读取同一 thread 原生 rollout 文件，仅在确认不早于本轮的 `task_complete` / `turn_aborted` 时写回 `agent_idle`（不以独立 RPC `idle` 猜测）。
Codex 同进程子 Agent 在 Backend 通过 [codex-rollout-meta](../../backend/src/terminal/runtime/codex-rollout-meta.ts) 权威拦截并在 Hook Bridge 前置剪枝；AGY 层级解析覆盖 DB/FS/反向主面板核验与 Swarm worker 过滤；父轮次结束或用户中断同步清理残留子 Agent OSC 7501 记录。
Companion 不单独维护运行状态；Completion 的来源是历史事件，不能用当前 Panel 的 Agent 身份替代。

后端 `TerminalStateService` 的主状态来源只有两类：

1. Shell active command，用来判断终端是否在受支持 AI CLI 内。
   - `activeCommand=codex` 推进到 `agent_starting` 且 `agent=codex`，除非同 agent 已有更具体的 stored/persisted 状态。
   - `activeCommand=trae`、`traex` 或 `traecli` 推进到 `agent_starting` 且 `agent` 保留对应 Trae family kind，除非同 agent 已有更具体的 stored/persisted 状态。
   - `activeCommand` 为空或不是受支持 AI CLI 时推进到 `shell_idle`。
   - tmux 恢复与元数据同步时，如果仅从 `pane_current_command` 看到 Node 包装进程，保留原有的受支持 Agent 或包管理器命令。
2. AI agent hook，用来判断受支持 AI CLI 当前 turn 是否运行中。已绑定的 Agent 状态变更会推送给客户端；iOS 首页在没有 OSC 程序状态时，用 hook 的启动、运行和空闲状态更新展示。
   - `SessionStart` -> `agent_idle`
   - `UserPromptSubmit` -> `agent_running`
   - `Stop` -> `agent_idle`

公共 Hook bridge 在状态投递、Activity、完成通知和任务监督之前忽略 `SubagentStop`。
子 Agent 会继承父终端的 pane/thread 身份，其完成不代表父 Agent 的当前轮次结束。

Agent hook 的接收身份以 Panel 为最小作用域。Backend 为每个 Agent Panel 维护 `starting -> active -> grace` 活动租约，记录 provider、launch `operationId`、当前命令和原始时间戳。多 Pane hook 必须解析到唯一 Panel；存在 operation generation 时必须匹配同一次 launch。`Stop` 只有在目标 Panel 当前仍属于该 Agent，或同一活动租约刚进入 30 秒 grace 时才能写状态，不能消费其它 Pane 或旧 operation 的历史。

活动租约同时写入当前 Profile 的 `terminal-session-store.json`。Backend 重启时只恢复仍存在的 Session/Panel：`starting/active` 必须与当前 Panel 事实兼容，`grace` 必须保持原 `clearedAt` 且仍未超过 30 秒；不匹配、过期或孤立记录会被删除。恢复不得刷新 grace 时间，也不得从 Session 聚合状态推测某个多 Pane Agent 的归属。

`terminal-session-store.json` 由 [store-recovery](../../backend/src/terminal/store/store-recovery.ts) 提供防损坏与历史快照保护：启动读取遇到非法 JSON、结构异常或高于当前支持版本的 `schemaVersion` 时置 `protectUnloaded`，内存回退空结构以保持服务可启动，并在首次写入覆盖前将原文件字节拷贝到同目录 `terminal-session-backups/`（最多保留最近 3 份，备份失败则中止写入并保留原文件）；正常写入采用同目录临时文件 + `fsync` + `rename` 原子替换，并按 15 分钟节流与布局结构指纹去重在 `terminal-session-snapshots/` 保留最多 48 份非空历史快照（快照异常仅告警，不阻断主写入）。

另外，app-server event center 上的 `agent.completion` 只允许作为受限兜底：当 backend 消费到同一 terminal session 的 `completionReason="hook_stop"` 且原始 hook event 为 `Stop` / `SubagentStop` 时，可以把它规范化为一次 `Stop` hook，并复用 agent hook processor 的 active command、grace window、session 生命周期和 source gate 规则校正为 `agent_idle`。App Server 的独立 Codex app-server 进程也可以用 `thread/read=active` 写入 `payload.compensation=true` 的 lifecycle observation，把陈旧 projection 恢复为 `agent_running`；同一原生 rollout 的开始记录也可按下文规则确认运行态。Backend 消费补偿时必须匹配当前会话；当前绑定已清空时，仍不得覆盖另一个最近会话。独立进程返回的 `idle`、`notLoaded`、`systemError` 和读取失败都不是其它 TUI 进程已停止的证据；`agent_running -> agent_idle` 只接受同一 thread rollout 中不早于当前 projection、或比本轮已观察开始记录更新的 `task_complete` / `turn_aborted`。这不是新的 completion 状态机，也不能让 notify、manual completion、AI process exit 或普通 completion feed 写入 `TerminalState`。

Codex 的 Hook 仍是主路径；[原记录监听器](../../app-server/src/codex/lifecycle-monitor.ts)
只订阅已绑定终端且处于 starting/running 的 thread 对应 rollout 文件。文件变化合并后增量读取，
只有同一轮 `task_started` 与完整 `task_complete` / `turn_aborted` 才触发定点核对；首次接入的
历史结束记录只建立基线。该路径不发送 Agent 输入，不生成业务完成结论；取消仍沿用既有
interrupted 暂停语义，不自动续接。

提交补偿前重新读取原记录，并在 Event Center 串行提交队列内核对当前投影、订阅代际、轮次
和文件版本。新输入、thread 切换或服务关闭会使旧回调失效。文件不可读、替换或监听失效时，
保留每 30 秒的周期核对；独立 RPC 的 idle 仍不能证明原 TUI 已停止。监听最多 100 个活动
thread，合并窗口 100 毫秒、最多 4 个并发增量读取，不按普通输出逐条调用 RPC。验收入口见
[原记录恢复用例](../testing/terminal/runtime/native-lifecycle-recovery.testplan.yaml)。

Backend 还对停留在 `agent_starting` 的 Panel 做受限补偿，入口见
[StartingPanelStateReconciler](../../backend/src/app-server/starting-panel-reconciler.ts)。仅当 Session/Panel
仍在运行、当前命令与 provider/thread 一致、活动租约为 active，且没有 preparation 或 operation
generation 时，才读取 App Server 的 ThreadRef 列表投影。投影必须身份已解析，匹配当前项目、cwd
和 Panel，且更新时间不早于活动观测；未带 Panel 的旧投影仅允许用于唯一运行 Panel。

请求完成后重新核对 Panel、thread、命令、pane 和活动版本；只有新鲜的 idle/running 投影能把
starting 改为 idle/running。每 30 秒最多检查 8 个候选，单轮 2 秒预算；超时、取消、身份缺失
或响应迟到保持原状态。该路径不重放 hook、不制造完成通知，也不用于 running → idle 的判定。

终端 session 生命周期是最高优先级 guard。只要 session 已退出，读取当前状态时必须返回 `shell_idle`，即使内存里残留了 agent 状态或 active command。

## 受管 Codex 的原生旁聊

选择 [受管 Codex](../../packages/agent-bridge/codex/README.md) 后，同一 pane 的主会话与原生旁聊共享终端和 CLI 进程。panel 的可选 `codexContext` 来自该 TUI 的原子快照；`primaryThreadId` 是持久主身份，`displayedThreadId` 是当前输入和显示目标，`generation/revision` 用于拒绝旧输入。字段缺省表示未启用受管观测，`null` 表示受管身份尚不可确认。

主任务的 hook 状态、完成 revision、监督与持久恢复只接受主会话；旁聊事件在 Hook bridge 和 Backend 两处过滤。原生 `/new`、`/resume` 会更新主身份，不能将首次 thread 永久锁定。受管启动器的前台进程可能是 Node；只有本次 operation 的存活 TUI 快照可以将其识别为 Codex。浮动输入消费 `displayedRunning`，不能使用主任务状态判断旁聊应发送还是排队。

浮动草稿和附件按显示会话及代际隔离，发送由原生 TUI 同时检查目标、版本和草稿；切换竞态拒绝发送并保留草稿，不自动重试。浏览器重连保持原进程中的旁聊；CLI 丢失后，既有恢复流程使用配置的 Codex 可执行文件恢复主会话，不恢复临时旁聊。普通 Fork 仍创建独立的持久终端与 thread。

## API

登录态读取当前状态：

```http
GET /api/terminal/session/:terminalSessionId/state
GET /api/terminal/session/:terminalSessionId/state?explain=1
```

返回：

```json
{
  "terminalState": {
    "state": "agent_running",
    "agent": "codex"
  }
}
```

携带 `explain=1` 时额外返回只读诊断字段 `explain`（见 [terminal-state-explain](../../backend/src/terminal/application/terminal-state-explain.ts) 与共享合同 `@runweave/shared/terminal/events`）：包含 `sessionStatus`、`winningSource`（`session_exited | panel_aggregation | state_service | persisted_fallback`）、各面板脱敏信号 `panels[]`（`activeCommand` 命令名、`terminalState`、`agentLease`、`oscProgramStatus`、`pendingPermissionRequest`、`pendingQuestion`、`piWaitState`）以及 `attention`（`activeSlot` 与被更高优先级或新鲜度压制的 `suppressedCandidates`）。追加 `trace=1` 时额外返回脱敏三元组过程轨迹 `explain.trace[]`（`input`、`env`、`decision` 与前后 `sessionProjection`，每会话 100 条环形缓冲，按当前实例 `terminal-session-store.json` 同目录 30 秒防抖周期与退出原子落盘 `terminal-state-trace-snapshot.json`，`0600`、≤ 2 MiB，启动载入历史槽）。诊断投影无副作用，不暴露命令参数全文或用户对话正文。

内部 hook 写入接口：

```http
POST /internal/terminal/agent-hook
X-Runweave-Hook-Token: <RUNWEAVE_HOOK_TOKEN>
Content-Type: application/json
```

请求体：

```json
{
  "terminalSessionId": "<terminal session id>",
  "projectId": "<project id>",
  "agent": "codex",
  "hookEvent": "UserPromptSubmit"
}
```

Runweave 创建 tmux-backed terminal 时把 `RUNWEAVE_HOOK_ENDPOINT` 指向这个 agent hook endpoint，并通过 `RUNWEAVE_TERMINAL_SESSION_ID` 让 launcher 上报到正确 session。hook payload 的 `agent` 字段必须是当前支持的 agent kind。

当 Codex hook payload 带 `threadId` 时，后端会把它保存到 terminal session metadata，并在后台尝试通过 Codex app-server 读取线程 preview。读取失败只记录日志，不影响 `TerminalState` 写入。

Web Terminal 的“状态查询”入口不读取 `TerminalState`，而是通过 backend 代理查询 App Server 的轻量 ThreadRef projection：

```http
GET /api/app-server/threads
GET /api/app-server/threads/:threadId
```

这个客户端入口用于排查某个 `threadId` 或 `terminalSessionId` 当前在 App Server projection 中的状态和归属。Backend 的 starting 补偿另受上文身份与新鲜度门禁约束；客户端查询不能替代 `/api/terminal/session/:terminalSessionId/state`，也不能作为 Stop 按钮、handoff 或 App 展示的权威状态源。

## OSC 7501 程序状态

Web、Electron 和原生 iOS 使用 Backend 的可选 `programStatus` 展示 Codex 当前轮状态。
本地 tmux 在每个 Pane 的输出管道被动采集。直连 PTY 根据终端前台进程组识别 Codex。
Windows PTY Host 核对同一 ConPTY 控制台内唯一的原生 Codex，使用进程 PID 和创建时间区分实例。
直连与 Host 的默认 Panel 和会话摘要共享会话投影，进程退出后清除旧状态。同一个 shell
随后启动 Codex 时按新进程接收报告。

实时路径在终端回放和历史记录之前移除 OSC 7501 帧。状态投影只保留状态、来源、可选观测时间
和等待类型。能力查询本身不会推进程序状态。没有有效 OSC 时使用既有 `TerminalState`。
OSC 没有心跳，终端静默不触发回退。原生结束或取消事件须同时匹配已观察到的 Codex thread
和 turn，才可清除残留的工作或等待状态。手动启动且没有原生轮次身份时，展示依据是当前前台
Codex 的实时报告。受管 Codex 的原生旁聊不覆盖主会话的 OSC 状态。

单个 Panel 优先展示等待、运行，再读根状态。会话摘要在运行中的 Panel 之间按等待、运行、
根终态、启动、空闲的顺序选择。根 `done` 与 `error` 分别表示程序报告本轮结束或失败。
Claude 当前使用 Hook；其 OSC 探测需要在目标终端验证能力应答顺序和后续有效报告。
按运行时与客户端分开取证，见 [OSC 7501 终端状态验收](../testing/README.md#osc-7501-终端状态验收)。

## 手动完成标记

Web 与 Electron 的终端 Tab 右键菜单、iOS 的终端操作菜单可标记或取消已完成。
`PATCH /api/terminal/session/:id` 接收 `done: true | false`，Backend 持久化会话级
`doneAt`，并通过 `terminal_session_done_changed` 同步各客户端。未提交的草稿、浏览和
中断输入不会清除标记。新输入提交、有效的 Agent 提交 hook 或 OSC 进入 `working` 时会清除标记。
标记只表达用户对终端的整理意图，独立于程序状态、完成修订和通知。

## 与完成通知的边界

程序展示状态独立于输入、停止、任务监督、完成修订和外部通知。终端显示 `done` 时，
外部 CI 或后台进程仍可继续。

`TerminalState` 不消费 `/internal/terminal-completion` 或普通 completion feed，也不把完成提醒本身作为状态来源。`/internal/terminal-completion` 只负责“非当前终端里的 AI 任务完成提醒”，例如终端 tab 小绿点。唯一例外是 app-server `agent.completion` 中由 hook bridge 双写出来的 `hook_stop + Stop` 事件：它可以作为丢失直连 agent hook 时的 Stop hook fallback，进入同一个 agent hook processor，而不是绕过状态门禁直接写状态。App Server 的 Codex thread 状态补偿同样生成 `agent.hook` 事件，而不是新增 backend 私有状态写入路径。状态服务在状态变化后会向全局 `TerminalEventService` 记录 `terminal_state_changed` envelope，由 `/ws/terminal-events` 推送给 Web/App；这个推送是状态结果的分发通道，不是状态判定来源。

Stop、ESC、SIGINT 或 HTTP interrupt 也不直接写 `TerminalState`。控制输入发出后，状态只能由后续 `Stop` hook 或 active command 变化自然校正。这样可以避免前端/App 在用户点击 Stop 后提前隐藏 Stop 按钮，造成状态假成功。

Attention 聚合独立区分“已完成”和“需要处理”。Codex 已登记的结构化待答、AGY 主进程的
`ask_question`、已校验主进程代次的 Claude `PermissionRequest`、Pi `ui_prompt_start`、
OSC 7501 `blocked` 与 Trae 等待通知统一投影为
`needs_action`，并保留触发它的 Panel 与 `question | permission | auth | agent_prompt` 原因；普通 Stop
完成仍为 `completed`。聚合不改写 `TerminalState`，也不从终端文字或静默时长推断等待或失败。

## 消费方

- App 通过 App overview 取得列表和详情初始 `TerminalState`，再通过全局 `/ws/terminal-events` 接收 `terminal_state_changed` 事件刷新列表和终端详情状态；`/api/terminal/session/:id/state` 仍作为 CLI、调试和断线诊断入口。仅当 `terminalState.state === "agent_running"` 时展示 Stop。
- Web Terminal 工作区用同一状态驱动正在执行的 terminal tab 文字 shimmer，并通过 shared `resolveTerminalParentProjectId` 在父项目 tab 上聚合父、子 Project 任一 `agent_running` session 的运行态；Session 本身仍保留精确的生效 `projectId`。项目 shimmer 不新增后端字段、不看 tail 文本。右上角“状态查询”只显示 App Server ThreadRef projection，用于人工排障和复制给 Agent，不驱动工作区运行态。
- `rw terminal handoff` 读取当前 `TerminalState`，并把它作为 handoff 的权威状态字段；tail/echo 推断只用于短确认和诊断。
- App 首页 overview 返回基于同一状态服务折叠出的展示状态，避免 App 列表和详情页使用不同状态机。Codex session 如果有可读 `threadId`，overview 会读取线程 preview 和 Codex 线程状态，用于列表标题、副标题和展示状态；这只是 App overview 的展示增强，不改变终端状态服务的状态来源。

## 桌面与 Web 工作台交互

- macOS 用 `Cmd+K` 打开 Command Center。Windows/Linux 在终端内用 `Ctrl+Shift+K`，终端外也可用 `Ctrl+K`。命令面板按工作区、当前工作区文件和动作搜索。全局路由保护可编辑目标、输入法组合态和终端原生控制键。设置页的快捷键说明与运行时共用[绑定表](../../frontend/src/features/keyboard/bindings.ts)。
- 侧栏可按项目或跨项目按状态查看，并支持多选。通过安全检查的批量清理在客户端保留 6 秒撤销窗口，撤销发生在服务端删除请求发出前。含风险项的批次进入确认对话框，实际 Worktree 删除仍由后端校验。[侧栏清理入口](../../frontend/src/components/terminal/workspace/use-sidebar-batch-cleanup.ts)
- 顶栏按当前面板及线程读取 Codex 或 Agy 会话指标，包括可用的上下文用量、缓存命中率和轮次耗时。受管 Codex 面板优先使用当前显示的线程。前台运行时每 10 秒刷新，轮次结束或线程更新时补刷，打开指标弹层也可触发刷新。上下文接近上限时可从指标入口发起交接。[会话指标界面](../../frontend/src/components/terminal/conversation/session-metrics-pill.tsx)

## 原生 iOS 会话指标

终端状态条和会话阅读页展示当前会话可用的上下文用量、缓存命中率与轮次指标。
终端详情可手动刷新，阅读页的统计随正文快照更新。上下文接近上限且当前用户能编辑该终端时，
可从指标入口发起上下文交接。交接确认沿用当前会话及面板的来源校验。

## Web Floating Composer

Web desktop terminal 的 floating composer 是 `TerminalState` 的消费方之一，但不是新的状态来源。它只在受支持 agent 命中、session 仍 running、搜索栏未打开、且终端处于 TUI/agent 场景时启用；Codex 与 Trae family 可以来自 `terminalState.agent`，Claude 首期只通过 `activeCommand` basename 命中。

支持浮动输入且草稿可镜像时，当前终端在停留底部和向上滚动时都提供右下角「切换到浮动输入框」按钮。直接在终端输入时，即使回显延迟，焦点和后续按键仍留在原生 xterm/TUI。点击按钮后浮动输入框接收焦点，点击「返回原生终端」后焦点回到 xterm/TUI。回到底部按钮在可回滚、且离底或处于 tmux scrollback 时显示。普通 shell、mobile client mode、已退出 session、搜索栏打开或 unsupported TUI 都继续使用原有右下角 `Scroll terminal to bottom` 行为。

浮动 composer 维护 Web 侧 draft mirror：普通字符、换行、Backspace、Ctrl+U、bracketed paste 等可识别输入会同步为 draft；焦点报告和鼠标控制序列会忽略；未知 escape sequence 会让本 session 暂停 floating composer，直到用户回到底部或 agent/session metadata 变化后重新评估。composer 发送或回到底部同步草稿时，会保守使用 Ctrl+U + draft 替换真实 TUI 输入行；这个 replay 只允许在 supported agent/TUI gate 内发生。

桌面端一键回复复用同一 eligibility、draft mirror、active Pane 定位和 pending 锁，在 Terminal 右侧以可收起抽屉提供“可以”“继续”“不需要”。固定回复通过既有 `prompt_replace + submit` 输入合同提交，并明确设置 `recordQuickInput: false`，因此不进入 Backend 快捷指令历史。发送固定回复后 Web 侧原草稿继续保留并标记为待同步；结果未知时不自动重发，目标 Terminal 或 Pane 变化后旧请求也不得改写新目标的抽屉状态。

## 运行限制

Claude 仅有前台进程探测时保持 `agent_starting`。公共 Hook bridge 通过主 Claude 进程的
PID 与创建时间建立代次身份（Windows 使用 CIM，macOS/Linux 使用 ps），排除嵌套 Agent
进程和带子 Agent 标识的事件；Backend 继续校验 Panel、provider 与已有 launch operation。
Windows 中 Claude 以上的祖先进程退出或 PID 被复用时，终止祖先遍历，保留已验证的 Claude
身份；发现 Claude 之前断链仍拒绝事件，不跨越被复用的 PID 关联其他进程树。
带原生身份的 `SessionStart` 确认 idle，`UserPromptSubmit` 和工具前后事件确认 running；
压缩触发的 `SessionStart` 保留当前状态。事件按进程代次、会话 ID 和 Hook 进程启动时间排序，
两个传输重复投递只应用一次，最近身份随 Panel/session 保存，旧代次和旧会话不能覆盖新状态。
`Stop` 可能被其它 Hook 阻止，因此只保留当前状态；同一代次的原生 `Notification/idle_prompt`
确认 idle。这一通知通常在回答结束约 60 秒后触发，且用户输入或后台 Agent 可延后它，
参见 [Claude Hook 合同](https://code.claude.com/docs/en/hooks#notification)。完成通知仍由现有适配器
确认，不以状态变化代替完成事件。旧 Toolkit 的无身份 Hook 继续返回
`ignored / agent_lifecycle_unavailable`，App Server 只保留其 unknown 身份。
不借用 Codex/Trae 身份；仅当当前 Profile 可在受配置的 Claude `projects` 目录下唯一定位到对应 `<sessionId>.jsonl` 原生记录且目标工作目录有效时，才允许在 tmux 丢失重建或显式 `Recover agent` 中执行 `claude --resume <sessionId>`。
原有 Codex、Trae、Pi、AGY 合同不变；普通 shell 不新增运行态，也不从 tail 文本猜状态。

如果 hook 丢失，状态可能短期停留在旧值；App Server 可在后续低频 reconciliation 中使用明确的 Codex rollout 生命周期或 Trae lifecycle 终态校正。Codex 的 `task_started` 可重新确认仍为 running 的线程，或恢复不晚于该开始记录的投影；不能用旧开始记录复活已结束的线程。读取从文件尾逐块回溯，最多 64 MiB，每块 1 MiB，避免长任务的开始记录落出最后一块后永久失去恢复依据；超过边界或读取期间文件变化时不推断状态。重新确认开始后，同一 rollout 中更新的终态序号仍可完成该轮；新的 prompt/start hook 会清除上一轮生命周期游标。Backend 重启会恢复同一 Profile 中仍有效的 Panel Agent 活动租约和 operation generation；过期或无法与当前 Panel 对齐的记录采用 fail-closed，不复活旧 Agent 状态。未知、缺失或过旧的 provider 事实保持原状态；系统不根据运行时长猜测 running。

仍标为 running 的线程不受最近 3 小时活动窗口限制，避免长任务丢失 Stop hook 后永久漏过补偿；其它线程沿用活动窗口，单轮候选仍最多 100 个。

### 跨 Agent 与 Worktree 的上下文交接

终端菜单通过 `GET /api/terminal/session/:id/agent/handoff-preview` 读取绑定面板的可见问答，显示
完整、部分保留及省略的轮数、历史字节数和同父项目下可用的工作区。App Server 在阅读页的传输裁剪之前生成交接投影；原生来源已不完整时拒绝将中途的请求标为首条任务。交接文档最多 49,152 UTF-8 字节，优先保留首条用户任务，
再从末尾按轮填入；省略标记给出轮次及原会话检索指引。附加指令有独立的 32 KiB 预算。

`POST /api/terminal/session/:id/agent/handoff` 校验来源版本和目标项目。空闲 Codex 同目录可走原生分叉；
原有 `/agent/fork` 继续支持旧客户端。便携交接默认创建独立终端；符合预览资格的同工作区 tmux
面板也可选择原位换 Agent。跨工作区交接使用新终端。以计划为主交接时至少选择一份计划，
Backend 核对文件仍在来源工作区内，并将计划路径及附加指令带入交接。

Backend 核对目标面板身份与 CLI 输入就绪后，通过权限为 0600 的受管文本附件投递上下文。
启用可选的后置 Review 时，交接附带在计划实施、验证完成且确有代码改动后发起独立 Review 的指令，结果异步回传目标终端会话。
来源版本冲突需刷新预览。同一操作 ID 的回执在本进程保留一小时，投递未确认时返回目标终端 ID。
行为验收见 [便携交接测试计划](../testing/terminal/portable-context-handoff.testplan.yaml)。
