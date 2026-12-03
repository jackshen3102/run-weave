# 同工作区子任务原生 iOS 对齐实施计划（Phase 2）

> **使用场景与成功表现**：当用户在 iPhone 上使用 Runweave 原生 App 远程驾驭主力 Codex / AGY 终端时，无需退回桌面即可在首页与终端详情页实时查看并管理同工作区 `deliverToSource` 子任务：首页「项目」区默认将子终端折叠于父行下方、点角标原地展开/收起，「关注」区仅把需人工介入（`needsDecision / blocked / error`）的子终端独立浮出不刷屏；终端详情页顶部仅在有 `pending` 或未忽略 `manual_only` 回执时出现紧凑状态条，支持查看完整磁盘回执、「立即送入」（含 `delivery_unknown` 二次确认）与本地「忽略」，工具栏「子 N」角标一键拉起子任务列表 Sheet 快速切换，子终端 Banner 标明角色一键返父；操作菜单提供「派发子任务…」表单 Sheet；首页与详情页关闭带存活子终端的父终端均走统一的 `POST /api/terminal/session/:id/close` 快照校验弹窗（解绑保留或一并关闭，处理 `409 child_subtasks_changed` 原地刷新）。

---

## 1. 范围与硬边界

### 1.1 本期交付范围（纯 `packages/app-ios/`，零 Backend / Web 改动）

1. **Swift 协议与网络层（对照已合并的 `#1161` / `#1166` 契约）**：
   - `HomeTerminal` 解码 `/api/app/home/overview` 已经下发的 `source: TerminalSessionSource?`；
   - 新增 `Contracts/TerminalTask.swift`：对照 `packages/shared/src/terminal/task.ts` 建模 `TerminalTask`、`TerminalTaskDispatch`、`TaskDispatchSourceDelivery`、`TaskDispatchReceiptSummary`、`TaskDispatchReceiptDetail`、`DeliverTaskDispatchNowRequest/Response`、`CloseTerminalSessionRequest/Response`、`ExpectedChildSubtaskSnapshot`、`CloseTerminalSessionChildSummary`、`TerminalTaskFailure`（含 `409 child_subtasks_changed` 的 `currentChildren` 与 `409 duplicate_delivery_confirmation_required` 解码）；
   - `Contracts/TerminalEvent.swift` 补齐 `terminal_task_changed` 载荷字段；
   - 新增 `Services/TerminalTaskService.swift`（所有写接口严格 `retryUnauthorized: false`，复用 `APIClient.authorized(..., decodeError:)`）。
2. **`AppSession` 级实时任务状态库（`State/TerminalSubtaskStore.swift`）**：
   - 遵循 `packages/app-ios` 反广播架构：不向 `AppSession.objectWillChange` 转发，独立暴露 `changes = PassthroughSubject<Void, Never>()` 供 `HomeViewState` 与 `StateProjection` 消费；
   - 生命周期绑定 `connection?.scope`（在 `activate()` / `logout()` 重置），**绝不捕获 `AppSession.generation` 导致 `replaceRouteTransport` 路由切换后永久冻结**；
   - 由 `AppSession.apply(_ batch:)`（收到 `terminal_task_changed` / `terminal_session_deleted` / `project_deleted`）、`EventStream.onResync` 与前台恢复驱动 100ms 单飞防抖刷新 `GET /api/terminal/tasks?deliverToSource=true`；
   - 在 `UserDefaults`（按 `connection.scope` 隔离，保持现有 Bundle ID `com.runweave.app.native` 与 Keychain 标识）持久化 `expandedParentIDs`（首页项目区折叠展开态）与 `dismissedReceiptKeys`（状态条 `manual_only` 忽略集合）。
