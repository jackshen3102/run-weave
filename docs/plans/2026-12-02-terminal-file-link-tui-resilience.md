# 终端文件链接真实 TUI 适配与历史坏样本回归实施计划

> **一句话目标与成功表现**：基于本机真实 AGY 与 Codex TUI 历史屏幕数据建立可复现、可独立留出验证的真实 TUI 脱敏语料回归体系，并按 3 个可独立上线与回滚的阶段修复 shared TS、Backend、Web 与原生 iOS 的提取、跨行、解析与诊断缺口；在**未参与设计的独立留出真实 TUI 快照集（≥ 5 个会话、≥ 150 处有效引用）**上，分端达到提取召回率 ≥ 95%、解析有效率（`direct_pass + disambiguation_pass`）≥ 95%、静默误开错文件率（`wrong_auto_open_rate`）= 0%，且任何失败点击均按结构化 `code` 在双端准确展示原因与实际提取路径。

- **计划粒度**：L2–L3 混合（跨运行时纯函数提取边界、URI scheme 与行号正则、snake_case `code` 体系与 `decodeError` 解码规则、安全红线与 `swiftc -parse-as-library` 验证命令为 L3 明确契约；UI 排版与内部 helper 拆分为 L2）。
- **配套测试计划**：[terminal-file-link-tui.testplan.yaml](../testing/terminal/terminal-file-link-tui.testplan.yaml)

---

## 1. 背景与历史数据基线

此前终端文件链接的 6 轮修复（`#512`、`#559`、`#708`、`#842`、`#1034`、`#1044`）多在普通 shell 终端以手工 `echo` 验证，未在真实 Agent TUI 渲染下系统回归。

对本机 16 个活跃的真实 Runweave tmux 会话（10 个 AGY、6 个 Codex，列宽 43–90 列，共 7,626 行真实 TUI 屏幕输出）使用仓库当前 **shared TS 提取 + Backend 解析** 链路摸底，基线如下（仅作问题定位与训练集语料来源，**不作为最终验收集**）：

- shared 提取出可点击链接 **773** 处，Backend 成功解析 **282** 处（36.5%），失败 **491** 处（63.5%）；
- 肉眼可见但未被 shared 识别（漏召回）**95** 处；失败与漏召回合计 **586** 处（另 OSC 8 超链接 **99** 处中，**74** 处仅首字符带链接，**34** 处 `#Lstart-Lend` 行范围丢失；本轮隔离 `tmux 3.6a` 探针已证实裸 tmux 保留完整 OSC 8，AGY 断链根因将在 Phase 3 先用 `tmux pipe-pane` 抓原始流定锤）。

9 类真实高频 badcase 与分阶段精确归属（586 处纯文本失败/漏召回中，**Phase 1 实际可修约 331 处 ≈ 56%**，**Phase 2 实际可修约 125 处 ≈ 21%**，其余 **~130 处 ≈ 22%** 为实际文件已不存在于磁盘或无目录线索的外部裸文件名——其中 B1 占 85 处、其他已删临时/相对/绝对路径占 ~45 处，这两类不具备自动打开条件，排除出可达率分母并由 B9 诊断页或确认列表承接；在约 456 处实际可修样本中，Phase 1 约占 **73%**、Phase 2 约占 **27%**）：

| 编号 | 类别                                       | 实测频次（AGY / Codex）                                                                                          | 真实屏幕形态示例                                                                                                | 归属阶段                                                                 |
| ---- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| B1   | 仅文件名无目录                             | 272（166 / 106）：**187 处真实在仓内（Phase 1 可修）**；85 处属项目外或磁盘已删（仅走确认提示/诊断，不计入可修） | `● Explored 1 file (DesktopCapture.swift)`、`└ Read SKILL.md`                                                   | **Phase 1**                                                              |
| B2a  | 单行中文/全角标点紧贴路径前                | 32（30 / 2）                                                                                                     | `修复内容（docs/plans/...eval.md）`、`门禁）、backend/.../service.ts`                                           | **Phase 1**                                                              |
| B4   | 行范围 / 锚点后缀不识别                    | 83（78 / 5）                                                                                                     | `...eval.md:144-144`、`...backup.md#L259`、`Home.swift:130/157`                                                 | **Phase 1**                                                              |
| B5a  | 单行 `~/` 主目录路径                       | 14（14 / 0）                                                                                                     | `~/Code/managed-agents/kernel/README.md`                                                                        | **Phase 1**                                                              |
| B8a  | 单行 Markdown 修饰 / diff 前缀 / glob 误标 | ~15（AGY & Codex）                                                                                               | `**backend/.../headless.ts:287-314**`、`runweave\_multi\_...md`、`a/backend/...`、`'*.md'`                      | **Phase 1**                                                              |
| B9   | 失败弹窗黑盒                               | 全量失败场景                                                                                                     | iOS 仅显示泛化文案，且无法区分不同 404/409 语义                                                                 | **Phase 1**                                                              |
| B2b  | 折行前一行含中文/全角标点前缀              | 33（33 / 0）                                                                                                     | `computeQuotaWindowPace（packages/shared/src/app\n-server/agy-quota.ts）`                                       | **Phase 2**                                                              |
| B3   | TUI 续行框线阻断跨行拼接                   | 58（5 / 53）                                                                                                     | `• Ran ... docs/cli/\n  │ terminal-cli.md`                                                                      | **Phase 2**                                                              |
| B5b  | 折行 `~/` 与带空格路径折行                 | 14（13 / 1）                                                                                                     | `~/.runweave/.../up\ndate-RpITay/result.json`、`~/Library/Application Support/Remo\nteDesk/runtime-status.json` | **Phase 2**                                                              |
| B7   | 窄屏硬换行劈断扩展名                       | 11（11 / 0）                                                                                                     | `.../conversation.t\ns`、`.../provider\n.tsx）`、`AGENTS.\nmd`                                                  | **Phase 2**                                                              |
| B8b  | 跨行反引号 / commit 冒号 / 引号折行        | ~9（AGY & Codex）                                                                                                | `` `docs/plans/...archi\ntecture.md` ``、`750b532:packages/\npi-codex-recovery/...`                             | **Phase 2**                                                              |
| B6   | AGY + tmux OSC 8 仅挂首字符                | 74 / 99（+ 34 丢行号）                                                                                           | 整段蓝色下划线 `Home.swift:130/157`，仅首字母 `H` 带 `file://...#L130-L158`                                     | **Phase 1**（修 `#Lstart-Lend` 解析）+ **Phase 3**（抓原始流定因与处理） |

