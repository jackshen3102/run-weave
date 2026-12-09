# iOS 架构与协议边界

Runweave iOS 是独立的原生客户端。Xcode host 装配 Swift package，Swift package 仅依赖 SwiftTerm，
业务数据通过 Backend HTTP/WS 获取。构建不读取其他客户端源码；协议兼容以真实接口和 Swift DTO 为准。

Mac 桌面为限定架构例外：宿主通过独立 Swift 远控包直连明确配对的 Mac Host，
不导入 Backend/Electron 实现或复用 Backend 长期凭据。目标身份、生命周期、来源与验收合同
见 [Mac 局域网远控](../../../docs/architecture/remote-desktop.md)。

```text
ios/RunweaveNative → RootView → AppSession
                               ├─ APIClient → Backend HTTP
                               ├─ EventStream → terminal-events WS
                               └─ SessionController → terminal WS
                                      └─ SwiftTermSurface → UIKit / SwiftTerm
```

## 归属与生命周期

| 入口                                                        | 职责                                                           |
| ----------------------------------------------------------- | -------------------------------------------------------------- |
| `App/RootView.swift`、`Features/Connections`                | 导航、连接管理和主题                                           |
| `State/ConnectionStore.swift`                               | 本地连接列表与当前连接，不保存明文凭据                         |
| `State/AppSession.swift`                                    | 连接、认证、导航与命令协调；按 generation 丢弃过期响应         |
| `State/HomeState.swift`、`State/TerminalDraftStore.swift`   | 首页记录、结构与完成队列、按终端的草稿通知；不转发到全局上下文 |
| `State/StateProjection.swift`                               | 只发布消费值的变化；覆盖时暂停呈现，返回时同步最新值           |
| `Services/APIClient.swift`                                  | 规范化 endpoint、认证、HTTP 错误分类与请求                     |
| `Features/Terminal/SessionController.swift`                 | 终端连接、输入确认、事件与资源释放                             |
| `Features/Terminal/LocalHistoryScrollController.swift`      | tmux 本地只读彩色历史缓冲、分片预热、pane 隔离与手势接力       |
| `Features/Terminal/EventStream.swift`、`Rendering`、`Input` | 传输、解析显示和用户输入分别归属                               |
| `Features/Preview`、`Features/Media`                        | 文件审阅与单文件操作、附件上传，业务错误由所属区域展示         |
| `State/DiagnosticStore.swift`、`ios/Diagnostics`            | 日常脱敏日志与内部验证入口，二者分开                           |

源码路径相对于 `Sources/RunweaveIOS`，host 及内部验证目录除外。
终端关闭释放本客户端资源，不结束远端 tmux；连接切换使旧请求、socket 和缓存失效。

首页摘要、执行状态、元数据写入标记、响铃和草稿更新由各自的数据 owner 保存，
不通过 `AppSession.objectWillChange` 广播。首页的列表成员、搜索结果及聚合状态与单行文本分别观察；
当前终端只订阅自己的展示值，其他终端的未读完成由独立队列按钮消费。重复值不产生界面通知。
记录以电脑 scope 和 terminal ID 隔离；切换电脑先使旧记录失效，再创建新记录，不能按相同 ID
将新电脑数据灌入仍被旧视图持有的记录。展示投影不能代替执行命令时的实时权限、身份和 revision 校验。

文字草稿与附件分别按 terminal ID 通知。归档仍由连接 scope 管理，原发送 revision、迟到确认和
未确认输入规则保持；清空当前草稿保留该 scope 的订阅身份，跨电脑切换才废弃旧记录。
被阅读、输入或其他模态页面覆盖的终端暂停无关展示更新，owner 继续接收数据，返回时读取最新值。
列表行的暂停条件包含实际路由，不能只依赖 List 子项的 `onDisappear`。被覆盖页面的标题等呈现输入
也读取冻结投影，不能因其他局部模型刷新而通过实时 getter 绕过暂停。命令动作仍读取实时 owner。
原始输出仍直接进入 `SwiftTermSurface`，不经过上述列表或草稿发布链。

UIKit 阅读呈现桥只在对象身份、目标、标题或转发环境变化时替换 hosting root；
相同输入保留原 root 和滚动位置。被浏览器覆盖的 Markdown 不应因其他终端摘要重新布局。

终端 WS 的 `notice` 是可继续使用的恢复提示，不进入失败或停止重连状态；`error` 仍表示失败。
手动重连独立于写入权限：已登录的前台客户端可在离线时立即检查 Backend 并重新连接，
但离线时不能发送输入。切换连接或终端后，旧的手动重连结果不会连接到新目标。
旧 socket 的发送失败回调不能停止新连接；当前 socket 发送失败时继续走接收循环的重连，
仅重同步窗口尺寸。输入结果未确认仍显示提示，不自动重发输入。
设备 online/offline 与后端 TerminalState 分开管理；socket open 不等于业务已连接。
短暂 `inactive` 保留连接，进入 `background` 才暂停传输和恢复任务。
网络路径变化后的 WebSocket 存活探测等待最多 5 秒。终端因 `1013` 关闭后按
5/10/15 秒最多自动恢复三次；普通传输断线按 2 秒递增、最多 30 秒退避。
两种重试次数均在连接保持至少 30 秒后重置，`1008`/`1011` 仍停止恢复。
URLSession 未暴露远端关闭码时使用普通传输退避，不把 `1005` 推断为 `1013`。

## 同一电脑的多线路连接

