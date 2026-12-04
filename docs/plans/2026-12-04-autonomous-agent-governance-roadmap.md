# Runweave 长周期自主执行与 Agent 治理总蓝图（Phase 0–3）

**使用场景与成功表现**：当用户把一个复杂工程目标交给 Runweave 托管的 AI 工程师自主持续推进（含规划、跨终端/跨模型协作、长任务监督、独立 Review、上下文交接与定时运行）时，系统具备确定性流程外壳、高信噪比上下文与硬门禁、零上下文丢失的交接、以及由 `rw eval` 守门的演进飞轮，不再因规则堆叠“拆东墙补西墙”或中途断链卡死。

---

## 一、全盘背景与生产实证基线

基于 2026-12-04 对仓库源码与本机 `~/.runweave/` 生产数据的只读实证诊断，当前长周期自主执行磕磕碰碰的 6 大根因如下：

1. **独立 Code Review 失血严重**：生产 58 个 Case（105 条记录）中 **62.1% 最终 `blocked`、仅 1.7% 正式 `passed`、41.9% 撞自动轮次上限**（单案最高滚到 21 轮），**33.3% 未正常回传来源 Agent**；存在重启蒸发内存 `WeakMap` 绑定、Web 端代码审查绕过回传门禁、长对话 >48 KB 需求一刀切降级 `unavailable`、`report.json` 零容错 422 报废、60m 超时不收尾孤儿进程，以及 3 套 Review Skill 合同冲突。
2. **流程循环分裂 + Hook 层零硬门禁**：`TaskSupervisionService`、`QuickInputTerminalScheduledTaskProvider`（4 处状态机脱节）、`CodexTerminalScheduledTaskProvider` 三套续接循环分裂；定时任务 84 次非成功中 **35.7% 死于 Skill 规则与权限/验收门禁撞车**；9 个注册 Hook 全部 fail-open（0 个硬拦截）且残留死代码 `runweave-task-supervision.cjs` 与全工具双 Node 热路径开销。
3. **三条上下文交接边失明与腰斩**：监督分类器看不到执行过程证据与子任务/Review 回执（且 App Server `supervision-reader.ts` 与 Backend `context.ts` 过滤口径不一致，非 Codex Provider 窗口退化）；Backend `context-handoff` 超过 **48 KiB 机械腰斩中间需求变更**；跨终端子任务回执丢失成功命令 stdout 且父面板误触按键引发全量 `manual_only` 雪崩。
4. **常驻上下文预算顶死与 Skill 膨胀**：`pnpm context:budget` 6 项指标 4 项余量 **0 B**，53 个 Skill 启动 frontmatter 吃掉 ~5,660–7,285 tokens（仅余 44 B），存在 6 个高重叠触发集群、54.7% Skill 无渐进式披露、5 处明确指令冲突与 91 KB 上游伪 `AGENTS.md` 污染检索。
5. **学习与自进化飞轮断裂**：`Experience` 生产库 462 条记录仅收回 9 条 `feedback`（~2%），且存在 950ms 超时吞没 `deliveredKeys` 竞态；`backend/src/evolution/` 运行时注入已移除，空转 `canary/policy` 状态机且占 1.14 GB `learning.sqlite`。
6. **评测覆盖倒挂**：`rw eval` 底座极强，但故障率最高的 Code Review 闭环、Skill 路由、Handoff 保真、Subtask、UI 真验收与多子系统互扰全部 0 覆盖。

---

## 二、已拍板的 11 项核心架构共识

以下 11 项原则作为 Phase 0–3 全部子计划的硬约束，未经明确重新决策不得偏离：

