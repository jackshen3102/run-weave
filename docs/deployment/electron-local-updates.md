# Electron 本地自动更新

本文记录个人 macOS 环境中通过本地 update feed 更新 Runweave Electron 客户端的运行方式。它不是项目默认发布流程，也不把更新时间写入项目代码；定时触发由本机 `launchd` 负责，项目只提供可被外部任务调用的更新能力。

## 目标

- 每天由外部调度器重新打包 macOS 客户端。
- 将更新产物发布到本机 HTTP feed。
- 用新打包出的 `.app` 替换 `/Applications/Runweave.app`，然后重新打开客户端。
- 浏览器或终端窗口不需要保持打开；本地 feed server 由后台任务常驻。

## 项目能力

本文所有命令和路径均属于正式（Stable）通道。打包测试使用有归属的 `pnpm dev:session --profile beta`；历史 `runweave:beta:update` 不再允许创建独立 Beta 环境，也不会替换或重启 `/Applications/Runweave.app`。详见 [Runweave 打包测试资源池](./runweave-beta.md)。

即使从 Beta terminal 执行 `pnpm runweave:update`，正式入口也会忽略 Beta-scoped runtime、App Server、CLI 和更新状态环境，继续使用 Stable 默认路径。

项目侧推荐使用一个统一入口：

```bash
pnpm runweave:update
```

该命令可以从任意 worktree 执行。默认 `auto` 模式会读取上一次本地更新状态：

- 若只涉及前端、后端 bundle 或共享 runtime 合约，构建并安装 runtime 包，然后重启客户端加载新 runtime。
- 若涉及 Electron 主进程、preload、菜单/托盘/updater、resources、builder 配置或本地更新脚本，重新打包 `.app`，替换 `/Applications/Runweave.app`，再重新打开。
- 首次没有本地更新状态时，为避免漏掉 Electron shell 变更，默认选择完整 app 更新。

可选参数：

```bash
pnpm runweave:update --mode runtime
pnpm runweave:update --mode app
pnpm runweave:update --repo /Users/bytedance/Code/browser-hub/feature
pnpm runweave:update --dry-run
pnpm runweave:update --verify-desktop
```

`--verify-desktop` 会在升级后用干净环境启动安装态 App，写入 `~/Library/Application Support/RunweaveLocalUpdate/desktop-verification.json`，并在 App 路径、PID、版本、窗口可见性与 Electron 主 renderer CDP target 完成握手后输出 `desktop verification ready` JSON。页面验收必须显式附着该 JSON 的 `endpoint`；不要把默认端口或 Terminal Browser 的 `9224` proxy 当作主窗口入口。该参数不能与 `--no-restart` 组合。

完整 app 更新会优先使用 `RUNWEAVE_CODESIGN_IDENTITY` 环境变量。未显式配置时，会读取 `backend/.env` 中的 `RUNWEAVE_CODESIGN_IDENTITY`；若该配置为空或身份已不可用，会自动选择本机钥匙串里的第一个可用 codesigning identity，并写回 `backend/.env`。找不到可用身份时才回退到 ad-hoc。若要减少 macOS TCC 在 Desktop/Documents 等受保护目录上的重复授权，可以显式固定签名身份：

```bash
RUNWEAVE_CODESIGN_IDENTITY="Apple Development: ..." pnpm runweave:update --mode app
```

测试计划见 `docs/testing/platform/development-control-plane.testplan.yaml`。

项目侧仍保留三个底层命令：

```bash
pnpm publish:electron:local-updates
pnpm serve:electron:local-updates
pnpm electron:local-update
```

职责分别是：

- `publish:electron:local-updates`：打包 local-updates 版本，并把 `latest-mac.yml`、`.zip`、`.dmg`、`.blockmap` 复制到 `.local-updates/updates/mac/`。
- `serve:electron:local-updates`：从当前工作目录的 `.local-updates` 启动本地静态服务，默认监听 `http://127.0.0.1:5500/`。
- `electron:local-update`：执行一次“发布本地更新产物 → 检查 feed 是否可访问 → 退出 Runweave → 用新构建的 `electron/release/mac-arm64/Runweave.app` 替换 `/Applications/Runweave.app` → 重新打开并验证进程已启动”。

