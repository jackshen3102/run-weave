# 终端状态防劣化架构收敛与全真场景评测体系实施计划

> **一句话目标与成功表现**：在严格遵守零单元测试红线的前提下，先落地覆盖全部输入源的脱敏输入/环境观测/决策双层轨迹（按实例数据目录隔离并支持防抖周期落盘）与 TS/Swift 双真源真实轨迹回放安全网，再分步补齐丢失 Hook 补偿与修复现行缺陷、将后端全部写入口收口到唯一协调器 `TerminalStateCoordinator`、通过 WS 事件闭包下发带单调 `revision` 的 Backend 规范 `sessionProjection` 消除跨端漂移并落地 Codex/AGY Multi-Agent 与 Subagent 隔离，最后建成隔离 Dev Session 全真活体多 Agent 评测闭环（`S1–S8`，支持 `Pass^3`、`inconclusive` 识别与 Veto 红线）；最终在**隔离 Dev Session 独立脚本生成的留出集（≥ 10 个未重叠真实会话、≥ 80 次状态迁移，按 Agent 外部物理真值盲标）**与**全真活体场景矩阵**上，达到状态白名单跨端一致率 `cross_surface_consistency_rate = 100%`、外部真值正确率 `ground_truth_correctness_rate = 100%`（可标注检查点、容忍窗口内）、终态卡死率 `stuck_terminal_state_rate = 0%`、跨 Pane/Subagent/Multi-Agent/旧代次污染率 `cross_scope_contamination_rate = 0%` 与包装进程身份丢失率 `identity_loss_rate = 0%`。

- **计划粒度**：L2–L3 混合（`TerminalStateTraceEntry` 输入/环境观测/决策 Schema、状态一致性白名单字段集、`sessionProjection` 闭包与顺序规则、后端唯一协调器类型收窄边界、Codex `agent_running` 丢失 Stop 的权威 rollout 写回补偿、新旧 Backend×Hook Bridge 兼容矩阵、`swiftc -O -parse-as-library` 分阶段真源校验命令、按 Agent 外部物理真值表与容忍窗口、Veto/`inconclusive` 规则为 L3 明确契约；内部 helper 拆分、CLI 输出排版与静态 HTML 报告样式为 L2）。
- **配套测试计划**：[terminal-state-eval-and-parity.testplan.yaml](../testing/terminal/runtime/terminal-state-eval-and-parity.testplan.yaml)

---

## 1. 背景、历史高频回归与本机真实活体摸底基线

终端状态问题反复以“每次都是不同场景、修复时测不出来、上线后换个 Agent 或操作序列就冒出来”的形态复发。经代码全链路审计、近 2 个月 Git 变更排查（`#712`、`#921`、`#1053`、`#1076`、`#1092`、`#1118`、`#1137`、`#1155`、`#1159`）以及对本机真实运行中的 **22 个活跃 Runweave 终端会话**只读摸底，定位出 **5 类结构性根因** 与 **3 类现行在线异常实证**：

### 1.1 本机 22 个真实活体终端只读摸底实证（2026-12-03 基线，仅作诊断与定位，不作最终验收集）

| 现行真实会话 | 实测异常表现                                                                                                                                                                                              | 直接根因定位                                                                                                                                                                                                                                                                                 |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `b1d22c7f`   | `rw terminal list` 显示 `session.activeCommand = "."`，但 `state?explain=1` 显示 `panel.activeCommand = "codex"`、`terminalState = agent_idle:codex`                                                      | Staged Launch 使用 `. '/var/folders/.../launch.sh'` 泄漏进 session 级 `activeCommand`；`backend/src/routes/app/home-overview.ts` 的 `resolveThreadIdentity(session)` 只读 `session.activeCommand`，结果把有效 Codex 会话错判为 `activeAgent = null`，导致 iOS 首页预览与线程状态增强静默丢失 |
| `3d969ef8`   | 2 个运行中 Panel（`main` 为 `shell_idle` / `activeCommand=null`，副 Panel 为 `codex` / `agent_idle`）；聚合后 `terminalState = agent_idle:codex`，但 `session.activeCommand = null`、`thread = none/none` | 多 Pane 聚合只更新了 `terminalState`，但依赖 `session.activeCommand` 的消费路径与依赖 `terminalState` 的消费路径口径相反                                                                                                                                                                     |
| `50290505`   | 同一时刻 `terminalState = agent_idle:codex`、`oscProgramStatus = done(osc)`、`attention = completed (completionRevision=82)`                                                                              | `TerminalState`、`programStatus`（`osc`/`hook` 双源）、`AttentionSlot` 与 `home-overview` `displayStatus` 四轨并行，消费端各自手写优先级合并逻辑，全量接口与 WS 增量极易漂移                                                                                                                 |

### 1.2 历史反复复发的 5 大结构性病根

1. **多套真理源 + 15+ 处散落写入口**：状态分散在 `TerminalStateService` 内存 Map、`session.terminalState`、`panel.terminalState`、`oscProgramStatus`、`AttentionService` 与 `home-overview.ts`（还会直接调用 `readCodexThreadSnapshot` 覆写 `terminalState`）；写入口散落在 `agent-hook-processor.ts`、`starting-panel-reconciler.ts`、`terminal-session-observer.ts`、`terminal-metadata-sync.ts`、`terminal-server.ts`、`agent-preparation.ts`、`routes/terminal/input/index.ts`、`scheduled-tasks/terminal-attachment.ts`、`quick-input-terminal-loop.ts`、`codex-context-sync.ts`、`tmux/output-poller.ts`、`tmux/output-watcher.ts`、`manager/panel-operations.ts`、`manager/session-runtime.ts`、`store/lowdb-panel-store.ts`、`pty-program-status.ts`、`pty-host-runtime.ts` 和 `applyUserInterruptTerminalStateFallback`。每处各自决定是否同步 session/panel、是否发 `terminal_state_changed` 和 `terminal_panel_updated`，极易漏推（例如 `#1137` 曾硬编码仅 `codex` 触发 `onPanelProgramStatusChanged`，导致 AGY/Claude/Pi 全部漏推）。
2. **三端各自实现增量补丁与展示推导**：后端全量 API（`payloads.ts`、`terminal-state-projection.ts`、`home-overview.ts`、`attention-service.ts`）、Web 增量补丁（`frontend/src/components/terminal/workspace/events.ts` + `session-tab.tsx` + `cleanup-safety.ts` + `cross-project-groups.ts`）、iOS 增量补丁（`packages/app-ios/Sources/RunweaveIOS/State/HomeOverviewEventPatcher.swift`，且 iOS `HomeOverview` DTO 仅含 session 级字段、不含 `panels`）各自维护一套映射表；改任何一条规则都会导致全量拉取与 WS 增量推送、Web 与 iOS 之间出现分叉。
3. **多 Agent 协议异构叠加原生 Multi-Agent / Subagent 复杂交叉**：`codex`、`agy`、`claude`、`pi`、`trae/traex/traecli` 与普通 `shell` 并存，再叠加 Runweave 同 Worktree 跨终端委派（`#1161` `terminal-subtask`）、`tmux` 多分屏、Node 包装进程、Staged Launch 与冷/热恢复，存在 4 类高危 Multi-Agent / Subagent 现状盲区：
   - **Codex 原生同进程 Subagent / Multi-Agent 缺隔离**：现有 `runweave-hook-bridge.cjs` 仅过滤 `SubagentStop` 事件名与嵌套 `codex` 祖先进程（`isNestedCodexProcess`），对非受管 Codex 同一进程内 spawn 的子 Agent thread 下发的 `SessionStart` / `UserPromptSubmit` / `Stop` 无父子层级过滤，极易劫持主 Panel `threadId` 或提前把父终端打成 `agent_idle` 并误发完成通知；
   - **Codex OSC 7501 子记录孤儿残留**：`program-status.ts` 优先展示任意 `blocked` / `working` 的子 `id` 记录，若子 Agent 异常退出漏发 `clear`，主轮次已结束仍会让终端永久卡在 `working` / `blocked`；
   - **AGY `fullyIdle: false` 等待、Swarm Worker 与首条 Hook 竞态**：AGY 父会话等待异步 Subagent 时发 `Stop(fullyIdle: false)` 保持 `agent_running`，若子 Agent 异常中止未触发后续 `Stop(fullyIdle: true)` 则易卡死；且现有 `isAgySubagentConversation` 与 `agy-conversation-hierarchy.ts` 对 Swarm worker、多层嵌套（`depth >= 2`）、`messages/` 超过 50 条目录或 `subagents/` 刚落盘与 `conversation_summaries.db` 尚未提交的首条 Hook 竞态存在漏判劫持风险；
   - **Runweave 同 Worktree 跨终端委派父子状态联动**：父终端与委派子终端共享同一 Worktree 并自动回传结果（`[runweave-task-result:...]`），需严格隔离各自 `terminalSessionId`、状态、completion 与 `doneAt`，防止子终端完成或 idle-recycle 退出干扰父终端状态。
