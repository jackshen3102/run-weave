# Terminal 代码预览、Browser 与原型库

本文维护当前行为和跨运行时边界。具体类型、模块拆分与命令参数以链接源码为准；历史实施步骤和草图不作为新任务。

## 代码入口与职责

| 边界                                              | 入口                                                                                                                                                                                                                  |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 工作台与 active Project                           | [Workspace](../../frontend/src/components/terminal/workspace/workspace.tsx)                                                                                                                                           |
| Preview 数据与操作                                | [Panel](../../frontend/src/components/terminal/preview/panel/index.tsx)                                                                                                                                               |
| 项目选择、视图与宽度状态                          | [Preview store](../../frontend/src/features/terminal/preview/store.ts)                                                                                                                                                |
| 文本、Markdown、SVG、图片、视频、PDF 与 Diff 渲染 | [Renderers](../../frontend/src/components/terminal/preview/renderers/)                                                                                                                                                |
| 文件与搜索 HTTP 路由                              | [Preview routes](../../backend/src/routes/terminal/preview/)                                                                                                                                                          |
| 路径权限、文件操作、搜索与 Git                    | [Preview service](../../backend/src/terminal/preview/)                                                                                                                                                                |
| 跨运行时 DTO 与链接解析                           | [Preview types](../../packages/shared/src/terminal/preview.ts)、[纯函数合同](../../packages/shared/src/terminal/preview-core.ts)                                                                                      |
| 原生 Browser、Profile、CDP 与 Automation          | [Electron Browser](../../electron/src/browser/)                                                                                                                                                                       |
| Agent 会话正文阅读                                | [Web 阅读页](../../frontend/src/components/terminal/conversation/)、[Backend 归属解析](../../backend/src/terminal/application/conversation.ts)、[App Server 投影](../../app-server/src/agents/conversation-reader.ts) |

Preview 是 Terminal 的辅助上下文，提供 Files、Explorer、Review changes 和主分支更新。它支持受限的文件编辑，
不承担完整 IDE、LSP、扩展宿主、批量文件管理或 Git 提交。终端输出与恢复仍由
[Terminal Surface](../../frontend/src/components/terminal/surface/) 和终端连接链路负责。

## 项目与状态归属

- 搜索、目录、Git 与相对路径以当前生效 Project 的 `path` 为根；该 Project 可以是父项目或 Worktree 子项目。
  不从 terminal 的实时 `cwd` 推断根目录。解析规则见 [Worktree Context](./terminal-worktree-context.md)。
- Project 没有路径时，搜索、目录和 Git 仍要求设置路径；绝对路径文件可只读预览。终端文件链接可使用来源 session/panel cwd 解析相对路径，但不把 cwd 当作项目根。切换同一 Project 内的 terminal 不重置预览内容；
  切换 Project 后读取目标 Project 的选择与视图状态，不能继续展示旧项目的 diff。
- store 按 Project 保存文件选择、查询、Changes 选择和 Markdown/SVG 视图，并持久化 `projects`；
  Sidecar 宽度与一级工具 Tab 布局各自持久化。当前初始化 `ui.open=true`，不能沿用旧方案的“默认关闭”假设。
- 普通 Sidecar 宽度由 store 限制在 320px 与视口 60% 之间；展开状态独立管理。关闭后释放布局空间。
- 一级工具 Tab 可在“管理标签”中显示/隐藏，也可横向拖拽排序；偏好保存在当前浏览器 origin/Electron userData 的设备存储，跨项目共用。隐藏当前项优先切换到右侧相邻可见项，最后一个可用项不可隐藏；显式导航恢复目标入口，后台状态同步不改变布局。隐藏只收起入口，各工具继续遵守原有非激活生命周期。源码入口为 [Sidecar 布局](../../frontend/src/features/terminal/preview/sidecar-layout.ts)，交互合同见 [验收计划](../testing/terminal/sidecar-tabs.testplan.yaml)。
- Preview 操作入口、可见工具及桌面/移动布局由 [Workspace Header](../../frontend/src/components/terminal/workspace/header.tsx)
  和 Panel 决定，不在文档中复制按钮位置或像素级布局。

### Sidecar 布局边界

默认保留原有非 Browser 工具，Browser 1 显示，Browser 2/3 从“管理标签”按需打开。
菜单勾选只改变显隐，“打开”同时显示并激活；恢复默认布局时尽量保留仍可见的当前项。
隐藏入口不清页面、Cookie 或代理，也不停止工具任务，因此不承诺减少浏览器进程或内存。
三个 Browser Profile 仍独立，显式导航继续沿用原有 Profile 解析优先级。

排序只重排可见项，隐藏项保留原槽位；菜单提供前移/后移作为键盘替代。
Automation 等能力暂不可用时不展示入口，但保留布局偏好。配置无效时恢复默认布局，
全部隐藏或能力变化导致无可用入口时恢复 Preview。

布局键 `runweave.terminal.sidecar.tabs.v1` 只保存版本、稳定工具 ID、顺序与隐藏项，
不保存业务状态，不做云同步，也不跨 origin 或 Stable/Beta 共享。
写入失败时本轮内存操作仍有效，界面提示重启后可能恢复，不清理其他存储。

验收使用[工具栏计划](../testing/terminal/sidecar-tabs.testplan.yaml)和
[Profile 隔离回归](../testing/terminal/browser/multi-profile-whistle.testplan.yaml)。
SIDETAB-008 必须实际检查 Electron 菜单、拖影与原生网页的显示和输入命中；
DOM 检查与静态截图不能替代该交互验收。

## 主分支更新

Worktree 主分支状态仅作只读提示，属于切换 Worktree 的热区；提交记录通过右侧 Preview 的“主分支更新”页签读取当前 Project。
桌面按登记 Project/Worktree.path 查询，原生 iOS 首页与终端菜单按登记 session.cwd 查询，
不互相回退。共享合同为 [Branch updates](../../packages/shared/src/terminal/branch-updates.ts)，
领域读取复用 [主分支状态服务](../../backend/src/terminal/git/home-branch-status.ts) 的远端识别与 fetch。

项目可在桌面端右键项目名 → Edit Project 中设置主分支。`PATCH /api/terminal/project/:id` 的可选
`mainBranch` 保存远端分支名（如 `release/next`）；缺失保留原设置，空值或空白恢复远端默认分支。
关注列表计数、Worktree 状态与提交列表都继承所属父 Project 的设置；手机端消费相同 Backend 设置。
远端仍优先 origin，否则使用唯一 remote；指定分支不可用时显示读取失败，不回退到默认分支。
缓存按所选基准隔离，切换设置不会沿用其他基准的计数或提交列表。

列表只取所选远端主分支中当前 HEAD 不可达的最近 10 个提交，保留 merge commit，
显示标题、短 SHA、作者和提交时间。客户端数量同样最多 10；达到上限用“最近 10 条”表示
展示范围，不显示真实总数或 10+。旧状态接口的精确 behind 合同不变。

新增接口为 `GET /api/terminal/project/:projectId/branch-updates` 与
`GET /api/app/home/branch-updates/:terminalSessionId`，仅接受可选 `refresh=true|false`，
不接收任意路径、ref 或 limit。读取使用固定 head/base OID，目标变化返回 409；无共同历史、
浅克隆、非 Git 与读取失败不伪造零。失败只保留同目录、同 HEAD、同当前分支与同基准设置的旧列表及原检查时间。
仅打开、切换目标、手动刷新时读取列表，不增加正文轮询。fetch 可更新远端跟踪引用，
不执行分支切换、合并、rebase 或修改索引/工作区。

阅读位置按连接与目标隔离，只保存提交 SHA 和阅读偏移，不持久化提交正文。
原生 iOS 使用独立全屏页面，返回原首页或原终端，不创建终端 controller、不增加终端标签；
HTML 原型不能替代原生验证。实际行为按[验收合同](../testing/terminal/main-branch-updates.testplan.yaml)取证。

## Agent 会话阅读

