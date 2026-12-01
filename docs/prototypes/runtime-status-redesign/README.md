# 运行状态面板重构与 AI 自动排查（可视化方案原型）

- **原始目标**：把当前纵向堆叠 3 遍清单且混入大配置表单的右侧运行状态抽屉重构为清爽、聚焦异常与 AI 自动排查闭环的 3-Tab 抽屉。
- **源码基线**：
  - `frontend/src/components/runtime-status-panel.tsx`
  - `frontend/src/features/runtime-status/services.tsx`
  - `frontend/src/features/runtime-status/versions.tsx`
  - `frontend/src/features/configuration/panel.tsx`、`desktop-status.tsx`
  - [原实施计划（Git 历史）](https://github.com/jackshen3102/run-weave/blob/b951f2ce8e157659a373c900944b9d9fbc6496c6/docs/plans/2026-11-30-runtime-status-ai-auto-triage.md)。当前实现见[运行状态架构](../../architecture/runtime-status.md#异常自动排查与分级自愈)。
- **打开路径**：在 Runweave 终端点击 [index.html](./index.html) 预览，或从 `/prototypes` 选择本项目下的 `runtime-status-redesign`。修改后请主动刷新页面查看最新内容。
- **已选决策**：
  - 移除右侧抽屉顶部重复内联的 `ConfigurationPanel` 与 `DesktopConfigurationStatus`，改为直达「设置 → 高级 / 桌面」的快捷入口；
  - 多节点改为顶部切换条而非纵向翻倍；
  - 采用「概览 / 能力与服务 / 版本与环境」3-Tab，合并服务清单进能力域并默认隐藏已停用项；
  - 在「概览」首屏置顶根因异常卡，内嵌 AI 自动排查倒计时、待确认摘要与一键操作。
- **模拟边界**：原型内所有状态与按钮反馈均为前端本地 Mock，用于交互与信息架构评审，不代表产品已实现。
- **待决问题**：待用户确认抽屉内是否完全移除内联配置表单（仅留跳转入口），以及是否直接按更新后的实施计划进入编码。
- **验证状态**：本轮为静态方案原型编写，已检查自包含资源、`<meta name="runweave-visual-plan" content="1">`、稳定锚点与 `pnpm docs:check`；尚未进行真实浏览器/真机交互验收（进入实现后按测试计划执行）。
