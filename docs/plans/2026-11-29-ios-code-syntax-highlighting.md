# 手机端代码语法高亮与语言识别对齐实施计划

当用户在手机原生客户端（`packages/app-ios`）中打开 Python（`.py`）或其他常见编程语言源码、Markdown/会话代码块或 Git Diff 审阅界面时，页面能够按手机当前深/浅色外观自动应用清晰的语法高亮与行号排版，并在大文件与纯文本场景下平滑降级不卡顿；同时修复后端单文件接口对 `.py` 等扩展名的语言识别遗漏，使桌面与移动端预览语言判定保持一致。

## 1. 目标与非目标

### 目标

- **为原生 iOS 引入离线通用语法高亮与主题库**：通过 SwiftPM 引入基于 `JavaScriptCore` + `highlight.js` 的 `HighlightSwift`（支持 iOS 15+、纯离线运行、覆盖 Python 及 50+ 常用编程语言），内置成熟语法规则与配色主题，无需手写多语言词法解析器。
- **主题自动跟随手机现有外观设置**：直接跟随 `RootView` 注入的 `@Environment(\.colorScheme)`（由 `DevicePreferences.themeKey` 深/浅色开关驱动），深色模式使用 GitHub Dark，浅色模式使用 GitHub Light，与现有 `MarkdownUI` 的 `.markdownTheme(.gitHub)` 视觉风格统一。
- **重整 iOS 源码预览体验（`FilePreview`）**：统一普通文件查看与带 `:line:column` 跳转查看两条源码路径，提供语法高亮、固定等宽行号栏、横纵双向滚动、文本选区复制，以及行/列跳转定位高亮。
- **复用同一套高亮引擎覆盖移动端关联代码场景**：
  - Markdown 文件预览与 Agent 会话阅读（`MarkdownContent.swift`）中的非 `mermaid` 代码块；
  - Git Changes 文本 Diff 视图（`DiffView.swift`），保留既有行号、增删背景色与未变更行折叠，同时在安全预算内为代码行着色。
- **修复后端与共享层的 `.py` 等语言识别断层**：让 `backend/src/terminal/preview/paths.ts` 的 `detectLanguage()` 复用 `packages/shared/src/terminal/preview-core.ts` 既有的 `extensionToLanguageHint()`，并修正 Monaco 语言 ID 映射（`typescriptreact` / `javascriptreact`），顺带解决桌面/Web 端 Files/Explorer 预览 `.py` 文件无高亮的问题。

### 非目标（不做什么）

- **不新增自定义代码主题选择器**：手机「设置」页不新增代码配色选择项，只跟随现有深/浅色外观设置。
- **不改造手机文件编辑页（`FileEditor.swift`）**：编辑页继续使用现有原生裸 `UITextView`，不引入 `Runestone` 或 Tree-sitter 等重型代码编辑器框架。
- **不新增后端分词接口或修改 HTTP DTO 协议**：高亮完全在 iOS 本地离线完成，不改变 `/api/terminal/project/:id/preview/*` 响应字段结构。
- **不新增单元测试文件**：遵循仓库根 `AGENTS.md` 约束，采用类型检查、架构校验、真实 Xcode 构建与模拟器交互验证。

## 2. 用户可见行为与核心规则

### 2.1 语言识别规则（前后端一致 + 兼容旧 Backend）

1. **后端（`backend` + `packages/shared`）**：
   - `packages/shared/src/terminal/preview-core.ts` 的 `EXTENSION_LANGUAGE_MAP` 补充 `.pyi: "python"`（保留既有 `.py: "python"` 及 40+ 语言映射）。
   - `getTerminalPreviewMonacoLanguage(language)` 除既有的 `"svg" -> "xml"` 外，新增 `"typescriptreact" -> "typescript"`、`"javascriptreact" -> "javascript"`，防止 `detectLanguage` 切换后影响桌面端 `.tsx`/`.jsx` 的 Monaco 高亮。
   - `backend/src/terminal/preview/paths.ts` 的 `detectLanguage(filePath)` 改为 `return extensionToLanguageHint(filePath) ?? "plaintext"`，删除手写的 8 类扩展名 `switch`。
