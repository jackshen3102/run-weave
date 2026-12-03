# 同工作区子任务桌面 Web 交互实施计划（Phase 1b）

> **使用场景与成功表现**：在 Phase 1a（PR `#1161`，纯后端 + CLI + Skill 单条即时回传）已上线的基础上，用户在桌面 Web 端使用主力 Codex 或 AGY 终端时，可通过父 Tab 右侧轻折叠角标及 Popover 一目了然地查看与切换名下所有 `deliverToSource` 子终端（不撑爆横向 Tab 栏、支持按需展开到 Tab 栏）、在父终端顶部状态条实时看到待送入或转为 `manual_only` 的子任务回执并一键查看详情/「立即送入」/「忽略」、从头部或右键菜单打开「快捷派发」弹窗直接下发同工作区子任务，以及在关闭带存活子终端的父 Tab 时通过统一确认弹窗自由选择「一并关闭」或「解绑保留为独立终端」。

---

## 1. 本期范围与明确不做项

### 1.1 本期交付范围（Phase 1b）

1. **后端最小补齐（零破坏 Phase 1a 既有行为）**：
   - 实时事件推送：`TerminalEventKind` 新增 `terminal_task_changed`，在 `TerminalTaskSourceDeliveryService` 中显式忽略该事件防自触发循环；前端经现有 `/ws/terminal-events` 通道防抖刷新单一共享任务查询缓存。
   - 回执详情读取与手动立即送入：新增 `GET /api/terminal/tasks/:taskId/dispatches/:dispatchId/receipt`（从 `0600` 持久化回执文件读取完整产物与格式化正文）与 `POST /api/terminal/tasks/:taskId/dispatches/:dispatchId/deliver-now`（忽略旧 `parent_had_input` 直接向空闲父终端注入；`delivery_unknown` 强制二次确认）。
   - 父终端带快照校验的关闭处置：新增 `POST /api/terminal/session/:id/close`（提交 `{ childSubtasks: "close" | "unbind", expectedChildren }`，后端严格比对当前存活 `deliverToSource` 子终端集合及 `control` 接管状态，若在确认期间新增/删减子终端或发生人工接管切换则返回 `409 child_subtasks_changed` 刷新弹窗，杜绝误杀未确认子终端）；既有 `DELETE /api/terminal/session/:id` 保持 100% 零改动，确保 `rw terminal delete` 与 `TASKDEL-006` 零回归；底层补齐 `TerminalSessionStore / Manager` 的 `clearSessionSource` 持久化方法。
2. **桌面 Web 端交互（严格遵循 `frontend/AGENTS.md` 与 `frontend/docs/overlay-coordination.md`）**：
   - **单一连接级任务数据层**：新建 `frontend/src/services/terminal/tasks.ts`、`frontend/src/features/terminal/queries/tasks.ts` 与 `frontend/src/features/terminal/state/subtask-ui-store.ts`，供 Tab 折叠、顶栏状态条、关闭门禁、快捷派发与侧栏批量清理共享同一份 React Query 缓存。
   - **父 Tab 右侧轻折叠角标 + Popover**：仅归组并默认折叠 `deliverToSource === true` 子任务终端（不折叠 `code-review`、`context-handoff`、`agent-fork`）；选中折叠子终端时在 Tab 栏临时呈现该激活子 Tab；Popover 支持切换子终端、查看状态/闲置倒计时与「展开全部到 Tab 栏」开关；拖拽排序按 session ID 块映射防乱序。
   - **父终端顶部紧凑状态条（`SubtaskReceiptStatusStrip`）**：挂入 `TerminalWorkspaceStage` 紧邻 `CodeReviewStatus`，仅在当前父终端存在 `pending` 或含已落盘回执的未忽略 `manual_only` 派发时显示；支持展开摘要/完整回执弹窗、跳转子终端、「立即送入」（`delivery_unknown` 弹二次确认）与本地「忽略」。
   - **快捷派发弹窗（`SubtaskLaunchDialog`）**：从头部 `More actions` 菜单、父 Tab 右键菜单与 `⌘K` Command Center 触发；复用 `useAgentProfiles()` 与 `ModelEffortPicker`，调用 `POST /api/terminal/tasks`（`deliverToSource: true`），在受控子终端与 Reviewer 终端内禁用并提示原因。
   - **统一关闭确认弹窗与侧栏清理风险守护**：将父 Tab `X` 关闭确认收口到 `TerminalWorkspaceOverlays`（合并活跃旁聊提示，消除双弹窗冲突），打开弹窗时锁定当前展示的子终端快照（`expectedChildren`）并在确认时随请求一并提交；若收到 `409 child_subtasks_changed` 原地刷新最新列表与提示等待二次确认；`evaluateTerminalCleanupSafety` 将名下含存活 `deliverToSource` 子终端的父终端标为有风险。

