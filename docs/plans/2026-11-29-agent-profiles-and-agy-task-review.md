# Agent 配置预设（Agent Profiles）与 AGY 受控任务及独立 Review 解绑实施计划

> 场景与成功标准：当用户以 **AGY (`agy`)** 为主力 CLI 在 Runweave 中开发时，可在 `settings.yaml` 定义命名的 `agents.profiles` 预设（包含 Provider、模型、推理强度与适用场景说明 `notes`）并配置 `agents.agy.authMode` 消除 SSH/Keychain 双态登录错位；无论从桌面/iOS 界面还是从主终端通过 `rw` 发起受控任务（`rw terminal task`）与独立代码审查（`rw terminal review` / 菜单「代码 Review」），均可直接选用 `agy` 或 `codex` 预设启动可见子终端，完整保留握手核对、防重放、人工按键即刻接管与冻结快照报告回传闭环。

---

## 1. 背景、目标与与既有方案的边界对齐

### 现状断点与定位

1. **受控任务与独立 Review 仍硬绑 `codex`**：
   - 虽然交互终端、通用旁聊（`#1110`）、上下文交接（`#1098`）与模型目录已支持 `agy`，但 [task.ts](../../packages/shared/src/terminal/task.ts) 仍固定 `provider: "codex"`，[tasks/service.ts](../../backend/src/terminal/tasks/service.ts) 仅调用 Codex 专属 `getThreadDetail`，[code-review/hooks.ts](../../backend/src/terminal/code-review/hooks.ts) 仅检查 `codex app-server` 的 `hooks/list`；
   - [app-server/src/agy/conversation-reader.ts](../../app-server/src/agy/conversation-reader.ts) 虽已能解析 AGY `transcript_full.jsonl` / `transcript.jsonl`，但默认未输出轮次完成态与末条 `assistant` 消息的终态标识，需补齐薄适配以对齐 `TerminalTaskService` 与 `CodeReviewService` 的严格结算条件。
2. **缺少人机共用的命名配置预设（借鉴 Paseo Agent Profiles）**：
   - 新建终端/Worktree、发起独立 Review 或主 Agent 派发任务时，缺少保存好的「Provider + 模型 + 推理强度 + 委派适用说明（`notes`）」预设，每次需重复手选或由调用方硬编码模型 ID。
3. **`agy` CLI 的 SSH / Keychain 双态登录隐患**：
   - `agy` 在进程含 `SSH_CONNECTION / SSH_CLIENT / SSH_TTY` 时读本地 token 文件，不含时读系统 Keychain（`Antigravity CLI #1336`）。[config-node/src/agy.ts](../../packages/config-node/src/agy.ts) 与 [agent-model-catalog/agy.ts](../../backend/src/agent-model-catalog/agy.ts) 目前原样透传 Backend `process.env`，在桌面启动 Backend + SSH 终端（或反之）混用时易引发账号/模型目录不一致。
4. **与未实施计划 [2026-11-28-agy-terminal-delegation-and-lineage.md](./2026-11-28-agy-terminal-delegation-and-lineage.md) 的关系**：
   - 本计划聚焦**底座打通**：先将**现成已上线**的 `TerminalTaskService`、`CodeReviewService` 与配置层解绑支持 `agy` + `agents.profiles`；后续若继续实施 `TerminalDelegationService`，可直接消费本计划建立的 `agents.profiles`、`agy` 凭据环境与统一轮次结算层，零重复建设。

### 目标

1. **`agents.agy.authMode` 双态凭据环境归一化与可解释诊断**：
   - 在 `agents.agy` 配置域新增可选字段 `authMode: "inherit" | "keychain" | "ssh-token"`（默认 `"inherit"`）；
   - 提供统一 `buildAgyProcessEnvironment(baseEnv)` helper：`"keychain"` 显式剥离 `SSH_CONNECTION`、`SSH_CLIENT`、`SSH_TTY`；`"ssh-token"` 在缺失时注入 `SSH_CONNECTION=runweave`；模型目录探测、配额读取与受控终端启动统一复用，并在探测响应/报错中指明当前生效凭据分支。
