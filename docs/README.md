# Runweave 文档总览

面向 Runweave 工程与智能体的 L1 文档入口。这里只负责把任务路由到下一层索引，
不维护每一份文件的重复清单。

## 从哪里开始

| 你要做什么                                       | 下一步                                                                                                                                                                               |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 先理解代码目录、运行时和依赖方向                 | [architecture/README.md](./architecture/README.md)                                                                                                                                   |
| 修改官网、快速开始、静态托管与 SEO               | [官网工程与部署指南](../packages/website/README.md)                                                                                                                                  |
| 查看重要架构选择及其取舍背景                     | [adr/README.md](./adr/README.md)                                                                                                                                                     |
| 管理定时任务、后台执行与终端恢复                 | [接入边界](../frontend/docs/scheduled-tasks.md)、[CLI、按需运行与后台续接](./cli/scheduled-task-cli.md)、[运行配置](./deployment/overview.md#定时任务运行)                           |
| 查看终端程序状态、手动完成标记与 OSC 7501 验收   | [终端状态](./architecture/terminal-state.md#osc-7501-程序状态)、[手动完成标记](./architecture/terminal-state.md#手动完成标记)、[验收入口](./testing/README.md#osc-7501-终端状态验收) |
| 查看随记浏览来源、采集和验收                     | [独立浏览](./architecture/suiji.md#独立浏览)                                                                                                                                         |
| iPhone 通过公网访问 Mac 已有终端                 | [Runweave Link](./architecture/README.md#runweave-link)、[单机部署](../deploy/runweave-link/README.md)                                                                               |
| 查找 tmux / Windows 压力验收与取证预算           | [终端压力验收合同](./testing/README.md#终端压力验收合同)                                                                                                                             |
| 查看 Claude Code 正文、生命周期、通知与验收边界  | [配置与能力](./cli/configuration.md#claude-code-原生引用与能力)、[验收入口](./testing/README.md#claude-code-集成验收)                                                                |
| 使用或修改 `rw` CLI、会话搜索、终端快照分享      | [CLI 文档](./cli/README.md)                                                                                                                                                          |
| 追查跨终端任务、Review 与验证证据                | [跨终端轨迹](./cli/terminal-cli.md#跨终端轨迹)                                                                                                                                       |
| 在同一工作区派发子任务、处理回执或关闭父终端     | [子任务操作](./cli/terminal-task-control.md#桌面与-web-子任务操作)                                                                                                                   |
| 发起独立代码或计划 Review、读取报告              | [独立代码 Review](./cli/terminal-task-control.md#原生-cli-与终端页面独立代码-review)、[计划 Review](./cli/terminal-task-control.md#独立计划-review)                                  |
| 启动、部署、管理 Beta / Dev Session 或独立服务   | [deployment/README.md](./deployment/README.md)                                                                                                                                       |
| 查看运行依赖和根因排查，或查看每日任务与质量异常 | [运行状态](./architecture/runtime-status.md)、[每日异常大盘](./architecture/README.md#系统与跨端)                                                                                    |
| 管理 AI 评测用例、运行评测与查看对比报告         | [评测 CLI](./cli/eval-cli.md)                                                                                                                                                        |
| 查找 Harness 故障索引、修复 PR 门禁和部署后验证  | [Harness 故障与修复验证](./quality/quality-harness.md#harness-故障与修复验证)                                                                                                        |
| 选择质量门禁、日志或运行证据                     | [quality/README.md](./quality/README.md)                                                                                                                                             |
| 编写、查找或执行测试计划                         | [testing/README.md](./testing/README.md)                                                                                                                                             |
| 查找桌面/Web 终端快捷键、侧栏清理和会话指标      | [终端工作台交互](./architecture/terminal-state.md#桌面与-web-工作台交互)                                                                                                             |
| 查找随记自动待办的派发和交付边界                 | [随记自动待办](./architecture/suiji.md#自动执行待办)                                                                                                                                 |
| 查看历史架构流程或交互原型                       | [历史产物](#历史产物冻结)                                                                                                                                                            |

改动某个运行时或包前，读取目标目录下的 `AGENTS.md`。

独立 Mac 屏幕采集、存储与诊断见 [ScreenJournal](../packages/screen-recording-macos/README.md)。

## 文档分层

### 当前真相

`architecture/`、`adr/`、`cli/`、`deployment/`、`quality/`、`testing/` 描述当前实现、
操作合同和验证入口。它们需要随代码保鲜，是 Agent 判断现状的首要文档来源。

### 过程材料

`plans/` 与 `review/` 只承载临时计划和评审，不代表当前实现。每日文档整理会先把仍有效的结论、
风险与验收入口迁入当前真相，再清空这两个目录；旧过程材料从 Git 历史查阅。
日常生命周期遵循[文档治理](../.agents/rules/documentation.md#生命周期)。

### 历史产物（冻结）

| 目录                                         | 内容                                   |
| -------------------------------------------- | -------------------------------------- |
| [architecture-flows/](./architecture-flows/) | 特定基线的可运行架构、事件流与故障复盘 |
| [prototypes/](./prototypes/)                 | 特定需求阶段的 HTML/JS 交互原型        |

这些目录保留历史证据，但**不代表当前实现**。需要判断现状时回到当前真相和源码。

## 维护合同

- 文档价值、归属和生命周期的唯一规则见
  [`.agents/rules/documentation.md`](../.agents/rules/documentation.md)。
- 每个长期分类由本目录的 `README.md` 维护索引；本页只维护分类入口。
- 新增或移动 Markdown 后运行 `pnpm docs:check`，再执行与实际改动范围相称的验证。
- 纯文档保鲜不顺手修改产品代码；发现代码问题时单独报告和处理。
