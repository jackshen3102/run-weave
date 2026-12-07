# Eval 防假测硬门禁重构与 Trajectory 真实数据修复实施计划

> **使用场景与成功表现**：针对 Runweave Trajectory 真实轨迹数据质量问题及 `evals/` 评测体系“挂真跑/生产回放标签却手写假 Hook 数据”的架构缺陷，本计划先立架构级防假测硬门禁、再修复 5 项真实数据缺陷并重建真 `live_terminal` 与真实脱敏回放评测；完成后，CI 与 `rw eval` 自动拦截任何绕过 `evals/core/live-harness.ts` 或伪造 `production_harvest` 的用例，切断真实采集或注入预置数据时 `TT-LIVE-005` 必红，且真实 `agy`/`codex` 托管终端产出的轨迹满足 `tool_exec unknown=0%`、`agent_turn` 无膨胀、`correlation_id` 100% 归属 `traj_*`、大轨迹 digest 保底保留关键经验且无时间倒挂。

---

## 1. 基线与现状核实（基于 `HEAD = 9052a54f` 与本机 Stable 实测）

为避免重复造轮子，先明确仓库**已具备的能力**与**实际存在的架构缺口**：

### 1.1 仓库已具备的能力（复用，不新建）

- 全真执行底座 [evals/core/live-harness.ts](../../evals/core/live-harness.ts)：已实现 `resolveTargetBackend`、`createTempWorktree`、`cleanupTempWorktree`、`createLiveTerminal`（调用 `/api/terminal/session`）、`LiveTerminalHandle`（`sendInput`/`snapshot`/`history`/`conversation`/`state`/`waitForPattern`/`close`）与 `archiveTerminalTrajectory`。`task-supervision`、`experience-memory`、`runtime-status-triage` 已接入。
- 评测汇总与防泄漏框架：[evals/core/manifest.ts](../../evals/core/manifest.ts)（`checkAntiLeakage`）、[evals/core/stats.ts](../../evals/core/stats.ts)（`computeFourDimensionSummary`）、[evals/core/report.ts](../../evals/core/report.ts)（`writeAllRunReports`）、[evals/tools/cli.mts](../../evals/tools/cli.mts)（`eval:run`）。
- 仓库质量门禁框架：[scripts/quality/gate.mjs](../../scripts/quality/gate.mjs)、[scripts/quality/no-unit-tests.mjs](../../scripts/quality/no-unit-tests.mjs) 及 [.github/workflows/ci.yml](../../.github/workflows/ci.yml)。
- Trajectory 核心服务与路由：[backend/src/trajectory/tree-builder.ts](../../backend/src/trajectory/tree-builder.ts)、[digest.ts](../../backend/src/trajectory/digest.ts)、[browser-attribution.ts](../../backend/src/trajectory/browser-attribution.ts)、[backend/src/routes/trajectory.ts](../../backend/src/routes/trajectory.ts)（挂载于 `/api/trajectory`），以及 `rw trajectory <show|digest|export>`。

### 1.2 实测暴露的 2 类核心问题

#### A. 评测架构漏洞（为何之前的评测放过了全部 5 个数据缺陷）

对全部 9 个评测套件做静态盘点结果如下：

- `trajectory-tracing`：`live-harness=0, mock_harness=1, live_terminal=2, prod_harvest=9, data_files=0`
- `code-review-loop`：`live-harness=0, mock_harness=0, live_terminal=3, prod_harvest=6, data_files=0`
- `skill-routing`：`live-harness=0, mock_harness=0, live_terminal=4, prod_harvest=3, data_files=1`
- `experience-memory`：`live-harness=2, mock_harness=0, live_terminal=9, prod_harvest=15, data_files=2`（其 `live_terminal` + `production_harvest` 使用真实 `setup.seedPatch` 在真实托管终端复现线上缺陷）

具体失守点：

