# Runweave Toolkit 插件

这个仓库本地插件是 Runweave Toolkit skills 的唯一规范来源。

Skills 统一维护在：

```text
plugins/toolkit/skills/<skill-name>/SKILL.md
```

不要把符号链接作为激活机制。文件存在于这个仓库磁盘上，并不代表当前 Codex 会话已经加载它们。

## 已包含的 Skills（50 个）

### 日常研发、协作与验收（28 个）

- [`acceptance`](./skills/acceptance/SKILL.md)：日常验收统一入口，按口头或书面目标核对最终结果并选择证据形态。
- [`agent-device`](./skills/agent-device/SKILL.md)：iOS 模拟器和真机上的 Agent 原生 UI 验收。
- [`architecture-flow-prototyping`](./skills/architecture-flow-prototyping/SKILL.md)：用可运行 HTML 讲清系统架构、状态流与故障因果。
- [`ask-first`](./skills/ask-first/SKILL.md)：复杂或歧义需求执行前先探查代码、只对齐高返工成本取舍。
- [`brainstorming`](./skills/brainstorming/SKILL.md)：发散多种备选思路、权衡讨论后再收敛。
- [`diagnostic-log-debugging`](./skills/diagnostic-log-debugging/SKILL.md)：显式启用 AI 诊断日志埋点、UI 录制与问题定位。
- [`experience`](./skills/experience/SKILL.md)：按仓库隔离的历史排障经验检索与反馈。
- [`github-pr`](./skills/github-pr/SKILL.md)：提交代码、开 PR、跟进门禁与冲突、CR 通过后合并与来源清理。
- [`grilling`](./skills/grilling/SKILL.md)：逐题深度追问压力测试方案或设计。
- [`handoff`](./skills/handoff/SKILL.md)：编写自包含交接文档并由零上下文新 Agent 接力执行。
- [`playwright-cli`](./skills/playwright-cli/SKILL.md)：附着 Runweave 桌面 Browser 做真实页面操作与验收。
- [`reproduce-before-fix`](./skills/reproduce-before-fix/SKILL.md)：显式调用的“先真实复现、过门槛再修复”流程。
- [`review-agent`](./skills/review-agent/SKILL.md)：CLI 的 `@review` 独立代码/计划审查唯一标准代发入口。
- [`review-only`](./skills/review-only/SKILL.md)：同会话只读评审视角及宿主已创建独立 Reviewer 的统一职责。
- [`run-test-cases`](./skills/run-test-cases/SKILL.md)：执行与验收 `docs/testing/**/*.testplan.yaml` 测试计划。
- [`runweave-dev-session`](./skills/runweave-dev-session/SKILL.md)：规划、启动、查看、打开和清理隔离 Dev Session。
- [`runweave-eval`](./skills/runweave-eval/SKILL.md)：`rw eval` 评测运行、Case/判例维护、基线对比、Promptfoo UI 与 Judge 校准。
- [`runweave-management`](./skills/runweave-management/SKILL.md)：Runweave 实例配置与服务状态诊断、校验与修改确认。
- [`scheduled-task`](./skills/scheduled-task/SKILL.md)：用自然语言创建或编辑 Backend 定时任务草稿与校验写入。
- [`shadcn`](./skills/shadcn/SKILL.md)：shadcn/ui 组件检索、添加、定制与样式修复。
- [`subagent-split-check`](./skills/subagent-split-check/SKILL.md)：复杂任务按收益拆分可独立交付的子任务（同 CLI 走原生 Subagent，跨 CLI 转 `terminal-subtask`）。
- [`suiji`](./skills/suiji/SKILL.md)：在任意终端搜索随记待办、执行交接任务并回写简短摘要。
- [`sync-branch-hard-reset`](./skills/sync-branch-hard-reset/SKILL.md)：fetch、stash 本地改动、`reset --hard origin/main` 并恢复 stash。
- [`terminal-subtask`](./skills/terminal-subtask/SKILL.md)：在 Runweave 托管终端同 Worktree 非阻塞派发 `codex`/`agy` 子任务并收回执。
- [`using-rw`](./skills/using-rw/SKILL.md)：Runweave CLI（`rw`）浏览器代理/泳道/故障恢复、项目管理与终端控制入口。
- [`visual-plan-review`](./skills/visual-plan-review/SKILL.md)：将拟议方案或交互改动做成自包含 HTML 供评审讨论。
- [`write-plan`](./skills/write-plan/SKILL.md)：将目标写成可落地的分步实施计划与验证清单。
- [`write-test-cases`](./skills/write-test-cases/SKILL.md)：将真实代码行为编写或规范化为 `.testplan.yaml`。

### 运维升级、定时维护与专项工具（22 个）

