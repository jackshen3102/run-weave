# iOS 共享 Markdown

`RunweaveMarkdown` 是 RunweaveIOS 与 SuijiIOS 共用的独立 Swift Package，统一封装 `MarkdownUI`、`MermaidKit` 与 `HighlightSwift`。

- 不得导入 `RunweaveIOS`、`SuijiIOS`、`RunweaveBrowser` 或 `Clarity`；链接动作、调色板与弹层隐私遮罩均通过 SwiftUI Environment 由宿主注入。
- `OpenURLAction` 硬拦截禁止返回 `.systemAction`；仅将 `http/https` 与本地文件路径路由给宿主，其余协议一律 `.discarded`。
- `MarkdownRemoteImagePolicy.blocked` 必须同时覆盖 `.markdownImageProvider` 与 `.markdownInlineImageProvider`，确保块级与行内图片零远程请求。
- 修改后通过 `packages/app-ios` 与 `packages/suiji-ios` 的真实 Xcode iOS 构建验证，并核对编译包含 `Sources/RunweaveMarkdown`，入口见 [README](README.md)。
