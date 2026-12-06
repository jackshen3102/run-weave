# 实例配置 CLI

统一配置实现位于 `packages/config-node`，跨端合同位于
`packages/shared/src/configuration`。已有实例可能仍需从旧来源迁移，以目标实例实际状态为准。

正式实例默认使用 `~/.runweave/settings.yaml`；测试实例使用
`~/.runweave/dev-sessions/<id>/settings.yaml`。文件为 YAML 1.2 单文档，目录必须为
0700，配置及备份为 0600。旧 `config.json` 仅作显式迁移来源，不与 YAML 同步。

字段含义与约束见 [配置字段参考](./configuration-reference.md)；Agent 操作闭环见 [服务管理](./service-management.md)。

## 查询

```bash
rw config path --instance stable --json
rw config keys --json
rw config show --instance stable --json
rw config explain backend.server.port --instance stable --json
rw config validate --instance stable --json
rw config doctor --instance stable --json
rw config status --instance stable --profile local --json
```

`path` 默认只输出文件路径，`--json` 同时返回实例身份与配置根。其他配置命令默认输出可读的结构化结果，脚本可显式使用 `--json`。`show` 只输出脱敏值。`keys` 列出注册字段的类型、敏感标记、远程修改权限、生效方式及共享的枚举、范围、路径、origin 与成组凭据约束。特殊与消费者额外约束见字段参考。
`doctor` 额外列出当前权威 YAML、发现的旧来源文件、父进程里存在的旧环境键名和 cwd 中是否有 `.env`；不读取或输出旧环境值。键名只表明检测到潜在迁移来源，不能据此断定运行时的端口等启动上下文也被忽略。
无目标只读查询默认定位 Stable；来自 Dev Session 的冲突上下文会被拒绝。

`explain <key>` 使用与运行时 `get` / `setting` / `settingText` 相同的解析规则，报告单个字段的
保存值、解析值、来源、所属模块和生效方式。显式值优先，缺失或 `null` 使用字段目录中的固定
默认值；`false`、`0`、空字符串和空数组保留原值。默认值只在读取时解析，不回写 YAML。
固定默认值优先于调用方 fallback；域校验失败时不使用默认值掩盖错误。

`resolved.source` 为 `saved`、`default`、`unset`、`consumerDefault` 或 `invalid`。
`consumerDefault` 表示依赖宿主、平台或业务上下文，由消费模块继续解析；输出 `default.rule`
说明规则，不猜测最终值。动态规则与 `ConfigurationDomain.read()` 的原始编辑快照保持原有行为。
敏感字段只报告 `configured`，不输出内容；域无效时给出字段问题并以非零状态退出。
此命令只读本地文件，`application: notObserved` 明确表示没有观测运行中进程，不能据此判断已生效；
运行时仍按启动或成功重载的快照读取，保存新值不会提前改变旧快照。

运行状态面板中的“当前连接电脑的配置”复用同一解析规则，分别显示已保存配置的取值、来源和
当前进程采用值。输入框保持原始保存值，“恢复默认”只在提交时写入 `null`，不会把默认值固化。
尚未收到所属模块的应用记录时显示“尚未确认”；重载失败保留先前采用值。
该状态不代表其他进程已应用或业务连接已验证可用。旧服务没有字段来源时保留原有域状态展示。

## 写入

所有写操作必须带 `--instance stable|<dev-id>`。`--config-dir` 只能是绝对路径；
Dev 路径必须与该实例目录一致，已登记 Stable 根不能通过另传目录绕过。
Dev Session 终端里的绑定 `rw` 会先校验会话身份，再代入本实例目标；进入嵌套
`zsh -l` 后仍使用该入口。绕过绑定入口的命令须自行指定 `--instance`，绑定目标
与显式目标不一致时拒绝。

```bash
rw config set terminal.defaultShell.command --value-file /private/path/value.json --instance stable
rw config import --file /private/path/settings.yaml --instance stable --dry-run
rw config import --file /private/path/settings.yaml --instance stable
rw config import-env --instance stable --dry-run
rw config reload --instance stable --profile local --json
```

