# 全局 Command Center（`Cmd+K`）与统一快捷键体系实施方案

> 场景与成功标准：当用户在 Runweave 桌面端或 Web 端同时维护多个项目与多个 Worktree/终端时，按下 `Cmd+K`（Windows/Linux `Ctrl+K`）即可在任意视图唤出全局 Command Center，通过 `Tab` 在「全部 / 终端与工作区 / 文件 / 动作」四个视图间切换并全程用键盘直达目标终端、打开当前工作区文件或触发高频动作（新建 Worktree、发起代码 Review、上下文交接、切换电脑连接）；所有业务快捷键由单一声明表驱动，自动避让输入框、IME 组合输入与终端进程控制键，并在设置页实时呈现。

---

## 1. 背景、目标与非目标

### 现状断点

1. **全局键盘导航入口极少**：当前工作区全局快捷键仅有 `Alt+[` / `Alt+]`（切换项目）和 `Alt+Shift+[` / `Alt+Shift+]`（切换会话，[effects.ts](../../frontend/src/components/terminal/workspace/effects.ts)），多 Worktree 并行时仍大量依赖鼠标点击。
2. **`cmdk` 能力局限于单文件搜索**：现有 [open-command.tsx](../../frontend/src/components/terminal/preview/files/open-command.tsx) 仅服务右侧预览面板的文件搜索，无法跨项目跳转 Worktree/终端或执行动作。
3. **快捷键清单与运行态脱节**：设置页 [shortcuts.tsx](../../frontend/src/features/settings/pages/shortcuts.tsx) 是硬编码数组，仅罗列 Electron 默认系统菜单快捷键，不包含实际工作区快捷键，也不支持统一冲突管理。
4. **弹层键盘抢占缺少统一路由**：[registry.ts](../../frontend/src/features/overlay/registry.ts) 目前只追踪原生 Browser 视图避让（`hasPresentOverlay`），尚未托管全局快捷键的分层仲裁。

### 目标

1. **统一声明式快捷键路由（`frontend/src/features/keyboard/`）**：
   - 建立全应用唯一的快捷键声明表 `KEYBOARD_SHORTCUT_BINDINGS`，包含 `id`、`section`、`combo`、`when`（`editable?: false`、`terminal?: false`、`commandCenter?: false`、`overlay?: false`）和 `label`。
   - 建立弹层键盘所有权栈 `useKeyboardOverlay`（复用现有 [registry.ts](../../frontend/src/features/overlay/registry.ts) 生命周期概念）：顶层打开的 Modal / Drawer / Command Center 优先处理 `Escape`、`Enter`、`ArrowUp/Down`、`Tab`；IME 组合态（`event.isComposing || event.keyCode === 229`）一律放行。
   - Electron 焦点位于 xterm 终端时：macOS 显式拦截 `Cmd+K`、`Cmd+Shift+R`、`Cmd+Shift+H`、`Alt+[/]` 等不与终端 `Ctrl+*` 冲突的组合；Windows/Linux 终端内默认保留 `Ctrl+K` 给 Shell 删至行尾，提供 `Ctrl+Shift+K` 作为安全主绑定。
2. **全局 Command Center（`Cmd+K`）**：
   - 基于现有 `cmdk` 依赖实现居中浮层，按 `Tab` / `Shift+Tab` 循环切换 4 个视图：`all`（全部）、`workspaces`（终端与工作区）、`files`（当前工作区文件，无打开工作区时自动隐藏）、`actions`（工作区与全局动作）。
   - **默认排序**：空查询时优先展示「待确认/需处理终端 → 最近访问的终端/Worktree（基于现有 `recent-selection.ts`）→ 常用动作」，避免打开一片空白。
   - **动作注册贡献点（Contribution Registry）**：工作区上下文按当前能力动态注册动作（新建 Worktree、发起独立代码 Review、上下文交接、打开变更 Diff、切换侧栏、复制工作区路径/分支名、切换电脑连接等），每个动作自动读取声明表展示真实快捷键角标。
3. **设置页「快捷键」实时映射**：
   - 改造 [shortcuts.tsx](../../frontend/src/features/settings/pages/shortcuts.tsx)，按分组渲染「系统菜单快捷键 + 工作区与面板快捷键」的单一数据源，避免文档与实现漂移。

### 非目标（不做什么）

- **第一版不做用户自定义改键与持久化同步**：先把统一声明表、路由仲裁和 Command Center 跑顺，后续如确有改键诉求再在声明表之上叠加本地覆盖映射。
- **不改动原生 iOS 快捷键与导航结构**：iOS 端维持现有原生 SwiftUI 导航与首页 Attention 布局。
- **不引入后端新接口或跨端协议变更**：Worktree、终端会话、文件搜索、连接列表与动作全部复用现有 Frontend Query 与 Service。
- **不新增单元测试文件**。

