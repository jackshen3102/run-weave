---
name: architecture-flow-prototyping
description: "技术架构说明（非产品 UI）：用可运行 HTML 讲清系统运转、端到端/事件/状态流与故障因果；方案交互评审用 visual-plan-review。"
---

# HTML 架构流程原型

用可运行 HTML 把复杂系统讲清楚，并借助流程本身发现潜在问题。核心产物不是某种图形样式，而是读者看完后能理解系统如何运转、边界在哪里、哪些地方值得验证。

拟议变更、产品页面和用户交互方案评审使用 `$toolkit:visual-plan-review`。本技能面向技术说明，页面可以展示架构文字、接口、代码源、证据和诊断信息。

## 只围绕核心目标

先用一句话确定这次最需要讲清的内容，例如：

- 一个事件从 producer 到业务状态如何流动？
- 一个 loop 如何启动、闭环、失败和恢复？
- Project、Terminal、xterm 和 runtime 分别归谁管理？
- 断线、重启、并发或多实例时系统如何保持状态？

所有视觉和交互都服务于这个问题。与核心目标无关的模块，即使真实存在，也不必画出来。

## 表现形式保持开放

根据材料自由选择单页长图、分区流程、泳道、时序、状态机、表格、交互式多视图或新的表达方式。可以只写一个 `index.html`，也可以拆分脚本和结构化数据。

下面两个案例代表不同方向，不是模板：

- `docs/architecture-flows/app-server-event-architecture-flow/`：用交互场景、因果和证据解释事件架构并发现问题。

学习它们如何围绕目标组织信息，不复制页面结构、问题编号、视觉风格或文件数量。

本技能刻意不提供固定 HTML 脚手架，避免为了填模板而堆叠节点或限制表现形式。起步时参考上述案例如何组织信息即可，不要把它们当成页面模板。

## 核心原则

- 画当前架构前先读真实代码、接口、文档、日志或用户提供的材料。
- 让关键关系和结论能够回到来源，不凭视觉效果补事实。
- 先让主线容易理解，再决定是否需要下钻、交互或更多视图。
- 主动寻找潜在问题，但区分事实、推测、边界和复现证据。
- 不把“可能慢”“可能竞态”“可能重复”直接写成已确认故障。
- 代码或结论变化后同步原型，避免留下过时架构图。
- 架构原型只说明和探索系统，不能证明尚未实现的能力已经存在。
- 在 Runweave 仓库中，必须实际使用 `$toolkit:playwright-cli` 验收页面；静态页面也不能只做代码阅读。

## 产物建议

架构流程产物默认放在 `docs/architecture-flows/`，不要放进面向产品 UI 的 `docs/prototypes/`。

最小产物可以是：

```text
docs/architecture-flows/<architecture-slug>/
  README.md
  index.html
```

需要时再增加：

```text
  app.js
  mock-state.json
  prototype-preview.png
```

文件结构服务于表达和维护，不作为验收目标。

## 进入计划或实现

只有用户明确要求后才进入下一阶段。区分当前事实、潜在问题、已验证问题和用户选择的目标架构。不要把技术文档导航、场景开关或未复现风险直接变成产品任务。

需要更多构图启发时读取 [architecture-flow-guide.md](references/architecture-flow-guide.md)。收尾时可用 [architecture-flow-checklist.md](references/architecture-flow-checklist.md) 自检，但不要把它当作固定门禁。进入计划时按需使用 [architecture-flow-handoff-template.md](references/architecture-flow-handoff-template.md)。

## 启动方式

```bash
python3 -m http.server 6188 --directory docs/architecture-flows/<architecture-slug>
```

打开 `http://127.0.0.1:6188/`。