---

## 2. 目标与非目标

### 目标

1. **按 3 个独立可交付、可回滚阶段渐进落地**：
   - **Phase 1**：shared 解析规则 + Backend 解析/回退/snake_case 结构化错误 + 双端诊断 UI + TS 与 Swift 双端真源语料校验（解决 B1 仓内 187 处及 B2a/B4/B5a/B8a/B9，覆盖约 **331 处**，占全部摸底失败/漏召回的 **~56%**、占实际可修样本的 **~73%**，不触碰复杂跨行热区与 OSC 8，风险最低）；
   - **Phase 2**：抽离 Web 行窗口纯函数至 `packages/shared`、扩展 Swift 零依赖行窗口校验、增强后端 `fileLinkPaths` 回溯（解决 B2b/B3/B5b/B7/B8b，再覆盖约 **125 处**，占全部的 **~21%**、占可修样本的 **~27%**）；
   - **Phase 3**：先用 `tmux pipe-pane` 抓真实 AGY 原始字节流定锤 B6 根因，再按证据决定上游/配置修复或 iOS 视觉延续兜底，并写明 Web 侧真实能力边界。
2. **建立可复现、防数据泄漏的真实 TUI 验证体系**：脱敏固定语料库（开发回归集）+ 验收期新采录独立留出集（holdout），严格遵守仓库不写单元测试红线。

### 非目标（明确不做）

- **不新增单元测试框架或 `*.test.*` / `*.spec.*` 文件**：严守 `AGENTS.md` 与 `docs/testing/layers.md`。
- **不把终端文件链接纳入 LLM 驱动的 `rw eval` 赛道**。
- **不新增 `followingLines` 协议字段**：保持请求协议极简，明确前向/后向跨行单一归属。
- **不修改全局 `APIError` 枚举**：iOS 结构化错误体通过 `APIClient.authorized(..., decodeError:)` 局部解码，零波及面。
- **不支持 `path:12,34` 逗号行号语法**：逗号 `,` 是正文多文件列表分隔符（`a.ts,b.ts`），不破坏既有分词。
- **不对项目外目录做模糊搜索，不开放 `~/` 写/改/删权限，不对项目内回退单命中做静默自动打开**。
- **本轮不专门处理 tmux split（多分屏）场景**：优先级较低，既有分屏门控与几何逻辑保持原状不破坏，不针对多分屏新增专门改造、语料或独立验收用例。

---

## 3. 架构边界、跨运行时合约与安全规则

### 3.1 跨行拼接单一归属原则

| 方向                              | 唯一归属                                                                                                         | 职责边界                                                                                                                                                                                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **向下补全（前半截 → 完整链接）** | 客户端行窗口提取层（Web 调 `packages/shared` 纯函数；iOS 调零 `SwiftTerm` 依赖的 `TerminalFileReference.swift`） | 仅在 Phase 2 解决“点击在折行前半截、扩展名被硬换行劈断（B7）、或反引号路径跨行（B8b）”时形成可点击热区并产出完整 token；不负责查文件                                                                                                           |
| **向上回溯（下半截 → 完整路径）** | 后端 `backend/src/terminal/preview/file-link.ts`（`fileLinkPaths`）                                              | 客户端点击下半截时，仅透传已有 `context: { linePrefix, precedingLines }`（上限放宽至客户端采集 6 行、后端 schema `max(8)`，**不新增 `followingLines`**）；所有向上拼接、TUI 框线/中文/标点/commit/空格路径清洗和真实文件系统验证统一在后端完成 |

### 3.2 链接提取、行号与 URI scheme 规则（TS 与 Swift 严格同构）

1. **前导与尾随噪声清洗**：
   - 在 token 原值解析失败时，剥离前导与尾随中文全角标点（`[，。；：！？、（）【】《》「」『』]`）以及成对或悬挂的 Markdown 强调符（`**`、`__`）。
   - 若仍失败，仅剥离到最后一个紧邻路径起点的中文全角标点或空白前文本（如 `修复内容（docs/a.md` → `docs/a.md`、`门禁）、backend/a.ts` → `backend/a.ts`）；**绝不无条件剥离路径段内部汉字**，确保 `docs/架构说明.md` 完整保留。
   - **明确拒绝含通配符 `*` 或 `?` 的 glob 模式**（如 `'*.md'`、`'**/AGENTS.md'`）。
