# Agent Profiles 可视化管理与 AGY/Codex 额度耗尽预测及会话指标实施方案

> 场景与成功标准：当用户在 Runweave 中管理多个 `agy` / `codex` Agent 预设、监控订阅额度或长时间使用 AGY 对话时，可以在桌面/Web 设置页直接可视化增删改 Agent Profiles（并在模型选择器中一键存为预设），在 Web 与 iOS 额度面板直接看到按当前消耗速率推算的「预计多久后耗尽 / 重置时预计剩余百分比」，以及在 AGY 终端/会话阅读顶部实时看到当前 Context Window 占用率、缓存命中率与轮次耗时并在接近上限时一键发起上下文交接。

---

## 1. 背景、目标与非目标

### 现状断点

1. **`#1121` 的 Agent Profiles 缺少可视化配置闭环**：今天刚合入的 `#1121` 已完整支持 `agents.profiles` 配置、校验、`GET /api/agent-profiles`、`rw agent-profile list` 与 Review/Worktree 下拉选择，但核对 [registry.ts](../../frontend/src/features/settings/registry.ts) 可见，设置页暂无管理界面，维护预设只能手改 `~/.runweave/settings.yaml`。
2. **额度面板只有匀速线，缺少耗尽时间直觉**：[agy-quota.ts](../../packages/shared/src/app-server/agy-quota.ts) 已有 `computeQuotaWindowPace` 计算 `evenPaceRemainingPercent` 和 `ahead/on/under` 标签，Web（[provider.tsx](../../frontend/src/features/codex-quota/provider.tsx)）与 iOS（[CodexQuotaView.swift](../../packages/app-ios/Sources/RunweaveIOS/Features/Connections/CodexQuotaView.swift)）进度条仍仅按静态剩余阈值（`<=10%` 红、`<=30%` 橙）染色，不能直接回答“按现在速度还能撑多久”。
3. **AGY 原生记录已有 Token/耗时字段但未透出**：AGY `transcript.jsonl` 每条 `PLANNER_RESPONSE` 原生包含 `input_tokens`、`cache_read_tokens`、`output_tokens`、`model` 与 `created_at`，但 [conversation-reader.ts](../../app-server/src/agy/conversation-reader.ts) 目前未投影这些只读统计，用户难以判断何时该使用已上线的「上下文交接（`#1095`/`#1098`）」。

### 目标

1. **模块 A：Agent Profiles 可视化管理 + 选择器一键存预设**
   - 在桌面/Web Settings 的「所选电脑」分组新增「Agent 预设」独立设置页：宽屏 3 列清单（`预设名称` | `模型与推理强度` | `适用场景 notes`）+ 实时可用性状态点 + 右侧滑出编辑抽屉（支持新建、编辑、复制、上移/下移排序、删除、设为默认 Code Review 预设）。
   - 表单拉取模型目录时**先用缓存同步渲染**，刷新中仅置灰对应控件并展示轻 spinner，避免弹窗或抽屉高度跳动；保存走现有 `/api/configuration` 校验与落盘链路，沿用“模型不可用时不静默篡改已保存 ID”的既有原则。
   - 在新建 Worktree / 启动配置（[worktree-launch-select.tsx](../../frontend/src/components/terminal/workspace/worktree-launch-select.tsx)）及模型选择器旁提供轻量 `+ 存为预设` 按钮：一键以当前 `Provider + 模型 + 推理强度` 生成唯一 `id` 写入 `agents.profiles`，并弹带 `编辑 / 撤销` 的轻量 Toast。