### 1.2 演进分期澄清与本期不做项

- **多子任务自动合批唤醒正式拆出单列（独立后续 PR）**：原 Phase 1a 文档中曾把合批与桌面交互并入 1b，现明确调整分期——**Phase 1b 聚焦桌面端回执可见、Tab 折叠、快捷派发与手动 `deliver-now`，继续沿用 Phase 1a 单条即时送达**；多子任务自动合批唤醒（慢子任务等待上限 `maxBatchWaitSeconds`、批内 24 KiB 拼接预算与追问归批语义）拆为**独立后续 PR**，待 Phase 1b 上线收集真实并发使用体感后再单独拍板。
- **不改动原生 iOS 与独立代码 Review 异构选模**：分属独立后续 PR。
- **不改写 Phase 1a CLI 与无参删除契约**：`rw terminal delete`、`DELETE /api/terminal/session/:id`、`rw terminal task` 与既有 `TASKDEL-001` ～ `TASKDEL-013` 行为零回退。

---

## 2. 精确行为契约与边界规则

### 2.1 `deliver-now` 手动立即送入状态与冲突矩阵

`POST /api/terminal/tasks/:taskId/dispatches/:dispatchId/deliver-now` 在 `TerminalTaskSourceDeliveryService` 的串行队列（`tail`）内执行，绝不与后台自动投递竞态，且**不依赖已被清理的内存 `bindings` / `deliveryTexts`**：

