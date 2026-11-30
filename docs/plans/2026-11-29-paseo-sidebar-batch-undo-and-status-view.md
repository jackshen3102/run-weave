# 桌面侧栏多选批量清理、6 秒可撤销 Toast 与跨项目状态视图实施方案

> 场景与成功标准：当用户在 Runweave 桌面端同时开启多个项目和十余个 Worktree/终端时，可在左侧栏一键切换「按项目 / 按状态」视图，像手机端 Attention 一样跨项目一眼定位所有待确认和运行中的终端；并通过 `Shift+Click` / `Cmd+Click` 多选空闲终端或已合并干净的 Worktree 批量清理，安全项立即隐藏并在底部弹出支持 `Cmd+Z` 的 6 秒可撤销 Toast，误点可零损撤回，而存在未提交改动或运行中 Agent 的危险项仍严格受确认弹窗保护。

---

## 1. 背景、目标与非目标

### 现状断点

1. **桌面左侧栏只能看单个项目**：[worktree-rail.tsx](../../frontend/src/components/terminal/workspace/worktree-rail.tsx) 强绑定当前 `parentProjectId`，多项目并行时必须逐个点击顶部项目 Tab 才能查看哪个项目的子 Worktree 正在等待审批或刚跑完；相比之下，iOS 首页（`HomeView.swift`）已具备全局 Attention 视图，桌面端反而信息密度不足。
2. **批量收尾操作路径偏长**：`#1106` 与 `#1119` 已经把 Worktree 的 Squash 合并检测、热槽位与可清理判定做得非常准确，但用户在侧栏顺手收尾多个已合并 Worktree 或空闲终端时，仍需逐行右键或点开治理弹窗勾选。
3. **清理操作缺少轻量“撤销缓冲”**：目前关闭终端/删除安全 Worktree 没有乐观隐藏与短暂撤销窗，操作节奏容易被同步确认弹窗打断。

### 目标

1. **模块 A：左侧栏「按项目 / 按状态」视图切换**
   - 在左侧栏顶部增加分段切换器：`按项目`（现有默认视图，100% 保持原行为）与 `按状态`（跨所有已注册项目聚合，复用 [use-aggregate-status.ts](../../frontend/src/features/terminal/status/use-aggregate-status.ts) 与既有 `worktree-governance` 状态）。
   - `按状态` 视图固定分为 3 组并按优先级排序：
     1. **待处理（Needs Action）**：含待确认权限、结构化提问、人工接管阻塞的终端/Worktree（琥珀色，默认置顶展开）；
     2. **运行中（Running）**：正在执行 Agent 轮次的终端/Worktree（天蓝色）；
     3. **已完成 / 可清理（Done & Cleanable）**：已完成的未读终端与已合并且干净的 Worktree（翠绿色/中性色，附所属项目微标签）。
   - 视图偏好持久化至 `localStorage`（按设备保存，不影响其他客户端）。
2. **模块 B：侧栏多选模式（零布局抖动）**
   - 在 `按项目` 与 `按状态` 两种视图下，均支持 `Cmd/Ctrl+Click` 切换单行选中、`Shift+Click` 选择连续可见区间、以及行右键菜单「多选」进入多选态。
   - **零布局抖动约束**：进入多选态后，每行左侧原有的状态圆点容器（固定 `16x16` 占位）原地切换为等宽复选框；行右侧 hover 快捷按钮和拖拽排序暂时停用；主目录（`isPrimary`）不可被多选删除（置灰提示）。
   - 侧栏底部滑出固定浮条：`已选 N 项` + 主按钮（`批量清理` / `批量关闭`）+ `Esc` 退出按钮。