2. **模块 B：AGY / Codex 额度耗尽时间预测（Web + iOS 同步）**
   - 扩展共享函数 `computeQuotaWindowPace`（[agy-quota.ts](../../packages/shared/src/app-server/agy-quota.ts) 与 iOS 对照实现 [CodexQuota.swift](../../packages/app-ios/Sources/RunweaveIOS/Contracts/CodexQuota.swift)），基于窗口已过时长 `elapsedSec` 与已用百分比 `usedPercent` 计算：
     - `projectedExhaustedAtSec: number | null`（若按当前平均速率会在 `resetsAt` 前用尽，输出预计耗尽的绝对时间戳，**两次刷新间倒计时固定基于该时刻递减，不漂移**）；
     - `projectedRemainingAtResetPercent: number | null`（若能撑到重置，输出预计重置时剩余百分比）；
     - `forecastTone: "ok" | "warn" | "danger" | null`（预计提前耗尽或已达 100% → `danger`；预计重置时剩余 `<= 10%` → `warn`；其余 → `ok`）。
   - 保护条件：已过时间 `< 5 分钟` 或 `usedPercent <= 0` 或刷新失败展示旧缓存（`stale`）或已过 `resetsAt` 时，**自动隐藏预测文案**并回退为静态余量配色，避免窗口刚重置时 1% 用量算出荒谬的“3 分钟后耗尽”。
3. **模块 C：AGY 会话 Context 占用与轮次指标 + 上下文交接联动**
   - 扩展 [conversation.ts](../../packages/shared/src/terminal/conversation.ts) 的可选只读字段 `ConversationTurn.metrics?`（`model`、`elapsedMs`、`inputTokens`、`cacheReadTokens`、`outputTokens`）和 `ConversationContent.sessionMetrics?`（`latestContextTokens`、`contextWindowLimit`、`cacheHitRatio`、`totalOutputTokens`、`lastTurnElapsedMs`）。
   - 在 [conversation-reader.ts](../../app-server/src/agy/conversation-reader.ts) 扫描 AGY `transcript.jsonl` 时零额外 I/O 累加上述字段；无指标的 Provider（如 Codex 旧历史）字段缺省，UI 严格遵守**有数据才显示、无数据不占位**。
   - 在 [panel.tsx](../../frontend/src/components/terminal/conversation/panel.tsx) 顶部与终端状态条展示紧凑指标胶囊（例如 `78% ctx · 缓存 84% · 18.4s`），鼠标悬停/点击展开明细；当 Context 占用率 `>= 75%` 时柔和亮起「上下文交接」直达按钮，一键拉起现有 [context-handoff-dialog.tsx](../../frontend/src/components/terminal/session/context-handoff-dialog.tsx)。

### 非目标（不做什么）

- **不在 Agent Profiles 中存储任何 API Key、Token 或隐藏 System Prompt**（凭据仍归原生 CLI，指令归 `AGENTS.md` / Skills）。
- **不做复杂费用曲线图、历史报表或强行猜测无官方数据的 Provider 指标**。
- **不在原生 iOS 制作完整的 Agent Profiles 编辑表单**（iOS 延续 `#1121` 消费只读预设列表即可，额度耗尽预测两端同步上线）。
- **不新增单元测试文件**。

---

## 2. 界面原型

### 2.1 Agent Profiles 设置页与右侧编辑抽屉

![Agent Profiles 可视化管理原型](./assets/paseo-agent-profiles-drawer-mockup.png)

### 2.2 额度耗尽预测与 AGY 会话 Context 指标条

![额度耗尽预测与 AGY Context 指标原型](./assets/paseo-quota-and-context-mockup.png)

---

## 3. 核心流程图

### 3.1 Agent Profiles 可视化编辑与「一键存预设」数据流

```mermaid
flowchart TD
    Entry1["入口 1: Settings -> 所选电脑 -> Agent 预设"] --> Load["并发读取 GET /api/configuration +\nGET /api/agent-profiles + 模型目录缓存"]
    Load --> RenderList["渲染 3 列清单 + 可用性状态\n(重拉目录时旧选项保留并置灰)"]
    RenderList --> OpenDrawer["点击行 / 新建 -> 打开右侧滑出抽屉\n(不挡左侧列表, 支持脏状态关闭确认)"]
    OpenDrawer --> Save["校验 id 唯一性 / codeReviewProfileId 引用\n-> PUT/PATCH /api/configuration"]

    Entry2["入口 2: 模型选择器点击 '+ 存为预设'"] --> GenId["按 provider+model 生成不冲突 id\n即时写入 agents.profiles"]
    GenId --> Toast["弹出 Toast: 已保存预设 xxx\n提供 [编辑] / [撤销]"]
    Toast -->|"点击编辑"| OpenDrawer
    Toast -->|"点击撤销"| Revert["移除刚新增的 profileId\n并回写配置"]

    Save --> Invalidate["失效 agent-profiles Query 缓存\n桌面/iOS Review 与 Worktree 下拉实时更新"]
    Revert --> Invalidate
```

