# 桌面通知分级、中断态兜底、引用纯净复制与失败 CI/CLI 运维抛光实施方案

> 场景与成功标准：本方案将 Paseo 中剩余 4 项低风险、高日常感知的工程与交互细节拆成彼此独立的子模块（可整批落地或按需单挑实施）：桌面端支持按事件类型分别开关系统通知且「标为已读」绝不误清待审批状态；终端内敲独立 `Ctrl+C / Esc` 打断 Agent 时自动清退卡死的运行态且不误记完成未读；会话阅读与 Markdown 预览中的引用块支持右上角一键纯净复制（去 `> ` 标记）；PR 值守抽屉可一键将失败 CI 日志送入当前终端，电脑状态页可直观查看并升级各 Provider CLI 版本。

---

## 1. 背景、目标与非目标

### 现状断点

1. **桌面通知颗粒度远粗于 iOS**：iOS 端在 [subscriptions.ts](../../backend/src/device-monitor/subscriptions.ts) 已细分 `battery / scheduled-task / terminal-unread / terminal-reply / terminal-question` 5 类推送，但桌面端 [notifications.tsx](../../frontend/src/features/settings/pages/notifications.tsx) 与 [notification-preference.ts](../../frontend/src/features/system-monitor/notification-preference.ts) 只有单一的「Mac 系统通知」总开关，无法实现“只弹需要审批/回答的提醒，静音普通轮次完成”。
2. **手动 `Ctrl+C / Esc` 打断后可能残存运行态**：[input-intent.ts](../../backend/src/terminal/runtime/input-intent.ts) 已经精确识别出独立 `\x1b` 与 `\x03`（排除了鼠标滚轮与终端报告转义序列），但目前仅用于人工接管门禁，未在 [terminal-state-service.ts](../../backend/src/terminal/state/terminal-state-service.ts) 中为不触发 `Stop` Hook 的 CLI 清理卡住的 `agent_running`。
3. **引用草稿复制繁琐**：Agent 经常用 `> ...` 输出 PR 回复、飞书消息或 Commit 草稿；[markdown.tsx](../../frontend/src/components/terminal/preview/renderers/markdown.tsx) 目前只有选区复制与行引用复制，缺少针对 `<blockquote>` 的一键去 `> ` 复制。
4. **PR 抽屉与 CLI 升级仍需切终端手敲命令**：[pr-watch.tsx](../../frontend/src/components/terminal/pr-watch.tsx) 目前只展示值守状态与暂停/恢复，看不到具体失败 Check 列表也无法一键把失败日志发给终端；多台远端电脑的 `agy / codex / claude / pi` 版本与升级也缺乏集中视图。

### 目标（4 个解耦子模块）

- **模块 A：桌面通知细粒度偏好 + Mark-as-read 语义保护**
  - 扩展本机桌面通知偏好（`localStorage` + 同步到 Electron 主进程 [attention-notifications.ts](../../electron/src/monitoring/attention-notifications.ts)）：拆分 3 个独立开关——`needsInput`（待确认/待回答，默认开）、`turnCompleted`（普通轮次完成，默认关/可选）、`resourceAlerts`（CPU/内存/电量告警，沿用原开关值平滑迁移）。
  - 明确并校验「标为已读（[use-terminal-completion-read.ts](../../frontend/src/components/terminal/workspace/use-terminal-completion-read.ts)）」规则：仅清除 `completionRevision` 对应的完成未读，**绝不清除**仍待人工响应的权限确认或结构化提问红点。
- **模块 B：独立 `Ctrl+C / Esc` 打断终端运行态即时兜底**
  - 在 [terminal-input-handler.ts](../../backend/src/ws/terminal-input-handler.ts) 与 `input-dispatcher.ts` 收到来自真实用户的独立中断键（`rawTerminalInputIntent(data).kind === "interrupt"` 且 `!isBracketedPaste`）时，若目标 Panel 当前为 `agent_running`：
    - 将该 Panel 的运行态兜底回落为 `agent_idle`，**明确标记 `reason: "user_interrupt"` 且不递增 `completionRevision`、不触发“已完成”桌面/手机/飞书通知**；
    - 后续若 CLI 仍发来权威 Hook 事件（如 `UserPromptSubmit` 或延迟的 `Stop`），继续以真实 Hook 为准。
- **模块 C：Markdown / 会话阅读 `blockquote` 一键纯净复制 + 折叠锚点约定**
  - 在 [markdown.tsx](../../frontend/src/components/terminal/preview/renderers/markdown.tsx) 的 Markdown 渲染管线为顶层 `<blockquote>` 增加右上角悬停复制按钮（移动端常显于顶部条带，不遮正文），复制时剥离 `> ` 标记并保留内部换行与列表/代码格式，同时写入 `text/plain`（干净 Markdown/纯文本）与 `text/html`；成功态短暂显示「已复制」，失败态明确提示错误而不假报成功。
  - 同步在会话阅读（[panel.tsx](../../frontend/src/components/terminal/conversation/panel.tsx)）补充折叠展开锚点工具 `useDisclosureHold`（顶部触发锚定 top、底部「展开更多」锚定 bottom，首帧布局前校正 `scrollTop`），供后续工具调用折叠与长消息收起直接复用。
