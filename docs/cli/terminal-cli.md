# Runweave Agent CLI 控制面

`rw` 是 Runweave backend 面向外部 agent 的命令行控制面，用于发现应用状态、管理 terminal project/session、发送输入、读取 terminal 上下文并回收明确指定的 project/session。CLI 通过 Backend 操作终端；主 Agent 可使用 `terminal task` 持续交办和验收，终端运行时由 Backend 管理。

## 版本与构建追溯

`rw --version` 返回已安装 CLI 的发行版本；`rw version --json` 同时返回
`build.sourceRevision`、`build.sourceDirty`、`build.builtAt` 和 `build.contentSha256`。
源码直接构建时返回源码包版本与构建信息，尚未分配发行内容哈希。

Stable 桌面更新与 `pnpm cli:publish:local` 使用同一发布流程。包内容变化时按本机该 npm
prefix 的已安装版本与发行历史递增 minor，例如 `0.10.0 → 0.11.0`；相同内容重复更新
保留原版本和原构建信息。Git HEAD 或构建时间单独变化不触发新版本。
首次迁移缺少追溯信息的旧安装也会生成新版本。切换旧 worktree 或恢复旧代码后再次发布，
仍从发行历史递增；安装失败已预留的版本号不会重用。

发行版本只写入安装包，不改源码 `package.json`。每个 npm prefix 下的
`lib/runweave-cli-releases/<version>/` 保留 `release.json`、安装包和成功安装回执
`installed.json`，用于定位当时的确切构建；本机同一 prefix 的发布由进程锁串行保护。
不同机器的本地版本号不构成全局唯一标识，跨机器追溯请同时提供内容哈希。

## 最小接入

源码仓库内使用：

```bash
pnpm cli:build

node packages/runweave-cli/dist/index.js auth login \
  --base-url http://127.0.0.1:5001 \
  --username admin
```

包安装后可直接使用 `rw`：

```bash
rw auth login --base-url http://127.0.0.1:5001 --username admin
```

登录信息保存在 `~/.runweave/config.json`，文件权限为 `0600`。也可以用环境变量覆盖：

```bash
RUNWEAVE_BACKEND_PORT=5001
RUNWEAVE_BASE_URL=http://127.0.0.1:5001
RUNWEAVE_ACCESS_TOKEN=<access-token>
```

本地后端端口默认是 `5001`。仅需要切换端口时使用
`RUNWEAVE_BACKEND_PORT=5111`，单次调用可以使用 `--backend-port 5111`；
需要自定义 scheme、host 或路径时使用 `RUNWEAVE_BASE_URL`。优先级是：
命令行 `--base-url`（仅 `auth login`）> 命令行 `--backend-port` >
`RUNWEAVE_BASE_URL` > `RUNWEAVE_BACKEND_PORT` > profile baseUrl > 默认端口。

## Agent 投递闭环

Dots 等主 Agent 按“一任务一终端”持续交办、观察和验收时，使用
[终端任务控制](./terminal-task-control.md)的 `rw terminal task`。下文普通 send 仍只表达输入投递。

OpenCloud、OpenClaw、Hermes 等外部 agent 的首期推荐流程：

```bash
rw health --json
rw app overview --json

PROJECT_ID=$(
  rw project ensure --name runweave --path "$PWD" --json \
    | jq -r '.projectId'
)

TERMINAL_ID=$(
  rw terminal create --project-id "$PROJECT_ID" --cwd "$PWD" --json \
    | jq -r '.terminalSessionId'
)

rw terminal send "$TERMINAL_ID" \
  --text "pnpm typecheck" \
  --mode line \
  --json

rw terminal history "$TERMINAL_ID" --tail 200 --plain
```

`send` 成功只代表 backend 已鉴权、已找到目标 terminal，并已接受输入；不代表普通 shell 命令执行完成、成功退出或输出符合预期。普通 shell 命令的完成判断不属于 CLI 投递控制面的职责，调用方后续应通过 `history`、`snapshot` 或其它机制读取结果。

