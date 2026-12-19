# 跨端（桌面 / Web / 原生 iOS）只读 PDF 文件预览实施计划

用户在桌面端（Electron / Web）终端工作台右侧 `Preview`、原生 iOS App 的 `Files` 文件列表，或两端终端输出中的 `.pdf` 文件路径链接打开 PDF 文件时，均以纯只读视图清晰渲染 PDF 页面（支持翻页/滚动、缩放与文本选择复制），不进入二进制报错，也不包含任何编辑、批注或表单填写能力。

## 1. 技术选型与已有库复用方案

遵循“尽可能复用已有库与系统原生能力、保持极简纯预览、不含编辑能力”的原则，双端均不自研解析或复杂阅读器壳：

### 1.1 桌面 / Web 端：`react-pdf@10.5.0`（直接复用仓库锁文件已有的 `pdfjs-dist@5.4.296`）

1. **高度复用现有依赖与组件**：
   - 仓库 `pnpm-lock.yaml` 中已存在 `pdfjs-dist@5.4.296`；`react-pdf@10.5.0` 原生支持 `react@^19.0.0`，且其锁定的 `pdfjs-dist` 版本**恰好为 `5.4.296`**（同时复用 `frontend` 已有的 `clsx`），不会引入多套异构 PDF 引擎。
   - 工具栏控件、图标、稳定回调与请求封装全部复用 `frontend` 现有的 `Button`（[button.tsx](../../frontend/src/components/ui/button.tsx)）、`lucide-react`、`ahooks`（`useMemoizedFn`）及 `requestBlob`（[http.ts](../../frontend/src/services/http.ts)）。
2. **极简纯只读、单 Canvas 恒定低内存**：
   - 使用 `<Document>` + `<Page renderAnnotationLayer={false} renderForms={false} renderTextLayer={true} />`，彻底关闭表单输入与批注层，仅保留 Canvas 画面与可选中复制的纯文本层。
   - 显式拦截 `onPassword` 回调并直接置为“此 PDF 受密码保护，暂不支持预览”错误态，**严禁落入 `react-pdf` 默认的 `window.prompt()`**（Electron 主窗口不支持 `window.prompt`）。
   - 采用**单页翻页模式**（上一页 / 页码直达 / 下一页 + 缩小 / 适应面板宽度 / 放大）：任意时刻内存中仅挂载 **1 个 `<canvas>`**，打开数百页文档也不会暴涨内存。
3. **首屏零负担与离线安全隔离**：
   - 通过 `React.lazy(() => import("../renderers/pdf"))` 按需分包；`pdf.worker.min.mjs` 仿照 [monaco-workers.ts](../../frontend/src/components/terminal/preview/renderers/monaco-workers.ts) 通过 Vite 本地打包（`new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString()`），不依赖外部 CDN，在桌面 Web、手机浏览器 Web 与 Electron `runweave://app` 离线协议下一致运行，且无需挂载无 `sandbox` 的 `<iframe>`。

### 1.2 原生 iOS 端（`packages/app-ios`）：直接复用 Apple 系统内置 `PDFKit`（零第三方库）

1. **零新增依赖**：iOS 15+ 系统 SDK 原生内置 `import PDFKit`（`PDFView` + `PDFDocument(data:)`），无需修改 [Package.swift](../../packages/app-ios/Package.swift)。
2. **极简原生体验与隐私对齐**：
   - 用约 50 行 `UIViewRepresentable` 封装只读 `PDFView`（`autoScales = true`、`displayMode = .singlePageContinuous`、`displayDirection = .vertical`），天然支持系统级连续纵向滚动、双指捏合缩放与长按文字复制，无任何编辑入口。
   - 对齐现有 [ImagePreview.swift](../../packages/app-ios/Sources/RunweaveIOS/Features/Preview/ImagePreview.swift) 调用 `ClaritySDK.maskView(pdfView)` 保护文档隐私。
   - 通过 `APIClient.authorized` 按需直拉字节流，**不写入内存 `previewCache`**，关闭 `FilePreview` 页面即释放 `Data` 与 `PDFDocument`。

### 1.3 跨端共用同一个后端鉴权流接口与终端链接白名单

- 桌面/Web 与原生 iOS 共用同一个后端只读流式接口 `GET /api/terminal/project/:id/preview/pdf?path=...`。
- 两端同步支持 PDF 后，将 `.pdf` 同步加入跨端同构的终端文件链接白名单（[preview-core.ts](../../packages/shared/src/terminal/preview-core.ts) 与 [TerminalFileLinkSupport.swift](../../packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalFileLinkSupport.swift)），使电脑与手机终端内点击 `.pdf` 路径（含相对路径、`~/`、绝对路径及 OSC 8 `file://`）均可直接打开预览。