- [`browse-record`](./skills/browse-record/SKILL.md)：采集已授权知乎/YouTube 浏览记录及本机每日 App 使用时长。
- [`clear-technical-explanations`](./skills/clear-technical-explanations/SKILL.md)：按 STE100 原则消歧和改写中英文技术文本。
- [`daily-doc-maintenance`](./skills/daily-doc-maintenance/SKILL.md)：每日文档保鲜与 `docs/plans` / `docs/review` 清理流水线。
- [`daily-record`](./skills/daily-record/SKILL.md)：按日期和项目整理本机 Agent 与飞书本人每日事实记录与定时上报。
- [`daily-refactor`](./skills/daily-refactor/SKILL.md)：每日主干代码架构防劣化审计与行为保持重构。
- [`eli5`](./skills/eli5/SKILL.md)：生成零基础大图少字 HTML 图解。
- [`git-advanced-workflows`](./skills/git-advanced-workflows/SKILL.md)：Rebase、cherry-pick、bisect、reflog 与 `.worktree` 进阶 Git 工作流。
- [`grill-with-docs`](./skills/grill-with-docs/SKILL.md)：结合代码库深挖设计并沉淀 `CONTEXT.md` 与 ADR 文档。
- [`karpathy-guidelines`](./skills/karpathy-guidelines/SKILL.md)：避免过度复杂化、保持最小手术式改动的编码行为指南。
- [`learn-from-projects`](./skills/learn-from-projects/SKILL.md)：结合历史调研、实证记录与当前实现评估外部项目的可借鉴之处。
- [`product-exploration`](./skills/product-exploration/SKILL.md)：仅显式指定时围绕目标功能做探索式产品体检，只取证不改码。
- [`publish-runweave-server`](./skills/publish-runweave-server/SKILL.md)：发布 Runweave Server 与 CLI npm 新版本并核对公开安装验收。
- [`quality-workflow`](./skills/quality-workflow/SKILL.md)：指定 Backend 的增量质量巡检、待处理页与问题台账更新。
- [`react-best-practices`](./skills/react-best-practices/SKILL.md)：Vercel React 性能优化参考清单（含 Runweave Vite/ESLint 覆写说明）。
- [`research-desk`](./skills/research-desk/SKILL.md)：采集论文与技术博客全文、冻结证据、异构审阅与跨篇研究。
- [`review-with-runtime-evidence`](./skills/review-with-runtime-evidence/SKILL.md)：仅显式指定时执行三模型静态筛选 + 运行时干净版/目标版对照审查。
- [`runweave-change-validation`](./skills/runweave-change-validation/SKILL.md)：仅显式指定时按真实 diff 通过隔离 Dev Session 做前后对照变更验证。
- [`suiji-auto-todo`](./skills/suiji-auto-todo/SKILL.md)：凌晨派发随记自动待办，独立调研或评审后提 PR。
- [`update-runweave-backend`](./skills/update-runweave-backend/SKILL.md)：通过 npm 更新 Linux 机器上的 Runweave CLI、Backend、Web 与 App Server。
- [`update-runweave-desktop`](./skills/update-runweave-desktop/SKILL.md)：仅显式指定时更新本地 Stable macOS 桌面端、App Server 与全局 `rw`。
- [`update-runweave-ios`](./skills/update-runweave-ios/SKILL.md)：从当前源码构建、安装并启动 Runweave iOS 到真机（含无线恢复）。
- [`youtube-reading`](./skills/youtube-reading/SKILL.md)：YouTube 视频字幕/语音识别与忠实中文精读稿制作。

原 `acceptance-gallery`、`acceptance-video` 和 `recorded-browser-mcp-verification` 已统一为 `acceptance`。旧命令分别改用 `skills/acceptance/scripts/gallery.py`、`video.py` 和 `capture.py`（均位于同一 scripts 目录）。

## 随记

[`suiji`](./skills/suiji/SKILL.md) 支持在任意终端搜索随记或读取交接指令，完整结果在当前终端交付，随记只追加简短最终摘要，默认不上传图片或文档；用户确认后可完成待办。该目录可单独安装，Python 客户端不依赖本仓库或 Runweave Backend。

## 验证

以下命令从仓库根目录执行。

验证插件 manifest 和打包的 skills：

```bash
CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
uv run --with pyyaml python "$CODEX_HOME/skills/.system/plugin-creator/scripts/validate_plugin.py" \
  plugins/toolkit
```

验证单个 skill（使用项目内入口，官方校验器保持只读）：

```bash
pnpm toolkit:validate -- plugins/toolkit/skills/github-pr
```

入口需要 `uv`，从 `CODEX_HOME`（默认 `~/.codex`）定位官方 `skill-creator` 校验器，在隔离环境准备 PyYAML 后调用；不修改全局 Python 依赖、官方技能、项目 Python 环境或提交钩子。首次准备依赖可能需要网络。正常校验的输出与退出码原样保留：0 为通过，1 为内容不合格；启动、依赖准备或执行异常返回 2，不能当作内容校验失败。

验证每个 skill（任一失败立即停止，避免后续成功掩盖失败）：

```bash
for skill_dir in plugins/toolkit/skills/*; do
  [ -d "$skill_dir" ] || continue
  pnpm toolkit:validate -- "$skill_dir" || exit "$?"
done
```

## 本地安装

注册仓库本地 marketplace：

