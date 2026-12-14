# 定时任务 CLI

`rw scheduled-task` 通过现有 Runweave profile 鉴权，操作当前 Backend 的定时任务。
创建和编辑由 `$toolkit:scheduled-task` 组织用户确认；CLI 校验文件摘要和 Backend 地址，防止确认后误用改过的请求或另一条连接。`validate-*` 只读，`create` 和 `update` 才写入。

```bash
rw auth status --json
rw scheduled-task capabilities --json
rw scheduled-task list --json
rw scheduled-task get <task-id> --json
rw scheduled-task validate-create --file /private/draft.json --json
rw scheduled-task validate-update <task-id> --file /private/patch.json --json
```

普通任务不绑定项目。`list` 可用 `--q`、`--archived true|false` 过滤；不传时返回 Backend 默认第一页。验证响应包含完整请求、SHA-256、Backend 地址、provider、启用状态以及后续 UTC 运行时间。只有当前配置通过与正式写入相同的服务校验时，`validate-*` 才成功。时间预览是验证当刻的结果；写入时会重新计算下一次执行时间。

用户核对**完整请求和目标 Backend**后，原样使用验证响应的 `sha256` 与 `backend`：

```bash
rw scheduled-task create --file /private/draft.json --sha256 <验证响应的 sha256> --expected-backend <验证响应的 backend> --idempotency-key <本次唯一 UUID> --json
rw scheduled-task update <task-id> --file /private/patch.json --sha256 <验证响应的 sha256> --expected-backend <验证响应的 backend> --json
```

创建文件是 `CreateScheduledTaskRequest`：`name`、`provider`、`prompt`、`schedule`、`misfirePolicy`、`enabled` 必填；`provider` 为 `agy` 时 `model` 必填（不支持回退默认模型，默认推荐固定模型 `gemini-4-neon-high`），其余 provider 的 `model` 及 `effort`、`continuationPolicy`、`fallback` 可选。未显式设置 `fallback` 时，定时任务与快捷指令后台运行默认启用异构模型互备（主 `agy` 在不可用、429 配额耗尽、鉴权或启动异常时自动回退 `codex`/`gpt-6.2-sol`，主 `codex` 自动回退 `agy`/`gemini-4-neon-high`；中途中断时携带前序进度提示交由备选模型核对现场后继续）；也可传入 `{ "mode": "custom", "provider": "...", "model": "..." }` 自定义备选，或 `{ "mode": "disabled" }` 关闭自动回退。所有定时任务与快捷指令后台运行均统一采用**全权执行（`full-access`）**，不再提供 `sandbox` / `auto-review` 权限分级，`capabilities.providers[]` 亦不再返回 `executionPolicies` 权限档位数组；为兼容历史持久化记录与旧客户端，请求或存储中若携带旧 `executionPolicy` 字段会被服务端静默归一化为 `"full-access"`。后台 Codex/TraeX 固定以 `--dangerously-bypass-hook-trust --sandbox danger-full-access --config approval_policy="never"` 运行，AGY 固定以 `--dangerously-skip-permissions` 运行，无沙箱且不等待交互审批，可联网并访问 Browser、模拟器和本机文件，只应使用可信提示词。Browser、模拟器、网络或 Git 不是额外配置字段，是否使用由完整提示词和对应 Skill 决定。

`schedule` 支持五种调度周期（均要求合法 IANA `timezone`）：

- `daily` / `weekdays`：`{ kind, timezone, localTime }`（`HH:mm`）
- `weekly`：`{ kind: "weekly", timezone, localTime, weekdays }`（`0`–`6`，周日为 `0`）
- `once`：`{ kind: "once", timezone, runAt }`（以 `Z` 结尾的 UTC ISO 时间戳）
- `interval`：`{ kind: "interval", timezone, everyMinutes }`（按固定分钟间隔重复，整数范围 **`15`–`1440`**，例如 `120` 表示每 2 小时；触发时刻按 UTC epoch 对齐 `everyMinutes` 倍数）

编辑文件是 `UpdateScheduledTaskRequest`：只放修改字段和从 `get` 读取的 `expectedRevision`；非 `agy` 任务可用 `null` 将 `model` 恢复默认，`effort` 可用 `null` 恢复默认（`agy` 任务不可将 `model` 置为 `null`）；`fallback` 传 `null` 可恢复全局默认异构互备。具体字段与合法范围以 Backend 的严格 schema 和 `validate-*` 结果为准。创建和更新本身不额外启动运行。

