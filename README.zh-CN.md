<p align="center">
  <img src="packages/website/public/logo.png" alt="Runweave 标志" width="64" height="64" />
</p>

<h1 align="center">Runweave</h1>

<p align="center"><strong>编程 Agent 在你的电脑上运行。换到 iPhone，还是同一个终端。</strong></p>

<p align="center">
  Runweave 是一个可自托管的编程 Agent 工作台，支持 Codex、Claude Code 和 OpenCode。<br />
  你可以把任务分给多个 Agent，独立审查改动，跨终端追踪执行过程。
</p>

<p align="center">
  <a href="https://runweave.jackshen310.cn/">官网</a> ·
  <a href="https://runweave.jackshen310.cn/start/">快速开始</a> ·
  <a href="#工作流示例">工作流示例</a> ·
  <a href="#技术设计">技术设计</a> ·
  <a href="docs/README.md">文档</a> ·
  <a href="README.md">English</a>
</p>

<p align="center">
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/license-MIT-22c55e" alt="许可证：MIT" /></a>
  <a href="https://www.npmjs.com/package/@runweave/cli"><img src="https://img.shields.io/npm/v/@runweave/cli?label=rw%20CLI" alt="Runweave CLI npm 版本" /></a>
  <a href="https://nodejs.org/en/download"><img src="https://img.shields.io/badge/Node.js-22.x-339933?logo=nodedotjs&logoColor=white" alt="需要 Node.js 22.x" /></a>
</p>

![Runweave 桌面端并排显示编程终端和网页预览，iPhone 上打开同一项任务](packages/website/src/assets/hero-website.png)

<p align="center"><sub>界面示意 · Mac 正在构建网站，开发者从 iPhone 补充了一条要求，给安装命令加个复制按钮。</sub></p>

## 为什么用 Runweave？

一个终端里，Agent 正在改代码。另一个终端跑着开发服务，第三个终端里是审查结果。
Runweave 按项目把它们放在一起。即使换了设备，你也能从最初的要求一路追到最后的验证结果。

## 工作流示例

假设你正在开发图中的「快速开始」页面。出门前，你发现用手机选中整条安装命令有点麻烦。

> 把手机上的安装步骤再简化一点，加个复制按钮。复制后粘贴到终端就能直接运行。

1. **从手机补充要求。** 在 iPhone 上打开正在运行的 Codex 终端，发出这条消息。Codex 继续在 Mac 上原来的项目目录里工作。
2. **预览页面。** 回到电脑前，在终端旁打开内置浏览器。构建通过了，按钮也显示「已复制」。剪贴板里到底是什么？
3. **发起独立审查。** 从终端菜单选择「代码 Review」，让另一个 Agent 检查这版改动。假设它发现复制出来的是 `$ npm install`，比预期的 `npm install` 多了一个提示符 `$`，报告就必须附上复现证据。
4. **验证修复。** 把问题交回原来的 Agent。修复后，将复制的内容粘进文本编辑器核对，再对新版改动发起复查。

