# Runweave 每日异常大盘（全模块仅看异常 + AI 自动分析）方案评审原型

历史设计评审期冻结原型（不再随正式实现迭代），曾用于对齐随记待办 `91955782-7f52-48e6-80b5-574b266d5733` 的全模块异常过滤规则与 AI 自动数据异常分析设计；页面内数据为静态 mock，当前正式实现与跨端边界以 [代码地图与架构索引](../../architecture/README.md) 为准。

## 原始目标与源码基线

- **目标**：提供一个每天只需扫一眼的独立全新页面（桌面/Web `/daily-overview` + 原生 iOS `DailyOverviewView`），**全模块严格只展示异常项、静默过滤所有正常项**，并由 AI 自动比对近 7 日统计基线捕捉状态码未报错的隐性数据异常。
- **基线**：2026-11-30，`d7b410e0`。
- **源码依据**：
  - 定时任务存储与路由：`backend/src/scheduled-tasks/storage/database.ts`、`backend/src/routes/scheduled-tasks.ts`、`frontend/docs/scheduled-tasks.md`
  - 每日质量巡检台账：`backend/src/routes/diagnostics/quality-workflow.ts`、`packages/shared/src/monitoring/quality-workflow.ts`
  - 随记前端只读会话与账户隔离：`frontend/src/services/suiji.ts`、`docs/architecture/suiji.md`
  - 双端路由与导航挂载：`frontend/src/App.tsx`、`frontend/src/features/settings/registry.ts`、`packages/app-ios/Sources/RunweaveIOS/App/RootView.swift`、`packages/app-ios/Sources/RunweaveIOS/Features/Home/HomeView.swift`

## 打开方式

- 在 Runweave 终端文件树 / Files Preview 直接打开 [index.html](index.html)（刷新即可查看最新迭代，支持开启 HTML 元素评审圈选）；
- 或在 Runweave `/prototypes` 原型库选择当前项目下 `daily-ops-dashboard`。

## 已确认决策（v3 全模块纯异常收敛）

1. **全模块贯彻「只看异常、正常静默过滤、空板块自动隐藏」**：
   - 成功的定时任务、完整的随记工作覆盖日、健康的浏览采集连接、已关闭的质量台账记录一律过滤隐藏；
   - 仅在顶部状态横条以一行小字展示「已巡检并静默过滤的正常基数」，区分「已巡检正常」与「未采集」。
2. **移除「服务健康与额度」板块**：不在本页重复展示 9 大服务能力域与 Codex/AGY 进度条。
3. **补齐「AI 每日自动分析（数据异常与跨源归因）」**：每日凌晨例行任务窗口结束后自动对比近 7 日统计基线（入库量骤降、耗时翻倍、客户端延迟漂移、多任务同源故障）生成持久化快照，打开页面秒读并支持手动重算；无软异常时不渲染列表。

## 实际验证记录

- 静态合同检查：`index.html` 含 `<meta name="runweave-visual-plan" content="1">`、响应式 viewport、无外链/CDN 资源、体积小于 1 MiB。
- 浏览器交互与布局检查结果见当前会话交付验证记录；本轮未连接指定 iPhone 真机执行真机文件阅读验收。
