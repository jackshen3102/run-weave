# 质量体系概览

本文描述 Runweave 当前质量体系的目标与边界，避免实现级细节。

## 目的

- 让变更后可以验证关键用户路径。
- 能区分产品回归与环境噪声。
- 用最小验证集形成可靠结论。

## 非目标

- 不是替代所有 E2E。
- 不是覆盖所有外部网站变体。
- 不追求一次性完整自动化。
- 不维护单元测试、Vitest、Node test、live test 或 coverage 门槛。

## 分层思路（概念级）

- **文档层**：`pnpm docs:check` 检查 L1/L2 必需入口和受治理 Markdown 中实际链接、图片的本地相对路径，跳过行内代码和代码块中的语法示例。
- **架构层**：`pnpm architecture:check` 检查 600 行 ratchet、循环依赖、反向依赖和共享根导入债务。
- **E2E 层**：只允许 `frontend/tests/*.spec.ts` 的 Playwright 自动化；当前没有受 Git 管理的 spec，
  因此该层会以 `No tests found` 阻塞。终端、App、Electron 行为按测试计划用
  `$playwright-cli` / `$computer-use` 真实取证。
- **静态/构建层**：backend、shared、electron、Runweave CLI、App 通过 typecheck、lint、build 或手工冒烟验证。

具体命名与映射见：`docs/testing/layers.md`

## 入口命令（概览）

- `pnpm run test:e2e`：前端 Playwright 入口；当前无 tracked spec，预期以 `No tests found` 非零退出。
- `pnpm test`：等同于 `pnpm run test:e2e`。
- `pnpm docs:check`：校验文档入口与仓库内相对链接。
- `pnpm architecture:report`：生成 `artifacts/architecture-report.json`，报告当前结构债务。
- `pnpm run quality:gate`：按变更选择 docs、architecture、typecheck/lint 和 Playwright E2E；当前
  E2E 资产为空时不会把该层误报为通过。

## 验收材料

用户需要查看本次改动时，使用 [`toolkit:acceptance`](../../plugins/toolkit/skills/acceptance/SKILL.md)
统一选择图文、视频或原始录屏。普通测试与提交请求不自动生成材料。
材料是供用户复核的证据层，不代替真实行为验收；当前合同见[验收材料与录屏证据](./acceptance-materials.md)。

## Harness 故障与修复验证

`pnpm harness-facts:refresh` 从各领域的存储和评测归档收集摘要，写入可重建的派生索引。
每日大盘仅读取异常摘要。原始记录与含现场数据的回归用例留在各领域的本地存储。

`pnpm harness-evolution -- cycle` 支持 `observe` 与 `pr_only`。前者收集事实和推进可复现候选，
后者可以在隔离 worktree 修复并创建 Draft PR，由人审阅合并。可用 `--fingerprint` 固定续跑目标。
提 PR 前，独立 Review 必须覆盖同一候选改动，行为门禁必须在干净 main 上证明回归用例先失败，
再用候选版本证明通过。确定性门禁可用零模型调用的回放，全真门禁需要匹配的 Judge 校准证据。
候选 Canary 的 `/health` 必须报告候选提交，合并后还需核对已部署版本与后续运行是否复发。

macOS 的 LaunchAgent 默认绑定主仓库，安装时拒绝临时 `.worktree/` 路径，除非显式指定
`--allow-worktree`。用 `pnpm harness-evolution -- schedule status` 核对实际调度绑定。
完整验证见 [Harness 自进化验收](../testing/platform/harness-self-evolution.testplan.yaml)。

## 行为验收

需要围绕用户目标发现未知问题时，可显式使用
[`product-exploration`](../../plugins/toolkit/skills/product-exploration/SKILL.md)。
它只负责探索、取证与报告，不随提交自动执行，也不生成回归测试资产；具体权限与预算由该 Skill 维护。
Skill 文件存在或通过格式检查不等于已完成新线程加载及真实产品探索验证。

登录、Terminal Workspace、创建会话、输入回执、重连恢复、Terminal Browser、App 和 Electron
必须执行对应 `docs/testing/*` 的真实环境用例。只有仓库重新加入明确的 Playwright spec 后，
这些 spec 才能作为补充自动化证据，不能由命令入口本身代替。

详细选择策略见：`docs/testing/command-matrix.md`
