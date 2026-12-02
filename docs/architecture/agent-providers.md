# 统一本地 CLI Agent Provider 架构

Runweave 复⽤本机已安装并登录的 Agent CLI（`codex`、`agy`、`traex`、`claude`、`pi` 及后续新增 CLI），不托管或转发上游模型厂商 API Key，所有凭据与配置归属各原生 CLI。

## 核心模型：1 套规范身份 + 1 个注册表 + 正交能力分面

- **跨运行时规范身份与静态元数据**：[`packages/shared/src/agent-providers/index.ts`](../../packages/shared/src/agent-providers/index.ts)（子路径导出 `@runweave/shared/agent-providers`）
  - `CANONICAL_AGENT_PROVIDERS` 定义唯一规范 ID；`normalizeAgentProviderId()` 集中处理历史别名（`trae` / `traecli` → `traex`）；`toLegacyTraeProviderId()` 仅供兼容旧 API/SQLite 键名使用。
  - `AGENT_PROVIDER_MANIFESTS` 声明默认命令、别名、配置域（`agents.<id>`）、Profile/Code Review/终端启动资格、`integrationVerified` 安全门禁（`claude` 保持 `false`，强制保留 `integration_unverified`），以及终端快捷键、一步/两步选模型模式、回退思考强度、`resume`/初始 prompt 参数语法与 iOS 滚动系数。
  - 模型目录合同 [`packages/shared/src/agent-model-catalog.ts`](../../packages/shared/src/agent-model-catalog.ts) 为模型标注 `effortBinding`（`"flag" | "baked_in_model_id" | "none"`），统一目录、Agent Profile 与终端实时 `/model` 切换的 effort 语义。
  - 配置元数据 [`packages/shared/src/configuration/types.ts`](../../packages/shared/src/configuration/types.ts) 将 `modelSelection.provider` 泛化为 `AgentProviderId | { fromField: string }`，并补齐 `agents.pi.binary` 配置字段。

- **Backend 统一注册表与 5 大能力分面**：[`backend/src/agent-providers/`](../../backend/src/agent-providers/index.ts)
  - `AgentProviderRegistry`（[`registry.ts`](../../backend/src/agent-providers/registry.ts)）在 [`runtime-services.ts`](../../backend/src/bootstrap/runtime-services.ts) 装配并登记到 `ResourceScope` 幂等清理，提供单飞 30s 健康探测缓存与配置变更失效。
  - **`CliRuntimeFacet`（必选）**：二进制解析（含 Windows `@openai/codex` 原生 `.exe` 解析）、白名单环境变量隔离（[`probe-runner.ts`](../../backend/src/agent-providers/probe-runner.ts)）、只读版本/登录态探测及可选 Toolchain 检查。
  - **`ModelCatalogFacet`（可选）**：模型列表探测、通用认证缓存分区键（`getCachePartitionKey`）与扩展元数据投影，由 [`AgentModelCatalogService`](../../backend/src/agent-model-catalog/service.ts) 与动态 [`AgentModelCatalogStore`](../../backend/src/agent-model-catalog/store.ts) 消费。
  - **`HeadlessExecutionFacet`（可选）**：由 [`HeadlessExecutionService`](../../backend/src/agent-providers/headless/service.ts)、[`HeadlessProviderSelector`](../../backend/src/agent-providers/headless/selector.ts) 与通用 [`watchdog-entry.ts`](../../backend/src/agent-providers/headless/watchdog-entry.ts) 统一承载 `evolution`、`experience`、`daily-overview`、`task-supervision`、`scheduled-tasks` 无头适配器与 `screen-recording-analysis`。事件归一化显式区分 `tool_call` 与 `structured_submit`，避免 `agy` 内置 `submit_output` 触发无工具守卫误报。终端托管编排策略保留在 `scheduled-tasks` 层，不塞入基础 Provider 接口。
  - **`ControlRpcFacet`（可选）**：共享 [`JsonRpcStdioTransport`](../../backend/src/agent-providers/rpc/json-rpc-stdio.ts)，严格隔离 `getSingletonClient()`（`voice`/元数据回读）与独立只读沙箱进程（`side-chat`、`code-review` `hooks/list`）。
  - **`TerminalAgentFacet`（可选）**：收口终端命令别名表、模型参数构造、恢复目标校验与实时设置分派。

- **App-Server 与 Agent History 注册表**：
  - [`app-server/src/providers/`](../../app-server/src/providers/registry.ts) 建立 `AppServerProviderRegistry`，统一会话读取、线程摘要/详情（显式注册 `agy` 读取器）、预览、状态对账与额度接口（新增 `GET /providers/:provider/quota`，保留 `/codex/quota` 与 `/agy/quota` 兼容别名）。
  - [`packages/agent-history-node/src/parser.ts`](../../packages/agent-history-node/src/parser.ts) 以 `Map<AgentProviderId, NativeHistoryRowParser>` 注册表分发原生行解析，保留 16 MB 行限与 SHA-256 校验语义。

- **多端数据驱动快照与向后兼容**：
  - Backend 提供只读 `GET /api/agent-providers`（[`backend/src/routes/agent-providers.ts`](../../backend/src/routes/agent-providers.ts)），同时保留 `/api/agent-capabilities`、`/api/agent-model-catalogs`、`/api/agent-model-catalogs/cli-health`、`/api/agent-profiles` 兼容输出（含 `trae` 兼容键名）。
  - Web（[`frontend/src/services/agent-providers.ts`](../../frontend/src/services/agent-providers.ts)）与原生 iOS（[`AgentProviders.swift`](../../packages/app-ios/Sources/RunweaveIOS/Contracts/AgentProviders.swift)）从快照读取 Manifest 与能力驱动界面与交互；连接旧 Backend 返回 404 时静默回退内置静态 Manifest。

## 新增本地 CLI Provider 最小接入清单

1. 在 `packages/shared/src/agent-providers/index.ts` 注册规范 ID 与 `AgentProviderManifest`，在 `packages/shared/src/configuration/` 注册 `agents.<id>.binary` 并运行 `pnpm configuration:docs`。
2. 在 `backend/src/agent-providers/providers/<id>/cli-runtime.ts` 实现必选 `CliRuntimeFacet`。
3. 按实际能力可选实现 `catalog.ts`、`headless.ts`、`control-rpc.ts`、`terminal.ts`，并在 `backend/src/agent-providers/index.ts` 加入默认列表。
4. 如支持历史会话阅读或搜索，在 `app-server/src/providers/<id>.ts` 与 `packages/agent-history-node/src/parser.ts` 注册适配器。
5. 运行 `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check`、`pnpm configuration:check`、`pnpm docs:check` 及对应运行时验证脚本。