| 当前状态 / 条件                                                                                                                                                                                                 | 行为与 HTTP 响应                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task` 或 `dispatch` 不存在                                                                                                                                                                                     | `404 task_not_found` / `404 dispatch_not_found`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `sourceDelivery.state === "delivered"`                                                                                                                                                                          | `409 already_delivered`（防双击重复注入）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `sourceDelivery.state === "writing"`                                                                                                                                                                            | `409 delivery_in_progress`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `sourceDelivery.state === "not_ready"` 或无已落盘 `receipt`                                                                                                                                                     | `409 receipt_not_ready`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 父终端已删除或 `sourceTerminalSessionId` 为空（含 `manualReason === "parent_deleted"`）                                                                                                                         | `409 parent_unavailable`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `manualReason === "delivery_unknown"` 且请求未传 `confirmPotentialDuplicate: true`                                                                                                                              | `409 duplicate_delivery_confirmation_required`（前端据此弹出二次确认）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 父面板当前为 `agent_running` / `agent_starting`（或无法获取 `beginSupervisorDelivery` 锁）                                                                                                                      | `409 parent_busy`（不改写 `sourceDelivery` 原状态，前端提示等父终端空闲后再点）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `state === "pending"` 或允许的 `manual_only`（`parent_had_input`、`parent_target_changed`、`child_human_control`、`backend_restarted`、`interrupted_or_closed`，或已二次确认的 `delivery_unknown`）且父面板空闲 | 忽略旧 `parent_had_input` 与 `task.control === "human"` 限制；从持久化 `receipt.json` 读取完整 `readFiles` / `finalReply` 重建标准 `[runweave-task-result:<taskId>:<dispatchId>]` 正文（若文件被外部删除则降级用 `TaskDispatchReceiptSummary`）；加锁置 `writing` 后执行 `sendInputToSession(..., "prompt_paste", "task-result-manual:<taskId>:<dispatchId>:<ts>", pane)`；写入成功置 `delivered`（清空 `manualReason`、更新 `deliveredAt`、清残留绑定并同步闲置回收器），返回 `200 { task, dispatch }`；写入异常置 `manual_only ("delivery_unknown")` 返回 `502 delivery_failed` |

### 2.2 `POST /api/terminal/session/:id/close` 快照校验与关闭处置语义

既有 `DELETE /api/terminal/session/:id` 保持 **100% 零改动**（不删除子终端、不改 `session.source`，兼容 `rw terminal delete` CLI 与 `TASKDEL-006`）。桌面 Web 确认关闭带子任务的父 Tab 时统一调用 `POST /api/terminal/session/:id/close`，并在请求体中提交用户确认时看到的 `expectedChildren: Array<{ taskId, terminalSessionId, control }>`：

1. **串行快照校验（杜绝确认窗口期 TOCTOU 误杀）**：
   - 后端在任务/关闭串行锁内实时枚举父终端 `:id` 名下当前全部存活 `deliverToSource === true` 子任务，生成最新清单 `currentChildren`（含 `taskId`、`terminalSessionId`、`control`、`goal`、`phase`）。
   - 将 `currentChildren` 与请求中的 `expectedChildren` 按 `(taskId, terminalSessionId, control)` 做无序全集精确比对：
     - **只要存在任意新增子终端、已消失子终端或 `control` 在 `supervisor ↔ human` 间变化**，立即中止（不删除也不解绑任何终端），返回 **`409 child_subtasks_changed`** 及 `{ code: "child_subtasks_changed", message, currentChildren }`；
     - 前端收到 `409 child_subtasks_changed` 后保持弹窗打开，将弹窗内展示的子终端清单与人工接管计数刷新为 `currentChildren` 并展示醒目变动提示，等待用户对最新清单重新确认。
2. **快照校验通过后的处置动作**：

| `childSubtasks` 字段 | 对已核验的 `expectedChildren` 子终端处置                                                                                                                                                                                                                                                                                                                                                                                                    | 与事件及状态收敛                                                                                                                                                                         |
| :------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`unbind`**         | 在删除父终端**之前**：① 逐一清除已核验子终端的 `session.source`（经 `TerminalSessionManager.clearSessionSource` 持久化至 `TerminalSessionStore`）；② 原子更新对应 `TerminalTask`：`deliverToSource = false`、`control = "human"`、`controlReason = "parent_detached"`，清空绑定与闲置回收定时器，残留 `queued` 置 `failed_before_send`、残留 `not_ready \| pending` 置 `manual_only ("parent_deleted")`（保留已落盘回执可读）；③ 删除父终端 | 先落盘清除 `session.source` 再发出 `terminal_session_deleted` 与 `terminal_task_changed`，前端刷新后子 Tab 立刻变为彻底独立的顶级 Tab，且因 `control = "human"` 不再触发 30 分钟闲置回收 |
| **`close`**          | 在删除父终端**之前**：① **仅针对已核验的 `expectedChildren` 列表**逐一调用 `deleteTerminalSession` 删除子终端（已被并发删除视为幂等成功；若任一子终端删除报错则立即中止并返回 `500` 附 `failedChildSessionIds`，保留父终端避免状态撕裂）；② 对每个已删子终端发出 `terminal_session_deleted` 并收口任务状态与回收器；③ 删除父终端并发出 `terminal_session_deleted`                                                                           | 弹窗内醒目标注 `expectedChildren` 中 `control === "human"` 的数量与名称，仅删除经用户核验的子终端集合，绝不波及确认后新建的第三方子终端                                                  |

### 2.3 实时事件推送与防自触发循环约定

- 新增事件类型 `terminal_task_changed`（`packages/shared/src/terminal/runtime/events.ts`）：
  - 载荷仅携带轻索引 `{ taskId, sourceTerminalSessionId, terminalSessionId, reason }`（不把大回执塞进 500 条事件环缓冲）。
  - 仅在 `deliverToSource === true` 的任务变更或解绑（`deliverToSource: true -> false`）时发射，并在高频 `observe` 无实质状态变化时跳过发射，避免挤占 `TerminalEventService` 500 条环缓冲。
  - **强约束（防死循环）**：`backend/src/terminal/tasks/source-delivery.ts` 的 `terminalEventService.subscribe((event) => ...)` **必须在入口直接 `if (event.kind === "terminal_task_changed") return;`**。
  - 前端 `frontend/src/components/terminal/workspace/events.ts` 收到 `terminal_task_changed`（以及 `terminal_session_deleted` / `resyncTerminalWorkspace`）时，防抖（100ms）失效 `terminalQueryKeys.tasks(scope)`；`useTerminalSubtasksQuery` 同时保留低频兜底（窗口重新聚焦刷新）。

### 2.4 桌面 Web 交互细节与不变量

1. **Tab 折叠与拖拽排序不变量（`frontend/src/features/terminal/subtasks/tab-grouping.ts`）**：
   - `visibleSessions` 在 `content.tsx` / `stage.tsx` / `shell.tsx` 中**保持完整不过滤**，防止选中折叠子终端触发 `activeSessionId` 回退踢出逻辑。
   - 仅当子终端对应 `deliverToSource === true` 的存活任务 **且** 其父终端同在当前 `visibleSessions` 中时，归入父 Tab 折叠组；`code-review`、`context-handoff`、`agent-fork` 永不折叠。
   - **默认折叠**：父 Tab 右侧显示紧凑角标（如 `子 2/3`，表示运行/待处理数与存活总数；存在 `needsDecision` 呈琥珀色，存在 `startup_failed / execution_failed / turn_failed` 呈玫瑰红，存在待送入/未忽略 `manual_only` 回执呈天蓝/翠绿）。
   - **选中折叠子终端**：当 `activeSessionId` 是已折叠的某子终端时，在 `displayedTabSessions` 中将其临时显示在父 Tab 右侧（带子级视觉标记），头部沿用现有 `<TerminalSourceLink>` 一键返回父终端；切走后自动收起。
   - **角标 Popover**：使用 Radix `Popover`（`src/components/ui/popover`，自动接入 `useOverlayRef` 让右侧 Electron Browser 让位）；点击角标 `stopPropagation` 防止误切父 Tab 或触发拖拽；列表展示子任务 `goal`、provider、实时状态（运行中 / 待决策 / 待送入 / 已送达 / 失败 / 人工接管 / 闲置回收倒计时），支持点击切换子终端、查看回执摘要，以及「展开全部到 Tab 栏 / 收起子 Tab」开关（按 `parentSessionId` 持久化于 `subtask-ui-store.ts`）。
   - **拖拽排序 ID 映射**：`TerminalSessionTabStrip` 拖拽完成时基于 `displayedTabSessions` 的 ID 将父 Tab 及其归属折叠子终端视作连续块，重建完整 `projectSessionIds` 后传给 `PUT /api/terminal/session/reorder`，杜绝折叠态拖拽索引错位。
2. **父终端顶部紧凑状态条（`SubtaskReceiptStatusStrip`）**：
   - 位于 `TerminalWorkspaceStage`（桌面端 `!isMobileMonitor`，紧邻 `CodeReviewStatus`），空列表时返回 `null` 占 0px。
   - 筛选当前激活父终端关联的 `deliverToSource === true` 任务中满足以下任一条件的派发：
     - `sourceDelivery.state === "pending"`（正等待父终端空闲送入，或可手动触发）；
     - `sourceDelivery.state === "manual_only"` **且** `sourceDelivery.receipt != null` **且** 未在 `subtask-ui-store.ts` 被忽略（按 `(scope, taskId, dispatchId, completedAt)` 记录，不改后端状态；新一轮派发或新子任务到达自动重现）。
   - 单行紧凑呈现：展示条数与首条摘要（标明 `待送入` / `需手动查看（父终端有新输入 / 重启恢复 / 投递状态不确定…）`、`needsDecision` 或失败标签），支持：
     - 「查看回执」展开详情弹窗（调用 `GET .../receipt` 展示完整 Git 快照、动作摘要、完整末轮回复与一键复制）；
     - 「跳子终端」切换到对应存活子终端（已回收时禁用并提示已回收）；
     - 「立即送入」调用 `POST .../deliver-now`（若为 `delivery_unknown`，先弹出 Radix `AlertDialog` 二次确认再携 `confirmPotentialDuplicate: true` 提交；若返回 `409 parent_busy` 弹 `StatusNotice` 提示等父终端空闲）；
     - 「忽略」隐藏该条提醒（仅针对 `manual_only`，`pending` 不可误忽略；在父 Tab Popover 中仍可随时回看或补发）。
3. **快捷派发弹窗（`SubtaskLaunchDialog`）**：
   - 入口：`TerminalWorkspaceHeader` 的 `More actions` 下拉菜单、`TerminalSessionTab` 右键菜单、`⌘K` Command Center（`action:dispatch-subtask`）。
   - 受控子终端（`deliverToSource === true`）与 Reviewer 终端（`source.relation === "code-review"`）或非运行态会话内禁用并展示明确提示文案。
   - 表单字段：`goal`（必填单行职责目标）、`text`（必填任务说明，最多 64,000 字符）、Agent 选择（复用 `useAgentProfiles()` 预设卡片 + 裸 `codex | agy` 与 `ModelEffortPicker` 模型/思考强度选择）、`verifyCommands`（可选每行一条验证命令）。
   - 自动生成 `taskId`（`sub-<8位随机>`）与 `dispatchId`（`r1`），自动继承目标父终端的 `projectId`、`cwd`、`sourceTerminalSessionId` 与 `replyTo: { panelId }`，提交后不跳走焦点、关闭弹窗并通过 `StatusNotice` 告知已后台启动。
4. **统一关闭确认弹窗与侧栏批量清理安全**：
   - 抽取 `TerminalSessionCloseDialog` 挂入 `TerminalWorkspaceOverlays`，由 `useTerminalWorkspaceStore` 的 `sessionPendingClose` 驱动，替代 `TerminalSessionTab` 内联的旁聊关闭 `<Dialog>`。
   - 点击任意 Tab 的 `X` 时，一次检查 `sideChat.model.discover()` 与当前缓存中名下存活的 `deliverToSource === true` 子任务：
     - 均无 → 直接调用原 `DELETE /api/terminal/session/:id` 删除（不连带删子终端）；
     - 仅有活跃旁聊 → 显示原旁聊关闭确认，确认后调用 `DELETE /api/terminal/session/:id`；
     - 有存活子任务（无论是否同时有活跃旁聊，若同时有则在弹窗内合并提示旁聊一并结束）→ 打开确认弹窗并**锁定当前展示的子终端快照** `expectedChildren`（含每个子终端的 `taskId`、`terminalSessionId`、`control`、`goal`），显示三选项：「取消」、「解绑保留子终端（仅关父终端）」（`POST /api/terminal/session/:id/close`，`childSubtasks: "unbind"`）、「一并关闭父终端与 N 个子终端」（`childSubtasks: "close"`，当存在 `control === "human"` 子终端时以警示条明确列出其数量与名称）。
     - 若点击确认时后端返回 **`409 child_subtasks_changed`**，弹窗不关闭，立即用响应中的 `currentChildren` 替换当前展示清单与 `expectedChildren` 快照（同步刷新 `tasks` 与 `sessions` 缓存），顶部弹出警示条提示「子终端集合或人工接管状态已变化，请核对最新列表后重新确认」，等待用户再次点击确认。
   - `evaluateTerminalCleanupSafety`（`frontend/src/features/terminal/status/cleanup-safety.ts`）新增可选 `activeSubtaskCountByParentId?: Readonly<Record<string, number>>`：若某终端名下存在存活 `deliverToSource` 子终端，标记 `safe: false, canForceConfirm: true, unsafeReason: "名下有 N 个存活子任务终端"`，默认不被批量清理静默勾选。

---

## 3. 共享契约与 API 明细

### 3.1 `packages/shared/src/terminal/task.ts` 新增类型

```ts
export interface TaskDispatchReceiptDetail {
  taskId: string;
  dispatchId: string;
  provider: TerminalTaskProvider;
  goal: string;
  cwd: string;
  sourceTerminalSessionId: string | null;
  terminalSessionId: string | null;
  turnId: string | null;
  briefPath: string | null;
  gitNote: string;
  summary: TaskDispatchReceiptSummary;
  actionsDigest: string;
  readFiles: string[];
  finalReply: string | null;
  deliveryText: string;
}

