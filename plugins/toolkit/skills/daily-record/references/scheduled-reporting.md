# 多机器使用同一 Daily Record 定时任务

每个 Runweave Backend 使用同版 Daily Record Skill 和任务提示词，只读取所在机器的数据，主动上报随记。Mac 可启用本机 Agent、飞书工作消息，devbox 只启用本机 Agent；不需要 Mac 发起 SSH 采集，也不增加采集 daemon。当前不做跨机器自动语义合并。

新增来源遵循[统一来源适配器合同](../../../../toolkit/skills/suiji/references/source-adapter.md)。新批次按来源输出 adapter-receipts.json，保留条目原生身份、内容版本和发生时间；某 provider 或飞书读取失败只影响该来源，不中断其它来源。原服务覆盖回执、来源生效区间和导入幂等规则继续沿用。

## 前置与配置

已有本机任务时，先在 `~/.runweave/daily-record/` 中查找 `*-job.json`；只有一个任务配置时复用它，多个候选时核对当前机器及来源，不能猜测目标。沿用该配置中的日期、来源、collector、随记目标和状态目录，不重新初始化。执行相邻 `scripts/job.py` 前选择本机 Python 3.9+；macOS 优先使用 Homebrew 的 `python3`，并将 `~/.bun/bin` 和 Homebrew 的 `bin` 加入子进程 PATH，保留原 PATH。

本机需要 Python 3.9+、Node.js 22、同版 `@runweave/daily-record` 构建产物、配套 suiji Skill 和非交互式 Agent 登录。飞书启用的节点另需已授权本人身份的 lark-cli；关闭飞书的节点不检查这个依赖。飞书聊天只采本人发送消息及选定相关回复，文档默认不采。

配置、状态及凭据保存在用户私有目录，目录 0700、文件 0600，不提交 Git。示例中的绝对路径、ID 和首次日期必须替换为实际数据：

```json
{
  "schemaVersion": 1,
  "producerId": "固定的本机UUID",
  "sourceNamespace": "daily-固定的本机UUID",
  "startDate": "2026-10-24",
  "timeZone": "Asia/Shanghai",
  "stateDir": "/absolute/private/daily-state",
  "collectorArgv": [
    "/absolute/node",
    "/absolute/browser-viewer/packages/daily-record/dist/cli.cjs"
  ],
  "sources": {
    "localAgent": { "providers": ["codex"], "home": "/absolute/user-home" },
    "feishu": { "enabled": false, "channels": "messages" }
  },
  "projectAliases": {},
  "suiji": {
    "configPath": "/absolute/private/suiji.json",
    "tokenFile": "/absolute/private/suiji.env",
    "autoPublish": false
  },
  "maxDaysPerRun": 7
}
```

Mac 的 feishu 改为 `{"enabled":true,"channels":"messages","accountScope":"固定的本人账号范围ID"}`。首次验证过的本人 openId 保存到状态，以后账号变化拒绝继续；别把飞书配置复制到 devbox。来源开关、首次日期、机器身份和随记目标被状态绑定，变更会拒绝静默继续；迁移需保留原状态、事项映射和 outbox，不能通过换 ID 来重试。

`home` 指定时忽略继承的 provider HOME 环境变量；省略时沿用本机原生目录。`providers` 明确列出实际需要采集的 Codex/Pi/Claude/Trae/AGY，未启用来源不产生不可用回执。已有任务增量追加新 provider（例如 `agy`）时，先在随记服务端登记对应 `agent:<producerId>:<provider>` 来源及 `effectiveFrom`，再在新配置中追加该 provider 及可选 `sources.localAgent.providerEffectiveFrom`（默认 `startDate`），并通过 `job.py migrate-sources --config <旧配置> --next-config <新配置> --dry-run` 核对后应用，保留原历史状态与事项映射。

## 旧浏览来源迁移

浏览不再进入工作日报。旧 sources.browser/materials 配置先运行
`job.py isolate-work --config <私有配置> --dry-run`，检查后以同参数去掉 dry-run。
入口备份原配置、状态和冻结请求；结果未知时只核对服务端原回执，不重发旧工作 payload。
迁移后用新 Agent 上下文和 work 领域凭据，随记连接指定 `mcpPath:"/mcp/work"`。
已登记来源的有效区间由服务端 browse-cutover 在切换日关闭，历史回执保留。
独立浏览配置见 [browse-record](../../browse-record/SKILL.md)。

## 随记来源登记

随记 schema 11 提供 `features.workSources`。先在管理员环境登记每个预期来源，再启用任务；使用 `MIGRATION_DATABASE_URL` 的既有管理员进程，不给 API 迁移凭据。`pnpm --filter @runweave/suiji-server work:sources register` 从 stdin 接受：