3. **首页父子归组与关注区防刷屏（`Features/Home/`）**：
   - 「项目」区默认折叠 `deliverToSource == true` 子终端到父行下方（不折叠 `code-review`、`context-handoff`、`agent-fork`），父行展示紧凑角标（`子 active/total`，按 `needsDecision` / 失败 / `pending` / 未忽略 `manual_only` 着色），点击角标原地展开/收起缩进子行；
   - 「关注」区保持 `AttentionRetentionStore` 既有顺序，仅把需人工介入（`needsDecision == true`、`programStatus.state == .blocked/.error`、attention slot `needs_action/blocked/failed`，或未忽略的失败回执 `startup_failed / dispatch_failed / execution_failed / turn_failed`）的子终端独立浮出，普通运行中/空闲子终端安静折在父行角标内；
   - 同步更新 `HomeViewState.Member`、`HomeViewState.Snapshot` 与 `HomeTerminalRow.==`，确保所有子任务角标、展开态与回执指示准确刷新。
4. **终端详情页交互（`Features/Terminal/`）**：
   - `TerminalMonitoringStrips` 接入 `TerminalSubtaskReceiptStrip`（紧邻 `TerminalCodeReviewStrip`，无待处理回执占 0pt）：支持展示 `pending` 与未忽略 `manual_only`（含 `parent_had_input` / `backend_restarted` / `delivery_unknown`），点击「查看回执」打开 `TerminalSubtaskReceiptSheet`（调用 `GET .../receipt`，展示完整 Git 快照、共享工作区口径提示、动作摘要、完整末轮回复与复制/跳子终端），点击「立即送入」调用 `POST .../deliver-now`（`delivery_unknown` 先弹 `.alert` 二次确认再传 `confirmPotentialDuplicate: true`；`409 parent_busy` 清晰提示不丢状态），点击「忽略」仅本地隐藏 `manual_only` 提醒；
   - `TerminalScreenToolbar` 在当前终端有存活 `deliverToSource` 子终端（或未忽略回执）时展示紧凑角标按钮（`子 N`），点击拉起 `TerminalSubtaskListSheet`（`.sheet`）展示所有子任务实时状态、托管/人工接管标记、闲置回收倒计时并一键跳转任意子终端；
   - `TerminalSourceBanner` 针对 `origin.relation == "task"` 且命中 `TerminalTask` 的子终端，展示「子任务（托管中 / 人工接管）· 返回父终端：`<标题>`」，一键切回父终端；
   - `TerminalActionsMenu` 新增「派发子任务…」打开 `TerminalSubtaskLaunchSheet`（复用 `ContextHandoffSheet` 的 `NavigationView + Form` 与 `AgentProfile` 选择器，受控子终端与 `code-review` 终端禁用并说明原因，保留幂等 `taskId` 与 `dispatchId`）。
5. **统一父终端关闭确认弹窗（首页与详情页共用，0 子终端亦走 `POST …/close` 防绕过）**：
   - 新增 `TerminalSubtaskCloseSheet`（`.sheet`），在 `HomeView` 长按删除与 `TerminalScreen` 菜单删除两处共用；
   - **不再对 0 子终端退回裸 `DELETE /api/terminal/session/:id`**：首页与详情页在本地看到 0 个存活 `deliverToSource` 子终端时，仍沿用轻量原生 `.confirmationDialog("删除终端？")` 保持交互简洁，但用户点确认后**统一调用 `POST /api/terminal/session/:id/close`** 并提交 `{ childSubtasks: "unbind", expectedChildren: [] }`；一旦在确认窗口期内另一客户端刚新建了第 1 个子终端，Backend 立即返回 `409 child_subtasks_changed` 附 `currentChildren` 且不删父终端，iOS 自动拉起 `TerminalSubtaskCloseSheet` 展示最新子终端清单让用户重新决策；
   - 本地已存在 `>= 1` 个存活 `deliverToSource` 子终端时直接弹出 `TerminalSubtaskCloseSheet` 锁定展示快照 `expectedChildren`，合并提示活跃旁聊结束并醒目标注 `control == "human"` 子终端数，提供「解绑保留子终端（仅关父终端）」（`childSubtasks: "unbind"`）与「一并关闭（父终端 + N 个子终端）」（`childSubtasks: "close"`）；收到 `409 child_subtasks_changed` 时弹窗不关闭、替换为响应 `currentChildren` 并展示警示条待二次确认；成功后 `AppSession` 对 `closedSessionIds` 中的**全部会话**清理本地草稿、附件、设置缓存、响铃标记并关闭已删详情页。

