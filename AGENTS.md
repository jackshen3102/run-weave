# AGENTS

Runweave 编码智能体的仓库入口。根文件只保留全仓路由与硬约束；目标目录下更近的
`AGENTS.md` 在其作用域内优先。

## 开始前

- 先读本文件，再读目标目录最近的 `AGENTS.md`（清单：`git ls-files '**/AGENTS.md' 'AGENTS.md'`）。
- 跨模块归属查 `docs/architecture/README.md`，文档总览查 `docs/README.md`。
- 保留工作区已有改动；只改本次需求需要的行，不顺手重构或清理。

## 全仓硬约束（与 Git/CI/PreToolUse 门禁一致）

- **零单元测试**：禁止新增单元测试文件（`*.test.*` / `*.spec.*` / `__tests__/`），由 `pre-commit`、CI 与 `PreToolUse` 硬拦截；替代验证见 `docs/testing/layers.md`。
- **测试计划格式**：新增或重写测试计划只能使用 `docs/testing/**/*.testplan.yaml`（`docs/testing/test-plan-format.md`），落盘后由 `pnpm testplan:validate` 校验。
- **Web 稳定回调**：遵循 `eslint.config.mjs` 硬规则，使用 `ahooks` 的 `useMemoizedFn`，不引入 `useCallback`。
- **跨运行时边界**：协议/DTO 进 `packages/shared`；Web 终端与图片基础能力留 `packages/common`；原生 iOS Swift DTO 对照协议、不依赖 TS 实现；`frontend` 不导 `electron`、`shared` 不导 React/Express（由 `import-graph` 检查）。
- **Electron 打包**：默认仅打包当前 mac 客户端，除非明确要求不生成 Windows 安装包。

## 操作路由（`toolkit` 插件）

- 需求有多种合理解释且选错返工大：`$toolkit:ask-first`；多步实施或计划交接：`$toolkit:write-plan`（计划开头一句话写明使用场景和成功表现）。
- 交付前验收与截图/材料整理：`$toolkit:acceptance`（已有相关截图可附 1–3 张路径与来源，无关任务不强求、不额外起环境）。
- 受阻判定（单轮深度 vs 跨轮配额）：单轮内对同一障碍须实际尝试 ≥5 种不同方案并留证才可报受阻（遇外部权限/认证/设备硬阻塞直接报阻塞）；`task-supervision` 默认 3 次续接属于跨轮止损配额，二者正交。细则见[受阻判定](plugins/toolkit/skills/acceptance/references/criteria.md#受阻判定)。
- 浏览器页面复现/验收：`$toolkit:playwright-cli`（禁止在托管终端跑 `playwright-cli open`）；iOS 交互验收：`$toolkit:agent-device`（固定 XCTest 走包入口）。
- 独立代码/计划 Review：`$toolkit:review-agent`（同会话只读自审用 `$toolkit:review-only`）。
- 实际操作 `pnpm dev:session` / `dev:status` / `dev:open` / `dev:stop`：`$toolkit:runweave-dev-session`（细则见 `scripts/dev-session/AGENTS.md`）。
- 新服务器初始化 Pi：[Pi 环境初始化](docs/deployment/pi-agent-setup.md)；更新原生 Mac RemoteDesk Host：[Host 规则](packages/remote-desktop-host/AGENTS.md) 与 `pnpm host:update`。
- **显式限流与纯提交/PR 边界**：`runweave-change-validation`、`review-with-runtime-evidence`、`update-runweave-desktop` 仅在用户显式点名时触发；纯提交/推送/PR 请求（`$toolkit:github-pr`）不主动追加 Dev Session 或 UI 验收，只允许 Git 操作自然触发 commit/push hook 与远端 CI。
- 各包专属边界与验证命令以就近 `AGENTS.md` 为准；文档治理见 `.agents/rules/documentation.md`。
