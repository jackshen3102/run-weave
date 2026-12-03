# 独立代码 Review 异构选模实施计划（Codex ↔ AGY）

> **使用场景与成功表现**：当用户在 Runweave 使用 Codex 或 AGY 完成代码改动并发起独立代码 Review（通过 `rw terminal review start` 或桌面 Web）时，开启全局配置 `agents.defaults.codeReviewHeterogeneous` 或显式指定 `--heterogeneous` / 弹窗「本轮强制异构」后，系统识别来源终端当前实时运行的 Agent Provider 并选用异构裸 Provider 审查（Codex 写 → AGY 审、AGY 写 → Codex 审）。默认配置下新开第 1 轮保持与升级前一致的 `codeReviewProfileId > codex` 行为；活跃轮次无参重复发起先按来源与回传身份直接去重；未结项 open case 的无参复审无缝延续原 Reviewer；显式强制异构在目标可执行文件不可用时严格报 `409 provider_unavailable` 不静默自审；全局自动异构仅在目标为 `agy` 缺失且 `codex` 可用时平滑回退 `codex` 并在 `CodeReviewRun` 记录可读回退说明（目标就是 `codex` 且 `codex` 缺失时直接报不可用）。

---

## 1. 范围与明确边界

### 1.1 本期交付范围

1. **实例配置与共享协议**：
   - 新增可热重载布尔配置 `agents.defaults.codeReviewHeterogeneous`（默认 `false`，归属 `agents.defaults` 域，`settings.yaml` 持久化）。
   - `AgentProfilesResponse` 补充 `codeReviewHeterogeneous?: boolean`；`CreateCodeReviewRequest` 补充 `heterogeneous?: boolean`；`CodeReviewRun` 补充 `reviewerSelectionNote?: string | null`；`CodeReviewErrorCode` 补充 `"provider_unavailable" | "heterogeneous_source_unsupported"`。
2. **Backend 选模与实际可执行文件预检**：
   - 在 `backend/src/terminal/code-review/hooks.ts` 抽离 `resolveReviewerExecutable(provider)`，直接复用实际启动链路的可执行文件解析逻辑，**不依赖模型目录缓存（`getProviderCatalogCachedFirst`）**，消除卸载 CLI 后因陈旧缓存先返 `202` 或无缓存因目录探测失败误报的偏差；
   - 在 `CodeReviewService.create()` 中将**活跃轮次去重**前置到选模之前，再按确定优先级链解析下一轮或新开轮次 Reviewer；
   - 来源识别严格区分 CLI（带 `replyTo`，直接使用 `bindReviewReply` 验证通过的实时 `reply.target.provider`，保留既有 `review_source_unavailable` 错误）与 Web/无 `replyTo`（仅认当前面板实时运行中的 Agent，绝不把 `lastThreadProvider` 历史残留当作当前作者）；
   - 异构命中时**一律使用裸目标 Provider（`profileId = null`、`model = null`、`reasoningEffort = null`）**，不猜选命名预设。
3. **CLI 扩展（`rw terminal review start`）**：
   - 新增布尔标志 `--heterogeneous` 与 `--no-heterogeneous`（同步注册至 `terminal.ts` 的 `booleanOptions`），对互斥参数组合做前置 `CliError(2)` 校验。
4. **桌面 Web 设置页与发起 Review 弹窗（含零命名预设场景）**：
   - `frontend/src/features/settings/pages/agent-profiles.tsx` 增加「独立代码 Review 异构互审（Codex ↔ AGY）」开关，通过 `saveAgentProfilesConfiguration`（可选字段，不破坏 `worktree-launch-select.tsx` 等现有调用方）读写 `agents.defaults.codeReviewHeterogeneous`。
   - `header.tsx` 点击发起代码 Review **始终打开 `CodeReviewLaunchDialog`**（包括 `agentProfiles.length === 0` 的零命名预设场景，让用户清楚看到并选择策略）。
   - 弹窗默认项固定为 **「跟随实例默认策略」**（提交 `undefined`，省略 `profileId / provider / heterogeneous`，与无参 CLI 100% 一致，绝不把全局自动回退误变成严格 `409`）；仅当用户主动选中 **「本轮强制异构（Codex ↔ AGY）」** 时才提交 `{ heterogeneous: true }`；同时提供已有预设列表及显式「Codex 默认配置」（`{ provider: "codex" }`）与「AGY 默认配置」（`{ provider: "agy" }`）；`CodeReviewStatus` 展示 `reviewerSelectionNote`。