### 1.2 本期明确不做

- 不修改 Backend / `packages/shared` / Web 前端 / Electron（全部复用 `#1161` 与 `#1166` 已上线接口）。
- 不新增 XCTest 单元测试文件（严格遵守 `AGENTS.md` 与 `packages/app-ios/AGENTS.md`）。
- 不做 iPad 分栏重构，保持现有 `.navigationViewStyle(.stack)` 与 `.iOS(.v15)` API 兼容。

---

## 2. 精确行为与 iOS 架构不变量

### 2.1 首页「关注」区 vs 「项目」区归组规则（纯函数 `HomeSubtaskGrouping`）

| 区域                                  | `deliverToSource` 子终端（父终端在当前总览中存活）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 非 `deliverToSource` 终端（`code-review` / `context-handoff` / `agent-fork` / 普通终端） |
| :------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------- |
| **「项目」区（`groups(matching:)`）** | 只要父终端在同项目组内：默认从顶级行折叠进父行右侧角标（`子 active/total`）；点击父行角标切换该父终端在 `expandedParentIDs` 中的展开态，展开后在父行正下方以缩进子行显示（带子任务目标与状态标记）。搜索词直接命中子终端标题/目标时自动临时展开显示以便点击                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 保持原样顶级行，永不折叠                                                                 |
| **「关注」区（Attention）**           | 仅当满足**任一人工介入条件**时独立浮出为行（附「来自 `<父标题>`」副标题）：① 末轮已落盘回执 `needsDecision == true`；② 实时 `programStatus.state` 为 `.blocked` / `.error` 或 `AttentionSlot.state` 为 `needs_action` / `blocked` / `failed`；③ 存在未忽略的失败回执（`outcome ∈ { startup_failed, dispatch_failed, execution_failed, turn_failed }`）。普通运行中或空闲保温的子终端不独立占行，仅体现在父行角标中。**候选集合合入约定**：由于 `HomeView` 最终按 `AttentionRetentionStore.orderedIDs` 取行，`AttentionRetentionStore` 新增 `observeSubtaskAttentionIDs(_ ids: Set<String>)`（由 `AppSession` 随 `TerminalSubtaskStore.changes` 同步更新），把上述需人工介入的子终端 ID 以及因存在 `pending` 或未忽略 `manual_only` 回执需关注的父终端 ID **一并合入 `reconcileOrder()` 的 `candidates` 集合**（完全保留既有 `existing` 行的相对顺序），确保即使终端“无关注槽、已读、空闲、未置顶、不在保留期内”也能稳定获得排序位置并浮出 | 完全保持现有 `AttentionRetentionStore` 筛选与排序                                        |

### 2.2 `TerminalScreen` 浮层保护、PTY 尺寸稳定、路由切换与隐私脱敏不变量