`send --confirm short` 只做短确认，不等待 AI CLI 长任务完成。JSON 会返回 `transport`、`inputAccepted`、`inputEnqueued`、`runtimeKind`、`echoObserved`、`observedState`、`confirmConfidence`、`tailBefore` 和 `tailAfter`，供调用方决定是否重试、读取 snapshot 或向用户说明已投递。

需要原子提交并事件驱动等待受支持 Agent 收敛，或在普通命令下等待特定输出行时，可使用通用编排原语（Backend 实现见 [terminal-wait-service](../../backend/src/terminal/application/terminal-wait-service.ts)，共享合同见 `@runweave/shared/terminal/wait`）：

```bash
# 提交并等待进入 idle 或 blocked（默认开启阻塞态拒送与 5 秒活动门禁）
rw terminal send "$TERMINAL_ID" --text "继续" --wait [--until idle,blocked] [--timeout-ms 120000] [--allow-blocked] --json

# 普通 shell 命令有界等待匹配输出（与 Agent 生命周期解耦）
rw terminal wait-output "$TERMINAL_ID" --match "READY" [--panel main] [--lines 120] [--timeout-ms 60000] --json
rw terminal wait-output "$TERMINAL_ID" --regex "Listening on :[0-9]+" --json
```

`send --wait` 规则：

- 发送前通过 `AttentionService` 只读检查目标面板是否已处于结构化 `needs_action` / `blocked`；默认拒送并返回 `HTTP 409`（`AGENT_BLOCKED`，非 0 退出码），**不写入任何字节**；显式传 `--allow-blocked`（或 `--reject-if-blocked=false`）时才允许继续发送。
- 先订阅 `TerminalEventService` 再提交输入（未显式指定 `--mode` 时默认 `line` 提交）。若发送前不在 `agent_running`，启动默认 5 秒活动门禁（`--activity-gate-ms`，上限 30000）：未观测到 `agent_running`、OSC `working` 或结构化阻塞时返回 `outcome: "stalled"`（`code: "AGENT_PROMPT_STALLED"`），避免在 `shell_idle` 或未真正提交时误判 `settled`。
- 通过活动门禁后事件驱动等待命中 `--until`（`outcome: "settled"`）；超时返回 `outcome: "timeout"`（`code: "WAIT_TIMEOUT"`，提示输入已提交、切勿盲目重发）。单 Backend 进程并发 wait 上限为 32（超限 `429`），HTTP 连接断开立即清理订阅。遇到不支持新端点的旧版 Backend（`404`/`501`）直接报错提示升级服务端，不回退盲等。

`inputAccepted=true` / `inputEnqueued=true` 只在 backend 的 HTTPS input 接口已鉴权、找到目标 terminal，并且 `runtime.write(...)` 调用未抛错后出现。若 backend 返回 4xx/5xx，CLI 会以非 0 exit code 失败，不把传输层成功误报成投递成功。

常用输入模式：

```bash
rw terminal send "$TERMINAL_ID" --text "pwd" --mode line --json
rw terminal send "$TERMINAL_ID" --text "/compact" --mode codex_slash_command --json
rw terminal send "$TERMINAL_ID" --text "raw bytes" --mode raw --json
```

旧调用仍可使用 `--enter`。当使用 `--mode line` 时，CLI 不会再额外追加回车。

需要把输入投递给某个 AI CLI 时，可以指定 agent：

```bash
rw terminal send "$TERMINAL_ID" --agent codex --text "继续" --json
rw terminal send "$TERMINAL_ID" --panel reviewer --agent codex --text "继续" --json
rw terminal send "$TERMINAL_ID" --agent traex --agent-overwrite --text "继续" --json
```

`--agent` 使用调用方传入的原始名字，不做归一化；例如 `trae`、`traecli`
和 `traex` 是三个不同 agent。带 `--agent` 但未显式传 `--mode` 时，CLI
默认使用 `line` 模式。