---

## 2. 目标与非目标

### 目标

- **桌面 / Web 端**：从右侧 `Preview` 的 `Changes`（未提交 / 暂存 / 相对主分支 / 本分支提交 / 已删除版本）、`Explorer`、`Open`（含绝对路径只读预览）、`Cmd/Ctrl+P` 快速搜索、Markdown 相对链接及终端 `.pdf` 文件链接打开 PDF 时，展示只读翻页/缩放预览器（`Changes` 中顶部标注版本来源），顶栏固定 `READ ONLY`、无 `Save` 按钮，支持 `Refresh` 与 `Copy path`。
- **原生 iOS 端**：从项目 `Files`（目录与全局搜索）、`Changes`（未提交 / 暂存 / 相对主分支 / 本分支提交 / 已删除版本）及终端 `.pdf` 文件链接打开 PDF 时，展示系统 `PDFKit` 只读预览器（`Changes` 中展示版本来源标签），隐藏右上角“编辑”按钮与 Source/Preview 切换条，保留更多菜单中的“复制路径”，关闭返回原页面或原终端。
- **后端**：鉴权流式读取普通 `.pdf` 文件（`/preview/pdf`）与 Git 变更对应侧版本（`/preview/change-pdf`，支持工作区单句柄校验与 Git blob 子进程流式输出），校验路径包含关系、大小上限（`50 MiB`）、前 1024 字节 `%PDF-` 魔数头与 SHA-256 版本摘要，不在 Node 进程整块 `readFile` 缓冲大文件。

### 非目标（明确不做）

- **不做任何编辑、批注、高亮划线、表单填写、密码解锁弹窗、签章、页面增删或另存导出**。
- **不做重型阅读器外围功能**：不做缩略图侧栏、目录大纲抽屉、双页拼接视图、双侧 PDF 像素级叠加对比。
- **不扩大文件重命名接口范围**：保持 [preview.ts](../../backend/src/terminal/preview/preview.ts) `renamePreviewFile` 对二进制文件的既有边界。

---

## 3. 用户可见行为与业务规则

1. **文件类型识别与终端链接同构**：
   - 扩展名为 `.pdf`（大小写不敏感）时，Web `getTerminalPreviewFileKind` 返回 `"pdf"`，iOS `isPreviewPdf` 返回 `true`。
   - `isSupportedTerminalFileLinkPath`（TS 与 Swift 同构）新增 `.pdf` 支持；终端内 `.pdf` 若附带 `:行号` 或 `#L行号` 尾缀，正常解析打开该 PDF 首页（忽略行号定位）。
2. **桌面 / Web 右侧预览交互**：
   - 选中 `.pdf` 时跳过文本接口 `/preview/file`，请求 `/preview/pdf`；切换文件不触发未保存草稿确认。
   - 顶部紧凑工具栏：`上一页` / `第 X / N 页`（支持输入页码跳转及左右方向键翻页）/ `下一页` + `缩小 (-)` / `适应宽度`（默认态，随 Sidecar 拖拽调宽或全宽展开由 `ResizeObserver` 自动重算）/ `放大 (+)`。
   - 切换到其他文件、切出右侧 `Preview` 工具 Tab（`file.active === false`）或关闭 Sidecar 时，通过 `AbortController` 取消在途下载并卸载组件释放 Canvas 与 Blob。
3. **原生 iOS 预览交互**：
   - `FilePreview` 识别 `isPdf`（`file.changeKind == nil && isPreviewPdf(file.path)`）后跳过文本 `/preview/file`，调用 `api.pdf(projectID:path:)` 拉取字节并构建 `PDFDocument(data:)`。
   - `canEdit` 为 `false`（不展示右上角“编辑”），`canSwitch` 为 `false`（不展示 Source/Preview 切换条）。
   - `PDFDocument(data:)` 返回 `nil` 时报错 `"PDF 文件已损坏或无法解析"`；`document.isLocked == true` 时报错 `"此 PDF 受密码保护，暂不支持预览"`；连接旧版 Backend 返回 `404` 时提示 `"PDF 文件不存在，或电脑版本尚不支持 PDF 预览"`。
   - `PDFView` 拦截非 `http`/`https` 外链跳转，防止异常 scheme 触发系统错误。
4. **统一错误态与显式恢复**：
   - 两端对 `401`（触发会话过期处理）、`403`（越界拒绝）、`404`（不存在或旧版服务端）、`413`（超过 `50 MiB`）、`415`（伪造扩展名或空文件）、损坏或受密码保护 PDF 均展示明确中文原因与 `重试` 按钮，**不自动循环请求**。