4. **缺少输入、环境观测与决策完整过程轨迹**：现有 `GET /api/terminal/session/:id/state?explain=1` 仅展示单点快照，既不记录驱动状态变化的全部脱敏原始输入及当时环境观测事实，也没有按实例隔离的周期/退出快照留存；一旦线上出现状态错误或重启，现场即消失。
5. **缺少“先建真实轨迹安全网、再分步重构、最后全真活体验证”的防劣化闭环**：参考仓库两大真实评测标杆——[终端文件链接真实 TUI 语料与 TS/Swift 双真源校验](./2026-12-02-terminal-file-link-tui-resilience.md) 与 [Runweave Agent Harness 全真评测体系](../../evals/README.md)——终端状态必须先搭好基于完整原始输入与录制环境观测端口的回放安全网，再分步收敛重构与活体验证。

---

## 2. 目标与非目标

### 目标

1. **先建完整可观测与回归安全网，再分步防劣化重构**：
   - **Phase 1（全入口旁路观测 + 抓包取证 + 只读诊断工具）**：在全部 4 类输入源旁路接入只读 `TerminalStateTraceRecorder`（记录脱敏 `input` + 决策时 `env` 环境观测 + `decision`），按实例数据目录防抖周期/退出原子落盘；交付只读实时诊断与冻结工具 `capture-state-badcase.mts`，并完成 Codex/AGY 原生 Multi-Agent 实测抓包；
   - **Phase 2（先建 Layer 2 双层真源回放安全网）**：在动手重构前先交付 TS/Backend/Web 与 Swift 真源回放器（通过录制/回放环境观测端口注入真实录制环境事实，零业务 Mock），锁定首批 ≥ 40 条真实双层轨迹语料（已知缺陷显式标 `expectedFail: true`，其预期值记录正确行为，现行回放失败即证明安全网可稳定捕获 Bug）；
   - **Phase 3（4 个独立小 PR 渐进式防劣化收敛，每步跑 Layer 2 回放）**：
     - **PR 3a**：先将“非受管 Codex 丢失 Stop 后的权威 rollout 终态补偿”补齐到后端写路径（避免撤掉首页覆盖后产生退化），再修 3 个现行已实锤缺陷（Staged Launch `.` 泄漏、多 Pane `session.activeCommand` 错判、`home-overview.ts` 旁路覆写与裸读）；
     - **PR 3b**：建立后端唯一写入口协调器 `TerminalStateCoordinator`（PR 内分 commit 逐类迁移全部 15+ 写入口，最后 commit 通过 TypeScript `TerminalStateMutationPort` 类型收窄与 `import-graph.mjs` 彻底封闭绕过写入）；
     - **PR 3c**：采用 **Backend 单一投影源下发** 方案——在全部可改变投影的 WS 事件 payload 中新增带单调 `revision` 的可选 `sessionProjection` 字段（严格满足闭包规则与顺序规则，向后兼容旧客户端），Web 与 iOS 收到后直接替换状态字段，仅在对接旧 Backend 时保留极简 session 级兼容回退；
     - **PR 3d**：基于 Phase 1 抓包结果，**以 Backend 为权威边界**落地 Codex/AGY Multi-Agent、Subagent、Swarm、OSC 7501 孤儿子记录回收与同 Worktree 跨终端委派隔离；Hook Bridge 侧仅作前置剪枝优化（改 `packages/agent-bridge/hooks/` 源头，跑 `pnpm agents:build` 同步 4 份 + `pnpm toolkit:verify-hooks` 行为校验），并守住新旧 Backend×Bridge 四组合兼容矩阵；
   - **Phase 4（Layer 3 全真活体多 Agent 评测 + 独立外部物理真值留出验收）**：PR 4a 先交付核心必选活体矩阵（`S1, S2, S4, S7`）与隔离 Dev Session 独立留出集生成器；PR 4b 扩展故障恢复矩阵（`S3, S5a, S5b, S5c, S8`）、双端 UI 验收（`S6`）与架构文档固化。

### 非目标（明确不做）

- **严禁新增单元测试框架或任何 `*.test.*` / `*.spec.*` 文件**：严守 `AGENTS.md` 与 `docs/testing/layers.md`，禁止用手工 mock 单元测试替代真实轨迹回放与全真活体评测。
- **不引入 LLM Judge 评判终端状态**：全部判定基于客观运行时事实与外部物理真值确定性断言。
- **不在 iOS `HomeOverview` 中强行塞入 `panels` 列表 DTO**：通过 Backend WS 下发可选 `sessionProjection` 解决跨端一致，不把 Panel 聚合逻辑复制到 Swift。
- **不把 `--audit-live` 的启发式时间阈值（A4/A5）当 Stable 发版硬门禁**：`--audit-live` 定位为只读诊断工具；破坏性活体评测严禁在 Stable 运行，一律在隔离 Dev Session 执行。
- **不通过解析终端 scrollback / tail 文本猜测 Agent 运行或等待状态**，也不采用独立 Codex app-server RPC 的 `idle` 返回值强推 `agent_running -> agent_idle`（严守 `docs/architecture/terminal-state.md` 原生 rollout `task_complete` / `turn_aborted` 证据合同）。

---

## 3. 架构边界、核心合同与防劣化不变量

### 3.1 Backend 单一投影源下发 + 闭包与顺序规则