### 1.2 本期明确不做

- 不引入自定义映射表（仅支持 `codex ↔ agy` 互审；`claude` / `pi` / `trae` 等来源视为非 Codex/AGY）。
- 不改动原生 iOS 与多子任务合批逻辑。

---

## 2. 精确去重、来源识别与选模优先级契约

### 2.1 来源终端 Provider 实时识别规则（绝不读取 `lastThreadProvider`）

1. **带 `replyTo` 的请求（CLI `rw terminal review start`）**：
   - 沿用现有 `bindReviewReply`（`backend/src/terminal/source-reply/index.ts:115-122`）：若终端处于纯 shell 或 Agent 已退出回到 shell，`bindReviewReply` 照旧直接抛出 **`409 review_source_unavailable`**（不改变原有回传绑定错误契约）。
   - 绑定成功时，在 `BoundSourceReply.target` 上透出已核验一致的实时 `provider`（即 `target.provider === agent`），`CodeReviewService` 直接读取 `reply.target.provider`，无需二次猜测。
2. **无 `replyTo` 的请求（桌面 Web / 直接 HTTP API）**：
   - 按 `manager.getSession(terminalId)` 与当前激活面板 `owner = activePanel ?? session` 检查**实时运行状态**：
     - 仅当 `session.status === "running"`、`owner.status === "running"` 且 `owner.terminalState?.state !== "shell_idle"` 时，读取 `getTerminalSessionAgent(owner) ?? owner.terminalState?.agent ?? null`；
     - **绝不调用 `resolveConversationTarget()` 读取 `owner.lastThreadProvider`**——当 Codex 已退出回到 shell（即使面板上仍保留历史 `lastThreadProvider = "codex"`），`sourceProvider` 严格判定为 `null`！
3. **异构目标映射**：
   - `sourceProvider === "codex"` → 目标异构 provider 为 `"agy"`；
   - `sourceProvider === "agy"` → 目标异构 provider 为 `"codex"`；
   - `sourceProvider` 为 `null` 或其他值（`claude` / `pi` / `trae` 等）→ 视为无法确定 Codex↔AGY 异构目标。

### 2.2 活跃轮次去重前置 + 确定性选模优先级链

在 `CodeReviewService.create(terminalId, request)` 中严格按以下顺序执行：