投递前，CLI 会先检查目标 terminal 是否已经处于该 agent 的
`agent_idle` 或 `agent_running` 状态。若目标 terminal 当前没有 agent，
CLI 会发送 agent 名本身作为启动命令，也可以通过 `--agent-start-command`
覆盖启动命令，并在 `--agent-start-timeout-ms`（默认 120000）内等待 agent
状态就绪（其中 `pi` 与 `agy` 会等待引导轮次完成后再投递业务输入，避免提示词在 TUI 启动前被吞）。若同时传入 `--panel` 或 `--role`，agent 启动、clear、exit 与最终
输入都会定向到同一个 panel；`--panel` 优先于 `--role`。

若目标 terminal 已经是同一个 agent，默认直接复用；传 `--agent-overwrite`
时会先发送 `--agent-clear-command`（Pi 默认 `/new`，其它默认 `/clear`）新开一个 CLI 上下文，再
投递输入。若目标 terminal 是另一个 agent，默认失败；传
`--agent-overwrite` 时会先发送 `--agent-exit-command` 退出旧 agent，再启动
指定 agent 并投递输入。未显式设置 `--agent-exit-command` 时，`codex`、
`traex`、`traecli`、`pi` 默认使用 `/quit`，其它 agent 默认使用 `/exit`。

## 读取上下文

桌面/Web 的终端标签右键菜单提供“复制终端 ID”，复制完整的 `terminalSessionId`，
可直接用于下列命令。剪贴板写入失败时界面提示重试；终端名称不替代该 ID。

```bash
rw project list --json
rw project worktree list "$PROJECT_ID" --json
rw project worktree preview "$PROJECT_ID" --json
rw project worktree create "$PROJECT_ID" --name feat-foo [--branch feat/foo] [--base-ref origin/main] [--launch-agent none] --json
rw terminal list --json
rw terminal show "$TERMINAL_ID" --json
rw terminal rename "$TERMINAL_ID" --alias "AutoTodo · 摘要" --json
rw terminal state "$TERMINAL_ID" --json
rw terminal state "$TERMINAL_ID" --explain [--json]
rw terminal history "$TERMINAL_ID" --tail 200 --json
rw terminal snapshot "$TERMINAL_ID" --tail 120 --plain
rw terminal snapshot "$TERMINAL_ID" --lines 120 --unwrap [--json]
rw terminal handoff "$TERMINAL_ID" --tail 120 --json
```

`state --explain` 请求 `GET /api/terminal/session/:id/state?explain=1`，默认输出多行可读诊断摘要，`--json` 输出完整结构（生效状态 `winningSource`、各 Panel 的命令名/活动租约/OSC 7501/待处理权限与问答标记，以及 `Attention` 当前胜出槽位和被压制候选）。`snapshot --unwrap` 对运行中的 tmux 面板通过 `GET /api/terminal/session/:id/snapshot?unwrap=1` 使用 `capture-pane -J -p` 拼接软换行，避免超长日志或 URL 被终端列宽截断；普通 PTY 回退持久化 scrollback 并返回 `unwrapped: false`。

`handoff` 会聚合 `cwd`、`sessionStatus`、`foregroundCommand`、后端 `TerminalState`、tail 和建议命令。`terminalState` 是 App/CLI 共享的权威产品状态；`inferredAgent` / `inferredWorkloadState` 只保留为短确认和诊断辅助，不能作为权限或调度依据。仅有 `activeCommand=codex` 这类前台进程信号时，CLI 不直接断言 agent 正在执行，是否 running 以 `/api/terminal/session/:id/state` 返回的 `TerminalState` 为准。

## Completion Event 边界

Hermes/Feishu 默认应使用 `send --confirm short`，任务完成通知由已有 AI CLI hooks 主动发出，不要默认长时间阻塞等待。

completion event 依赖 Runweave tmux-backed terminal 内启动的 AI CLI 继承 `RUNWEAVE_TERMINAL_SESSION_ID`、`RUNWEAVE_PROJECT_ID`、`RUNWEAVE_HOOK_ENDPOINT` 和 `RUNWEAVE_HOOK_TOKEN`。旧 pane、外部系统终端、hook 未安装或非 tmux fallback terminal 不能依赖 completion 模式完成闭环。

## 飞书 Terminal 话题会话