1. **后端与 Web 共用纯投影合同（`packages/shared/src/terminal/runtime/state-projection.ts`）**：
   - 在 `packages/shared/package.json#exports` 新增 `"./terminal/state-projection": "./src/terminal/runtime/state-projection.ts"`；
   - 规范 Session 级投影结构：
     ```ts
     export interface TerminalSessionStateProjection {
       revision: number; // 会话级单调递增版本号（每次有效投影变化 +1）
       status: "running" | "exited";
       terminalState: TerminalState;
       programStatus?: TerminalProgramStatus;
       displayStatus:
         | "exited"
         | "running"
         | "agent-starting"
         | "agent-idle"
         | "idle";
       displayStatusLabel:
         | "Exited"
         | "Agent Running"
         | "Agent Starting"
         | "Agent Idle"
         | "Idle";
     }
     ```
   - 导出 5 个纯函数：
     1. `aggregatePanelTerminalState(panels)`：仅统计 `status === "running"` 的 Panel；有效 agent 为 `panel.terminalState?.agent ?? resolveAgentForCommand(panel.activeCommand)`；按 `agent_running > agent_starting > agent_idle > shell_idle` 折叠；**同优先级有意从旧实现“取数组首项 `agentPanels[0]`”变更为 `focused === true` 优先、再按 `panelId` 字典序稳定打破平局**（详见 §7.1 有意行为变更说明）；
     2. `deriveHookProgramStatus(terminalState, observedAt?)`：`shell_idle -> undefined`、`agent_starting -> starting`、`agent_running -> working`、`agent_idle -> idle`（`source: "hook"`）；
     3. `resolveEffectiveSessionProjection(sessionStatus, panels, sessionOscProgramStatus, terminalState, revision)`；
     4. `resolveSessionWorkingAndBlocked(sessionStatus, terminalState, programStatus, attentionSlot)`：统一 Web `session-tab.tsx`、`session-tab-state-card.tsx`、`cleanup-safety.ts`、`cross-project-groups.ts`、`workspace-items.ts` 的展示判定；
     5. `applyWebSessionEventPatch(session, workspace, event)`：优先消费带更新 `revision` 的 `event.payload.sessionProjection`，缺失（旧 Backend）时按 session 级回退规则更新。
2. **WS `sessionProjection` 两条硬规则（闭包规则 + 顺序规则）**：
   - **闭包规则（Closure Invariant）**：凡是导致 `TerminalSessionStateProjection` 发生任何变化的操作——包括 Hook 状态变化、Panel 创建/更新/删除、OSC 7501 变化、**`terminal_session_metadata_changed`（`activeCommand` 变更）** 以及 **会话退出（`status` 变为 `exited`）**——Coordinator 必须保证有一条携带最新 `sessionProjection` 的 WS 事件发出。具体落地：为 `TerminalStateChangedEventPayload`、`TerminalPanelCreatedEventPayload`、`TerminalPanelUpdatedEventPayload`、`TerminalPanelDeletedEventPayload` 以及 `TerminalSessionMetadataChangedEventPayload` 统一新增可选字段 `sessionProjection?: TerminalSessionStateProjection`，并在会话退出时由 Coordinator 发射带 `status: "exited"` `sessionProjection` 的 `terminal_state_changed`（reason: `"exit"`）。
   - **顺序规则（Monotonic Ordering Invariant）**：客户端（Web 与 iOS）在本地会话状态上维护 `projectionRevision: number`（同一 `streamId` 内生效；Backend 重启导致 `streamId` 变化时随全量刷新重置）。收到携带 `sessionProjection` 的事件时，**仅当 `incoming.revision > currentProjectionRevision` 时才应用**，严格丢弃断线 catchup 批次或乱序到达的旧 `sessionProjection`，杜绝旧投影覆盖新状态。
3. **iOS 极简消费与兼容回退（`TerminalEvent.swift` + `TerminalStateProjection.swift` + `HomeOverviewEventPatcher.swift`）**：
   - `TerminalEvent.swift` 新增可选解码 `sessionProjection: TerminalSessionStateProjection?`；
   - PR 3c 新建零 UI 依赖的 `packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalStateProjection.swift`：
     - 新协议路径：校对顺序规则后直接原子替换 `HomeTerminal` 的 `status`、`terminalState`、`programStatus`、`displayStatus`、`displayStatusLabel`（同时支持 `terminal_state_changed`、`terminal_panel_created/updated/deleted`、`terminal_session_metadata_changed`，无需在 `HomeOverview` 引入 `panels` 数组）；
     - 旧 Backend 兼容回退路径：仅含 `deriveHookProgramStatus`、`deriveDisplayStatus` 与 session 级 `applyLegacySessionStateChange` 3 个轻量函数。

### 3.2 状态一致性比对白名单字段集 `STATE_PARITY_FIELDS`

| 作用域                                               | 必比白名单字段（`STATE_PARITY_FIELDS`）                                                                                                                                                                                                 | 显式排除字段（不做逐字段等价断言）                                                                    |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **Session 状态主视图**（Backend 4 接口 / Web / iOS） | `status`、`terminalState.state`、`terminalState.agent`、`programStatus?.state`、`programStatus?.source`、`programStatus?.kind`、`displayStatus`、`displayStatusLabel`、`doneAt`、`completionRevision`、`acknowledgedCompletionRevision` | `preview`、`title`、`subtitle`、`conversationRevision`、`programStatus?.observedAt`、`lastActivityAt` |
| **单 Panel 会话元数据**                              | 当运行中 Panel 数量 `=== 1` 时追加比对 `session.activeCommand === panel.activeCommand`（basename 归一化后）                                                                                                                             | 多 Panel 时不要求 `session.activeCommand` 等于单一某个 Panel 命令                                     |

### 3.3 后端唯一状态协调器 `TerminalStateCoordinator`、真实补偿机制与 8 条硬不变量

新建 `backend/src/terminal/state/terminal-state-coordinator.ts`，收口全部 **15+ 处状态写入口**（`agent-hook-processor.ts`、`starting-panel-reconciler.ts`、`terminal-session-observer.ts`、`terminal-metadata-sync.ts`、`terminal-server.ts`、`agent-preparation.ts`、`routes/terminal/input/index.ts`、`scheduled-tasks/terminal-attachment.ts`、`quick-input-terminal-loop.ts`、`codex-context-sync.ts`、`tmux/output-poller.ts`、`tmux/output-watcher.ts`、`manager/panel-operations.ts`、`manager/session-runtime.ts`、`store/lowdb-panel-store.ts`、`pty-program-status.ts`、`pty-host-runtime.ts`、`applyUserInterruptTerminalStateFallback`）。

- **防绕过静态收窄机制**：经核实 `scripts/architecture/check.mjs` 基于 `import-graph.mjs` 做模块依赖图校验，因此采用 **TypeScript 编译期类型收窄**（把底层 `updatePanelTerminalState` / `setPanelProgramStatus` / `setSessionProgramStatus` / `setShellActiveCommand` 收窄为受限内部端口 `TerminalStateMutationPort`，由 `bootstrap/runtime-services.ts` 唯一注入 `TerminalStateCoordinator`）+ `scripts/architecture/import-graph.mjs` 禁止非 `bootstrap/` 与 `terminal/state/` 模块导入 `TerminalStateMutationPort`。

**8 条硬不变量**：