2. **轻量命名预设 `agents.profiles`（人机两用）**：
   - 在 `settings.yaml` 支持配置 `agents.profiles` 数组（每项 `{ id, label, provider: "agy" | "codex", model?: string, reasoningEffort?: string, notes?: string }`）及可选 `agents.defaults.codeReviewProfileId`；
   - 提供鉴权只读接口 `GET /api/agent-profiles` 与 CLI `rw agent-profile list [--json]`，结合 `AgentModelCatalogService` 实时标记每条预设的 `availability`（若模型在当前账号不可用则明确标记 `model_unavailable`，**绝不静默篡改或覆盖用户保存的模型 ID**）；
   - 桌面与原生 iOS 的「代码 Review」发起入口、新建 Worktree 弹窗支持选择预设（未配置 `agents.profiles` 时无缝保持现有默认行为）。
3. **`TerminalTaskService` 与 `CodeReviewService` 原生支持 `codex | agy`**：
   - `CreateTerminalTaskRequest` 与 `CreateCodeReviewRequest` 新增可选 `provider?: "codex" | "agy"` 与 `profileId?: string`（同时传且冲突时返回 `400`；均省略时 `terminal task` 默认 `"codex"` 保持向后兼容，`code-review` 优先读 `agents.defaults.codeReviewProfileId`，未设时回退 `"codex"`）；
   - 补齐 `AgyConversationReader` 轮次终态映射（非 `includeActions` 模式下同样计算 `inProgress` / `completedAt` 与无工具调用末条回复的终态标记），使 `TerminalTaskService.observeNow()` 与 `CodeReviewService.advance()` 对 `agy` 同样执行严格的**握手轮次核对 + `rw:<hash>` 唯一用户消息匹配 + `agent_idle` 双确认**；
   - 独立 Review 完美支持**同构与异构交叉审查**（例如：主终端跑 `agy` 实现 → 一键拉起 `codex` 或另一个 `agy` Profile 做冻结快照独立 Review → 审查报告自动回传原 `agy` 主终端）。

### 非目标（不做什么）

- **不引入 ACP / SDK 聊天包装器替代真实终端**：所有受控任务与 Reviewer 仍运行在真实可见的 `tmux`/PTY 终端中，随时可打开围观或敲键盘接管。
- **不在 `agents.profiles` 中复制或存储任何账号 Token / API Key**（凭据始终归原生 CLI 自身管理）。
- **不在本计划内实现三段式 `TerminalDelegationService` 或会话级 MCP 注入**（保留在 `2026-11-28-agy-terminal-delegation-and-lineage.md` 独立演进）。
- **不新增单元测试文件**。

---

## 2. 核心架构、接口契约与状态流转

### 2.1 端到端启动、观察与交叉 Review 流程

```mermaid
flowchart TD
    Req["发起请求: rw terminal task / rw terminal review / 桌面与 iOS Review 菜单"] --> Resolve["解析 profileId 或显式 provider/model/effort"]
    Resolve --> CheckCat{"校验配置与模型可用性"}
    CheckCat -->|"profile 不存在 或 模型在当前目录不可用"| FailFast["拒绝启动 (400/409 profile_or_model_unavailable), 不静默降级换模型"]

    CheckCat -->|"codex"| PrepCodex["prepareCodexTaskLaunch: stdio hooks/list 信任预检 + danger-full-access 参数"]
    CheckCat -->|"agy"| PrepAgy["prepareAgyTaskLaunch: buildAgyProcessEnvironment(authMode) + 校验二进制与 Runweave AGY Hook + --dangerously-skip-permissions"]

    PrepCodex --> Spawn["创建可见 tmux/PTY 终端 (写入 TerminalOriginSource 父子关联)"]
    PrepAgy --> Spawn

    Spawn --> Boot["发送 RW_TASK_READY_<hash> 握手提示词"]
    Boot --> Obs{"按 task.provider 统一读取原生轮次"}
    Obs -->|"codex"| ReadCodex["AppServerHistoryGateway.getThreadDetail"]
    Obs -->|"agy"| ReadAgy["AppServerClient.getConversation(provider=agy)"]

    ReadCodex --> Gate{"握手轮次 completed + final 非空 + terminalState == agent_idle?"}
    ReadAgy --> Gate
    Gate -->|"人工按键介入"| Human["立即切 control = human, 暂停一切自动写入"]
    Gate -->|"满足就绪条件"| Ready["锁定 threadId (AGY rootConversationId) 与 launchOperationId, 进入 phase = ready"]

    Ready --> Dispatch["写入带 rw:<dispatchHash> 标记的任务正文或冻结 Review 输入包"]
    Dispatch --> Settle["等待匹配轮次 completed + 唯一 final + 执行侧 agent_idle"]
    Settle --> Deliver["校验 JSON 报告与快照指纹 -> 回传原终端 (支持 AGY <-> Codex 异构互传)"]
```

