# 代码地图与架构索引

本目录描述 Runweave 的**当前系统事实**。先用本页确定运行时和链路，再按需进入专题文档；
历史方案、计划和原型不能替代这里的当前合同。

## 运行时地图

```text
frontend (Web/Electron UI) ── HTTP/WS ── backend ── app-server
           │                             ▲
           └─ preload IPC ── electron    │
packages/app-ios (SwiftUI/SwiftTerm) ── HTTP/WS

packages/shared        跨运行时 TypeScript 合同；Swift DTO 对照接口
packages/browser-ios   Runweave / 随记 iOS 共用 Swift 浏览器；宿主提供业务生命周期
packages/markdown-ios  Runweave / 随记 iOS 共用 Swift Markdown 与语法高亮；零外跳、双图片阻断
packages/remote-desktop-ios ── 独立 TLS ── packages/remote-desktop-host (macOS)
packages/remote-desktop-protocol   远控两个 Swift 运行时共用的线协议
packages/common        Web 前端使用的终端与图片基础能力
packages/runweave-cli  rw 控制面客户端
scripts/dev-session    开发会话与 Beta 生命周期
```

## 目录职责

| 目录                                  | 当前职责                                                              | 首要入口                                                                 |
| ------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `frontend/`                           | Web UI 与 Electron renderer                                           | `frontend/src/App.tsx`                                                   |
| `backend/`                            | 本机 HTTP/WebSocket、Terminal、Activity、Evolution                    | `backend/src/index.ts`                                                   |
| `electron/`                           | 桌面窗口、IPC、内嵌 Browser、Backend 连接与更新；Linux/Windows 为预览 | `electron/src/main.ts`                                                   |
| `packages/app-ios/`                   | 独立 Swift iOS 应用，通过 Backend HTTP/WS 工作                        | [原生包入口](../../packages/app-ios/README.md)                           |
| `app-server/`                         | 独立事件中心、Thread 状态投影和实时消费                               | `app-server/src/index.ts`                                                |
| `packages/shared/`                    | 跨运行时纯 TypeScript 合同                                            | `packages/shared/package.json#exports`                                   |
| `packages/common/`                    | Web 终端与图片基础能力                                                | `packages/common/AGENTS.md`                                              |
| `packages/browser-annotation/`        | Browser 与隔离 HTML 评审共用的纯 DOM 圈选、页内编辑器与样式           | [实现边界](../../packages/browser-annotation/README.md)                  |
| `packages/browser-history/`           | 本机浏览记录、Native Messaging 接收器与只读材料 CLI                   | [记录合同](../../packages/browser-history/README.md)                     |
| `packages/browser-history-extension/` | Chrome / Edge 共用 MV3 采集扩展                                       | [安装入口](../../packages/browser-history-extension/README.md)           |
| `packages/runweave-cli/`              | `rw` CLI                                                              | `packages/runweave-cli/src/index.ts`                                     |
| `scripts/dev-session/`                | Dev Session / Beta Pool 控制面                                        | `scripts/dev-session/cli.mjs`                                            |
| `scripts/evolution-loop/`             | 全权闭环自进化引擎（线上采集、活体评测代谢、PR 修复交付与独立部署）   | [质量与自进化合同](../quality/quality-harness.md#harness-故障与修复验证) |
| `plugins/toolkit/`                    | Runweave 项目技能与 hooks                                             | `plugins/toolkit/.codex-plugin/plugin.json`                              |

改动某个目录前继续读其就近 `AGENTS.md`；完整清单以
`git ls-files '**/AGENTS.md' 'AGENTS.md'` 为准。

独立屏幕采集与本地存储：[ScreenJournal](../../packages/screen-recording-macos/README.md)。
该 macOS 工具采集不依赖 Backend、Electron 或 RemoteDesk；原生 Mac 回放直接读取同进程服务，
iOS 经当前 Backend 鉴权连接该 Mac 同用户的 Unix socket。关闭 Backend 不停止采集。
原生回放区分逻辑录制区间与有界证据页：区间不按固定时长或帧数拆分，长区间可跨页定位；
已打开区间保持冻结，不随新增采样扩展。旧客户端仍只接收安全的单页范围，手机按页替换媒体包。
协议字段、资源上限及兼容边界见[原生回放与在线读取](../../packages/screen-recording-macos/README.md#原生回放与在线读取)，
验收入口见[读取服务](../testing/screen-recording/read-service.testplan.yaml)和
[原生回放](../testing/screen-recording/playback.testplan.yaml)；不提供 Web 回放或额外 TCP 服务。

ScreenJournal 默认展示原始录屏，整理事项为可选辅助能力；分析失败不能阻断采集或回放。
模型在 Backend 外部 worker 执行，每天北京时间 01:00 整理前一天及更早未处理的已启用范围；App owner 固定输入上界并持久化每日完成进度。
事项不按模型批次或应用切换强制拆分。
纯屏幕事实不能独立证明执行成功，也不能把 Agent 并行跨度累计为本人工作时长。
当前合同与验证入口见 [事项分析](../../packages/screen-recording-macos/README.md#事项分析开发中默认关闭)、
[分析验收](../testing/screen-recording/analysis.testplan.yaml)及
[既有日报屏幕来源](../testing/skills/daily-record-screen.testplan.yaml)。
正式来源启用、真实日报迁移、原任务到点执行与手机通知须分别取证，隔离验证不证明这些环节已完成。

独立 NPM 服务端由 `packages/runweave-server/` 分发同源 Backend、App Server 和网页；独立 `@runweave/cli` 唯一提供 rw；
两个服务进程保持独立，生命周期由 `rw server` 管理，当前合同见 [服务端管理](../cli/server-cli.md)。

## 官网边界

`packages/website/` 是独立的 Astro 静态站点，使用 TypeScript 和 CSS，不依赖产品
Frontend、Backend、App Server 或登录态，也不随 npm Server 或桌面客户端分发。
首页介绍电脑上的项目、终端、Agent 与多后端连接；手机作为补充入口。
`/start/` 提供快速开始，`/agent-guide.txt` 与 `/llms.txt` 提供 AI 可读入口，
安装说明共享同一份数据源，不另建 CMS。

预览默认 noindex、禁止抓取且不生成 sitemap；生产构建必须提供真实 HTTPS 根地址，
站点地图只包含首页和快速开始。静态托管须对未知路径返回真实 404；
HTML 与资源整版原子发布和回退，不使用 SPA 首页 fallback。
正文与链接以初始 HTML 提供；外观选择、复制命令为渐进增强，Clarity 仅在生产按配置加载。
素材必须可公开，界面示意与真实运行证据分别标注，不承诺各平台能力完全一致。
构建输入、素材来源、采集边界、发布和验证入口统一见[官网指南](../../packages/website/README.md)。

## 依赖方向

- UI 运行时通过 `@runweave/shared` 使用协议，不导入 Backend 或 Electron 实现。
- `frontend/` 通过 HTTP/WebSocket 连接 `backend/`；在桌面形态下仅通过 preload bridge 请求
  Electron 主进程能力。bridge 类型合同统一由 `@runweave/shared/desktop-bridge` 提供，
  Electron preload 使用完整合同，Frontend 通过可选宿主合同兼容旧安装态能力。
- `packages/app-ios/` 业务通过 Backend API 工作，独立构建，不依赖 Electron 或 Web 源码；
  [远控限定例外](./remote-desktop.md)只通过独立 Swift 包访问用户明确配对的 Mac Host，不复用 Backend 凭据。
- `packages/app-ios/` 与 `packages/suiji-ios/` 共同依赖独立 [Swift 浏览器包](../../packages/browser-ios/README.md) 与 [Swift Markdown 包](../../packages/markdown-ios/README.md)，两个业务 App 不互相依赖；网页数据仍按 App 沙箱隔离。
- `backend/` 通过 `backend/src/app-server/` 消费 App Server，不把 App Server 并入自身状态。
- `packages/shared` 不依赖具体运行时；`packages/common` 不承载协议、存储或 Node/Electron 能力。
- 电脑配置的模型字段通过可选 `modelSelection` 元数据关联推理强度字段。Web 与原生 iOS 设置从当前电脑的模型目录构建级联选择，保存仍使用原配置字段；旧 Backend 未提供元数据时保留通用字段编辑。原生输入框与设置共用选择界面，分别保留当前终端更新和配置草稿保存的生命周期。
- 机械边界由 `pnpm architecture:check` 校验；本文只维护人和 Agent 需要的语义地图。

## 按任务阅读

### Runweave Link

已在可信网络登录并绑定 Mac 的 iPhone 可以通过 Hub 访问该 Mac 的已有终端。
Mac 需要保持唤醒，外网访问默认关闭。扫码为原电脑添加线路，不授予登录权限。
配置加密局域网线路后，自动选路优先直连，失败时尝试 Hub。有 Hub 线路时自动模式
只尝试 HTTPS，使用原有 HTTP 线路需手动固定。

Backend 管理本机 Go Link 子进程。Link 主动向 Hub 建立控制和数据连接，Hub 配对流并
转发密文。手机的 TLS 在 Mac 终止，iOS 校验证书、公钥指纹和电脑身份，Backend
继续校验应用凭据和终端票据。Hub 在线只表明控制通道已建立。

Link 按白名单转发请求。iOS 可以聚焦目标面板并确认已查看的完成版本，不能借这两类
请求改写项目或别名。公网入口不开放密码登录、新建终端、浏览器代理或远控。
已有终端仍可执行命令，断线后应先核实输入结果再决定是否重发。

参阅[单机部署与回滚](../../deploy/runweave-link/README.md)和[蜂窝网络与切换验收](../testing/app/ios-public-mac-link.testplan.yaml)。

### 系统与跨端

关键操作阶段、Clarity 回放关联与本地诊断导出见[客户端操作诊断](./client-action-diagnostics.md)。

| 任务                                    | 文档                                                                                                                                                      |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 网络拓扑、Backend 与 Electron 连接      | [network-topology.md](./network-topology.md)                                                                                                              |
| SSH 远程项目、多连接归属和 Browser 通道 | [ssh-remote-projects.md](./ssh-remote-projects.md)                                                                                                        |
| 开发测试资源占用与手动释放              | [development-resources.md](./development-resources.md)                                                                                                    |
| 跨运行时状态来源、聚合与安全边界        | [runtime-status.md](./runtime-status.md)                                                                                                                  |
| App 移动端连接、页面和安全边界          | [app-mobile.md](./app-mobile.md)                                                                                                                          |
| Mac 局域网远控、独立 Host 与来源边界    | [remote-desktop.md](./remote-desktop.md)                                                                                                                  |
| App Server 总体架构                     | [app-server-architecture.md](./app-server-architecture.md)                                                                                                |
| App Server Event Center 与 Work History | [app-server-event-center.md](./app-server-event-center.md)                                                                                                |
| Mac 电量、手机提醒与统一未读总数        | [device-monitor.md](./device-monitor.md)                                                                                                                  |
| 通用 APNs 通知接口、订阅与投递          | [推送服务](../../packages/push-gateway/README.md)                                                                                                         |
| 本机系统资源监控                        | [system-monitor.md](./system-monitor.md)                                                                                                                  |
| 每日异常大盘与 AI 基线分析              | [Web/Backend 验收](../testing/platform/daily-overview.testplan.yaml)、[iOS 验收](../testing/app/ios-daily-overview.testplan.yaml)                         |
| 全权闭环自进化飞轮、活体评测与自动部署  | [Harness 故障与修复验证](../quality/quality-harness.md#harness-故障与修复验证)、[自进化验收](../testing/platform/autonomous-evolution-loop.testplan.yaml) |

每日大盘（Web/Electron `/daily-overview`、原生 iOS `DailyOverviewView`）遵循仅报异常原则。Backend `/api/daily-overview` 返回异常定时任务、未闭环质量问题、超期观察数、存储满告警，以及读取自 `~/.runweave/evolution-loop/ledger.sqlite` 的自进化飞轮单屏战报字段 `evolutionLoop`（`DailyEvolutionLoopOverview`）。Web 另展示本机 Harness 索引的评测、校准、待处理事件和索引活度异常（每次最多两项明细，距索引上次成功刷新超过 36 小时告警，正常项计入 `filteredNormalCounts`），并通过 `EvolutionLoopSection` 呈现近 24h 回流活题、10 条 `EVAL_SUITES`（含 `runtime-quality`）活体覆盖、已自动合并 PR、最近自动部署/回滚与 `frozenBadCommit` 冻结横幅、5 项北极星指标 7 日趋势及熔断冷却项（纯观测战报，不设人工审批按钮）。`DailyAiAnalysisService` 每日北京时间 `04:00` 后及手动单飞触发（`POST /api/daily-overview/analyze`），通过无沙箱 Codex 对比近 7 日运行摘要、耗时与操作延迟基线并持久化 `daily-overview/ai-analysis.json`。Web 通过 `SuijiConnectionProvider` 只读合并随记 `partial` 缺报日期与异常采集连接，Backend 不保存随记凭据。
AI 延迟分析只纳入近 24 小时有样本的客户端。失败运行的基线包含 `errorCode` 和截断后的
`errorMessage`，用于区分服务中断和执行失败。Web 将只读观察、内容不可用或采集预算限制视为
覆盖状态，仍检查连接错误和超过 36 小时未成功的连接。

全权自进化闭环（`scripts/evolution-loop/`）、10 条 `EVAL_SUITES`（含新增 `runtime-quality`）加独立 `terminal-state` 活体评测、Git PR 自动合并与独立部署回滚边界见 [Harness 故障与修复验证](../quality/quality-harness.md#harness-故障与修复验证) 与 [全权闭环自进化系统验收](../testing/platform/autonomous-evolution-loop.testplan.yaml)。

### Terminal

默认 Shell 配置、启动回退和输入隔离见 [默认终端 Shell](../cli/configuration.md#默认终端-shell)。

Windows npm 终端保活与升级读 [windows-pty-host.md](./windows-pty-host.md)。

长任务监控、三分类与原终端续接读 [terminal-task-supervision.md](./terminal-task-supervision.md)。

| 任务                                                    | 文档                                                                           |
| ------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Terminal 状态来源与消费                                 | [terminal-state.md](./terminal-state.md)                                       |
| 现有终端手机结构化问答                                  | [terminal-questions.md](./terminal-questions.md)                               |
| Terminal 项目移动、Worktree 创建与初始化、Race 生命周期 | [terminal-worktree-context.md](./terminal-worktree-context.md)                 |
| 本地开发服务稳定 URL 与生命周期                         | [terminal-workspace-services.md](./terminal-workspace-services.md)             |
| 文件、Diff、Markdown、会话阅读与 Browser 预览、页内查找 | [terminal-code-preview.md](./terminal-code-preview.md)                         |
| tmux 持久化与恢复                                       | [terminal-tmux-recovery.md](./terminal-tmux-recovery.md)                       |
| 完成事件 Hook                                           | [terminal-completion-hooks.md](./terminal-completion-hooks.md)                 |
| 连接未读数字、桌面与飞书完成通知                        | [terminal-completion-notifications.md](./terminal-completion-notifications.md) |

Pi 原生 CLI 的生命周期、输入与恢复合同见 [Pi Agent](./pi-agent.md)。

### Agent 系统

当前 CLI 适配按领域维护。Backend 的[模型目录](../../backend/src/agent-model-catalog/)负责模型枚举，
[定时任务](../../backend/src/scheduled-tasks/providers/)与 [Evolution](../../backend/src/evolution/providers/)各自拥有后台执行适配。
接入或变更 CLI 时，按消费方核对运行时能力与历史标识兼容性，特别是 `traex`、`trae` 与 `traecli`。
统一注册表的分期提案见 [Git 历史](https://github.com/jackshen3102/run-weave/blob/b951f2ce8e157659a373c900944b9d9fbc6496c6/docs/plans/2026-12-01-unified-agent-provider-architecture.md)。

实例级 Claude 原生目录引用和登录后的只读能力响应见[配置与能力边界](../cli/configuration.md#claude-code-原生引用与能力)。
CLI 探测成功不等同当前会话就绪，未验证的 Claude 操作保持不可用。

外部主 Agent 持续控制专用终端、核对原生轮次并记录验收，见
[终端任务控制](../cli/terminal-task-control.md)。任务决策由主 Agent 负责，Backend 保存执行关联和回执。
独立代码 Review 支持终端页面发起和原生 CLI 的 Skill 代发，由 Backend owner 复用任务执行能力；
来源 Agent 可发起并读取结果，独立 Reviewer 执行审查。快照隔离、持久报告与安全回传见
[Review 合同](../cli/terminal-task-control.md#原生-cli-与终端页面独立代码-review)。

| 任务                        | 文档                                                                                                                                                                                     |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 统一本地 CLI Agent Provider | [agent-providers.md](./agent-providers.md)                                                                                                                                               |
| 定时任务与按需恢复普通终端  | [Web 与 Backend 接入边界](../../frontend/docs/scheduled-tasks.md)、[后台续接与回复](../cli/scheduled-task-cli.md#后台续接与人工回复)、[运行配置](../deployment/overview.md#定时任务运行) |
| 快捷指令后台运行            | [定时任务接入边界](../../frontend/docs/scheduled-tasks.md)、[验收计划](../testing/background-commands/core.testplan.yaml)                                                                |
| 原生 Agent 历史关键词搜索   | [会话搜索合同](../cli/session-search.md)                                                                                                                                                 |
| 普通会话项目经验            | [检索与证据回执](../cli/experience-cli.md)                                                                                                                                               |
| Agent Self-Evolution        | [agent-self-evolution.md](./agent-self-evolution.md)                                                                                                                                     |

会话搜索由 Backend 持有原生记录的 SQLite/FTS5 派生索引，Web、Electron、iOS、CLI 和 MCP 共用该索引。
`packages/agent-history-node` 提供原生格式解析与完整行读取，供会话搜索和日报复用；
两者保留独立投影与生命周期，不以日报或 Activity 代替原文。索引只在查询或手动更新时扫描，
MCP 每个进程首次会话工具调用尝试更新一次；没有启动预扫描、文件监听或定时扫描。
来源、资源预算和证据定位统一见[会话搜索合同](../cli/session-search.md)。

普通定时任务不绑定项目，每次运行使用系统分配的私有目录；Task 不保存项目，Run 的 executionContext 冻结执行位置。所有定时任务与后台运行统一采用全权执行（`full-access`，无沙箱/权限分级，历史 `executionPolicy` 字段静默归一化），并原生支持 `interval` 间隔周期（`15–1440` 分钟，直接托管每 2 小时自进化飞轮，取代外部 LaunchAgent）。
旧项目任务须显式预览并迁移，旧日程迁移后暂停，操作与协议版本见 [定时任务 CLI](../cli/scheduled-task-cli.md)。

快捷指令的“后台运行”接入现有定时任务的 task/run 存储与有界并发队列，支持在快捷指令上选择“纯后台”（`headless`，默认）或“临时终端”（`terminal`）两种运行方式，也支持单次运行覆盖。Backend 校验已保存指令、
实际项目目录和后台默认模型；请求按幂等键去重，运行快照保留项目、worktree 来源与后台运行方式。
`headless` 沿用无终端 `codex exec`；`terminal` 在原项目与 worktree 下静默新建专用 `tmux` 终端（不抢当前终端焦点），复用定时任务免升级检查、免交互审批与跳过 Hook 信任参数，原样发送指令正文，并通过轮次内硬信号加 `agent_idle` 后的旁路 `TaskSupervisionClassifier` 遵循“宁留勿删”：仅高置信 `completed`（或确认中断的主动停止）自动关闭临时终端，`continue` 在同一临时终端内续跑（最多 3 次），`blocked`、`hold`、运行异常或人工按键接管一律保留终端并绑定 `ready`。在 `TERMINAL_TMUX_SHUTDOWN_POLICY=preserve`（Stable 默认）下，`terminal` 临时终端跨桌面/Backend 重启存活，旧 Backend 正常退出时只释放内存监听而不终止该 `tmux` 终端，新 Backend 启动后自动认领续管输出与完成回收；桌面端更新门禁放行已登记跨重启租约的临时终端运行（`headless` 纯后台运行活跃时仍等待其结束），并以单实例更新锁防止并发自更新冲突。
Web 和原生 iOS 的快捷指令面板按当前电脑展示所有项目的后台运行，需处理任务优先；支持将已结束的快捷指令运行移至历史：Backend 持久化 `archivedAt`，主列表与需处理计数排除归档记录，历史仍保留原始状态、业务结果、输出和恢复入口。
未结束（含 waiting）的运行不可归档，新执行不继承旧记录的归档标记。两端对已保留终端直接进入原会话，其余按原有恢复合同打开对话；没有可恢复对话时可在原项目与工作区新建终端。通知、恢复及跨端交互仍须按
[快捷指令验收计划](../testing/background-commands/core.testplan.yaml)取得真实证据，代码接通不等于端到端验收通过。

## Browser 插件

右侧浏览器的统一内置插件宿主、按 Profile 管理的 Chrome 解包扩展和兼容边界见
[插件宿主](../../electron/src/browser/plugins/README.md)。浏览记录作为首个内置插件集中接入，
Frontend 和工具菜单消费通用插件合同，不承担功能专属分支。

## 随记

独立云服务、Swift App 和交付证据见 [随记 M1](./suiji.md)。
schema 16 将素材迁入独立浏览，记录、待办与工作查询不包含浏览。
浏览和工作使用独立 MCP 领域凭据、版本与输入；旧记录、修订、跟进及附件通过只读归档保留。
账号事务切换、兼容冻结请求和历史工作审计见 [服务合同](../../packages/suiji-server/README.md#独立浏览与迁移schema-16)，
原生草稿与分享规则见 [iOS](../../packages/suiji-ios/README.md)，采集入口见
[browse-record](../../plugins/toolkit/skills/browse-record/SKILL.md)。

## 维护规则

- 新增跨运行时当前合同时更新本页；单一目录的入口与限制优先写入该目录 `AGENTS.md`。
- 专题文档链接真实源码与验证命令，不复制可从代码直接读出的长实现清单。
- 新增或移动文档后运行 `pnpm docs:check`。