1. **不变量 I1（退出最高优先级）**：`session.status === "exited"` 时拒绝一切延迟状态写入，投影恒定为 `shell_idle` + `programStatus = undefined` + `displayStatus = "exited"`。
2. **不变量 I2（包装命令与 Staged Launch 身份免疫）**：统一在 `backend/src/terminal/tmux/node-wrapped-command.ts` 扩展识别 `node` 包装与 Staged Launch `.` / `source` / `env` 包装，绝不覆写已绑定的受支持 Agent `activeCommand`（根治现行 `b1d22c7f`）。
3. **不变量 I3（单 Panel ↔ Session 强一致同步）**：Panel 状态/命令/OSC 变更时，协调器原子重算 `resolveEffectiveSessionProjection` 并同步 `TerminalStateService` 与 `session.terminalState`；仅 1 个 running Panel 时强制对齐 `session.activeCommand = panel.activeCommand`；多 Panel 时消费方一律读取有效投影，禁止裸读 `session.activeCommand` 猜 Agent（根治 `3d969ef8`）。
4. **不变量 I4（事件闭包双发 + 单调 `sessionProjection`，无 Agent 偏袒）**：所有受支持 Agent 与普通 shell 一视同仁，按闭包规则与顺序规则下发 `sessionProjection`，彻底杜绝 `#1137` 类漏推。
5. **不变量 I5（先补后端权威 rollout 补偿，再移除 `home-overview.ts` 旁路覆写）**：
   - **真实补偿链路梳理**：当前仓库中，原生 rollout 增量监听位于 **`app-server/src/codex/lifecycle-monitor.ts`（`CodexLifecycleMonitor`）** 与 **`app-server/src/state/reconciler.ts`（`AgentThreadStatusReconciler`，30s 周期兜底）**，由 **`backend/src/app-server/handlers/agent-lifecycle.ts`** 消费 `rollout:task_complete` / `rollout:turn_aborted` 写回状态；而 **`backend/src/app-server/starting-panel-reconciler.ts`** 当前仅处理 `agent_starting`（第 173 行 guard），不处理 `agent_running`；
   - **避免 PR 3a 造成可见回退**：在移除 `home-overview.ts` 的 `readCodexThreadSnapshot` 覆写之前（PR 3a 内先做），扩展 Backend 周期对账器（复用 `starting-panel-reconciler.ts` 同一调度循环，或在同目录新增 `CodexRunningRolloutReconciler`）：针对停留超过 15s 的 `agent_running` Codex 面板，当 App Server 未推送 `agent.lifecycle`（例如 App Server 未跟踪该非受管 thread 或断连）时，直接读取该 thread 的原生 Codex rollout 文件（严守 `docs/architecture/terminal-state.md` 合同：仅接受同一 thread 不早于本轮开始的 `task_complete` / `turn_aborted`，**不拿独立 RPC 的 `idle` 猜测**），一旦确认终态即通过后端写路径写回 `agent_idle` 并广播全端！补齐该兜底后再移除 `home-overview.ts` 的旁路覆写与裸读 `session.activeCommand`，确保所有端一致且零可见退化（收敛 SLA：App Server 在线且已跟踪时经增量监听典型 ≤ 5s、周期兜底 ≤ 35s；App Server 未跟踪时经 Backend 本地 rollout 对账 ≤ 35s）。
6. **不变量 I6（Multi-Agent / Subagent / 范围与代次强隔离，Backend 为权威边界）**：
   - 多 Pane 唯一解析、`operationId` 代次校验（含 `backend/src/terminal/runtime/tmux-cold-recovery.ts` 保留 `operationId`）、Claude 进程代次隔离与受管 Codex 旁聊隔离；
   - Codex 原生同进程 Subagent 隔离（先于 Phase 1 实测抓包取证，再于 PR 3d 在 Backend 权威过滤 + Hook Bridge 前置剪枝）；
   - AGY Subagent / Swarm Worker / 多层嵌套（`depth >= 2`）/ 首条 Hook 竞态隔离（补强 `backend/src/terminal/runtime/agy-conversation-hierarchy.ts` 移除 50 条截断并增主会话反向核验），明确 `Stop(fullyIdle: false)` 保持 `agent_running` 并在 `trace` 记录 `agy_waiting_subagents`；
   - Runweave 同 Worktree 跨终端委派（`#1161`）父子终端状态与 completion 完全独立隔离。
7. **不变量 I7（OSC 7501 父子记录与 Hook 交接有序）**：新 `UserPromptSubmit` 清除旧终态 `oscProgramStatus`；退出或切出 Codex 清空全部 `programStatusRecords`；父轮次经 `codexNativeTurn` 终结或用户 Ctrl+C/ESC 中断时统一清理孤儿子 Agent OSC 记录（`id !== ""`）。
8. **不变量 I8（全入口输入 + 环境观测 + 决策三元组脱敏轨迹与按实例隔离落盘）**：
   - **全入口覆盖（Phase 1 即完整接入）**：Phase 1 在全部 4 类输入源旁路接入只读 `traceRecorder.record(...)`（不改变现有判定逻辑）：
     - `agent_hook`：`backend/src/terminal/application/agent-hook-processor.ts`
     - `metadata_sync`：`backend/src/ws/terminal-metadata-sync.ts`、`backend/src/terminal/application/panel-metadata.ts`、`backend/src/bootstrap/terminal-session-observer.ts`
     - `osc_program_status`：`backend/src/terminal/tmux/output-poller.ts`、`backend/src/terminal/tmux/output-watcher.ts`、`backend/src/terminal/runtime/pty-program-status.ts`、`backend/src/terminal/runtime/pty-host-runtime.ts`
     - `lifecycle_control`：`backend/src/app-server/starting-panel-reconciler.ts`、`backend/src/app-server/handlers/agent-lifecycle.ts`、`backend/src/terminal/application/agent-preparation.ts`、`backend/src/terminal/state/terminal-state-service.ts`、`backend/src/terminal/manager/session-runtime.ts`、`backend/src/terminal/runtime/tmux-cold-recovery.ts`
   - **按实例数据目录隔离 + 防抖周期落盘**：快照文件固定写入与当前实例 `terminal-session-store.json` 同目录的 **`path.join(path.dirname(terminalSessionStoreFile), "terminal-state-trace-snapshot.json")`**（`0600`、总上限 2 MiB），彻底隔离 Stable 与各个 Dev Session；除优雅退出（`SIGTERM`/`SIGINT`）和 `--capture` 外，增加 **30 秒防抖周期原子落盘**（仅在 trace `seq` 变化时落盘，避免空闲写放大，同时抗 `kill -9` / 异常崩溃）；
   - **输入 + 环境观测 + 决策三元组 Schema（支撑离线精确回放）**：

     ```ts
     export interface TerminalStateTraceEnvSnapshot {
       nowMs: number; // 决策发生时的真实时钟，用于精确重放 30s grace 与过期判定
       agyHierarchy?: {
         isSubagent: boolean;
         depth: number;
         rootIdHash: string | null;
         source: "db" | "fs" | "reverse_panel" | "none";
       };
       codexRolloutMeta?: {
         isSubagent: boolean;
         parentThreadIdHash?: string | null;
         nativeTurnPhase?: "start" | "end";
         turnIdHash?: string | null;
       };
       paneLookup?: {
         resolvedPanelId: string | null;
         runningPanelCount: number;
       };
       processGenerationValid?: boolean;
     }

     export type TerminalStateTraceInput =
       | {
           kind: "agent_hook";
           agent: TerminalAgentKind;
           hookEvent: string;
           panelId: string | null;
           tmuxPaneId: string | null;
           operationId: string | null;
           commandName: string | null;
           threadIdHash: string | null;
           subagentHint?: {
             isSubagent: boolean;
             parentThreadIdHash?: string | null;
           };
           agyMeta?: {
             instanceId: string;
             startedAt: number;
             observedAt: number;
             event: string;
             terminationReason?: string;
             fullyIdle?: boolean;
           };
           claudeMeta?: {
             instanceId: string;
             startedAt: number;
             observedAt: number;
             event: string;
             notificationType?: string;
           };
           piMeta?: {
             instanceId: string;
             sequence: number;
             event: string;
             outcome?: string;
           };
         }
       | {
           kind: "metadata_sync";
           panelId: string | null;
           activeCommandName: string | null;
           activeCommandSource:
             | "runweave_command"
             | "pane_current_command"
             | null;
           paneCommandName: string | null;
           agentPrepareCommandName: string | null;
           agentPreparePending: boolean;
         }
       | {
           kind: "osc_program_status";
           panelId: string | null;
           report: ProgramStatusReport;
         }
       | {
           kind: "lifecycle_control";
           action:
             | "starting_reconcile"
             | "rollout_compensation"
             | "user_interrupt"
             | "agent_prepare_start"
             | "agent_prepare_fail"
             | "tmux_cold_recovery"
             | "session_exit"
             | "panel_created"
             | "panel_exited";
           panelId: string | null;
           agent?: TerminalAgentKind | null;
           targetState?: TerminalStateValue;
         };

     export interface TerminalStateTraceEntry {
       seq: number;
       at: string;
       input: TerminalStateTraceInput;
       env: TerminalStateTraceEnvSnapshot; // 真实决策发生时观测到的环境事实，供回放端口原样注入
       outcome: "applied" | "noop" | "ignored";
       ignoreReason?: string | null;
       reasonDetail?:
         | "subagent_filtered"
         | "agy_waiting_subagents"
         | "osc_child_cleared"
         | null;
       previousProjection: TerminalSessionStateProjection;
       nextProjection: TerminalSessionStateProjection;
       emittedEventKinds: Array<
         | "terminal_state_changed"
         | "terminal_panel_updated"
         | "terminal_session_metadata_changed"
       >;
     }
     ```

   - 脱敏白名单覆盖清洗：`cwd`（`<WORKTREE_ROOT>`/`<HOME>` 占位）、`alias`（`session-N`）、`preview`/`title`/`subtitle`（清空或占位）、命令参数全文、环境变量、Hook Token 与用户/助手正文。