export interface DeliverTaskDispatchNowRequest {
  confirmPotentialDuplicate?: boolean;
  replyTo?: TerminalTaskReplyLocator;
}

export interface DeliverTaskDispatchNowResponse {
  task: TerminalTask;
  dispatch: TerminalTaskDispatch;
}

export interface ExpectedChildSubtaskSnapshot {
  taskId: string;
  terminalSessionId: string;
  control: "supervisor" | "human";
}

export interface CloseTerminalSessionChildSummary extends ExpectedChildSubtaskSnapshot {
  goal: string;
  phase: TerminalTask["phase"];
}

export interface CloseTerminalSessionRequest {
  childSubtasks: "close" | "unbind";
  expectedChildren: ExpectedChildSubtaskSnapshot[];
}
```

- `TerminalTaskErrorCode` 补充：`"already_delivered" | "delivery_in_progress" | "receipt_not_ready" | "parent_unavailable" | "parent_busy" | "duplicate_delivery_confirmation_required" | "receipt_not_found" | "delivery_failed" | "child_subtasks_changed"`。

### 3.2 `packages/shared/src/terminal/runtime/events.ts` 新增事件

- `TerminalEventKind` 新增 `"terminal_task_changed"`。
- `TerminalEventPayloadMap` 新增：
  ```ts
  terminal_task_changed: {
    taskId: string;
    sourceTerminalSessionId: string | null;
    terminalSessionId: string | null;
    reason: "created" | "updated" | "delivery_changed" | "detached" | "deleted";
  }
  ```

### 3.3 新增 HTTP 端点

| 方法与路径                                                            | 说明                                                                                                                                                                                                                                                                                                         |
| :-------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/terminal/tasks/:taskId/dispatches/:dispatchId/receipt`      | 读取持久化 `0600` 回执文件并返回 `TaskDispatchReceiptDetail`（校验路径位于任务产物目录内，防路径穿越）                                                                                                                                                                                                       |
| `POST /api/terminal/tasks/:taskId/dispatches/:dispatchId/deliver-now` | 在 `sourceDelivery` 串行队列内手动立即送入指定回执到空闲父终端，返回 `DeliverTaskDispatchNowResponse`                                                                                                                                                                                                        |
| `POST /api/terminal/session/:id/close`                                | 带 `expectedChildren` 快照校验的父终端关闭接口：比对当前存活 `deliverToSource` 子终端集合及 `control` 状态，不一致返回 `409 child_subtasks_changed` 附 `currentChildren`；一致后按 `childSubtasks: "close" \| "unbind"` 执行级联删除或解绑保留，再删除父终端（原 `DELETE /api/terminal/session/:id` 零改动） |