| 阶段                                                                          | 命中条件                                                                                                   | 精确行为与错误/回退契约                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| :---------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. 互斥参数校验**                                                           | `request.heterogeneous === true` 且同时传入 `request.profileId` 或 `request.provider`                      | 立即返回 **`400 invalid_request`**（CLI 侧同步拒绝 `--heterogeneous` 与 `--no-heterogeneous`、`--provider`、`--agent-profile` 的冲突组合）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **B. 活跃轮次去重（前置，在选模之前）**                                       | 存在同终端同工作区的活跃轮次（`continuing && active(previous.run)`）                                       | ① 先校验回传目标：若传 `reply` 且 `replyTarget` 摘要不一致或 `!this.replies.has(previous)` → 返回 **`409 review_in_progress`**；② 若请求**无显式选模覆盖**（`!request.profileId && !request.provider && request.heterogeneous === undefined`）→ **直接追加 `request` 并返回 `previous.run`**，不重新解析配置（即使首轮使用的命名预设在运行期间已被删除或修改，也绝不误报 `409 review_in_progress`）；③ 若请求**带有显式选模覆盖**，按阶段 C 解析期望 `(provider, profileId)` 后与活跃记录比对，不一致则返回 **`409 review_in_progress`**，一致则去重返回 `previous.run`                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **C-1. 显式指定（开始新轮次时最高优先级）**                                   | ① 传入 `request.profileId` 或 `request.provider`；或 ② 传入 `request.heterogeneous === true`               | ① 沿用 `resolveExecutionSelection({ profileId, provider, useDefaultCodeReviewProfile: false })`；② **强制异构**：若 `sourceProvider` 非 `"codex" \| "agy"` → 返回 **`409 heterogeneous_source_unsupported`**；否则调用 `resolveReviewerExecutable(target)` 检查目标可执行文件，若不可用 → 严格返回 **`409 provider_unavailable`**（绝不静默降级同构自审）；可用则选用裸目标 `target`（`profileId = null`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **C-2. 未结项复审延续（`continuing && !active(previous.run)` 且无显式覆盖）** | 同一 `caseStatus === "open"` 事项进入下一轮复审，且请求未显式传入 `profileId`、`provider`、`heterogeneous` | ① 若 `previous.run.reviewerProfileId` 非空且该预设**仍存在于 `agents.profiles`** → 按该预设最新配置执行 `resolveExecutionSelection({ profileId: previous.run.reviewerProfileId })`；复审终端复用条件（`sameReviewerConfig` 与 `advance()` 的 `candidate.task` 校验）必须**同时比对 `provider`、`profileId`、`model`（`previous.reviewerModel ?? null`）与 `reasoningEffort`（`previous.reviewerReasoningEffort ?? null`）**，仅四者全等时设置 `reuseFromReviewId` 复用原 Reviewer 终端，任一字段（如用户修改了同名预设的 `model` 或 `reasoningEffort`）变化则保留同一 `caseId` 与递增 `round`、新开 Reviewer 终端以实际生效新配置；② 若该预设**已被删除**（或原轮本就是裸 provider，`reviewerProfileId === null`）→ 沿用 `previous.run.reviewerProvider ?? "codex"` 的**裸 provider**（`profileId = null`、`model = null`、`reasoningEffort = null`），并校验 `resolveReviewerExecutable(provider)` 可用性（若已删除预设，不报 `400 profile_not_found`，且因 `profileId` 变化自动启动全新裸 Reviewer 终端，不复用旧预设终端） |
| **C-3. 默认命名预设**                                                         | `agents.defaults.codeReviewProfileId` 非空（新开第 1 轮，或显式传 `heterogeneous: false` 跳过复审延续）    | 沿用现有 `resolveExecutionSelection({ useDefaultCodeReviewProfile: true })` 选用命名预设，不触发异构覆盖                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **C-4. 全局异构开关**                                                         | `agents.defaults.codeReviewHeterogeneous === true` 且 `request.heterogeneous !== false`（未命中 C-1～C-3） | ① 若 `sourceProvider` 非 `"codex" \| "agy"`（含退出 Codex 后的 shell）：检查 `resolveReviewerExecutable("codex")`，可用则回退裸 `"codex"` 并设 `reviewerSelectionNote = "当前终端未运行 Codex 或 AGY 会话，已回退默认 codex"`；若 `codex` 也不可用则报 **`409 provider_unavailable`**；② 若 `sourceProvider === "codex"`（目标 `"agy"`）：检查 `resolveReviewerExecutable("agy")`，可用则选裸 `"agy"`（`reviewerSelectionNote = null`）；若 `"agy"` 缺失，再检查 `resolveReviewerExecutable("codex")`，可用则回退裸 `"codex"` 并设 `reviewerSelectionNote = "目标异构 Review CLI（agy）不可用，已自动回退默认 codex"`，若 `"codex"` 也不可用则报 **`409 provider_unavailable`**；③ 若 `sourceProvider === "agy"`（目标 `"codex"`）：检查 `resolveReviewerExecutable("codex")`，可用则选裸 `"codex"`（`reviewerSelectionNote = null`）；**若 `"codex"` 缺失，严禁再“回退 codex”，直接返回 `409 provider_unavailable`（`"目标异构 Review CLI（codex）不可用"`）**                                                               |
| **C-5. 默认兜底**                                                             | 以上均未命中（含默认 `codeReviewHeterogeneous = false` 的新开第 1 轮，或显式 `--no-heterogeneous`）        | 选用裸 `"codex"`（`profileId = null`，`reviewerSelectionNote = null`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