### 3.4 Hook Bridge 单一源头同步与新旧 4 组合兼容矩阵（PR 3d 必守）

- 4 份完全一致的 Hook Bridge 以 **`packages/agent-bridge/hooks/`** 为唯一源头，修改后必须执行 **`pnpm agents:build`**（`scripts/agents/build.mjs`）同步至 `plugins/toolkit/hooks/`、`electron/resources/hooks/` 与 `electron/resources/hooks/pi/bridge/`，再运行 **`pnpm toolkit:verify-hooks`** 做行为 fixture 校验。
- 4 种新旧组合兼容保证：

| 组合                                     | 行为保证                                                                                      |
| ---------------------------------------- | --------------------------------------------------------------------------------------------- |
| **新 Backend + 新 Bridge**               | Bridge 前置剪枝明确的子 Agent 事件减少噪声；Backend 兜底核验全部 Subagent/Swarm/竞态规则      |
| **新 Backend + 旧 Bridge**（升级常见态） | 旧 Bridge 仍上报子 Agent 事件，但 **Backend 作为权威边界** 识别并拦截子 Agent 污染与线程劫持  |
| **旧 Backend + 新 Bridge**（回滚态）     | 新 Bridge 发送完全向后兼容的标准 Hook 字段，且提前过滤明确 Subagent 事件，旧 Backend 正常工作 |
| **旧 Backend + 旧 Bridge**               | 保持既有基线行为                                                                              |

---

## 4. 三层真实场景评测与防劣化体系设计（零单元测试）

严格遵循 `docs/testing/layers.md`，全部校验脚本置于 `scripts/verify/terminal/` 与 `packages/app-ios/scripts/`，不引入单元测试框架。

### 4.1 Layer 1：只读诊断体检、外部物理真值采集与一键冻结（`capture-state-badcase.mts`）

根 `package.json` 注册 `terminal:audit-state` 与 `terminal:capture-state`：

1. **`--audit-live [--target stable|<url>] [--strict-structural] [--json]`（定位为只读诊断工具）**：
   - 不把时间启发式项（A4/A5）当 Stable 发版硬门禁；仅在干净隔离 Dev Session 上以 `--strict-structural` 检查结构不变量（A1/A2/A3/A6/A7/A9）0 违例；
   - 非本机 URL 自动跳过本机 `tmux list-panes` 交叉核对，并显式标 `localTmuxCheck: "skipped_remote"`；
   - 覆盖 **A1–A9**：结构项 `A1_SESSION_PANEL_COMMAND_DRIFT`、`A2_FOUR_API_STATE_DRIFT`（按 `STATE_PARITY_FIELDS`）、`A3_EXITED_SESSION_NON_IDLE`、`A6_STALE_OSC_AFTER_EXIT_OR_SWITCH`、`A7_ORPHAN_PENDING_PROMPT`、`A9_SUBAGENT_HIJACK_OR_ORPHAN_WAIT`；启发式预警项 `A4_STUCK_STARTING_EXPIRED`（> 90s）、`A5_PROCESS_VS_STATE_CONFLICT`（> 30s）、`A8_REPEATED_HOOK_IGNORED_STORM`（连续 ≥ 5 次拒收）。
2. **`--capture <terminalSessionId>`**：冻结脱敏后的 `trace`（含 `inputs[]` + `env`）、4 接口快照、`wsEvents[]` 与当时外部物理真值（`0600`，完整清洗 `cwd`/`alias`/`preview`/`title`/`subtitle`）。

### 4.2 Layer 2：录制/回放端口驱动的双层真源回放门禁（先于重构落地）

1. **双层统一语料 Schema（`scripts/verify/terminal/fixtures/terminal-state/corpus.json`）**：
   - 至少 **40 条**覆盖 **C1–C9** 的真实录制与历史故障轨迹，每条包含：
     - **`backendReplay`**：初始 Session/Panels 夹具 + 录制的 `(input, env)` 序列 + 预期 `expectedProjections`（正确行为，若现行代码尚未修复则在 Phase 2 显式标 `expectedFail: true`；**只有当现行代码确实未达预期时该 `expectedFail` 才算通过基线检查，以此证明安全网能抓出真实 Bug**；PR 3a–3d 完成后全部清零）；
     - **`clientReplay`**：初始 Web/iOS 状态快照 + 录制的 `wsEvents[]`（同时覆盖带 `sessionProjection` 的新协议、乱序旧 `revision` 丢弃、以及不带 `sessionProjection` 的旧 Backend 兼容回退）+ 逐帧 `STATE_PARITY_FIELDS` 预期。
2. **录制 / 回放环境观测端口（Recorded Environment Observation Port，明确区别于业务 Mock）**：
   - 离线回放时当时文件系统（`.system_generated/subagents/*.json`、`conversation_summaries.db`、Codex rollout）、tmux pane 解析与真实时钟 `Date.now()` 已不存在；
   - 后端决策入口接收可选只读观测端口 `TerminalStateObservationPort`（生产环境默认直读真实文件系统/DB/时钟；回放器向该端口注入录制阶段由 `trace.env` 捕获的真实观测值）。**这是回放真实环境观测事实，绝不替换或 mock 任何状态机/Hook/聚合业务代码**，从而让 C6（过期 grace / 恢复）与 C9（AGY 首条 Hook 竞态 / 多层嵌套 / Codex 子线程）100% 在离线精确复现。