飞书支持 `services.feishu.role` 三种角色，业务配置读取实例 `settings.yaml`：
默认 `standalone` 保持一个 Bridge 对应一个 Backend；`hub` 集中持有一个飞书应用；
`node` 由 Backend 内置连接模块主动连 hub，无需单独运行 Bridge 或配置飞书密钥。
完整配置、TLS 和状态迁移见 [飞书部署](../deployment/feishu-app-integration.md)。

```bash
rw config validate --instance stable --json
rw feishu bridge --instance stable --json
```

中心启动不读取本地 Backend 登录；node 角色的 bridge/discover 命令被拒绝。
node 的 notify 保留本机通知政策，通过本机 Backend 转发到 hub；hub 不接受缺少机器归属的手动 notify。

不知道本人 `open_id` 时，可先在 Bridge 未运行的机器上执行
`rw feishu discover --json`，再向应用机器人发送一条消息。命令只输出首个用户消息
的 `openId` 和 `chatId` 后退出，不进行 Terminal 投递。

completion hook 在应用模式（默认，未启用 `services.feishu.legacyWebhook.transport=webhook`）时通过
`rw feishu notify --stdin --json` 发送应用机器人通知。同一目标群中的同一机器、同一 Terminal ID
只使用一个长期话题：第一条真实 completion 是 root，后续通知回复该 root 并设置
`reply_in_thread`。topic 不使用 24 小时 TTL；旧版 message binding 不迁移，升级后的
第一条新通知建立新 topic。`FEISHU_BINDING_TTL_HOURS` 已废弃且不再读取。
Hook 调用携带 Backend 返回的 `feishuNotificationId`（普通完成版本号字符串或独立提醒 ID），
CLI 通过原 Hook endpoint/token 领取飞书发送资格。普通完成要求运行满 60 秒，等待 30 秒后
再次核对已读和轮次；跳过时返回 `{ "sent": false, "reason": "notification_policy" }`。
飞书入站回复与结构化需操作提醒绕过过滤；App/Web 的已查看上报不影响桌面提醒和绿点。
没有 Hook 环境、也没有 `feishuNotificationId` 的显式手工 notify 保持立即发送。
在飞书发送端配置 `services.feishu.notifyOpenIds` 数组，可让每条完成通知
（包括首次 root 和后续话题回复）显式 `@` 指定用户。使用发送机器人的应用作用域下的
`open_id`；重复 ID 自动去重，未配置时不添加 `@`。该配置独立于允许终端投递的
`services.feishu.allowedOpenIds`，不改变入站权限，也不使用 `@所有人`。
首次建 root 的 timeout、reset、HTTP 5xx 等不确定传输失败会在 claim lease 内复用同一飞书
UUID 有界重试；后续恢复也沿用该 UUID，不以新的顶层消息猜测结果。

飞书应用必须获得“获取群组中所有消息”权限，订阅 `im.message.receive_v1` 并重新发布版本。
allowlist 用户可在已绑定话题中直接发送纯文本，无需 `@bot`。Bridge 以
`prompt_replace + enter + confirm short` 投递：root 只选择 Terminal，回复非根 completion
与普通话题发言一样由 Backend 选择当前活动 Panel；state 不保存通知到 Panel 的映射。
成功在用户消息上添加 `DONE` reaction，失败回复留在原话题。相同入站
`message_id` 持久化去重，同一话题按事件到达顺序串行处理。
Terminal API 投递以 15 秒为截止时间，包括 401 后的 token refresh 和请求重试；send 前超时
记录 failed，send 已开始后超时记录 unknown。两种情况都会释放串行队列，但相同消息都不会
自动重投。

Terminal 被确认删除时 topic 才清除；Terminal 只是 exited、Backend 不可达或认证失败时
保留。复用飞书 root 前以及回复失败后，只有消息详情 API 明确证明 root 已删除才创建新
root；瞬时网络、限流或权限错误不会换话题。

同一个飞书应用只能运行一个本方案的 Bridge。飞书长连接为集群消费，多台独立
机器同时连接时事件可能被另一台机器消费，无法读取本机 topic state。