```json
{
  "ownerId": "实际owner UUID",
  "sourceScope": "agent:固定的本机UUID:codex",
  "producerId": "固定的本机UUID",
  "sourceNamespace": "daily-固定的本机UUID",
  "name": "Mac Codex",
  "effectiveFrom": "2026-10-24",
  "effectiveTo": null
}
```

Mac 飞书另登记 `feishu:<accountScope>:messages`，producerId/sourceNamespace 属于 Mac；同一 sourceScope 的生效区间不可重叠。每个 provider 各自登记。容器管理员入口为 `work-sources register|list|stop`；list 的 stdin 为 ownerId/from/to，stop 为 ownerId/sourceScope/effectiveTo。结束日期不含当天，停用不能早于上海今天，不能追溯消除缺报。

每日 coverage 对照有效登记：全部来源 complete 才完整；未上报来源和 partial/unavailable 均不完整；未登记旧日期为 unknown。显式日期范围最多 366 天，包括全无事实的缺报日期。`suiji.py work-sources --from ... --to ...` 只读查看预期来源、实际回执和 missingScopes。

## 共用任务的执行步骤

由现有后台 Agent 执行以下操作。脚本本身不调用模型；Agent 负责阅读和事实语义核对。任务已启用 autoPublish 时，自动导入已获授权，无需每天重新确认。

1. 取得本次真实 run ID、thread ID 和 **Agent 进程 PID**。thread ID 可来自当前 Agent 上下文或明确环境身份，不能伪造；owner-pid 不是即将退出的临时 shell PID，也不是其他终端进程。不能取得这些身份时报告 blocked。
2. 没有待恢复的 active 批次时，prepare 会先按本机增量索引复核最近 7 天已经完成的本机日志输入。
   输入未变的日期保持完成，不创建新整理批次；补写、修订或删除导致指纹变化时重新排入。
   来源失败不推进成功指纹，也不能把当日当作完整空日。指纹只在原发布回执独立读回确认后保存。
   升级前没有指纹的最近 7 天会重新核对一次；超过 7 天不自动回看，需显式安排历史回查。
   飞书发现流程沿用原配置；此索引回溯仅覆盖本机原生日志。屏幕来源继续使用原有日期修订复核。
   运行 `python3 scripts/job.py prepare --config <配置> --run-id <真实ID> --thread-id <真实ID> --owner-pid <Agent PID>`。首次从 startDate 到昨天选择最早未完成日，最多 maxDaysPerRun 天。返回 batch 路径、generation、材料模板、旧事项映射和剩余日期。
3. 后续命令均传 `--config`、`--batch`、`--run-id`、`--generation`。若 next 为 reconcile，先恢复原 pending 导入，禁止重新整理或新建请求。
4. `job.py review` 按 `--offset`/`--limit` 分页列出材料和预览。对消息逐条 `job.py read --id <材料ID>`；长正文用返回的 nextOffset 续读。read 记录连续读取位置，预览不算阅读全文；validate 要求全部用户/助手消息及被引用工具证据已读。
5. Mac 对实质飞书事项按需 `job.py context --date YYYY-MM-DD --message-id <已发现的本人消息ID> [--minutes 30]` 补回复，随后读取新增材料。上下文失败将该来源记 partial；消息快照变化时重新采集，不能混合两个版本。此命令仍只读聊天。
6. 从 facts.template.json 写一个 0600 的 facts.json，保留 batchId/generation/evidenceHash/days。每个日 items 形式如下。引用来自本批材料 ID；eventKey 可省略，由脚本在首次校验时分配并持久复用。已有关联项会从证据身份匹配旧键，拆分/合并有歧义时拒绝。

```json
{
  "title": "讨论每日记录方案",
  "statement": "讨论了本机与devbox分别采集并上报的方案。",
  "status": "discussed",
  "project": null,
  "sourceIds": ["从本批review取得的真实材料ID"]
}
```

7. `job.py validate --facts <facts.json>` 校验材料摘要、已读记录、日期、事实状态、项目归属、稳定身份与单日限制，生成不可变 export.json。原生来源项目复用材料中的名称或配置的明确别名，跨仓库事实 project 为 null。飞书事实项目需语义核对，不按群名猜测。
8. `job.py publish` 只发送 validated 导出，先持久化冻结请求，再复用随记 prepare/import/回读。每包最多 100 条/200 KiB，按完整日期分包；单日超限拒绝，不截断。禁用 autoPublish 时拒绝写入，保留本地产物。
9. 检查 confirmedDays、remainingDays 和 complete。partial 日即使已导入仍待补采；预算耗尽报告剩余工作，使用现有任务续接或下次调度继续，不报告全部成功。

空日只在实际请求范围完整且没有事项时说明该范围无记录。构建、部署触发、Agent 自述与独立验证分别保留；verified 必须有当天工具回执。服务不做语义真实性判断。