2. **iOS 客户端（`CodeLanguageResolver`）**：
   - **离线独立判定（优先不强依赖新版 Backend）**：按文件名（如 `Dockerfile`、`Makefile`）与扩展名映射到 `highlight.js` 语言名；若扩展名未命中，再检查 `PreviewFile.language`（且不为 `"plaintext"`）。
   - **明确排除纯文本格式**：`.txt`、`.log`、`.csv`、`.tsv` 或无法识别扩展名的普通文本统一返回 `nil`，**不启用 `highlight.js` 自动语言猜测（auto-detect）**，避免日志/普通文本被误着色且浪费 CPU。
   - **常见别名映射**（覆盖核心语言与 Python 生态）：
     - `py` / `pyi` / `pyw` / `python` → `python`
     - `ts` / `tsx` / `typescript` / `typescriptreact` → `typescript`
     - `js` / `jsx` / `mjs` / `cjs` / `javascript` / `javascriptreact` → `javascript`
     - `sh` / `bash` / `zsh` / `shell` → `bash`
     - `yml` / `yaml` → `yaml`；`rb` / `ruby` → `ruby`；`rs` / `rust` → `rust`；`kt` / `kts` / `kotlin` → `kotlin`
     - `cs` / `csharp` → `csharp`；`h` / `c` → `c`；`hpp` / `cc` / `cxx` / `cpp` → `cpp`
     - `svg` / `xml` / `html` / `htm` / `vue` → `xml`；`md` / `markdown` / `mdx` → `markdown`
     - `toml` / `ini` / `conf` → `ini`；`gql` / `graphql` → `graphql`
     - `json` / `css` / `scss` / `less` / `go` / `java` / `swift` / `sql` / `dockerfile` / `makefile` / `lua` / `php` / `r` / `diff` → 同名透传
   - **Markdown 代码块（`MarkdownContent`）**：从 `configuration.language` 提取首个空白前 token 并走同一映射表；未声明语言或为 `text` / `plain` / `plaintext` 时不着色；`mermaid` 继续走 `MermaidCodeBlock`。

### 2.2 主题跟随与字体对齐规则

- **外观映射**：
  - `@Environment(\.colorScheme) == .dark` → `HighlightColors.dark(.github)`
  - `@Environment(\.colorScheme) == .light` → `HighlightColors.light(.github)`
  - 切换设置里的深/浅色外观后，返回已打开的文件预览、Markdown/会话阅读页或 Diff 页时，视图因 `colorScheme` 变化自动重新匹配对应主题配色。
- **行高与字体严格一致（防止行号错位）**：
  - `HighlightSwift` 输出的 `AttributedString` / `NSAttributedString` 可能携带自带字号或粗斜体属性。渲染前必须统一归一化字体为固定等宽字体（正文 `13pt` 等宽、Diff `12pt` 等宽），仅保留颜色与同字号下的等宽粗体/斜体 trait，并设置一致的 `NSParagraphStyle`（固定行高 / 禁止换行断行影响行号），确保左侧行号栏与右侧代码逐行精确对齐。

### 2.3 异步着色、缓存与大文件降级阈值

后端单文件上限为 `1 MiB`（`backend/src/terminal/preview/preview.ts`），移动端不能在主线程同步阻塞或对超大文本全量跑 JS 正则：

1. **首屏立即可读 + 异步升级**：
   - 打开代码文件时立即展示单色等宽代码与行号；随后在 `.task(id:)` 中异步调用 `CodeSyntaxHighlighter` 着色，完成后原地平滑替换为着色文本。
   - 切换文件、重新加载、切换深/浅色或退出页面时，旧异步任务自动取消，且通过任务键隔离确保迟到结果不会覆盖新内容。
2. **有界内存缓存**：
   - `CodeSyntaxHighlighter` 内部维护单例 `Highlight()` 实例与有界 `NSCache`（最多 32 条，总成本上限约 8 MiB），缓存键由 `(contentHash, contentUTF16Count, language, isDark)` 组成。重复切回同一文件、或在 Markdown/会话阅读中滚动复用相同代码块时直接命中缓存。