3. **TS/Backend/Web 真源回放器**：`scripts/verify/terminal/verify-state-corpus.mts`（`pnpm terminal:verify-state`），直接加载仓库真实 Backend 决策函数与 Web patch 纯函数，同时报告 `backend_correctness_rate` 与 `web_consistency_rate`。
4. **iOS Swift 真源编译回放器（`packages/app-ios/scripts/verify-state-corpus.swift`，分阶段精确命令）**：
   - **Phase 2 基线阶段**（`TerminalStateProjection.swift` 尚未创建，直接编译现行 Swift 真源校验旧协议与现状基线）：
     ```bash
     swiftc -O -parse-as-library \
       packages/app-ios/Sources/RunweaveIOS/Contracts/Home.swift \
       packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalEvent.swift \
       packages/app-ios/Sources/RunweaveIOS/Contracts/Attention.swift \
       packages/app-ios/Sources/RunweaveIOS/State/HomeOverviewEventPatcher.swift \
       packages/app-ios/scripts/verify-state-corpus.swift \
       -o /tmp/runweave-verify-state-swift \
       && /tmp/runweave-verify-state-swift --mode legacy-baseline scripts/verify/terminal/fixtures/terminal-state/corpus.json
     ```
   - **PR 3c 之后全量阶段**（纳入新建的 `TerminalStateProjection.swift`，双路径校验新协议 `sessionProjection` + 旧 Backend 兼容回退 + 顺序规则）：
     ```bash
     swiftc -O -parse-as-library \
       packages/app-ios/Sources/RunweaveIOS/Contracts/Home.swift \
       packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalEvent.swift \
       packages/app-ios/Sources/RunweaveIOS/Contracts/Attention.swift \
       packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalStateProjection.swift \
       packages/app-ios/Sources/RunweaveIOS/State/HomeOverviewEventPatcher.swift \
       packages/app-ios/scripts/verify-state-corpus.swift \
       -o /tmp/runweave-verify-state-swift \
       && /tmp/runweave-verify-state-swift --mode all scripts/verify/terminal/fixtures/terminal-state/corpus.json
     ```

### 4.3 按 Agent 外部物理真值表、容忍窗口与独立 Dev Session 留出集生成

解决“被动采样 Stable 60 秒凑不够 ≥ 80 次迁移/Multi-Agent、且与 PR 3d 未上线 Stable 时序冲突”及“外部真值如何区分 `idle` 与 `running`”问题：

1. **留出集生成方式（消除发版时序冲突与样本不足）**：
   - 新建独立生成脚本 `scripts/verify/terminal/generate-state-holdout.mts`（与 `corpus.json` 场景源和提示词完全不重叠），在**运行待验收分支新代码的隔离 Dev Session** 中驱动真实 Shell / Codex / AGY / 多 Pane / Multi-Agent 独立脚本，稳定产出 **≥ 10 个未重叠真实会话、≥ 80 次状态迁移**，同步导出 `<dir>/holdout-corpus.json` 与纯外部证据包 `<dir>/holdout-external-facts.json`。
2. **按 Agent 的独立外部物理真值来源（禁止偷看 Runweave 输出）**：

| Agent / 场景                | 独立外部物理真值来源                                                                                                                                                            | 无法取得可靠证据时的处理                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| **普通 Shell / 退出**       | `tmux list-panes`（`pane_dead`、`pane_pid`）+ `ps` 前台进程树确认无受支持 Agent 进程                                                                                            | 进程快照失败标 `unlabelable`                              |
| **Codex（含 Multi-Agent）** | 进程树确认 `codex` 存活 + 原生 `~/.codex/sessions/.../*.jsonl` rollout 的 `task_started` / `task_complete` / `turn_aborted` 与 `session_meta` 父子来源 + 脚本提交/Ctrl+C 时间戳 | rollout 文件不可读或未落盘标 `unlabelable`                |
| **AGY（含 Subagent）**      | 进程树确认 `agy` 存活 + AGY 原生 `conversation_summaries.db` / 会话 logs & `.system_generated/subagents/` 落盘记录 + 脚本提交/Ctrl+C 时间戳                                     | 缺失原生记录标 `unlabelable`                              |
| **Claude**                  | 进程树确认主 `claude` 存活 + 原生 `<sessionId>.jsonl` transcript 轮次记录                                                                                                       | 缺失或处于官方 60s `idle_prompt` 延迟窗内标 `unlabelable` |
| **Pi / Trae**               | 对应原生会话记录 + 脚本提交时间戳                                                                                                                                               | 缺失原生记录标 `unlabelable`                              |

- 凡标记 `unlabelable` 的检查点**剔除出正确率分母并单列占比**，严禁标注者回头看被测系统输出凑数。

3. **状态迁移比对容忍时间窗**：
   - 常规 Hook / OSC / Metadata / 退出迁移：**≤ 3s**（吸收进程调度与 WS 传输延迟）；
   - 丢失 Hook 补偿（`AgentThreadStatusReconciler` 30s 周期或 Backend rollout 对账）：**≤ 35s**；
   - Claude 原生 `Notification/idle_prompt`：遵循 Claude 官方文档约 60s 窗口（不将窗口内尚未 idle 判错）。

### 4.4 Layer 3：全真活体多 Agent 场景评测 Harness（`eval-state-live.mts`）

新建 `scripts/verify/terminal/eval-state-live.mts` + `scripts/verify/terminal/eval-state-scenarios.mts`，根 `package.json` 注册 `terminal:eval-state-live`：

- **强制隔离目标**：指向 `$toolkit:runweave-dev-session` 启动的隔离 Dev Session；检测为 Stable 端口且未传 `--allow-non-destructive-only` 时以退出码 `2` 拒绝。
- **`inconclusive` 显式判定（S7/S8）**：在评估父终端隔离前，先核验外部物理证据确认本轮真实拉起了 ≥ 1 个子 Agent；若模型未按提示拉起子 Agent，该 trial 记为 **`inconclusive`**（不计 pass/fail，自动重试最多 1 次；连续 2 次 `inconclusive` 告警提示词退化）。
- **S5c 隔离一次性故障注入点**：仅当 `RUNWEAVE_DEV_SESSION_ID` 与 `RUNWEAVE_EVAL_DROP_NEXT_STOP_HOOK_FILE` 同时存在时，`backend/src/routes/terminal/state.ts` 一次性消费该控制文件跳过单次 `Stop` 并立即删除文件；生产环境零触发路径。
- **配额与档位**：
  - `--mode quick`（PR 4a 核心必选 `S1, S2, S4, S7`）：约 4–6 次极简调用，3–5 分钟；
  - `--mode full`（PR 4b 全矩阵 `S1–S5c, S7, S8`，核心项 `S1, S2, S7, S8` 执行 `Pass^3`）：约 18–24 次极简调用，12–20 分钟；强制支持 `--max-calls <N>` 与 `--model`。
- **S1–S8 矩阵**：
  - **核心必选（PR 4a）**：`S1-codex-full-cycle`、`S2-agy-full-cycle`、`S4-multipane-isolation`、`S7-codex-multi-agent-live`；
  - **扩展全矩阵（PR 4b）**：`S3-other-agents-probe`（不可用记 `skipped_unavailable`）、`S5a-backend-restart-recovery`（优雅重启与强退前周期快照双验证）、`S5b-tmux-cold-recovery`（验证 `tmux-cold-recovery.ts` 保留 `operationId`）、`S5c-hook-loss-reconciliation`（≤ 35s 收敛）、`S8-agy-multi-agent-and-delegation-live`（`fullyIdle: false` 等待唤醒 + 同 Worktree 跨终端委派隔离）、`S6-web-ios-live-parity`（Web `$toolkit:playwright-cli` + iOS `$toolkit:agent-device` 双端 UI 实时同步）。
- 任一失败或 Veto 触发时自动冻结 `captured-badcase-<scenarioId>.json` 至 `~/.runweave/evals/terminal-state/runs/<runId>/`。

---

## 5. 四阶段七步渐进交付计划（先安全网、后重构、小 PR 独立回滚）

### Phase 1（PR 1）：全入口旁路双层轨迹 `trace` + 只读诊断/冻结 + Multi-Agent 实测抓包