> **与升级前行为的准确差异说明**：
>
> - **新开第 1 轮 Review**：默认 `agents.defaults.codeReviewHeterogeneous = false` 时，与升级前 100% 完全一致（`codeReviewProfileId > codex`）；
> - **同一未结项 open case 的第 2+ 轮无参复审**：无论全局异构开关是否开启，均有意改进为延续上一轮 Reviewer（规则 C-2），避免复审漏传 `--provider` / `--agent-profile` 时丢失原 Reviewer 复用；若希望在复审中切回默认或换模型，显式传 `--provider`、`--agent-profile`、`--heterogeneous` 或 `--no-heterogeneous` 即可。

### 2.3 复用实际启动链路的可执行文件预检（`backend/src/terminal/code-review/hooks.ts`）

在 `hooks.ts` 抽离并导出 `resolveReviewerExecutable(provider: AgentProfileProvider)`：

- `provider === "agy"`：复用 `hooks.ts:149-165` 的 `resolveAgyConfiguration(process.env)` + `buildAgyProcessEnvironment(process.env)` + `resolveAgyExecutable / resolveTerminalExecutable`，实时校验目标可执行文件存在且有效；
- `provider === "codex"`：**不再使用对不存在绝对路径原样放行的 `resolveExecutableFromPath()`**，改为统一复用 `backend/src/terminal/runtime/default-shell.ts` 的 `resolveTerminalExecutable()` 检查普通文件与执行权限（`X_OK` / `F_OK` + `statSync().isFile()`），Windows 保留 `resolveProviderBinary("codex", binary, process.env)` 的 shim 解析后再交由 `resolveTerminalExecutable()` 校验；
- `prepareAgyControlledLaunch`、`prepareCodexReviewerLaunch` 与 `CodeReviewService` 异构选模**共用同一套 `resolveReviewerExecutable()` 解析与判定结果**：
  - 卸载 CLI 或配置不存在的绝对路径时，在 `POST /code-reviews` 当场返回 `409 provider_unavailable`（显式或目标本身即 `codex`）或触发回退（全局且目标为 `agy`），绝不先返回 `202`；
  - 不读取模型目录，也不受模型目录探测偶发失败或陈旧缓存干扰。

---

## 3. 配置、共享协议与接口明细

### 3.1 新增实例配置项（`packages/shared/src/configuration/fields.ts`）

| 配置路径                                  | 类型      | 域                | 默认值  | 生效方式           | 说明                                                                                                                                |
| :---------------------------------------- | :-------- | :---------------- | :------ | :----------------- | :---------------------------------------------------------------------------------------------------------------------------------- |
| `agents.defaults.codeReviewHeterogeneous` | `boolean` | `agents.defaults` | `false` | `reload`（热重载） | 未显式指定预设/Provider 且未配置 `codeReviewProfileId` 时，独立代码 Review 是否按来源终端当前运行 Agent 自动异构互审（Codex ↔ AGY） |

- 同步更新 `packages/config-node/src/agent-profiles.ts`（`resolveConfiguredAgentProfiles()` 返回 `codeReviewHeterogeneous`）、`packages/config-node/src/validation.ts`、`scripts/quality/configuration-accesses.json` 与 `docs/cli/configuration-reference.md`。

### 3.2 共享 DTO 扩展