- **模块 D（按需可选）：PR 失败 CI 日志一键注入终端 + Provider CLI 版本查看与升级**
  - **D1 失败 CI 日志注入**：在 `backend/src/pr-watch/gh-reader.ts` 增加只读接口 `GET /api/terminal/session/:id/pr-watch/checks`（返回当前关联 PR 的 Check 列表，失败项提供 `POST .../inject-check-log` 或直接返回有界 `<= 8KB` 末尾失败日志）；[pr-watch.tsx](../../frontend/src/components/terminal/pr-watch.tsx) 在失败项旁提供「发送到终端」按钮（默认**填入终端浮层草稿输入框**或由用户确认后发送，不静默盲写运行中终端）。
  - **D2 Provider CLI 健康与版本**：在电脑状态页（[status.tsx](../../frontend/src/features/settings/pages/status.tsx)）复用 [agent-model-catalog/service.ts](../../backend/src/agent-model-catalog/service.ts) 已有探测结果，集中展示本台电脑 `agy / codex / claude / pi` 的安装路径、当前版本、目录刷新时间与手动「刷新目录 / 复制升级命令或触发受控升级」入口，并为启用中的 Provider 增加后台每 30 分钟低优先级静默目录刷新。

### 非目标（不做什么）

- **不做屏幕文本正则猜测来判断中断或失败**：模块 B 仅基于真实用户输入字节（独立 `\x03 / \x1b`）做兜底，不扫描终端输出文案。
- **不在模块 D1 中绕过人工直接自动向运行中终端提交修复指令**：点击「发送到终端」优先写入草稿或仅在确认后提交，严格复用既有输入门禁。
- **不在模块 D2 中对未知安装方式强行执行全局 `npm -g` / `brew` 覆盖**（未识别包管理器时只展示版本与官方升级说明链接，避免破坏用户环境）。
- **不新增单元测试文件**。

---

## 2. 界面原型

![桌面通知分级、引用一键纯净复制与 PR 失败 CI 发送原型](./assets/paseo-polish-notifications-ci-quote-mockup.png)

---

## 3. 核心流程图

### 3.1 独立 `Ctrl+C / Esc` 中断兜底与桌面通知分级路由

```mermaid
flowchart TD
    subgraph Interrupt["模块 B: 中断态即时兜底"]
        RawIn["WS 终端用户输入 chunk"] --> Classify["rawTerminalInputIntent(chunk)"]
        Classify --> IsInt{"精确匹配独立 \\x03 或 \\x1b\n(非粘贴/非转义序列)?"}
        IsInt -->|"否"| NormalPTY["常规透传 PTY"]
        IsInt -->|"是"| CheckRun{"目标 Panel 当前状态 ==\nagent_running?"}
        CheckRun -->|"否"| NormalPTY
        CheckRun -->|"是"| FallbackIdle["兜底切回 agent_idle\n(reason=user_interrupt)\n不递增 completionRevision"]
        FallbackIdle --> NormalPTY
    end

    subgraph Notif["模块 A: 桌面通知分级过滤"]
        Evt["终端/系统事件产生"] --> Kind{"事件分类"}
        Kind -->|"待确认 / 提问"| P1{"pref.needsInput?"}
        Kind -->|"正常轮次完成"| P2{"pref.turnCompleted?"}
        Kind -->|"CPU/内存/电量"| P3{"pref.resourceAlerts?"}
        P1 -->|"是"| SendOS["Electron new Notification\n点击聚焦对应终端"]
        P2 -->|"是"| SendOS
        P3 -->|"是"| SendOS
        P1 & P2 & P3 -->|"否"| Silent["静默跳过系统弹窗\n仍保留应用内角标"]
    end
```

### 3.2 PR 失败 CI 日志注入与 CLI 版本检查流程

```mermaid
flowchart LR
    PRDrawer["PR 值守抽屉\n(pr-watch.tsx)"] --> FetchChecks["GET .../pr-watch/checks\n(复用 gh-reader.ts)"]
    FetchChecks --> ShowList["展示 Passed / Pending / Failed Checks"]
    ShowList -->|"点击失败项 '发送到终端'"| FetchLog["拉取有界失败日志末尾 (<= 8KB)\n脱敏/格式化为结构化上下文"]
    FetchLog --> InsertDraft["注入当前终端草稿输入框\n(保留原草稿, 用户确认后发送)"]

    StatusPage["设置 -> 电脑状态\n(status.tsx)"] --> CatalogAPI["读取已缓存 Provider 元数据\n(路径 / 版本 / 刷新时间)"]
    CatalogAPI --> BG["Backend 每 30m 静默刷新\n活跃 Provider 模型目录"]
```