3. **模块 C：安全清理的「6 秒延迟提交 + `Cmd+Z` 撤销 Toast」**
   - 触发单条或批量清理时，先依据现有后端治理判定（[worktree-governance.ts](../../backend/src/terminal/workspace-service/worktree-governance.ts) 与终端运行态）做**安全分级**：
     - **全部为安全项**（Worktree 满足 `clean && mergedIntoBase && !hasRunningAgent && !pinned`，或终端处于 `idle` 且无运行中 Agent）：**前端立即进入 `pendingRemovalIds` 乐观隐藏**，启动 6 秒计时器并在屏幕底部居中弹出操作 Toast（`已清理 N 个已合并 Worktree` + 填充按钮 `撤销 ⌘Z` + 底部倒计时细条）。
     - **包含任意不安全项**（有脏文件、未合入提交、运行中 Agent、或置顶槽位）：**绝不走静默延迟删除**，直接弹出汇总风险确认弹窗，列出每个不安全项的具体原因，由用户显式取消勾选或强制确认。
   - **撤销窗口细节**：
     - 指针悬停在 Toast 上时**暂停 6 秒倒计时**，移出后继续；
     - 计时器归零前点击 `撤销` 或按下 `Cmd/Ctrl+Z`（要求焦点不在输入框/编辑器，即 `editable: false` 且仅在撤销窗活跃时拦截），立即取消计时器并恢复侧栏显示——**后端全程未发生任何磁盘删除或 `git worktree remove`**；
     - 若用户在 6 秒内关闭页面（`beforeunload`）或新发起下一笔批量清理，先立即 flush 上一笔待提交队列，确保不会漏删或状态悬挂。

### 非目标（不做什么）

- **不改变后端 Worktree 物理删除的安全门禁**：后端 [worktree-deletion.ts](../../backend/src/terminal/workspace-service/worktree-deletion.ts) 仍保留原有全套安全校验（脏文件、运行中终端、置顶保护），撤销完全通过“前端延迟 6 秒再真正发 DELETE 请求”实现，**绝不做“删完再尝试 git 重建 Worktree”的高风险反向恢复**。
- **不在第一版支持跨项目批量 Pin / 批量移动终端**，仅聚焦高频的批量清理 Worktree 与批量关闭空闲终端。
- **不新增单元测试文件**。

---

## 2. 界面原型

![侧栏状态聚合、多选与 6 秒可撤销 Toast 原型](./assets/paseo-sidebar-batch-undo-mockup.png)

---

## 3. 核心流程图

### 3.1 侧栏多选、安全分级与 6 秒延迟提交/撤销状态机

```mermaid
stateDiagram-v2
    [*] --> Normal: 默认单选浏览
    Normal --> MultiSelect: Shift+Click / Cmd+Click / 菜单「多选」
    MultiSelect --> Normal: Esc / 点击退出 / 选中清空

    MultiSelect --> SafetyCheck: 点击「批量清理」
    Normal --> SafetyCheck: 单行点击「清理已合并 Worktree」

    SafetyCheck --> RiskModal: 含脏文件 / 未合入 / 运行中 / 已置顶
    RiskModal --> MultiSelect: 用户取消
    RiskModal --> ExecutingDelete: 用户显式勾选强制确认

    SafetyCheck --> PendingUndo: 全部为干净安全项\n(立即乐观隐藏, 启动 6s 倒计时)
    PendingUndo --> PendingUndo: 鼠标悬停 Toast (暂停倒计时)
    PendingUndo --> Normal: 点击「撤销」或非编辑态按 Cmd+Z\n(取消计时, 原地恢复显示, 后端零变更)
    PendingUndo --> ExecutingDelete: 6s 到期 / 新建下一笔清理 / 页面卸载前 Flush

    ExecutingDelete --> Normal: 调用既有 DELETE 接口 + 刷新 Query\n(若部分失败则回显并提示原因)
```

### 3.2 跨项目「按状态」视图数据聚合流程

```mermaid
flowchart LR
    Projects["useTerminalProjectsQuery\n(全部已注册项目)"] --> Merge["selectCrossProjectStatusGroups"]
    Contexts["各项目 projectContexts +\nworktreeGovernance 缓存"] --> Merge
    Sessions["useTerminalSessionsQuery\n(全部终端会话)"] --> Merge
    Status["useTerminalAggregateStatus\n(bell / completion / terminalState)"] --> Merge

    Merge --> Filter["剔除 pendingRemovalIds\n(处于 6s 撤销窗的项)"]
    Filter --> G1["分组 1: 待处理 Needs Action\n(待确认 / 提问 / 阻塞)"]
    Filter --> G2["分组 2: 运行中 Running\n(agent_running / agent_starting)"]
    Filter --> G3["分组 3: 已完成 / 可清理\n(未读完成 + 已合并干净 Worktree)"]
```

---

## 4. 状态设计与文件清单

### 4.1 撤销队列控制器数据结构