1. **零 PTY 行列数误重排 & 模态覆盖双门禁（`TerminalScreen.swift`）**：
   - 新增子任务浮层聚合状态：`subtaskOverlayCovered = showingSubtaskList || activeReceiptTarget != nil || showingSubtaskLaunch || closingParentSession != nil`（并在弹出带文本输入的 `TerminalSubtaskLaunchSheet` 前参考 `openComposer()` L506 的保护模式提前置位 `subtaskViewportCovered = true`，待 Sheet 退场动画完全结束后释放，防止关闭过渡帧产生瞬态 safe-area 尺寸变化）。
   - **同时接入两处独立门禁**：
     - **底层 SwiftTerm PTY 尺寸保护**：将 `subtaskViewportCovered || subtaskOverlayCovered` 显式并入 `TerminalHostView(surface:localHistory:covered:)`（`TerminalScreen.swift:439-443`）的 `covered` 参数，确保派发表单弹出/收起软键盘或打开回执/列表/关闭 Sheet 时底层 PTY 保留原始行列数（cols × rows）；
     - **本地展示与事件门禁**：同步并入 `presentationCovered`（L77–81）、`canReportCompletionViewed`（L89–95）以及 `connectBrowserIntents()`（L342–365），确保暂停本地历史视图刷新、不误报完成已读、不与浏览器链接意图冲突；所有 Sheet 均使用原生 `.sheet(...)`，保持主终端 `.ignoresSafeArea(.keyboard, edges: .bottom)` 不变。
2. **抗路由切换冻结**：
   - `TerminalSubtaskStore` 不捕获旧的 `session.generation`；每次异步请求前记录单次 `let scope = session.connection?.scope` 与请求序号 `fetchToken`，仅在 `session.connection?.scope == scope` 且为最新请求时写回状态，确保 Wi-Fi / 蜂窝 / Tailscale / 路由切换（`replaceRouteTransport`）后任务列表与回执状态持续实时更新。
3. **Clarity 隐私脱敏与 iOS 15 兼容**：
   - 所有展示任务目标、Prompt 正文、修改文件路径、命令输出与回执内容的视图（`TerminalSubtaskListSheet`、`TerminalSubtaskReceiptSheet`、`TerminalSubtaskLaunchSheet`、`TerminalSubtaskCloseSheet`、`TerminalSubtaskReceiptStrip`）均附加 `.clarityMask()`；
   - 全部 SwiftUI 组件遵守 `Package.swift` 的 `.iOS(.v15)` 部署目标（使用 `NavigationView { ... }.navigationViewStyle(.stack)`、`.sheet`、`.alert`、`.confirmationDialog`，不使用未做 `#available` 保护的 iOS 16+ API）。

### 2.3 `deliver-now`、回执详情与关闭快照校验交互细节

1. **回执详情与 `deliver-now`**：
   - `TerminalSubtaskReceiptStrip` 筛选当前父终端 `deliverToSource == true` 任务中 `state == "pending"`，或 `state == "manual_only" && receipt != nil && !dismissed` 的派发；
   - `pending` 条目显示「待送入」（无「忽略」按钮），`manual_only` 显示具体原因文案（父终端有新输入 / 后端重启恢复 / 投递状态不确定 / 子终端人工接管等）及「忽略」按钮；
   - 「立即送入」提交 `POST /api/terminal/tasks/:taskId/dispatches/:dispatchId/deliver-now`（`retryUnauthorized: false`）：
     - `200` → 立即用返回 `{ task, dispatch }` 局部更新 `TerminalSubtaskStore`（无需等待下一轮全量拉取）；
     - `409 duplicate_delivery_confirmation_required` → 弹原生 `.alert("上次投递状态不确定，可能已写入父终端，确认再次送入？")`，确认后携带 `confirmPotentialDuplicate: true` 提交；
     - `409 parent_busy` → 展示清晰提示「父终端正在运行中，请待空闲后再点立即送入」，不改动派发状态。