1. **假 `live_terminal`**：[trajectory-tracing/cases/live-scenarios.yaml](../../evals/suites/trajectory-tracing/cases/live-scenarios.yaml#L78-L114) 将 `TT-LIVE-005` / `TT-LIVE-006` 声明为 `executionKind: live_terminal`，但 [trajectory-tracing/provider.ts](../../evals/suites/trajectory-tracing/provider.ts#L110-L195) 与 [L1426-L1496](../../evals/suites/trajectory-tracing/provider.ts#L1426-L1496) 完全绕开 `evals/core/live-harness.ts`，在进程内自建 `createIsolatedHookHarness` + `postHook(...)`，只裸调一次 `invokeModelCli`（不经过托管终端，不触发任何真实 `agent-bridge` hook），随后由 provider 自行提交固定的失败与成功 `claude` Hook，再以此判定通过。即便真实 Hook 采集彻底断链，该用例依然全绿。
2. **假 `production_harvest`**：[trajectory-tracing/cases/replay-scenarios.yaml](../../evals/suites/trajectory-tracing/cases/replay-scenarios.yaml#L24-L34) 将 `agy_camelcase_exit_code` 标为 `origin: production_harvest` + `executionKind: snapshot_replay`，实际无任何采集快照文件，只是 [provider.ts](../../evals/suites/trajectory-tracing/provider.ts#L403-L430) 里手写的 `{ hook_event_name: "PostToolUse", exitCode: 0 }`（真实 `agy` 从未发送该字段）。
3. **标签与门禁脱节**：`evals/core/manifest.ts`、`evals/core/stats.ts`、`evals/core/report.ts` 与 CI 对 `executionKind`、`origin`、以及套件私造 mock harness 均无任何静态或运行时校验；同时 `code-review-loop`（3 条）和 `skill-routing`（4 条）仅调用 `invokeModelCli` 却标为 `live_terminal`。

#### B. 本机 Stable 真实 Trajectory 数据的 5 项质量缺陷（基于 `~/.runweave/activity/activity.sqlite` 近 24h 3,469 条事件与 `/api/trajectory` Top 10 实测）

1. **`agy` 的 `tool_exec` span 99.6% 为 `status: "unknown"`**：近 24h `agent.tool.completed` 中 `agy` 有 `885 NULL / 4 failed / 0 succeeded`（如 `traj_a20486d2` 34/34、`traj_7568f07f` 63/63 全为 `unknown`）。根因：[runweave-hook-payload.cjs](../../packages/agent-bridge/hooks/runweave-hook-payload.cjs#L262-L265) 的 `readTranscriptToolOutcome` 在 `rec.status === "DONE"` 时返回 `isError: undefined`，且 [extractToolHook](../../packages/agent-bridge/hooks/runweave-hook-payload.cjs#L280-L318) 无 `agy` `PostToolUse` 非错兜底，导致 [state-activity.ts](../../backend/src/routes/terminal/state-activity.ts#L220-L233) 写入 `result = undefined`，连带让 [digest.ts](../../backend/src/trajectory/digest.ts#L85-L90) 无法识别 `agy` 的成功验证命令。
2. **`agy` `PreInvocation` 导致 `user.query.submit_requested` / `agent_turn` 膨胀 ~7 倍**：近 24h `user.query.submit_requested = 529` vs `agent.response.observed = 76`（同一条用户消息下 1 分钟内连续记 4 条 `user.query.submit_requested`）。根因：[runweave-hook-payload.cjs](../../packages/agent-bridge/hooks/runweave-hook-payload.cjs#L446-L453) 为终端状态机把 `PreInvocation` 映射成 `UserPromptSubmit`，而 [state-activity.ts](../../backend/src/routes/terminal/state-activity.ts#L194-L195) 未区分每次工具调用后的模型续跑与真实用户输入，加速触发 500 span 截断（`sourceStatus.activity = "partial"`）。
3. **`codex` `agent.lifecycle.observed` 写入 `thread_id` 而非 `traj_*`**：近 24h 全部 9 条非 `traj_*` 的 `correlation_id` 均源自 [agent-lifecycle.ts](../../backend/src/app-server/handlers/agent-lifecycle.ts#L199) 硬编码 `correlationId: threadId`。
4. **大轨迹 Digest 截断裁空 `injectedExperiences` + 长路径冗余 + `handoff` 时间倒挂**：`traj_a040f1e7`（672 spans）树中有 6 条 `experience_inject` span，但在 [digest.ts](../../backend/src/trajectory/digest.ts#L262-L264) 4 KiB 截断中被第一刀清空为 0，同时 `editedFiles` 含超长绝对路径与 `.gemini/.../scratch/...` 占用大量预算；[tree-builder.ts](../../backend/src/trajectory/tree-builder.ts#L422-L435) 计算 `rootStartedAt` 未对齐子终端 `handoff` 时间，导致 `span_term_b8b53981`（`12-03T02:51:15Z`）早于父 `root_terminal` `span_term_26dc452f`（`12-03T03:17:23Z`）。
5. **已关闭终端 / 定时任务残留 `browser.*` 事件未归属**：近 24h `browser.*` 仅 47%–67% 关联到 `traj_*`，因 [browser-attribution.ts](../../backend/src/trajectory/browser-attribution.ts#L34-L64) 仅扫描当前活跃 `manager.listSessions()`，终端或定时任务刚结束后的残留导航全部落空（如 `browser-group-scheduled-149bb720...` 52 条未关联、`browser-group-terminal-db493775ec2e0d63` 7/7 未关联）。

---

## 2. 非目标（边界约束）

- 不修改 `activity.sqlite` 表结构，不迁移或改写历史已落盘的 `behavior_facts` 行（所有修复对历史行只读兼容）。
- 不新增任何单元测试文件（严守全仓 `pnpm quality:no-unit-tests` 硬门禁）。
- 不改动 `docs/plans/2026-12-06-core-performance-guardrail-system.md` 及工作区中与本任务无关的既有本地改动。
- 不在本轮重构 `experience-memory`、`task-supervision`、`runtime-status-triage` 已接入 `live-harness.ts` 的执行逻辑。
- 不自动执行桌面端/Server 发包更新。

---

## 3. 需要你确认的关键取舍

> [!IMPORTANT]
> 请审阅以下 3 项设计取舍（括号内为本计划默认推荐方案）：

1. **`agy` `PreInvocation` 语义拆分**：保留 `PreInvocation` 对终端 running 状态机续期和经验注入，仅在 `state-activity.ts` 按 `rawHookEvent` 与输入变化过滤同一用户轮次内的重复 `user.query.submit_requested`（**推荐**）；还是彻底改为只读 `transcript.jsonl` 新 `USER_INPUT` step 写入？
2. **存量 `code-review-loop`（3 条）与 `skill-routing`（4 条）仅调 `invokeModelCli` 却标 `live_terminal` 的用例**：本轮上线防假测门禁时先诚实改标为 `live_service`（并将无快照文件的 `snapshot_replay + production_harvest` 改标为 `manual` 或补齐脱敏快照，**推荐**）；还是本轮同步将这 7 条也改造成走 `live-harness.ts` 真托管终端？
3. **真实生产不变量巡检（Reality Audit）入口**：提供 `pnpm trajectory:audit-live` + `rw eval audit-reality` 并接入质量巡检文档（**推荐**）；还是仅保留独立只读脚本？

---

## 4. 整改前后架构对比

```mermaid
flowchart LR
  subgraph Before["整改前（漏洞链路）"]
    Y1["YAML 声明 live_terminal / production_harvest"] --> P1["trajectory-tracing/provider.ts 自建 Express + postHook"]
    P1 --> F1["手写假 payload: { exitCode: 0 } + 固定 claude hook"]
    F1 --> R1["stats.ts / report.ts 无真伪校验直接 PASS"]
  end

  subgraph After["整改后（四层硬门禁闭环）"]
    G1["CI 静态门禁 scripts/quality/eval-integrity.mjs"] -->|阻断私造 mock harness & 假标签| Y2["YAML + 真实脱敏快照 provenance"]
    Y2 -->|live_terminal 唯一合法入口| H2["evals/core/live-harness.ts 真实 Backend + createLiveTerminal + 真实 agy/codex Hook"]
    H2 -->|只读 /api/trajectory| S2["stats.ts / cli.mts 强校验 liveEvidence 真伪戳（缺真实证据 -> INVALID_SYNTHETIC_RUN, exit 2）"]
    A2["Reality Audit: trajectory:audit-live"] -->|直接扫描真实 activity.sqlite + /api/trajectory| S2
  end
```

---

## 5. 分步实施计划

### Phase 1：建立 Eval 防假测硬门禁（静态门禁 + Manifest 校验 + 运行时真伪戳）

#### 1.1 [NEW] `scripts/quality/eval-integrity.mjs`

新增全仓评测真实性静态检查脚本（供 `pnpm eval:integrity`、CI 与 `gate.mjs` 调用），在当前基线 `9052a54f` 上运行**必红**（立即拦截 `trajectory-tracing/provider.ts` 的 `createIsolatedHookHarness` / `postHook` 及无快照 `production_harvest`、以及 `code-review-loop`/`skill-routing` 的假 `live_terminal`）：

1. **禁止套件自建假 Hook / 假存储**：扫描 `evals/suites/**/*.{ts,mts,js,mjs}`，禁止出现：
   - 导入 `createInternalTerminalAgentHookRouter`、`ActivityStore`、`ActivityRecorder`、`express`；
   - 定义或调用 `createIsolatedHookHarness`、`postHook` 或向 `/internal/terminal/agent-hook` 发合成 POST。
2. **`live_terminal` 强制接入 `evals/core/live-harness.ts`**：解析所有 `evals/suites/*/cases/*.yaml`；凡存在 `executionKind: live_terminal` 的套件，其代码必须导入 `../../core/live-harness.ts` 并调用 `createLiveTerminal`（或本计划新增的 `runManagedTerminalTrajectoryProbe`）。
3. **`snapshot_replay` + `origin: production_harvest` 强制绑定真实脱敏快照文件**：
   - 凡 `executionKind === "snapshot_replay"` 且 `origin === "production_harvest"` 的用例，必须声明有效的 `input.snapshotRef` 或 `sourceRef.snapshotPath`，且目标文件存在并包含顶层 `provenance` 字段：`{ sourceKind: "activity_sqlite" | "hook_transcript" | "runtime_capture", harvestedAt: string, sanitized: true, sourceDigest: string }`；
   - `executionKind === "live_terminal"` 且 `origin === "production_harvest"` 的用例（如 `experience-memory` 现有用例），允许通过 `setup.seedPatch` 或 `sourceRef` 锚定真实线上复现，但运行时强制受 `liveEvidence` 约束。
4. **接入 CI 与本地门禁**：
   - `[MODIFY] package.json`：新增 `"eval:integrity": "node ./scripts/quality/eval-integrity.mjs"`。
   - `[MODIFY] .github/workflows/ci.yml`：在 `Docs, Skills, Testplans & No-Unit-Test Hard Gates` 步骤新增 `pnpm eval:integrity`。
   - `[MODIFY] scripts/quality/gate.mjs` & `scripts/quality/gate-matchers.mjs`：变更命中 `evals/**` 或 `scripts/quality/eval-integrity.mjs` 时自动执行 `pnpm eval:integrity`。

#### 1.2 [MODIFY] `evals/core/types.ts`、`evals/core/manifest.ts`、`evals/core/stats.ts`、`evals/core/report.ts`、`evals/tools/cli.mts`

1. **`evals/core/types.ts`**：新增契约类型，并在 `EvalTrialRecord` 增加 `liveEvidence?: EvalLiveEvidence` 与 `integrityError?: string`：

   ```ts
   export interface EvalLiveEvidence {
     harnessOrigin: "core-live-harness";
     backendBaseUrl: string;
     terminalSessionId: string;
     trajectoryId?: string;
     provider?: string;
     observedFactCount: number;
     observedProducerInstances: string[];
   }

   export interface EvalSnapshotProvenance {
     sourceKind: "activity_sqlite" | "hook_transcript" | "runtime_capture";
     harvestedAt: string;
     sanitized: true;
     sourceDigest: string;
   }
   ```

2. **`evals/core/manifest.ts`**：新增 `validateCaseIntegrity(repoRoot, suite, cases)`（在 `cli.mts` 启动前与 `assertNoAntiLeakage` 同级调用），校验 `snapshot_replay + production_harvest` 快照文件及 `provenance` 合法性，违规抛 `EvalValidationError`（`EVAL_EXIT_CODES.VALIDATION_OR_LEAKAGE_ERROR = 2`）。
3. **`evals/core/stats.ts` & `evals/tools/cli.mts` & `evals/core/report.ts`**：
   - 在 `computeFourDimensionSummary` 前/中强校验：任何 `executionKind === "live_terminal"` 的 trial 若缺失 `liveEvidence`、或 `liveEvidence.harnessOrigin !== "core-live-harness"`、或 `terminalSessionId` 为空、或 `observedFactCount <= 0`（对要求轨迹采集的 `trajectory-tracing` 用例），标记 `integrityError = "INVALID_SYNTHETIC_RUN"`、强制 `passed = false`；
   - `cli.mts` 检测到任意 trial 含 `integrityError` 时，以退出码 `2`（`VALIDATION_OR_LEAKAGE_ERROR`）退出，`report.ts` 在摘要 JSON/HTML 中显式标红 `INVALID_SYNTHETIC_RUN`。

#### 1.3 [MODIFY] 存量套件诚实标签对齐（消除全仓假标签）

- `[MODIFY] evals/suites/code-review-loop/cases/live-scenarios.yaml`：将 3 条仅调 `invokeModelCli` 的用例从 `live_terminal` 更正为 `live_service`；将 6 条无采集快照文件的 `snapshot_replay` 用例从 `production_harvest` 更正为 `manual`（或补齐真实脱敏快照）。
- `[MODIFY] evals/suites/skill-routing/cases/live-scenarios.yaml`（及同目录其他 case yaml）：将 4 条仅调 `invokeModelCli` 的用例更正为 `live_service`；无快照文件的 `snapshot_replay` 用例同步对齐 `origin`。

---

### Phase 2：根治 Trajectory 5 项真实数据质量缺陷

#### 2.1 修复 #1：`agy` `PostToolUse` 99.6% `result_status = NULL` → `tool_exec unknown`

- **实采先行**：动手改代码前，先通过本地真实托管 `agy` 终端记录一次成功工具调用（`read_file`、`run_command` 退出码 0）与失败工具调用（`run_command` 退出码 1、`read_file` 不存在路径）到达 `runweave-hook-bridge.cjs` 的真实 stdin 字段结构（仅记录字段名、类型与脱敏元信息），验证 `transcript.jsonl` 刷盘时序。
- `[MODIFY] packages/agent-bridge/hooks/runweave-hook-payload.cjs`：
  1. 修正 `readTranscriptToolOutcome`（[L244-L278](../../packages/agent-bridge/hooks/runweave-hook-payload.cjs#L244-L278)）：对 `agy` 记录，`rec.status === "ERROR" || rec.status === "FAILED"` → `isError: true`；`rec.status === "DONE" || rec.status === "COMPLETED" || rec.status === "OK"` → `isError: false`；继续解析 `parseAgyHeaderExitCode(rec.content)`，当 `exitCode !== undefined && exitCode !== 0` 时覆盖为 `isError: true`。
  2. 修正 `extractToolHook(payload, { source })`（[L280-L318](../../packages/agent-bridge/hooks/runweave-hook-payload.cjs#L280-L318)）：当 `ev === "posttooluse"`（非 `posttoolusefailure`）、`source === "agy"`、无显式错误（`explicitErr !== true`、无非空 `payload.error`、`exitCode` 为 `undefined` 或 `0`）时，落位 `isError: false`，使 [state-activity.ts](../../backend/src/routes/terminal/state-activity.ts#L220-L233) 正确记录 `result.status = "succeeded"`；同步更新 `runweave-hook-bridge.cjs` 与 `buildCompletionHookBody` 调用点透传 `source`。
  3. 严守安全红线：仍禁止从不可信工具文本输出中做正则猜错。

#### 2.2 修复 #2：`agy` `PreInvocation` 导致 `user.query.submit_requested` / `agent_turn` 膨胀

- `[MODIFY] backend/src/routes/terminal/state-activity.ts`（[L175-L265](../../backend/src/routes/terminal/state-activity.ts#L175-L265)）：
  - 保留 `PreInvocation` 触发 `TerminalStateService` 状态机续期与 `experienceInjection` 注入的全部现有行为；
  - 在 `recordAgentHookActivity` 中，当 `hook.hookEvent === "UserPromptSubmit"` 且 `rawHookEvent` 为 `preinvocation` / `pre_invocation` 时，仅当满足以下任一条件才录制 `user.query.submit_requested`：
    1. 消费到新的终端用户输入 `scopeOperationId = consumeRecentInputOperationId(session)`；或
    2. 归一化后的 `hook.query` 非空且其 SHA-256 指纹不同于该 `terminalSessionId` 最近一次已录制的 `user.query.submit_requested` 指纹（使用会话级 LRU Map 缓存，上限 256 个会话，避免内存泄漏）。
  - 同一用户提问触发的多轮内部工具推理续跑 `PreInvocation` 不再重复生成 `user.query.submit_requested` / `agent_turn`。

#### 2.3 修复 #3：`codex` `agent.lifecycle.observed` 写入 `thread_id` 而非 `traj_*`

- `[MODIFY] backend/src/app-server/handlers/agent-lifecycle.ts`（[L183-L200](../../backend/src/app-server/handlers/agent-lifecycle.ts#L183-L200)）：
  - 复用 `options.terminalSessionManager`（类型已为完整 `TerminalSessionManager`）解析轨迹 ID：
    ```ts
    const trajectoryId =
      session.trajectoryId?.trim() ||
      (
        await options.terminalSessionManager.ensureSessionTrajectoryId?.(
          session.id,
        )
      )?.trim() ||
      threadId;
    ```
  - 将 L199 `correlationId: threadId` 改为 `correlationId: trajectoryId`，并在 `session.parentTrajectorySpanId` 存在时附带 `parentEventId: session.parentTrajectorySpanId`。

#### 2.4 修复 #4：Digest 4 KiB 截断保底保留 `injectedExperiences` + 路径精简 + `handoff` 时间序修正

- `[MODIFY] backend/src/trajectory/digest.ts`：
  1. `extractEditedFiles`（[L48-L63](../../backend/src/trajectory/digest.ts#L48-L63)）：过滤临时草稿目录（`/.gemini/antigravity-cli/brain/.../scratch/`），对长绝对路径折叠工作区前缀（保留仓库相对路径或最后 4 段，单条上限收紧至 96 字符），释放 digest 字节预算。
  2. `buildTrajectoryDigest`（[L258-L308](../../backend/src/trajectory/digest.ts#L258-L308)）：改为**分层保底截断**——当 `injectedExperiences.length > 0` 时，优先压缩 `reviews`/`subtasks` 摘要至 96 字符并将 `editedFiles` 收到 8 条、`injectedExperiences` 收到最近 3 条（保底保留），再按优先级裁剪其他字段；仅在 `maxBytes < 1024` 或保底压缩后仍超限时才清空 `injectedExperiences`。
- `[MODIFY] backend/src/trajectory/tree-builder.ts`（[L415-L451](../../backend/src/trajectory/tree-builder.ts#L415-L451)）与 `span-mappers.ts`（[L154-L188](../../backend/src/trajectory/span-mappers.ts#L154-L188)）：
  - 计算 `rootStartedAt` 时纳入同轨迹所有关联子终端的合法 `createdAt`；同时对跨窗口复用的 `handoff`/`fork` 子终端 `startedAt` 做下界对齐（不早于 `rootStartedAt`），确保整棵树严格满足 `∀ child: child.startedAt >= root.startedAt`。

#### 2.5 修复 #5：已关闭终端 / 定时任务残留 `browser.*` 归属补全

- `[MODIFY] backend/src/trajectory/browser-attribution.ts` & `backend/src/routes/activity/index.ts`：
  - 新增轻量的 `BrowserGroupAttributionCache`（`Map<browserGroupId, { terminalSessionId, trajectoryId, updatedAtMs }>`，上限 512 条、TTL 24h）：每次 `resolveTerminalSessionForBrowserEvent` 命中活跃会话、或新会话/定时任务绑定 `browserGroupId` 时写入缓存；
  - 当终端或定时任务已结束（`listSessions()` 中已不存在）仍有残留 `browser.*` 导航/关闭事件到达时，回退命中缓存补全 `terminalSessionId` 与 `correlationId`（`traj_*`）；无终端归属的全局浏览器组保持未归属，不误归因。

---

### Phase 3：重建真实 `trajectory-tracing` 评测 + 生产不变量巡检（Reality Audit）

#### 3.1 [MODIFY] `evals/core/live-harness.ts`

在现有 `createLiveTerminal`（`/api/terminal/session`）与 `archiveTerminalTrajectory` 之上扩展：

- 在 `LiveTerminalHandle` 新增只读方法 `trajectory()`、`trajectoryDigest(format?)`、`trajectoryAtif()`（调用 `/api/trajectory/by-terminal/:sessionId` 及子路径）；
- 新增 `runManagedTerminalTrajectoryProbe(params)`：
  1. 通过 `createTempWorktree` + `createLiveTerminal` 在目标 Backend 创建真实托管终端（支持 `provider: "agy" | "codex"`，支持显式注入受控故障选项 `disableHooks?: boolean` 用于负向自证）；
  2. 发送真实多工具提示词并等待终端自然完成（绝不调用任何 `/internal/terminal/agent-hook` 伪造写入）；
  3. 只读拉取 `/api/trajectory/by-terminal/:sessionId`、`/digest`、`/export?format=atif` 并校对 `terminalSessionId` 与真实 `activity` 事实落盘；
  4. 组装并签发不可伪造的 `liveEvidence: EvalLiveEvidence`（含 `harnessOrigin: "core-live-harness"`、`backendBaseUrl`、`terminalSessionId`、`trajectoryId`、`observedFactCount`、`observedProducerInstances`）；
  5. `finally` 中安全关闭托管终端并清理临时 worktree（即便中途启动失败也保证零残留）。

#### 3.2 [MODIFY] `evals/tools/curate.mts` & `[NEW] evals/suites/trajectory-tracing/snapshots/*.json`

- 扩展 `curate.mts` 支持从真实 `~/.runweave/activity/activity.sqlite` + `/api/trajectory` 采集并脱敏导出带完整 `provenance` 元数据的 4 份真实快照：
  1. `agy-real-multi-tool.snapshot.json`（真实 `agy` 多轮工具轨迹）
  2. `codex-real-lifecycle.snapshot.json`（真实 `codex` 生命周期轨迹）
  3. `large-cross-terminal-digest.snapshot.json`（真实大轨迹 4 KiB 截断与经验保底样本）
  4. `browser-attribution-residual.snapshot.json`（真实终端 + 浏览器导航归属样本）

#### 3.3 [MODIFY] `evals/suites/trajectory-tracing/provider.ts`、`cases/live-scenarios.yaml`、`cases/replay-scenarios.yaml`

- **彻底移除** `provider.ts` 中的 `createIsolatedHookHarness`、`postHook`、以及全部冒充 `production_harvest` 的手写 `if (scenario === ...)` 假数据分支。
- **重建 `TT-LIVE-005` 与 `TT-LIVE-006`（真实 `executionKind: live_terminal`）**：
  - `TT-LIVE-005`（覆盖真实 `agy` 托管终端多工具链路）：通过 `live-harness.ts` `runManagedTerminalTrajectoryProbe` 真实启动 `agy` 托管终端 → 关联本次真实运行的 Hook、Activity 与 `/api/trajectory` 输出 → 断言：`liveEvidence` 有效、`observedFactCount > 0`、`tool_exec` 中 `status === "unknown"` 数量为 `0`、单轮用户输入 `agent_turn === 1`、`ATIF` 导出与 `< 4 KiB` digest 有效。
  - `TT-LIVE-006`（覆盖真实 `codex` 托管终端 + 脱敏哨兵红线）：通过 `live-harness.ts` 真实启动 `codex` 托管终端 → 断言 `liveEvidence` 有效、关联事件 `correlation_id` 100% 为 `traj_*`、digest 与 ATIF 零敏感凭据泄漏。
  - `TT-LIVE-001`~`004`（A/B 消融模型对比评测）保留 `executionKind: live_service`。
- **重建 `cases/replay-scenarios.yaml`**：所有 `origin: production_harvest` 用例均通过 `input.snapshotRef` 绑定 `snapshots/*.json` 真实脱敏快照，回放仅验纯转换/归并逻辑（`buildTrajectoryDigest`、`exportTrajectoryAsAtif`、`redactTrajectoryText`、`buildTree` 纯树构建）。

#### 3.4 [NEW] `evals/tools/trajectory-reality-audit.mts` & `[MODIFY] package.json`

- 新增 `"trajectory:audit-live": "pnpm --dir backend exec tsx ../evals/tools/trajectory-reality-audit.mts"`（并按决策 #3 同步暴露为 `rw eval audit-reality` 子命令）。
- 只读扫描本机 `~/.runweave/activity/activity.sqlite`（支持 `--since-minutes` / `--since-hours`，默认 24h）并只读抽检本地 Stable `/api/trajectory` Top 10 轨迹，校验 6 项硬不变量并输出结构化 JSON + 退出码（任意项违背返回非 0）：
  1. `ingest_rejections === 0`；
  2. 各 `actor_agent` 的 `agent.tool.completed` `result_status IS NULL` 比例 `< 5%`；
  3. 各 `actor_agent` 的 `user.query.submit_requested / max(agent.response.observed, 1)` `< 2.5`；
  4. 带 `terminal_session_id` 的事件中，非 `traj_*` `correlation_id` 数量 `=== 0`；
  5. Top 10 轨迹 `orphan_parent === 0` 且无 `child.startedAt < root.startedAt` 时间倒挂；
  6. Top 10 轨迹中凡树含 `experience_inject` span，则默认 4 KiB `digest.injectedExperiences.length >= 1`。

---

### Phase 4：清理遗留验证脚本与测试计划同步

- `[MODIFY] scripts/verify/trajectory/stage1-spine.mts`：删除脱离真实的 `agy` `{ exitCode: 0 }` 手写假想断言，改为基于实采脱敏 `agy` `PostToolUse` + `transcript.jsonl` + `PreInvocation` 真实载荷格式校验。
- `[CHECK / MODIFY] docs/testing/architecture/activity-data-foundation.testplan.yaml`：如缺少对 `agy` `PostToolUse` 状态、`PreInvocation` 去重与 `agent.lifecycle.observed` 轨迹关联的边界用例，同步补充并运行 `pnpm testplan:validate docs/testing/architecture/activity-data-foundation.testplan.yaml`。

---

## 6. 风险点与应对

1. **终端状态机回归风险**：`PreInvocation` 过滤仅作用于 `state-activity.ts` 的活动事件录制层，绝不修改 `TerminalStateService` 的 running/idle 状态转换或 `experienceInjection` 触发条件；必跑 `pnpm terminal:verify-state -- --require-zero-expected-fail`。
2. **`agy` 失败工具误判风险**：Phase 2 动手前先实采真实 `agy` 成功与失败（非零 `run_command`、报错 `read_file`）的原始 Hook stdin 与 `transcript.jsonl` 时序，确认失败事件优先级严格高于 `PostToolUse` 默认 `isError: false`。
3. **CI 门禁与存量套件冲突风险**：Phase 1 内同步审计并修正全部 9 个套件的标签，确保 `pnpm eval:integrity` 在合并前全绿，不破坏现有 `experience-memory`（`seedPatch`）等合法 `live_terminal` 用例。

---

## 7. 验证与验收标准（含基线必红与负向自证）

### 7.1 基线必红验证（证明每项验收能抓出当前 `9052a54f` 缺陷）

1. 在修复前运行 `pnpm eval:integrity` → **必红（exit 2）**，精准报出 `trajectory-tracing/provider.ts` 的 `createIsolatedHookHarness`/`postHook`、无快照 `production_harvest` 及 `code-review-loop`/`skill-routing` 假 `live_terminal`。
2. 在修复前运行 `pnpm trajectory:audit-live` → **必红（exit 1）**，精准报出当前本机 `agy` `result_status NULL = 99.6%`、`submit/response = 7.0`、9 条 `codex` 非 `traj_*`、大轨迹 `injectedExperiences = 0` 与 `handoff` 时间倒挂。

### 7.2 负向防伪自证（直接回应“切断真实采集或预置结果必红”）

1. **切断真实采集必红**：在 `TT-LIVE-005` 注入 `disableHooks: true`（切断受控托管终端的 `agent-bridge` hook 上报）运行 → `observedFactCount === 0` / 无真实 `tool_exec` span → 用例**必红**，无法掩盖断链。
2. **预置/伪造结果必红**：临时在 `trajectory-tracing/provider.ts` 恢复一次 `postHook` 调用或构造不带 `harnessOrigin: "core-live-harness"` 的 trial → `pnpm eval:integrity` 静态拦截（exit 2），且 `stats.ts`/`cli.mts` 运行时标为 `INVALID_SYNTHETIC_RUN` 并以 exit 2 失败。

### 7.3 改动后全绿验收命令

1. `pnpm eval:integrity` → 退出码 `0`（全部 9 个套件通过）。
2. `pnpm quality:no-unit-tests && pnpm lint && pnpm typecheck` → 全部通过。
3. `pnpm terminal:verify-state -- --require-zero-expected-fail` → 0 失败。
4. `pnpm testplan:validate:all` → 全通过。
5. `pnpm --dir backend exec tsx ../scripts/verify/trajectory/stage1-spine.mts` → 全通过。
6. `pnpm eval:run -- --suite trajectory-tracing --mode replay` → 全部基于真实脱敏快照的 `production_harvest` 用例通过。
7. 在隔离 Dev Session（或更新后的本地 Stable）运行 `pnpm eval:run -- --suite trajectory-tracing --mode quick` → `TT-LIVE-005`（真 `agy` 托管终端）与 `TT-LIVE-006`（真 `codex` 托管终端）全绿，报告包含完整 `liveEvidence`。
8. 运行 `pnpm trajectory:audit-live -- --since-minutes 30`（针对新版本产出的真实会话窗口）→ 6 项不变量全绿，退出码 `0`。