2. **行号、行范围与锚点语法（含同步修改 URI scheme 判断）**：
   - 统一支持以下尾缀（**不含逗号 `:12,34`**）：
     - `path:12` → `line=12, column=1`
     - `path:12:5` → `line=12, column=5`
     - `path:12-34` / `path:12–34` → `line=12, column=1`
     - `path:12/34` → `line=12, column=1`
     - `path#L12` / `path#L12C5` / `path#L12-L34` / `path#L12-34` → `line=12`（及可选 `column`）
     - `path#<anchor>`（仅 `.md` / `.mdx`）→ 剥离 `#...` 打开文档，不设行号
   - **同步修改 URI scheme 判定**：
     - `packages/shared/src/terminal/file-link.ts` 中 URI scheme 豁免正则从 `!/:\d+(?::\d+)?$/` 扩展为 `!/:\d+(?::\d+|[-–]\d+|\/\d+)?$/`；
     - iOS `TerminalFileReference.parse` 在执行 scheme 正则 `^[A-Za-z][A-Za-z0-9+.-]*:` 检查**之前**先剥离上述行号/行范围尾缀（并豁免 Windows 盘符 `^[A-Za-z]:[\\/]`），确保 `Home.swift:130/157`、`foo.ts:10-20` 不被误拒。
   - `file://` URL fragment 解析从 `^L(\d+)(?:C(\d+))?$` 扩展为 `^L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$`，保留 `#L130-L158` 起始行号 `130`。
   - 允许 `~/` 开头通过客户端提取校验（仅限 `~/`，拒绝 `~user/`）。
3. **TUI 续行前缀收敛规则（Phase 2）**：
   - 统一导出纯函数 `isIgnorableTuiContinuationPrefix(prefix: string)`（TS 与 Swift 一致）：
     - 仅允许**空白**或仅由垂直框线/引用符加空白组成的前缀：`^\s*(?:[│┃▎▏▌▐>]\s*)*$`；
     - **明确不把 `-`、`*`、`•` 纳入可忽略续行前缀**，防止 Markdown 列表项误拼。

### 3.3 跨运行时 HTTP 合约与 snake_case `code` 体系（复用既有机制，绝不按状态码猜测）

