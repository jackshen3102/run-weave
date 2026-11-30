# Runweave 每日大盘（桌面/Web + 原生 iOS）方案评审原型

设计评审期可视化方案，用于对齐随记待办 `91955782-7f52-48e6-80b5-574b266d5733` 的页面落点、异常置顶信息架构与双端入口；页面内数据与交互为本地行为 mock，不代表当前已上线实现。

## 原始目标与源码基线

- **目标**：提供一个每天快速巡检一次的独立全新页面，重点置顶突出定时任务执行异常、服务运行异常、质量巡检未闭环问题与随记每日采集缺报，并附带今日/近期关键统计。
- **基线**：2026-11-30，`c04a3e87`。
- **源码依据**：
  - 定时任务存储与路由：`backend/src/scheduled-tasks/storage/database.ts`、`backend/src/routes/scheduled-tasks.ts`、`frontend/docs/scheduled-tasks.md`
  - 服务健康聚合：`backend/src/runtime-status/service.ts`、`packages/shared/src/monitoring/service-management.ts`
  - 每日质量巡检台账：`backend/src/routes/diagnostics/quality-workflow.ts`、`packages/shared/src/monitoring/quality-workflow.ts`
  - ScreenJournal、额度与系统资源：`packages/shared/src/screen-recording/recording.ts`、`backend/src/routes/codex-quota.ts`、`docs/architecture/system-monitor.md`
  - 随记前端只读会话与账户隔离：`frontend/src/services/suiji.ts`、`docs/architecture/suiji.md`
  - 双端路由与导航挂载：`frontend/src/App.tsx`、`frontend/src/features/settings/registry.ts`、`packages/app-ios/Sources/RunweaveIOS/App/RootView.swift`、`packages/app-ios/Sources/RunweaveIOS/Features/Home/HomeView.swift`

## 打开方式

- 在 Runweave 终端文件树 / Files Preview 直接打开 [index.html](index.html)（支持开启 HTML 元素评审圈选并加入输入框）；
- 或在 Runweave `/prototypes` 原型库选择当前项目下 `daily-ops-dashboard`；

## 已确认决策与模拟边界

- **已确认决策**：
  1. 大盘落点在 Runweave 新增独立页面（Web/Electron 路由 `/daily-overview` + 原生 iOS `DailyOverviewView`），不把运维监控写入 `suiji-server`；
  2. Web/桌面在已登录随记时通过现有 `SuijiClient` 按需只读拉取工作覆盖、浏览连接与自动待办计数；Runweave iOS 保持与 `suiji-ios` 凭据隔离，展示本机随记定时任务的执行状态；
  3. 先通过本视觉方案与实施计划确认布局和关注指标，确认后再进入代码实现。
- **模拟边界**：黄色演示工具栏仅用于切换「桌面/Web vs 手机 iOS」及「有异常 / 全正常 / 未登录随记」三种预览状态，不属于产品界面；卡片按钮仅在页面底部状态条回显拟议跳转目标，不发起真实网络请求。

## 实际验证记录

- 静态合同检查：`index.html` 含 `<meta name="runweave-visual-plan" content="1">`、响应式 viewport、无外链/CDN 资源、体积小于 1 MiB。
- 浏览器交互与布局检查结果见当前会话交付验证记录；本轮未连接指定 iPhone 真机执行真机文件阅读验收（桌面窄视口检查不替代真机阅读验收）。
