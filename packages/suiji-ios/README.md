# 随记 iOS

独立 SwiftUI App，最低 iOS 18.6，Bundle ID `com.runweave.suiji`。
宿主装配 `SuijiRootView(endpoint:)`；没有终端、SwiftTerm、SwiftUIX 或 Runweave 节点身份依赖。

Markdown 附件、周报、AI 回顾、阅读回顾、记录详情、浏览详情与跟进统一使用相邻的 [RunweaveMarkdown Swift Package](../markdown-ios/README.md)（`SuijiTheme` 调色板，阻断块级与行内远程图片请求），首页 Feed 卡片保留 8 行截断 `RecordBody`。
正文与全部模态 Sheet（AI 回顾弹窗、回收站弹窗、附件预览与跟进列表）中的 HTTP(S) 链接统一通过呈现栈复用当前账户唯一 `BrowserSession` 进入 [共享浏览器](../browser-ios/README.md)，不跳去系统外部浏览器；返回保留原页面/Sheet 位置，可从「继续浏览」恢复，另一 URL 先确认替换。
切环境、更换连接、登出和身份失效同步关闭旧会话，不重放旧意图。网站登录独立于随记账户，
清除网站数据通过唯一 `BrowserSession` 先卸载当前全部存活/收起网页，再清此 App 内的全部网站数据，不清随记登录或草稿，也不影响 Runweave App。
接入入口为 `Features/Browser/SuijiBrowserHost.swift`；验收见 [浏览器接入合同](../../docs/testing/suiji/ios-browser-reuse.testplan.yaml) 与 [共享 Markdown 验收合同](../../docs/testing/app/ios-shared-markdown.testplan.yaml)。

## 构建和启动

```bash
pnpm --filter @runweave/suiji-ios ios:doctor
pnpm --filter @runweave/suiji-ios ios:build --simulator <UDID> --configuration Debug
pnpm --filter @runweave/suiji-ios ios:build --simulator <UDID> --configuration Release
pnpm --filter @runweave/suiji-ios ios:run --task-dir <本工作区任务目录> --configuration Debug
```

产物位于根 `.runweave/suiji/ios-build/`。必须指定 Simulator UDID；run 会核对当前源码、构建产物和设备上的二进制，按需构建或安装后启动。
真机由 Xcode 显式配置签名团队，本工程不提供个人团队默认值。Release 只接受 HTTPS；
Debug 可配置本地服务，网络声明仅允许本地网络，没有全局 ATS 明文例外。

App 内提供“正式 / 开发”两套连接；首次分别输入云地址、用户名和密码，之后在连接设置
一键切换并自动恢复登录，重启会恢复上次使用的环境。升级前的连接、登录和草稿保留在“正式”下。
“更换服务地址”保留已有登录；“退出正式账户 / 退出开发账户”只清除当前环境、当前地址的登录。
测试服务默认 `http://127.0.0.1:4783`，
该地址仅适用于同一 Mac 的 Simulator；真机可通过同一局域网内 Mac 的 IP 和服务端口连接。
本地服务需监听局域网接口（例如 `SUIJI_HOST=0.0.0.0`），不能只监听 `127.0.0.1`。
配置保存两套端点、账号名及上次使用的环境，不保存密码；token 按环境与端点隔离，
保存在独立 Keychain service `com.runweave.suiji.credentials`。正式环境沿用原凭据键，开发环境独立存储。
切换取消旧连接及页面任务，不撤销另一环境的登录，也不自动重试业务写入。

## 行为与代码入口

- [根视图](./Sources/SuijiIOS/App/SuijiRootView.swift)：记录、待办、真实 AI 回顾、搜索和连接入口。
- [会话](./Sources/SuijiIOS/State/SuijiSession.swift)：身份代次、分页、状态操作与编辑器生命周期。
- [连接配置](./Sources/SuijiIOS/State/ConnectionProfiles.swift)与[连接界面](./Sources/SuijiIOS/Features/ConnectionViews.swift)：两套环境、升级兼容与登录入口。
- [编辑器](./Sources/SuijiIOS/State/EditorModel.swift)：上传与记录请求先持久化，未知结果冻结、手动确认、冲突比较。
- [草稿存储](./Sources/SuijiIOS/State/DraftStore.swift)：actor 串行磁盘操作、原子元数据、附件本机副本。
- [客户端](./Sources/SuijiIOS/Services/APIClient.swift)：无 Cookie 会话、合并刷新、只读请求最多一次认证恢复重试。
- [AI 回顾](./Sources/SuijiIOS/Features/ReviewView.swift)：手动发问与追问、取消、引用版本提示，用户选择后预填编辑器。
- [HTTP DTO](./Sources/SuijiIOS/Contracts/Contracts.swift)：对应 `@runweave/shared/suiji`。