---

## 2. 界面原型与交互规范

![全局 Command Center 原型](./assets/paseo-command-center-mockup.png)

### 关键交互细节

1. **搜索与 Tab 切换不丢焦点**：输入关键词时按 `Tab` 仅切换顶部 4 个页签（不把焦点移出输入框），搜索词保留并即时重排结果；切换 Tab 或键盘输入时锁定当前选中索引策略，避免异步文件搜索回包把用户刚定位的行顶跑。
2. **终端与 Worktree 混合展示**：每条工作区/终端结果展示状态圆点（待确认琥珀色 / 运行中天蓝色 / 已完成翠绿色）、Worktree 与分支名、所属项目与当前 Provider，回车直接复用 `selectTerminalProjectContext` 切换上下文并聚焦对应终端。
3. **Electron 内嵌 Browser 兼容**：Command Center 挂载时调用 `registerOverlay(element, "window")`，确保覆盖右侧原生 BrowserView 时不会被原生视图穿透遮挡，关闭后恢复焦点到触发前的终端或元素。

---

## 3. 核心流程图

### 3.1 键盘事件路由与终端/弹层焦点仲裁流程

```mermaid
flowchart TD
    Key["window 捕获 keydown 事件"] --> IME{"event.isComposing 或\nkeyCode === 229?"}
    IME -->|"是"| PassIME["放行给输入法候选框"]
    IME -->|"否"| OverlayCheck{"存在活跃键盘弹层栈?"}

    OverlayCheck -->|"是 (如 Command Center / Modal)"| TopOverlay["交由栈顶弹层处理\n(Escape / Tab / Arrows / Enter)"]
    TopOverlay -->|"已消费"| Stop["preventDefault + stopPropagation"]
    TopOverlay -->|"未消费且允许穿透"| MatchGlobal
    OverlayCheck -->|"否"| MatchGlobal["匹配 KEYBOARD_SHORTCUT_BINDINGS"]

    MatchGlobal --> Found{"命中绑定?"}
    Found -->|"否"| PassNative["放行给终端/浏览器默认行为"]
    Found -->|"是"| ContextGate{"校验 when 条件\n(editable / terminal / platform)"}

    ContextGate -->|"焦点在输入框且 editable=false"| PassNative
    ContextGate -->|"焦点在 xterm 且 terminal=false\n(例如 Win/Linux 的 Ctrl+K)"| PassNative
    ContextGate -->|"全部满足"| Dispatch["派发 Action\n(toggleCommandCenter / switchSession / ...)"]
    Dispatch --> Stop
```

### 3.2 Command Center 多源聚合与执行时序

```mermaid
sequenceDiagram
    autonumber
    participant User as 用户键盘
    participant CC as CommandCenterOverlay
    participant Store as WorkspaceStore / QueryCache
    participant FileAPI as 现有 Preview File Search API
    participant Runner as Action Dispatcher

    User->>CC: 按下 Cmd+K
    CC->>CC: registerOverlay("window") + 记录触发前焦点元素
    CC->>Store: 同步读取 projects / contexts / sessions / recent / aggregateStatus
    CC-->>User: 首帧立即可见 (待处理 + 最近访问 + 常用动作)

    User->>CC: 输入关键词 / 按 Tab 切到 Files 或 Actions
    alt 当前 Tab 包含 Files 且输入非空
        CC->>FileAPI: 防抖 120ms 请求当前工作区文件搜索 (AbortController 取消旧请求)
        FileAPI-->>CC: 返回匹配文件列表 (含 gitStatus)
        CC->>CC: 保留用户已手动移动的高亮项，避免异步回包跳动
    end

    User->>CC: 按 Enter 执行选中项
    CC->>CC: 关闭浮层 + 注销 overlay
    CC->>Runner: 跳转目标项目/Worktree/终端 或 打开文件预览 或 执行弹窗动作
    Runner-->>User: 目标面板就绪并恢复键盘焦点
```

---

## 4. 模块划分、数据结构与文件清单

### 4.1 快捷键声明模型