`set` 的值文件是单个 JSON 值，例如字符串 `"/bin/zsh"`；`--value-file -` 从 stdin 读取。
完整配置文件使用 YAML。不要把凭据直接写进命令行或共享文件。
并发编辑者可同时传 `--expected-revision` 和 `--expected-digest`；任一不匹配都会拒绝写入。
即使手工编辑只改变注释、没有改变 revision，摘要冲突也会阻止覆盖。

`import-env` 是显式的一次性导入，运行服务不会继续把这些业务环境变量作为配置来源。
同一字段的多个旧别名值不一致时拒绝导入。远端写入和认证操作还会核对 Backend 实例握手。

保存成功报告 `savedRevision` 和 `restartRequired`，不代表运行中的消费者已经加载。
`reload` 通过当前 profile 调用 Backend，由各消费者分别报告 appliedRevision、error、
unconfigured 或 restartRequired。坏文件保留原件，不自动生成替代配置。

## Claude Code 原生引用与能力

`agents.claude.binary` 只接受可执行文件绝对路径或 PATH 中的程序名，不能包含启动参数；
`agents.claude.configDirectory` 是 Claude 自有目录的绝对路径引用，缺省使用原生
`CLAUDE_CONFIG_DIR` 或操作系统用户目录下 `.claude`。会话根从其 `projects` 子目录派生。
两项只允许实例本机修改，重启后采用；不会更换默认 provider、写入 Claude 设置或复制账号凭据。
新增可选域兼容版本 1 配置，无需写盘迁移；显式环境导入仍通过既有 `import-env` 入口。

登录后的 `GET /api/agent-capabilities` 不接受客户端命令或路径，返回固定原因码及逐项能力。
原生版本和登录探测成功只表示 CLI 可用，不证明模型调用、Hook、会话就绪或交互已验证；
Claude 的操作能力仍为 `unavailable / integration_unverified`。`unsupported` 与暂不可用分开表达，
不能将未接通的 Runweave adapter 宣称为上游不支持。既有 provider 的操作入口和默认值不变，
具体操作仍重新核对当前目标。合同入口为 [共享能力类型](../../packages/shared/src/agent-capabilities.ts)。

Claude 的正文、生命周期与通知分别接入；受管操作能力仍以接口返回为准：

- [原生正文阅读](../architecture/terminal-code-preview.md)按当前 pane 的真实进程和 session 定位只读记录；
  可读不表示已完成受管 prepare/resume，也不能代替生命周期证据。