---

## 4. 修改与新增文件清单

### 4.1 共享协议层 (`packages/shared`)

- **修改** `packages/shared/src/terminal/task.ts`：新增 `TaskDispatchReceiptDetail`、`DeliverTaskDispatchNowRequest`、`DeliverTaskDispatchNowResponse`、`ExpectedChildSubtaskSnapshot`、`CloseTerminalSessionChildSummary`、`CloseTerminalSessionRequest` 及新错误码。
- **修改** `packages/shared/src/terminal/runtime/events.ts`：注册 `terminal_task_changed` 事件类型与载荷。

### 4.2 后端层 (`backend`)

- **修改** `backend/src/terminal/store/store.ts`、`backend/src/terminal/store/lowdb-store.ts`、`backend/src/terminal/manager/session-runtime.ts`、`backend/src/terminal/manager/manager.ts`：新增 `clearSessionSource(terminalSessionId)`（内存更新 + LowDB 原子落盘）。
- **修改** `backend/src/terminal/tasks/receipt.ts`：新增安全读取 `readPersistedTaskReceipt(baseDirectory, task, dispatch)`，解析 `<dispatchId>-receipt.json` 并生成完整 `TaskDispatchReceiptDetail` 与 `deliveryText`。
- **修改** `backend/src/terminal/tasks/service.ts`、`backend/src/terminal/tasks/source-delivery.ts`、`backend/src/terminal/tasks/source-delivery-steps.ts`：
  - `service.ts`：新增 `emitTaskChanged`（仅针对 `deliverToSource` 相关变更）、`listLiveDeliverToSourceChildSnapshots(parentSessionId)`、`detachVerifiedChildrenForSourceSession(parentSessionId, expectedChildren)`（在校验快照一致后清 `session.source` + 任务转 `deliverToSource = false, control = "human", controlReason = "parent_detached"` + 停回收）、`getDispatchReceiptDetail(taskId, dispatchId)`；
  - `source-delivery.ts`：订阅 `terminalEventService` 时过滤 `event.kind === "terminal_task_changed"` 防自触发死循环；新增串行 `deliverDispatchNow(taskId, dispatchId, request)` 供路由调用；在状态切换至 `pending / delivered / manual_only` 时触发 `terminal_task_changed`。