2. **快捷派发（`TerminalSubtaskLaunchSheet`）与双面板 `replyTo.panelId` 锁定**：
   - 表单包含：职责目标（`goal`，必填）、任务说明（`text`，必填，上限 64,000 字符）、执行 Agent（从 `AgentProfilesService` 拉取命名预设 + 裸 `codex` / `agy` 选项）、可选验证命令（每行一条）；
   - **活动面板查询与幂等锁定（解决多面板 tmux 报 `409 source_panel_unavailable`）**：复用 `TerminalSnapshotShareService.swift:7-10` 与 `APIClient.swift:269-270` 既有的 `GET /api/terminal/session/:id/panels` 查询接口，在**首次提交时**解析并校验当前活动面板 `activePanelId`（当 `workspace.terminalSessionId == id && !workspace.activePanelId.isEmpty && workspace.panels.contains(where: { $0.panelId == workspace.activePanelId })` 时锁定 `lockedReplyPanelID = workspace.activePanelId`；无面板的非 tmux 会话保持 `nil`），将 `replyTo: lockedReplyPanelID.map { .init(panelId: $0) }` 随 `POST /api/terminal/tasks` 发送；
   - `taskId = "sub-\(shortUUID)"`、`dispatchId = "r1"` 与 `lockedReplyPanelID` 绑定为同一组幂等提交状态：网络超时/不确定错误重试时沿用同一组 `(taskId, dispatchId, lockedReplyPanelID)`，仅在表单内容变更或重置后刷新，杜绝重复创建或重试漂移面板；
   - 当前终端为 `deliverToSource == true` 子终端或 `source.relation == "code-review"` 或 `!session.canWrite` 时，在 `TerminalActionsMenu` 中禁用入口并附说明。
3. **父终端关闭确认（`TerminalSubtaskCloseSheet` + 0 子终端兜底校验）**：
   - 触发关闭前先在 `TerminalSubtaskStore` 中核查该终端名下存活的 `deliverToSource == true` 子终端（若缓存尚未就绪先执行一次轻量刷新 `GET /api/terminal/tasks?sourceTerminalSessionId=<id>&deliverToSource=true`）；
   - 若本地看到 0 个存活子终端：展示既有轻量 `.confirmationDialog("删除终端？")`，确认后调用 `POST /api/terminal/session/:id/close` 提交 `{ childSubtasks: "unbind", expectedChildren: [] }`；一旦返回 `409 child_subtasks_changed`（说明打开确认框期间另一客户端刚新建了子终端），不删父终端，立即以响应 `currentChildren` 自动拉起 `TerminalSubtaskCloseSheet` 交由用户选择「解绑保留」或「一并关闭」；
   - 若本地看到 `>= 1` 个存活子终端：直接展示 `TerminalSubtaskCloseSheet` 锁定当前看到的 `expectedChildren: [ExpectedChildSubtaskSnapshot]`，并醒目标红/琥珀提示其中 `control == "human"` 的数量与名称；
   - 调用 `POST /api/terminal/session/:id/close`（`retryUnauthorized: false`）：
     - `409 child_subtasks_changed` → 解码 `currentChildren`，刷新弹窗内展示列表与锁定快照，弹出变动警示条待用户重新确认；
     - `200 CloseTerminalSessionResponse` → `AppSession.handleClosedSessions(response.closedSessionIds)` 批量清理全部已关闭会话的草稿、`attachmentDrafts`、`agentSettingsCache`、`bellMarkers`，若当前打开终端在 `closedSessionIds` 中则调用 `closeTerminal()`，并触发 `overview` 与 `subtasks` 刷新。

---

## 3. 新增与修改文件清单（均在 `packages/app-ios/Sources/RunweaveIOS/`）

### 3.1 契约与服务层

- **修改** `Contracts/Home.swift`：`HomeTerminal` 增加 `source: TerminalSessionSource?` 解码；`TerminalOriginSource` 新增 `isTask` / `isCodeReview` 便捷属性。
- **修改** `Contracts/TerminalEvent.swift`：`TerminalEvent.Payload` 增加 `taskId: String?`、`sourceTerminalSessionId: String?`、`terminalSessionId: String?`、`reason: String?`。
- **新建** `Contracts/TerminalTask.swift`：完整 Swift `Codable & Equatable` DTO（对照 `packages/shared/src/terminal/task.ts`）与 `TerminalTaskFailure`（含 `409 child_subtasks_changed` / `409 duplicate_delivery_confirmation_required` 结构化解码）。
- **新建** `Services/TerminalTaskService.swift`：封装 `listSubtasks`、`resolveActivePanelID(terminalID:)`（复用 `GET /api/terminal/session/:id/panels`）、`createSubtask`、`receiptDetail`、`deliverDispatchNow`、`closeParentSession`（统一 `retryUnauthorized: false` 与 `APIClient.pathComponent`）。