3. **硬阈值自动降级（纯文本兜底）**：
   - **单文件预览（`FilePreview`）**：内容 UTF-8 字节数 `> 200 KiB` 或行数 `> 4,000` 行时，跳过语法高亮，保留等宽文本、行号与跳转定位能力。
   - **Markdown / 会话代码块（`MarkdownContent`）**：单个代码块 `> 32 KiB` 时直接显示纯等宽文本。
   - **Git Diff（`DiffView`）**：**严禁逐行调用 `highlight.js`**（会破坏 Python 三引号 `"""..."""` 等跨行语法并放大开销）。改为在单侧文本 `<= 150 KiB` 且总渲染行数 `<= 800` 行时，分别对 `oldContent` 和 `newContent` 整篇高亮一次，再将高亮结果按 `\n` 切片为 `[AttributedString]` 按 `DiffLine.old` / `DiffLine.new`（1-based 索引）回填对应行；超过阈值、无识别语言或高亮失败时，自动降级为现有单色 `DiffView`，保留行号与红/绿底色。

### 2.4 源码定位与交互保持

- **统一 `CodeSourceView`**：
  - 替代 `FilePreview.swift` 中原先割裂的「普通 `ScrollView + Text(verbatim:)`」与「带 `targetLine` 的 `FileSourceLocation` / `FileSourceText`」两条路径。
  - **无行定位时**：展示行号栏 + 语法高亮代码，支持横纵滚动、原生文本长按选择与复制；保留 `accessibilityIdentifier("preview-file-source")`。
  - **带 `:line:column` 定位时**（终端点击 `foo.py:42:5` 打开）：保留顶部 `第 X 行 · 第 Y 列` 提示条（`accessibilityIdentifier("preview-file-location")`），在高亮后的 `NSAttributedString` 上对目标行叠加柔和的高亮底色（并对目标列字符保留更明显的黄色高亮标记），同时保留 `selectedRange` 与 `scrollRangeToVisible` 自动滚动定位。
  - 若 `HighlightSwift` 抛出异常（如引擎初始化失败或极少数语法解析异常），静默回退纯等宽文本，不弹出错误横幅或阻断文件阅读与编辑按钮。

## 3. 架构与接口设计

### 3.1 SwiftPM 依赖接入（`packages/app-ios`）

- 在 `packages/app-ios/Package.swift` 中按既有外部依赖规范（参考 `swift-markdown-ui`、`MermaidKit`、`clarity-apps` 的 `exact:` 锁版本做法）引入 `HighlightSwift`：
  - 仓库：`https://github.com/appstefan/HighlightSwift`
  - 版本：在实施阶段执行 SPM 解析确认当前最新稳定 tag（如 `1.1.0`）并以 `exact:` 锁定，同时提交更新后的 `packages/app-ios/ios/RunweaveNative.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved`。
  - 平台要求：`HighlightSwift` 支持 `.iOS(.v15)`，与 `packages/app-ios/Package.swift` 声明的 `.iOS(.v15)` 完全兼容，无需抬升最低版本。

### 3.2 iOS 核心类型边界

在 `packages/app-ios/Sources/RunweaveIOS/Features/Preview/CodeSyntaxHighlighter.swift` 定义核心高亮能力（供 `CodeSourceView`、`MarkdownContent`、`DiffView` 共用）：

```swift
enum CodeLanguageResolver {
  /// 根据文件路径与可选服务端语言返回 highlight.js 语言标识；纯文本或未知类型返回 nil。
  static func resolve(path: String, serverLanguage: String? = nil) -> String?
  /// 解析 Markdown 围栏语言字符串（如 "python"、"py"、"tsx"）；mermaid / plain / 空值返回 nil。
  static func resolveMarkdownFence(_ raw: String?) -> String?
}

final class CodeSyntaxHighlighter: @unchecked Sendable {
  static let shared = CodeSyntaxHighlighter()

  static let maxFileBytes = 200 * 1024
  static let maxFileLines = 4_000
  static let maxMarkdownBlockBytes = 32 * 1024
  static let maxDiffSideBytes = 150 * 1024
  static let maxDiffRenderLines = 800

  /// 异步生成等宽字体归一化后的 NSAttributedString；超限、无语言或失败返回 nil（调用方回退纯文本）。
  func highlightNSAttributed(
    _ code: String,
    language: String,
    colorScheme: ColorScheme,
    fontSize: CGFloat,
    maxBytes: Int = maxFileBytes,
    maxLines: Int = maxFileLines
  ) async -> NSAttributedString?

  /// 异步生成整篇高亮并按换行符安全切片为逐行 AttributedString，用于 DiffView 保持多行语法上下文。
  func highlightLines(
    _ code: String,
    language: String,
    colorScheme: ColorScheme,
    fontSize: CGFloat
  ) async -> [AttributedString]?
}
```

### 3.3 `CodeSourceView` 渲染结构