```bash
codex plugin marketplace add .
```

读取 marketplace 名称并安装插件：

```bash
CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
MARKETPLACE_NAME="$(python3 "$CODEX_HOME/skills/.system/plugin-creator/scripts/read_marketplace_name.py" \
  --marketplace-path .agents/plugins/marketplace.json)"
codex plugin add "toolkit@$MARKETPLACE_NAME"
```

`experience` 是可选 skill：Codex 用户主动安装 Toolkit 后发现它；Pi 用户可单独安装同一源码目录：

```bash
pi install /absolute/path/to/browser-viewer/plugins/toolkit/skills/experience
```

该目录自带 Pi package manifest，不依赖构建或 Electron 分发副本。桌面启动和 Pi hooks 安装器
不会安装、升级或覆盖这个 skill；未安装就不提供该检索入口，不做自动补装。
项目无需写入提示文件。已有 CLI 和认证连接可用后，Agent 按问题选择 skill，不在启动时强制检索。

重新安装后，在新的 Codex 线程中验证 skill 加载。不要依赖当前线程热加载插件 skills。

## 更新流程

开发过程中更新这个本地插件时，使用 cachebuster helper，不要手动编辑 marketplace 元数据：

```bash
CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
python3 "$CODEX_HOME/skills/.system/plugin-creator/scripts/update_plugin_cachebuster.py" \
  plugins/toolkit
```

然后读取 marketplace 名称并重新安装插件：

```bash
CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
MARKETPLACE_NAME="$(python3 "$CODEX_HOME/skills/.system/plugin-creator/scripts/read_marketplace_name.py" \
  --marketplace-path .agents/plugins/marketplace.json)"
codex plugin add "toolkit@$MARKETPLACE_NAME"
```

Hooks 运行时代码放在 `plugins/toolkit/hooks/`。

- 插件根目录同时维护 `.codex-plugin/plugin.json`、`.claude-plugin/plugin.json` 与 `.antigravity-plugin/plugin.json`，共用同一套 `skills/`。
- Codex / Trae / Claude Code 的 hook 配置位于 `plugins/toolkit/hooks/hooks.json`（由 `plugins/toolkit/.codex-plugin/plugin.json` 的 `hooks` 字段显式指向），随 `toolkit@runweave` 和 `toolkit@local` 安装进入插件缓存；Antigravity (`agy`) 原生插件加载器只读取插件根目录 `hooks.json`，因此不会与 `hooks/hooks.json` 冲突（`agy` 的全局生命周期 hook 由 `~/.gemini/config/hooks.json` 受管维护）。
- 不要只在插件目录放置 `hooks.json` 而不更新 manifest；新启动的 Codex 进程不会因为
  该文件存在就自动执行 hook。
- Electron 安装器会从同步后的 `electron/resources/hooks/` 运行副本安装 launcher 与
  兼容/清理层，旧的 Codex 全局 hooks 与 Trae 全局 TOML hook 会被去重清理。

## 自动更新

提交时如果 staged diff 包含 `plugins/toolkit` 或 `.agents/plugins/marketplace.json`，pre-commit 会先执行：

```bash
pnpm toolkit:sync:staged
```

该命令会同步 toolkit hook 资产到 Electron resources，并将插件安装到 Codex 的
`toolkit@runweave`、Trae CLI 的 `toolkit@local` 与 Antigravity (`agy`) 的 `toolkit`。分发版本由实际文件内容决定，
与同步时间、工作区路径无关；相同内容跳过重复安装，不改写源码 manifest 的版本。
插件 `hooks/hooks.json` 与 hook 运行副本写回本次提交。需要跳过本机插件安装时，可设置：

三个工作区共用 `$CODEX_HOME/plugins/sources/runweave` 下的固定 marketplace 和不可变
内容版本，同步安装通过本机锁串行执行，不再将全局 marketplace 来回切换到不同工作区。
自动提交只由主工作区发布全局插件；linked worktree 的提交仅生成并暂存本地资产，
避免旧分支回退全局插件。需要主动发布某个工作区时，在该工作区运行 `pnpm toolkit:sync`。
包内只包含 Git 跟踪或未忽略的分发文件，不包含 `.playwright-cli` 等本地运行产物。
真实插件内容变化仍需在 Codex 的 `/hooks` 中审核；同步命令不修改任何 Hook 信任记录。

Codex 线程启动后会保存已加载 skill 的缓存绝对路径。`pnpm toolkit:sync` 会在重新安装
Codex 插件前快照现有 Toolkit 缓存，并在安装后恢复被历史会话引用过的旧 cachebuster
真实目录，避免已经打开的线程继续调用旧 skill 时遇到 `SKILL.md` 路径不存在。新线程仍会
加载最新版本。

```bash
RUNWEAVE_SKIP_TOOLKIT_PLUGIN_SYNC=1 git commit
```

也可以手动执行完整同步：

```bash
pnpm toolkit:sync
```

Hook 链路的真实验证命令：

```bash
pnpm toolkit:verify-hooks
```