1. `packages/shared/src/agent-profiles.ts`：`AgentProfilesResponse` 新增 `codeReviewHeterogeneous?: boolean`。
2. `packages/shared/src/terminal/code-review.ts`：
   - `CreateCodeReviewRequest` 新增 `heterogeneous?: boolean`；
   - `CodeReviewRun` 新增 `reviewerSelectionNote?: string | null`；
   - `CodeReviewErrorCode` 新增 `"provider_unavailable" | "heterogeneous_source_unsupported"`。

### 3.3 CLI 扩展（`rw terminal review start`）

```bash
# 1. 本轮强制异构审查（Codex 写 -> AGY 审，AGY 写 -> Codex 审；目标 CLI 不可用则报 409）
rw terminal review start [terminalSessionId] --request-id <id> --heterogeneous --json

# 2. 本轮显式关闭异构（覆盖全局 agents.defaults.codeReviewHeterogeneous=true）
rw terminal review start [terminalSessionId] --request-id <id> --no-heterogeneous --json
```

---

## 4. 修改文件清单

### 4.1 共享与配置层

- **修改** `packages/shared/src/configuration/fields.ts`、`packages/shared/src/agent-profiles.ts`、`packages/shared/src/terminal/code-review.ts`。
- **修改** `packages/config-node/src/agent-profiles.ts`、`packages/config-node/src/validation.ts`、`scripts/quality/configuration-accesses.json`、`docs/cli/configuration-reference.md`。

### 4.2 Backend 层

- **修改** `backend/src/terminal/source-reply/index.ts`：`BoundSourceReply.target` 透出已核验的实时 `provider: string`。
- **修改** `backend/src/terminal/code-review/hooks.ts`：抽离并导出 `resolveReviewerExecutable(provider)`（其中 `codex` 分支改用 `resolveTerminalExecutable()` 检查普通文件与执行权限，Windows 保留 `resolveProviderBinary` shim 解析），供 `prepareAgyControlledLaunch`、`prepareCodexReviewerLaunch` 与 `CodeReviewService` 共用同一判定结果。
- **修改** `backend/src/agent-profiles/service.ts`：`listProfiles()` 返回 `codeReviewHeterogeneous`。
- **修改** `backend/src/routes/terminal/code-review.ts`：`createSchema` 增加 `heterogeneous: z.boolean().optional()` 并拦截与 `profileId / provider` 互斥的 `400 invalid_request`。
- **修改** `backend/src/terminal/code-review/service.ts`：
  - 将 `continuing && active(previous.run)` 去重前置至选模之前；
  - 新增严格实时来源识别 `resolveLiveSourceProvider(terminalId, reply)`（绝不读 `lastThreadProvider`）；
  - 按 §2.2 完整实现 C-1 ～ C-5 选模与 `resolveReviewerExecutable` 实时校验，在 `sameReviewerConfig` 及 `advance()` 的 `candidate.task` 复用检查中纳入 `reviewerModel` 与 `reviewerReasoningEffort` 比对（任一变化则新开 Reviewer 终端、保留同一 `caseId`），并持久化 `record.run.reviewerSelectionNote`。

### 4.3 CLI 与文档层

- **修改** `packages/runweave-cli/src/commands/terminal.ts`：`booleanOptions` 注册 `"heterogeneous"` 与 `"no-heterogeneous"`。
- **修改** `packages/runweave-cli/src/commands/terminal-review.ts`：支持 `--heterogeneous` / `--no-heterogeneous`、互斥报错与透传。

### 4.4 桌面 Web 前端层