1. **四期独立闭环交付**：按 **Phase 0 → Phase 1 → Phase 2 → Phase 3** 逐期独立开发、独立验收、独立合入主干，先立尺子再动刀。
2. **双档 Eval 尺子与定向门禁**：新增 `skill-routing`（固定模型/effort 的 `replay` 100+ 真实查询 + `quick` 真宿主首轮轨迹交叉校验 + 抽样 `ablation`）与 `code-review-loop`（`replay` 历史现场 + 隔离 worktree `quick/full` 闭环），Phase 2 补 `handoff-continuity` 与 `subtask-orchestration`。修改 `AGENTS.md`/Skill/Supervision/Review/Handoff 时必跑对应赛道并附 `runId`，启用每日只读基线巡检。
3. **53 个 Skill 瘦身与分包降载**：保留常用 Skill 名兼容，清理纯冗余/冲突社区包，将仅定时/低频运维技能拆出默认日常研发常驻集（目标日常常驻压至 **~25–30 个**、frontmatter 字节降 **40%+**），保留的重型 Skill 全部按 `acceptance/SKILL.md` 标杆做渐进式披露。
4. **机械化硬门禁（零 Agent 可绕过逃生口）**：Git/CI 全套硬门禁（禁新增单测文件、`.testplan.yaml` schema、`import-graph` 补边、`docs:check` 纳管 Skill、`context:budget` 进本地 Hook）+ 运行时 `PreToolUse`（Codex/Claude/AGY）绝对硬拦截（合法例外写死仓内白名单，报错直接内嵌正确命令）+ 消除全工具双 Node/`tmux+ps` 热路径开销。
5. **Review 单主干双阶段契约**：`review-agent` 成为唯一标准入口，`review-with-runtime-evidence` 逐步收编为可选高阶 profile，`review-only` 降格为只读视角；Plan 阶段冻结 Sprint Contract；Code Review 二元收敛（第 1 轮合并根因，2–3 轮只验 P0/P1 修复及直接回归、硬禁发散新变体）；运行时实证优先，审慎放开确定性静态 P0 通道。
6. **Reviewer 全量 `full-access` 权限**：Reviewer 保持在当前工作区全量 `full-access` 直接运行（不做临时 worktree 副本、不降级只读沙箱、不加写拦截），继续靠快照指纹检出 `stale` 与明确职责边界。
7. **【P0 核心中的核心】持久化 `sourceReply` 与重启/回传韧性**：彻底消灭内存 `WeakMap`，持久化来源绑定并在 Backend 重启后自动重绑续接；Web 与 CLI 统一安全门禁；把“误触键盘永久放弃”改为有界重试等待（仅用户真正提交新消息或超时才转 UI 一键注入）；422 校验失败给 Reviewer 1 次纠错 turn；长对话 >48 KB 改结构化摘要；60m 超时收尾孤儿进程。**配套完整多场景全真测试（重启恢复、草稿防误触、忙碌重试、Web/CLI 一致性）。**
8. **长任务监督内核统一与互锁**：`quick-input-terminal` 收编入 `TaskSupervisionService`，普通定时任务对齐终态合同；向监督分类器注入 **≤4 KiB 紧凑结构化过程证据摘要**（改动文件 + 验证命令与退出码/失败尾部 + Review/Subtask 回执摘要）；补齐 App Server 过滤与非 Codex Provider 窗口支持；Code Review 在途与 Subtask 真实活跃期间确定性挂起监督器（取消 30 分钟死阈值）；厘清“5 种排障方案（单轮深度，外部硬阻塞即停）” vs “3 次续接（跨轮止损配额）”。
9. **【P0 核心】Handoff 零上下文丢失 + 坚决干掉 48 KiB 约束**：彻底删除 `HANDOFF_BUDGET_BYTES = 49_152` 机械腰斩裁剪；统一 Skill `handoff` 与 Backend `context-handoff` 底层为“锚定式结构化交接包 + 宽裕近期完整上下文 + 完整原始历史磁盘路径可按需直读”，完整保留 `goalDefinition` 及历次修订轨迹、已否决路径、`.testplan.yaml`、验证证据与 `TaskWatch`/子任务连续性，配 `handoff-continuity` 全真保真度评测。
10. **Subtask 与原生 Subagent 清晰二元分工**：同 CLI 常规拆分走宿主原生 Subagent；跨 CLI/跨模型或需长时独立可视可接管重任务才走 `terminal-subtask`；复用持久化 `sourceReply` 与有界重试、回执带验证命令输出摘要、App Server 异常显式标 `actions_unavailable`、强制显式委派契约。
11. **演进铁三角 + 下线 Self-Evolution**：冻结并逐步下线空转的 `backend/src/evolution/`（Knowledge Inbox 回归 `Experience` 单源），全仓演进收敛为 **`Quality Workflow + Experience（改轨迹自动归因反馈 + 修 950ms 超时竞态）+ Evals（`curate` 接入全生产故障源 + 模型升级定期做脚手架消融减法）`**。