### 2.2 配置与共享协议定义

#### 1. 配置字段扩展（`packages/shared/src/configuration/fields.ts` 与 `packages/config-node/`）

- `agents.agy.authMode`：枚举 `"inherit" | "keychain" | "ssh-token"`，默认 `"inherit"`，`apply: "live"`（或 `"restart"` 与目录缓存联动刷清）。
- `agents.profiles`：JSON/YAML 对象数组（上限 24 条，`id` 匹配 `^[a-z0-9][a-z0-9_-]{0,39}$` 全局唯一）：

  ```ts
  export type AgentProfileProvider = "codex" | "agy";

  export interface ConfiguredAgentProfile {
    id: string;
    label: string;
    provider: AgentProfileProvider;
    model?: string | null;
    reasoningEffort?: string | null;
    /** 供编排主 Agent 与人类了解该预设适用场景（<= 280 字符） */
    notes?: string | null;
  }

  export interface ResolvedAgentProfile extends ConfiguredAgentProfile {
    availability: "available" | "provider_unavailable" | "model_unavailable";
    availabilityReason?: string | null;
    isDefaultCodeReview: boolean;
  }
  ```

- `agents.defaults.codeReviewProfileId`：可选字符串；配置时必须引用 `agents.profiles` 中已存在的 `id`（`rw config validate` 静态校验断链引用即报错）。

#### 2. 受控任务与独立 Review 合同扩展（`packages/shared/src/terminal/task.ts`、`code-review.ts`）

- `TerminalTask.provider`：由 `"codex"` 扩展为 `"codex" | "agy"`，可选记录 `profileId?: string | null`、`model?: string | null`、`reasoningEffort?: string | null`。
- `CreateTerminalTaskRequest`：新增可选 `provider?: "codex" | "agy"`、`profileId?: string`、`model?: string`、`reasoningEffort?: string`。
- `CreateCodeReviewRequest`：新增可选 `profileId?: string`、`provider?: "codex" | "agy"`；`CodeReviewRun` 新增可选 `reviewerProvider?: "codex" | "agy"` 与 `reviewerProfileId?: string | null`（旧记录缺省按 `"codex"` 展示，100% 向后兼容）。

#### 3. AGY 原生轮次结算与启动预检细则（关键防坑点）

1. **`AgyConversationReader` 终态补齐**（[app-server/src/agy/conversation-reader.ts](../../app-server/src/agy/conversation-reader.ts)）：
   - 无论 `includeActions` 是否开启，统一记录每轮最后一条 `PLANNER_RESPONSE` 是否携带 `tool_calls`：
     - 当 `toolCalls.length === 0` 且存在非空 `text` 时，将该条 assistant 消息标记 `phase: "final"`，且该轮 `inProgress = false`、`completedAt = createdAt`；
     - 当一轮仅有 `USER_INPUT` 或最后一条 `PLANNER_RESPONSE` 仍带未消费完的 `tool_calls` 时，标记该轮 `inProgress = true`；
   - `extractAgyUserText(raw)` 已自动剥离 `<USER_REQUEST>` 与 `<ADDITIONAL_METADATA>` 包装，因此在 `TerminalTaskService.observeNow()` 中使用 `message.text.trim() === dispatch.wireText.trim()` 可与 `agy` 原生记录实现 1:1 精确匹配！