- 路径：`packages/app-ios/Sources/RunweaveIOS/Features/Preview/CodeSourceView.swift`
- 输入参数：
  - `content: String`
  - `path: String`
  - `serverLanguage: String?`
  - `targetLine: Int?`
  - `targetColumn: Int?`
- 视图实现要点：
  - 使用基于 `UITextView`（或 `UIScrollView` 包裹不可折行的高宽自适应只读 `UITextView` + 左侧同步行号视图）实现，确保：
    1. 支持横向不折行滚动 + 纵向原生惯性滚动（避免 Python 长行在手机窄屏被强制折断破坏缩进可读性）；
    2. 行号栏宽度按总行数动态计算（如 1–999 行固定最小 3 位宽，>=1000 行自动扩宽），行高与右侧 `UITextView` 严格 1:1 匹配；
    3. 支持原生文本长按选择与复制（`isEditable = false`, `isSelectable = true`）；
    4. 存在 `targetLine` 时复用既有定位逻辑（显示 `第 X 行 · 第 Y 列` 顶栏、叠加目标行/列高亮底色并滚至可见），且当异步语法高亮到达时保留当前高亮选区/滚动位置不跳回顶部。

## 4. 修改与新增文件清单

| 文件路径                                                                                                  | 操作 | 职责说明                                                                                                                                                                                       |
| :-------------------------------------------------------------------------------------------------------- | :--- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/shared/src/terminal/preview-core.ts`                                                            | 修改 | 在 `EXTENSION_LANGUAGE_MAP` 补充 `.pyi: "python"`；在 `getTerminalPreviewMonacoLanguage` 增加 `typescriptreact -> typescript` 与 `javascriptreact -> javascript` 映射                          |
| `backend/src/terminal/preview/paths.ts`                                                                   | 修改 | `detectLanguage(filePath)` 改为复用 `@runweave/shared/terminal-preview-core` 的 `extensionToLanguageHint(filePath) ?? "plaintext"`                                                             |
| `packages/app-ios/Package.swift`                                                                          | 修改 | 新增锁定版本的 `HighlightSwift` SwiftPM 依赖并加入 `RunweaveIOS` target                                                                                                                        |
| `packages/app-ios/ios/RunweaveNative.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved` | 修改 | 锁定 `HighlightSwift` 解析版本                                                                                                                                                                 |
| `packages/app-ios/Sources/RunweaveIOS/Features/Preview/CodeSyntaxHighlighter.swift`                       | 新建 | 语言解析与别名映射、深/浅色主题映射、离线 `HighlightSwift` 异步封装、有界缓存、字体归一化、超限阈值与按行切片 helper                                                                           |
| `packages/app-ios/Sources/RunweaveIOS/Features/Preview/CodeSourceView.swift`                              | 新建 | 统一源码只读视图：等宽行号栏、异步语法高亮、横纵滚动、选区复制、`:line:column` 定位高亮与滚屏                                                                                                  |
| `packages/app-ios/Sources/RunweaveIOS/Features/Preview/FilePreview.swift`                                 | 修改 | 普通文本/源码预览与行定位预览统一接入 `CodeSourceView`；向 `DiffView` 传入 `file.path` 与 `diff?.oldContent` / `diff?.newContent` 供高亮；移除旧的内联 `FileSourceLocation` / `FileSourceText` |
| `packages/app-ios/Sources/RunweaveIOS/Features/Preview/MarkdownContent.swift`                             | 修改 | 非 `mermaid` 代码块接入 `CodeSyntaxHighlighter` 异步高亮视图，保留横向滚动、复制与 `MermaidCodeBlock` 行为                                                                                     |
| `packages/app-ios/Sources/RunweaveIOS/Features/Preview/DiffView.swift`                                    | 修改 | 在预算内对新旧文本整篇高亮并按行切片着色，保留行号、折叠行、绿/红底色及超限纯文本降级                                                                                                          |
| `docs/architecture/terminal-code-preview.md` 与 `packages/app-ios/docs/architecture.md`                   | 修改 | 补充原生 iOS 离线语法高亮（`FilePreview`、Markdown/会话代码块、Diff）、深/浅色跟随及大文件纯文本降级边界说明                                                                                   |

## 5. 实施步骤

### 阶段 1：修复共享层与后端语言识别

1. 更新 `packages/shared/src/terminal/preview-core.ts`：补齐 `.pyi` 映射，完善 `getTerminalPreviewMonacoLanguage()` 对 `*react` 语言的归一化。
2. 更新 `backend/src/terminal/preview/paths.ts`：用 `extensionToLanguageHint(filePath) ?? "plaintext"` 替换手写 `detectLanguage` 分支。
3. 执行验证：
   ```bash
   pnpm --filter @runweave/shared typecheck
   pnpm --filter @runweave/backend typecheck
   pnpm --filter @runweave/backend lint
   pnpm --filter @runweave/frontend typecheck
   pnpm architecture:check
   ```

### 阶段 2：iOS 引入 `HighlightSwift` 与核心高亮服务

1. 在 `packages/app-ios/Package.swift` 添加 `HighlightSwift`（锁定稳定 tag），运行 Xcode / SwiftPM 解析并确认 `Package.resolved` 更新无冲突。
2. 新建 `CodeSyntaxHighlighter.swift`，实现：
   - `CodeLanguageResolver`（扩展名/文件名优先 + `serverLanguage` 兜底 + 纯文本显式返回 `nil`）；
   - `CodeSyntaxHighlighter`（`colorScheme` → GitHub Dark/Light、字体与段落样式归一化、有界 `NSCache`、大文件阈值拦截、按 `\n` 切片为行级 `AttributedString` 供 `DiffView` 使用）。
3. 确认在 `RunweaveIOS` 的 Swift 5 language mode（Swift 6 toolchain）下零编译错误与严格并发警告。

### 阶段 3：实现 `CodeSourceView` 并接入 `FilePreview`

1. 新建 `CodeSourceView.swift`：
   - 构建左侧行号栏 + 右侧只读高亮代码区，保证横向不折行滚动、纵向平滑滚动、文本选区复制；
   - 支持 `:line:column` 顶栏、目标行/列底色标注、自动滚动可见，并保证异步着色完成更新 `attributedText` 时不重置用户已滚动的位置；
   - 保持既有无障碍标识 `preview-file-location` 与 `preview-file-source`。
2. 修改 `FilePreview.swift` 替换旧纯文本分支和内联 `FileSourceLocation` / `FileSourceText`。

### 阶段 4：复用高亮到 `MarkdownContent` 与 `DiffView`

1. 修改 `MarkdownContent.swift`：在 `.markdownBlockStyle(\.codeBlock)` 的非 `mermaid` 分支使用独立轻量高亮子视图（自带 `@State` 异步着色，避免触发外层整篇 `MarkdownPreviewDocument` 重排）。
2. 修改 `DiffView.swift`（及 `FilePreview.swift` 调用点）：在 `lines.count <= 800` 且单侧 `<= 150 KiB` 且可解析出代码语言时，后台整篇高亮 `oldContent` 与 `newContent` 后按行号映射着色；超限自动保持现有单色渲染。

### 阶段 5：更新活文档并完成全量构建与真机/模拟器验收

1. 更新 `docs/architecture/terminal-code-preview.md` 与 `packages/app-ios/docs/architecture.md`，并运行 `pnpm docs:check`。
2. 使用共享设备池申请 iOS 模拟器，构建并安装 Runweave iOS App，通过 `$toolkit:agent-device` 执行端到端视觉与交互验收。

## 6. 风险点、边界与回滚

- **行号栏与代码行垂直错位风险**：
  - 原因：`highlight.js` 生成的样式若在 keyword/heading/comment 上附带了不同字体族或行距，会导致某几行高度偏差并累积错位。
  - 缓解：在 `CodeSyntaxHighlighter` 输出阶段强制遍历 `NSAttributedString` 的 `.font` 属性，统一替换为等宽系统字体（仅保留 bold/italic symbolic traits），并统一施加固定行高 `NSParagraphStyle`；行号栏使用完全相同的字号、字体与行高参数。
- **异步着色覆盖滚动位置或串文件风险**：
  - 缓解：以包含 `path`、`contentHash`、`colorScheme` 的复合 ID 驱动 SwiftUI `.task(id:)`；替换 `UITextView.attributedText` 前记录并恢复 `contentOffset`（首次带 `targetLine` 打开时则滚动到目标行）。
- **大文件 / 长会话 Markdown 内存与卡顿风险**：
  - 缓解：严格执行 `200 KiB / 4,000 行`（单文件）、`32 KiB`（Markdown 代码块）、`150 KiB / 800 行`（Diff）三档降级阈值，且 `NSCache` 设明确条数与内存成本上限；所有高亮解析均在后台异步执行，首屏立即展示纯文本不等待 JS 引擎。
- **深/浅色对比度与 Diff 背景叠色风险**：
  - 缓解：Diff 增删行沿用既有的淡绿/淡红背景（`opacity(0.15)`），GitHub Light/Dark 的语法前景色在其上均具备良好对比度；验收阶段在深色与浅色两种模式下均实机截屏核对。
- **向后兼容与回滚**：
  - 新版 iOS 连接旧版 Backend 时，即使后端仍对 `.py` 返回 `language: "plaintext"`，iOS 端优先按 `.py` 扩展名识别，高亮仍正常生效；
  - 若引入后出现不可接受的包体积或兼容性问题，可单次 revert 本次变更恢复纯文本预览，不涉及任何 Keychain、UserDefaults、数据库或协议迁移。

## 7. 验收标准与验证方式

### 7.1 静态与构建校验（必过）

```bash
pnpm --filter @runweave/shared typecheck
pnpm --filter @runweave/backend typecheck
pnpm --filter @runweave/backend lint
pnpm --filter @runweave/frontend typecheck
pnpm architecture:check
pnpm docs:check
```

iOS 构建（在 `packages/app-ios` 下按 `docs/cli/ios-simulators.md` 申请共享模拟器后执行）：

```bash
cd packages/app-ios
node scripts/ios.mjs doctor
node scripts/ios.mjs build --simulator <UDID>
```

预期：全部命令退出码 `0`，无 Swift 并发/编译错误，`Package.resolved` 锁定精确版本且无离线构建失败。

### 7.2 端到端行为验收清单（模拟器 `$toolkit:agent-device` + 真实 Backend）

在测试项目中准备真实 `.py` 文件（包含 `import`、`class`、`def`、装饰器 `@dataclass`、类型注解、f-string、多行 `"""docstring"""`、`# 注释`、超宽代码行）、一个带 ` ```python ` 代码块的 `.md` 文件、一个 `.py` 的 Git 修改、一个 `> 250 KiB` 的大 `.py` 文件及一个 `.log` 纯文本文件：