> 仅旁路只读记录，不改变任何现有状态迁移判定逻辑；确保 Phase 2 录制到的 `inputs[]` 与 `env` 覆盖全部 4 类输入源。

- **新建文件**：
  - `backend/src/terminal/state/terminal-state-trace.ts`（每会话 100 条环形缓冲，按当前实例 `terminalSessionStoreFile` 同目录 30s 防抖周期 + 退出/capture 原子落盘 `terminal-state-trace-snapshot.json`，`0600`、≤ 2 MiB，启动只读载入历史槽）；
  - `scripts/verify/terminal/capture-state-badcase.mts`（`--audit-live` 只读巡检 A1–A9，远端跳过本机 tmux；`--capture` 全白名单脱敏冻结 `inputs[]` + `env` + `wsEvents[]` + 外部真值）。
- **修改文件**：
  - `packages/shared/src/terminal/runtime/events.ts`（新增 `TerminalStateTraceInput`、`TerminalStateTraceEnvSnapshot`、`TerminalStateTraceEntry` 与 `TerminalStateExplain.trace`）；
  - `backend/src/terminal/application/terminal-state-explain.ts`、`backend/src/routes/terminal/state.ts`（支持 `GET /api/terminal/session/:id/state?explain=1&trace=1`）；
  - 全部 4 类输入源旁路接入一行 `traceRecorder.record(...)`：`agent-hook-processor.ts`、`terminal-metadata-sync.ts`、`panel-metadata.ts`、`terminal-session-observer.ts`、`tmux/output-poller.ts`、`tmux/output-watcher.ts`、`pty-program-status.ts`、`pty-host-runtime.ts`、`starting-panel-reconciler.ts`、`app-server/handlers/agent-lifecycle.ts`、`agent-preparation.ts`、`terminal-state-service.ts`、`manager/session-runtime.ts`、`tmux-cold-recovery.ts`、`bootstrap/runtime-services.ts`；
  - `package.json`（注册 `terminal:audit-state`、`terminal:capture-state`）。
- **验证与验收**：
  - `pnpm --filter @runweave/shared typecheck && pnpm --filter @runweave/backend typecheck && pnpm --filter @runweave/backend lint && pnpm architecture:check`；
  - 隔离 Dev Session 验证 4 类输入均进入 `trace`（含 `input` + `env`）、脱敏无泄密、快照位于实例隔离目录而非写死 `~/.runweave/` 且优雅重启/周期落盘后可追溯（`TSE-001`、`TSE-002`）；
  - **必做取证**：隔离 Dev Session 开启 `RUNWEAVE_HOOK_DEBUG_LOG`，实测抓取真实 Codex 原生子 Agent 与 AGY 原生 `invoke_subagent`（含 `fullyIdle: false`）脱敏字段证据供 PR 3d 使用。

### Phase 2（PR 2）：先建 Layer 2 录制/回放端口与双层真源回放安全网（在大重构之前！）

- **新建文件**：
  - `scripts/verify/terminal/fixtures/terminal-state/corpus.json`（≥ 40 条覆盖 C1–C9 的双层脱敏语料，已知缺陷显式标 `expectedFail: true` 且预期值记录正确行为）；
  - `scripts/verify/terminal/verify-state-corpus.mts`（注入 `TerminalStateObservationPort` 真实录制 `env`，驱动现有 Backend 与 Web 源码，按 `STATE_PARITY_FIELDS` 校验）；
  - `packages/app-ios/scripts/verify-state-corpus.swift`（Phase 2 以 `--mode legacy-baseline` 直编现行 Swift 真源，不包含尚未创建的 `TerminalStateProjection.swift`）。
- **修改文件**：
  - `package.json`（注册 `terminal:verify-state`）；
  - 为 `agent-hook-processor.ts` 与 `agy-conversation-hierarchy.ts` 增加极小只读 `TerminalStateObservationPort` 可选参数（默认直连真实运行环境，不改行为）。
- **验证与验收**：`pnpm terminal:verify-state` 与 Phase 2 `swiftc -O -parse-as-library ... --mode legacy-baseline` 均以退出码 0 跑通基线（所有 `expectedFail` 确实现行失败、其余 100% 通过）。

### Phase 3（4 个独立小 PR：3a / 3b / 3c / 3d）：渐进防劣化重构，每步跑回放

#### PR 3a：先补后端 Codex `agent_running` 权威 rollout 补偿，再修 3 个现行已实锤缺陷

- **修改文件**：
  - `backend/src/app-server/starting-panel-reconciler.ts`（或同目录 `codex-running-rollout-reconciler.ts`）：对停留 > 15s 且 App Server 未推送 `agent.lifecycle` 的 `agent_running` Codex 面板，读取同一 thread 原生 rollout 确认 `task_complete` / `turn_aborted` 后经后端写路径纠正为 `agent_idle`（不拿独立 RPC `idle` 猜测）；
  - `backend/src/terminal/tmux/node-wrapped-command.ts`（免疫 Staged Launch `.` / `source` / `env` 包装覆盖受支持 Agent）；
  - `backend/src/terminal/application/panel-metadata.ts`（单 Panel 与 Session `activeCommand` 强对齐）；
  - `backend/src/routes/app/home-overview.ts`（移除裸读 `session.activeCommand` 猜 Agent 与 `readCodexThreadSnapshot` 对 `terminalState`/`displayStatus` 的旁路覆写）。
- **验证**：对应 `b1d22c7f` / `3d969ef8` / `home-overview` 语料清零 `expectedFail` 后 `pnpm terminal:verify-state` 全绿；隔离 Dev Session 跑 `--audit-live --strict-structural` 0 违例（`TSE-003`）。

#### PR 3b：唯一写协调器 `TerminalStateCoordinator` + 分 Commit 迁移与类型收窄

- **新建文件**：`backend/src/terminal/state/terminal-state-coordinator.ts`（落实 I1–I4、I7、I8）；
- **分 Commit 迁移策略**：PR 内按输入类别分 commit 逐个迁移全部 15+ 写入口（Commit 1 骨架 + Hook；Commit 2 Metadata/Panel；Commit 3 OSC/PTY；Commit 4 Reconciler/Preparation/Scheduled-Tasks/Interrupt；Commit 5 收窄 `TerminalStateMutationPort` 并在 `scripts/architecture/import-graph.mjs` 限制导入范围），每个 commit 后均跑 `pnpm terminal:verify-state`。
- **验证**：`typecheck` + `lint` + `pnpm architecture:check` + `pnpm terminal:verify-state` 100% 通过。

#### PR 3c：Backend 闭包下发带单调 `revision` 的 `sessionProjection` + Web/iOS 极简消费

- **新建文件**：
  - `packages/shared/src/terminal/runtime/state-projection.ts`（导出 `./terminal/state-projection`，含 `focused` 优先 + `panelId` 稳定排序有意变更）；
  - `packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalStateProjection.swift`（新协议按顺序规则直消费 `sessionProjection` + 旧 Backend 3 个 session 级回退函数）。
- **修改文件**：
  - `packages/shared/package.json`、`packages/shared/src/terminal/runtime/events.ts`（5 类可改变投影的事件均新增可选 `sessionProjection`）；
  - `backend/src/terminal/state/terminal-state-coordinator.ts`、`payloads.ts`、`terminal-state-projection.ts`、`home-overview.ts`；
  - `frontend/src/components/terminal/workspace/events.ts`、`session-tab.tsx`、`session-tab-state-card.tsx`、`cleanup-safety.ts`、`cross-project-groups.ts`、`workspace-items.ts`；
  - `packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalEvent.swift`、`HomeOverviewEventPatcher.swift`、`TerminalPresentationState.swift`。