草稿按环境、规范端点、serverId、ownerId 隔离；正式环境沿用原草稿目录。
即使两套环境填写相同地址和账号，也分别保存登录与草稿。注销保留本机草稿，验证相同身份后才能恢复。
收起保留草稿，明确放弃需要确认。保存结果未知时不能改写或放弃，重启后手动重试原请求。
已经上传的附件复用 ID；已完成待办可在列表撤销完成，或在详情恢复为未完成，保留原记录和附件。
首页卡片刚完成或标记不再做的记录暂留，刷新后隐藏；详情页完成待办确认成功后返回记录首页并刷新列表，失败或结果待确认时留在详情。历史记录在待办的对应状态筛选查看。
不再做无法直接恢复为未完成，再建待办只预填正文。
普通新建默认待办；已有草稿保留原类型，AI 另存笔记仍明确使用想法类型。
编辑器可将原记录在想法与待办之间切换并保存，保留 ID、正文、附件和创建时间。
想法转待办设为未完成，待办转想法清除原待办状态；类型不变时保留状态。
详情正文下方可直接添加和管理标签，支持最近标签、搜索或新建及移除，每条最多 2 个。
选择后仅保存标签和版本号；冲突显示最新记录，结果未知时保留请求供手动确认，已完成记录改标签后仍留在详情页。

图片通过 PhotosPicker 转 JPEG，再按实际上传字节检查限额；Markdown 复制后按纯文本阅读，
不执行 HTML、不抓取远程图片。图片与 Markdown 都可在本机草稿中预览。
Swift Package 的 privacy manifest 声明本 App UserDefaults 使用原因；App Store 提交与真机隐私审核未执行。

## 原生使用分析

随记使用固定版本 Microsoft Clarity iOS SDK 4.1.0，由宿主 App 在主线程初始化一次。
[采集入口](./Sources/SuijiIOS/Services/MobileAnalytics.swift)提供固定页面分类与弹层关闭后的页面恢复；
[构建标签](./Sources/SuijiIOS/Services/AppBuildMetadata.swift)来自已安装包，包含
`app_version`、`app_build`、`build_id`、`source_revision`、`source_state`。
不设置自定义用户身份或业务 ID 标签、不新增按钮业务事件；SDK 自身仍生成会话和用户标识。