### 3.2 额度耗尽预测与 AGY Context 指标闭环

```mermaid
flowchart LR
    subgraph Quota["模块 B: 额度耗尽预测 (Web + iOS 共享公式)"]
        QIn["QuotaWindow\n(usedPercent, windowDurationMins, resetsAt)"] --> Guard{"stale 或已过期 或\nelapsed < 5m 或 used <= 0?"}
        Guard -->|"是"| Static["隐藏预测文案\n保持静态余量配色"]
        Guard -->|"否"| Calc["rate = used / elapsedSec\nremainNeed = (100 - used) / rate"]
        Calc --> Branch{"remainNeed < remainingTimeSec?"}
        Branch -->|"是 (将提前用尽)"| Danger["标红 + 显示 '预计 Xh Ym 后耗尽'\n锁定 projectedExhaustedAtSec"]
        Branch -->|"否 (可撑到重置)"| ProjRem["计算重置时预计剩余 %\n<=10% 标黄, 否则标绿"]
    end

    subgraph Ctx["模块 C: AGY 会话指标"]
        Jsonl["AGY transcript.jsonl\n(input_tokens / cache_read_tokens / output_tokens)"] --> Reader["AgyConversationReader\n单遍扫描零额外 I/O 聚合"]
        Reader --> DTO["Optional turn.metrics +\nsessionMetrics"]
        DTO --> Meter["会话阅读 / 终端顶栏胶囊\n(无数据时隐藏)"]
        Meter -->|"contextRatio >= 75%"| CTA["高亮 '上下文交接' 快捷入口\n复用现有 ContextHandoffDialog"]
    end
```

---

## 4. 接口契约与文件清单

### 4.1 共享协议增量（纯可选字段，100% 向后兼容）

1. **`packages/shared/src/app-server/agy-quota.ts`**（扩展 `QuotaWindowPace`）：

   ```ts
   export type QuotaForecastTone = "ok" | "warn" | "danger";

   export interface QuotaWindowPace {
     remainingPercent: number;
     evenPaceRemainingPercent: number | null;
     pace: QuotaPaceState | null;
     projectedExhaustedAtSec: number | null;
     projectedRemainingAtResetPercent: number | null;
     forecastTone: QuotaForecastTone | null;
   }
   ```

2. **`packages/shared/src/terminal/conversation.ts`**（新增只读可选指标）：

   ```ts
   export interface ConversationTurnMetrics {
     model?: string;
     elapsedMs?: number;
     inputTokens?: number;
     cacheReadTokens?: number;
     outputTokens?: number;
   }

   export interface ConversationSessionMetrics {
     model?: string;
     latestContextTokens?: number;
     contextWindowLimit?: number | null;
     cacheHitRatio?: number | null;
     totalOutputTokens?: number;
     lastTurnElapsedMs?: number;
   }
   ```

### 4.2 修改与新增文件清单