电脑的本地 ID 和草稿 scope 保持稳定；线路数组保存地址及优先级。自动模式逐条尝试，
当前线路可用时不抢切；固定模式只重试指定线路，删除固定项后等待用户选择。
`ConnectionRouteResolver` 统一处理前台、通知与电量请求的 endpoint，
`ComputerCredentialSession` 按 Keychain account 共享凭据和一次在途 refresh。
每条身份探测预算 2.5 秒，认证检查单次 5 秒；失败按 5/15/30 秒退避，后台取消。
当前线路验证遇到暂时性网络或服务不可用时，保留现有传输，间隔 1 秒复核一次，
再次失败才交给选路恢复；身份不匹配、无效证明和重定向不进入此复核。
刷新响应丢失时保留草稿并要求重新登录，不在其他线路重放可能已被消费的 refresh token。

新线路先使用随机 nonce 验证已绑定的 Ed25519 公钥，再发送已有认证。
首次绑定只来自用户原先登录的地址；其他地址不能反向覆盖信任。
未绑定身份时，更正地址会要求确认新地址并重新登录；成功后持久保存该登录地址，
失败则保留原地址。更正地址本身不会授权向新地址发送旧凭据。
旧 Backend 保留原单线路能力；身份变化需要显式重新登录或扫码确认。
所有 HTTP 传输拒绝自动重定向；签名不能替代 HTTPS，也不能防止明文 HTTP 的主动转发攻击。
Backend 协议及持久身份边界见 [移动端架构](../../../docs/architecture/app-mobile.md#电脑身份协议)。

同电脑切路关闭旧 APIClient，使旧业务响应失效，等待已发 refresh 收敛后替换传输；
保留终端 controller、SwiftTerm surface、terminal ID 和未发送草稿，不重放写入。
原生终端页面按电脑、终端和 controller 身份保持，不因 transport generation 重建；
真正替换 controller 时重新建立绑定它的页面状态。首页行以所属记录对象区分身份，
避免不同电脑复用同一 terminal ID 时继续使用旧 scope 的 StateObject。
跨电脑切换仍清理原会话状态。RemoteDesk 使用独立 Host 连接，不参与 Backend 选路。

配置独立保存在 `native.connections.v2`。首次使用由用户重新录入电脑与登录，
不导入旧配置、凭据、草稿或通知绑定；旧数据保留。v2 损坏时显示错误，不能静默退回 v1。
新电脑的凭据、草稿和通知绑定使用稳定电脑 scope。旧通知归档仅保留读取兼容，不发布为新电脑。
通知归档按保存的绑定键与当前电脑 scope 分离：旧 scope 绑定保留在持久化归档中，
不参与续订、撤销、角标轮询或角标推送匹配；当前 scope 绑定继续使用原通知流程。
旧版回滚只能看到保留的 v1 配置和原账户，不能合并 v2 新增线路及新草稿。

## 协议来源

Swift 不直接导入 TypeScript。修改接口时同时核对 Swift `Contracts/`、`Services/`、`Features/Terminal/`
与仓库的 `packages/shared/src`，并对真实 Backend 取证，不再维护依赖已删除客户端源码的迁移哈希。

| 能力       | Backend 合同                                                                           |
| ---------- | -------------------------------------------------------------------------------------- |
| 认证与健康 | `/api/auth/*`、`/health`；`X-Auth-Client: app` 和 Bearer                               |
| 首页与事件 | `/api/app/home/overview`、`/ws/terminal-events`                                        |
| 终端       | ticket、session metadata、scrollback/ansi、terminal WS、input、interrupt、clipboard-\* |
| 文件与变更 | `/api/terminal/project/:id/preview/*`，项目作用域与后端权限共同约束                    |
| 诊断       | Backend diagnostic logs 的 start/stop/upload 合同                                      |

tmux 终端收到首屏 `snapshot` 后，由 `LocalHistoryScrollController` 通过
`GET /api/terminal/session/:id/scrollback/ansi` 拉取带 ANSI 与软换行合并的受控历史（上限 5,000 行、1 MiB），
按 16 KiB 分片异步喂入与实时层同视口对齐的只读 `SwiftTermSurface`；新输出按 600 ms 静默（或前台持续输出满 3 秒）
单飞刷新待命缓冲，阅读期间不覆盖当前视口与选区。`scroll-state.owner == "history"` 且远端未处于 `copyMode` 时，
实时层上滑零延迟切入本地 `UIScrollView` 像素级滚动与惯性减速，此时 `scrolledBack == true` 阻止完成通知误标已读，
离线亦可点击「回到底部」或滑到底部退回实时层；发送输入确认后自动归位。`owner == "application"`、切换 `paneId`
或旧 Backend 返回 404 时，分别直通远端 `normalized-v1` 滚轮、作废旧 pane 缓存或回退远端 copy-mode。

`app` 是服务端认证与接口命名的一部分，删除旧客户端不重命名这些协议或改变权限。
Backend、Web/Electron 和 App Server 继续由仓库各自入口维护，iOS 不承担其进程生命周期。

## 开发资源

首页「… → 开发资源」进入当前电脑的测试资源页；只在进入、手动刷新及显式释放后读取。
原生页面使用共享 HTTP 合同的 Swift DTO，详情和确认均留在原生导航内。电脑资源、释放与重启边界
见 [开发资源合同](../../../docs/architecture/development-resources.md#原生-ios)，验收见
[原生计划](../../../docs/testing/app/ios-development-resources.testplan.yaml)。

## Agent 会话阅读

终端工具栏进入原生全屏阅读页，复用当前 `SessionController`，返回不重建终端。
`ConversationReaderModel` 只在打开及手动刷新时调用 `APIClient.terminalConversation`，
正文仅存于打开页面，关闭即取消请求并释放；不接入 History 或首页摘要缓存。
`AppSession.generation`、terminal/controller 身份、请求序号与已绑定 target 共同隔离迟到响应。
单一纵向 ScrollView 使用 MarkdownUI，代码/表格内部横向阅读；长消息刷新锚点保留消息内偏移。
Mermaid 代码块使用固定版本 MermaidKit 的离线引擎与 strict 模式渲染，支持全屏缩放与查看源码，
渲染失败保留原文；普通代码不转换为图，非 Mermaid 且声明语言的代码块复用离线 `HighlightSwift` 按当前深/浅色外观异步高亮（单块 > 32 KiB 降级纯文本）。会话和文件预览共用该组件。链接只允许 HTTP(S)。完整跨端合同见
[Agent 会话阅读](../../../docs/architecture/terminal-code-preview.md#agent-会话阅读)。

## 终端长任务监控

终端「… → 长任务监控」打开原生底部面板；已开启时标签下显示状态条，点击进入同一面板。
手机复用 Web 的 `/api/task-supervision` 发现、开启与关闭接口，开关绑定 terminal ID，
目标、分类、续接额度和投递确认均取 Backend，不创建手机任务或在客户端计算结果。
Swift DTO 对照 `packages/shared/src/task-supervision.ts`，入口为 `Contracts/TaskSupervision.swift`、
`Services/TaskSupervisionService.swift` 和 `Features/Terminal/TaskSupervision/`。

终端页面在前台在线时每五秒读取，后台、离开终端或打开全屏浏览器停止读取；连接 generation、
terminal/controller 身份与请求序号丢弃迟到响应。离线保留本终端最近状态并标记过期，禁用开关写入；
关闭面板或退出 App 不关闭服务端监控。手动关闭开关成功后接收 JSON `null`，清除当前 watch 并重建面板导航，移除已加载的目标、判断和历史；再次开启使用新的 watchId。开关等待服务响应后更新，冲突或结果不确定只重新读取，不自动重发。
分类、阻塞、任务完成、达到续接上限和终端开关分别呈现；判断详情保留完整回复、输入快照及来源，
当前目标显示结构化目标、完成条件、约束和独立目标版本，旧记录回退到原文摘录；“查看原始任务”保留完整交接文本。编辑和重新生成先请求预览，核对差异后显式采用；过期、会话变化或离线禁用采用。
来源与版本历史按需从同一 Backend 读取，生成请求允许后端模型完成并随页面退出取消。采用不改变监控开关和续接额度，失败只刷新状态，不自动重发。当前判断和待确认提示只展示当前会话、
当前上下文轮次的记录。活动页保留历史判断、对应目标和监听身份。需要处理时返回原终端，沿用既有输入和权限处理入口。
当前合同见[任务监控架构](../../../docs/architecture/terminal-task-supervision.md)。

## 文件变更预览

`FilePreview` 按服务端能力选择图片、文本 Diff 或明确的不可预览说明，仅 Markdown/SVG/HTML 保留双模式。
源码预览统一由 `CodeSourceView` 渲染，提供固定等宽行号栏、横纵滚动、原生选区复制及 `:line:column` 定位高亮；`CodeSyntaxHighlighter` 基于固定版本 `HighlightSwift` 在本地离线异步着色并维护有界内存缓存，按 `@Environment(\.colorScheme)` 自动切换 GitHub Dark/Light 主题，不新增独立配色设置。语言解析优先按文件名与扩展名识别（兼容旧 Backend 对 `.py` 返回 `"plaintext"`），显式跳过 `.txt`/`.log`/`.csv`/`.tsv` 且不启用自动猜测；单文件超过 200 KiB 或 4,000 行、Markdown 代码块超过 32 KiB、Diff 单侧超过 150 KiB 或总行数超过 800 行时自动降级为纯等宽文本。文本 Diff 在预算内对新旧全文整篇高亮后按行切片回填以保留多行语法上下文；独立编辑页（`FileEditor`）保持原生纯文本编辑器。
暂存、工作区及删除前图片版本遵循[统一预览合同](../../../docs/architecture/terminal-code-preview.md#编辑冲突与-git)。
图片资源缓存键包含 kind、side 和内容版本；重试重新取得元数据，取消任务不标记已查看。
图片解码成功或文本内容可读后才更新已查看标记；二进制、超限、读失败不伪装成已查看内容。

## 定时任务

首页更多菜单进入原生定时任务页，Task/Run 与 Web/Electron 共用当前 Backend 的
`/api/scheduled-tasks`。Swift 合同见 `Contracts/ScheduledTasks.swift`，传输见
`Services/ScheduledTasksService.swift`，状态与页面见 `State/ScheduledTasksModel.swift`、
`Features/ScheduledTasks/`。手机不承担调度；关闭 App 不会关闭服务端安排。

可见页面在前台在线时轮询，切后台、进入终端或关闭页面停止读取；连接 generation 隔离迟到结果。
创建和立即运行使用稳定的幂等 key，修改/删除使用 expectedRevision；不确定的新建提交锁定当前表单，
重试沿用原请求，冲突保留草稿。时间预览、可用 Agent/权限、项目目录与模型目录均取 Backend。

运行中仅查看输出，服务端确认 recoverable 后才可按需恢复普通终端；attachmentState=ready
之前不导航、不自行重发 prompt。复用既有 terminalSessionId，原绑定被改用时先确认另开。
快捷指令的后台运行详情使用相同恢复服务；打开后关闭详情及所有任务列表弹层，进入终端对话 Tab。
无可恢复对话的已结束运行说明原因，并提供新建项目终端；新建前校验原 executionProjectId、cwd
与可用项目上下文一致，不回退到主项目。仍运行或 owner 未确认退出时不接管对话，离开详情取消恢复导航。
RootView 使用单一导航入口呈现首页终端或定时任务页，任务页内部可继续进入终端。
首页终端的 source 回跳直接替换根目的地，不依赖 pop 后的固定延时；来源可定位 Run，
不改变项目/Worktree 归属。未知 URL 不作为终端路由，产物仅允许 http/https 外链。

## 首页终端查找

首页保持项目分组，手动置顶、未读完成、Attention 待处理/异常槽位和在线执行中的终端另在顶部“关注”区集中显示，两处使用同一
session ID 和 overview 数据源。同一终端只出现一次，但仍保留在原项目分组中。
关注区按首次进入的顺序固定排列，同一主项目及其 worktree 相邻，每个 worktree 内的终端也相邻。
已有 worktree 的新终端追加到组尾，新 worktree 追加到所属项目尾部，新项目追加到列表末尾；
待处理、未读、执行态、置顶时间和活动时间变化不重排，对关注区终端输入使其进入执行态时仍保持原位置。顺序在本机按 Backend 连接持久化，搜索不改写顺序。
未读和执行态只参与客户端即时投影，不写入置顶元数据；观察到未读确认后继续保留一小时，
到期且不再符合任何关注条件时退出，再次进入按新项追加。手动置顶仍常驻。
离线时不显示仅靠缓存执行态进入关注区的终端，但保留其位置，避免重连导致换位。
首页 overview 同时只保留一个读取；读取期间的事件合并为一次后续刷新，不取消在途请求。
执行状态和完成版本在返回快照上重放，只有项目/终端增删使快照失效；面板变更和焦点切换也触发刷新，
让摘要随实际会话更新。连接切换和离开前台仍取消本连接的刷新任务。
置顶通过 `PATCH /api/terminal/session/:id` 显式发送 `pinned: boolean`；`pinnedAt` 由 Backend
生成并持久化，缺失或 null 表示未置顶。重复置顶不改变时间；置顶用于保持关注，不提升排序优先级。
数据随所连接的 Backend 隔离，桌面端不增加置顶 UI。

关注区在项目名旁显示可独立点击的 `main ↓5`、`main 最近 10 条` 或 `main ✓`（仅表示不落后），长项目名优先截断；
普通项目行和终端页不添加状态。独立 `POST /api/app/home/branch-status` 只接受会话 ID，Backend
用会话当前 cwd 的 HEAD 对比所属父 Project 指定的主分支，未指定时使用远端默认分支
（设置合同见[主分支更新](../../../docs/architecture/terminal-code-preview.md#主分支更新)）；优先 origin，否则仅使用唯一 remote。非 Git 目录隐藏，
无法确定基准、浅克隆或无共同历史不伪造零。请求与 overview 分离，不阻塞列表加载。
远端成功结果缓存十分钟；返回首页、恢复前台或电脑连接恢复时重新查询本地 HEAD，服务端仅合并
两秒内的本地计算，不因重新进入首页重复 fetch。首页前台每三十秒检查缓存，失败后约三十秒重试；
离开首页或后台停止轮询。下拉刷新和现有菜单刷新主动更新远端（服务端合并两秒内重复请求）。
同一 Git common directory 与主分支设置共用远端 fetch，各 worktree 独立计算；失败保留旧计数并显示“待更新”。
不会自动 rebase，零落后不代表工作区干净或 rebase 没有冲突。

主分支数量入口与“打开终端”是互不嵌套的按钮；终端操作菜单也提供“主分支更新”。
更新页左上角只显示返回箭头，支持从屏幕左缘右滑返回原首页或终端；纵向滚动不触发返回。
两者通过 `GET /api/app/home/branch-updates/:terminalSessionId` 打开同一 session.cwd 的全屏列表，
由 `BranchUpdatesModel` 隔离连接代际和迟到请求。列表最多最近 10 条，数量与 accessibility
同样封顶；精确 behind 仍保留在原状态 DTO。标题长文本换行，返回保留原首页或终端，
只在内存保存按连接、terminal、cwd 隔离的提交阅读锚点，不保存正文。页面离开/后台取消请求，
刷新失败保留同目标的上次结果与原成功时间；旧 Backend 缺少接口时明确降级。
跨端接口与边界见[代码预览与主分支更新](../../../docs/architecture/terminal-code-preview.md#主分支更新)。

重命名复用共享 `alias`，空值清除别名；Backend 和 Swift 均按最多 80 个 UTF-16 code units
校验。PATCH 响应是 session list item，标题仍取 overview；修改成功后刷新失败会单独提示已保存，
不自动重发修改。写入忙状态按终端共享，generation 和 overview 请求序号隔离旧连接与旧快照。
其他客户端通过重新加载、前台恢复或主动刷新读取变化，不承诺别名和置顶的后台实时推送。

搜索沿用项目名/路径与终端标题、摘要、命令、工作目录的匹配规则；命中项目强制展开，关注区
按同一命中集合筛选。普通展开集合只在当前连接首次加载时初始化，搜索与清空不会覆盖它。

副标题由 Backend 返回当前 thread 最近一次已完成任务的最终回复，转为纯文本后最多保留
120 个字符并追加省略号，iOS 最多展示两行。正在执行下一轮时保留上一轮回复；无回复时显示
工作目录，不回退到旧 thread 标题。预览按 Session/Panel 与 provider/thread 身份保存，重启可恢复，
其他分屏与旧 thread 的回复不覆盖当前预览。缺失预览或当前 thread 的完成 Hook 缺少正文时补取历史，完成 Hook
携带有效正文时直接更新；成功回填后的列表刷新不重复加载完整对话。
iOS 收到完成和状态变化事件后刷新 overview，并丢弃刷新期间已过期的快照。

## 终端状态与接管提醒

运行状态和未读提醒相互独立。列表分别展示正在执行、启动中、等待输入、终端空闲和已退出；
项目标题汇总执行状态和待接管终端数，收起项目后仍保留提示。

绿色小点表示 `completionRevision > acknowledgedCompletionRevision`，包括完成及需要关注的
通知，不能由 `agent_idle` 推断。成功打开终端时，只确认点击时看到的完成版本；也可通过列表
长按菜单或终端页新提醒按钮标记已读。PATCH 成功后更新已读版本，失败保留绿点，迟到确认
不能覆盖更高版本的新提醒。版本由 Backend 持久化；其他客户端在刷新、重连或前台恢复时
读取共享已读状态，现有协议不推送已读确认事件。

终端页底部操作胶囊以纯数字显示当前电脑内其他待接管终端的数量，排除正在执行和启动中的终端；
点击后按首页关注区的固定顺序跨项目打开下一个，沿用已有完成版本确认及独立草稿。
无候选时隐藏，离线或切换进行中禁用；详情返回时重新核对候选，已读或重新执行的终端不再打开。

黄色小点来自非当前终端的实时响铃，持续 2 秒，并暂时覆盖绿点；过期后恢复仍未读的绿点。
历史事件补发不触发响铃，返回后台或切换连接时清理临时响铃。完成版本仍从 overview 和事件恢复。

## 终端输入面板

终端页面不再把 Composer 作为 `TerminalHostView` 的纵向兄弟视图。底部操作栏保留输入入口，
原快捷回复位置由快捷键与快捷回复共用，模式互斥且与展开状态一起保存在设备本地；
已有开启快捷回复的用户保留回复模式，其余默认展开快捷键。操作行预留实际布局高度，
两种模式等高，切换不改变终端尺寸；收起后可从底部操作栏直接恢复。
点击输入入口后由独立的底部模态容器承载输入：正文从一行起步，按真实排版高度向上增长，达到顶部安全区后
只滚动正文。`TerminalComposerPresentation` 用 UIKit keyboard layout guide 确定底边，SwiftUI 不再重复
避让键盘；收起键盘后重新使用可用高度。横屏等空间不足时，附件、快捷键与提示区域限制高度并可滚动，
为正文和固定操作栏保留空间。快捷回复列表/编辑页单独使用正常高度的系统 Sheet。
终端内容忽略键盘安全区变化，包含回复库搜索键盘；底层终端保持挂载和原始 bounds，
因此打开输入、正文增长、切换键盘或关闭输入不应产生 PTY resize；设备旋转等真实视口变化仍正常同步行列数。

文字与图片继续由 `AppSession` 按 terminal ID 持有，关闭面板不清空草稿；存在草稿时入口显示提示。
发送等待确认时允许关闭面板并切换目标，界面明确提示关闭不会撤回已发送内容或自动重发；
切换目标取消旧请求等待，迟到结果不能清理新目标草稿。留在原面板时，发送确认成功后关闭面板，
失败则保留面板、错误和草稿。Agent 执行期间终端右下角独立显示停止按钮，
不要求先打开输入面板。导入文件时禁止交互关闭，避免视图销毁取消导入。

Codex / Trae / Traex / TraeCLI、Pi 与 AGY 的输入面板还提供“排队”：Codex / Trae 系列复用 Tab，Pi 复用 Alt+Enter，
AGY 发送 `M-m` 排队意图并由 Backend 对照实例引用的 `settings.json` `queuedMessages`（默认 `queue` 或 `send-immediately`）将普通发送固定映射为立即插入、将“排队”固定映射为加入原生队列；均通过 `prompt_replace`、`submit=true` 和 `submitKey` 一次提交完整草稿。队列展示与消费归 Agent CLI，
iOS 不保存第二套队列；Claude 和普通 Shell 不显示入口。排队确认后保留面板和输入焦点，
只清理本次发送的草稿与附件；失败保留草稿且不自动重发。普通发送与停止语义保持不变。
Codex / TraeX / AGY 的当前终端模型选择按连接 scope 与 terminal ID 保存在本机受保护缓存中：终端页预热并在打开输入面板首帧同步读取缓存展示，后台拉取最新设置对比后仅在有变更时更新缓存与界面，确认无可用 Agent 会话、终端回到普通 shell、删除终端或移除连接时清理缓存。

## 终端内置网页

浏览器实现位于独立 [RunweaveBrowser](../../browser-ios/README.md) 包，Markdown 渲染与代码高亮位于独立 [RunweaveMarkdown](../../markdown-ios/README.md) 包，终端的选区识别留在
`TerminalLinkSelection`。宿主将下面的业务来源映射到不透明 `BrowserContext`，以实时呈现注册栈接入；
共享包不导入 RunweaveIOS，WebView 与页面对象不对宿主暴露。

`AppSession` 持有唯一 `BrowserSession` 与 `BrowserPresentationCoordinator`，来源区分终端级 `browserSource`（connection scope + terminal ID + `browserGeneration`，支持授权电脑本地预览）与连接级 `connectionBrowserSource`（connection scope + `connectionBrowserGeneration`，无终端时仅开放公网 HTTP(S)），统一经 `activeBrowserSource` 管控 `prepareLocalPreview` 与 `browser.invalidate()`。同一电脑换线路恢复传输只递增请求 `generation`，不轮换业务级 `connectionBrowserGeneration` 或 `browserGeneration`，`ScheduledTasksView` 与 `DailyOverviewView` 绑定 `connectionIdentityKey` 并在 `scheduledNavigationState` 保留任务/运行选择与滚动位置，跨传输恢复保留网页与返回现场；切终端、关终端、切电脑或登出时同步失效旧页与延迟回调。
网页回调额外检查 session identity；确认检查来源、session 与生命周期 token，URL 相关确认及异步外部打开
另检查导航 revision。关闭/清除不检查 revision，网站不能靠持续改变地址使用户确认失效。过期 URL 操作
显示明确状态，不重放操作；旧来源已离开则直接丢弃，避免在新来源弹旧错误。
返回首页、切换终端/连接、注销和删除来源走 `closeTerminal` 同步使页面失效；事件流收到匹配当前 ID
的权威 `terminal_session_deleted`，或 `project_deleted.payload.terminalSessionIds` 明确包含当前 ID，
同样立即关闭，不等待 overview 刷新；不能从 overview 缺项推断删除。网络断开和普通后台
往返不主动销毁网页，不改变既有终端 socket 策略。网页运行时不落盘，冷启动不恢复地址、历史或表单。

终端链接沿 `SwiftTermSurface → SessionController → TerminalScreen` 只传递意图，不传入认证或输入。
[本地 SwiftTerm 1.19.0 补丁](../Vendor/SwiftTerm/README.md) 以默认关闭的 opt-in 复用原生
single-tap recognizer、bidi-aware hit test 与 implicit detector；本 App 开启后，普通完整 HTTP(S)
URL 和 OSC 8 均首次单击打开，不需预先聚焦或选择。普通 URL 仅合并真实软折行；TUI 多行显示优先使用 OSC 8 的完整目标。
旧 tmux 丢失 OSC 8 时，宿主复用文件点击的不可变单元格及属性快照，只恢复括号边界完整、每条中间硬换行到达行尾的 HTTP(S) 候选（最多 8 行、4096 字节）。紧邻同样下划线与前景色的展示标签可进入同一候选确认（最多向后 4 行）；均需核对地址后确认，不能当作已恢复的 OSC 8 元数据。缺失边界或孤立标签时说明未打开，避免导航截断片段。不启用上游通用跨硬换行 heuristic，不新增 ANSI/单元格映射，不把 URL 发送到终端。
OSC 8 仍常驻高亮。Backend 的 tmux attach 声明 hyperlinks 能力；tmux 3.4 起支持保存真实目标，滚动历史的 copy mode 需 3.5 或更新版本。仅声明客户端能力不能弥补旧 server 缺少协议支持；已被旧 server 丢弃的历史目标不能还原。
已激活选区保留原选择处理；长按沿用公开 `select` 作为兜底，选区软折行由依赖合并，
硬换行与多个 URL 混合选区不推测拼接。菜单在现有长按/选择路径上使用系统 edit menu，不新增竞争滚动手势
或原始 ANSI 坐标映射；OSC 8 菜单按所选字符真实目标显示域名，原生复制仍复制选区原文。
该菜单使用 iOS 16 API，产品 host 部署版本仍是 iOS 18.6，package 平台声明不代表已验收更低系统。

`BrowserScreen` 覆盖全屏显示；顶部紧凑栏放返回目的地、真实域名和更多菜单，底部悬浮控件放后退、按历史出现的前进、分享、刷新和外部打开。
页面标题提供给辅助功能；更多菜单展示实际目标域名并提供完整地址，HTTP 在域名旁显示非加密图标。
布局和系统分享合同由[共享浏览器](../../browser-ios/README.md)及[控件验收](../../../docs/testing/app/ios-browser-controls.testplan.yaml)维护。
加载进度以顶部 2pt 细线覆盖显示，状态提示浮于正文上方，不改变网页可用高度；外框随 App 深浅主题切换。
收起保留同一 `WKWebView`，终端不出栈；toolbar 恢复不 reload。
同完整 URL 仅恢复，不同 URL 替换及关闭均确认未提交内容风险；替换清除旧网页历史。
终端保持原挂载与键盘安全区策略，网页工具栏不加入终端布局，也不新增 WS resize 或输入调用。
这一零 resize 合同仍需按 [浏览与任务连续性](../../../docs/testing/app/ios-native-browser.testplan.yaml)
在实际设备上取证，构建不能证明网页键盘行为。

`TerminalScreen` 按自己的稳定实例 UUID 和来源 scope 注册实时呈现查询，读取 SwiftUI Binding 的当前
Composer/媒体宿主 Sheet、历史/信息/诊断/删除状态及该终端窗口的系统呈现状态；另核对当前 controller 身份。
注销仅匹配自己的注册 UUID 与 controller 身份，旧页面的 onDisappear 不会清掉新来源注册。首次链接打开、恢复沿用此互斥；
替换等待旧页卸载完成后，创建 WKWebView/加载之前再次查询同一注册。查询失败立即丢弃意图并提示主动重试，
不等 Sheet 结束自动重放。查询成功到创建/加载之间没有进一步 await，均在 MainActor 同步完成。

网页主导航、frame、新窗口及响应复用 `BrowserURLPolicy`；内嵌 frame 额外允许 `about:blank`
和 `about:srcdoc` 文档，不放宽终端入口、主页面或卸载隔离规则。接受有效 HTTP(S)，拒绝 URL 用户密码、
显式 localhost/loopback/未指定本地地址及其它协议；不替换电脑域名、不代理、不做 DNS 防火墙承诺。
HTTP 明示未加密；TLS 保留 WebKit 系统校验，不提供忽略入口。HTTP(S) 链接默认内置打开，
新窗口请求通过 URL 策略后保留原始 request 并加载到当前 WebView，不创建额外页面。WebKit 自动开窗许可关闭；
网页中的飞书/Lark 链接单独走客户端交接策略：识别 `lark`、`x-feishu`、`x-lark` 的客户端地址及官方 HTTPS AppLink。
AppLink 精确匹配 `applink.feishu.cn`、`applink.larkoffice.com`、`applink.larksuite.com`；其中 larkoffice 用于设备授权页发起的隐藏 iframe 跳转，不使用域名后缀泛匹配。
仅 HTTPS 来源且网页当前可见、应用在前台、无其它弹窗时可提出请求；原生确认显示请求 frame 的域名和客户端名称，不展示授权参数。
主页面、子 frame 和新窗口均需原生确认，网页脚本或 `.linkActivated` 本身不算用户授权。确认与异步打开回调复核页面身份及导航 revision。
HTTPS AppLink 先尝试 Universal Link，系统无法打开时回退到同地址的 `lark` scheme，保留路径和授权参数；失败不自动转入外部浏览器。客户端打开不收起、替换或刷新原网页，使站点自己的授权轮询在返回后继续。
这不提供向 Runweave 自动回跳的协议或跨浏览器 Cookie 同步；其它协议（包括 mailto/tel）仍被阻止，终端入口仍只接受 HTTP(S)。
网页更多菜单提供用户主动“在默认浏览器打开当前网页”的入口；外部调用前后复核来源
及 session/lifetime，且只允许 HTTP(S)。不引入私有 API、JS bridge 或触摸时间窗口授权。
附件和不可显示响应取消；子页面拦截不产生整页提示，主页面失败提示可手动关闭。
主页面附件提示从更多菜单复制链接或外部打开，
HTTP 4xx/5xx 仍显示站点页面。宿主处理主文档网络失败和 WebContent 回收，回收后只允许用户重载。

普通网页启用 JS；`alert`、`confirm`、`prompt` 由原生弹窗呈现并显示调用 frame 的网站来源。
确认与取消分别回传网页结果；收起、后台、导航、进程回收及会话失效会取消尚未完成的对话框，
回调只完成一次，旧页面不能向新页面回传结果。其他系统呈现占用时取消并提示主动重试，不排队弹出。
使用本机默认持久 `WKWebsiteDataStore`，不注入脚本、message handler、Backend header、
URLSession Cookie 或终端/文件/认证桥。网站账号由本机所有终端共用，但不继承 Safari 或电脑登录。
关闭、切换、Runweave 注销不清网站 Cookie。每次页面失效都先进入待卸载集合，包括已关闭但可能被
SwiftUI 退场暂时持有的实例；停止加载/移出视图不被当作旧文档已卸载。页面保留严格导航 delegate，
只允许一次宿主发起、禁 JS 的受控 `about:blank` 导航；须匹配同一 `WKNavigation` 的 commit 与 finish
才解除卸载屏障。退役页面即使仍被持有，也拒绝后续导航和交互；新网页等待所有旧页卸载完成。
卸载失败、WebContent 终止或 30 秒未完成均为失败，保留阻止新页的状态并明确要求重启后重试；
超时不是销毁证据，不会触发网站数据删除。

清除需确认全部本机内置网站影响，锁住新导航并等待上述全部旧页屏障成功，之后才调用 WebKit
删除数据；待删除回调及 data records 校验结束才解除清除忙态。删除 API 没有错误参数，残余记录显示
未完全清除，回调未返回时保持忙态，不提前宣称成功。SVG 预览保持独立非持久、禁 JS/网络配置。

终端选区菜单保留内置打开和“链接”；网页更多菜单也使用“链接”展示完整地址并提供复制。
失败页使用失败导航地址；默认浏览器入口位于网页更多菜单。默认浏览器通过
系统 URL opening，不硬编码 Safari，成功后收起原页，拒绝则原界面报错。不记录网页正文、URL query、
fragment 或认证错误详情。安全验收入口为
[网页身份与导航安全](../../../docs/testing/app/ios-native-browser-safety.testplan.yaml)。

## Backend 全局快捷指令

`RootView` 持有连接级 `BackendQuickInputModel`。终端文件 Tab 后的快捷指令页面和设置页
读取当前已登录 Backend 的全局 pinned 快捷输入（`projectId:null`）；切换项目或终端保持同一份列表，
切换电脑即丢弃旧结果。项目绑定项和自动记录的 recent 输入不进入手机列表。指令支持新增、
全文编辑、删除确认和手动排序，不提供搜索；新增固定为全局 `line` 项。正文最多 64 KiB UTF-8，
标题最多 80 个字符。离线或未登录时明确提示，不从本机归档回退，也不进行离线编辑。
旧版手机本地快捷回复归档不再读取或导入；升级时原文件不删除。

指令卡片直接提供发送和后台运行；标题打开全文，菜单提供插入输入框、编辑和删除。
输入面板不再显示前三条指令或快捷库入口，保存当前草稿入口仍保留。
发送使用固定文本提交，保留原有草稿与附件，确认后返回终端，不自动重发未确认请求；
Codex 斜杠指令沿用 agent-aware 模式。插入在原草稿末尾追加完整正文并打开输入框，仍需显式发送，
不改写 Backend 原文或清除附件。

后台运行始终使用当前终端的实际项目/worktree，无位置选择器；后台模型、权限与持久记录
沿用 Backend 的 ScheduledRun。顶部看板查询当前电脑所有项目的快捷运行，不传 projectId，
按 runId 保存完整列表；受阻、失败及等待处理的记录优先出现在看板，以橙色警示、状态与原因摘要
高亮，并显示需处理数量；它们不进入近期结果。最多展示三条需处理或活动任务，其余与近期结果
在“全部”中查看。展示优先级不改变实际执行状态，停止和重复执行判断仍只使用活动状态。每条标明
运行快照中的项目和 worktree，不能按终端 ID 或指令 ID 合并；同一指令在其他项目运行仍可
在本项目启动。卡片的“查看”按指令 ID 与当前实际 projectId 匹配活动记录。
详情展示真实状态、输出、配置及摘要，长输出单独滚动；停止以后端状态为准，不伪造完成。
离开快捷指令页面或 App 后台时停止列表轮询，切换连接用 generation 隔离迟到响应。
通知与终端来源仍按 `origin.kind` 区分后台快捷运行和普通定时任务，原定时任务入口保留。

回复编辑页的正文从紧凑高度随内容增长，保存入口固定在导航栏右上角。返回和下拉关闭均检查未保存内容，
有改动时可保存、放弃更改或继续编辑；未改动直接退出。由终端草稿带入的新回复也视为未保存内容，
保存失败保留编辑页与正文，放弃回复编辑不修改来源终端草稿。编辑带 `expectedUpdatedAt`，
别端已修改时返回冲突并保留编辑内容。

带回复的草稿按连接/终端持久化禁止快捷历史的标记，非空编辑保守保留，清空文字或成功清理相同
草稿版本后移除。文字归档升级为版本化 envelope，与标记同文件原子写入；读取旧字符串字典时
默认无标记。`AppSession+Input.swift` 发送标记草稿时携带 `recordQuickInput: false`，确认按
connection generation、controller 身份和草稿 revision 隔离，同文新编辑不会被旧确认清空。
普通手打输入仍省略该字段。旧版 App 不保证读取新草稿格式，回滚前须备份设备数据。

后端先部署对应输入协议再更新手机；不支持字段的 strict-schema 旧 Backend 会在执行前拒绝，
手机保留草稿并提示，不删除字段重发、不绕到 raw 输入。实际文字仍交给 Backend 和终端/Agent，
“不收录快捷历史”不代表清除它们的日志或对话记录。验收入口为
[Backend 全局快捷回复](../../../docs/testing/app/ios-backend-quick-inputs.testplan.yaml) 与
[草稿隐私兼容](../../../docs/testing/app/ios-native-draft-privacy.testplan.yaml)。

## 终端附件草稿

`TerminalAttachmentDrafts` 由当前 `AppSession` 持有，按 terminal ID 保存图片、文件、上传状态和远端路径。
“添加图片”保留照片选择和缩略图预览；“添加文件”打开系统文件选择器，支持多选，显示原始文件名。
文件读取使用 security-scoped access 和协调读取，复制完成后释放系统授权；单个附件限制为 100 MiB。
图片通过 `clipboard-image` 上传，文件通过 `clipboard-file` 上传到目标 Backend，保留原始文件名和字节。
上传只更新草稿，不触发终端输入；失败可显式重试，任意附件尚未上传成功都会阻止整条草稿发送。
图片预览下采样至最长边 1600 像素，上传仍使用原始数据；成功后释放用于重试的原始数据。

点击发送时捕获文字与附件快照，将每个 Backend 路径分别做 shell 单引号转义，再通过既有 `input` 一次提交。
确认成功只移除该快照中的附件，发送期间新增的附件和修改后的文字保留；失败不清空、不自动重发。
返回首页保留同一终端草稿；删除终端、注销或删除连接时清理所属附件并取消上传，迟到响应不能恢复已移除附件。
切换连接先保存当前 scope，再恢复目标 scope。文字与附件保存在设备受保护、排除备份的本地目录，支持冷启动恢复；
文字变更合并写入，附件内容只在附件变化时写入。沿用原图片存档文件名并兼容旧图片草稿，未完成上传恢复为可重试状态。
移除附件不删除 Backend 临时文件，沿用服务端临时附件生命周期。Backend 必须先部署文件上传接口，再更新手机。
手机文件选择器只能选择手机或文件提供方中的文件；电脑 `/var/folders/...` 路径无法直接在手机文件选择器中打开。

## Mac 电量与推送

首页与连接列表展示目标 Backend 的电量；提醒默认关闭。原生 `NotificationCoordinator` 管理用户授权、token、
Keychain 撤销凭据和通知点击。跨端身份、采样、告警与部署合同见 [设备监控](../../../docs/architecture/device-monitor.md)。

电脑本地页面通过可选宿主 lease、原生 CONNECT 和认证 WS 访问；协议、隔离与兼容边界见 [本地网页预览](local-browser.md)。

## 独立消息旁聊

`Contracts/SideChat.swift`、`Services/SideChatService.swift`、`State/SideChatModel.swift` 和
`Features/Terminal/SideChat` 分别拥有序列化、HTTP、单一数据 owner 与原生消息呈现。
`State/SideChatDraftArchive.swift` 将旁聊的记录、草稿/选区、revision、操作回执和已读状态
独立保存在 Application Support 的受保护文件中，排除备份；不改变主归档、Bundle ID 或 Keychain。
主 Composer 在进入前提交组合文字，消息页使用独立 UITextView 与常规键盘安全区，
保留原 SessionController，禁止通过主输入接口提交旁聊。
主编辑器的选区由 TerminalScreen 持有的 CommandTextEditor 在本次终端页面内保留，
不修改主草稿归档格式；两种编辑器均先恢复文字和选区，再接入 UIKit 选择回调。
主 Composer 的旁聊未读入口单独观察模型，轮询不重建当前编辑器或输入法菜单。
覆盖层显示期间保留主终端已接受的视口，真实窗口旋转仍更新尺寸；消息已读以答案和可见视口的交集判定。

跨端执行、权限与持久分支合同只维护在
[Terminal 状态架构](../../../docs/architecture/terminal-state.md#独立消息旁聊)。