客户端更新 feed 默认地址：

```text
http://127.0.0.1:5500/updates/mac/latest-mac.yml
```

本地 feed server 必须在客户端检查和下载更新时可访问；浏览器页面是否打开不影响服务状态。

## App Server 组件更新

`pnpm runweave:update` 是本地安装/更新入口。它同时处理以下组件：

- Desktop App：Electron shell/native 文件变化、缺少历史 state、shell version
  升级时选择完整 App 更新。
- Desktop Runtime：backend/frontend/CLI 等 runtime-loadable 文件变化时选择 runtime
  热更新。
- App Server：`app-server/`、`packages/shared` 中的 app-server 协议、CLI app-server
  命令、app-server 安装/验证脚本变化时，单独执行 app-server runtime 安装和重启。
- 全局 CLI：Stable 更新构建当前 `rw`，当前 npm prefix 的全局安装与构建内容不一致时
  自动生成递增版本并更新；未安装时补装，内容一致且已有追溯信息则保留版本。
  `rw version --json` 提供源码提交、构建时间和内容哈希；发行包保存在 npm prefix 的
  `lib/runweave-cli-releases/`。规则与 `pnpm cli:publish:local` 一致，详见
  [CLI 版本与构建追溯](../cli/terminal-cli.md#版本与构建追溯)。Beta 不覆盖全局 Stable CLI。

完整 App 在产物构建后确定版本：内容变化才递增，相同产物保留版本，不再每次打包修改
`electron/package.json` 或自动创建版本提交。Backend、Web、App Server 等组件也独立分配产物版本；
规则和发布记录持久化要求见 [版本递增规则](../architecture/runtime-status.md#版本递增规则)。
dry-run 尚未构建产物，因此不承诺新 App 版本；安装后的桌面验证使用实际打包版本。

更新计划开始前记录 Git revision、dirty 状态和未提交/未跟踪文件的内容快照，后续构建、安装阶段及
成功 state 写入前复核。允许起始源码为 dirty，但更新期间不能继续编辑或提交；只有 dirty 标记相同
不够，文件内容也必须相同。Desktop 和 CLI 安装前还核对新产物的 `sourceRevision/sourceDirty`，
不使用旧 revision 环境变量覆盖产物的真实身份。无法读取 Git 状态也会停止，而非视为干净源码。

检测到变化会报告 `UPDATE_SOURCE_CHANGED`（源码变化）或 `UPDATE_ARTIFACT_SOURCE_MISMATCH`
（产物身份不符），保留上一次成功 state，不输出全部完成；停止并发编辑后重新运行更新。
这是阶段边界复核，不是不可变源码副本或原子更新：忽略文件和两次采样间改动后又还原的内容不在保证内。
App Server 的内部安装步骤以及更早完成的组件可能已经生效，不承诺自动回滚；需依据
实际安装/运行身份检查后重试。runtime-only 更新也不要求未重建的 Desktop shell 与新 runtime 的 revision
相同。隔离复现合同见[开发控制面计划](../testing/platform/development-control-plane.testplan.yaml)中的 DCP-019。

dry-run 会同时输出桌面更新模式和 app-server 动作：

```bash
pnpm runweave:update --dry-run
```

关键输出：

```text
[runweave-update] selected mode: runtime|app
[runweave-update] selected app-server action: update|skip
[runweave-update] app-server home: /实例配置根/data/app-server
[runweave-update] selected cli action: sync|skip
[runweave-update] cli command: /npm全局命令路径/rw
[runweave-update] cli npm prefix: /实际全局安装前缀
[runweave-update] shell rw: /实例配置根/runtime/bin/rw (instance stable; binding preserved automatically)
```

实际执行时，各组件分别更新：

1. `mode=runtime` 时先构建并安装 Desktop Runtime；除非传入 `--no-restart`，否则重启
   桌面端。
2. `mode=app` 时先在安装目录所在卷暂存完整 App，再原子替换 `/Applications/Runweave.app`，然后重新打开桌面端。
3. `app-server action=update` 时构建当前源码中的 app-server bundle，安装到
   `app-server home/runtime/releases/<releaseId>`，再通过 `rw app-server restart`
   切换运行中的全局 owner。CLI 最多等待 30 秒，服务通过健康检查后即可继续。超时错误包含 release ID 和服务日志路径。
4. Stable 同步全局 `rw`，核验 npm prefix 下命令指向的文件与本次 CLI 构建 SHA-256 一致，并执行
   `--version`。`cli verification` 和更新 state 的 `cli` 保存动作、全局路径、版本、哈希和当前 shell 入口 `shellCommand`。
   不递增源码版本号，因此同版本号也会按内容更新。CLI 失败则整个命令失败，不报告全部完成。

普通 Stable 桌面重启通过 macOS LaunchServices 进入已登录用户的图形会话。App Server 为本机发现模式时，
启动会清除旧终端继承的 `RUNWEAVE_APP_SERVER_URL` 和 `RUNWEAVE_APP_SERVER_TOKEN`，由新进程发现当前 owner。
如果由桌面端管理随包 Backend，更新器还会等待新桌面进程报告该 Backend 健康，最长 10 分钟。

更新 Desktop 前及退出 App 前检查本机未结束的定时任务；有任务正在排队或执行时停止更新，待运行结束后重试，避免关闭 Backend 取消任务。

Runweave 终端的 `rw` 自动绑定当前实例，并优先进入该终端的 PATH；普通终端使用 npm 全局入口。
更新器校验全局安装，同时识别 Backend 生成的实例包装脚本及其绑定产物摘要；命中实例入口时自动继续，
保留该实例绑定，不要求改 PATH 或选择版本。若独立安装的 `bin/rw` 指向同一前缀的
`share/runweave-cli/<版本>/index.js`，更新器核对本机 `cli-node` 发布记录和产物摘要后保留该版本。
`shell rw` 会显示保留的实例或独立版本，npm 全局入口仍单独同步。未知同名命令、摘要不符
或 npm 全局入口指向其他包时仍停止。dry-run 执行相同检查，但不构建或安装。
两种运行时的版本独立记账，不能用数字大小判断谁更新；更新按各自产物内容决定。
更新后的接口验收使用回执 `cli.commandPath` 指定的全局入口和本轮目标 Backend，不能用实例入口代替。
`--app-server=skip` 不会跳过全局 CLI 同步；此流程不安装 skill。

可以显式控制 app-server 组件：

```bash
pnpm runweave:update --instance stable --app-server=update
pnpm runweave:update --instance stable --app-server=skip
```

`--no-restart` 只表示不重启桌面端，不能和 `app-server action=update` 组合。
如果只想安装 Desktop Runtime 且不重启任何本地服务，必须显式使用
`--app-server=skip --no-restart`。

更新器和自动部署的回滚快照使用目标实例的 `appServer.stateDirectory`，默认位于配置根目录下的
`data/app-server`。显式传入的 `--app-server-home` 必须与实例配置一致，否则更新器在构建前报
`CONFIG_APP_SERVER_ROOT_MISMATCH`。可用 `--dry-run` 核对实际目录。

## 可选 launchd 任务

如需让本机后台自动更新，可安装两个用户级 LaunchAgent：

| Label                               | 作用                                                 |
| ----------------------------------- | ---------------------------------------------------- |
| `com.runweave.local-updates.server` | 登录后启动并常驻 `pnpm serve:electron:local-updates` |
| `com.runweave.daily-local-update`   | 每天 22:00 执行 `pnpm electron:local-update`         |

plist 位置：

```text
~/Library/LaunchAgents/com.runweave.local-updates.server.plist
~/Library/LaunchAgents/com.runweave.daily-local-update.plist
```

日志位置：

```text
~/Library/Logs/RunweaveLocalUpdate/server.out.log
~/Library/Logs/RunweaveLocalUpdate/server.err.log
~/Library/Logs/RunweaveLocalUpdate/update.out.log
~/Library/Logs/RunweaveLocalUpdate/update.err.log
```

本机任务固定在仓库目录 `/Users/jackshen/code/run-weave` 下运行。若仓库迁移、Node/pnpm 路径变化，需同步更新 plist 中的 `WorkingDirectory`、`PATH` 和命令路径。

当前如果不需要自动更新，可以不安装这些 plist；`pnpm electron:local-update` 仍可手动执行。

## 验证

确认本地 feed server 正在运行：

```bash
launchctl print gui/$(id -u)/com.runweave.local-updates.server
lsof -nP -iTCP:5500 -sTCP:LISTEN
```

确认 feed 可访问：

```bash
curl -fsS http://127.0.0.1:5500/updates/mac/latest-mac.yml
```

确认 server 使用的是当前仓库目录：

```bash
lsof -nP -iTCP:5500 -sTCP:LISTEN
lsof -p <server-pid> | grep ' cwd '
```

期望 cwd 为：

```text
/Users/jackshen/code/run-weave
```

确认 Runweave 从 `/Applications` 运行：

```bash
ps -axo pid,ppid,stat,lstart,command | grep '[R]unweave'
```

期望主进程路径类似：

```text
/Applications/Runweave.app/Contents/MacOS/Runweave
```

如果路径是 `/Volumes/Runweave .../Runweave.app`，说明仍在运行 DMG 挂载卷里的客户端。先退出旧进程并从 `/Applications` 打开：

```bash
osascript -e 'tell application "Runweave" to quit'
open /Applications/Runweave.app
```

## 常见问题

### `latest-mac.yml` 返回 404

通常是 `serve:electron:local-updates` 在错误的工作目录中启动。该服务只读取其启动目录下的 `.local-updates`。

检查：

```bash
lsof -nP -iTCP:5500 -sTCP:LISTEN
lsof -p <server-pid> | grep ' cwd '
```

如果 cwd 不是 `/Users/jackshen/code/run-weave`，停止错误进程并重启 LaunchAgent：

```bash
kill <server-pid>
launchctl kickstart -k gui/$(id -u)/com.runweave.local-updates.server
```

### 仍然运行旧版本

macOS 会优先激活同一 bundle id 的既有实例。Runweave 主窗口关闭时会隐藏到后台，不等同于退出。确认没有旧版 DMG 进程残留：

```bash
ps -axo pid,ppid,stat,lstart,command | grep '[R]unweave'
```

如仍在 `/Volumes/Runweave ...` 下运行，退出后再从 `/Applications` 打开。

### feed 版本比客户端版本新但未更新

当前本机定时任务不再依赖客户端自更新完成安装，而是由 `pnpm electron:local-update` 直接替换 `/Applications/Runweave.app`。如果 feed 版本比客户端版本新但客户端没有更新，优先检查 daily update 日志和 `/Applications/Runweave.app` 是否被替换。

当前客户端版本：

```bash
plutil -p /Applications/Runweave.app/Contents/Info.plist | grep CFBundleShortVersionString
```

feed 版本：

```bash
curl -fsS http://127.0.0.1:5500/updates/mac/latest-mac.yml | grep '^version:'
```

daily update 日志：

```bash
tail -n 200 ~/Library/Logs/RunweaveLocalUpdate/update.out.log
tail -n 200 ~/Library/Logs/RunweaveLocalUpdate/update.err.log
```

## 卸载本机定时任务

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.runweave.local-updates.server.plist
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.runweave.daily-local-update.plist
rm ~/Library/LaunchAgents/com.runweave.local-updates.server.plist
rm ~/Library/LaunchAgents/com.runweave.daily-local-update.plist
```

如需清理日志：

```bash
rm -rf ~/Library/Logs/RunweaveLocalUpdate
```