- **修改** `backend/src/routes/terminal/tasks.ts`：挂载 `GET /tasks/:taskId/dispatches/:dispatchId/receipt` 与 `POST /tasks/:taskId/dispatches/:dispatchId/deliver-now`。
- **修改** `backend/src/routes/terminal/index.ts`：新增 `POST /session/:id/close`（校验 `CloseTerminalSessionRequest`、`expectedChildren` 快照一致性，不一致返回 `409 child_subtasks_changed` 附 `currentChildren`；一致后按 `close | unbind` 编排已核验子终端处置再删父终端；原 `DELETE /session/:id` 零改动）。

### 4.3 桌面 Web 前端层 (`frontend`)

- **新建** `frontend/src/services/terminal/tasks.ts`：封装 `listTerminalTasks`、`createTerminalTask`、`getTaskDispatchReceipt`、`deliverTaskDispatchNow`，并在 `frontend/src/services/terminal/sessions.ts` 新增 `closeTerminalSessionWithChildren(apiBase, token, terminalSessionId, request)` 调用 `POST /api/terminal/session/:id/close`。
- **新建** `frontend/src/features/terminal/queries/tasks.ts`（及在 `keys.ts` 新增 `tasks` key）：提供单一连接级 `useTerminalSubtasksQuery`（`GET /api/terminal/tasks?deliverToSource=true`）、`useTaskDispatchReceiptQuery`、`useCreateTerminalSubtaskMutation`、`useDeliverTaskDispatchNowMutation`。
- **新建** `frontend/src/features/terminal/state/subtask-ui-store.ts`：本地持久化按父终端 ID 记录的 `expandedParentIds`（Tab 折叠展开态）与按 `(scope, taskId, dispatchId, completedAt)` 记录的 `dismissedReceiptKeys`（状态条忽略集合）。
- **新建** `frontend/src/features/terminal/subtasks/tab-grouping.ts`：纯函数计算每个父 Tab 的存活子终端列表、角标聚合状态、默认折叠下的 `displayedTabSessions`（含激活折叠子终端临时显隐），以及按父子块映射的拖拽重排 `buildReorderedProjectSessionIds`。
- **新建** `frontend/src/components/terminal/subtasks/`：
  - `tab-badge-popover.tsx`：父 Tab 右侧轻折叠角标与 Radix `Popover` 子任务清单（含状态、倒计时、点击跳转与「展开/收起子 Tab」开关）；
  - `receipt-status-strip.tsx`：父终端顶部紧凑状态条（`pending` / 未忽略 `manual_only`）、回执详情 `Dialog` 与 `delivery_unknown` 二次确认 `AlertDialog`；
  - `launch-dialog.tsx`：快捷派发子任务 `Dialog`（复用 `useAgentProfiles()` + `ModelEffortPicker`）；
  - `session-close-dialog.tsx`：统一父终端关闭确认 `Dialog`（合并旁聊提示，标注 `control === "human"` 子终端，支持「一并关闭」/「解绑保留」）。