## 中断、补采与上传恢复

`job.py status --config ...` 只读返回逐日状态、批次和实际来源回执，不联网。先查 pending，再处理新日期。服务端完整来源诊断使用上述 work-sources 命令。

所有者仍活动时，另一进程或 run 的接管返回 BUSY。自动续接会沿用 run ID，但启动新的 Agent 进程；取得本轮真实 PID 后，prepare 也必须显式给 `--recover-run-id <原run ID>`。跨 run 恢复使用同一规则：核对原进程 PID 和开始时间，确认它已退出后接管，批次代际递增；旧代际的提交会被拒绝。同一所有者重试 prepare 不增加代际。

接管保留材料、已读进度、事项映射、已校验导出和冻结请求。未校验草稿须对照返回的模板更新 generation/evidenceHash，再校验；pending 请求先原样 reconcile，不能重新整理。只有需要补采且没有 pending/已发送日期时，才显式用 `--recollect` 在新代际目录采集；不得覆盖旧材料或丢弃冻结导入。

`job.py reconcile` 仅恢复本批次原请求；也可使用配套 `suiji.py --config ... --env-file ... work-reconcile --request <冻结请求> --job-config <任务配置>`。只允许保护配置中显式 autoPublish 的工作事实导入，同一键、目标和参数最多调用 3 次；收到幂等原回执后独立回读。超时仍未知则保留 outbox，不换键，不处理该流后续包。收到明确 WORK_FEED_CHANGED 才允许重新读取核对并准备，最多连续冲突 3 次。手动 retry 和其他笔记/待办写操作不获得自动重试能力。

成功回执在删除待确认请求之前持久保存，防止进程在“服务成功、本机记账未完成”之间退出后丢失结果。人工改过的字段及人工清空项目继续受现有导入保护。

本功能记录自身 thread ID 并在后续本机采集中排除，不排除其他真实后台开发。它不生成飞书文档或发送消息，不把自己产出的记录再次采作新工作。

## 安装定时任务与验证

使用 [共用模板](scheduled-task.template.json) 渲染两份实际 Backend 配置。替换占位后先通过现有 scheduled-task Skill/CLI 验证完整草稿，用户确认再创建；模板文件本身不可直接提交。两端提示词相同，配置路径指向各自本机文件；配置和时刻不是源码里的固定默认值。

先验证真实 Mac/飞书和真实 devbox 的手动执行，再观察一次真实 scheduledFor 的到点运行。服务已部署不证明采集器、凭据、模型登录或非交互 PATH 可用。本地成功不能冒充实际 devbox 或真实飞书验收。

[上报验收合同](../../../../../docs/testing/skills/daily-record-reporting.testplan.yaml) 与 [随记导入合同](suiji-work-records.md) 分别验证采集和写入。集成验证入口为 `pnpm --filter @runweave/suiji-server exec tsx scripts/verify-reporting.ts <隔离PostgreSQL18端口>`，只创建并清理随机临时数据库，不读取真实聊天。

停用仅禁用已有两个任务，保留本地状态/outbox/成功事实；必要时按生效日期停用来源。不删除用户原始对话、不重置机器或事项身份、不执行破坏性数据库回退。

## 屏幕事项来源（可选，默认关闭）

仅 Mac 配置可增加 `sources.screen`：`enabled`、`effectiveFrom`（上海日期）、
`expectedDeviceID` 和 `exporterArgv`。后者固定为已部署 CLI 的绝对可执行文件路径加
`screen-recording analysis export --instance stable`；job adapter 附加日期和私有新输出目录。
使用原 `migrate-sources --next-config ... --dry-run` 核对，再用同入口应用；存在未结束批次
时先恢复，不手动删 ledger/outbox。producerId、namespace、任务身份、旧来源及 03:00 调度不变。

服务须声明 `workScreenTimeline=true`，注册 scope
`screen:<producerId>:<deviceID>:observed`。生效日前不要求该来源；冻结导出校验设备、日期、
快照版本、内容哈希与文件哈希，跨页未读完或缺口不能标完整。只发布稳定 card/matter 引用与
摘要。确认独立回读后保存已消费 revision；prepare 补查最近七天的日期修订，同事实沿旧键更新。
安装态 CLI、Skill 和 collector 需分别部署；源码修改不表示线上任务已升级。本期隔离实现验证
不授权更改用户实际任务、迁移个人来源或发布真实随记。

### 已退役的素材工作来源

不再启用 `sources.materials`、登记 materials 工作来源或生成 materialResults。
与旧 browser 来源相同，使用 `isolate-work` 保留备份、核对未知原请求并隔离旧上下文。
主动保存及知乎资料进入独立浏览；图片只在浏览任务中阅读，不作为工作成果依据。