- **修改** `frontend/src/features/agent-profiles/mutations.ts`：`saveAgentProfilesConfiguration` 增加可选 `codeReviewHeterogeneous?: boolean`（仅 `!== undefined` 时写入 patch，不误清已有设置）。
- **修改** `frontend/src/features/terminal/queries/agent-profiles.ts` & `frontend/src/features/terminal/queries/code-review.ts`：透传 `codeReviewHeterogeneous` 与 `heterogeneous?: boolean`。
- **修改** `frontend/src/features/settings/pages/agent-profiles.tsx`：在「默认代码 Review 预设」区块增加「默认异构互审（Codex ↔ AGY）」热重载开关及生效条件说明。
- **修改** `frontend/src/components/terminal/workspace/header.tsx`、`frontend/src/components/terminal/code-review/launch-dialog.tsx`、`frontend/src/components/terminal/code-review/status.tsx`：
  - `header.tsx`：点击「发起代码 Review」**无论 `agentProfiles.length` 是否为 0 均打开 `CodeReviewLaunchDialog`**，透传 `codeReviewHeterogeneous` 与 `latestReview`（供复审副标题提示）；
  - `CodeReviewLaunchDialog`：默认选中 **「跟随实例默认策略」**（提交 `undefined`，与无参 CLI 完全对齐，保留全局开关自动回退能力），显式列出 **「本轮强制异构（Codex ↔ AGY）」**（提交 `{ heterogeneous: true }`）、已有命名预设列表、显式 **「Codex 默认配置」**（`{ provider: "codex" }`）与 **「AGY 默认配置」**（`{ provider: "agy" }`）；
  - `CodeReviewStatus`：当 `latestReview.reviewerSelectionNote` 非空时清晰展示回退说明。

---

## 5. 分步实施任务与必跑验证

- [ ] **Task 1：配置字段、共享协议、`resolveReviewerExecutable` 与 Backend 去重/选模引擎**
  - 完成 `packages/shared`、`packages/config-node`、`source-reply/index.ts`、`code-review/hooks.ts`、`agent-profiles/service.ts`、`routes/terminal/code-review.ts`、`code-review/service.ts` 与 `configuration-accesses.json`。
  - 验证：`pnpm --filter @runweave/shared typecheck && pnpm --filter @runweave/config-node typecheck && pnpm --filter @runweave/backend typecheck && pnpm --filter @runweave/backend lint && pnpm architecture:check`
- [ ] **Task 2：`rw terminal review start` CLI 参数扩展与配置文档同步**
  - 完成 `packages/runweave-cli` 的 `--heterogeneous` / `--no-heterogeneous` 布尔解析、互斥报错与 `docs/cli/configuration-reference.md` 更新。
  - 验证：`pnpm --filter @runweave/cli typecheck && pnpm --filter @runweave/cli lint && pnpm cli:build && pnpm docs:check`
- [ ] **Task 3：桌面 Web 设置页开关、零预设可用 `CodeReviewLaunchDialog` 与回退提示展示**
  - 完成 `settings/pages/agent-profiles.tsx`、`mutations.ts`、`header.tsx`、`launch-dialog.tsx` 与 `status.tsx`（稳定回调统一 `useMemoizedFn`，浮层走 `src/components/ui` 原语）。
  - 验证：`pnpm --filter @runweave/frontend typecheck && pnpm --filter @runweave/frontend lint && pnpm architecture:check`
- [ ] **Task 4：隔离环境 CLI + 桌面 Web 必跑行为验收（强制执行）**
  - 在自有隔离 Backend、临时 Git 仓库与真实桌面 Web 页面中，**逐条实际执行并通过** [docs/testing/terminal/code-review-heterogeneous.testplan.yaml](../testing/terminal/code-review-heterogeneous.testplan.yaml) 中全部 `required: true` 用例（`REVHET-001` ～ `REVHET-006`）。

---

## 6. 验收标准与验证命令

```bash
pnpm testplan:validate docs/testing/terminal/code-review-heterogeneous.testplan.yaml
pnpm docs:check
pnpm --filter @runweave/shared typecheck
pnpm --filter @runweave/config-node typecheck
pnpm --filter @runweave/backend typecheck
pnpm --filter @runweave/backend lint
pnpm --filter @runweave/cli typecheck
pnpm --filter @runweave/cli lint
pnpm cli:build
pnpm --filter @runweave/frontend typecheck
pnpm --filter @runweave/frontend lint
pnpm architecture:check
```

配套必跑行为测试计划：[docs/testing/terminal/code-review-heterogeneous.testplan.yaml](../testing/terminal/code-review-heterogeneous.testplan.yaml)。