- [原生 Hook 生命周期](../architecture/terminal-state.md#运行限制)按主进程代次与 session 更新状态；
  仅探测到前台进程仍为 `agent_starting`，`Stop` 不推导 idle，须等待同代次原生空闲确认。
  Windows 祖先退出或 PID 复用的身份边界也以该合同为准；源码接入不代表各平台均已验收。
- [飞书完成通知](../architecture/terminal-completion-notifications.md#claude-原生空闲确认)等待同代次的原生空闲确认，
  不改变 TerminalState，也不启用 Claude 桌面通知或声音。
- 结构化问答与权限回传、实时模型设置、fork、旁聊、后台任务和内部 Agent 的 Claude 接入仍未开放；
  原生 CLI 能执行相应命令不能代替产品 adapter、权限边界和跨端验收。

不把 Codex 执行权限机械映射为 Claude 权限模式，也不通过默认 bypass 补齐缺失能力。
现有任务、默认 provider 和活跃会话保持原归属；后续接入须分别核对平台、版本和实际执行策略。
验收入口与未完成边界见[Claude 集成验收](../testing/README.md#claude-code-集成验收)。

## Antigravity CLI 凭据环境与 Agent 配置预设

`agents.agy.authMode`（默认 `"inherit"`）用于统一消除桌面启动 Backend 与 SSH 终端混用时的
AGY 双态凭据错位（`Antigravity CLI #1336`）：

- `"inherit"`：保留进程既有环境变量；若存在非空 `SSH_CONNECTION`、`SSH_CLIENT` 或 `SSH_TTY`，生效凭据源为 `ssh-token`，否则为 `keychain`。
- `"keychain"`：启动模型目录探测、配额读取与受控终端会话时显式剥离 `SSH_CONNECTION`、`SSH_CLIENT`、`SSH_TTY`，强制走系统钥匙串。
- `"ssh-token"`：当前环境缺少上述 SSH 会话变量时注入 `SSH_CONNECTION=runweave`，统一读取本机 token 文件。

探测响应（`GET /api/agent-model-catalogs`、`GET /api/agy/quota`）返回当前 `authMode` 与生效分支 `effectiveAuthSource`，不读取、复制或持久化任何原生凭据内容。

`agents.profiles` 在实例 `settings.yaml` 中声明人机共用的轻量命名预设（最多 24 条），每条包含唯一 `id`（`^[a-z0-9][a-z0-9_-]{0,39}$`）、`label`、`provider`（`codex` 或 `agy`）及可选 `model`、`reasoningEffort`、`notes`（不超过 280 字符的适用场景说明）。`agents.defaults.codeReviewProfileId` 可指向其中一条已声明预设作为独立代码 Review 的默认选项；断链引用会被 `rw config validate` 静态拦截（`CONFIG_AGENT_PROFILE_NOT_FOUND`）。`agents.defaults.codeReviewHeterogeneous`（默认 `false`，支持热重载）在未显式指定预设/Provider 且未配置 `codeReviewProfileId` 时，启用按来源终端实时运行 Agent 的自动异构互审（Codex ↔ AGY，均使用裸目标 Provider）。

```bash
rw agent-profile list --instance stable --profile local --json
rw agent-profile list --refresh --instance stable --profile local --json
```

`GET /api/agent-profiles` 与 `rw agent-profile list` 对照 `AgentModelCatalogService` 实时返回每条预设的 `availability`（`available`、`provider_unavailable`、`model_unavailable`）及 `notes` 说明；当所选模型在当前登录账号目录不可用时明确标记 `model_unavailable` 并在受控任务/独立 Review 启动时拒绝执行（`409 model_unavailable`），绝不静默篡改或回退用户保存的模型字段。对应行为验收见 [AGY 预设与受控任务及独立 Review 验收](../testing/terminal/agy-profiles-and-task-review.testplan.yaml)。

桌面/Web 的所选电脑设置可编辑 Agent 预设、调整排序并选择独立 Review 默认项。Worktree 启动配置可把当前模型与推理设置存为预设。额度面板在数据满足预测条件时显示预计耗尽时间或重置时的估计余量，结果随消耗速率变化。[额度预测合同](../../packages/shared/src/app-server/agy-quota.ts)

## 默认终端 Shell

`terminal.defaultShell.command` 和 `terminal.defaultShell.args` 都可不设置，缺失或 `null`
使用执行电脑的系统默认。macOS/Linux 优先选择账户登录 Shell，再尝试 `$SHELL`、
`/bin/bash`、`/bin/sh`，跳过不可执行文件；Windows 优先使用 `ComSpec`，不可用再尝试
PowerShell、cmd。Windows 的系统命令解释器不等同于 Windows Terminal 的默认 Profile。

`command` 是一个可执行文件绝对路径或 PATH 中的程序名，参数独立保存在字符串数组 `args` 中。
未设置参数时保留现有规则：bash/zsh 使用 `['-l']`，其他程序使用空数组；显式 `[]` 不加参数。
只设置参数时使用系统 Shell。普通新建、分屏和 Worktree Worker 共用该配置，单次请求指定
command 时不继承配置中的 args；只覆盖 args 时保留电脑默认 command。

保存并 reload 后仅影响后续创建，重连活着的进程不重新选择 Shell，已有 Shell 重建仍使用
保存的启动配置。配置的默认程序不存在时使用系统默认；已启动的进程仅在识别为交互式 Shell 且一秒内
非零退出时允许回退一次，同时替换 command 和 args。一次性命令（如 `sh -c`、PowerShell
`-Command`）、脚本和未知程序不按交互 Shell 自动回退，保留原退出结果。

tmux 的 prompt 集成与失败回退分开判定：bash 使用 `--rcfile <文件>` 或
`--init-file <文件>` 启动交互 Shell 时仍注入命令和目录 hook，不把配置文件路径当成脚本入口。
这不放宽自动回退资格；脚本、`-c` 命令及显式 stdin 模式继续保留原有判定。
用户启动文件自行覆盖 `PROMPT_COMMAND` 的情形不由这一兼容处理接管。

普通 PTY 收到输入后停止自动回退。Windows PTY Host 在交付可回退的新会话前等待启动窗口结束，
发生进程替换时，已接受但未写完的输入失败为 `HOST_PROCESS_CHANGED`，不能继续写入新 Shell；
新的输入操作仍可使用回退后的 Shell。tmux 新建和分屏在交付前检查启动结果，确认失败后才
切换系统 Shell，返回实际启动配置并提示；不会因探测超时或权限错误重放启动命令。

配置格式错误会拒绝保存，不验证或执行用户启动脚本。Shell 文件名统一识别 `.exe` 后缀。
Windows zsh 通过同安装目录的 `cygpath.exe` 转换集成脚本与用户配置路径，目录上报转换为
原生 Windows 路径；转换失败记录警告并保留基础终端。MSYS2、Cygwin、WSL 仍需分别做真机验收。

## 全新 Stable 初始化

只有确认此操作系统用户从未有过需要保留的 Runweave 身份和数据时，才执行：

```bash
umask 077
$EDITOR /private/path/new-runweave-auth.json
rw config init --instance stable --auth-file /private/path/new-runweave-auth.json --dry-run --json
rw config init --instance stable --auth-file /private/path/new-runweave-auth.json --confirm-new-install --json
```

认证文件只含 `username` 与 `password` 两个字符串，必须为本用户拥有的 0600 普通文件；
密码至少 16 个字符。工具生成独立 JWT 密钥并保存到 YAML，不在输出中展示凭据。
初始化成功后删除这份一次性输入文件；运行服务只读取 settings.yaml。
预览展示目标路径和脱敏字段，不写入；提交只允许创建尚不存在的 Stable 文件，
已发现旧 CLI、分享、飞书或历史 Browser Profile 身份数据时拒绝并提示使用 `migrate`。
其他旧 Backend/Desktop 数据须先通过迁移草稿选定来源；`--confirm-new-install` 表示操作者
已核对这些来源并确认可以建立全新身份。Desktop 首启也会检查同一实例文件；发现旧来源时只提示迁移，真正全新安装才展示本机初始化表单。Desktop 首启交互仍需独立测试用户的安装态验收。

## 迁移

本节命令用于旧 JSON / 环境文件导入，不是发行版本之间的配置迁移链。
逐版本迁移、仅保留目标结构及失败恢复的约定和实施状态见
[配置版本与升级迁移合同](../deployment/configuration-upgrades.md)。

```bash
rw config migrate --source-manifest /private/path/sources.json --instance stable --dry-run --json
rw config migrate --source-manifest /private/path/sources.json --instance stable --json
```

来源清单是数组，每项包含绝对 `file`、目标 `domain`、`format: json|env`。
同一域不同来源必须先明确选择，不自动拼接凭据。迁移保留私有来源备份，并把来源摘要和
迁移标记写入同一个 YAML 提交；已迁移域再次执行不会重新读取旧来源。

认证迁移保留所选旧 Backend 的用户名、密码和 JWT 密钥，包括已有的 `admin/admin`，
不强制轮换凭据或使登录会话失效。未迁移的新 Stable 身份仍拒绝 `admin/admin`，
所有未迁移的新身份仍拒绝内置默认 JWT 密钥。
旧模型文件的 `config: null` 表示尚未保存角色设置；迁移保留默认选择，不导入模型目录缓存。

默认仅发现当前配置根下的旧 CLI `config.json`、`snapshot-share/publish.env` 和
`feishu_notify.env`。通过 `--backend-profile <绝对目录>` 选择认证、推送和模型配置的
旧 Backend profile，通过 `--desktop-data <绝对目录>` 选择桌面认证、隧道、浏览器和伴随窗口来源。
选择 Backend profile 时还会保留原数据库、终端、日志等存储路径，不移动数据。
Dev 来源必须位于自身目录，显式 `--source-manifest` 也会按实例归属校验；
Stable 迁移拒绝 Dev Session 与历史 Beta 目录中的来源，需分别保留或归档这些测试数据。
同域来源冲突需要使用来源清单明确选择，不能自动挑最新文件。
其他域须提供归属明确的来源清单，默认发现不等于全仓迁移完成。

发布产物声明支持的 YAML schema 和域版本。受管安装/回退在切换程序前检查兼容性；
缺少声明的旧程序不能直接用作新 YAML 的恢复目标。该检查不会恢复或覆盖配置文件，
也不能约束用户手工运行历史二进制。

## 发行版本之间的配置升级

`migrate` 导入旧来源；`upgrade` 使用当前 CLI 随包交付的版本迁移链，将已有 YAML 升到
该程序要求的目标结构。当前正式结构仍为版本 1，无需转换时不写文件、不增加 revision。

```bash
rw config upgrade --instance stable --dry-run --json
rw config upgrade --instance stable \
  --expected-revision <preview-revision> --expected-digest <preview-digest> --json
```

预演输出源/目标版本、步骤及变化字段名，不输出配置值；执行必须携带预演的 revision/digest。
结构变化只能在所有配置消费者停止后提交，持有 owner 锁的实例会拒绝迁移；未登记的消费者
须另行确认停止。独立命令不负责停服、切换程序或启动服务。纯服务端使用
`rw server update --version X.Y.Z --dry-run` 预检，再使用受管更新统一协调服务与候选包迁移。

迁移备份位于 `config-backups`，恢复回执为 `config-upgrade.json`。未来版本、链缺口、校验错误
和并发编辑会拒绝写入。中断后先重新预演；已提交的转换不会重复执行。
恢复旧结构需使用支持该结构的配套工具及备份，新 CLI 不承担逆向转换。

## 显式恢复备份

```bash
rw config backups --instance stable --json
rw config restore <backup-id> --instance stable --dry-run --json
rw config restore <backup-id> --instance stable \
  --expected-revision <preview-revision> --expected-digest <preview-digest> \
  --expected-backup-digest <preview-backup-digest> --json
```

预览只列出变化字段、源/目标 schema 和摘要，不输出凭据值。执行时必须携带预览中的三个
版本参数；当前文件或备份在预览后发生变化就拒绝恢复。备份只能来自本实例私有备份目录，
且必须通过当前工具的 schema 与域版本校验；不能传任意外部路径或跨实例备份。

恢复保留备份中的配置和注释，将 revision 单调递增，并把恢复前的完整文件另存为私有备份。
即使当前文件使用较新的整体 schema，也只检查身份和版本元数据来生成恢复预览，不解释其
未知业务字段。语法已损坏、无法核对身份的当前文件仍拒绝自动恢复，原件保留。
恢复结果是待重启；它不会自动切换二进制或启动服务。继续使用受管更新入口核对目标程序兼容性。

## 验收边界

配置存储、首次启动、运行生命周期、安装态和 YAML 编辑分别使用
[存储](../testing/platform/global-configuration-store.testplan.yaml)、
[首次启动](../testing/platform/global-configuration-bootstrap.testplan.yaml)、
[生命周期](../testing/platform/global-configuration-lifecycle.testplan.yaml)、
[安装态](../testing/platform/global-configuration-installed.testplan.yaml)和
[YAML](../testing/platform/global-configuration-yaml.testplan.yaml)测试计划取证。
格式校验、构建、安装、启动、实际消费配置、升级和整机重启是不同证据；已安装 Stable 的迁移和完整生命周期验收尚未完成，不能由源码或隔离环境通过推定。