创建时保留本次 UUID 与原文件。若请求结果未知，只能用**相同文件、摘要、Backend 和 Idempotency-Key**核对或重试；新键会创建第二个任务。编辑没有幂等键：结果未知时先 `get`，核对 revision 和字段，不能盲目重复 `update`。旧 revision 返回冲突，应重新读取、整理并请用户再次确认。认证失效时沿用 `rw auth` 的 profile 刷新机制，不把 token 写入草稿或命令参数。

`--profile` 与 `--backend-port` 可指定连接；`RUNWEAVE_BASE_URL` 及 `RUNWEAVE_ACCESS_TOKEN` 也遵守现有 `rw` 规则。`--json` 输出机器可读 JSON；非 JSON 模式输出格式化 JSON。CLI 退出非零表示请求未确认成功，不能仅凭命令启动或网络发送宣称任务已创建。

## 执行目录与协议版本

Backend capabilities 的 `taskContextVersion` 为 2。新版 Web、iOS 和 CLI 在读取 Task／Run 前检查该版本，
任务的 POST／PATCH／DELETE 带 `X-Runweave-Task-Context-Version: 2`；缺失或错误返回
`409 task_context_version_mismatch`。旧项目字段、客户端 cwd 和 executionContext 均不属于普通任务请求，
提交时返回 400。不要用虚假项目 ID 兼容旧版本。

普通任务每次运行自动分配 `<scheduledTasksDirectory>/workspaces/<runId>` 私有工作目录，首次启动建立，
validate 不创建目录。`ScheduledRun.executionContext` 保存实际执行位置；原顶层 cwd／executionProjectId
已移除。自动继续和终端恢复沿用同一目录及 thread；目录丢失时拒绝恢复，不创建空目录替代现场。
软删除和归档不清理运行工作目录；当前没有自动 TTL。普通任务的 Browser 使用默认 Profile 和独立 run group，
不继承前台项目 Profile。快捷后台运行仍冻结项目／Worktree 来源，使用 project 上下文。

定时任务启动 Codex 时显式传入 `--dangerously-bypass-hook-trust`，包括后台执行、专用终端、续跑和恢复终端。
所有已启用的 Hooks 均可运行，无需逐次信任当前内容哈希；该参数不启用被停用的 Hooks，后台任务统一全权执行且免交互审批。
普通终端自行启动 Codex 不受此参数约定影响。

普通 Codex 定时任务（含立即运行，统一 `full-access` 全权执行）每轮创建新的专用 tmux 普通终端，
在线桌面自动打开；未保存编辑的离开保护仍有效，重连补发的历史事件不抢焦点。
调度器同时确认原生业务轮次完成、执行侧空闲与有效结构化结果后回收终端，不以进程仍在或退出码代替业务结果。
停止、超时和启动失败也清理本轮自有终端。停止未确认时保留终端和 `stopping` 状态，阻止同任务重入。
附属执行器已经退出且 Backend 确认记录的执行进程已不存在时，遗留的未确认停止可由巡检收束为
`failed`（`interrupted`），原提示词不会自动重放。进程仍存活或无法确认退出时保持当前保护。
用户输入或切换 Agent/对话即停止自动管理并保留终端。自动续接在新终端恢复同一 thread，
沿用原目录、模型、权限和累计预算；快捷后台运行默认 `headless` 走后台适配器，显式选择 `terminal` 时在原项目下静默创建受监督临时终端（高置信完成即关，受阻/不确定/接管保留）。
接入事实见[定时任务接入](../../frontend/docs/scheduled-tasks.md)。

需要操作仓库时在完整提示词中说明目标、规则和验收条件。所有定时任务均统一全权执行，可操作本机文件与联网，只应配置可信提示词。打开普通运行对话时显式使用原 cwd，返回的 projectId 只是实际终端的展示归属。

终端型运行出现等待 zsh 初始化超时时，可检查保留终端是否卡在交互式启动提示，
例如 Oh My Zsh 更新确认，并检查任务使用的 Shell 启动配置。

## 打开运行结果

在桌面客户端，点击运行摘要或产物中的 HTTP(S) 链接会在当前 Profile 的内置 Browser 新分组打开。
建页成功后显示终端工作区的 Browser。管理页打开失败时会留在原处，可重试或选择在外部浏览器打开。
Web 端沿用链接的新标签页行为。

## 上次阻塞的跨轮参考

普通周期任务的新一次定时运行，会读取同任务最近一次已结束运行；仅配置 revision 与原提示词未变，且上次
失败或报告 blocked/failed 时，附加有长度上限的摘要、错误、恢复建议及成果引用。要求 Agent 先用只读检查
核对阻塞，再保留已有成果、推进剩余工作；这是历史证据，不是新增授权，也不保证外部阻塞已解除。
最近一次成功或取消会停止携带更早的阻塞。缺失、损坏的历史记录不作为依据。
手动运行、一次性任务、快捷后台任务不附加此参考。同一 run 的续接仍使用原续接机制；新 run 不恢复旧 thread
或旧目录，不改变日程、权限或自动重试策略。完整历史仍从 `runs` / `run get` 查询。