项目独立于 Runweave：[正式 Suiji iOS](https://clarity.microsoft.com/projects/view/yr5biwkeyf/settings)
与 [Suiji iOS QA](https://clarity.microsoft.com/projects/view/yr5czuz2mq/settings)。
两个项目均配置 Strict masking、关闭 WebView DOM capture，并保留仅 Wi-Fi 上传。
登录、搜索、正文、标签、编辑器、跟进、AI、纠错、附件与浏览器内容在客户端显式遮盖；
UIKit 正文 `UITextView` 创建时单独调用 `maskView`。浏览器遮盖属于随记宿主，共享浏览器包不依赖 SDK。
连接页与连接设置提供“使用分析”说明。

`SUIJI_CLARITY_ENABLED`、`SUIJI_CLARITY_PROJECT_ID` 经 Info.plist 传入。
Debug、Profile、Release 真机构建均默认启用正式项目 `yr5biwkeyf`。
显式 QA 验收可用本机 xcconfig 覆盖为 `YES` 与 `yr5czuz2mq`，并将其路径通过
`XCODE_XCCONFIG_FILE` 传给上述 `ios:run` 包入口；不得提交包含签名或凭据的覆盖文件。
连接的“正式/开发”环境不决定 SDK 上传项目；项目由安装包配置决定。

SDK 自带的 privacy manifest 随 framework 打包，声明非关联、非跟踪的 User ID、Product Interaction、
Other Usage Data，以及文件时间戳和 UserDefaults 的必要 API 原因；App 本身的 manifest 保留自身声明。
原生交互、SDK 初始化、云端页面分类、回放遮盖和性能必须分别取证，不能互相代替。

## 映射与原生验证

```bash
# 只通过受保护环境注入测试会话，不将 token 写入命令参数。
pnpm --filter @runweave/suiji-ios mapping:check
```

需要 `SUIJI_VERIFY_URL`、`SUIJI_VERIFY_TOKEN` 和含专用记录的真实服务。
脚本下载实际 info/list JSON，用 App 同一份 Swift DTO 编译解码，再对照回编码后的字段与 Unicode 正文；
可选 `SUIJI_VERIFY_REVIEW_ID` 核对同一服务上的已完成真实回答、引用版本和 coverage。
不会创建记录或使用伪造响应。样例正文只落根 `.runweave/suiji/mapping/`。

原生合同：[ios-capture.testplan.yaml](../../docs/testing/suiji/ios-capture.testplan.yaml)。

浏览支持每日 App 使用时长卡片：按设备和上海日期分组，详情展示各应用前台时长排行、最新设备事件、归档时间及匹配/推断区间。
数据由 [browse-record](../../plugins/toolkit/skills/browse-record/references/app-usage.md) 查询本机已有 ScreenJournal 归档并使用独立浏览接口导入；
迟到数据更新原卡，用户备注与回收站状态沿用浏览合同。缺记录不显示为零使用，多设备不合并，不作为 Apple 官方屏幕使用时间、阅读回顾或工作事实。

当前已验证构建与 HTTP DTO；2026-09-07 已用本机开发证书完成 Debug 真机签名，
并在 USB 连接的 iPhone 17 上安装、启动。签名团队仅通过构建参数传入，没有写入工程默认值。
已在真机通过局域网 IP 完成登录、真实列表读取和类型筛选，并导出控件树与截图。
用户指定的既有真机执行器已复制到根 `.runweave/suiji/physical/runner/`，
通过 `python3 .runweave/suiji/physical/runner/run.py <本次唯一名称>` 构建并执行当前 `UIProbe.swift`，
输出 `.xcresult`、日志及导出的附件。当前执行器标识为 `com.runweave.suiji-device-runner.xctrunner`；
同一手机不能同时运行多个原生执行任务。该本地执行器不随 Git 分发；运行前核对设备 UDID，
当前探针的目标 Bundle ID 为 `com.runweave.suiji`。
设备操作前按 Bundle ID 核对目标：随记为 `com.runweave.suiji`，`packages/app-ios` 的
Runweave Native 为 `com.runweave.app.native`，已退役的旧 `app` 为 `com.runweave.app`。
2026-09-07 已通过 SUIJIIOS-001～014、016、017 共 16 条本地真机用例，包含附件、草稿重启、
离线手动重试、记录与状态丢响应的幂等确认、版本冲突、身份隔离、屏幕键盘及最大辅助功能字号。
空白草稿的入口默认类型和长正文输入时的光标可见性问题已修复并重测。
另外已在手机实际发问到已登录的 Codex CLI，核对单条记录范围、引用回看和显式另存笔记。
015 云端独立网络用例按用户要求延期；
当前逐例状态与阻塞见根 `.runweave/suiji/physical/readiness-results.json`。
执行器通过后仍须检查截图中的实际布局、末行与光标，并用独立 HTTP 读取核对保存结果；
仅构建、安装或 XCTest 断言通过不能代替这一步。大字号用例结束后恢复设备原字号。

模拟器安装前先按[共享设备池](../../docs/cli/ios-simulators.md)以随记 App 身份申请设备，两个槽位均可使用；整个验证任务共用 task-dir，run 使用当前源码增量构建并核对安装，任务结束执行 finish。

## 跟进与 Agent 交接

连接支持 followups 的服务后，卡片显示跟进数量与最新摘要。详情正文下方显示跟进摘要，点开后分页查看与刷新，弹层顶部工具栏提供“新增跟进”；更多菜单也保留“追加跟进”，未完成待办底部是“完成待办”和“交给 Agent”。复制正文仍保留；“交给 Agent”只复制含服务身份与记录 ID 的交接指令，不含凭据，也不会自动执行。进入详情/刷新读取远端结果，没有实时推送。

追加使用 EditorModel 的跟进模式，DraftStore 按父记录保存在独立 followup 命名空间；复用附件导入、请求冻结和手动重试，不污染原文草稿。任务完成仍使用原入口。纯追加不增加父版本，摘要按最新 sequence 合并。旧服务缺能力字段时隐藏新入口。

mapping:check 可附加 `SUIJI_VERIFY_FOLLOWUP_RECORD_ID`，核对真实跟进页和摘要 Swift 往返映射。行为用例见 [跟进客户端](../../docs/testing/suiji/followups-clients.testplan.yaml)，构建/安装不等于其行为全部通过。

## 源码构建身份

共享 scheme 构建时生成安装包内的 `BuildIdentity.json`，记录提交、源码指纹及构建配置。
连接页或连接设置中的“构建信息”可按需离线导出该文件。
本功能不采集运行日志；回查构建和安装记录见 [构建身份](../ios-build-identity/README.md)。

## 工作事实

服务声明可选 `features.workRecords=true` 时，第四个Tab为工作，AI回顾移到工作更多菜单；普通记录“聊聊这条”通过次级页面返回原上下文。缺能力仍显示旧四Tab。工作事实使用独立DTO、模型及身份目录下的work原子文件，不复用普通UUID草稿格式，也不进入UserDefaults。

工作日期固定Asia/Shanghai；倒序全文阅读、可选项目、仅起止日期筛选、补记编辑、单条与跨日批量归类。来源编号不展示，缺失覆盖不推断没有工作。所有写入先冻结意图，启动、认证和前台恢复不重发；只有用户手动确认才沿用原键与完整payload。归类/撤销冲突整批停止，可重新读取所选事实后核对。

`mapping:check` 在真实info声明工作能力时读取实际工作列表及详情，使用生产Swift Codable回编码，核对工作日期、null项目、状态、计数、coverage和分页；同时验证缺少可选能力字段的旧info。服务需要实际工作fixture，凭据仅由保护环境注入。新UI的Simulator验收按[共享池](../../docs/cli/ios-simulators.md)申请随记身份，不把构建或映射当真机交互验收。

服务声明 `features.workReports` 时，工作页增加全部/日志/总结筛选；周报按结束日期混排，提供详情、原始日志范围和人工编辑。
详情保留生成时的事实数量与缺报日期；人工保存后标记已人工编辑，自动生成不能覆盖。周报草稿与未知请求仍按连接身份隔离，重启不自动重发。

## 素材与系统分享

原记录内素材已迁入独立浏览。底栏为记录、待办、浏览、工作；旧服务第四项仍兼容 AI，
浏览缺能力时显示升级提示。回收站移入更多，并区分记录与浏览。
浏览来源常驻筛选，搜索、日期、类型、队列与采集状态按需展开；日计数只统计原始条目，
当前阅读回顾覆盖的条目在详情展开。旧摘要标为待更新，原始内容仍可读取。

浏览编辑器复用 PhotosPicker，独立保存文字、链接和用户选图，不自动扫描相册。
草稿按环境/端点/serverId/ownerId 存储于独立 browse 目录；上传、正文与状态操作意图先落盘，
未知结果锁定原请求，不在上线、前台或联网时发送。已确认队列保留本机确认回执，避免其他草稿引用失效。
旧分享 payload 已冻结时沿用原字节和键确认；尚未发送的队列在用户手动发送时改投浏览，保留 captureId 与附件。
旧主 App 素材草稿也保留，未冻结意图保存到浏览，冻结旧请求先通过服务兼容层确认，不覆盖普通记录草稿。

条目正文使用安全文字阅读，原文进入应用内浏览器。来源未知显示未标注，可编辑来源和备注；
采集原文与用户备注分开，浏览不创建待办，也不进入工作模型。
迁移历史与跟进只读显示，图片保留原图，不伪造聊天人物或用户意图。

`mapping:check` 在服务声明 browse 时下载真实浏览列表和详情，使用生产 Swift Codable 往返，核对日期、
可空事件时间、来源、内容状态、引用、附件和正文。构建与模拟器交互、真实手机分享分别取证。