Linux systemd 与 macOS LaunchAgent 的常驻配置见
[`feishu-app-integration.md`](../deployment/feishu-app-integration.md)。同一个飞书应用
不要启用第二个 Bridge 服务。

## 显式清理

自动化任务只应清理自己明确持有的 terminal id：

```bash
rw terminal delete "$TERMINAL_ID" --json
rw project delete "$PROJECT_ID" --json
```

CLI 不提供批量删除，也不会按 name、path、project 或 cwd 推断删除目标。删除 project 会级联删除该 project 下的 terminal session。

### Pi Agent

`rw terminal send <id> --agent pi --text "继续" --json` 支持 Pi 原生 TUI。
Pi CLI 身份始终为 `pi`，即使模型 provider 为 `openai-codex`。准备响应的
`starting/command_submitted` 仅表示启动命令已投递；以对应 Pane 的权威状态确认就绪。
项目 trust 或认证界面不会自动被接受。

需要 Pi 0.85.1 起的兼容 0.x 版本，并安装 Runweave Pi 扩展。Desktop 启动时自动
安装扩展及原生 `runweave` skill；已运行的 Pi 用 `/reload` 加载。安装器保留非
Runweave 管理的同名文件。`PI_CODING_AGENT_DIR` 可覆盖默认 `~/.pi/agent`。

Pi 的 `line`、`prompt_paste`、`prompt_replace` 输入先通过当前 Pane 的私有编辑器
连接完整替换文本，再由原生 Enter 提交；运行中提交遵循 Pi 的 steering 语义。
`prompt_replace` 默认只替换草稿，显式 `submit` 才发送。扩展不可用或输入正被占用
时返回失败，调用方保留草稿；不使用 Ctrl+U 猜测多行编辑器的清空行为。
默认 Escape 停止当前请求，`/quit` 退出。Pi 尚不支持 Race worker 配置。

Windows PTY 的 Codex / TraeX 在使用 Enter 提交的 `line`、`prompt_paste` 和 `prompt_replace`
路径中先用 Ctrl+E 刷出原生粘贴缓冲，再发送提交键；长程任务回复复用同一输入序列。
正文只写入一次，不通过重复发送正文或补发多个 Enter 来重试未知结果。

历史只读取扩展登记的 Pi v3 JSONL 会话文件，并按当前分支展示消息、工具和压缩摘要。
恢复使用已校验的 `--session <精确文件>`，文件缺失或 header ID 不匹配时失败，
不会回退到最近会话。

## Antigravity Agent 地区校验故障