## 旧项目任务的显式迁移

schema 5 移除任务项目列和旧运行字段。旧库有任务时，新 Backend 不自动升级并启动任务，capabilities
返回 enabled=false 和 migration_required 原因；其他 Backend 子系统继续工作。无旧任务的新空库直接初始化。
必须停止所有旧数据库 owner，不能让旧程序与新 schema 混用；共享数据目录由 Backend owner lock 排他管理。

```bash
rw scheduled-task migration preview --instance <目标实例> --file /private/unique-migration.json --json
rw scheduled-task migration apply --instance <目标实例> --file /private/unique-migration.json --sha256 <草稿摘要> --expected-backend <预览地址> --idempotency-key <本次UUID> --json
```

迁移命令接受全局 `--instance` 和 `--config-dir`，沿用既有实例与配置根校验；两个 POST 操作均须显式指定实例。
preview 写入新的 0600 草稿文件（拒绝覆盖），展示全部原文、原项目位置、建议描述、原状态与暂停影响，
不会写任务。用户核对完整草稿后才可 apply；如果编辑了建议描述，须重新核对该文件的 SHA-256。
提示词上限仍为 12000 字符。原文加迁移说明超限时，草稿保留完整原文，并通过 `promptWarning` 提示说明未追加；
迁移后任务仍暂停，须结合预览中的原项目路径核对和修改描述后再启用，不截断原文或放宽普通任务上限。
apply 校验源逻辑数据摘要、任务清单与 revision，queued／waiting／owner 不明或终端准备未结束时返回
migration_busy，不杀进程、不丢队列。POSIX 使用 lsof 检查旧连接；Windows 使用系统 PowerShell
以 FileShare.None 独占打开数据库及存在的 WAL/SHM 文件，连接未关闭或无法确认时拒绝。

迁移先创建私有 SQLite 一致性备份，再在一个事务转换并保存幂等回执；失败回滚，不清库。
普通旧任务保留 ID 和原文、追加已核对说明、递增 revision，全部保持暂停；不会重启日程或补跑过期 once。
旧运行保留 thread、输出、结果、通知版本和原执行上下文；快捷内部任务保留来源与去重身份，不被启用。
成功回执含 backupPath 和 `restartRequired: true`：需按既有服务生命周期重启 Backend 后使用新版任务子系统，
CLI 不自行重启服务。核对新描述与调度配置后，再按正常编辑流程重新启用所需任务。

响应未知时保留原文件、摘要、Backend 与幂等键，先核对原回执，不生成新键重复迁移。
已成功的旧创建请求由升级客户端携带新版协议头和原请求重放时，按原 hash／键返回既有任务，不新建。
回退应停新版生产者并恢复完整备份及匹配旧版程序；不能只降低 user_version，有新版数据时先保全与对账。

## 后台续接与人工回复