2. **AGY Reviewer / Task 无阻塞启动与 Hook 校验**：
   - 新建 `prepareAgyReviewerLaunch` / 任务启动参数构造器：
     1. 使用 `resolveAgyConfiguration` + `buildAgyProcessEnvironment` 解析 `agy` 绝对可执行路径（Windows 同样拒绝非可执行文件，macOS/Linux `resolveExecutableFromPath`）；
     2. 核验 Runweave 托管的 AGY Hook 桥接已就绪（确保 `UserPromptSubmit` / `Stop` 事件能正常驱动 `terminalState` 在 `agent_running` 与 `agent_idle` 间流转；若 Hook 缺失则以 `503 reviewer_hooks_unavailable` 失败，绝不盲起失联终端）；
     3. 拼装参数：`["--dangerously-skip-permissions", ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])]`。
3. **复审（Round 2+）复用一致性**：
   - 在 [code-review/service.ts](../../backend/src/terminal/code-review/service.ts) 中，若某开启中的 Review Case 发起第 2 轮复审且未更换 `profileId / provider`，继续复用原空闲 `agy` 或 `codex` Reviewer 终端；若用户在复审时显式切换了不同 `provider / profileId`（例如第 1 轮用 `agy` 审完，第 2 轮改点 `codex` 交叉复核），则不复用旧线程，安全新建对应 Provider 的 Reviewer 终端并保留第 1 轮历史报告。

---

## 3. 修改与新增文件清单

| 文件路径                                                                                                            | 操作      | 职责说明                                                                                                              |
| :------------------------------------------------------------------------------------------------------------------ | :-------- | :-------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `packages/shared/src/configuration/fields.ts`、`packages/shared/src/agent-profiles.ts`（及 `package.json` exports） | 修改/新建 | 注册 `agents.agy.authMode`、`agents.profiles`、`agents.defaults.codeReviewProfileId` 配置元数据与共享 DTO             |
| `packages/config-node/src/agy.ts`、`packages/config-node/src/agent-profiles.ts`、`validation.ts`                    | 修改/新建 | 实现 `buildAgyProcessEnvironment(authMode)`、`agents.profiles` Schema/引用完整性校验                                  |
| `backend/src/agent-model-catalog/agy.ts`、`backend/src/routes/agy-quota.ts`                                         | 修改      | 接入 `buildAgyProcessEnvironment`，在目录探测结果与错误诊断中附带生效凭据模式说明                                     |
| `backend/src/agent-profiles/service.ts`、`backend/src/routes/agent-profiles.ts`、`backend/src/index.ts`             | 新建/修改 | 结合 `AgentModelCatalogService` 输出带实时 `availability` 的预设列表 API（`GET /api/agent-profiles`）                 |
| `app-server/src/agy/conversation-reader.ts`、`packages/shared/src/terminal/conversation.ts`                         | 修改      | 补齐 AGY 轮次 `inProgress`、`completedAt` 与末条无工具回复 `phase: "final"` 标记                                      |
| `packages/shared/src/terminal/task.ts`、`code-review.ts`                                                            | 修改      | 扩展 `provider: "codex" \| "agy"` 与可选 `profileId / model / reasoningEffort` 字段                                   |
| `backend/src/terminal/tasks/service.ts`、`backend/src/routes/terminal/tasks.ts`                                     | 修改      | 解绑 `codex` 硬编码：支持按 Profile 或显式 `agy                                                                       | codex` 启动，统一双 Provider 轮次观察与身份守卫 |
| `backend/src/terminal/code-review/hooks.ts`、`service.ts`、`backend/src/routes/terminal/code-reviews.ts`            | 修改      | 拆分为按 Provider 分发的 `prepareReviewerLaunch(provider, profile, cwd)`，支持 `agy` Reviewer 及异构复审              |
| `packages/runweave-cli/src/commands/agent-profile.ts`、`terminal-task.ts`、`terminal-review.ts`                     | 新建/修改 | 新增 `rw agent-profile list`；`rw terminal task create` 与 `rw terminal review start` 支持 `--profile` / `--provider` |
| `frontend/src/components/terminal/code-review/`、`worktree-create-dialog.tsx`                                       | 修改      | 代码 Review 菜单/抽屉与新建 Worktree 弹窗支持选择已配置 Agent Profile（无预设时保持原界面简洁）                       |
| `packages/app-ios/Sources/RunweaveIOS/Contracts/` 与 `Features/Terminal/`                                           | 修改      | 手机端发起代码 Review 支持跟随默认 Review Profile 或选择预设，兼容新增 `reviewerProvider` 字段                        |
| `docs/cli/terminal-task-control.md`、`docs/cli/configuration.md`                                                    | 修改      | 更新 `agents.profiles`、`agents.agy.authMode` 与双 Provider 任务/独立 Review 合同                                     |
| `docs/testing/terminal/agy-profiles-and-task-review.testplan.yaml`                                                  | 新建      | 覆盖预设校验、SSH/Keychain 隔离、`agy` 受控任务、异构独立 Review、UI 选择与重启保护 8 条原子用例                      |