本节使用 [cli117/antigravity-hakimi](https://github.com/cli117/antigravity-hakimi)
提供的独立 `agy` CLI 分析与修补脚本，只采用已验证的 CLI 路径，不安装其增强版桌面客户端。
脚本修改本机 `agy` 二进制中 `ValidateAndOnboardAccount` 或 `checkFreeTierEligibility` 的资格分支；它不会改变
代理出口或 Google 账号地区，因此不能替代前置网络排查。固定下方提交是为了让二进制修补逻辑
与验收结果可复现；更新提交前需重新完成同一套分析、签名与真实模型调用验收。

仅当 macOS arm64 或 Linux x64/arm64 的 `agy` 报 `Eligibility check failed`，且 Google 流量的
海外代理出口正常时使用。Google 流量的出口应以该流量的实际出口为准，出口为 `CN` 时先修代理。
本流程实测于 macOS `agy 1.5.18`、`1.5.19`、`1.5.25`、`1.6.4` 和 Linux `agy 1.5.25`。
`1.5.25` 将地区判断移到 `authclient.checkFreeTierEligibility`，守门器会匹配该函数的
`free-tier` 分支，macOS 会在签名校验后修补。其他版本只在只读分析返回
`status: unpatched` 并安全命中已知资格分支时继续。

源码工作区通过托管守门器安装固定补丁与启动前检查；macOS 另装 LaunchAgent 监听升级。
安装器保留官方 `agy` 自动升级；Linux 在下次通过守门器启动时重打补丁，显式执行
`agy update` 后立即重打。只有安全命中资格分支时才原子修补并保存最后一份可用版本；
macOS 还会重新签名。结构不兼容时不改写新版，启动器临时尝试最后一份可用版本：

```bash
uname -m
agy --version

pnpm agy:guard install
pnpm agy:guard status --json
```

安装器写入 `~/.runweave/agy-guard` 和 `~/.zshrc` 中带边界标记的 PATH 块；
macOS 另写入 `~/Library/LaunchAgents/com.runweave.agy-guard.plist`。重复安装会更新托管脚本，
并继续固定已审计提交。
日常诊断、立即重打和卸载入口分别为：

```bash
pnpm agy:guard status --json
pnpm agy:guard repair --json
pnpm agy:guard uninstall --json
```

退出全部旧 `agy` 进程后验收：

```bash
agy_bin="$HOME/.local/bin/agy"
# macOS 另执行：codesign --verify --strict "$agy_bin"
agy models
agy --print-timeout 60s --disable-slash-commands --print 'Reply with exactly: AGY_OK'
```

模型返回 `AGY_OK` 才算恢复。守门器只能处理本地 `free-tier` 资格分支；Google 服务端直接按
出口、账号地区或最低客户端版本拒绝时，最后可用版本也可能失效，须修复代理/账号条件或审核并
更新固定补丁，不能把二进制状态当作真实模型调用成功。

## 跨终端轨迹

用 `show` 核对各来源的证据覆盖，用 `digest` 快速查看子任务、Review、验证命令和近期失败，
用 `export` 将带原始证据指针的轻量 ATIF v1.8 JSON 保存到文件。三个命令均可用
`--terminal <id>` 或位置参数 `<trajectoryId>` 选定目标。省略目标时读取
`RUNWEAVE_TERMINAL_SESSION_ID`。

```bash
rw trajectory show --terminal "$TERMINAL_ID" --json
rw trajectory digest --terminal "$TERMINAL_ID" --max-bytes 4096 --json
rw trajectory export --terminal "$TERMINAL_ID" --format atif --out ./trajectory.json
```

认证后的只读 API 基址为 `/api/trajectory/:trajectoryId` 或
`/api/trajectory/by-terminal/:terminalSessionId`。原路径返回树，`/digest` 支持
`format=json|markdown`，`/export` 返回 ATIF JSON。JSON 摘要默认预算为 4 KiB，
可用 `truncated` 检查是否裁剪。遇到树中标为 `partial` 或 `unavailable` 的来源，
需要回查原始证据才能判断事件是否发生。

Backend 按需聚合已有终端、Activity、子任务、Review、监控和经验记录。新会话通过
`trajectoryId` 和父节点关联，旧会话按可用的来源终端、子任务和 Review 关系回溯。
Codex 生命周期 Activity 事实用 `scope.threadId` 标识原生会话，有轨迹时用 `correlationId` 记录 `traj_*`。
读取历史 App Server 事件时优先使用 `payload.threadId`，其缺失时可从旧的非轨迹 `correlationId` 回溯。AGY 的工具结果以 transcript 为准，
尚未落盘时可显示 `unknown`，后续 Hook 可补记结果。同面板同线程的重复 `PreInvocation`
按用户输入步去重，新输入和无法确认的输入仍记录。

浏览器导航优先按可查询的终端 ID 归属，其次以事件发生时间匹配终端的浏览器分组绑定区间。
刚关闭的终端可在短暂窗口内接收迟到导航，后续重新绑定会截断该窗口。
无终端的后台定时任务与全局浏览器分组默认未归属。
跨窗口子 span 的展示起点最早为根终端起点，裁剪时保留 `details.originStartedAt`。
摘要预算至少为 1 KiB 且存在注入经验时，摘要为最新经验预留空间。
摘要与导出使用脱敏文本及原文定位，完整记录由各来源保管。长任务监控和上下文交接可选用
有界的跨终端摘要。开发验证用 `pnpm trajectory:verify-stage1`，评测入口见
[评测 CLI](./eval-cli.md#跨终端轨迹评测)。