`continuationPolicy.mode` 为 `off` 或 `bounded`，随运行快照冻结；配置更改不修改已开始的运行。
旧任务缺省关闭，新 Web/iOS 表单在 provider 支持原会话恢复时默认开启；新快捷运行默认值见
[运行配置](./configuration-reference.md#scheduledtasksquickinputdefaultscontinuationmode)。
Backend 需确认对应 CLI 提供原生恢复能力。Codex 使用 `codex exec resume`，Agy 使用 `--resume`；不支持时拒绝开启，不降级为新对话。

自动续接沿用同一 run、thread、目录、模型与权限。仅结构化的 `continue/remaining-work`、
`wait/transient` 和 `wait/external-wait` 可以自动推进；输入、权限拒绝、未知结果、进程异常与结果缺失
保留人工入口，不把系统提示视为新授权。写操作超时先核对外部事实，不能盲目重复。

每次运行最多自动续接 3 次。新剩余工作可立即推进；等待或重复建议按 1、5、15 分钟退避，
不早于服务明确的最早恢复时间。首次可恢复结果开启 60 分钟窗口，各轮累计使用原执行时长与输出预算。
等待释放全局执行槽，同任务仍视为未结束。重启只恢复持久化的待续接；在途所有权不明时保留现场。

Web/iOS 详情可直接回复受阻事项，无需先打开终端。Backend 接口为
`POST /api/scheduled-tasks/runs/:runId/continue`，要求 `expectedRevision` 和 `Idempotency-Key`。
带 `reply` 时记录真实用户原文，允许未归档、未被终端接管且有原会话的 failed/cancelled 运行重新入队；
沿用累计预算，不消耗或重置自动续接次数。重复请求不重复执行，旧 revision 或同 key 不同回复拒绝。
`recovery.confirmation` 只承载明确动作与范围；“允许并继续”发送该事项的完整确认，泛泛“继续”不能扩大授权。
CLI 创建与编辑任务不等于已发送运行回复，也不自动启动一次运行。

停止、后台领取和终端接管互斥；已有终端绑定不能自动拉回后台。终端内任意后续 final 不回写原任务结果。
等待期间不发送终态通知，最终通知按 run ID、resultRevision 和订阅去重。
验收合同见 [后台续接](../testing/scheduled-tasks/continuation.testplan.yaml)，
接口与策略以 [Backend 路由](../../backend/src/routes/scheduled-tasks.ts)、
[续接规则](../../backend/src/scheduled-tasks/continuation.ts) 和
[共享合同](../../packages/shared/src/scheduled-tasks/index.ts) 为准；文档检查不代表实际恢复或跨端验收通过。

## 按需运行与输出

以下命令操作已有定义或运行，沿用 Backend 的队列、预算、revision 和幂等语义，不另建执行器：

```bash
rw scheduled-task list --cursor <cursor> --limit 50 --json
rw scheduled-task run start <task-id> --idempotency-key <本次唯一 UUID> --json
rw scheduled-task run list --task-id <task-id> --limit 50 --json
rw scheduled-task run list --source quick-input --project-id <project-id> --json
rw scheduled-task run get <run-id> --json
rw scheduled-task run output <run-id> --cursor <cursor> --json
rw scheduled-task run stop <run-id> --json
rw scheduled-task run continue <run-id> --revision <get 返回的 revision> --reply-file /private/reply.txt --idempotency-key <本次唯一 UUID> --json
rw scheduled-task run open-terminal <run-id> --json
rw scheduled-task run archive <run-id> --json
```

列表和输出按响应游标续读；`run list` 必须指定 `--task-id` 或 `--source quick-input`，
两者不能同时提供。`--project-id`、`--finished-since` 只用于快捷指令运行列表。
`start` 返回已接受的 run，不代表执行完成；`stop` 返回停止请求，不代表子进程已退出。
`continue` 的 `--reply-file` 可省略，提供时保持文件原文，Backend 继续执行原会话；
不得将 Agent 自拟文字冒充用户回复或授权。结果未知先读取同一 run，禁止换新幂等键盲目重放。
`open-terminal` 只准备或恢复终端，检查 `attachmentState`，不承诺切换桌面当前页面；
不会覆盖已改作其他用途的终端绑定。`archive` 仅支持已结束的快捷指令运行。

快捷指令通过以下命令创建、发现并执行：

```bash
rw quick-input create --title '研究一次' --text-file /absolute/path/research-prompt.txt --background-runtime headless --client-import-id <本次导入的UUID> --json
rw quick-input update <input-id> --text-file /absolute/path/research-prompt.txt --background-runtime terminal --expected-updated-at <读取到的updatedAt> --json
rw quick-input list --project-id <project-id> --kind pinned --limit 50 --json
rw quick-input run <input-id> --project-id <project-id> --expected-updated-at <list 返回的 updatedAt> --idempotency-key <本次唯一 UUID> --json
```

`quick-input create` 创建全局固定指令，正文从 UTF-8 文件读取，默认 `--mode line`、`--background-runtime headless`（可选 `terminal`）；还支持
`codex_slash_command` 和 `prompt_paste`。同一次导入重试必须沿用 `--client-import-id`，Backend
返回已有记录，不覆盖其后续人工修改；保存后核对返回的正文和模式。该命令不执行指令，也不创建定时任务。
`quick-input update` 支持修改正文（`--text-file`）和/或默认后台运行方式（`--background-runtime`），要求 `--expected-updated-at`；版本冲突时保留当前记录，不擅自覆盖或重试。

`quick-input run` 要求原指令版本和精确项目身份，可选 `--background-runtime headless|terminal` 覆盖单次运行方式；模型沿用当前 Backend 已配置的
后台默认配置，执行统一采用全权模式；CLI 不隐式修改指令或任务定义。运行结果继续用上面的 `scheduled-task run` 命令读取。

桌面和 Web 的快捷指令按钮显示当前 Backend 未归档的进行中运行数量，包含排队、运行、停止中及已安排
续接的等待项。读取失败时显示问号；需要人工处理的记录可从背景任务列表打开。
