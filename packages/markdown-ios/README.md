# RunweaveMarkdown

Runweave iOS 与随记 iOS 共用的 Markdown 渲染与代码语法高亮 Swift Package。最低声明 iOS 15，使用 Swift 5 语言模式；实际 App 部署版本由两个宿主决定。

## 职责与边界

- 统一收口 `swift-markdown-ui`（2.4.1）、`MermaidKit`（26.0.1）与 `HighlightSwift`（1.2.0）依赖；业务宿主不再直接 `import MarkdownUI`。
- 不依赖 `RunweaveBrowser`、`Clarity`、`RunweaveIOS` 或 `SuijiIOS`。宿主通过 `\.markdownLinkHandler`、`\.markdownPalette` 与 `\.markdownOverlayMask` 注入链接路由、主题色板与隐私遮罩。
- 强制拦截全部 `openURL` 动作且绝不返回 `.systemAction`：
  - `http` / `https`（含与中文标点紧贴的裸 URL）分类为 `.web(URL)` 交由宿主内置 `RunweaveBrowser` 及 `BrowserURLPolicy` 处理；
  - `file://` 或单斜杠绝对路径分类为 `.localFile(URL)` 供支持文件预览的宿主处理；
  - 其余协议（如 `mailto:`、`tel:`、`javascript:`、`data:`）一律返回 `.discarded`。
- 默认启用 `MarkdownRemoteImagePolicy.blocked`，同时覆盖块级 `.markdownImageProvider` 与行内 `.markdownInlineImageProvider`，阻断远程图片自动联网请求。

## 公开能力

- `RunweaveMarkdownView`：统一入口视图，支持 `.document`（全文/长文档）与 `.compact`（卡片/列表/弹窗）两种排版密度、可选 YAML Front Matter 源码保留及单换行保留。
- `MarkdownStableDocumentView`：基于 `UIHostingController` 的防重建长文档滚动容器；外层状态变化时只刷新 `Coordinator` 中的 `linkHandler` 而不重建未变文档或丢失滚动位置。
- `MarkdownCodeBlock`：代码块语言角标、一键复制与瞬态反馈、横向滚动与异步语法高亮（超过 32 KiB 自动降级纯文本）。
- `MarkdownTableLayout`：表格横向滚动与 iOS 16+ 260pt 列宽限宽换行布局。
- `MermaidCodeBlock`：离线 MermaidKit 渲染、失败降级源码、源码复制与全屏缩放（支持宿主注入 `\.markdownOverlayMask`）。
- `CodeLanguageResolver` / `CodeSyntaxHighlighter`：供 Markdown 代码块及宿主源码预览/Diff 复用的语言识别与异步高亮器。

## 验证

通过两个宿主的真实 Xcode iOS Simulator 构建验证（不使用 macOS `swift build` 替代）：

- Runweave iOS：`cd packages/app-ios && node scripts/ios.mjs build --simulator <UDID> --configuration Debug`
- 随记 iOS：`pnpm --filter @runweave/suiji-ios ios:build --simulator <UDID> --configuration Debug`

核对编译日志包含 `Sources/RunweaveMarkdown`。原生交互与零外跳验收合同见 [ios-shared-markdown.testplan.yaml](../../docs/testing/app/ios-shared-markdown.testplan.yaml)。