1. **Python 文件预览（深色 + 浅色）**：
   - 打开 `.py` 文件，确认关键字、字符串、注释、装饰器、函数名呈现清晰分色高亮，左侧显示对齐行号，长行可横向滚动且支持长按选词复制。
   - 前往「设置 → 外观」切换深色 ↔ 浅色，返回预览页确认代码配色自动切换且对比度清晰。
2. **终端文件链接带行号跳转**：
   - 在终端点击 `sample.py:42:5` 链接进入 `TerminalFilePreview` → `FilePreview`，确认顶栏显示 `第 42 行 · 第 5 列`，正文既具备 Python 语法高亮又自动滚至第 42 行并标亮目标位置。
3. **Markdown 与会话阅读代码块**：
   - 打开含 ` ```python ` 和 ` ```mermaid ` 代码块的 `.md` 文件（及含 Python 代码块的 Agent 会话阅读），确认 Python 代码块有语法高亮、横向可滚，`mermaid` 流程图渲染不受影响。
4. **Git Diff 预览**：
   - 在 Changes 中打开修改过的 `.py` 文件，确认增删行底色、新旧行号、折叠未变更行均正常，且包含多行 docstring 的上下文语法高亮准确，无写文件/Git 修改操作（符合 `docs/testing/app/ios-native-features.testplan.yaml` 的 `IOSFEATURE-008` / `IOSFEATURE-009` 既有合同）。
5. **降级与边界**：
   - 打开 `> 250 KiB` 的大 `.py` 文件与 `.log` 文件：确认界面瞬间可滚动、无卡死，自动以纯等宽文本展示；
   - 打开项目内可编辑 `.py` 文件并点击「编辑」，确认 `FileEditor` 正常打开与保存，保存返回后预览刷新并重新高亮。
6. **后端语言识别对齐验证**：
   - 请求 `GET /api/terminal/project/:id/preview/file?path=<sample.py>`，确认返回 JSON 中 `language === "python"`；在桌面/Web 端 Files 打开同一 `.py` 文件，确认 Monaco 正常启用 Python 语法高亮，同时 `.tsx` 文件保持 TypeScript 高亮无回归。