---

## 4. 修改与新增文件清单

| 模块 | 文件路径                                                                                                                        | 操作      | 职责说明                                                                           |
| :--: | :------------------------------------------------------------------------------------------------------------------------------ | :-------- | :--------------------------------------------------------------------------------- |
|  A   | `packages/shared/src/desktop-bridge.ts`、`electron/src/preload.ts`、`electron/src/monitoring/attention-notifications.ts`        | 修改      | 透传桌面端三档通知偏好，主进程在发 OS 通知前按类型过滤                             |
|  A   | `frontend/src/features/system-monitor/notification-preference.ts`、`frontend/src/features/settings/pages/notifications.tsx`     | 修改      | 将单一布尔值平滑迁移为 `{ needsInput, turnCompleted, resourceAlerts }` 三开关 UI   |
|  B   | `backend/src/ws/terminal-input-handler.ts`、`backend/src/terminal/state/terminal-state-service.ts`                              | 修改      | 收到独立 `\x03 / \x1b` 时清退 `agent_running` 到 `agent_idle` 且不触发完成未读通知 |
|  C   | `frontend/src/components/terminal/preview/renderers/markdown.tsx`、`frontend/src/components/terminal/markdown/quote-copy.ts`    | 修改/新建 | 给非嵌套 `<blockquote>` 增加右上角纯净复制按钮（去 `> ` 标记，双剪贴板格式）       |
|  C   | `frontend/src/features/terminal/conversation/disclosure-hold.ts`                                                                | 新建      | 展开/折叠首帧防跳动锚点 Hook（支持 `top / bottom` 边）                             |
|  D1  | `backend/src/pr-watch/gh-reader.ts`、`backend/src/routes/terminal/pr-watch.ts`、`frontend/src/components/terminal/pr-watch.tsx` | 修改      | 暴露当前 PR Check 列表与有界失败日志提取，前端一键注入终端草稿                     |
|  D2  | `backend/src/agent-model-catalog/service.ts`、`frontend/src/features/settings/pages/status.tsx`                                 | 修改      | 30 分钟后台静默刷新启用中的 Provider 目录；电脑状态页集中展示各 CLI 版本与路径     |

---

## 5. 高风险点与兼容回滚

1. **旧版 `localStorage` 通知开关兼容**：原 `runweave:resource-mac-notifications` 仅存 `"true" | "false"`；升级时若检测到旧键存在而新键不存在，自动映射为 `{ needsInput: true, turnCompleted: false, resourceAlerts: oldVal }`，保证不静默丢失用户原有资源告警开关。
2. **粘贴含 ESC 字符误判**：模块 B 必须严格要求单次输入帧**整体等于** `"\x03"` 或 `"\x1b"`（复用 [input-intent.ts](../../backend/src/terminal/runtime/input-intent.ts#L18-L19) 既有精确相等判断），绝不用 `.includes("\x1b")`，防止 ANSI 方向键或粘贴内容误清运行态。
3. **CI 日志体积与命令注入防护**：模块 D1 从 `gh run view --log-failed` 提取日志时必须硬上限 `8 KiB` 并仅在 `github.com` 远端启用；注入采用草稿文本写入而非自动拼装 Shell 命令执行，防止恶意仓库日志触发任意命令注入。

---

## 6. 验收标准与验证方式

### 静态检查

- `pnpm --filter @runweave/shared typecheck`、`pnpm --filter @runweave/backend typecheck`、`pnpm --filter ./frontend typecheck`、`pnpm --filter ./electron typecheck`
- `pnpm lint`、`pnpm architecture:check`

### 行为验收（按模块独立可验）

1. **模块 A（桌面通知分级）**：在设置页关闭「轮次完成」并开启「待确认/提问」；分别触发一次普通轮次结束与一次权限确认，核对前者不弹 macOS 系统通知（但应用内角标正常）、后者正常弹窗；点击「标为已读」后确认待确认红点不被误清。
2. **模块 B（中断兜底）**：在运行中的 Agent 终端按下独立 `Esc` 或 `Ctrl+C`，核对顶部运行态在 `< 500ms` 内回落为 `idle` 且不出现“已完成”未读红点与完成通知；按方向键（`\x1b[A`）不触发误回落。
3. **模块 C（引用纯净复制）**：在会话阅读或 Markdown 预览中对含多行与内联代码的 `<blockquote>` 点击右上角「复制引用」，粘贴到编辑器核对无 `> ` 前缀且换行格式完整。
4. **模块 D（CI 日志与 CLI 状态）**：在含失败 Check 的 GitHub PR 上打开「PR 值守」抽屉，点击失败项「发送到终端」，确认截断后的失败日志准确写入当前终端草稿框且不自动回车执行；打开「设置 → 电脑状态」核对本机各 CLI 路径、版本与刷新时间正常显示。