---

## 4. 高风险点与安全/兼容回滚

1. **禁止模型不可用时静默换模型制造假通过**：
   - 当 `profileId` 指定的模型在当前账号目录返回不可用时，`task create/start` 与 `code-review` 必须直接返回 `409 model_unavailable`，绝不静默回退到其他模型（严格对齐现有 `terminal-task-control.md` 原则）。
2. **`agy` 会话身份防串台**：
   - `agy` 在使用内部原生 `invoke_subagent` 时会产生子会话记录，必须继续通过 [agy-conversation-hierarchy.ts](../../backend/src/terminal/runtime/agy-conversation-hierarchy.ts) 归并到 `rootConversationId` 锁定主对话身份，确保 Reviewer 或 Task 在内部使用只读 subagent 探索代码时不会误触发 `target_changed`。
3. **上下文预算门禁（`#1080`）与向后兼容**：
   - 本计划不修改根 `AGENTS.md`、不向 `runweave-mcp` 增加静态工具；旧版 CLI / iOS 不传 `profileId` 或 `provider` 时完全走默认回退路径，磁盘已有 `terminal-tasks.json` 与 `code-reviews` 旧记录缺省按 `provider: "codex"` 读取，回滚无需迁移数据。

---

## 5. 验收标准与验证方式

### 静态与门禁检查

- [ ] `pnpm testplan:validate docs/testing/terminal/agy-profiles-and-task-review.testplan.yaml`
- [ ] `pnpm docs:check`、`pnpm architecture:check`、`pnpm context:budget`
- [ ] `pnpm --filter @runweave/shared typecheck`、`pnpm --filter @runweave/config-node typecheck`、`pnpm --filter @runweave/app-server typecheck`、`pnpm --filter @runweave/backend typecheck`、`pnpm --filter ./frontend typecheck`、`pnpm cli:build`、`pnpm lint`
- [ ] 涉及原生 iOS 改动后执行 `pnpm ios:doctor` 与模拟器构建检查。

### 行为验收清单（对应 [agy-profiles-and-task-review.testplan.yaml](../testing/terminal/agy-profiles-and-task-review.testplan.yaml) `AGYPR-001` ~ `AGYPR-008`）

- [ ] **`AGYPR-001` ~ `AGYPR-002`（预设校验与凭据隔离）**：`rw config validate` 拦截无效 `codeReviewProfileId` 引用，`rw agent-profile list --json` 准确输出 `notes` 与模型可用性且不改写配置原值；`agents.agy.authMode` 在 `keychain` 与 `ssh-token` 模式下精确剥离或注入 `SSH_*` 变量。
- [ ] **`AGYPR-003` ~ `AGYPR-004`（`agy` 受控任务闭环与接管安全）**：`rw terminal task` 使用 `agy` Profile 完成 `RW_TASK_READY` 握手、精确核对用户消息轮次与 `accepted` 验收；人工在子终端按键立即切 `control = human`，会话切换触发 `target_changed` 阻断自动写入。
- [ ] **`AGYPR-005` ~ `AGYPR-007`（`agy` 独立 Review、异构互审与桌面 UI）**：使用 `agy` Reviewer 完成无弹窗启动、冻结快照与用户目标核验并归档报告；从 `agy` 主终端发起 `codex` Reviewer（及反向）完成异构审查并自动回传原会话；通过 `$toolkit:playwright-cli` 验证桌面端选择 Profile 发起 Review 与新建 Worktree。
- [ ] **`AGYPR-008`（重启恢复安全边界）**：Backend 重启后，`agy` 受控任务默认回到 `control = human`、未完成 Review 不自动重放未知输入，历史报告保持可读。