想一起查看子任务、审查结果和验证命令，可以登录 `rw`，把 `TERMINAL_ID` 设为原终端的 ID，
再读取这项任务的[跨终端轨迹摘要](docs/cli/terminal-cli.md#跨终端轨迹)。

```bash
rw trajectory digest --terminal "$TERMINAL_ID" --json
```

## 核心能力

| 能力                                                                             | 你可以做什么                                                                       |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [本地优先的工作台](docs/architecture/network-topology.md)                        | 按项目管理终端，切换 Mac、Windows 和 Linux 主机，沿用各自的文件和工具。            |
| [多 Agent 协作](docs/cli/terminal-task-control.md)                               | 把子任务分给不同终端，收集执行结果，追问或返工时继续找原来的 Agent。               |
| [独立审查](docs/cli/terminal-task-control.md#原生-cli-与终端页面独立代码-review) | 让另一个 Agent 复查改动，逐条查看问题的复现证据，了解还有哪些检查没做。            |
| [跨终端轨迹](docs/cli/terminal-cli.md#跨终端轨迹)                                | 从一项任务追溯相关子任务、审查结果、验证命令和近期失败记录。                       |
| [工作流评测](docs/cli/eval-cli.md)                                               | 回放评测用例，对比不同轮次的结果，检查任务派发、上下文交接和代码审查是否出现退化。 |
| [原生 iOS 客户端](packages/app-ios/README.md)                                    | 在 iPhone 上查看实时输出、向终端发送输入、阅读审查报告。                           |

终端可以运行已安装的命令行工具。任务派发和独立审查还需要对应的 Agent 与运行环境支持，
详见 [Agent 接入要求](docs/cli/terminal-task-control.md) 和 [Windows 功能范围](docs/cli/server-cli.md#windows-轻量模式)。

<details>
<summary><strong>查看终端管理动态演示</strong></summary>

![Runweave 终端管理演示](docs/assets/readme/runweave-terminal-management.gif)

</details>

## 快速开始

在准备运行 Agent 的电脑或服务器上安装，**无需克隆源码**。

先准备 **[Node.js 22.x](https://nodejs.org/en/download)**。服务端支持 Apple Silicon Mac、
Linux glibc x64/arm64、Windows x64。桌面版的获取方式见[选择你的使用方式](#选择你的使用方式)。

### 1. 安装组件

```bash
npm install -g @runweave/cli@latest @runweave/server@latest
```

### 2. 设置账号，启动工作区

```bash
rw server init &&
rw server doctor --json &&
rw server start
```

初始化时设置账号，保存终端展示的生成密码。诊断检查通过后再启动。保持启动窗口打开，
`server start` 在前台运行。已有实例正在运行时，直接使用它。

<details>
<summary><strong>Windows PowerShell 命令</strong></summary>

在 PowerShell 中使用 `.cmd` 入口。

```powershell
npm.cmd install -g @runweave/cli@latest @runweave/server@latest
rw.cmd server init
if ($LASTEXITCODE -eq 0) {
  rw.cmd server doctor --json
  if ($LASTEXITCODE -eq 0) { rw.cmd server start }
}
```

详见 [Windows 安装与能力边界](docs/cli/server-cli.md#windows-轻量模式)。

</details>

### 3. 开始第一个任务

在这台电脑上打开 **<http://127.0.0.1:5001/>**，登录后选择项目目录、创建终端。
运行你已安装并登录的 Agent，例如 Codex。

```bash
codex
# 也可以运行 claude、opencode 或项目命令
```

Agent CLI 需要单独安装和登录。在另一个终端执行 `rw server status --json` 查看服务状态
（Windows 使用 `rw.cmd`）。

**接下来** · [连接 iPhone](packages/app-ios/README.md) ·
[配置远程访问](docs/architecture/network-topology.md) ·
[服务管理与排障](docs/cli/server-cli.md)

手机访问需要 iOS App，以及受保护、手机可达的后端地址。在手机上，`127.0.0.1` 指向手机自身。
请使用手机能访问的主机地址。

<details>
<summary><strong>让 AI 帮你安装和启动</strong></summary>

把这段话交给能在目标电脑上执行命令的 AI Agent。

```text
请帮我在这台机器上安装并开始使用 Runweave。
先阅读 https://runweave.jackshen310.cn/agent-guide.txt 。
检查已有安装和运行状态，复用现有配置与数据。
按需安装缺失组件、检查诊断，协助我启动本机 Web 工作区并创建第一个项目与终端。
账号密码由我在本机输入，不写入聊天或脚本。
Agent CLI 登录和手机连接分别核对。
```

**给 Agent 的文档入口**

- **安装与首次使用** · [纯文本 Agent 指南](https://runweave.jackshen310.cn/agent-guide.txt) · [llms.txt](https://runweave.jackshen310.cn/llms.txt)。
- **操作工作区** · [终端 CLI](docs/cli/terminal-cli.md) · [任务交办与验收](docs/cli/terminal-task-control.md)。
- **修改代码** · 先读 [AGENTS.md](AGENTS.md) 与目标目录的就近规则，再从 [架构地图](docs/architecture/README.md) 定位运行时。

</details>

<details>
<summary><strong>用 <code>rw</code> 登录和操作终端</strong></summary>

服务启动后，使用初始化时设置的账号登录。

```bash
rw auth login --base-url http://127.0.0.1:5001 --username YOUR_USERNAME
rw project ensure --name my-project --path "$PWD" --json
```

将返回的 `projectId` 设为 `PROJECT_ID`，再将下一条命令返回的 `terminalSessionId`
设为 `TERMINAL_ID`。

```bash
rw terminal create --project-id "$PROJECT_ID" --cwd "$PWD" --json
rw terminal send "$TERMINAL_ID" --text "codex" --mode line --json
rw terminal snapshot "$TERMINAL_ID" --tail 120 --plain
rw terminal handoff "$TERMINAL_ID" --tail 120 --json
```

`send` 成功表示输入已被接受。任务是否完成、结果是否正确，需要继续读取输出并验证。

</details>

## 技术设计

桌面、Web 和原生 iOS 客户端连接到运行终端的主机。客户端通过 HTTP 管理项目和会话，
通过 WebSocket 收发终端输入、输出和状态事件。

```text
Desktop (Electron)     Web     iPhone (SwiftUI)
        └───────────────┼──────────────┘
                        │ HTTP / WebSocket
                Runweave Backend
                        │
                Terminal session
                        │
              Coding agent or shell
```

[架构地图](docs/architecture/README.md) · [网络拓扑](docs/architecture/network-topology.md) · [原生 iOS 客户端](packages/app-ios/docs/architecture.md)

### 手机断网后，Agent 还在运行吗？

在 tmux 模式下，客户端断线后，主机上的 tmux 仍然托管着任务进程。重连时，客户端会带上上次读到的输出位置。
服务端可以补发缺失的输出，也可以先发送当前屏幕快照，再接上实时输出。重连的前提是主机可达、会话仍然存活。

[输出恢复](backend/src/ws/terminal-output-recovery.ts) · [tmux 与直接 PTY](docs/architecture/terminal-tmux-recovery.md) · [Windows PTY Host](docs/architecture/windows-pty-host.md)

### 发出的指令，Agent 收到了吗？

派发子任务时，Runweave 把指令写入终端后标记为 `written`。只有在 Agent 的原始会话里找到唯一匹配的对话轮次，才标记为 `received`。
如果无法确认是否送达，系统会暂停后续派发。用相同的派发 ID、正文和投递方式重试时，系统返回已有记录。

[派发逻辑](backend/src/terminal/tasks/service.ts) · [消息匹配](backend/src/terminal/tasks/turn-observation.ts) · [任务状态与验收](docs/cli/terminal-task-control.md#观察与验收)

### 审查报告对应哪一版代码？

Runweave 在审查开始时保存本轮改动的快照。每条问题都要引用实际执行的检查证据，
检查前后的代码指纹都必须与快照一致。审查结束时，如果工作区的改动已经变化，系统就把报告标为过期。

[证据校验](backend/src/terminal/code-review/report.ts) · [版本比对](backend/src/terminal/code-review/outcome.ts)

## 选择你的使用方式

| 使用方式             | 从这里开始                                                                                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CLI + Web**        | 按上面的快速开始，在电脑或服务器上安装。                                                                                                                                                                      |
| **macOS 桌面端**     | [桌面运行与打包说明](docs/deployment/overview.md#electron-桌面客户端)。                                                                                                                                       |
| **Linux 桌面预览版** | [下载与平台说明](docs/deployment/electron-linux.md)。[Linux desktop Actions](https://github.com/jackshen3102/run-weave/actions/workflows/linux-desktop.yml) 成功的 `main` 构建提供 x64 Artifact，保留 14 天。 |
| **原生 iOS App**     | 用 Xcode [构建、安装并连接](packages/app-ios/README.md)，无需 Web 构建。                                                                                                                                      |

版本标签构建会将 Linux tarball、校验和与 macOS 安装包附到
[GitHub Release](https://github.com/jackshen3102/run-weave/releases) 草稿，由维护者审核后发布。

## 配套工具

- **[随记](packages/suiji-ios/README.md)** — 记下想法，整理待办、浏览与工作。
- **[屏幕日记](packages/screen-recording-macos/README.md)** — 记录屏幕活动，回看当时的现场。
- **[远程桌面](packages/remote-desktop-host/README.md)** — 从手机连接 Mac，直接操作桌面。

## 从源码开发

准备 Node.js 22.x 和仓库锁定的 **pnpm 10.6.2**。

```bash
git clone https://github.com/jackshen3102/run-weave.git
cd run-weave
pnpm install
cp backend/.env.example backend/.env
pnpm dev
```

桌面开发使用 `pnpm dev:electron`。从源码部署到生产环境见 [部署说明](docs/deployment/overview.md)。
安装服务端优先使用上面的 npm 快速开始。

修改前阅读 [贡献与编码规则](AGENTS.md) 和 [验证分层](docs/testing/layers.md)。提交前可以运行以下检查。

```bash
pnpm typecheck
pnpm lint
pnpm docs:check
```

## 深入了解

| 想做什么           | 文档入口                                                          |
| ------------------ | ----------------------------------------------------------------- |
| 查看全部文档       | [文档索引](docs/README.md)                                        |
| 安装和管理服务端   | [Server CLI](docs/cli/server-cli.md)                              |
| 自动操作终端       | [终端 CLI](docs/cli/terminal-cli.md)                              |
| 连接电脑与客户端   | [网络拓扑](docs/architecture/network-topology.md)                 |
| 配置实例           | [配置说明](docs/cli/configuration.md)                             |
| 了解代码结构       | [架构地图](docs/architecture/README.md)                           |
| 报告问题或提出需求 | [GitHub Issues](https://github.com/jackshen3102/run-weave/issues) |

## 许可证

[MIT](LICENSE.md)
