# prototypes（可运行原型归档）

按功能沉淀的可运行 HTML/JS 交互原型，用于设计阶段验证交互与视觉。

- **性质**：一次性产物，服务于对应功能的设计与评审阶段，功能落地后即冻结。
- **不代表当前实现**：原型里的交互/数据是 mock，最终实现以线上代码与 `docs/architecture/` 为准。
- **默认预览**：先把仓库登记为 Runweave 项目，再在 Terminal 顶部 `...` 中打开 `Prototypes`。同一轮巡库会按项目分组扫描 `<project.path>/docs/prototypes`，点击左侧原型即可在右侧运行，不需要为每个仓库或原型单独启动端口。
- **单目录排障**：只有在脱离 Runweave 排查原型自身问题时，才按子目录 `README.md` 启动临时静态服务器（例如 `python3 -m http.server --directory docs/prototypes/<name>`）。
- **不需保鲜**：不回头修改已冻结的原型。

## 当前参考入口

- [每日大盘](./daily-ops-dashboard/README.md)记录桌面/Web 与 iOS 的方案评审，页面使用模拟数据。

- [quality-workflow](./quality-workflow/index.html)：质量巡检、问题跟踪与复验闭环的冻结历史原型；交互为模拟，当前合同与验收边界见[说明](./quality-workflow/README.md)。

- `terminal-quick-commands/`：终端快捷指令 Tab、全局后台任务看板和当前项目执行的冻结历史原型。

- `activity-action-center-live-references/`：基于当前 Activity、Agent Team 门禁和 pane-scoped outbox 的 Action Center + Live Reference 待评审原型。
- `activity-insights-hub/`：Activity 事实、Timeline、Sources 与 Data Policy 的冻结交互原型。
- `terminal-browser-adaptive-tabs/`：Terminal Browser 多 tab 自适应体验原型。
- `terminal-browser-annotations/`：Terminal Browser 页面评论完整流程、失败恢复与交互问题梳理原型。

- `mobile-energy-monitor/`：手机耗电排行、进程操作和电脑端远程授权的待评审原型；不是已实现的产品能力。

- `suiji-work-records/`：使用已核对真实事实的随记工作记录原型，验证日周月阅读、补记编辑和周报选材；待用户评审。