---

## 4. API 合约、安全边界与错误处理

### 4.1 共享合同（`@runweave/shared/terminal-preview-core`）

在 [preview-core.ts](../../packages/shared/src/terminal/preview-core.ts) 中：

```ts
export type TerminalPreviewFileKind =
  | "markdown"
  | "svg"
  | "html"
  | "image"
  | "video"
  | "pdf"
  | "text";

export function isSupportedTerminalPdfPreviewPath(filePath: string): boolean;
```

- `isSupportedTerminalFileLinkPath` 加入 `PDF_PREVIEW_EXTENSIONS.has(extension)`（同步更新 Swift [TerminalFileLinkSupport.swift](../../packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalFileLinkSupport.swift) 的 `terminalFileLinkExtensions`）。
- `SHORT_LANGUAGE_BADGE_BY_EXTENSION` 增加 `".pdf": "PDF"`。

### 4.2 后端 HTTP 接口

- **路由**：`GET /api/terminal/project/:id/preview/pdf?path=<requestedPath>`（支持 `GET` 流式读取，自动继承 `/api/terminal` 的 `requireTunnelAuth` 与 `requireAuth`）。
- **单文件句柄校验与流式输出**：
  1. 复用 [paths.ts](../../backend/src/terminal/preview/paths.ts) `resolvePreviewPath(project.path, requestedPath, { allowAbsoluteOutsideProject: true })` 执行项目根 `realpath` 包含检查（相对路径或软链接越界返回 `403`；显式绝对路径只读放行）。
  2. 校验扩展名为 `.pdf`（否则返回 `415`），以 `open(absolutePath, constants.O_RDONLY | constants.O_NONBLOCK)` 打开单一句柄并在 `finally` 关闭，杜绝路径替换竞态。
  3. 校验 `stats.isFile()`（目录或特殊文件返回 `400`），`stats.size > 0`（空文件返回 `415`），`stats.size <= 50 * 1024 * 1024`（超 `50 MiB` 返回 `413`）。
  4. 读取头部最多 `1024` 字节校验包含 `%PDF-` 签名（不匹配返回 `415`）。
  5. 响应头固定设置 `Content-Type: application/pdf`、`Content-Length: <stats.size>`、`Content-Disposition: inline`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`，通过 `pipeline(handle.createReadStream({ start: 0, end: stats.size - 1, autoClose: false }), res)` 带背压流式写出。

### 4.3 兼容与回滚

- 纯增量只读接口与前端/iOS 渲染分支，无数据库或配置迁移。
- 新 iOS 客户端连接尚未升级的旧 Backend 时，`/preview/pdf` 返回 `404`，客户端明确提示“PDF 文件不存在，或电脑版本尚不支持 PDF 预览”；回滚直接还原代码提交即可。

---

## 5. 文件改动范围与职责

| 文件路径                                                                                                                                                           | 改动类型 | 职责说明                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| [packages/shared/src/terminal/preview-core.ts](../../packages/shared/src/terminal/preview-core.ts)                                                                 | 修改     | `TerminalPreviewFileKind` 增加 `"pdf"`，导出 `isSupportedTerminalPdfPreviewPath`，将 `.pdf` 纳入 `isSupportedTerminalFileLinkPath` 与徽标映射 |
| `backend/src/terminal/preview/pdf.ts`                                                                                                                              | 新增     | `openPreviewPdf`：单文件描述符完成路径包含、`stat`、`50 MiB` 上限与 `%PDF-` 魔数校验                                                          |
| [backend/src/routes/terminal/preview/index.ts](../../backend/src/routes/terminal/preview/index.ts)                                                                 | 修改     | 注册 `GET /project/:id/preview/pdf` 鉴权流式路由与中断清理                                                                                    |
| [frontend/package.json](../../frontend/package.json)                                                                                                               | 修改     | `dependencies` 增加 `react-pdf: "10.5.0"`（复用锁文件 `pdfjs-dist@5.4.296`）                                                                  |
| [frontend/src/features/terminal/preview/file-types.ts](../../frontend/src/features/terminal/preview/file-types.ts)                                                 | 修改     | 透传导出 `isSupportedTerminalPdfPreviewPath`                                                                                                  |
| [frontend/src/services/terminal/preview.ts](../../frontend/src/services/terminal/preview.ts)                                                                       | 修改     | 新增 `getTerminalProjectPreviewPdf`，基于 `requestBlob` 支持 `AbortSignal` 拉取 PDF                                                           |
| [frontend/src/features/terminal/queries/preview.ts](../../frontend/src/features/terminal/queries/preview.ts)                                                       | 修改     | `fileEnabled` 排除 `isSupportedTerminalPdfPreviewPath`，不触发文本读取                                                                        |
| [frontend/src/components/terminal/preview/panel/use-data.ts](../../frontend/src/components/terminal/preview/panel/use-data.ts)                                     | 修改     | `isFileEditable` 与 `loadFile` 排除 `pdf`，保持只读                                                                                           |
| [frontend/src/components/terminal/preview/panel/index.tsx](../../frontend/src/components/terminal/preview/panel/index.tsx)                                         | 修改     | `Refresh` 对 `.pdf` 递增 `assetRefreshKey` 触发重读                                                                                           |
| `frontend/src/components/terminal/preview/renderers/pdf.tsx`                                                                                                       | 新增     | 懒加载只读 PDF 预览组件（本地 Worker、单页翻页、缩放与宽度自适应、文本复制、`onPassword` 拦截与错误重试）                                     |
| [frontend/src/components/terminal/preview/files/view.tsx](../../frontend/src/components/terminal/preview/files/view.tsx)                                           | 修改     | `lazy` 引入 `TerminalPdfPreview`，在 `fileKind === "pdf"` 且 `file.active` 时渲染                                                             |
| [packages/app-ios/Sources/RunweaveIOS/Contracts/Preview.swift](../../packages/app-ios/Sources/RunweaveIOS/Contracts/Preview.swift)                                 | 修改     | 新增 `isPreviewPdf(_ path: String)` 扩展名判定                                                                                                |
| [packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalFileLinkSupport.swift](../../packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalFileLinkSupport.swift) | 修改     | `terminalFileLinkExtensions` 同步增加 `"pdf"`，与 TS 端保持同构                                                                               |
| [packages/app-ios/Sources/RunweaveIOS/Services/PreviewService.swift](../../packages/app-ios/Sources/RunweaveIOS/Services/PreviewService.swift)                     | 修改     | 新增 `pdf(projectID:path:)`（直调 `authorized` 返回 `Data`，不写入内存 `previewCache`）                                                       |
| `packages/app-ios/Sources/RunweaveIOS/Features/Preview/PdfPreview.swift`                                                                                           | 新增     | 基于系统 `PDFKit`（`PDFView` + `PDFDocument`）与 `ClaritySDK.maskView` 的只读预览视图                                                         |
| [packages/app-ios/Sources/RunweaveIOS/Features/Preview/FilePreview.swift](../../packages/app-ios/Sources/RunweaveIOS/Features/Preview/FilePreview.swift)           | 修改     | 接入 `isPdf` 只读加载分支、`PDFDocument` 损坏/加密判定、错误提示与重试按钮，禁用 `canEdit`                                                    |
| `scripts/verify/preview-pdf.mts`                                                                                                                                   | 新增     | 零单测框架的后端 HTTP 集成验证脚本，校验流式响应、鉴权、路径边界、魔数与 50 MiB 上限                                                          |
| [docs/testing/terminal/pdf-preview.testplan.yaml](../testing/terminal/pdf-preview.testplan.yaml)                                                                   | 新增     | 跨端（桌面 / 原生 iOS / 终端文件链接 / HTTP 接口）验收测试计划                                                                                |
| [docs/architecture/terminal-code-preview.md](../../docs/architecture/terminal-code-preview.md)                                                                     | 修改     | 同步更新“从终端打开文件”扩展名范围与“内容渲染”表格中的跨端 PDF 只读预览事实                                                                   |

---

## 6. 分步实施任务

1. **扩展跨端共享文件类型与终端链接白名单**
   - 更新 `packages/shared/src/terminal/preview-core.ts`、`frontend/src/features/terminal/preview/file-types.ts`、`packages/app-ios/Sources/RunweaveIOS/Contracts/Preview.swift` 与 `TerminalFileLinkSupport.swift`。
   - 运行跨端终端文件链接语料回归，确保 TS 与 Swift 提取解析同构且零回归：
     `pnpm --filter @runweave/shared typecheck && pnpm terminal:verify-file-links && pnpm terminal:verify-file-links:ios`

2. **实现后端鉴权 PDF 流式读取服务与验证脚本**
   - 新增 `backend/src/terminal/preview/pdf.ts`，在 `backend/src/routes/terminal/preview/index.ts` 挂载 `GET /project/:id/preview/pdf`。
   - 新增 `scripts/verify/preview-pdf.mts` 并执行验证：
     `pnpm --filter @runweave/backend typecheck && pnpm --filter @runweave/backend lint && pnpm --dir backend exec tsx ../scripts/verify/preview-pdf.mts`

3. **实现桌面 / Web 右侧只读 PDF 预览器**
   - 在 `frontend` 安装 `react-pdf@10.5.0`，新建 `frontend/src/components/terminal/preview/renderers/pdf.tsx`（使用 `useMemoizedFn`，拦截 `onPassword`，配置本地 `pdf.worker.min.mjs`），接入 `services/terminal/preview.ts`、`queries/preview.ts`、`panel/use-data.ts`、`panel/index.tsx` 与 `files/view.tsx`。
   - 验证：
     `pnpm --filter @runweave/frontend typecheck && pnpm --filter @runweave/frontend lint && pnpm --filter @runweave/frontend build`

4. **实现原生 iOS `PDFKit` 只读预览器**
   - 新建 `packages/app-ios/Sources/RunweaveIOS/Features/Preview/PdfPreview.swift`，在 `PreviewService.swift` 与 `FilePreview.swift` 接入只读加载、加密/损坏拦截与错误重试。
   - 按 `packages/app-ios/AGENTS.md` 执行模拟器编译校验：
     `pnpm ios:doctor` 及在 `packages/app-ios` 下执行 `node scripts/ios.mjs build --simulator <租用或可用模拟器 UDID>`

5. **更新架构文档与全仓门禁校验**
   - 更新 `docs/architecture/terminal-code-preview.md`。
   - 验证：
     `pnpm architecture:check && pnpm quality:no-unit-tests && pnpm testplan:validate docs/testing/terminal/pdf-preview.testplan.yaml && pnpm docs:check`

---

## 7. 验收标准与验证方式

完整跨端行为验收合同已落盘至 [pdf-preview.testplan.yaml](../testing/terminal/pdf-preview.testplan.yaml)（`PDF-001`～`PDF-007`）：

1. **命令与协议自动化门禁**：
   - `pnpm --dir backend exec tsx ../scripts/verify/preview-pdf.mts`：断言 `200` 字节一致、`no-store`/`nosniff`、`401` 鉴权、`403` 越界、`404` 缺失、`413` 超 `50 MiB`、`415` 伪造/空文件及无项目根绝对路径只读全部通过。
   - `pnpm terminal:verify-file-links && pnpm terminal:verify-file-links:ios`：Web/Backend 与 iOS 终端文件链接语料回放及 OSC 8 校验全部 `0` 退出。
   - `pnpm typecheck && pnpm lint && pnpm architecture:check && pnpm quality:no-unit-tests && pnpm docs:check`：全绿通过。
2. **桌面端与原生 iOS 端真实交互取证**（执行阶段按 `PDF-001`～`PDF-006` 使用隔离 Dev Session + `$toolkit:playwright-cli` 及共享设备池模拟器 + `$toolkit:agent-device` 逐条执行）：
   - 桌面端从右侧 `Explorer`/`Open` 及终端 `.pdf` 链接打开多页 PDF：翻页、缩放、宽度自适应与文字选择生效，`READ ONLY` 无保存入口，切到 `Browser` 工具后卸载释放；伪造或加密 PDF 显示中文错误与“重试”且不触发 `window.prompt`。
   - 原生 iOS 从 `Files` 列表及终端 `.pdf` 链接打开多页 PDF：`PDFKit` 连续滚动与缩放生效，无“编辑”按钮，关闭后正确返回原列表或原终端；伪造或加密 PDF 显示中文错误与“重试”入口，替换合法文件后可恢复。

---

## 8. 高风险点与防护

- **Electron 主窗口 `window.prompt` 异常风险**：`react-pdf` 遇到加密 PDF 默认调用 `window.prompt` 询问密码，在 Electron 中会报错或静默卡死。**防护**：显式传入 `onPassword` 直接转入“受密码保护，暂不支持预览”只读错误态（iOS 端同步检查 `document.isLocked`）。
- **iOS 内存缓存膨胀风险**：若走 `cachedPreview` 会把最大 `50 MiB` 的 PDF `Data` 驻留在 `APIClient.previewCache`。**防护**：iOS `api.pdf` 直接调用 `authorized(..., decode: { $0 })` 绕过内存缓存，页面关闭即释放。
- **跨端终端链接同构漂移风险**：仅改 TS 或仅改 Swift 会导致一端终端可点 `.pdf`、另一端报不支持或无法识别。**防护**：同步更新 `preview-core.ts` 与 `TerminalFileLinkSupport.swift`，并以 `pnpm terminal:verify-file-links` + `pnpm terminal:verify-file-links:ios` 作为硬门禁。