```ts
export interface PendingCleanupBatch {
  batchId: string;
  kind: "worktree" | "terminal";
  items: Array<{
    id: string;
    parentProjectId?: string;
    label: string;
  }>;
  expiresAtMs: number;
  remainingMs: number;
  paused: boolean;
}
```

### 4.2 修改与新增文件清单

| 文件路径                                                                                | 操作 | 职责说明                                                                                      |
| :-------------------------------------------------------------------------------------- | :--- | :-------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `frontend/src/features/terminal/state/sidebar-view-store.ts`                            | 新建 | 管理 `groupMode: "project"                                                                    | "status"`（持久化）、多选态 `selectedIds`、锚点索引 `anchorId`与`pendingBatches` |
| `frontend/src/features/terminal/status/cross-project-groups.ts`                         | 新建 | 纯函数按状态聚合跨项目终端与 Worktree，并过滤 `pendingRemovalIds`                             |
| `frontend/src/components/terminal/workspace/sidebar-selection-bar.tsx`                  | 新建 | 侧栏底部多选浮动操作条（计数、批量清理/关闭、`Esc` 退出）                                     |
| `frontend/src/components/terminal/workspace/cleanup-undo-toast.tsx`                     | 新建 | 6 秒可撤销操作 Toast（悬停暂停计时、进度条、`撤销 ⌘Z` 按钮、接入全局键盘 `editable: false`）  |
| `frontend/src/components/terminal/workspace/worktree-rail.tsx`、`worktree-rail-row.tsx` | 修改 | 顶部加入 `按项目 / 按状态` 切换，行首支持等宽复选框替换状态点，接入多选区间选择与安全分级分发 |
| `frontend/src/components/terminal/workspace/workspace.tsx`                              | 修改 | 挂载 `CleanupUndoToast` 并在 `beforeunload` 时 flush 到期/待提交的清理批次                    |

---

## 5. 高风险点与安全边界

1. **绝不误删未保存工作**：前端乐观隐藏仅限 `governance.bucket === "cleanable"` 且 `!context.pinned` 且当前无任何活跃运行中终端的 Worktree；同时在 6 秒到期真正发起后端 `deleteTerminalWorktree` 前，后端仍会再次校验真实 Git 状态（若 6 秒内有外部脚本写入了新文件，后端拒绝删除，前端恢复该行显示并弹出失败原因）。
2. **`Cmd+Z` 绝对不能抢占编辑撤销**：撤销 Toast 的键盘监听必须在 `document.activeElement` 为 `<input>` / `<textarea>` / `[contenteditable]` / Monaco 编辑器 / xterm 终端时直接放行，仅在页面非编辑态且存在活跃撤销窗时触发。
3. **跨项目切换后的多选重置**：当用户切换当前连接的电脑（`scope` 变化）或退出 `按状态` 视图时，自动清空 `selectedIds`；正在倒计时的 `pendingBatches` 按 `scope` 隔离，互不串台。

---

## 6. 验收标准与验证方式

### 静态检查

- `pnpm --filter ./frontend typecheck`
- `pnpm lint`、`pnpm architecture:check`

### 交互验收（使用 `$toolkit:playwright-cli` 在隔离 Dev Session 执行）

1. **按状态聚合准确性**：同时打开 2 个项目，制造 1 个待确认终端、1 个运行中终端和 2 个已合并干净 Worktree，切至 `按状态` 视图确认 3 个分组准确无遗漏；点击跨项目条目可直接切换过去。
2. **多选零抖动**：按住 `Shift` 点击连续 3 行，核对复选框原地替换状态点且文字横坐标偏移 `< 1px`，按 `Esc` 立即退出多选态。
3. **6 秒撤销零磁盘变更**：多选 2 个干净 Worktree 点「批量清理」，立即从列表消失并出现 Toast；鼠标悬停 8 秒确认倒计时暂停未触发删除；移出后在倒计时结束前按 `Cmd+Z`，确认 2 行瞬间恢复且磁盘 `.worktree/*` 未被删除、后端未收到 `DELETE` 请求。
4. **不安全项强拦截**：选中 1 个干净 Worktree + 1 个有未提交改动的脏 Worktree 点「批量清理」，确认弹出风险确认框而非静默进入 6 秒撤销。
5. **输入框 `Cmd+Z` 隔离**：在 6 秒撤销窗存在期间聚焦搜索框/编辑器输入文字后按 `Cmd+Z`，确认只撤销输入文字、不误撤侧栏清理。