现有 `TerminalPreviewError`（[paths.ts](../../backend/src/terminal/preview/paths.ts#L7-L15)）已自带可选 `code?: string`，[handlePreviewError](../../backend/src/routes/terminal/preview/index.ts#L141-L158) 也已输出 `code` 且全仓沿用 **snake_case**（如 `terminal_preview_project_context_unavailable`、`terminal_preview_stale_diff`）。本计划严格复用该字段与命名风格：

1. **请求体 `POST /api/terminal/project/:id/preview/resolve-link`**（向后兼容，无新增字段）：
   - `context.precedingLines` 后端 Zod 上限从 `max(4)` 放宽至 `max(8)`。
   - 既有分屏 `panelId` 409 门控保持原逻辑不变（仅补齐 snake_case `code`）。
2. **成功响应 `TerminalFileLinkResponse`**：
   ```ts
   export interface TerminalFileLinkCandidate {
     path: string;
     absolutePath: string;
     base: "project" | "filesystem";
     matchKind?: "direct" | "wrapped" | "project-fallback";
   }
   ```
3. **补齐全部路由与业务分支的 snake_case `code`**（保留原有 `message`，扩展 `TerminalPreviewError` 新增可选 `details?: unknown` 并由 `handlePreviewError` 条件透出）：

   | HTTP | `code`（snake_case）                                   | 触发分支                                          | iOS 固定映射中文文案                                             |
   | ---: | ------------------------------------------------------ | ------------------------------------------------- | ---------------------------------------------------------------- |
   |  409 | `terminal_preview_project_context_unavailable`（既有） | `resolveProjectPreviewContext` 项目上下文不可用   | `当前项目上下文不可用，请先刷新或检查项目配置。`                 |
   |  404 | `terminal_preview_project_not_found`（补齐）           | `resolveProjectPreviewContext` 项目不存在         | `当前项目不存在或已被移除。`                                     |
   |  404 | `terminal_file_link_session_not_in_project`（补齐）    | `resolve-link` 终端不属于该项目                   | `当前终端会话不属于该项目，请刷新后重试。`                       |
   |  409 | `terminal_file_link_panel_context_stale`（补齐）       | `resolve-link` 多分屏相对路径未带 `panelId`       | `终端分屏布局已变化，请重新点击文件。`                           |
   |  404 | `terminal_file_link_panel_not_found`（补齐）           | `resolve-link` 指定分屏不存在                     | `终端分屏已关闭或变化，请重新点击文件。`                         |
   |  403 | `terminal_file_link_outside_project`（新增）           | 相对路径/symlink 逃逸项目根且无有效候选           | `路径超出当前项目范围；项目外文件请使用绝对路径或 ~/ 路径打开。` |
   |  404 | `terminal_file_link_not_found`（新增）                 | 直接路径与项目内回退均无命中                      | `文件不存在，未在当前目录或项目内找到匹配文件。`                 |
   |  404 | `terminal_file_link_fallback_index_timeout`（新增）    | 直接路径无命中，且项目回退索引超过 2000ms 超时    | `项目文件索引构建中，暂未找到该文件，请稍后重试。`               |
   |  400 | `terminal_file_link_invalid_path`（新增）              | 空路径、控制字符、`~otheruser/` 或 `*`/`?` 通配符 | `无法识别此文件路径。`                                           |
   |  415 | `terminal_file_link_unsupported_format`（新增）        | 扩展名不在预览支持白名单                          | `暂不支持通过终端链接预览此文件格式。`                           |

   结构化 `details` 字段：

   ```ts
   export interface TerminalFileLinkErrorDetails {
     requestedPath: string;
     triedPaths: string[]; // 最多 5 条脱敏后的尝试路径
     fallbackTimedOut?: boolean;
   }
   ```

4. **客户端错误映射铁律（绝不按 HTTP 状态码猜原因）**：
   - iOS 在 [PreviewService.swift](../../packages/app-ios/Sources/RunweaveIOS/Services/PreviewService.swift) 的 `resolveTerminalFile(...)` 中传入 `APIClient.authorized(..., decodeError:)` 回调，解码为局部错误类型 `TerminalFileLinkResolutionError(statusCode: Int, code: String?, message: String?, details: TerminalFileLinkErrorDetails?)`，**不改动全局 `APIError`**。
   - Web 与 iOS **严格仅按 `code` 查上表映射本地化文案**；若响应缺少 `code`（如旧版 Backend 或未覆盖错误），**直接展示服务端返回的 `message` 原文**，仅当 `message` 也缺失时回退到 `displayError(error)`，**禁止再用 `case APIError.http(404)` / `case APIError.http(409)` 猜测业务原因**。
   - iOS 失败页统一展示：准确原因 + 客户端实际提取的 `target.path`（含行号）+ 服务端 `triedPaths`（如有，最多 3 条）+「复制路径」按钮；保留 `accessibilityIdentifier("terminal-file-link-error")`。

### 3.4 后端三阶段解析、排序与安全/性能红线（`backend/src/terminal/preview/file-link.ts`）

1. **阶段 1：候选生成与优先级**
   - 优先级 1（`matchKind: "wrapped"`）：跨行向上拼接出的完整路径（Phase 2 扩展为 6 行回溯、`isIgnorableTuiContinuationPrefix`、剥离右边框线与行内中文/全角标点/40 位 hex commit 前缀、带空格绝对/`~/` 路径跨行、`file://` 跨行不断链）；
   - 优先级 2（`matchKind: "direct"`）：原始 `requestedPath` 及其规范化变体（Phase 1：`~/` 用 `os.homedir()` 展开、去 `\_` 转义、去 `a/`/`b/` git diff 前缀）。
2. **阶段 2：直接路径解析与安全红线**
   - `~/` 仅在 `resolveTerminalFileLink` 内展开（严格拒绝 `~user/`），走 `resolvePreviewPath(..., { allowAbsoluteOutsideProject: true })`，落出项目根时 `base: "filesystem"`（只读）；`resolvePreviewPath` 保持对 `~` 默认拒绝。
   - 相对路径（`./`、`../` 与普通相对路径）保持 `allowAbsoluteOutsideProject: false`，经 `realpath` 阻止 symlink 逃逸；若全无候选且触发过越界则返回 **HTTP `403` + `terminal_file_link_outside_project`**。
   - 排序：`wrapped` 有效候选优先于 `direct` 有效候选。
3. **阶段 3：项目内文件名 / 尾段受控回退（仅当阶段 2 无候选且 `projectPath` 有效时触发）**
   - 拒绝触发条件：绝对路径、`~/`、`../`、含 `*`/`?`。
   - **性能保护**：调用 `collectCachedSearchCandidateFiles(projectId, projectPath)` 时配合 **`2000ms` 竞速超时**与耗时日志 `terminal-preview.file-link.fallback-index`；超时返回 **HTTP `404` + `code: "terminal_file_link_fallback_index_timeout"`**（`details.fallbackTimedOut = true`），后台索引建好后下次点击直接命中缓存。
   - **严格段边界匹配**：裸文件名仅匹配 `path.posix.basename(file) === needle`；含 `/` 局部路径仅匹配 `file === needle || file.endsWith("/" + needle)`；不做子串模糊匹配。
   - 排序与二次校验：同 `cwd` 子目录优先 → 路径深度浅优先 → 字典序，最多取 20 条；每条二次走 `resolvePreviewPath(projectPath, file, { allowAbsoluteOutsideProject: false })` + `isSupportedTerminalFileLinkPath` + `stat().isFile()`，标记 `matchKind: "project-fallback"`。
   - **防静默开错文件规则**：Web 与 iOS 收到 `candidates` 时，**仅当 `candidates.length === 1 && candidates[0].matchKind !== "project-fallback"` 时自动打开**；只要候选来自 `project-fallback`（哪怕仅 1 条），一律展示确认列表并提示「未在原路径找到文件，以下为当前项目内按文件名匹配的候选，请确认是否打开」。

---

## 4. 真实 TUI 语料回放、Swift 真源编译与防泄漏度量口径

> 严守 `docs/testing/layers.md`：**不新增单元测试文件（`*.test.*` / `*.spec.*`）**。

### 4.1 双端真源回放架构

1. **Web / TS 真源回放**：
   - Phase 1：`scripts/verify/terminal/verify-file-link-tui.mts` 消费 `corpus.json` 中 `phase === 1` 的样本，直接调用真实 `findTerminalFileReferences`、`parseTerminalFileReference` 与 `resolveTerminalFileLink`（在 `/tmp` 构建真实文件树与隔离 `HOME`）。
   - Phase 2：将 `frontend/src/components/terminal/emulator/file-links.ts` 中“按行窗口计算链接区间、向下跨硬换行补全与构造 `TerminalFileLinkContext`”的逻辑抽为纯函数 `collectTerminalFileLinksInWindow(...)` 放进 **`packages/shared/src/terminal/file-link.ts`**，Web 改为薄适配层，`verify-file-link-tui.mts` 切换为直接调用 `collectTerminalFileLinksInWindow` 跑全量 `phase 1 + 2` 语料。
2. **iOS Swift 真源编译校验（Phase 1 即接入，Phase 2 扩展，绝不拷贝副本）**：
   - Phase 1 即拆出两个零 `SwiftTerm` / 零 `UIKit` 依赖的仓库原文件：
     - `packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalFileLinkSupport.swift`（`isSupportedTerminalFileLinkPath`、`TerminalFileLinkContext`、`TerminalFileCandidate`、`TerminalFileLinkErrorDetails`）
     - `packages/app-ios/Sources/RunweaveIOS/Features/Terminal/TerminalFileReference.swift`（Phase 1 包含 `TerminalFileReference.parse` & `previewableToken`；Phase 2 补充 `isIgnorableTuiContinuationPrefix` 与行窗口提取函数 `extractTerminalFileReference(...)`）
   - `packages/app-ios/scripts/verify-file-link-corpus.swift` 采用 **`@main struct VerifyFileLinkCorpus`**（无顶层语句），通过 **`swiftc -O -parse-as-library`** 直接编译仓库真实源文件（避免多文件编译因非 `main.swift` 报顶层语句错误）：
     ```bash
     swiftc -O -parse-as-library \
       packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalFileLinkSupport.swift \
       packages/app-ios/Sources/RunweaveIOS/Features/Terminal/TerminalFileReference.swift \
       packages/app-ios/scripts/verify-file-link-corpus.swift \
       -o /tmp/runweave-verify-file-link-swift \
       && /tmp/runweave-verify-file-link-swift --phase 1 scripts/verify/terminal/fixtures/file-link-tui/corpus.json
     ```
     （Phase 2 运行时去掉 `--phase 1` 或传 `--phase all`。）
   - 涉及 `SwiftTerm` 单元格宽字符与 OSC 8 的行为不靠 CLI 脚本冒充，交由 iOS 模拟器 `$toolkit:agent-device` 真点取证。
3. **根 `package.json` 快捷入口**（工作目录为 `backend/`，使用 `../scripts/...`）：
   - `"terminal:verify-file-links": "pnpm --filter @runweave/backend exec tsx ../scripts/verify/terminal/verify-file-link-tui.mts"`

### 4.2 语料集与历史回归负例覆盖

`scripts/verify/terminal/fixtures/file-link-tui/corpus.json` 至少包含 **36 条**脱敏真实样本（每条标注 `"phase": 1 | 2`）：

- **Phase 1 样本**：B1（裸文件名单命中/多命中/不存在）、B2a（单行中文前导标点 + 合法中文文件名负例）、B4（`:144-144`、`:89-93`、`:130/157`、`#L259`、`#L130-L158`、`README.md#安装`）、B5a（单行 `~/`）、B8a（`**path**`、`\_`、`a/`/`b/`、`'*.md'`/`'**/AGENTS.md'`）、B9（所有 snake_case `code` + `details`）、安全负例（`../` 403 `terminal_file_link_outside_project`、`~otheruser/` 400、`.env` & `*secret*` 敏感文件过滤）。
- **Phase 2 样本**：B2b（折行前一行中文/全角标点）、B3（Codex `│` 续行、表格竖线、引用 `>`）、B5b（折行 `~/` 与 `~/Library/Application Support/...` 空格路径折行）、B7（硬换行劈断扩展名：点上半截与点下半截）、B8b（跨行反引号、commit hash 冒号、引号折行）、前 6 轮单屏历史负例（`#512`–`#1044`：shell 提示符、Markdown `- item.md` 列表项不误拼接、Windows 盘符路径、中文说明后缀）。

### 4.3 分端、防泄漏的成功度量口径

| 指标                                                          | 定义                                                                                                                                                                                                                            | 验收数据集与最小样本量                                                                                                                        | 通过门槛                                      |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| **固定脱敏语料回归率（TS+Backend）**                          | `corpus.json` 全量正例 + 安全/历史负例                                                                                                                                                                                          | `corpus.json`（≥ 36 条）                                                                                                                      | **100%**（退出码 0）                          |
| **固定脱敏语料同构率（Swift 真源）**                          | `swiftc -parse-as-library` 对同一 `corpus.json` 校验一致率                                                                                                                                                                      | `corpus.json`（≥ 36 条）                                                                                                                      | **100%**（退出码 0）                          |
| **① 独立留出集 · Web/Shared 提取召回率**                      | 剔除磁盘已不存在文件（`deleted_on_disk`）后的真实存在文件引用中，被 `collectTerminalFileLinksInWindow` 正确识别为可点链接且覆盖目标坐标的比例                                                                                   | 新采录 ≥ 5 个未参与设计的真实会话（AGY ≥ 2、Codex ≥ 2，覆盖 40–55 列与 80+ 列），冻结快照并剔除 `deleted_on_disk` 后有效引用总数 **≥ 150 处** | **≥ 95%**                                     |
| **② 独立留出集 · Swift 提取召回率**                           | 同批真实存在文件引用中，由 `verify-file-link-corpus.swift --holdout <dir>/holdout-corpus.json` 调用 `TerminalFileReference.swift` 正确提取的比例                                                                                | 同上（复用同一份 `holdout-corpus.json`，≥ 150 处）                                                                                            | **≥ 95%**                                     |
| **③ 独立留出集 · Backend 解析有效率**                         | 针对项目内与显式外部绝对/`~/` 路径，分别报告精确自动打开率（`direct_pass`）与项目内回退命中真实目标的确认率（`disambiguation_pass`）；回退候选不含真实目标的案例不计入 `disambiguation_pass`，并单独记录 `fallback_miss` 观测数 | 同上（≥ 150 处，剔除 `deleted_on_disk` 与 `external_bare_filename`）                                                                          | `direct_pass + disambiguation_pass` **≥ 95%** |
| **④ 独立留出集 · 静默误开错文件率（`wrong_auto_open_rate`）** | 系统**未经用户确认直接自动打开**（仅涉及 `direct` / `wrapped`）的文件不在 `expectedPaths` 中的比例（`project-fallback` 全部走确认列表，不会静默误开）                                                                           | 独立留出集全部点击样本（含 `deleted_on_disk` 与 `external_bare_filename`）                                                                    | **0%**                                        |

**留出集格式与独立标注规则**（消除自标偏差与脚本格式脱节）：

- **统一数据格式**：`capture-file-link-badcase.mts --export-holdout <dir>` 导出的 `<dir>/holdout-corpus.json` **采用与 `corpus.json` 完全一致的 JSON Schema**（含 `screenLines`、`wrappedRows`、`tap`、`cwdRel` 及标注字段 `labelKind`、`expectedPaths`）。因此 `verify-file-link-tui.mts --holdout <dir>/holdout-corpus.json` 与 `verify-file-link-corpus.swift --holdout <dir>/holdout-corpus.json` 直接消费同一份留出集文件，无需二次转换。
- **独立标注防偏差**：冻结快照落盘后、**在运行修复版代码评测之前**，由**独立只读子 Agent（或人工，而非实现者本人）**仅依据冻结快照上下文与当时仓库/主目录真实文件树完成 `holdout-corpus.json` 标注（不暴露修复逻辑与模型/代码预测结果）：
  1. 屏幕引用对应单个真实存在文件（项目内文件，或显式给出绝对/`~/` 路径的外部文件）→ `labelKind: "exact"`，`expectedPaths: ["..."]`；
  2. 裸文件名在仓内存在多个同名且上下文无目录线索 → `labelKind: "ambiguous_in_project"`，`expectedPaths` 为仓内全部同名合法路径集合，命中列表包含真实目标且走确认流程算 `disambiguation_pass`；
  3. 屏幕仅显示裸文件名（无目录前缀）但真实目标位于项目外（如 `~/.gemini/.../SKILL.md`）→ `labelKind: "external_bare_filename"`：排除出解析有效率分母（允许回退展示项目内同名确认候选并单列 `fallback_miss` 观测），但若系统对其**静默自动打开**了项目内文件则计入 `wrong_auto_open_rate`；
  4. 实际文件在磁盘上已不存在（临时文件、已删日志、对话虚构示例文件名等）→ `labelKind: "deleted_on_disk"`：**统一排除出提取召回率与解析有效率分母**，仅用于校验 `wrong_auto_open_rate = 0%` 与失败诊断页展示。

---

## 5. 三阶段独立交付计划

### Phase 1（独立 PR 1）：shared 规则 + Backend 解析/回退/snake_case 错误 + 双端诊断 UI + TS/Swift 双端语料校验

> 解决 B1（仓内 187 处）、B2a、B4、B5a、B8a、B9（共约 331 处，占全部摸底失败/漏召回 ~56%、占实际可修样本 ~73%），不改复杂跨行热区与 OSC 8，独立交付、独立回滚。

- **新建文件**：
  - `scripts/verify/terminal/fixtures/file-link-tui/corpus.json`（含 `phase: 1` 与 `phase: 2` 标注）
  - `scripts/verify/terminal/verify-file-link-tui.mts`（支持 `--phase 1`、全量与 `--holdout <path>` 模式）
  - `scripts/verify/terminal/capture-file-link-badcase.mts`（支持 `--audit-live` 与 `--export-holdout <dir>`，导出与 `corpus.json` 同构的 `holdout-corpus.json`）
  - `packages/app-ios/Sources/RunweaveIOS/Contracts/TerminalFileLinkSupport.swift`
  - `packages/app-ios/Sources/RunweaveIOS/Features/Terminal/TerminalFileReference.swift`（Phase 1 先迁移 `TerminalFileReference` 与解析逻辑）
  - `packages/app-ios/scripts/verify-file-link-corpus.swift`（`@main struct`，支持 `--phase 1`、全量与 `--holdout <path>` 模式）
- **修改文件**：
  - `package.json`：新增 `"terminal:verify-file-links": "pnpm --filter @runweave/backend exec tsx ../scripts/verify/terminal/verify-file-link-tui.mts"`
  - `packages/shared/src/terminal/file-link.ts`：单行前导中文/标点与 `**`/`__` 清洗、拒绝 `*`/`?` glob、支持 `~/`、扩展行号/行范围/`#L`/`#anchor` 与 URI scheme 同步豁免、新增 `TerminalFileLinkCandidate.matchKind` 与 `TerminalFileLinkErrorCode`（snake_case）/`TerminalFileLinkErrorDetails`
  - `backend/src/terminal/preview/paths.ts`：`TerminalPreviewError` 新增可选 `details?: unknown`
  - `backend/src/routes/terminal/preview/index.ts`：补齐 `resolveProjectPreviewContext` 与 `resolve-link` 既有 404/409 分支的 snake_case `code`；`precedingLines` 放宽至 `max(8)`；传入 `projectId: project.id`；`handlePreviewError` 条件透出 `details`
  - `backend/src/terminal/preview/file-link.ts`：阶段 1–3 解析（`~/` 仅本链路展开、`\_`/`a/`/`b/` 候选、403 `terminal_file_link_outside_project` 与 404 `terminal_file_link_not_found`/`terminal_file_link_fallback_index_timeout` 分离、带 2000ms 超时与耗时日志的项目内严格段边界回退、结构化 `details`）
  - `frontend/src/services/terminal/preview.ts` & `frontend/src/components/terminal/preview/panel/file-link.tsx`：透传结构化错误 `code`/`details`、仅按 `code` 映射文案（无 `code` 显示服务端 `message`）、`project-fallback` 哪怕单候选也进确认列表、失败弹窗展示提取路径与 `triedPaths`
  - `packages/app-ios/Sources/RunweaveIOS/Contracts/Preview.swift`（移除已迁入 `TerminalFileLinkSupport.swift` 的重复定义，避免冲突）
  - `packages/app-ios/Sources/RunweaveIOS/Services/PreviewService.swift`：经 `authorized(..., decodeError:)` 解码 `TerminalFileLinkResolutionError`（不改全局 `APIError`）
  - `packages/app-ios/Sources/RunweaveIOS/Features/Terminal/TerminalFileLink.swift`（调用拆出的 `TerminalFileReference.swift`）
  - `packages/app-ios/Sources/RunweaveIOS/Features/Preview/TerminalFilePreview.swift`：`project-fallback` 单候选也进确认列表；严格仅按 `code` 映射中文文案，无 `code` 直接展示服务端 `message`（绝不按状态码猜原因）；展示提取路径、`triedPaths` 与复制按钮
- **Phase 1 验证命令与验收**：
  - `pnpm --filter @runweave/shared typecheck && pnpm --filter @runweave/backend typecheck && pnpm --filter @runweave/backend lint && pnpm --filter @runweave/frontend typecheck && pnpm --filter @runweave/frontend lint && pnpm architecture:check`
  - `pnpm terminal:verify-file-links --phase 1`（退出码 0）
  - 运行第 4.1 节 `swiftc -O -parse-as-library` 命令执行 `verify-file-link-corpus.swift --phase 1`（退出码 0）
  - `pnpm ios:doctor && pnpm ios:build -- --simulator <UDID>`
  - 对照测试计划 `TUI-LINK-001`（Phase 1 子集）、`TUI-LINK-002`（Phase 1 子集）、`TUI-LINK-003`、`TUI-LINK-006`、`TUI-LINK-008` 完成验证。

### Phase 2（独立 PR 2）：行窗口抽离 + 跨行恢复（B2b/B3/B5b/B7/B8b）+ 独立留出集验收

> 解决约 21% 跨行类坏样本，统一跨行归属并让回放脚本真实覆盖 Web 与 Swift 行窗口逻辑。

- **修改文件**：
  - `packages/shared/src/terminal/file-link.ts`：新增 `isIgnorableTuiContinuationPrefix`（仅垂直框线/引用符，不含 `-`/`*`/`•`）与 `collectTerminalFileLinksInWindow`（向下跨硬换行劈断扩展名、跨行反引号、6 行 `precedingLines` 采集）
  - `frontend/src/components/terminal/emulator/file-links.ts`：改为薄适配层，从 xterm 读取行窗口并委托 `collectTerminalFileLinksInWindow`
  - `backend/src/terminal/preview/file-link.ts`：升级 `fileLinkPaths`（6 行回溯、`isIgnorableTuiContinuationPrefix`、剥离行尾右边框与行内中文/全角标点/40 位 hex commit 前缀、带空格绝对/`~/` 路径跨行、`file://` 跨行不断链）
  - `packages/app-ios/Sources/RunweaveIOS/Features/Terminal/TerminalFileReference.swift` & `TerminalFileLink.swift`：在零 `SwiftTerm` 依赖文件中实现同构 `extractTerminalFileReference(...)`，`TerminalFileLink.swift` 仅负责 `SwiftTerm` 单元格采集并委托调用
  - `scripts/verify/terminal/verify-file-link-tui.mts` & `packages/app-ios/scripts/verify-file-link-corpus.swift`：启用全量 Phase 1+2 语料（驱动 `collectTerminalFileLinksInWindow` 与 `extractTerminalFileReference`）
  - `docs/architecture/terminal-code-preview.md`：同步更新终端文件链接契约说明
- **Phase 2 验证命令与验收**：
  - `pnpm terminal:verify-file-links`（全量 36+ 条退出码 0）
  - `swiftc -O -parse-as-library ... && /tmp/runweave-verify-file-link-swift --phase all ...`（退出码 0）
  - `pnpm docs:check && pnpm architecture:check && pnpm ios:build -- --simulator <UDID>`
  - 使用 `capture-file-link-badcase.mts --export-holdout <dir>` 新采录 ≥ 5 个独立留出真实 AGY/Codex 会话（剔除 `deleted_on_disk` 后有效引用 ≥ 150 处），由**独立只读子 Agent（或人工）在运行修复版评测前**完成 `holdout-corpus.json` 标注，随后分别运行 `verify-file-link-tui.mts --holdout` 与 `verify-file-link-corpus.swift --holdout` 输出分端达标报告；
  - 按 [terminal-file-link-tui.testplan.yaml](../testing/terminal/terminal-file-link-tui.testplan.yaml) 执行 `TUI-LINK-001`–`TUI-LINK-008` 真实 TUI 活体验收（Web 用 `$toolkit:playwright-cli`，iOS 窄屏用 `$toolkit:agent-device`）。

### Phase 3（独立调研与可选 PR 3）：B6 OSC 8 首字符断链根因定位与处理

> 先取证、再决策，不盲上启发式。

- **步骤 1（原始字节流取证，必做）**：
  - 在真实 Runweave tmux 会话启动 AGY CLI 前挂接 `tmux pipe-pane -o 'cat > /tmp/agy-osc8-raw.bin'`，让 AGY 输出含长路径与 `#Lstart-Lend` 的 Markdown 文件链接并检视原始 PTY 字节流：
    - **分支 A（AGY 输出流里 OSC 8 在首字符后即关闭，或被上游 Ink/wrap 切断）**：若确需在 Runweave 兜底，仅在 **iOS** `TerminalFileLink.swift` 的 `TerminalFileTap.capture` 内实现严格受限的同视觉样式（连续 `.underline` + 同 `fg`、同 pane、最多回溯 4 行、仅限 `file://` 本地 URL、绝不延续 `http(s)://`）首字符 OSC 8 延续，并在 `SwiftTermSurface.swift` 避免落入 `.incompleteLink`；同时在架构文档中明确 **Web 端行为**：xterm.js 公开 `IBufferCell` API 不暴露任意单元格的 OSC 8 URI，Web 端非首字符点击走 Phase 1/2 纯文本链路（含 `~/` 展开与项目内受控回退），对显示文本与外部目标路径无关的短别名不宣称 Web 支持视觉延续。
    - **分支 B（原始 PTY 字节流 OSC 8 完整，仅在 tmux 重绘或 SwiftTerm 解析阶段丢失）**：优先修 Runweave tmux 配置或 SwiftTerm 单元格延续根因，不上视觉启发式补丁。
- **Phase 3 验证方式**：
  - 留存 `pipe-pane` 原始字节流片段证据；若落地修复或 iOS 兜底，在 40–50 列窄屏 iOS 模拟器执行 `TUI-LINK-009` 验证 `file://` 非首字符打开与 `https://` 下划线隔离。

---

## 6. 验收标准总览

| 阶段    | 核心门禁                                                                                                                                                                                                                                                                               | 失败判断                                                                                                         |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Phase 1 | `pnpm terminal:verify-file-links --phase 1` 退出码 0；`swiftc -parse-as-library` 跑 `verify-file-link-corpus.swift --phase 1` 退出码 0；全仓 `typecheck`/`lint`/`architecture:check`/`ios:build` 通过；`TUI-LINK-003`/`006`/`008` 通过                                                 | 任一安全负例被放行、回退单命中静默跳过确认、客户端按 HTTP 状态码猜测无 `code` 错误原因、或 Phase 1 缺 Swift 校验 |
| Phase 2 | `pnpm terminal:verify-file-links` 与 `swiftc` 全量退出码均为 0；独立留出真实 AGY/Codex 快照（≥ 5 会话、≥ 150 有效引用）分端达标（Web/Swift 提取各 ≥ 95%、`direct_pass + disambiguation_pass ≥ 95%`、`wrong_auto_open_rate = 0%`）；`TUI-LINK-001`–`008` 全通过；`pnpm docs:check` 通过 | Web 跨行未被回放脚本覆盖、Swift 校验拷贝业务代码、复用摸底 16 个 pane 验收、或仍用 bash `echo` 冒充真实 TUI      |
| Phase 3 | 提交 `tmux pipe-pane` 原始字节流根因证据；按分支决策完成修复或记录边界；若落地修复则 `TUI-LINK-009` 通过且不误伤 `https://`                                                                                                                                                            | 未抓原始字节流直接上启发式、或未说明 Web 端真实行为                                                              |

---

## 7. 高风险点与回滚策略

1. **错误码混用导致反向误导风险**：通过全面补齐 snake_case `code` + 客户端严格仅按 `code` 映射（无 `code` 显示服务端 `message`，绝不按 HTTP 404/409 猜测）彻底规避。
2. **项目内回退误开错文件风险**：`project-fallback` 哪怕仅 1 条命中也强制确认提示、严格段边界匹配、复用 `collectCachedSearchCandidateFiles` 排除敏感文件与 `.gitignore`。
3. **首次回退全仓索引延迟风险**：`2000ms` 竞速超时 + 独立 `terminal_file_link_fallback_index_timeout` 提示「索引构建中，请稍后重试」，后台建完缓存后后续毫秒级命中。
4. **续行前缀放宽导致历史回归风险**：仅放开垂直框线/引用符（`│┃▎▏▌▐>`），不放开 `-`/`*`/`•`，并在 `corpus.json` 固化 `#512`–`#1044` 历史负例。
5. **分阶段独立回滚**：3 个阶段各自独立 PR，不涉及数据库 schema 变更，协议修改全部向后兼容，任一阶段均可单独无损回滚。