```ts
export type KeyboardActionId =
  | "command-center.toggle"
  | "workspace.new-worktree"
  | "workspace.start-code-review"
  | "workspace.context-handoff"
  | "workspace.toggle-worktree-rail"
  | "workspace.previous-project"
  | "workspace.next-project"
  | "workspace.previous-session"
  | "workspace.next-session"
  | "preview.open-file"
  | "preview.close-expanded";

export interface ShortcutWhenCondition {
  editable?: false;
  terminal?: false;
  overlay?: false;
  platform?: "mac" | "non-mac";
}

export interface KeyboardShortcutBinding {
  id: string;
  action: KeyboardActionId;
  combo: string; // 例如 "Mod+K"、"Shift+Mod+R"、"Alt+BracketLeft"
  section: "general" | "navigation" | "workspace" | "preview";
  label: string;
  when?: ShortcutWhenCondition;
}
```

### 4.2 修改与新增文件清单

| 文件路径                                                                       | 操作 | 职责说明                                                          |
| :----------------------------------------------------------------------------- | :--- | :---------------------------------------------------------------- |
| `frontend/src/features/keyboard/bindings.ts`                                   | 新建 | 单一快捷键声明表、组合键解析与跨平台格式化（`⌘` / `Ctrl`）        |
| `frontend/src/features/keyboard/overlay-stack.ts`                              | 新建 | 弹层键盘所有权注册（`useKeyboardOverlay`）与焦点恢复              |
| `frontend/src/features/keyboard/use-global-shortcuts.ts`                       | 新建 | 全局 `keydown` 路由、IME 守卫、xterm 焦点识别与动作派发           |
| `frontend/src/features/command-center/types.ts`、`tabs.ts`、`contributions.ts` | 新建 | 4 个 Tab 切换策略、工作区/会话/文件/动作贡献点聚合与排序          |
| `frontend/src/components/command-center/command-center-dialog.tsx`             | 新建 | 基于 `cmdk` 的全局 Command Center 浮层（接入 `registerOverlay`）  |
| `frontend/src/components/terminal/workspace/workspace.tsx`、`effects.ts`       | 修改 | 挂载全局快捷键与 Command Center，将既有 `Alt+[/]` 迁入统一声明表  |
| `frontend/src/components/terminal/workspace/header.tsx`                        | 修改 | 顶栏增加低调的 `⌘K` 触发按钮（便于鼠标发现与点击）                |
| `frontend/src/features/settings/pages/shortcuts.tsx`                           | 修改 | 改为读取 `KEYBOARD_SHORTCUT_BINDINGS` + Electron 系统菜单分组渲染 |

---

## 5. 高风险点与安全边界

1. **禁止劫持终端核心控制键**：`Ctrl+C`、`Ctrl+D`、`Ctrl+Z`、`Ctrl+R`、`Ctrl+L` 及终端内 `Ctrl+K`（非 macOS）一律禁止被全局快捷键吞掉；焦点位于 `.xterm-helper-textarea` 时只允许显式声明 `terminal !== false` 的 `Meta/Alt` 组合键触发。
2. **Electron 原生 BrowserView 层级穿透**：Command Center 打开时必须复用 [registry.ts](../../frontend/src/features/overlay/registry.ts) 的 `registerOverlay(el, "window")` 抑制原生视图层级，否则右侧内嵌浏览器会盖住 `Cmd+K` 弹窗。
3. **跨连接隔离**：切换当前电脑连接后，Command Center 的文件搜索必须绑定当前 `scope` 并通过 `AbortController` 取消上台电脑的在途请求，禁止展示错位路径。

---

## 6. 验收标准与验证方式

### 静态检查

- `pnpm --filter ./frontend typecheck`
- `pnpm lint`
- `pnpm architecture:check`

### 交互验收（使用 `$toolkit:playwright-cli` 在真实桌面/Web 实例执行）

1. **全局唤起与终端焦点安全**：在 xterm 终端聚焦状态下按 `Cmd+K` 打开 Command Center；确认 `Ctrl+C` 仍正常中断终端进程而非被拦截；在中文输入法组合态下按 `Enter` / `Escape` 不误触跳转或关闭。
2. **4 页签切换与零跳动**：输入关键词后连续按 `Tab` 轮换 `All → Workspaces → Files → Actions`，验证焦点始终留在输入框；切换到工作区外页面（如 Settings）时确认 `Files` Tab 自动隐藏。
3. **跨 Worktree 跳转与动作执行**：在 Command Center 搜索并回车选中另一个 Worktree 的终端，验证左侧选中态与主终端正确切换；搜索并执行「代码 Review」和「新建 Worktree」，确认对应弹窗正常打开。
4. **BrowserView 遮挡检查**：右侧打开内嵌 Browser 页面时按 `Cmd+K`，确认浮层完整显示在 Browser 之上，按 `Escape` 关闭后原焦点恢复。
5. **设置页一致性**：打开「设置 → 快捷键」，核对展示的快捷键列表与 `KEYBOARD_SHORTCUT_BINDINGS` 及 Command Center 中角标完全一致。