- **修改现有工作区装配文件**：
  - `frontend/src/components/terminal/workspace/events.ts`：处理 `terminal_task_changed` 与 `resyncTerminalWorkspace`，防抖失效 `terminalQueryKeys.tasks(scope)`；
  - `frontend/src/components/terminal/session/session-tab-strip.tsx` & `session-tab.tsx` & `workspace/actions.ts`：接入折叠渲染、父 Tab 角标 Popover、右键菜单「派发子任务」、按块 ID 映射拖拽重排，并将 `X` 点击改为上抛统一关闭流程；
  - `frontend/src/components/terminal/workspace/stage.tsx`：紧邻 `CodeReviewStatus` 挂载 `SubtaskReceiptStatusStrip`；
  - `frontend/src/components/terminal/workspace/header.tsx`、`effects.ts`、`features/command-center/contributions.ts`：接入头部 `More actions` 与 `⌘K` 快捷派发入口；
  - `frontend/src/components/terminal/workspace/overlays.tsx` & `features/terminal/state/workspace-store.ts`：挂载 `TerminalSessionCloseDialog` 与 `SubtaskLaunchDialog`；
  - `frontend/src/features/terminal/status/cleanup-safety.ts` 及侧栏调用方：为名下有存活 `deliverToSource` 子终端的父终端接入 `unsafeReason` 风险标记。

> **React 编码约束**：全部新增组件和 Hook 稳定回调统一使用 `ahooks` 的 `useMemoizedFn`；全部浮层严格使用 `src/components/ui` 原语与 `StatusNotice`，不手写绕过协调层的 fixed/Portal 弹窗。

---

## 5. 分步实施任务与必跑验证