### 3.2 状态同步层

- **新建** `State/TerminalSubtaskStore.swift`：连接级子任务仓库（`changes` 推送、WS 防抖刷新、按 `scope` 持久化 `expandedParentIDs` 与 `dismissedReceiptKeys`、局部更新与抗 `generation` 切换）。
- **修改** `State/AttentionRetentionStore.swift`：新增 `observeSubtaskAttentionIDs(_ ids: Set<String>)`，将回执/人工介入驱动的父、子终端 ID 合入 `reconcileOrder()` 候选集合并保留既有行相对顺序。
- **修改** `State/AppSession.swift`：持有 `let subtasks = TerminalSubtaskStore()`；在 `activate()` / `logout()` / `foreground` 生命周期同步；在 `apply(_ batch:)` 与 `EventStream.onResync` 中响应 `terminal_task_changed` / `terminal_session_deleted` / `project_deleted`，并随 `subtasks.changes` 同步更新 `attentionRetention.observeSubtaskAttentionIDs(...)`；新增 `closeTerminalWithSubtasks(id:action:expectedChildren:)`（0 子终端亦走 `POST /session/:id/close` 传 `expectedChildren: []`）并对 `closedSessionIds` 做全量本地清理。

### 3.3 首页父子归组层

- **新建** `Features/Home/HomeSubtaskGrouping.swift`：纯函数计算项目区父子折叠清单、父行聚合角标状态与关注区人工介入子终端筛选。
- **修改** `Features/Home/HomeViewState.swift`：合并订阅 `session.subtasks.changes`，在 `Member` / `Snapshot` 中纳入 `source`、子任务角标摘要、折叠展开态与待处理回执计数。
- **修改** `Features/Home/HomeTerminalRow.swift` & `Features/Home/HomeView.swift`：渲染父行角标按钮与缩进子行、关注区人工介入子终端来源副标题，并把长按删除接入统一父终端关闭判定与 `TerminalSubtaskCloseSheet`。

### 3.4 终端详情页与 4 个原生 Sheet

- **新建** `Features/Terminal/Subtasks/TerminalSubtaskReceiptStrip.swift`：挂载在 `TerminalMonitoringStrips` 的紧凑回执状态条（`pending` / 未忽略 `manual_only`、`deliver-now`、`delivery_unknown` `.alert` 二次确认与「忽略」）。
- **新建** `Features/Terminal/Subtasks/TerminalSubtaskReceiptSheet.swift`：完整回执查看 Sheet（加载 `GET .../receipt`，展示 Git 快照与共享工作区说明、动作摘要、完整末轮回复、复制与跳子终端，带 `.clarityMask()`）。
- **新建** `Features/Terminal/Subtasks/TerminalSubtaskListSheet.swift`：父终端子任务切换列表 Sheet（实时状态、托管/人工接管标、闲置倒计时、历史回执查看与一键跳子终端）。
- **新建** `Features/Terminal/Subtasks/TerminalSubtaskLaunchSheet.swift`：移动端快捷派发子任务 Sheet（`NavigationView + Form`、`AgentProfile` / 裸 `codex | agy` 选择、幂等 `taskId`/`dispatchId`）。
- **新建** `Features/Terminal/Subtasks/TerminalSubtaskCloseSheet.swift`：统一父终端关闭确认 Sheet（`expectedChildren` 锁定、醒目标注 `human` 接管数、解绑保留/一并关闭与 `409 child_subtasks_changed` 原地刷新）。
- **修改** `Features/Terminal/TerminalSourceBanner.swift`、`Features/Terminal/CodeReview/TerminalCodeReviewView.swift`（`TerminalMonitoringStrips`）、`Features/Terminal/TerminalScreenToolbar.swift`、`Features/Terminal/TerminalActionsMenu.swift`、`Features/Terminal/TerminalScreen.swift`：挂载角标按钮、状态条、菜单入口、角色化来源 Banner、关闭确认（含 0 子终端走 `POST …/close` 遇 409 自动切出 `TerminalSubtaskCloseSheet`）以及完整 `TerminalHostView.covered` + `presentationCovered` / `canReportCompletionViewed` / `connectBrowserIntents` 联动。

