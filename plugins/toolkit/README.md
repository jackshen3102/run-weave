# Runweave Toolkit 插件

这个仓库本地插件是 Runweave Toolkit skills 的唯一规范来源。

Skills 统一维护在：

```text
plugins/toolkit/skills/<skill-name>/SKILL.md
```

不要把符号链接作为激活机制。文件存在于这个仓库磁盘上，并不代表当前 Codex 会话已经加载它们。

## 已包含的 Skills

- [`acceptance`](./skills/acceptance/SKILL.md)：日常验收统一入口。按口头或书面目标核对最终结果，按需用截图、流程图、视频或数据对照交付。

- [`agent-device`](./skills/agent-device/SKILL.md)：iOS 模拟器和真机上的 Agent 交互验收，包含设备预检、独立会话及证据记录。
- [`update-runweave-ios`](./skills/update-runweave-ios/SKILL.md)：通过统一 CLI 更新 Runweave 到 iPhone，自动递增产品版本和构建号并核对安装和启动；也可脱离 Agent 直接执行命令。
- [`publish-runweave-server`](./skills/publish-runweave-server/SKILL.md)：发布 Server/CLI npm 新版本，跟进四平台 CI、OIDC、公共安装验证和标签；不自动部署机器。
- [`update-runweave-backend`](./skills/update-runweave-backend/SKILL.md)：完整更新 Linux 后台及已部署配套服务，检查并补齐 systemd 托管与开机自启，区分运行验证和整机重启验证。
- `brainstorming`
- [`ask-first`](./skills/ask-first/SKILL.md)：复杂任务执行前先探索项目，只对齐高返工成本的关键取舍；源自 ByteTech 的 Ask First，支持按需并行探索，沿用已有授权，不强制文档流程。
- `code-grounded-requirements`
- [`learn-from-projects`](./skills/learn-from-projects/SKILL.md)：回看以往调研和实际使用记录，对照当前实现，判断外部项目里哪些做法值得借鉴。
- [`clear-technical-explanations`](./skills/clear-technical-explanations/SKILL.md)：社区 ASD-STE100 skill 的中文适配，保留 Strict / STE-flavored 两种文本改写模式、语义核对与默认纯文本输出。
- `daily-doc-maintenance`
- `daily-refactor`
- [`daily-record`](./skills/daily-record/SKILL.md)：按日期和项目记录本机 Agent 与飞书本人事项，先筛选本人消息再补上下文，合并文档、聊天和 Agent 的重复事实。
- `debugging-strategies`
- `diagnostic-log-debugging`
- `doc-coauthoring`
- [`research-desk`](./skills/research-desk/SKILL.md)：按研究方向冻结论文与博客全文，独立模型审阅后生成中文总结与跨篇研究；支持去重、历史资料和中断续跑，提供快捷指令内容。
- [`eli5`](./skills/eli5/SKILL.md)：用大图和少量文字生成零基础 HTML 图解；源自 [Thariq Shihipar 的上游技能](https://github.com/anthropics/claude-plugins-community/blob/863e70dc7cff21a2facc749e40a7ecd1a5d19833/eli5/skills/eli5/SKILL.md)，保留核心指令并适配 Codex 主题参数。
- [`experience`](./skills/experience/SKILL.md)：任意 Git 项目的按需经验检索与结果反馈；按仓库隔离，不依赖项目 `AGENTS.md`。
- `git-advanced-workflows`
- `grill-with-docs`
- `grilling`
- `github-pr`
- `handoff`
- `karpathy-guidelines`
- [`playwright-cli`](./skills/playwright-cli/SKILL.md)：附着 Runweave Browser 做真实页面操作与验收；CDP/隧道故障转到 `rw browser doctor/recover`，恢复后重新解析并核对原页面。
- [`product-exploration`](./skills/product-exploration/SKILL.md)：显式调用的产品探索，默认 30 分钟；只取证报告，不生成测试代码或自动修复。
- `react-best-practices`
- [`review-only`](./skills/review-only/SKILL.md)：统一计划、代码与交付目标核验；自然语言 Review 与专门入口沿用同一职责，不再叠加独立核验技能。
- [`review-agent`](./skills/review-agent/SKILL.md)：原生 CLI 的 `@review` 独立审查代发入口，复用 Backend Review 生命周期并读取真实报告；与 Reviewer 的 review-only 职责分开。
- `runweave-change-validation`
- `runweave-dev-session`
- [`quality-workflow`](./skills/quality-workflow/SKILL.md)：读取指定 Backend 的增量质量证据、持久化待处理页并更新同一归因台账；每日启用需确认配置。
- `run-test-cases`
- `shadcn`
- [`subagent-split-check`](./skills/subagent-split-check/SKILL.md)：复杂任务中按收益分派可独立交付的子任务，保留可恢复的验收记录。
- [`terminal-subtask`](./skills/terminal-subtask/SKILL.md)：在 Runweave 托管终端同一 Worktree 非阻塞派发 `codex`/`agy` 子任务、接收自动回执与多轮追问。
- `sync-branch-hard-reset`
- [`using-rw`](./skills/using-rw/SKILL.md)：Runweave CLI 入口；右侧 Browser、云桌面或 devbox 隧道不可用时，通过 `browser doctor` 诊断和 `browser recover` 恢复，并识别版本缺失及升级入口。
- `write-plan`
- `write-test-cases`

- [youtube-reading](./skills/youtube-reading/SKILL.md)：YouTube 字幕与本机识别、保守校对翻译，交付导读与完整中文正文。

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