- **验证**：全仓 `typecheck`/`lint`/`architecture:check` + `pnpm ios:doctor && pnpm ios:build -- --simulator <UDID>` + `pnpm terminal:verify-state` 与 PR 3c 版 `swiftc -O -parse-as-library ... --mode all`（含 `TerminalStateProjection.swift`）100% 通过。

#### PR 3d：Codex/AGY Multi-Agent、Subagent 与委派终端隔离（Backend 权威 + `agents:build` 同步）

- **修改文件**：
  - `backend/src/terminal/runtime/agy-conversation-hierarchy.ts`、`agent-hook-processor.ts`、`terminal-state-coordinator.ts`、`tmux/output-poller.ts`（基于 Phase 1 抓包落地 Codex 同进程 Subagent 过滤、OSC 7501 孤儿子记录回收、AGY Swarm/嵌套/反向主会话核验与 `agy_waiting_subagents`）；
  - 修改唯一源头 `packages/agent-bridge/hooks/runweave-hook-{bridge,payload,agy}.cjs` 后运行 **`pnpm agents:build`** 同步其余 3 处副本。
- **验证**：`pnpm agents:build && pnpm toolkit:verify-hooks` 通过；`corpus.json` 全部 `expectedFail` 清零，≥ 40 条（C1–C9）在 TS 与 Swift 真源回放 100% 通过（`TSE-004`）。

### Phase 4（PR 4a 核心活体 + 独立留出集 → PR 4b 扩展故障恢复 + 双端 UI + 文档固化）

- **PR 4a（核心活体 Harness + 独立留出集盲标验收）**：
  - 新建 `scripts/verify/terminal/eval-state-live.mts`、`scripts/verify/terminal/eval-state-scenarios.mts`（先交付核心 4 场景 `S1, S2, S4, S7`，含 `Pass^3`、`inconclusive`、`--max-calls` 与失败自动冻结）；
  - 新建 `scripts/verify/terminal/generate-state-holdout.mts`（在隔离 Dev Session 运行与 `corpus.json` 不重叠的独立场景，生成 ≥ 10 会话、≥ 80 次迁移及按 Agent 外部物理真值包，供独立只读评审者盲标后完成 `TSE-005`）；
  - `package.json` 注册 `terminal:eval-state-live`。
- **PR 4b（扩展恢复矩阵 `S3, S5a, S5b, S5c, S8` + 双端 UI `S6` + 文档固化）**：
  - `backend/src/routes/terminal/state.ts`：加入双环境变量门控的一次性丢弃 `Stop` 隔离故障注入点；
  - 扩充 `eval-state-scenarios.mts` 覆盖 `S3, S5a, S5b, S5c, S8`；
  - 更新 `docs/architecture/terminal-state.md` 与 `docs/testing/README.md`。
- **Phase 4 验证与验收**：
  - 隔离 Dev Session 执行 `pnpm terminal:eval-state-live -- --target http://127.0.0.1:<port> --mode full`（退出码 0，4 条 Veto 全 0%）；
  - 按 [terminal-state-eval-and-parity.testplan.yaml](../testing/terminal/runtime/terminal-state-eval-and-parity.testplan.yaml) 完成 `TSE-001`–`TSE-012`；
  - `pnpm docs:check && pnpm architecture:check && pnpm toolkit:verify-hooks && pnpm testplan:validate docs/testing/terminal/runtime/terminal-state-eval-and-parity.testplan.yaml`。

---

## 6. 验收标准总览

| 阶段             | 核心门禁                                                                                                                                                                                                                                              | 失败判断                                                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Phase 1          | 4 类输入源全覆盖进入 `trace`（含 `input` + `env` + `decision`）；快照落在实例隔离数据目录且 30s 防抖周期/退出落盘可追溯；完成真实 Codex/AGY Multi-Agent 抓包；`--audit-live` 区分结构项与启发式项；`--capture` 全白名单清洗                           | 仅记录 Hook 遗漏其他输入、写死 `~/.runweave/` 跨实例冲突、未抓包猜 Multi-Agent 字段、或泄露敏感字段                                   |
| Phase 2          | ≥ 40 条双层语料（`backendReplay` + `clientReplay`）与 `TerminalStateObservationPort` 建成；TS 与 `--mode legacy-baseline` Swift 真源回放器退出码 0，且 `expectedFail` 确实现行失败证明捕获能力                                                        | 新增单元测试文件、无法重放 C6/C9 环境依赖决策、或 Swift 引用尚未创建的文件                                                            |
| Phase 3（3a–3d） | 3a 先补 Backend 权威 rollout 补偿再删首页覆写；3b 分 commit 收口全部 15+ 写入口并类型收窄；3c 满足闭包/顺序规则下发 `sessionProjection` 且兼容旧端/旧服务；3d 跑通 `pnpm agents:build && pnpm toolkit:verify-hooks` 并清零全部 `expectedFail`         | 删首页覆写导致非受管 Codex 丢 Stop 卡死、仍能绕过协调器写状态、旧 catchup 覆盖新 projection、或旧 Bridge+新 Backend 无法过滤 Subagent |
| Phase 4（4a–4b） | 隔离 Dev Session 独立留出集（≥ 10 会话、≥ 80 迁移，按 Agent 外部物理真值盲标）正确率与白名单一致率双 100%；`S1–S8` 全真活体通过（核心项 `Pass^3`，4 条 Veto 均 0%，未起子 Agent 记 `inconclusive`）；Web/iOS 双端 UI 验收通过；`pnpm docs:check` 通过 | 留出集依赖系统输出循环自证、在 Stable 跑破坏性场景、未核验子 Agent 实际启动就判 pass、或缺少失败自动冻结                              |

---

## 7. 高风险点、行为变更说明与回滚策略

1. **多 Pane 聚合平局打破为有意行为变更（PR 3c）**：同优先级（例如两个 `agent_idle` Panel）由 `agentPanels[0]` 有意改为 `focused === true` 优先、再按 `panelId` 稳定排序，多 Pane 切换焦点时展示的空闲 Agent 跟随当前焦点。
2. **`home-overview.ts` 移除 Codex snapshot 旁路覆写的零退化保障（PR 3a）**：先补齐 Backend 本地针对 `agent_running` Codex 面板的原生 rollout `task_complete` / `turn_aborted` 对账补偿（30s 周期，≤ 35s 收敛），再删除首页覆写；既保证多端绝对一致，又不会出现非受管 Codex 丢失 Stop 永久卡在 running 的退化。
3. **Hook Bridge 分发与 Backend 回滚的混合版本风险（PR 3d）**：坚持“Backend 为权威过滤边界、Bridge 仅做前置剪枝”与第 3.4 节 4 组合兼容矩阵；通过 `pnpm agents:build` 同步与 `pnpm toolkit:verify-hooks` 保障 4 份副本严格一致。
4. **隐私脱敏与实例隔离保护**：`trace` 快照随各实例 `browserProfileDir` 隔离并 `0600` 落盘；脱敏白名单覆盖 `cwd`/`alias`/`preview`/`title`/`subtitle`/参数/Token/正文；S5c 故障注入点双环境变量门控且一次性自删。
5. **小步独立回滚**：全计划拆为 7 个小 PR（Phase 1、Phase 2、PR 3a、PR 3b、PR 3c、PR 3d、PR 4a/4b），无破坏性 schema 迁移，全部协议改动为向后兼容的可选字段，任一 PR 可独立无损回滚。