---

## 4. 分步实施任务与必跑验证

- [ ] **Task 1：Swift 契约、`TerminalTaskService` 与 `AppSession` 级 `TerminalSubtaskStore`（WS 实时同步）**
  - 完成 `Contracts/Home.swift`、`TerminalEvent.swift`、`TerminalTask.swift`、`Services/TerminalTaskService.swift`、`State/TerminalSubtaskStore.swift` 与 `State/AppSession.swift` 接入。
  - 验证：`node packages/app-ios/scripts/ios.mjs doctor` + Simulator Debug 编译通过（无 Swift 并发/iOS 15 API 警告报错）。
- [ ] **Task 2：首页「项目」区父子折叠角标与「关注」区人工介入筛选**
  - 完成 `HomeSubtaskGrouping.swift`、`HomeViewState.swift`、`HomeTerminalRow.swift` 与 `HomeView.swift` 接入（含长按删除父终端关闭确认分流）。
  - 验证：Simulator Debug 编译通过。
- [ ] **Task 3：终端详情页回执状态条、4 个原生 Sheet、工具栏角标与来源 Banner**
  - 完成 `Features/Terminal/Subtasks/*` 全部 5 个组件，以及 `TerminalSourceBanner`、`TerminalMonitoringStrips`、`TerminalScreenToolbar`、`TerminalActionsMenu` 与 `TerminalScreen` 浮层覆盖联动。
  - 验证：`node packages/app-ios/scripts/ios.mjs build --simulator <UDID> --configuration Debug`（`BUILD SUCCEEDED`）。
- [ ] **Task 4：共享模拟器池 + `$toolkit:agent-device` 必跑原生交互验收（强制执行）**
  - 按 `docs/cli/ios-simulators.md` 申请共享池模拟器并对接隔离 Backend，使用 `$toolkit:agent-device` 驱动真实 `com.runweave.app.native`，**逐条实际执行并通过** [docs/testing/app/ios-native-terminal-delegation.testplan.yaml](../testing/app/ios-native-terminal-delegation.testplan.yaml) 中全部 `required: true` 用例（`IOSTASK-001` ～ `IOSTASK-007`），验收结束后释放模拟器并按需更新 `packages/app-ios/docs/validation-status.md`。

---

## 5. 验收标准与验证命令

```bash
pnpm testplan:validate docs/testing/app/ios-native-terminal-delegation.testplan.yaml
pnpm docs:check
node packages/app-ios/scripts/ios.mjs doctor
node scripts/ios-simulators/cli.mjs start --app runweave --task-dir .runweave/mobile-qa/ios-delegation --json
node packages/app-ios/scripts/ios.mjs run --task-dir "$PWD/.runweave/mobile-qa/ios-delegation" --configuration Debug
# 使用 $toolkit:agent-device 逐条执行 IOSTASK-001 ~ IOSTASK-007 并留存截图与交互证据
node scripts/ios-simulators/cli.mjs finish --task-dir .runweave/mobile-qa/ios-delegation --json
```

配套必跑行为测试计划：[docs/testing/app/ios-native-terminal-delegation.testplan.yaml](../testing/app/ios-native-terminal-delegation.testplan.yaml)。