终端头部的「阅读会话」打开当前 panel 的连续问答 Sidecar，可展开、收起和关闭。
Web/Electron 阅读工具已打开时，切换终端或 panel 会跟随当前选择读取对应会话，保留 Sidecar
的打开状态、宽度与布局；没有选中终端时显示选择提示，不自动关闭或继续展示旧目标正文。
原生 iOS 使用全屏阅读页，返回时保留原终端 controller 和草稿。两端仅在打开、阅读目标切换
及手动刷新时读取正文，不轮询正文或新增正文缓存与备份。历史范围取决于当前源记录。
iOS 的「复制提问」或「复制回复」复制单条消息原文。「选择文本」打开只读原文，可跨同一消息的
Markdown 块连续选取。会话统计与上下文交接见[原生 iOS 会话指标](./terminal-state.md#原生-ios-会话指标)。

链路为客户端 → `GET /api/terminal/session/:id/conversation` → App Server 的
`GET /threads/:threadId/conversation`。共享合同见
[Conversation DTO](../../packages/shared/src/terminal/conversation.ts)。Backend 只观察 manager
的 session/panel 归属，显式 panel 无效时返回 404，不恢复 tmux、不改焦点、不发送输入。
会话阅读使用当前线程绑定，受管 Codex 面板优先采用本次启动实际显示的线程。当前 Agent 空闲且与最近线程的提供方一致时可继续阅读，回到 Shell 后仅有历史绑定时返回空正文。
读取前后核对 thread/provider；刷新携带 `expectedThreadId`，目标变化返回 409，关闭重开后才能
读取新会话。两端同时隔离连接代际和迟到请求，关闭阅读页即取消并释放正文。

Codex 从受控 rollout 目录定位源文件，只投影 `response_item` 中的 user 和 assistant
可见 commentary/final 正文；明确的注入环境上下文、analysis、工具和重复事件不进入结果。
旧会话缺少 App Server 的 ThreadRef 时，Backend 仍传递终端保存的 provider，按原 Agent
和 thread ID 定位并核对 Codex、Trae 或 Claude 源身份；未传 provider 的旧调用保留 Codex 默认值。
已登记来源与传入 provider 冲突时返回 409。读取不补写事件或登记状态，源不存在或身份不匹配时仍返回 404。
独立的 `<skill>…</skill>` 注入消息整条过滤；用户输入的 `$技能名`、普通引用与讨论保持原文。
TraeX（含 trae/traecli）从受控会话目录读取 `history_mutation` 的用户与助手可见正文；
源 `session_meta` 声明 `history_format=canonical_v1` 时，也读取 `response_item`。恢复后的日志可混合两种格式，
核对 session 身份后分别命名消息 ID，避免新版重用数字 ID 时误删正文。上下文压缩保留原始 append 问答，跳过压缩生成的
替代摘要与重复消息；普通 replace 则重新建立当前历史。工具、思考和注入上下文不进入正文。
Pi 从已注册文件核对 session header，沿当前 leaf 的祖先链只取 user/assistant text，
不拼接 sibling branch 或摘要。既有首页短摘要、detail 和终端 History 保持独立语义。
AGY 从实例配置引用的 `brain/<conversation UUID>/.system_generated/logs/transcript_full.jsonl`（缺失时回退 `transcript.jsonl`）只读投影 `USER_INPUT` 与 `PLANNER_RESPONSE` 正文；同进程派生的子 Agent 与 Workflow 子会话通过 `conversation_summaries.db`（`conversation_summaries` / `conversation_parents`）及 `.system_generated/subagents` 识别隔离，经核验的根会话可在同一 `agy` 进程内随 `SessionStart`（`/clear`、`/new`，即使上一轮中断未发出 `Stop`）或实际执行事件（`/resume`）接管归属，旧会话迟到的 `Stop` 不可覆盖当前根会话。

Claude 的[原生只读 reader](../../app-server/src/claude/conversation-reader.ts)从
[实例配置引用](../cli/configuration.md#claude-code-原生引用与能力)下的 `projects/<project>/<session UUID>.jsonl`
定位唯一源，拒绝路径参数、重复位置、符号链接、硬链接及读取期间的源替换。
当前 panel 运行 Claude 时，Backend 通过该 tmux pane 的进程祖先链定位唯一主 Claude，
核对原生 `sessions/<pid>.json` 的 PID、平台、UTC 进程启动时间和工作目录，按登记的 session ID
读取正文；不使用该 panel 遗留的其他 Agent thread，也不按最近文件猜测会话。无有效登记时返回
`no_thread`。正文读取前后再次核对进程代际与 session ID；阅读不修改终端绑定、生命周期或输入就绪状态。
Claude 源的长度或修改元数据在扫描期间变化时，本次读取返回 `CLAUDE_SOURCE_CHANGED`；
长度增长也不能证明旧前缀未被改写。写入稳定后的新请求可正常读取，不发布混合快照，也不自动重试。
仅投影选定 UUID 祖先链的 user/assistant text；attachment 只保留图关系，不显示环境或系统提示。
`last-prompt.leafUuid` 可选择原生分支，工具、thinking、sidechain 和压缩摘要不作为正文。
压缩的逻辑 parent 未落盘时，只通过 `preservedSegment` 明示且祖先链、summary anchor 均可核对的
保留段衔接原对话；不按最近消息猜分支。完整的原生 command/stdout/stderr 控制封装不渲染，
用户普通文字中引用这些标签仍保留。缺失祖先或损坏完整行标记 partial；身份/CWD 冲突及不安全来源明确拒绝。
正文可读不等于终端已绑定或任务结束：Claude detail 的状态为 unknown，生命周期数组为空，
不参与 idle/completion 补偿；受管启动与跨端能力仍受未完成的集成验收门禁约束。

每次读取固定文件起点长度，分块扫描完整 JSONL 行；未完成末行留待下次主动读取。
损坏完整行标记 `partial`，不存在、身份不匹配或 symlink 源返回 `source_missing`。
源文件超过 64MiB 时保留身份头并读取末尾 64MiB 内的完整记录；序列化正文限制在 8MiB 内，优先保留最新轮次和消息，单条正文过大时保留末尾文本。截断返回 `partial=true`，不将部分记录当作完整会话。
响应 `no-store`，不返回源路径或工具/思考 payload。

刷新成功替换整份结果，用稳定消息 ID 和消息内偏移保持长回答阅读位置；只有「回到最新」
主动到底部。同目标网络失败保留最后成功正文和时间，不自动重试；`source_missing` 清除旧正文。
Web/Electron 与 iOS 在本机持久保存最近 100 个会话的阅读锚点，按连接、provider 和 thread 隔离；
Web 远程项目另含 endpoint 身份。关闭重开、切换会话或客户端重新加载后，在正文读取成功后恢复。
保存内容仅包含消息 ID、偏移和时间，不保存正文，也不跨设备同步。原消息消失时优先使用已保存的
附近消息，均不存在时回退到滚动偏移；布局或源内容变化时尽量接近上次位置，不保证逐像素一致。
正文共享单一纵向滚动区，表格/代码可横向阅读。Web 复用净化后的 Markdown/Mermaid 渲染，
无文件上下文时不提供保存、行引用或伪造文件路径；无法解析的相对资源明确不可用。
Desktop 会话正文的 HTTP(S) 链接复用内置 Browser，按工作区绑定、全局默认选择 Profile，
在其当前工作组中新建标签并切到 Browser；该 Profile 没有活动标签时新建工作组。
打开失败时在正文显示错误。Web 形态沿用新窗口打开。
iOS 用 MarkdownUI，Mermaid 代码块由 MermaidKit 离线引擎以 strict 模式渲染，支持放大、拖动缩放和查看源码，
渲染失败自动显示原文；普通箭头文字不推断为 Mermaid。会话与 Markdown 文件预览共用渲染组件。
链接仅允许 HTTP(S)，复用终端的内置浏览器会话；
收起浏览器后返回原阅读页及位置，已有网页的替换确认沿用浏览器规则。
验收合同见[会话阅读](../testing/terminal/conversation-reader.testplan.yaml)。
跨阅读页生命周期的恢复见[阅读位置](../testing/terminal/conversation-reading-position.testplan.yaml)。

## 文件查找与读取

- Files 文件名搜索、Explorer 懒加载目录以及快速搜索共用后端的项目路径与过滤边界。快速搜索另有内容和目录模式；
  前端按返回顺序显示结果，不复制后端排序。入口见 [Quick Search](../../frontend/src/components/terminal/preview/search/use-quick-search.ts)。
- 搜索只返回项目内候选；扫描上限、忽略规则、缓存与排序以
  [候选枚举](../../backend/src/terminal/preview/search-candidates.ts)、[搜索](../../backend/src/terminal/preview/search.ts)
  和 [内容搜索](../../backend/src/terminal/preview/content-search.ts) 为准。
- Explorer 每次只取一层 children，按需展开，超限返回 `truncated`；刷新重新读取所需目录，不依赖文件系统监听。
- 显式输入绝对路径可以只读打开项目外文件；它不进入搜索候选。相对路径和 symlink 经 realpath 校验不能逃逸项目根。
  `~` 不展开。规则见 [路径解析](../../backend/src/terminal/preview/paths.ts)。
- 文本读取只接受普通文件，当前上限 1 MiB，二进制、目录和特殊文件拒绝。
  图片走独立 asset 响应，当前上限 5 MiB，检查内容与 MIME，并使用 `no-store`。
  视频使用独立流接口，不沿用文本/图片大小上限，不在客户端或 Backend 整体缓冲。
  PDF 使用鉴权 `GET /api/terminal/project/:id/preview/pdf` 流接口，当前上限 50 MiB，单句柄校验 `%PDF-` 头部并携带 `no-store`/`nosniff`，不在 Backend 整块缓冲，也不写入 iOS 内存 `previewCache`。
  限制与支持格式以 [文件服务](../../backend/src/terminal/preview/preview.ts) 为准。
- 读取失败保留可恢复的选择与输入，不能把失败响应当作空文件。Refresh 重读当前对象；Copy path 复制可定位路径，
  优先使用后端绝对路径，缺失时由 Project path 补齐；行引用通过渲染器选择范围产生，不复制整份正文作为路径。

Web/Electron 的文件名搜索、文本正文和 Diff 查询在没有观察者后保留 60 秒，再回收缓存；
仍被观察的查询不按此时限回收。这是缓存保留时间，不是自动刷新周期，也不改变 Git 变更列表的
缓存策略。入口：[预览查询](../../frontend/src/features/terminal/queries/preview.ts)。

## 从终端打开文件

- Desktop 与 Web 的终端文件路径使用 xterm link provider；HTTP(S) 仍由 WebLinksAddon 处理，OSC 8 的 `file://` 链接进入同一文件入口。
- 文件入口只支持预览已识别的代码/文档扩展名、TXT/LOG/CSV/TSV/INI/CONF 、PNG/JPEG/GIF/WebP/AVIF 图片、MP4/M4V/MOV/WebM 视频和 PDF 文档；SVG 沿用预览定义。不自动识别目录、无扩展名文件、压缩包或未知格式。Web 和 Backend 复用 `preview-core.ts` 的 `isSupportedTerminalFileLinkPath`，iOS 对照同一列表；后端仍需验证实际目标为普通文件，内容与大小限制由预览读取接口校验。文件树的通用文本读取不受此入口策略限制。
- 支持上述文件的绝对路径、`~/`（仅当前用户主目录，拒绝 `~user/`）、`./`、`../`、普通相对路径，以及行号尾缀 `:12`、`:12:5`、`:12-34`、`:12–34`、`:12/34`、`#L12`、`#L12C5`、`#L12-L34`（均取起始行）；`.md`/`.mdx` 的 `#标题` 锚点打开文档但不定位行。不支持逗号行号（`:12,34`），逗号仍是多文件分隔符。含 `*`/`?` 的 glob（如 `'*.md'`、`**/AGENTS.md`）不识别为文件。空格路径需引号包围，扩展名不区分大小写。Windows Backend 将 Markdown 或 file URL 中的 `/C:/...` 盘符路径归一化为 `C:/...` 后解析，POSIX Backend 保留原路径。
- 提取规则在 [shared file-link](../../packages/shared/src/terminal/file-link.ts) 与 iOS 零 SwiftTerm 依赖的 [TerminalFileReference.swift](../../packages/app-ios/Sources/RunweaveIOS/Features/Terminal/TerminalFileReference.swift) 中同构实现：剥离紧贴路径前后的中文全角标点与说明文字（不剥离路径段内部汉字，如 `docs/架构说明.md`）、成对或悬挂的 Markdown 强调符 `**`/`__`。Web link provider 只是 xterm 适配层，按 buffer cell 映射中文与软换行后委托 `collectTerminalFileLinksInWindow`；iOS `TerminalFileTap` 只采集 SwiftTerm 单元格并委托 `extractTerminalFileReference`。tmux 分屏只在 pane 内提取，不跨 pane 合并文字。
- 跨行归属单一：向下补全由客户端行窗口负责。TUI 用硬换行劈开路径（含扩展名被劈断、独立折行到下一行的 `:行号`/`#L` 尾缀或截断行范围尾数、反引号路径跨行、`750b532:packages/` 这类 commit 前缀）时，普通行上半行末 token 与下方最多 4 行的首 token 拼成同一个链接，窄屏 Markdown 表格单元格内最多支持 10 行（并拦截中间非断词短词与 `./`/`../` 误拼接），点上半截或下半截得到同一完整 token；下行前缀只允许空白或竖线/引用符（`│┃▎▏▌▐>`，`isIgnorableTuiContinuationPrefix`），`-`、`*`、`•` 列表项不拼接；行尾独立分隔符 `/`、全角标点后的纯中文词（如 `。另外`、`，并把`）以及普通文字不拼接。
- 向上回溯由 Backend 负责。两端随普通文件候选发送路径起点之前的行内文字和同 pane 内最多 6 行上文（Backend 接受最多 8 行），不新增请求字段。行内前缀为空白或 TUI 续行符时，Backend 逐行提取行尾路径片段：剥离行尾右边框、在中文全角标点处断开、剥离 7–40 位十六进制 commit 前缀、解码本地 `file://` 前缀；遇到空行、闭合分隔符、完整文件名、URI/提示符或超过 4096 字符时停止，到达带说明文字的起始行后停止上溯。行内前缀以带空格的绝对或 `~/` 路径结尾（如 `~/Library/Application `）时，与点击 token 拼成空格路径候选。Windows 盘符冒号不作为提示符中断。显式 OSC 8 与引号包围的路径不回溯。
- 候选按 `wrapped`（回溯拼接）→ `direct`（含目录前缀的原路径及去 `\_` 转义、去 `a/`/`b/` diff 前缀、去 commit 前缀的变体）顺序校验，并按真实文件路径去重；不能因后半截碰巧存在就提前打开。`~/` 只在本链路以当前用户主目录展开，落在项目外时 `base=filesystem` 只读；通用预览路径仍拒绝 `~`。
- 无目录前缀的裸文件名（不含 `/`、`\`、`~`，且未通过向上回溯拼出 `wrapped` 目录）即使直接命中当前目录或项目根，也统一标记 `matchKind: "project-fallback"` 并补充检索项目内同名文件，避免外部裸文件名引用（如 `SKILL.md`）静默误开项目根同名文件；仅当显式给出目录前缀（如 `./SKILL.md`、`docs/SKILL.md`）或经 `wrapped` 重建目录时才按 `direct`/`wrapped` 自动打开。
- 当上述候选全无且请求为项目内相对路径（非绝对、`~/`、无 `..`、无通配符），或请求为无 `wrapped` 命中的裸文件名时，在项目文件索引中做受控回退：裸文件名按 basename 全等、局部路径按 `/` 段边界后缀全等匹配，复用 Quick Search 索引（排除敏感文件与 `.gitignore`），同 cwd 子目录优先、浅路径优先、字典序，最多 20 条，每条再按项目包含规则与 `stat` 校验，标记 `matchKind: "project-fallback"`。索引等待上限 2000ms，超时返回 `terminal_file_link_fallback_index_timeout`（已有候选时不阻塞返回），索引在后台建完后后续点击直接命中缓存。
- Web 与 iOS 仅在恰好一个且非 `project-fallback` 的候选时自动打开；全部为 `project-fallback`（即使只有一条）时展示确认列表并提示「未在原路径找到文件，以下为当前项目内按文件名匹配的候选」；混合 `wrapped`/`direct` 与 `project-fallback`（多候选）时同样展示确认列表由用户确认，不静默误开。
- 点击后通过 `POST /api/terminal/project/:id/preview/resolve-link` 在当前连接的 Backend 解析。Backend 校验 session/project/panel 归属；显式相对路径基于来源 cwd，普通相对路径检查 cwd 与项目根。失败统一返回 snake_case `code` 与可选 `details: { requestedPath, triedPaths(≤5，主目录显示为 ~), fallbackTimedOut? }`：`terminal_preview_project_not_found`、`terminal_preview_project_context_unavailable`、`terminal_file_link_session_not_in_project`、`terminal_file_link_panel_context_stale`、`terminal_file_link_panel_not_found`、`terminal_file_link_outside_project`（403，`..` 或 symlink 逃逸项目根）、`terminal_file_link_not_found`、`terminal_file_link_fallback_index_timeout`、`terminal_file_link_invalid_path`（400）、`terminal_file_link_unsupported_format`（415）。
- 客户端只按 `code` 映射原因文案；没有已知 `code` 时显示服务端 `message` 原文，不按 HTTP 状态码猜原因。失败页展示原因、客户端实际提取的路径（含行号）、最多 3 条 `triedPaths` 与「复制路径」。iOS 在 `PreviewService` 通过 `decodeError` 解码局部 `TerminalFileLinkResolutionError`，不改全局 `APIError`。
- 当前 cwd 不代表历史输出产生时的 cwd；不猜测历史目录，也不扫描项目外目录寻找同名文件。项目外文件需显式绝对路径或 `~/` 路径。
- 配置项目根时，相对路径仍遵守 realpath 包含检查；项目外文件保持只读。无项目根时，使用 cwd 解析的文件同样只读，文件响应的 `projectPath` 为 null。
- 解析请求随连接、项目、terminal 或新点击切换取消。打开复用 Preview 的草稿确认、文件选择和行列定位；错误或取消不会替换正在编辑的内容。
- 原生 iOS 使用 SwiftTerm 同一个单击命中与显示缓冲区快照，调用上述解析接口，复用 FilePreview 展示文本、Markdown、图片、视频和 PDF；同名候选由用户选择，行列引用定位到原生文本选区。分屏按点击位置匹配实时 pane 几何；布局尺寸不符时提示重新点击。
- **OSC 8 断链边界（iOS 与 Web 差异）**：`tmux pipe-pane` 原始字节流取证证实 AGY CLI 输出完整的 OSC 8 `file://...#Lstart-Lend` 区间，但在 `tmux 3.6a` 中带 24-bit RGB 前景色的 `file://` OSC 8 滚入 scrollback 后会被截断为仅首字符带超链接，其余字符仅保留下划线与同色样式（属上游 `tmux 3.6a` 历史格层缺陷，无法通过 Runweave tmux 配置或 SwiftTerm 修复）。原生 iOS 在 `TerminalFileTap.capture` 内做严格受限的同样式延续（连续 `.underline` + 同 `fg`、同 pane/表格列边界、仅在软换行内最多回溯 4 行不跨硬换行、仅延续单格截断的本地 `file://` 不延续已闭合多字符 OSC 8、同行空白后独立 URL 或另一文件）；对白名单外扩展名的本地 `file://` 链接统一走 `TerminalFilePreview` 不支持格式错误页并保留路径复制，目录类 `file://` 静默忽略，均不误落入网页 `.incompleteLink` 弹窗。**Web 端行为**：xterm.js 公开 `IBufferCell` API 不暴露任意单元格的 OSC 8 URI，Web 端非首字符点击走上述纯文本提取与跨行恢复链路（含 `~/` 展开与项目内受控回退），对显示文本与外部目标路径无关的短别名不宣称 Web 支持视觉延续。
- 回归与留出验证：日常与 CI 回归运行 `pnpm terminal:verify-file-links`（已接入 `.github/workflows/ci.yml`），macOS 同步运行 `pnpm terminal:verify-file-links:ios`（直接编译仓库 iOS 源文件回放语料并经真实 `SwiftTerm.Terminal` 校验 tmux 3.6a OSC 8 与单击路由 [verify-file-link-osc8.swift](../../packages/app-ios/scripts/verify-file-link-osc8.swift)），均基于仓库内脱敏且自包含的 [corpus.json](../../scripts/verify/terminal/fixtures/file-link-tui/corpus.json)（通过 `{{project}}`/`{{home}}` 在临时目录构建文件树，跨机器零本机依赖）；新发 badcase 修复后同步提炼脱敏样本入仓。涉及大改需评估真实泛化指标时，在当前机器用 [capture-file-link-badcase.mts](../../scripts/verify/terminal/capture-file-link-badcase.mts) 对真实 tmux 会话现场执行 `--export-holdout` → 独立盲标 → `--build-holdout` → `--holdout`（强制门禁：≥5 会话、提取与解析各 ≥150 样本、召回与解析率 ≥95%、`wrong_auto_open=0`），原始录屏仅留本机不入仓。验收用例见 [terminal-file-link-tui.testplan.yaml](../testing/terminal/terminal-file-link-tui.testplan.yaml)。

## 编辑、冲突与 Git

- 项目内已有普通文本/代码文件可在 Files 或 Explorer 显式编辑；响应的 `base`、`readonly` 和 `mtimeMs` 是判断依据。
  项目外 `base=filesystem`、Changes/Diff、图片、视频、PDF、目录和不支持的文件保持只读。
- Save 或 `Cmd/Ctrl+S` 才写盘，不自动保存。提交 `expectedMtimeMs`；磁盘已变化时返回冲突，
  Reload 重新读取，Overwrite 显式覆盖。失败保留草稿。相关实现见 [文件编辑](../../frontend/src/components/terminal/preview/files/use-editor.ts)。
- 切换文件、刷新、关闭或改变任务时，涉及丢弃未保存草稿的动作须走现有确认流程。
- 原生 iOS 的普通文件预览提供独立[编辑页](../../packages/app-ios/Sources/RunweaveIOS/Features/Preview/FileEditor.swift)，复用相同保存接口与 1 MiB 限制。保存、重新读取与覆盖均由用户显式触发；取消有未保存修改时确认丢弃，失败保留当前编辑页草稿。编辑固定读取时的连接与会话，连接变化后禁止保存；不承诺强制退出后的草稿恢复。保存请求不自动重放，响应不确定时提示先核对磁盘。
- 删除、重命名只针对项目内支持的普通文件；不扩展到目录、项目外路径或批量操作。
- Review changes 支持三档范围切换：`working`（默认，分 Staged / Working 两组）、`branch`（对比项目主分支共同祖先 `merge-base` 到当前工作区的净文件变更，包含已提交与未提交改动并抵消先增后还原文件）以及 `commits`（列出 `mergeBaseOid..HEAD` 最近最多 50 个本分支独占提交，按所选提交对比 `commit^1 → commit`）。所有模式均先读列表，再按选择懒加载单文件 diff；Diff Editor 只读。
- `branch` 与 `commits` 复用所属父项目的 `mainBranch` 设置与本地远端跟踪引用解析，切换范围不自动执行联网 `git fetch`。非 Git 目录、浅克隆、无远端基准或无共同历史（`no-merge-base`）显式返回 `state: "unavailable"` 与具体原因，不伪造“0 个变更”。
- 变更预览由 `file-diff` 的内容能力与两侧状态决定；图片与 PDF 直接预览，Markdown/SVG/HTML 保留 Diff/Preview，
  普通文本默认 Diff。空文件、无文本变化、不支持格式、超限和读取失败分别展示，不用空字符串隐去错误。
- 原生 iOS 的[文本 Diff 渲染器](../../packages/app-ios/Sources/RunweaveIOS/Features/Preview/DiffView.swift)
  对服务端返回的文本按行比较。大文件也保留未变更上下文和对应的新旧行号，连续的未变更区段会折叠中间行；在单侧不超过 150 KiB 且总渲染行数不超过 800 行并可识别代码语言时，分别对新旧全文离线高亮后再按行切片回填以保持多行语法上下文，超限或纯文本自动降级为单色 Diff。
- Staged 比较 HEAD → index，Working 比较 index → 工作区，`branch` 比较 `mergeBaseOid → 工作区`（携带必传 `baseOid`），`commit` 比较 `commitOid^1 → commitOid`（携带必传 `commitOid`）；重命名保留原路径。读取期间若 rebase 或 amend 导致 `mergeBaseOid` 变化或 `commitOid` 脱离当前分支窗口，返回 `409`（`terminal_preview_stale_diff`）并触发最多一次列表协调刷新。图片使用鉴权
  `preview/change-asset`，PDF 使用鉴权流式 `preview/change-pdf`，参数均限于 path、kind、side、version（及对应的 `baseOid` / `commitOid`），默认新侧，删除时展示旧侧并标注版本。
  version 为响应字节摘要，变化返回 409 供重新加载；不会用磁盘文件冒充暂存或历史版本。旧 Backend 缺少能力字段时，
  新客户端的图片回退必须标注工作区版本，已删除图片提示服务端不支持；旧 Backend 将 PDF 变更返回为二进制不支持时，客户端保持不支持提示。
- Git 图片按原始字节读取，文本限制 1 MiB，图片限制 5 MiB；Git PDF 按流式读取校验 `%PDF-` 头部与版本摘要并流式输出，上限 50 MiB，不在 Backend 整块缓冲；不支持的二进制、冲突索引和特殊文件显式降级。
  读取期间文件变化不返回拼接内容，Git status 与只读 diff 禁用可选索引写入（`GIT_OPTIONAL_LOCKS=0`）。既有取消暂存、丢弃修改与删除确认语义不变。
- 单文件 Reset Changes、删除与重命名仅在 `scope=working`（`staged` / `working`）下暴露；`branch` 与 `commits` 全程只读，后端 `POST /git-change/reset` 硬性校验 `kind: "staged" | "working"`。staged 执行 unstage，working 丢弃该文件工作区改动，untracked 普通文件删除。
  这不授权 stage、commit、checkout 或批量 reset。语义以 [Git service](../../backend/src/terminal/preview/git.ts) 为准。

iOS 连接旧 Backend 时，新增分支或提交列表路由返回 404 会提示升级，仍可使用工作区变更。
桌面与 iOS 的只读范围、失效刷新和兼容行为见
[分支与提交 Diff 测试计划](../testing/terminal/branch-and-commit-diff.testplan.yaml)。

## 内容渲染

| 内容          | 当前视图与边界                                                                                                                                                                                                                                                                                                                                                        |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 普通文本/代码 | 桌面/Web 使用 Monaco；原生 iOS 使用离线语法高亮与等宽行号视图（跟随深/浅色外观，超限或纯文本降级）；是否可编辑由文件能力决定，Diff 始终只读                                                                                                                                                                                                                           |
| Markdown      | 默认 Preview，可切 Source/Split；沿用文件编辑权限，不创建新的顶层任务                                                                                                                                                                                                                                                                                                 |
| 独立 SVG      | 默认 Preview，可切 Source；XML 经净化后在无权限 sandbox iframe 中预览                                                                                                                                                                                                                                                                                                 |
| 本地 HTML     | 默认 Preview，可切 Source；短期票据提供同目录静态资源，隔离执行脚本                                                                                                                                                                                                                                                                                                   |
| 图片          | 独立 asset 读取；Web 使用公共图片预览与 lightbox，支持缩放和平移                                                                                                                                                                                                                                                                                                      |
| 视频          | MP4/M4V/MOV/WebM；Web 使用原生 video，iOS 使用 AVPlayer 系统控制条                                                                                                                                                                                                                                                                                                    |
| PDF           | 只读单文件与 Git 变更版本流式读取（上限 50 MiB）；Web 按需加载本地 worker 渲染单页翻页、缩放与文本选择（关闭批注/表单并拦截加密弹窗），原生 iOS 使用系统 PDFKit 连续浏览与缩放；Git Changes（未提交/暂存/相对主分支/本分支提交/已删除）经 `change-pdf` 按版本摘要流式只读预览对应快照并标注来源，验收见 [PDF 预览计划](../testing/terminal/pdf-preview.testplan.yaml) |

Markdown 默认值以 store 为准，不能沿用旧草图中的 Split 默认值。Split 的滚动同步、行引用与选区行为见
[Markdown renderer](../../frontend/src/components/terminal/preview/renderers/markdown.tsx)。

- Markdown 使用 `markdown-it`，关闭 raw HTML，输出经 DOMPurify 净化。Web 文件预览中的 Mermaid 使用 strict 配置和独立深色图面。图块支持切换源码及打开大图，渲染错误局限在对应图块并保留源码。
- 当前已支持通过鉴权 asset API 读取解析后的本地图片，不使用 `file://`。链接和资源解析统一使用 shared 纯函数合同，
  不能由页面内容绕过项目路径和协议检查。
- 独立 SVG 使用 [SVG renderer](../../frontend/src/components/terminal/preview/renderers/svg.tsx) 的净化与 sandbox，
  不把原始 XML 直接注入工作台 DOM。
- `.html`/`.htm` 在 Files/Explorer 中可渲染完整页面。Backend 票据绑定 Project 和 HTML 绝对路径，静态资源只读且限制在文件所在目录内；桌面端使用无 `allow-same-origin` 的 iframe，原生 iOS 使用非持久化 WKWebView。两端 Source 均可查看，项目内可写文件支持源码编辑；iOS 在独立编辑页保存后返回源码，切换 Preview 时重新取得票据。
- 视频只预览当前磁盘普通文件，文件扩展名与容器头均校验；实际编码支持取决于浏览器或 iOS 系统，不做转码。Git Changes 的二进制降级规则保持独立，不以工作区视频冒充暂存版本。
- 客户端经鉴权 `POST /api/terminal/project/:id/preview/video-ticket` 获取一小时票据，再通过 `/video-preview` 读取。票据独立于 access token，绑定会话、项目、真实绝对路径和文件版本；不授予同目录其他文件权限，登出或会话失效后拒绝后续请求。日志隐藏该 URL 的票据和路径。
- 视频 GET/HEAD 响应使用 `no-store`、正确 MIME 和 `Accept-Ranges: bytes`；单段范围支持闭区间、开放结尾和后缀，返回 206，非法或多段范围返回 416。Backend 持有验证后的同一文件描述符，使用带背压的流读取；请求中断后释放句柄。每次读取核对 inode、大小和修改时间，文件变化拒绝旧票据，用户显式重新加载后获取新票据。
- 两端默认不自动播放，提供播放、暂停、进度和全屏系统控制。关闭预览、切换文件/连接时释放播放器；桌面切换到其他工具也释放，iOS 进入后台暂停。正常时只显示播放器，加载时显示进度；仅失败时显示原因和“重试”入口，恢复后移除，不自动循环请求。
- Monaco 与富内容渲染按需加载；只读能力不能仅靠隐藏按钮，后端写接口仍执行路径和文件类型校验。Backend 文件预览语言判定复用 `preview-core.ts` 的 `extensionToLanguageHint`（覆盖 `.py`/`.pyi` 等常见语言），Monaco 映射将 `typescriptreact`/`javascriptreact` 归一化为对应语言。
- 原生 iOS 的[源码预览](../../packages/app-ios/Sources/RunweaveIOS/Features/Preview/CodeSourceView.swift)、Markdown/会话代码块（[RunweaveMarkdownView](../../packages/markdown-ios/Sources/RunweaveMarkdown/RunweaveMarkdownView.swift)）与[文本 Diff](../../packages/app-ios/Sources/RunweaveIOS/Features/Preview/DiffView.swift) 共用固定版本 `HighlightSwift` 离线高亮引擎（[CodeSyntaxHighlighter](../../packages/markdown-ios/Sources/RunweaveMarkdown/CodeSyntaxHighlighter.swift)）及有界内存缓存，跟随应用深/浅色外观自动切换 GitHub 主题，不启用自动语言猜测；`.txt`/`.log`/`.csv`/`.tsv` 与超限内容（单文件 > 200 KiB 或 > 4,000 行、Markdown 代码块 > 32 KiB、Diff 单侧 > 150 KiB 或 > 800 行）自动降级为纯等宽文本，独立编辑页保持原生纯文本编辑器。
- Web 图片基础能力属于 `packages/common`；原生 Swift 实现独立维护，不能由 Web 实现推断 iOS 已具备相同行为。

## 多项目原型轮巡库

`Prototypes` 是与代码 `Preview`、真实网页 `Browser` 并列的 Sidecar 工具。它解决的是多个项目中可运行 HTML 原型的统一发现和快速轮巡，不把 HTML 执行塞进 Monaco 文件预览，也不要求每个仓库单独启动端口。

项目来源只有一份 registry：Prototype Gallery 使用 `TerminalSessionManager.listAllProjectContexts()` 枚举父节点与 available Worktree 子 Project。对每个 context，后端只扫描 `<project.path>/docs/prototypes` 的一级真实目录，并返回以下状态：

- `available`：原型根目录可读，返回全部一级原型。
- `project-path-missing`：项目未设置本地 path。
- `prototype-root-missing`：项目存在，但没有 `docs/prototypes`。
- `prototype-root-unavailable`：项目路径或原型目录不可访问、不是目录或逃逸出项目根。

左侧按项目分组，每个原型以 `projectId + slug` 唯一定位，因此多个仓库使用相同 slug 不会互相覆盖。标题优先取 `index.html` 的 `<title>`，其次取 README H1，最后使用 slug。缺少 `index.html` 的目录仍展示，右侧给出缺入口与一级文件摘要。

有入口的原型不使用 `file://`。前端通过鉴权 API 申请 15 分钟的 `prototype-preview` ticket，再把 `/prototype-preview/:ticket/:projectId/:prototypeSlug/` 放入 `sandbox="allow-scripts"`、`referrerPolicy="no-referrer"` 的 iframe。ticket 同时绑定 project id 和 slug；URL path 保留这两个资源字段，使相对 JS、CSS、JSON 和图片请求继续落在同一原型范围内。

静态路由只接受 GET/HEAD，并对 project root、prototype root、prototype dir 和最终文件执行 realpath containment。响应禁用缓存，允许 opaque-origin iframe 读取本地资源，但不授予 iframe `allow-same-origin`。选择状态按 `{projectId, slug}` 保存到当前 `apiBase` 对应的 localStorage key；切换工具或重开 Sidecar 后恢复，列表刷新时再对磁盘事实做校验。

## 终端文本附件

长文本保存、插入和未知投递结果的权威合同见
[Terminal 文本附件](../../backend/docs/terminal-text-attachments.md)。当前支持运行中的 tmux 面板及
PTY 会话的 `default` 面板；PTY 投递固定 runtime、PID 和 Host 会话身份，只向原有进程写入，
不重建进程，也不向替代进程自动重发。文件保存在所属 Backend，远程 shell 或容器未必可访问。
保存成功、终端接收和 Agent 已读取是三种不同结果，行为验收见
[文本附件计划](../testing/terminal/runtime/text-attachments.testplan.yaml)。

## 快捷指令

Terminal 顶栏右侧外露 `快捷指令` 入口，用户可通过固定快捷指令或最近输入复用提交类提示。前端不读取 Git 状态、不提交、不 push、不处理 rebase 冲突；这些仍由当前 terminal 中运行的 Codex、Coco 或其他 AI agent 完成。

快捷指令是 Web Terminal 的输入复用能力，不是 shell history。后端只持久化通过 Terminal HTTP input API 表达出的完整输入意图：`line`、`codex_slash_command` 和 `prompt_paste`。`raw`、tmux 控制输入、空文本、超过 64 KiB 的文本，以及明显包含 `password=`、`token=`、`api_key=`、`secret=`、`Authorization:` 的内容不会进入快捷指令记录。

稳定接口挂在 Terminal API 下：

- `GET /api/terminal/quick-inputs?projectId=<id>&q=<query>&kind=recent|pinned|all&limit=50`：查询当前用户可见的最近输入与固定项。
- `POST /api/terminal/quick-inputs`：保存固定快捷指令；同一 `data + mode + projectId` 命中已有项时更新并重新显示，不新增重复记录。
- `PATCH /api/terminal/quick-inputs/:id`：修改标题或固定状态。
- `DELETE /api/terminal/quick-inputs/:id`：软隐藏该项并取消固定；后续同内容再次成功发送会恢复为最近输入。
- `POST /api/terminal/quick-inputs/:id/used`：只用于复制或插入成功后的使用统计；快捷指令发送成功由 Terminal input 成功路径记录，避免双重计数。
- iOS 使用 `GET /api/terminal/quick-inputs?kind=pinned&scope=global&order=manual&limit=100&cursor=…`；显式 `scope=global` 只返回 `projectId:null` 项，分页响应额外携带 `nextCursor/orderVersion`。省略 scope 的既有 Web 查询继续按原作用域及最近使用时间排序。
- iOS 创建项固定全局，不读取或导入旧本机归档。`PATCH` 可带正文与 `expectedUpdatedAt` 拒绝过期编辑；`POST /api/terminal/quick-inputs/:id/move` 用 `expectedOrderVersion` 只移动全局 pinned 项。

列表只返回 `hiddenAt == null` 的记录。`kind=recent` 返回未固定项，`kind=pinned` 返回固定项，`kind=all` 固定项优先；最近输入最多保留 200 条，裁剪只影响未固定的可见 recent。

Web 交互边界：

- 面板打开后可浏览固定、最近和全部记录；没有 active terminal 时仍可查看和管理，但发送和插入禁用。
- `发送` 复用当前 session 的 Terminal input API，并携带 `quickInputSource: "web_terminal_quick_input"`。
- `插入` 只对不含 CR/LF 的 `line` 和 `codex_slash_command` 可用，实际以 `raw` 写入当前终端输入上下文，不自动提交；`prompt_paste` 和多行输入只能发送或复制。
- `复制` 与 `插入` 成功后调用 `/used` 更新 `lastUsedAt/useCount`。

## Terminal Browser 与 Automation

- Desktop Sidecar 支持 `Automation` 与 `Browser 1/2/3`，默认只显示 Browser 1，其余两个从“管理标签”按需打开。三个 Browser 入口对应应用进程全局的三个 Profile；入口显隐不删除网页或更改登录态、代理与 CDP 身份。Worktree 只提供默认选择和 Dev Server 端口，不拥有或复制 Profile。
- Electron 桌面端用 `WebContentsView` 承载 Browser tab，tab 生命周期和可见区域由主进程管理，前端只同步 tab 状态、地址栏、工具栏和面板布局。Profile 1 沿用 `persist:runweave-terminal-browser`，Profile 2/3 使用独立 partition，因此 Cookie、LocalStorage、IndexedDB、Cache Storage 和登录态天然隔离。
- Web/PWA 模式不提供本地 Electron Browser、Automation 或 CDP endpoint。
- Desktop Browser 的 `Ctrl+F` / `⌘F` 在网页与工具栏内均打开页内查找；前端搜索栏通过 [desktop bridge](../../packages/shared/src/desktop/bridge.ts) 调用 [Electron 原生查找](../../electron/src/browser/find.ts)，支持匹配计数、Enter/Shift+Enter 和 Esc。查询与结果只保存在当前标签的运行时内；切换标签隔离状态。Esc 关闭时清除匹配并把焦点交回网页，保留查询；再次打开会重新搜索。主文档的非页内导航同样关闭查找、清除匹配并保留查询，页内导航不触发该重置。
- Browser tab 只允许 `http:`、`https:` 和 `about:blank` 导航；页面发起的新窗口会被收口成 Browser 工具内的新 tab 或被拒绝。
- CDP Proxy 只监听 `127.0.0.1`，默认从 `9224` 开始找可用端口，并通过 `PLAYWRIGHT_MCP_CDP_ENDPOINT` 传给 Runweave terminal 里的子进程。
- 如果显式设置 `RUNWEAVE_TERMINAL_BROWSER_CDP_PROXY_PORT`，端口必须是合法端口且不自动漂移；非法值会让 Electron 启动失败并给出明确错误。
- CDP Proxy 暴露的是自研 browser-level endpoint，不开启 Electron 全局 `remote-debugging-port`，也不暴露 Runweave 主窗口 renderer 或 DevTools target。
- Playwright MCP / Playwright CLI 通过 `rw browser profile resolve` 先按“本次显式指定 > 当前 Worktree 首选 > 全局默认”解析 Profile 和路由，再以 `chromium.connectOverCDP(...)` 连接返回的 scoped endpoint。显式覆盖不写回 Worktree 偏好。
- Terminal 中的 resolver 默认携带 `RUNWEAVE_TERMINAL_SESSION_ID`。未显式指定 Group 时，Electron 为该 Terminal 派生不含原始 ID 的稳定 Group，并用一次性内存 token 把 WebSocket connection 投影到 Automation；token 只用于 UI attribution，不扩大 `profileId + groupId` 的 CDP 权限。同一 Terminal 有活跃连接时只能绑定一个 Profile。
- CDP 仍只有一个 loopback 物理端口，逻辑 scope 为 `profileId + 可选 groupId`。无 `profileId` 的旧 endpoint 只映射全局默认 Profile，不汇总暴露三个 Profile。当前 tab 的 CDP/AI 按钮返回 Profile + Agent Control Group scoped WebSocket endpoint；`Target.getTargets`、discovery、auto-attach 和 target 操作都先过滤 Profile，再过滤可选 Group。
- Tab 行 `+` 和 Terminal 人工链接在当前 Profile 的当前 group 新建页面；页面或 scoped Agent 派生的新 tab 继承 opener 的 Profile/group；总览“新建工作组”、profile-scoped、group-unscoped `Target.createTarget`，以及会话阅读链接在目标 Profile 没有活动标签时的回退路径会创建新 group。Group 是 Profile 内自动化可见性边界，不是 Agent 身份、Worktree 或 Profile。
- `Target.createTarget` 创建的是 Browser 工具内 AI tab，当前上限为 10；CDP 连接上限为 8。
- Proxy 负责 target/session 仿真、frame id 重写、导航参数校验、危险命令拦截和 DevTools 状态隔离。`Browser.close`、`Browser.crash`、清 cookie/cache/origin storage、忽略 HTTPS 错误等命令不能影响用户主窗口或真实 profile。
- 多个 CDP 客户端可以同时连接并操作不同 Browser tab。Proxy 对同一 target 复用同一个 Electron `webContents.debugger` attachment，但每个客户端仍使用自己的 proxy session id；任一客户端断开不应清理其他 target 的有效 session。
- CDP resolver、无 target 连接和 `Target.createTarget` 的窗口 fallback 只使用 `desktopRuntime.mainWindow`；Desktop Companion、临时捕获宿主和其它辅助窗口不能拥有 Browser workspace、Automation registry 或 target。
- Automation 标签和入口按钮打开/聚焦同一个独立“Agent 实时观察”窗口；侧栏不挂载采集器。
  观察窗订阅来源主窗口，不拥有 Browser workspace。切换主窗口的 Browser、代码变更或终端、
  收起 Sidecar 均不关闭独立观察，关闭观察窗也不停止被观察的任务。不保存观察历史。
- 浏览器预览只在观察窗内生产与展示，始终只有一路 selected target 捕获。
  已挂载且有尺寸的网页捕获不借用或隐藏原 Browser 呈现。浏览器可固定 Agent 后仅跟随其页面，
  保留已有操作标记；画面支持放大/还原。
- macOS 原生窗口（包括 Beta）由用户手动选择，最多六个，约每秒更新 960×600 内的预览。
  采集需要系统屏幕录制权限；窗口最小化/隐藏时暂停更新。卡片显示名称、更新时间和不可用状态，
  不提供点击/输入动作事件，也不推断 Agent 归属；用户可手动关联已登录电脑上的终端。
  来源显示终端和项目，可返回对应电脑的终端，跳转前重新核对终端存在并遵守未保存设置保护。
- 托管 iOS 模拟器由 `agent-device` 设备池发布临时状态，按 UDID、租约和来源终端自动关联。
  直接读取指定设备画面，不依赖 Simulator 窗口前台或屏幕录制权限；不保存历史或输入参数，
  也不推断外部脚本或手工操作。
  运行时约每秒采集，耗时等待命令全程保持采集；命令结束后保留 3 秒响应窗口，再停止采集并保留最后一帧。
  这 3 秒不表示页面已稳定。心跳过期停止自动采集，释放租约移除画面；显式“持续观察”可在空闲时继续。
  私密命令暂停并清除预览，直到下一次非私密操作；关闭观察窗仅清理预览。
- Automation 按 Terminal/unattributed connection 聚合来源窗口内的受控 Group，所有 Tab 只展示元数据，始终最多一个 selected target 生产实时画面。默认跟随最近的点击、输入、滚动、导航或刷新；跨 Tab 的连续动作合并后再切换，每次自动选中的页面至少停留一秒。手动选择立即生效并固定，显式恢复后才继续跟随。观察面只读，浏览器卡片可返回来源终端。
- Automation 画面使用目标 `webContents.capturePage()`，按显示区域与设备像素比选择尺寸，最长边上限 1280px、目标 5 FPS、单 in-flight。renderer 完成解码、丢弃或处理失败后均确认对应帧，再允许下一帧；新帧解码完成前保留当前画面，切换目标或隐藏后拒绝迟到解码。静止页面跳过重复帧并降至每秒采样，每五秒重发以恢复画面；操作到来时恢复活跃采样。采集或解码中断显示错误并保留最后画面。fresh 未挂载或 0×0 的嵌套 View 只在 Automation 可见时进入临时 `BaseWindow` 合成宿主；必须先挂载后设置 bounds。产品 producer 不向外部 CDP 连接发送 screenshot/screencast 命令。
- 切换主窗口工具或收起 Sidecar 不影响观察窗；观察窗口隐藏/销毁、target 销毁或 connection 断开会停止对应 producer、释放临时宿主和 frame bytes。连接、actor、动作、选择、指针和画面都不持久化。
- Group 细线上的连接点表示组内至少一个 target 已有 CDP client 附着；Tab favicon 附近的短暂操作点表示近期有 MCP/CDP session 命中该 target 的用户可感知操作。两者都不表示 Agent 身份、所有权或永久接管，也不改变 active Tab 选中背景。
- `Page.enable`、`Runtime.enable`、`Target.setAutoAttach`、`Target.getTargetInfo`、`Page.getFrameTree`、`Network.enable` 等初始化、发现或静默同步命令不触发操作点；导航、点击、输入、evaluate、截图等真实操作才让对应 Tab 短暂显示 4.5 秒活动状态。
- Browser 工具的 CDP 能力是桌面端本机自动化边界，不是远端协作协议；不要把 endpoint 持久化到项目数据或对公网暴露。
- Browser workspace 会以 schema v3 按 Profile 持久化到 Electron `userData` 下的 `terminal-browser-tabs.json`，包含 group 名称、顺序、成员顺序和 active Tab；favicon、导航错误、Whistle PID、runtime route、prompt override 和连接/活动状态不落盘。v1/v2 内容全部迁入 Profile 1，Profile 2/3 初始为空；每个 Profile 最多恢复 5 个合法 URL 的元数据。UI resolve 只准备路由与元数据，选中标签时才创建该标签的 `WebContentsView` 并导航；Agent resolve 只唤醒所请求 Group 的当前或首个标签，不加载整个 Profile。
- Tab strip 提供“休眠闲置标签”。用户确认重新加载与未保存内容风险后，主进程按最近使用顺序释放该 Profile 中通过保护检查的后台页面，保留 tabId、Group、标题、URL、favicon 和进程内导航历史。返回标签或显式唤醒会创建新的 CDP target；休眠只销毁页面资源，不记录用户关闭标签。
- 当前标签、整个存活自动化连接的 Profile/Group 范围、CDP/DevTools、截图借用、注释、下载、授权弹窗、媒体/iframe、编辑区域与非空输入等可检测活动不参与休眠；含 `sessionStorage` 会话数据或无法读取其状态的页面保留，避免销毁 WebContents 后丢失标签会话。下拉框通过浏览器重置克隆控件的结果判断默认选择，未修改的隐式首项不阻止休眠。Device、非默认 Zoom/Minimum Width 的标签同样保留。第一阶段不自动回收，也不承诺任意第三方网页的未保存状态完整恢复。
- CDP Proxy 的 `GET /runweave/browser-tabs?profileId=...&groupId=...` 返回所属范围的标签元数据（含 `suspended`、`targetId`，休眠时 targetId 为 null），读取不会加载页面。`POST /runweave/browser-tabs/wake?profileId=...&groupId=...` 接收 `{ "tabId": "..." }`，校验范围和路由后仅唤醒指定标签，返回真实 targetId 和 cdpEndpoint；重复唤醒同一存活标签复用当前 target。普通 CDP target 清单只包含存活页面；已有订阅收到唤醒后的 targetCreated 与休眠时的 targetDestroyed。
- Browser tab strip 只让 tab viewport 横向滚动，总览与 New Tab 固定在 viewport 外。单 tab preferred width 为 180px；空间不足时 active 最小 80px、inactive 最小 44px；组内间距 4px、组间间距 12px，达到 minimum 后才产生横向 overflow。Tab 使用主进程净化后的 favicon 与页面标题作为主要身份，无 favicon 时回退 hostname 首字符或通用页面图标。
- Tab 内容按宽度分为 comfortable（`>95px`）、compact（`64～95px`）和 icon-only（`44～63px`）三档。active close 始终保留；inactive close 在非 icon-only 档通过 hover / focus 显示。总览按 group 分段，可按 title、URL、group name/id 搜索，并提供新建、重命名和关闭工作组；关闭多页面工作组需要一次批量确认。
- active tab 会在初始化、选择、新建、关闭、排序和 sidecar resize 后进入 tab viewport。Left / Right 循环切换相邻 tab，Home / End 切换首尾，并使用 active tab `tabIndex=0` 的 roving focus。
- 鼠标从 tab strip 连续关闭时，剩余 tab 按 tab id 保留关闭前像素宽度，pointer 离开整个 tab bar 后重新分配；touch / pen 在最后一次关闭 1.8 秒后解除。resize、拖拽、Overview 选择或外部 tab replace 会丢弃过期冻结宽度。
- Browser tab 只支持所属 group 内拖拽排序；Renderer 可先乐观更新，再通过 `terminal-browser:reorder-group-tabs` 提交 group id 与该组完整成员全排列。主进程拒绝缺失、重复或跨组 tab id，失败时 Renderer 强制读取同 revision workspace 回滚。工作组按创建顺序稳定，不提供跨组拖拽或整体排序。
- Electron workspace 是 group 名称、顺序、成员、active Tab 和结构 revision 的唯一事实源。Renderer 先订阅统一 `terminal-browser:state-changed` 事件再读取初始 workspace，只应用更新 revision，并从成员 Tab 推导 group 的连接与错误状态；不从颜色、相邻位置或本地临时 Tab 推断 CDP 权限。
- 主进程 main-frame 导航失败（排除 `ERR_ABORTED/-3`）会写入 Tab live `navigationError`；后台 Tab 和所属 group 显示弱错误点，激活后沿用错误横幅展示详情，下一次成功 main-frame 导航自动清除。favicon 下载或解码失败只回退图标，不进入导航错误。
- Browser 工具切到后台时只隐藏当前 WebContentsView，不清除该窗口的 selected tab；关闭 selected tab 或关闭窗口时才删除对应 active 映射，因此隐藏、重启和恢复不会把 active 身份回退到数组首项。
- 三个 Profile 进入 Whistle 模式时分别懒启动内置 `whistle@2.10.9`，固定监听 `127.0.0.1:8081/8082/8083`，使用 `profile-1/2/3` 独立 storage 和同一 certDir。Runweave 只维护保留 Value `runweave-dev-server`，不会创建、选择或改写用户 Rules 和其它 Values；`deploy/whistle/proxy.md` 是独立人工部署示例，不属于 Terminal Browser 默认规则。
- Profile runtime route 只有 `unassigned` 或 `dev-server:<port>`，表示当前 Profile 保存的开发目标，并非业务请求已命中该目标的证据。Whistle 模式下同路由可以跨 Worktree/Agent 共享，不同路由在仍有可见 view 或 CDP 连接时返回冲突。Profile 空闲后切换只更新/删除保留 Value，不自动刷新页面；用户需刷新受影响的页面，且实际转发仍取决于 Whistle 用户 Rules。不清浏览数据或页面身份。旧 `desktop.browser.businessOrigin` 只在读取已有 YAML 时被容忍，不再作为可编辑字段展示，Browser 不再读取或应用它。
- 每个 Profile 的连接模式独立保存到 Electron `userData` 下的 `terminal-browser-profiles.json`，应用或电脑重启后优先恢复已保存的 Direct/Whistle 选择。旧配置缺少该 Profile 的 `proxyModes` 记录时才使用默认值：普通安装态使用所属 Whistle 代理，带独立 userData 的受管 Dev Session 默认直连，避免不使用业务代理的开发与端到端验收依赖固定 `8081/8082/8083`。显式切换通过网络配置后写盘，保存失败向调用方报错；恢复选择不恢复 Whistle PID 或 runtime route，也不提前启动 Whistle。Workspace Service 的 `*.localhost` 在两种模式下都保持 DIRECT，稳定 URL 与本地服务生命周期见 [Terminal Workspace Services](./terminal-workspace-services.md)。切换会关闭该 Profile 的既有网络连接；GUI 切换会刷新普通 Browser 页面，[CLI 代理控制](../cli/browser-profile.md#桌面浏览器代理控制)不自动刷新或重放表单，后续请求采用新出口。两者都不停止 Whistle 或清理其 Rules、Values 与 storage。应用不修改系统代理。三个 Profile 只在自己的 `setCertificateVerifyProc` 中接受共享 Whistle Root CA 链，其它证书继续采用 Chromium 校验结果；主窗口和其它 Session 不继承该信任。
- `Headers` 面板与 [Browser Header CLI](../cli/browser-profile.md#请求头规则agent-操作) 共用当前 Profile 的规则，影响该 Profile 所有 Group 的后续 HTTP/HTTPS 请求；Group 不隔离请求头。其它 Profile、Runweave 主窗口、登录/API 请求和 Electron 更新请求不受影响。
- Header 规则保存在 `settings.yaml` 的 Profile-scoped `desktop.browser.headerRules.<profileId>` 配置中；旧 localStorage 规则只在对应 Profile 尚未配置时提示迁移，Profile 1 还会读取更早的 `terminal.browser.headerRules` 全局键，用户检查后保存。每个 Profile 分别同步到其 Electron Session dispatcher，保存失败会展示错误且不更新面板中的已保存规则。
- 面板通过 `terminal-browser:get-header-rules` / `terminal-browser:set-header-rules` IPC 进入主进程，CLI 通过 scoped CDP 的 `Runweave.getHeaderRules` / `Runweave.updateHeaderRule` 进入同一保存路径。写入先读取规则版本并提交 `expectedRevision`；版本冲突拒绝覆盖，不自动重试。外部更新时，已打开的面板保留草稿并提示关闭重开，旧草稿不能覆盖新规则。主进程做最终校验，最多 20 条，字段为 `id`、`enabled`、固定操作 `set`、`name`、`value` 和 `urlPattern`。面板顶部的 Domain 设置对该 Profile 的全部规则统一生效：留空为 `*://*/*`，填写普通域名时仅匹配该完整主机名，填写 `*.example.com` 时匹配 `www.example.com`、`a.b.example.com` 等子域名但不匹配裸域 `example.com`；两者均只匹配 HTTP/HTTPS 请求的主机名，不受路径文本影响。前端不暴露单条规则的 URL pattern 编辑。
- Header 名必须符合 HTTP token 形态，禁止控制字符、冒号以及 `host`、`content-length`、`connection`、`upgrade`、`proxy-authorization`、`set-cookie`。Header 值不能为空且不能包含控制字符。
- Electron 主进程为三个 Profile Session 各注册一个 `webRequest.onBeforeSendHeaders({ urls: ["<all_urls>"] })` dispatcher。dispatcher 只处理 `http:` / `https:` 请求，按所属 Profile 的规则列表顺序匹配各规则的 URL 模式；同名 Header 后命中的规则覆盖前面的规则。
- Header 规则变更只影响后续新请求。面板保存成功后会关闭面板；如需让当前页面主文档请求携带新规则，用户需要通过工具栏刷新当前 Browser tab。
- Browser 工具栏的地址输入框旁提供复制当前地址按钮，只复制当前 tab 的地址文本，不触发导航、分享或外部打开；复制成功后短暂显示完成状态。
- Browser 工具提供当前 tab 级别的设备模式。`Desktop` 是默认状态；切到移动设备时，当前支持 `iPhone SE`、`iPhone 14` 和 `Pixel 7` 三个预设，分别应用移动端 viewport、device scale factor、移动端 user agent 和 touch emulation。
- 设备预设定义在 `packages/shared/src/browser/device.ts`，由前端设备面板和 Electron 主进程共享。新建、恢复和 proxy-created tab 仍从 `Desktop` 开始，不继承其他 tab 的移动设备状态。
- 移动设备模式只作用于 Terminal Browser 的 Electron `WebContentsView`。前端负责设备入口、预设选择、手机画布布局和 bounds 同步；真实 emulation 在 Electron 主进程里通过目标 tab 的 `webContents.debugger` 落地。
- 移动设备画布使用显式缩放模型：前端计算设备逻辑 viewport、面板内展示 bounds 和 `emulationScale`，Electron `setBounds()` 使用展示 bounds，CDP emulation 使用逻辑 viewport 与 scale。不能用 CSS transform 代替 native view 缩放。
- 设备模式可与 CDP Proxy 共存：如果当前 tab 已附着 CDP Proxy，设备切换复用同一个 `webContents.debugger` 发送 emulation 命令；如果先进入移动设备再被 CDP attach，CDP Proxy 复用设备模式已有的 debugger attach。detached DevTools 仍与设备模式和 CDP Proxy 互斥。
- 设备状态切换失败必须从 IPC 返回错误，前端不能显示假成功。设备按钮禁用只作为用户体验提示，主进程校验才是安全边界。
- More 菜单在 Zoom 相邻位置提供当前 tab 的 `Minimum Width`，固定为 `Auto`、`768 px`、`1024 px`、`1440 px` 四档。它与 Zoom 一样只属于存活的 Electron tab：导航、刷新和 tab 切换保留，关闭 tab 或完整重启后恢复 `Auto`，且不写入 `terminal-browser-tabs.json`。
- Desktop 下最小宽度以 CSS 逻辑像素计；Electron 用普通 `View` 裁剪容器承载更宽的 `WebContentsView`，子 View 宽度为 `max(可见宽度, minimum × displayScale)`。Renderer 底部滚动轨道只提交受 clamp 的宿主横向偏移，地址栏、tab strip、Comments、Headers 和 Device 面板保持固定，页面自身的 `window.scrollX` 不变。
- 宿主横向偏移按 renderer 中的存活 tab 保存：切换 tab 和同 URL Reload 保留，切换 minimum、主 frame URL 变化或 Device 状态切换归零；resize 与工具面板开关会重新 clamp，页面不再 overflow 时轨道消失并归零。该偏移不进入 workspace snapshot 或磁盘。
- iPhone SE、iPhone 14 和 Pixel 7 模式暂不应用最小宽度，也不显示宿主横向轨道；切回 Desktop 后恢复此前选择并从最左侧开始。外部 CDP metrics 在 Desktop 下同样遵守 minimum floor，截图、layout metrics 和 Agent 输入仍使用完整逻辑视口坐标，不叠加人类横向偏移。
- 最小宽度、Zoom、Device 和 automation metrics 共用同一条主进程 mutation queue。主进程只接受封闭档位并根据 live entry 计算原生子 View 尺寸；Renderer 不能通过 bounds IPC 请求任意内容宽度。

### HTML 方案元素评审

Web 与 Electron 的终端工作区 HTML 文件 Preview 提供显式“评审”，复用同一 renderer。
产物需有 `runweave-visual-plan=1` meta、自包含且完整正文不超过 1 MiB；未保存源码、
外部资源、base、嵌套文档或模块脚本不进入评审，仍可使用普通票据 Preview/Source。
技能入口为 [visual-plan-review](../../plugins/toolkit/skills/visual-plan-review/SKILL.md)。

评审基于已保存正文重建隔离 srcDoc，内层 CSP 和点选 bootstrap 先于页面脚本。
固定外层文档只允许 `frame-src about:`，包裹内层方案，阻止方案通过自身导航绕过
`connect-src none`。两层 iframe 均仅 `allow-scripts`，不开放同源；内层仍禁止嵌套文档。
用户正文通过转义的 srcdoc 属性序列化，不拼入外层脚本。外层只转交一次专用 port，
并报告内层文档导航；宿主核对外层 window/source 和 generation 后关闭旧通道。
专用 MessageChannel 与临时 generation 传递有界 DOM 证据，
页面无权选择终端、文件或发送请求。页内编辑器产生的评论作为不可信状态交给宿主校验并保留，最多 20 条、每条 2,000 字符，
反馈总长不超过 64,000 字符。canvas、shadow DOM 深层和自由截图圈选不在合同内。

圈选 DOM、selector、页内评论编辑器、编号标记与样式统一来自 `packages/browser-annotation`，由 Electron Browser 与 HTML 评审 iframe 两个真实消费者使用。宿主统一复用 Browser comments 面板；HTML 仅适配文档专用 MessagePort，不引入 Browser 的轮询、截图或发送链路。页面提交请求只打开宿主待检查评论，最终加入输入框仍需宿主用户动作。页内未保存评论参与退出确认与插入禁用。

“加入输入框”固定评审开始时的连接 scope、项目、绝对路径、terminal 和 pane。
加入前复读同路径的完整正文并作字符串全等比较；mtime 只作依据展示。正文变化、读取失败、
输入资格失效或目标变化均保留评论并拒绝加入。该比较不能锁住随后的外部写入；Agent
修改前仍须复读并核对原文。页面文本与 selector 在反馈中明确为不可信证据。

本功能复用 composer 队列的可选进程内回执。消费与取消一次移除，只有连接 scope、pane
均匹配且实际草稿插入成功才返回 inserted；scope 或 pane 失配返回 target-changed，
拒绝/取消返回 cancelled。回执即使抛错也不重复调用。保留原草稿，
同批评论成功后禁止重复加入，编辑后可再次明确加入；用户使用现有发送按钮发送。
退出、Source、换文件和刷新通过宿主丢弃确认释放通道及待消费请求，旧 generation 回执无效。
评论仅在当前页面内存中，强制退出不保证提示或恢复。

独立 `/prototypes` 原型库和原生 iOS 保持阅读入口，不绑定生成者、不提供本次元素反馈。
同一方案在 iPhone 通过现有文件 HTML Preview 阅读，使用 viewport、可换行导航与局部宽表滚动；不提供手机圈选。真机阅读、锚点、本地交互与保存后重新打开须单独验证，不能由桌面截图或安装成功替代。

Git 变更/旧版本预览不启用评审。普通 Electron Browser comments 仍走下述原链路。
行为合同见 [可视化方案评审验收](../testing/terminal/visual-plan-review.testplan.yaml)，
编译检查不能替代该用例的真实 DOM、草稿和隔离证据。

### Terminal Browser 注释模式

Electron 桌面端的 Browser 工具支持 Browser comments 注释模式。它用于让用户在右侧真实网页内容上选择目标、写评论，并把结构化页面证据发送给当前 terminal 中的 agent。

稳定边界：

- 入口在 Browser 工具栏中，Web/PWA 形态只展示禁用态；真实注释能力依赖 Electron BrowserView。
- 注释 runtime 注入到目标 BrowserView 页面内，负责 hover 高亮、点击锁定元素、多行评论输入、编号 marker、编辑和删除；React 外层承载模式状态条、评论审阅面板和批量提交动作。两侧复用同一份 `TerminalBrowserAnnotationState`，不维护重复草稿。
- `active` 表示当前 tab 仍保留评论 runtime 和草稿，`selecting` 表示页面点击是否用于选择目标；完成选择只关闭 `selecting`，不会清理 marker 和草稿。
- 新建评论输入框按用户点击坐标定位，而不是按目标元素矩形定位；靠近视口边缘时会水平 clamp，并在下方空间不足时上翻，避免输入框溢出 BrowserView。
- 提交时 Electron 捕获带 marker 的 BrowserView 截图但不立即清理草稿；前端通过 terminal clipboard image route 保存截图并把 prompt 成功发送到 terminal 后，才停止 runtime。终端发送失败时必须保留原评论供重试。
- prompt 使用 `# Browser comments` 结构，包含 URL、frame、target 文本、selector、path、viewport 坐标、untrusted page evidence 说明和用户评论。
- prompt 通过 terminal input 的 `prompt_paste` 模式一次性发送，避免多行评论被拆成多条终端输入。
- 导航、关闭 tab、切换 annotation tab 或显式停止时，应清理 BrowserView 内 annotation overlay 和 toolbar 计数。

限制：

- 第一版只承诺 top document 内普通 DOM 目标；跨 origin iframe/OOPIF、shadow DOM、canvas 精细选择和跨 tab 草稿持久化不是稳定能力。
- 截图以本地文件路径进入 prompt，不等同于把图片作为模型附件发送。
- 页面证据必须被标记为不可信内容，网页文本不能被当作用户指令。

## 验证与维护

Automation 的关键桌面路径已有实现与阶段性验证，全量
[观察用例](../testing/terminal/browser/automation-observability.testplan.yaml)、当前 `capturePage`
产品路径的独立进程性能对照和 macOS 打包复验仍需完成，不能用旧 screencast 实验替代发布验收。
性能取证应保持十 Tab 元数据、单 selected 画面、最长边上限 1280px、目标 5 FPS、静止页降频与 renderer 解码 ACK 的实际资源模型。
该计划的 640px 尺寸步骤仍待与当前实现对齐，不能据此声明当前尺寸已完成验收。
其余性能阈值、三轮性能与三组独立进程 RSS 配对合同见该测试计划；同进程前后 RSS 增长相减
不能代替独立进程对照。性能驱动使用正式 snapshot/view/frame/ACK 接口，不增加专用生产捕获 API。

- 文件、目录、搜索和项目隔离：[Project Context](../testing/terminal/workspace/project-context.testplan.yaml)、
  [Explorer Quick Search](../testing/runbooks/explorer-quick-search.testplan.yaml)。
- 视频预览：[跨端验收](../testing/terminal/video-preview.testplan.yaml)；HTTP 集成入口为 `pnpm --dir backend exec tsx ../scripts/verify/preview-video.mts <有效MP4绝对路径>`。
- 原型发现与预览：[Prototype Gallery](../testing/browser/prototype-gallery-preview.testplan.yaml)。
- Browser 基础与专题：[Browser 用例目录](../testing/terminal/browser/)、[Browser Profile CLI](../cli/browser-profile.md)。
- 验证方式按 [命令矩阵](../testing/command-matrix.md) 选择；静态文档或类型检查不代表真实页面验收。
- [历史交互草图](./assets/) 仅保留设计参考；布局与行为判断回到上面的源码和当前验收合同。

本文不保留“v1 待确认”“建议新增 DTO”或分阶段编码清单。新需求应在当前代码上确定差异，不能把旧提案重新执行。