| 文件路径                                                                                                       | 操作      | 职责说明                                                                             |
| :------------------------------------------------------------------------------------------------------------- | :-------- | :----------------------------------------------------------------------------------- |
| `packages/shared/src/app-server/agy-quota.ts`                                                                  | 修改      | 扩展 `computeQuotaWindowPace` 输出耗尽时间预测、重置预计余量与 `forecastTone`        |
| `packages/shared/src/terminal/conversation.ts`                                                                 | 修改      | 为 `ConversationTurn` 与 `ConversationContent` 增加可选 `metrics` / `sessionMetrics` |
| `app-server/src/agy/conversation-reader.ts`                                                                    | 修改      | 扫描 AGY `transcript.jsonl` 时顺带提取单轮与会话级 Token / Cache / 耗时统计          |
| `frontend/src/features/settings/registry.ts`、`pages/agent-profiles.tsx`                                       | 修改/新建 | 注册并实现「Agent 预设」设置页（3 列清单 + 右侧滑出抽屉 + 排序/复制/删除）           |
| `frontend/src/components/terminal/workspace/worktree-launch-select.tsx`                                        | 修改      | 增加 `+ 存为预设` 快捷操作及带 `编辑 / 撤销` 的轻量 Toast                            |
| `frontend/src/features/codex-quota/provider.tsx`                                                               | 修改      | 渲染预计耗尽倒计时 / 重置预计余量，进度条配色绑定 `forecastTone`（stale 态自动隐藏） |
| `packages/app-ios/Sources/RunweaveIOS/Contracts/CodexQuota.swift`、`Features/Connections/CodexQuotaView.swift` | 修改      | 同步实现 Swift 侧耗尽时间预测与配色规则                                              |
| `frontend/src/components/terminal/conversation/panel.tsx`、`components/terminal/workspace/header.tsx`          | 修改      | 展示 AGY Context 占用胶囊、悬停明细，以及 `>= 75%` 时的「上下文交接」快捷入口        |

---

## 5. 高风险点与兼容回滚

1. **窗口刚重置时的预测噪声**：若窗口仅运行 1 分钟消耗 2%，线性外推会误报“49 分钟后耗尽”。因此强制设定保护阈值（`elapsedSec < 300` 或 `usedPercent < 1` 不显示预测），并在 `stale === true`（最近一次拉取失败展示旧快照）时隐藏预测。
2. **预设删除与默认 Review 预设断链**：在设置页删除某条 Profile 时，若它正是 `agents.defaults.codeReviewProfileId`，UI 需在确认弹窗明确提示并同步清空 `codeReviewProfileId`，避免被后端 `rw config validate` 断链校验拒绝保存。
3. **跨端兼容**：`ConversationTurn.metrics`、`sessionMetrics` 均为可选字段，旧版 Frontend / iOS 自动忽略；旧版 Backend 连接新版前端时字段缺省，UI 自动隐藏指标胶囊。

---

## 6. 验收标准与验证方式

### 静态检查

- `pnpm --filter @runweave/shared typecheck`、`pnpm --filter @runweave/app-server typecheck`、`pnpm --filter ./frontend typecheck`
- `pnpm lint`、`pnpm architecture:check`
- 涉及 iOS 改动时执行 `pnpm ios:doctor` 与模拟器构建检查。

### 行为与 UI 验收

1. **Agent Profiles 完整 CRUD（`$toolkit:playwright-cli`）**：在 Settings「Agent 预设」新建、编辑、复制、上移/下移、设为默认 Review 预设、删除预设，刷新页面并核对 `~/.runweave/settings.yaml` 与 `rw agent-profile list --json` 完全一致；测试删除当前默认 Review 预设时同步清空引用且无报错。
2. **模型选择器一键存预设**：在新建 Worktree 弹窗选好自定义模型后点击 `+ 存为预设`，验证 Toast 出现且点击「撤销」可干净回退、点击「编辑」直接打开抽屉。
3. **额度耗尽预测核对（Web + iOS）**：构造/核对 4 组典型窗口（刚重置 `< 5m`、匀速充裕、预计余量 `<= 10%` 标黄、预计提前耗尽标红 + `stale` 旧数据隐藏），验证 Web 与 iOS 文案、颜色与倒计时一致。
4. **AGY Context 指标与交接联动**：打开真实 AGY 终端的「会话阅读」，核对显示的 Token 与 `transcript.jsonl` 末条 `PLANNER_RESPONSE` 数值一致；打开 Codex 终端确认无数据时不出现空占位。
