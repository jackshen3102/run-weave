# 终端任务完成通知链路

本文描述 Runweave 如何在已接通的 Codex、Coco/Trae、Pi 等 AI CLI 任务完成时，向用户发出**主动通知**（macOS 系统通知 + 声音、飞书消息）。Claude 的飞书通知使用下述原生空闲确认路径；状态与通知分别接入，准备与恢复能力仍独立受限，详见[Hook 门禁](./terminal-completion-hooks.md#hook-安装与上报行为)。

本文是 [terminal-completion-hooks.md](./terminal-completion-hooks.md) 的 **channel 细节补充**。canonical 的 hook 架构与 launcher 职责（含身份门禁、launcher 是否允许做通知副作用）以那篇为准；本文只展开通知 channel（桌面/声音/飞书）的实现、脚本与配置。两者共用同一条 hook 链路与同一个 launcher。

## 应用图标角标

iPhone 图标与 Mac Dock 使用 Backend 的未读终端绝对计数，不统计消息条数或待处理任务。
计数、跨端已读同步、多电脑汇总、APNs 投递与部署边界见
[应用未读角标](../../packages/push-gateway/README.md#应用未读角标)。角标投影独立于下述 launcher 通知。

## 连接入口的未读数字

桌面当前终端顶部和 iOS 首页左上角的连接入口，用绿色数字角标汇总其他电脑的未读完成终端数；展开连接列表后，各连接显示自己的数字。数字为 0 时隐藏，连接本身仍可切换，角标不附加状态文案。iOS 首页采用紧凑导航标题，保留原有搜索和终端完成绿点。

两端通过已有登录与线路所有者读取 `GET /api/terminal/unread`，不依赖推送订阅；Web 观察器挂载期间每 4 秒发起刷新；iOS 仅在前台且已认证时轮询，每轮完成后等待 4 秒，进入后台停止。计数沿用 `completionRevision > acknowledgedCompletionRevision`，不把运行中、失败和待确认状态另外加进去。查看、展开和切换连接不会确认已读，原有完成版本确认入口仍负责清除。

总数按响应中的 `hostId` 去重并排除当前电脑及其地址别名；同机使用最新 revision 的计数，当前电脑身份尚未知时暂不显示其他电脑总数。连接地址或代次改变后不复用旧来源，网络不可用时保留上次数量并标注，凭据或身份失效后移除该连接计数。

## 网页标签页提醒

纯网页形态（`!isElectron`）没有系统 Dock 角标或桌面伴侣，由 [use-web-tab-badge.ts](../../frontend/src/features/attention/use-web-tab-badge.ts) 按 `terminalSessionId` 去重汇总待接管终端（`GET /api/attention` 的 `needs_action` / `blocked` 及后台响铃终端）与未读完成终端：计数大于 0 时将 `document.title` 更新为 `(N · 待接管) <基础标题>` 或 `(N · 已完成) <基础标题>`，并在 `<link rel="icon">` 右上角切口绘制绿点；归零或退出登录时恢复原值，Electron 保持原生窗口标题与 Dock 角标不变。

## 手机输入的回复推送

原生 iOS 登录的连接自动独立订阅 `terminal-reply`（`terminal.reply`）。Backend 从已认证的 App
会话识别输入来源；只有已提交的结构化输入（包括浮动输入器的文本附件）登记回复资格。
`UserPromptSubmit` 按终端、Panel 和提示词摘要绑定本轮，再由主 Agent `Stop` 触发包含最终回复
摘要的 APNs 通知。电脑发起的后续轮次、子 Agent 完成、退出、手动完成不继承资格。
此链路不使用飞书的时长/缓冲过滤，也不改变未读角标；旁聊的独立轮次不在本合同内。

推送只面向发起输入的有效手机登录订阅，按轮次与手机安装去重；注销、撤销订阅或删除目标后
不再投递。资格与投递意图持久化，发送前先领取，进程重启后的在途投递转为 unknown；仅明确
可重试的结果在 5 分钟内最多尝试 4 次。点击通知先选择来源电脑，再由当前安装的
`X-Runweave-Installation-ID` 调用 `GET /api/terminal/replies/notifications/:notificationId`
核对归属该登录与安装的投递记录，自动聚焦原 `panelId` 并直接打开对应终端（原面板已关闭时回退打开该终端当前面板，终端已删除时提示「原终端已关闭」，旧版 Backend 返回 404 时平滑降级为仅切换电脑连接）。
入口为 [terminal-replies.ts](../../backend/src/device-monitor/terminal-replies.ts)；APNs 接受与手机实际收到须分别验证。

## 背景

绿点（completion marker）只在 Runweave 前端打开时可见。用户经常切走窗口、锁屏或在手机上等结果，此时需要更主动的提醒：

- macOS 系统通知 + 提示音：本机弹窗，离开 Runweave 窗口也能看到。
- 飞书消息：推到飞书群/机器人，手机上也能收到，并附带最后一条 AI 回复和终端 ID，便于用 `rw` CLI 远程接管。

这两类通知都挂在“任务完成”这个语义上，不针对普通命令结束。

## Electron 注意力与资源提醒

Electron 设置中的桌面提醒分别控制需要输入、轮次完成和资源异常。默认开启需要输入，关闭轮次完成和资源异常。主窗口可见且有焦点时抑制注意力系统通知，同一连接和注意力事件去重。这组开关作用于 Electron 通知桥，Hook 通道按各自的资格规则发送。[注意力通知入口](../../electron/src/monitoring/attention-notifications.ts)

## 飞书通知过滤

普通完成通知要求本轮从 `UserPromptSubmit` 到主 Agent `Stop` 至少 **60 秒**；
完成后等待 **30 秒**，领取发送资格时再次核对结果是否已查看或已开始下一轮。
没有可信的本轮开始事件、重复 Stop、子 Agent Stop 不触发普通飞书通知。
时间按轮次和 Panel 记录，不使用 Terminal 存活时长。

Web/Electron 在对应终端连接正常、页面可见且有焦点、滚动至最新输出时，通过
`POST /api/terminal/session/:id/completion-viewed` 上报已经显示的完成版本和当前 Panel。
原生 iOS 仅在前台 Chat 页面、终端已连接、未滚动查看历史且未被弹层遮挡时上报。
查看信号只影响飞书；不自动清除绿点，不修改桌面系统通知或提示音。
显式标记已读和继续提交新提示也会取消普通飞书通知。

飞书入站 `feishu:<message_id>` 输入与同一 Panel 的提示词摘要匹配后，本轮回复绕过
时长、查看状态和缓冲；例外不扩散到后续本地轮次。结构化的权限/空闲提醒、
`request_user_input` / `AskUserQuestion` 工具请求和 Pi `ui_prompt_start` 立即提醒，
不从普通回复文本猜测是否需要用户操作。通知例外只覆盖 provider 实际上报的事件。

Codex 结构化权限/空闲提醒携带 `feishuNotificationOnly`，复用完成 HTTP 入口领取
飞书提醒资格，但不记录终端 completion，也不发布 App Server `agent.completion`。
Traex 的权限/空闲提醒保留既有 completion 和桌面绿点行为。

发送脚本仍由 Hook 在完成请求获准后启动，分离的 `rw feishu notify` 进程负责等待；
Backend 的 `POST /internal/terminal-completion/feishu` 负责资格判断与单次领取，使用
原 Hook token 鉴权。计时、查看与领取状态跟随 Terminal 元数据持久化；查询失败不退回
直接发送，领取后发送结果未知不自动重放。进程退出或电脑重启不会重建已丢失的等待进程。
策略实现见 [feishu-policy.ts](../../backend/src/terminal/completion/feishu-policy.ts)。

### Claude 原生空闲确认

Claude 的 `Stop` 可被其他 Hook 阻塞后继续，不能单独证明本轮结束。公共 bridge 在本机原生
Claude 进程祖先链中取得 PID 与启动时间，排除嵌套 CLI 和带 `agent_id` 的子 Agent，向
现有 `POST /internal/terminal-completion` 上报原生 Hook 名称和进程上下文。Backend 复用
同一套 Terminal、Panel、前台命令和 operation 校验，并在 `UserPromptSubmit` 中将
session/进程代次绑定到已有的本轮通知记录，不维护独立会话表。

`UserPromptSubmit` 开始计时，`Stop` 暂存最终回复；后续工具活动、失败或退出取消候选。
只有同一代次和 session 的 `Notification(idle_prompt)` 才领取一次发布资格，进入统一 completion
feed、飞书过滤、发送脚本及 Terminal 话题。计时取原 Stop 时刻，不把原生空闲等待算作任务时长。
原生 `idle_prompt` 通常在回复结束约 60 秒、用户未继续输入且无后台 Agent 时出现；普通本地
轮次在确认后仍保留 30 秒查看缓冲。飞书入站回复也等待原生确认，但绕过最小时长、查看过滤
和缓冲。权限与 `AskUserQuestion` 使用统一即时提醒。

该路径不改变 Claude TerminalState，也不启用自动 prepare/resume。旧版裸 Stop 仍被拒绝。
本机进程身份无法确认时静默；身份采集使用 macOS/Linux 的 `ps` 或 Windows CIM。
TerminalState 单独消费带同一身份的状态事件，见[终端状态](./terminal-state.md#运行限制)。
入口见 [公共完成传输](../../packages/agent-bridge/hooks/runweave-hook-completion.cjs)、
[Backend 完成路由](../../backend/src/routes/terminal/completion.ts) 与上述通知策略。

## 单一实现：全部走 launcher

历史上存在两套实现（codex 走本机 `~/.codex/` 脚本，coco/trae 走 launcher 内联），导致逻辑分裂、重复通知、飞书脚本散落本机不归仓库管。现已统一为**唯一实现**：

> 已接通来源共用 Runweave Hook bridge 与飞书发送脚本。Claude 通过原生空闲确认启用飞书，尚不触发桌面系统通知和声音。

```text
AI CLI 任务完成
  -> CLI hook 执行 runweave-hook-bridge --source <src>
    -> launcher 确认是完成事件(STOP_EVENTS)
      -> 校验 RUNWEAVE_* 身份(endpoint/token/terminalSessionId)
         缺任一 -> 静默退出，不通知、不上报
      -> notifyDesktop(source)              # osascript 通知 + afplay 声音 (macOS)
      -> POST /internal/terminal-completion # 绿点上报
      -> 接受后 notifyFeishu(...)           # 分离进程执行飞书过滤、等待与发送
```

原生插件与历史全局 Hook 可能覆盖 Runweave 之外的终端。安装器迁移 Claude 的受管 Hook，保留第三方条目、模型和认证。因此已接通来源的通知与上报都以 `RUNWEAVE_*` 身份为门禁：**只有从 Runweave terminal 启动、pane 带有 `RUNWEAVE_HOOK_ENDPOINT` / `RUNWEAVE_HOOK_TOKEN` / `RUNWEAVE_TERMINAL_SESSION_ID` 的完成事件才会触发通知**；外部终端的 AI CLI stop 事件静默退出。这样隐私与噪声边界由已认证的 Runweave session 控制。

## 飞书脚本随仓库分发

飞书发送脚本是 toolkit hook 资产的一部分，不再依赖本机 `~/.codex/hooks/`：

- **源文件**：`plugins/toolkit/hooks/feishu_stop_notify.sh`。
- **运行副本**：`electron/resources/hooks/feishu_stop_notify.sh`，由 `pnpm toolkit:sync` 从 toolkit 同步，随 `resources/**` 打进 asar（与 app 图标同机制，无需改打包配置）。
- **安装拷贝**：Electron 启动时 `installNotifyAssets()` 把它 `copyFile` 到 `~/.runweave/hooks/feishu_stop_notify.sh` 并 `chmod 0755`。
- **launcher 调用**：macOS/Linux 的 `notifyFeishu` 调 `feishu_stop_notify.sh`；Windows 用当前 Node 启动同一 `runweave-hook-bridge.cjs` 的通知 worker，避免直接执行 `.sh`，stdin 均传入带 Terminal 上下文的 payload。

Windows 通知 worker 不依赖 Bash 或 jq，优先调用所属实例的 `runtime/bin/bound-cli.cjs`；
独立 Stable Server 使用同一配置目录下已安装的 `server/rw.cjs`。不搜索全局 CLI 或其他实例。
时长、查看缓冲和单次领取仍由原有 `rw feishu notify` 执行；失败写所属实例的
`runtime/feishu-notify.log`。权威实现位于 `packages/agent-bridge/hooks/runweave-hook-bridge.cjs`，
通过 `pnpm agents:build` 同步 Toolkit、Pi 与 Electron 副本。
Hosted PTY 的网关不代理飞书接口；CLI 使用所属实例已有登录态访问同一 Backend 的
资格查询与发送 API，继续执行同一份通知策略，无需重启持有终端的 Host。

### 集中 Bridge

`services.feishu.role` 默认为 standalone；hub 把一个飞书应用的收发和 v3 话题状态集中到
一份 `rw feishu bridge`。各 Backend 在 node 角色使用现有持久 identityId 与独立 token
主动连入中心，Hook 仍先按本机政策领取发送资格，再通过本机认证入口和 WSS 转发通知。
机器不保存飞书密钥，中心不按 IP 调用远端 rw。

中心 `(chatId, rootMessageId)` 查出 `(backendId, terminalSessionId)`，使用该认证连接提交
固定 prompt_replace + submit；Backend 与原 HTTP 输入入口共用 `submitTerminalInput`，
继续选择当前活动 Panel。只处理已有绑定话题回复，没有新增任务或手动选机器入口。
未尝试输入保留 120 秒等待，已尝试未知结果不重投；通知无离线补发。
实现入口为 CLI `feishu/hub-runtime.ts` 与 Backend `feishu/runtime.ts`；协议在 shared。
配置、切换与状态版本合同见 [飞书部署](../deployment/feishu-app-integration.md)。

### 应用机器人 Terminal 话题会话

应用模式（默认，未启用 `services.feishu.legacyWebhook.transport=webhook`）时，脚本把完成通知 payload 和已生成文案交给
`rw feishu notify --stdin --json`。目标群中的 `(chatId, terminalSessionId)` 长期映射到
一个飞书话题：第一条真实 completion 通知就是顶层 root，后续通知通过
`reply_in_thread` 回复同一 root。v2 state 只保存 topic 和 24 小时 processed 幂等记录；
topic 本身没有 TTL，旧版 message binding 不迁移，也不累计非根通知记录。
首次建 root 遇到 timeout、reset 或 HTTP 5xx 等传输结果未知错误时，会在 30 秒 claim lease
内用同一个飞书 UUID 最多重试一次；仍无法确认时保留 creating，后续通知继续用原 UUID
恢复，避免双 root。

单机运行的 `rw feishu bridge` 通过飞书官方 SDK 长连接接收目标群全部消息。allowlist
用户在已绑定话题中发送纯文本时无需 `@bot`：root 只决定 Terminal，Topic 内所有文本均由
Backend 选择投递时的当前活动 Panel。Bridge 复用正常登录态 Terminal Input API 投递一次，
不等待新的 completion。成功只在用户消息上添加 `DONE`
reaction；失败回复留在原话题，回执失败也不会重投 Terminal。

同 topic 的入站消息在进程内串行，避免 `prompt_replace` 交错；不同 topic 可以并行。
入站事件先写入 owner-only 状态文件再确认接收，消息从创建时间起最多等待 120 秒。
每次后端请求最多 15 秒；发送前后端不可达、认证失败、限流或 5xx 时每 2 秒重试。
确认终端输入请求开始前先持久化标记；请求开始后的网络错误或超时记为 unknown，不自动重投。
401 是明确拒绝，可以刷新认证后继续尝试。成功以 Input API 的 inputAccepted/inputEnqueued
为准，不因随后查询历史失败而误报投递失败。相同 message_id 的重复事件不会重复输入。
Bridge 重启后只恢复未开始发送且未过期的事件；发送已开始的中断记录转为 unknown。
超过等待窗口的消息明确失败，避免唤醒后执行长时间积压的旧指令。

Bridge 在整个运行周期持有单实例锁，收到退出信号后关闭 WebSocket、取消等待并释放锁。
锁记录进程所有者，进程崩溃后的残留锁可以恢复。飞书 SDK 负责正常心跳与重连；Bridge 每
15 秒检查连接，检测到超过 60 秒的时间跳变、终止失败或超过 120 秒未连通时重建连接。
后端探测独立执行，恢复状态记录带时间戳的 backend_ready/backend_unavailable。
常驻客户端认证失败后重新读取同一后端、同一 profile 的凭证；跨进程刷新串行执行，配置原子
替换，避免轮换 refresh token 后旧 Bridge 永久失效。显式环境 access token 不自动刷新。
网络恢复不能替代已经注销的登录，也不能恢复电脑重启前已丢失的进程内任务。

Terminal 被确认删除时清除本地 topic，exited 状态保留。复用 topic 前以及通知回复失败后，
只有消息详情 API 明确证明 root 已删除才清除并由当前真实 completion 重建；网络、限流和
权限错误保留原 root。

迁移期间可显式设置 `FEISHU_NOTIFY_TRANSPORT=webhook` 保留旧自定义机器人单向通知。
两种 transport 互斥，不支持双发。应用模式稳定后可删除群内旧自定义机器人。

### 飞书脚本核心流程（macOS/Linux）

1. 从 stdin 读 payload JSON，只处理 `Stop` / `SubagentStop` 事件，其它直接 `return 0`。
2. 检查绑定的 runtime config root/instance；业务配置由绑定的 `rw` 从实例 `settings.yaml` 读取。
3. 从 payload 取 `cwd` 和 `session_id`。
4. 通过 `runweave-hook-payload.cjs` 与 Backend 完成 Hook 共用回复提取：优先明确的最终回复字段（包括 `last_assistant_message`），否则读取 transcript 数组或文件末尾最多 1 MiB，兼容 Codex、Claude 和 Coco 的文本记录，排除带 commentary phase 的中间消息；Coco 文件路径仍支持按 session ID 兜底。飞书正文截断 2500 字。
5. 解析终端 ID：payload 的 `terminalId`/`terminalSessionId` 优先，否则 fallback 到 `RUNWEAVE_TERMINAL_SESSION_ID`/`RUNWEAVE_TMUX_SESSION_NAME`，再 fallback 到 `tmux display-message`。
6. 拼成 `路径: <cwd>(<terminalId>)` 加最后一条 assistant 回复的紧凑文本；默认交给 `rw feishu notify` 通过应用机器人发送，显式 webhook transport 时调用旧群机器人 Webhook。
7. 全程错误只写 `~/.runweave/feishu_notify.log`，不影响 CLI。

### 敏感配置（env 控制、默认静默）

应用凭据或兼容 Webhook 地址与密钥**不进仓库**。脚本优先读取
飞书业务配置使用实例 `settings.yaml` 的 `services.feishu` 域，旧 env 仅可通过显式配置迁移导入。
角色、凭据和配置样例见 [飞书部署](../deployment/feishu-app-integration.md)。脚本依赖 jq，
错误写入绑定实例的 `runtime/feishu-notify.log`，不会阻塞 Agent Stop Hook。

### 运行依赖

飞书脚本依赖 `jq` 解析 payload，依赖 `openssl`（默认 `/opt/homebrew/bin/openssl`，否则回退 `PATH`）做加签。**macOS 默认不带 `jq`**，缺失时脚本会在 `~/.runweave/feishu_notify.log` 记录 `skip: jq missing` 并静默跳过——表现为 env 配好了却收不到飞书消息。需 `brew install jq`。排查飞书不发时，先看该日志。

## launcher 关键函数

launcher 源码放在 `plugins/toolkit/hooks/runweave-hook-bridge.cjs`，运行副本在
`electron/resources/hooks/runweave-hook-bridge.cjs`。Electron 启动时
`writeLauncherScript()` 会把运行副本安装到 `~/.runweave/bin/runweave-hook-bridge`；
仅当资源文件缺失时才回退到 `electron/src/hooks/hook-launcher-script.ts` 的
`buildLauncherScript()`。

- **`notifyDesktop(source)`**：仅 macOS。按 source 映射标题（Codex/Claude/Trae），`osascript` 弹 “<Name> 完成了 / 回来接管终端”，`afplay` 播放 `Glass.aiff`。子进程 `detached` + `unref`，失败静默。**无 codex 特判**。
- **`notifyFeishu(payload, source, terminalSessionId, terminalPanelId)`**：调 `~/.runweave/hooks/feishu_stop_notify.sh`，存在才执行，stdin 传带 Terminal 路由上下文的 payload。**无 codex 特判**。
- **source 归因**：插件级 hook 优先使用显式 `RUNWEAVE_HOOK_SOURCE`；没有显式值时，按正在执行的插件目录判定（例如 `.codex/...` -> Codex），最后才看外层 `CODEX_PLUGIN_ROOT` / `CLAUDE_PLUGIN_ROOT` 等环境变量。这样即使 Codex 终端继承了 Claude 相关环境变量，也不会把飞书文案误写成 “Claude 任务完成”。

## codex 旧条目清理

早期接入曾在 `~/.codex/hooks.json` 注册过 `notify.sh` / `feishu_stop_notify.sh` 以及 Runweave launcher hook。Codex 迁到 Toolkit 插件级 `hooks.json` 后，`installCodexHooks()` 只作为兼容清理层：移除命令指向 `notify.sh` / `feishu_stop_notify.sh` 的旧通知条目，并清理带 `_runweaveManaged` 或旧 bridge 路径的 Runweave 全局条目（保留第三方 hook），避免双发。

> 边界：用户自带的 `~/.codex/config.toml` 的 `notify`（turn-ended → notify.sh）属用户自有配置，本方案不改它。若用户保留该项，codex 桌面通知可能仍叠加一遍；如需彻底只响一遍，由用户自行关闭 config.toml 的 notify。

## 关键代码路径

- launcher / 飞书脚本源码：`plugins/toolkit/hooks/`
- Codex / Trae CLI 插件级 hook 注册：`plugins/toolkit/hooks.json`
- launcher 安装 + 脚本拷贝：`electron/src/hooks/hook-installer.ts`（`writeLauncherScript` / `installNotifyAssets` / `installCodexHooks` / `installTraeHooks`）
- Codex/Trae 旧全局配置兼容清理：`electron/src/hooks/hook-installer-config.ts`
- 资源缺失时的 launcher 生成兜底：`electron/src/hooks/hook-launcher-script.ts`
- Electron 运行副本：`electron/resources/hooks/`
- 安装入口注入 resourcesDir：`electron/src/main.ts`（`installHooksIfNeeded({ resourcesDir })`）
- 前端绿点收到完成事件时的提示音：`frontend/src/components/terminal/terminal-workspace.tsx`、`frontend/src/features/terminal/feedback/bell.ts`

## 验证

静态检查：`pnpm --filter ./electron typecheck && pnpm --filter ./electron lint`

端到端（macOS，需实例 `settings.yaml` 配好飞书角色）：

1. `pnpm dev:electron` 启动，使 launcher 与脚本被重写/拷贝为最新。
2. 确认拷贝：`ls -l ~/.runweave/hooks/feishu_stop_notify.sh`（存在且可执行）。
3. 模拟各来源完成事件，验证每次只通知一遍。launcher 受 `RUNWEAVE_*` 身份门禁保护，必须在**带身份的上下文**里执行，否则会静默退出（这是预期行为，见第 6 步）。

   方式 A（推荐，最贴近真实路径）：在一个 Runweave terminal pane 内直接执行——该 pane 已自带 `RUNWEAVE_*`：

   ```bash
   printf '{"hook_event_name":"Stop","source":"codex","cwd":"'"$PWD"'","last_assistant_message":"验证"}' \
     | ~/.runweave/bin/runweave-hook-bridge --source codex
   # 同样替换 --source trae / --source claude
   ```

   方式 B（在普通 shell 手动模拟）：显式导出身份再执行。`RUNWEAVE_HOOK_TOKEN` 是敏感值，请从目标 Runweave pane 里用 `env | grep '^RUNWEAVE_'` 读取真值，不要外泄或贴进公开日志：

   ```bash
   export RUNWEAVE_HOOK_ENDPOINT='http://127.0.0.1:<backend-port>/internal/terminal-completion'
   export RUNWEAVE_HOOK_TOKEN='<从目标 pane 的 env 读取>'
   export RUNWEAVE_TERMINAL_SESSION_ID='<目标 terminal session id>'
   printf '{"hook_event_name":"Stop","source":"codex","cwd":"'"$PWD"'","last_assistant_message":"验证"}' \
     | ~/.runweave/bin/runweave-hook-bridge --source codex
   ```

   预期：每次一条 “<Name> 完成了” 系统通知 + 一次 Glass 声音；同一 Terminal 的飞书
   completion 全部进入同一话题。

4. 确认 codex 不再双发：检查 `~/.codex/hooks.json` 已无 `notify.sh` / `feishu_stop_notify.sh` 条目。
5. 未配置飞书 env 时：通知与声音正常，飞书静默跳过、无报错。
6. 身份门禁负向验证（回归护栏）：在**不带任何 `RUNWEAVE_*`** 的普通 shell 里执行第 3 步的 `printf | launcher`，预期**完全静默**——无系统通知、无声音、无飞书、不向 backend 上报。若此时仍发出通知，说明门禁被放宽，是回归。

## 设计取舍

- 单一实现（全部走 launcher）：消除两套逻辑与 codex 特判，随 Runweave 发布统一更新。
- 飞书脚本纳入仓库 + 安装拷贝：脚本可版本管理、随应用分发；密钥仍只在本机 env，不进仓库。
- codex 自带 config.toml notify 属用户配置，不动；launcher + hooks.json 侧保证不重复。
- 桌面通知目前仅 macOS；其他平台不发系统通知，但绿点与飞书不受影响。
- 通知失败一律静默，绝不阻塞 AI CLI 的任务结束流程。