---

## 三、四期路线图与期门禁

| 分期                                      | 核心目标                                                                                                                                                                                                                      | 关键交付物                                                                                                                                                                   | 退出门禁（进入下一期前必过）                                                                                                                                                                                                                                                 |
| :---------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 0**<br>止血与立尺                 | 修 5 类零争议高危确定性 Bug + 修采样器 + 建起双新 Eval 赛道基线                                                                                                                                                               | 见执行级计划：[Phase 0 实施计划](./2026-12-04-phase0-stabilization-and-eval-rulers.md)                                                                                       | 5 类 Bug 全部实证验证通过；`skill-routing` 与 `code-review-loop` 首轮基线跑通并落盘；`pnpm typecheck`、`pnpm toolkit:verify-hooks`、`node scripts/quality/configuration.mjs`、`pnpm docs:check` 全绿。                                                                       |
| **Phase 1**<br>上下文、Skill 与硬门禁     | 常驻减负 40%+、53→25–30 Skill 分包与渐进式披露、5 处冲突清零、Git/CI + `PreToolUse` 硬门禁上线、消除 Hook 双 Node 热路径                                                                                                      | 届时单独立项 L2/L3 计划；覆盖 `AGENTS.md`、24 子目录 `AGENTS.md`、`plugins/toolkit/`、`packages/agent-bridge/hooks/`、`scripts/architecture/`、`scripts/quality/`、`.husky/` | 同执行器/模型/effort 基线下 `skill-routing` `replay` 召回率提升且兄弟劫持率下降（无回归，且真宿主 `quick` 交叉校验通过）；frontmatter 字节降 ≥40%；`PreToolUse` 与 Git/CI 硬门禁在 Codex/Claude/AGY 与本地提交实测拦截准确且 0 误杀；`context:budget` 与 `docs:check` 全绿。 |
| **Phase 2**<br>核心长跑引擎与零丢失交接   | **P0 持久化 `sourceReply` + 重启自动续接与多场景测试**；Review 契约收敛/422 纠错/>48KB 摘要；**P0 干掉 48 KiB 裁剪统一零丢失 Handoff**；监督内核收编 `quick-input` + 4 KiB 过程摘要 + 确定性互锁；`terminal-subtask` 回执加固 | 届时按“Review & 回传韧性”、“Handoff 零丢失统一”、“监督内核 & Subtask 互锁”拆 2–3 个可独立合入的 L3 执行级计划 + 更新/新增 `.testplan.yaml`                                   | `code-review-loop`（含真实重启恢复、草稿保护、忙碌重试、Web/CLI 一致性、多轮收敛）与新建 `handoff-continuity`、`subtask-orchestration`、`task-supervision` 回归全绿；更新后的 `ICL-006` 等测试计划逐条真环境通过。                                                           |
| **Phase 3**<br>演进铁三角与下线 Evolution | 冻结并分步下线 `backend/src/evolution/`；`Experience` 改轨迹自动归因反馈；`curate` 接入 `quality-workflow`/`scheduled-tasks`/`terminal-tasks`；启用每日只读 Eval 基线定时巡检；建立模型升级消融减法流程                       | 届时单独立项 L2 计划；覆盖 `backend/src/evolution/`、`backend/src/knowledge-inbox/`、`backend/src/experience/`、`evals/tools/curate.mts`、定时巡检配置                       | Knowledge Inbox 回归 `Experience` 单源无断链；`Experience` 自动归因反馈闭环率显著高于 2% 基线；全赛道每日只读巡检稳定运行 7 天无误报风暴。                                                                                                                                   |

---

## 四、总蓝图非目标（明确不做）

- 不在 Phase 0 一次性改写 53 个 Skill 或修改 `AGENTS.md` 路由结构（留待 Phase 1 拿着 `skill-routing` 尺子做受控重构）。
- 不为 Reviewer 建立隔离临时 worktree 副本、不降级 Reviewer 只读沙箱、不加 Reviewer 写拦截（已定全量 `full-access`）。
- 不新增任何单元测试文件（全仓严格遵守 `AGENTS.md` 零单元测试约束，以 `rw eval`、`.testplan.yaml` 与确定性验证脚本替代）。
- 不把耗时较长的全真模型 Eval 强挂入普通业务 GitHub CI 阻塞日常 PR。