- [ ] **Task 1：共享协议扩展 + 后端实时事件、`clearSessionSource`、`receipt` 详情与 `deliver-now` / `childSubtasks` 接口**
  - 完成 `packages/shared` 与 `backend` 全部改动，确认 `source-delivery.ts` 忽略 `terminal_task_changed` 防自触发循环，并复核 Phase 1a `DELETE /session/:id` 默认行为零回归。
  - 验证：`pnpm --filter @runweave/shared typecheck && pnpm --filter @runweave/backend typecheck && pnpm --filter @runweave/backend lint && pnpm architecture:check && pnpm backend:verify-lifecycle`
- [ ] **Task 2：前端共享数据层、WS 实时刷新、Tab 折叠角标 Popover 与块重排**
  - 完成 `services/terminal/tasks.ts`、`queries/tasks.ts`、`subtask-ui-store.ts`、`tab-grouping.ts`、`tab-badge-popover.tsx`，接入 `events.ts`、`session-tab-strip.tsx`、`session-tab.tsx` 与 `actions.ts`。
  - 验证：`pnpm --filter @runweave/frontend typecheck && pnpm --filter @runweave/frontend lint`
- [ ] **Task 3：父终端顶部回执状态条（`deliver-now` / 详情 / 忽略）、快捷派发弹窗、统一关闭确认与侧栏清理风险标记**
  - 完成 `receipt-status-strip.tsx`、`launch-dialog.tsx`、`session-close-dialog.tsx`，接入 `stage.tsx`、`header.tsx`、`overlays.tsx`、`effects.ts`、`cleanup-safety.ts`。
  - 验证：`pnpm --filter @runweave/frontend typecheck && pnpm --filter @runweave/frontend lint && pnpm architecture:check && pnpm docs:check`
- [ ] **Task 4：真实桌面 Web 与隔离后端必跑行为验收（强制执行）**
  - 启动隔离 Dev Session / Backend，使用 `$toolkit:playwright-cli` 附着真实桌面页面（若涉及右侧 Browser 浮层避让同步检查原生合成窗口），**逐条实际执行并通过** [docs/testing/terminal/terminal-delegation-web.testplan.yaml](../testing/terminal/terminal-delegation-web.testplan.yaml) 中全部 `required: true` 用例（`TASKWEB-001` ～ `TASKWEB-008`），并回归验证 `DELETE /api/terminal/session/:id` 默认行为保持 Phase 1a 兼容。

---

## 6. 高风险点与防回归要点

1. **防止 `terminal_task_changed` 引发后端自触发轮询风暴**：`source-delivery.ts` 订阅回调必须第一行过滤 `event.kind === "terminal_task_changed"`，且 `observe` 无变化时不发射事件。
2. **杜绝折叠态 Tab 选中踢出与拖拽乱序**：`visibleSessions` 永不剔除子终端；仅 `TerminalSessionTabStrip` 渲染折叠视图，且拖拽按父子块 ID 重排。
3. **杜绝关闭确认窗口期 TOCTOU 误杀子终端**：`POST /api/terminal/session/:id/close` 强制校验用户所见 `expectedChildren`（ID 集合与 `control` 接管状态），任何新增子终端或接管切换均返回 `409 child_subtasks_changed` 刷新弹窗重新确认。
4. **杜绝 `manual_only` 内存已清空导致 `deliver-now` 失效或重复注入**：`deliver-now` 始终在 `sourceDelivery.tail` 串行队列内执行，从磁盘 `0600` 回执文件重建完整正文，对 `delivery_unknown` 强制 `confirmPotentialDuplicate: true` 二次确认。
5. **杜绝右侧 Electron Browser 遮挡弹窗/Popover**：`tab-badge-popover`、`receipt-status-strip` 详情弹窗、`launch-dialog` 与 `session-close-dialog` 全部使用 `src/components/ui` 的 `Popover` / `Dialog` / `AlertDialog` 与 `StatusNotice`，自动接入统一浮层协调。

---

## 7. 验收标准与验证命令

```bash
pnpm testplan:validate docs/testing/terminal/terminal-delegation-web.testplan.yaml
pnpm docs:check
pnpm --filter @runweave/shared typecheck
pnpm --filter @runweave/backend typecheck
pnpm --filter @runweave/backend lint
pnpm --filter @runweave/frontend typecheck
pnpm --filter @runweave/frontend lint
pnpm architecture:check
pnpm backend:verify-lifecycle
```

配套必跑行为测试计划：[docs/testing/terminal/terminal-delegation-web.testplan.yaml](../testing/terminal/terminal-delegation-web.testplan.yaml)。
