# Runweave 统一本地 CLI Agent Provider 架构设计与分期实施计划

使用场景与成功表现：开发者在 Runweave 中继续复用本机各 Agent CLI（`codex`、`agy`、`traex`、`claude`、`pi` 及后续新增 CLI）的原生登录态、无需申请或托管 Open API Key；当需要接入新本地 CLI 或为已有 CLI 补齐模型目录、后台无头推理、终端交互、会话读取能力时，只需在统一 Provider 注册表中新增/扩展一个 Provider 模块（附声明式 Manifest 与按需实现的分面），即可自动打通探测、目录、Profile、后台任务、经验/日报/监督推理以及 Web/iOS 数据驱动界面，不再跨 20+ 枚举和 8+ 子系统复制粘贴适配代码。

---

## 1. 背景、核心约束与非目标

### 1.1 硬约束（架构前提）

1. **复用本机 CLI 登录态，不引入直连 Open API 网关**：
   - Runweave 不托管、不读取、不转发任何上游模型厂商的 API Key 或 OAuth token 文件内容；所有模型调用继续经由本机已安装并登录的 Agent CLI 完成。
   - 凭据与配置所有权严格归属各原生 CLI（例如 `claude` 仅转发 `CLAUDE_CONFIG_DIR`、`agy` 仅通过环境变量切换 `keychain` / `ssh-token`、`codex`/`traex` 复用 `CODEX_HOME`/`TRAE_HOME`）。
2. **禁止“上帝接口（God Provider）”**：
   - 业界统一 Provider（如 `pi-ai`、OpenCode、Zed ACP）的可扩展性来自**核心标识稳定 + 能力分面按需实现**，而不是要求所有 CLI 强行实现相同方法。
   - Runweave 的本地 CLI 能力天然不对称（例如 `codex` 有 `app-server` JSON-RPC 与 `fork`，`pi` 有编辑器 IPC，`claude` 当前处于 `integration_unverified` 门禁，`agy` 的模型 ID 与思考强度强绑定）。因此采用 **1 套规范身份 + 1 个注册表 + 6 个正交能力分面（Facet）**。
3. **向后兼容与零数据破坏**：
   - 保留现有 HTTP/WS 路由与持久化格式（`scheduled-tasks` SQLite、`evolution` SQLite、`app-server` append-only event log、`agent-model-catalog` JSON store、`configuration` 全局设置）的平滑读取兼容。
   - 兼容新老客户端混连（旧 iOS / Web 连接新 Backend，或新前端连接旧 Backend）。
4. **全仓机械边界约束**：
   - 遵循 `pnpm architecture:check`：单文件 < 600 物理行、单函数 < 200 行、零运行时/类型循环依赖、禁止 root `@runweave/shared` 导入（必须使用明确子路径）。
   - 不新增单元测试文件（遵循全仓规则，以 `scripts/verify/`、类型/架构门禁和既有 `docs/testing/**/*.testplan.yaml` 作为验证依据）。

### 1.2 当前核心痛点（现状核实）

| 痛点维度                       | 当前代码事实                                                                                                                                                                                                                                                                                                 | 扩展新 CLI 时的代价                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| **身份与命名分裂**             | 存在 20+ 独立联合类型；Trae 在 `agent-model-catalog`/`configuration`/`terminal` 叫 `"traex"`，在 `agent-capabilities`/`scheduled-tasks`/`evolution`/`daily-record` 叫 `"trae"`，在 `TerminalAgentKind` 里三者并存（`"trae" \| "traex" \| "traecli"`）；`agents.pi` 未注册配置域却在 `cli-health.ts` 中被读取 | 每加一个 CLI 要改十几处联合类型和别名转换，极易遗漏                                   |
| **重复探测与缓存割裂**         | 二进制解析、版本与登录态探测分散在 `agent-model-catalog`、`agent-capabilities`、`scheduled-tasks/providers/capabilities`、`evolution/providers/availability`、`experience/provider-binding`、`screen-recording-analysis` 6 处                                                                                | 同一台机器对同一 CLI 反复拉起多轮 `--version`/`login status`，错误码和缓存 TTL 不一致 |
| **无头推理多头实现**           | `codex exec` 重复写 3 份、`agy -p` 重复写 2 份；`evolution/providers` 被 `experience`/`daily-overview`/`task-supervision` 当作事实公共执行器，但 `scheduled-tasks` 和 `screen-recording-analysis` 各写一套；`--model`/effort 拼接散落 4 处                                                                   | 修复一个 CLI 参数/信封解析 bug 要改多处；新 CLI 无法一次接入全部后台推理场景          |
| **模型与 Effort 语义冲突**     | `agent-model-catalog/agy.ts` 给每个 `agy` 模型附加全量 5 档 effort，而 `terminal-agent-settings.ts` 切模型时又按模型 ID 后缀裁成单档；`agent-model-catalog/service.ts` 中有 5 处 `if (provider === "agy")`；`ConfigurationField.modelSelection.provider` 写死 `"codex"`                                      | 后台配置、Profile 校验、终端 `/model` 实时切换三处语义打架                            |
| **长连接 RPC 重复封装**        | `codex app-server` JSON-RPC stdio 客户端在 `voice/codex-app-server-client.ts`、`side-chat/provider.ts`、`terminal/code-review/hooks.ts` 重复实现 3 份                                                                                                                                                        | 传输层超时、关闭、错误诊断逻辑重复                                                    |
| **终端/App-Server/多端硬编码** | 终端启动、恢复、Hook 处理、实时切模型、App-Server 读取器（`thread-readers.ts` 还漏了 `agy` 分支导致落入 `codex` fallback）、`agent-history-node` 以及 Web/iOS 的 Provider 列表、快捷键、一步/两步选模型均硬编码 provider 名称                                                                                | 加一个新 CLI 必须同步改 Backend、App-Server、Web、iOS 四端发版                        |

### 1.3 非目标（明确不做）

- **不引入直连 HTTP LLM API / API Key 代理层**（如 OpenAI/Anthropic SDK、LiteLLM、自建模型路由）；语音转写继续保留既有 `voice/transcription.ts` 边界，不纳入本计划重构范围。
- **不解除 `claude` 的 `integration_unverified` 安全门禁**：统一注册表只统一接入框架，不自动将未完成真实交互验收的 `claude` 能力标为 `available`。
- **不把终端托管编排逻辑塞进基础 Provider 接口**：`QuickInputTerminalScheduledTaskProvider`、`CodexTerminalScheduledTaskProvider`（含 tmux 跨重启租约与旁路分类器）属于上层编排策略，复用 Provider 的 `terminal` 与 `headless` 分面即可。
- **不重写原生 iOS Swift 包的网络层或强制旧版 iOS 立即升级**：所有新增字段保持可选，旧 API 路由与响应字段保持向后兼容。

---

## 2. 目标架构总览

### 2.1 总体分层架构

```mermaid
flowchart TD
  subgraph Shared["packages/shared/src/agent-providers/（跨运行时纯 TS 合同）"]
    ID["Canonical ProviderId + 别名规范化"]
    Manifest["静态 AgentProviderManifest（交互元数据/默认命令/配置域）"]
    DTO["统一目录/能力/无头/Hook 协议类型"]
  end

  subgraph BackendCore["backend/src/agent-providers/（Backend 统一注册表与执行核心）"]
    Registry["AgentProviderRegistry（单一注册表 + 单飞探测缓存）"]
    F1["Facet 1: CliRuntimeFacet（必选：二进制/环境隔离/版本与登录态探测）"]
    F2["Facet 2: ModelCatalogFacet（可选：模型列表/Effort语义/认证缓存键）"]
    F3["Facet 3: HeadlessExecutionFacet（可选：统一无头执行/结构化输出/事件归一化）"]
    F4["Facet 4: ControlRpcFacet（可选：共享 JSON-RPC stdio 传输/沙箱隔离）"]
    F5["Facet 5: TerminalAgentFacet（可选：启动/恢复/Hook/实时切模型/Fork）"]
    Registry --> F1
    Registry --> F2
    Registry --> F3
    Registry --> F4
    Registry --> F5
  end

  subgraph Consumers["Backend 业务消费方（零 provider switch）"]
    C1["ModelCatalog / Capabilities / Profiles / Toolchain"]
    C2["Evolution / Experience / DailyOverview / TaskSupervision"]
    C3["ScheduledTasks / ScreenRecordingAnalysis"]
    C4["Terminal Runtime / SideChat / CodeReview"]
  end

  subgraph External["其他运行时"]
    AppServer["app-server/src/providers/（会话/预览/对账/额度注册表）"]
    History["packages/agent-history-node/（行解析注册表）"]
    Clients["Frontend & iOS（消费 GET /api/agent-providers 数据驱动）"]
  end

  Shared --> BackendCore
  Shared --> External
  BackendCore --> Consumers
  Consumers --> Clients
```

### 2.2 现有 5 个 CLI 的能力分面矩阵（设计基线）

每个 Provider **必须**实现 `CliRuntimeFacet`，其余 5 个分面按自身真实能力声明与实现；未实现的分面统一返回 `capability_unsupported`（或保留 `integration_unverified` 门禁）：

| Provider ID（规范） | 历史/命令别名     | `cliRuntime`                                                        | `modelCatalog`                                          | `headless`                                          | `controlRpc`                                | `terminal`                                    | `appServer` / `history`                   |
| ------------------- | ----------------- | ------------------------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------- | --------------------------------------------- | ----------------------------------------- |
| `codex`             | —                 | 必选（含 Windows `.exe` 解析）                                      | `codex debug models`（`flag` effort）                   | `codex exec`（支持 MCP/图片/resume/schema）         | `codex app-server`（单例 + 沙箱 side-chat） | 全功能（启动/恢复/Hook/实时切模型/Fork/问答） | Rollout + 监督/分析证据 + History + Quota |
| `agy`               | —                 | 必选（含 `authMode` keychain/ssh-token）                            | `agy models`（`baked_in_model_id` / `flag` 明确区分）   | `agy -p`（支持 stream-json/resume/schema/信封解包） | 无                                          | 启动/恢复/Hook/实时切模型/问答                | Transcript + History + Quota              |
| `traex`             | `trae`, `traecli` | 必选                                                                | `traex models --json` + `debug models`（`flag` effort） | `traex exec`（支持 MCP/schema，不支持 effort）      | `traex app-server`（单例模型回读）          | 启动/恢复/Hook/实时切模型（含 MAX 上下文）    | Rollout（含 `history_mutation`）          |
| `claude`            | —                 | 必选（含 `auth status --json`，保留 `integration_unverified` 门禁） | 暂空（预留扩展点）                                      | 暂空（未来可接 `claude -p --json-schema`）          | 无                                          | 启动/恢复/Hook/权限通知（受门禁控制）         | Transcript + History                      |
| `pi`                | —                 | 必选（补齐 `agents.pi` 配置域）                                     | 暂空（预留扩展点）                                      | 暂空                                                | 无                                          | 启动/恢复/Hook/`replacePiEditor` IPC          | Branching Session + History               |

---

## 3. 核心数据结构与接口契约

### 3.1 跨运行时基础合同（新建 `packages/shared/src/agent-providers/`）

在 `packages/shared/package.json#exports` 新增子路径 `"./agent-providers": "./src/agent-providers/index.ts"`，保持纯 TypeScript、零 Node/DOM 依赖：

```ts
// packages/shared/src/agent-providers/identity.ts
export const CANONICAL_AGENT_PROVIDERS = [
  "codex",
  "agy",
  "traex",
  "claude",
  "pi",
] as const;

export type AgentProviderId = (typeof CANONICAL_AGENT_PROVIDERS)[number];

/** 历史协议、数据库与进程名兼容别名，禁止再在各子系统散写映射 */
export const AGENT_PROVIDER_LEGACY_ALIASES: Readonly<
  Record<string, AgentProviderId>
> = {
  trae: "traex",
  traecli: "traex",
};

export function normalizeAgentProviderId(
  raw: string | null | undefined,
): AgentProviderId | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if ((CANONICAL_AGENT_PROVIDERS as readonly string[]).includes(trimmed)) {
    return trimmed as AgentProviderId;
  }
  return AGENT_PROVIDER_LEGACY_ALIASES[trimmed] ?? null;
}

/** 仅用于向后兼容仍要求 "trae" 键名的旧版 API / SQLite 写入 */
export function toLegacyTraeProviderId(
  id: AgentProviderId,
): "codex" | "agy" | "trae" | "claude" | "pi" {
  return id === "traex" ? "trae" : id;
}
```

```ts
// packages/shared/src/agent-providers/manifest.ts
export type AgentQueueSubmitKey = "tab" | "alt_enter" | "alt_m";
export type AgentLiveModelSelectionMode =
  | "two_step_model_effort"
  | "single_step_variant"
  | "unsupported";
export type AgentEffortBinding = "flag" | "baked_in_model_id" | "none";

export interface AgentProviderTerminalInteraction {
  /** 终端排队提交快捷键，供 Web floating-composer 与 iOS AppSession+Input 数据驱动 */
  queueSubmitKey: AgentQueueSubmitKey | null;
  /** 终端实时切模型交互流，消除 iOS provider == "agy" 硬编码 */
  liveModelSelectionMode: AgentLiveModelSelectionMode;
  /** 无目录缓存时的回退思考强度选项，消除前端两处重复 FALLBACK_EFFORTS */
  fallbackEfforts: readonly string[];
  /** CLI 恢复参数语法 */
  resumeArg:
    | { kind: "subcommand"; value: "resume" }
    | { kind: "flag"; value: "--resume" | "--session" };
  /** 初始 prompt 传参方式 */
  initialPromptArg: { kind: "positional" } | { kind: "flag"; value: "-i" };
  /** 终端内特殊滚动系数（如 claude: 0.75），缺省 1.0 */
  iosScrollSensitivity?: number;
}

export interface AgentProviderManifest {
  id: AgentProviderId;
  aliases: readonly string[];
  displayName: string;
  cliLabel: string;
  defaultBinary: string;
  configDomain: `agents.${AgentProviderId}`;
  docsUrl: string | null;
  knownNpmPackages: readonly string[];
  /** 是否允许作为 Agent Profile 预设的目标 Provider */
  profileEligible: boolean;
  /** 是否支持独立代码 Review 角色 */
  codeReviewEligible: boolean;
  /** 是否允许出现在工作区新建终端 / 上下文交接的目标列表 */
  terminalLaunchEligible: boolean;
  /** 是否已通过集成验证（claude 为 false，强制保持 integration_unverified 门禁） */
  integrationVerified: boolean;
  terminalInteraction: AgentProviderTerminalInteraction;
}
```

### 3.2 统一模型目录合同增量（消除 `agy` 语义冲突）

在 [agent-model-catalog.ts](../../packages/shared/src/agent-model-catalog.ts) 中保持全向后兼容的增量演进：

- `AgentModelProvider` 改为从 `AgentProviderId` 派生（不再硬编码 `"codex" | "traex" | "agy"`）；`AgentModelCatalogsResponse.catalogs` 类型放宽为 `Partial<Record<AgentProviderId, AgentProviderCatalog>>`（运行期仍默认填充已声明 `modelCatalog` 分面的全部 Provider，旧客户端读 `catalogs.codex` / `catalogs.traex` / `catalogs.agy` 不受影响）。
- `AgentCatalogModel` 增加可选字段：
  - `effortBinding?: AgentEffortBinding`：
    - `codex` / `traex`：`effortBinding: "flag"`（模型 ID 与 `--effort` / `model_reasoning_effort` 正交）；
    - `agy`：若模型 ID 自带后缀（如 `gemini-4-carbon-low`），则 `effortBinding: "baked_in_model_id"`、`defaultReasoningEffort: "low"`、`reasoningEfforts: ["low"]`；若为无后缀基模型，则 `effortBinding: "flag"`、`reasoningEfforts: ["low", "medium", "high", "xhigh", "max"]`。
  - 由此，**Profile 校验、后台无头执行、终端 `/model` 实时切换**三处对 `agy` 的 effort 语义彻底统一，不再出现目录返回 5 档、实时切换又裁成 1 档的割裂。
- `AgentProviderCatalog` 新增通用可选字段 `providerMeta?: Record<string, string | null>`；保留现有 `authMode?` / `effectiveAuthSource?` 向后兼容映射，但 `AgentModelCatalogService` 内部不再写死 `if (provider === "agy")`。
- `ConfigurationField.modelSelection.provider`（[types.ts](../../packages/shared/src/configuration/types.ts#L49)）从字面量 `"codex"` 扩展为 `AgentProviderId | { fromField: string }`，使设置页级联选择器原生支持 `agy`、`traex` 及动态绑定某配置项指定的 Provider。

### 3.3 统一对外只读快照 API（`GET /api/agent-providers`）

为让 Web、iOS、CLI 真正数据驱动，Backend 新增只读接口 `GET /api/agent-providers`（沿用现有认证边界）：

```ts
// packages/shared/src/agent-providers/snapshot.ts
export interface AgentProviderSnapshot {
  manifest: AgentProviderManifest;
  availability: AgentCapabilityState;
  version: string | null;
  binaryPath: string | null;
  capabilities: Record<AgentCapabilityName, AgentCapabilityState>;
  features: {
    hasModelCatalog: boolean;
    hasHeadless: boolean;
    hasControlRpc: boolean;
    hasQuota: boolean;
    supportsImages: boolean;
    supportsMcp: boolean;
    supportsHeadlessResume: boolean;
  };
  catalogSummary: {
    source: "fresh" | "cache" | "none" | null;
    modelCount: number | null;
    refreshedAt: string | null;
  };
}

export interface AgentProvidersResponse {
  schemaVersion: 1;
  checkedAt: string;
  providers: AgentProviderSnapshot[];
}
```

> 兼容承诺：现有 `/api/agent-capabilities`、`/api/agent-model-catalogs`、`/api/agent-model-catalogs/cli-health`、`/api/agent-profiles` 全部保留且返回格式不变，但内部实现统一从 `AgentProviderRegistry` 投影输出。

### 3.4 Backend 注册表与 5 个分面接口（新建 `backend/src/agent-providers/`）

```ts
// backend/src/agent-providers/types.ts
export interface CliLaunchSpec {
  binary: string;
  resolvedPath: string | null;
  /** 仅包含通过白名单过滤后的安全环境变量 */
  env: NodeJS.ProcessEnv;
  /** 如 codex 的 -c check_for_update_on_startup=false 等固定前置参数 */
  baseArgs: string[];
  configDirectory?: string | null;
}

export interface CliRuntimeFacet {
  resolveLaunchSpec(
    env: NodeJS.ProcessEnv,
    options?: {
      mode: "probe" | "headless" | "interactive" | "rpc";
      mcpBearerToken?: string;
    },
  ): Promise<CliLaunchSpec>;
  /** 仅返回数值版本、路径与登录态布尔/原因，严禁返回凭据内容或账号原文 */
  probeHealth(ctx: CliProbeContext): Promise<CliHealthProbeResult>;
  /** 可选的 CLI 特定诊断（如 codex 的 toolkit plugin cache 检查），供 AgentToolchainService 消费 */
  inspectToolchain?(ctx: CliProbeContext): Promise<RuntimeStatusItem[]>;
}

export interface ModelCatalogFacet {
  probeCatalog(ctx: CliProbeContext): Promise<ProviderCatalogProbeResult>;
  /** 返回影响模型列表的认证指纹（如 agy 的 effectiveAuthSource），用于缓存失效判定 */
  getCachePartitionKey?(env: NodeJS.ProcessEnv): string | null;
  /** 返回需要透出到目录 DTO 的扩展元数据（如 agy 的 authMode/effectiveAuthSource） */
  getCatalogMetadata?(env: NodeJS.ProcessEnv): {
    authMode?: AgyAuthMode | null;
    effectiveAuthSource?: AgyEffectiveAuthSource | null;
    providerMeta?: Record<string, string | null>;
  };
}

export interface HeadlessCapabilities {
  supportsNativeSchema: boolean;
  supportsPromptSchema: boolean;
  supportsEffort: boolean;
  supportsMcp: boolean;
  supportsImages: boolean;
  supportsResume: boolean;
  supportsStreaming: boolean;
  supportedSandboxPolicies: readonly HeadlessSandboxPolicy[];
}

export interface HeadlessExecutionFacet {
  readonly capabilities: HeadlessCapabilities;
  /** 可选能力探针（如 scheduled-tasks 探测 exec --help，screen-recording 探测 --image） */
  probeCapabilities?(
    ctx: CliProbeContext,
  ): Promise<{
    available: boolean;
    reason?: string;
    capabilities?: Partial<HeadlessCapabilities>;
  }>;
  /** 构建执行方案（参数、stdin/arg 传参方式、输出文件、stdout 解析器） */
  buildInvocation(
    req: HeadlessRunRequest,
    spec: CliLaunchSpec,
    workDir: string,
  ): HeadlessInvocationPlan;
  /** 将单行原始输出归一化为跨 Provider 统一事件（供 task-supervision 守卫、usage 统计、streaming 使用） */
  parseStreamLine?(line: string): NormalizedHeadlessEvent | null;
  /** 提取最终结构化输出（如 codex 读 last-message.json、agy 解包 structured_output/result/response） */
  extractFinalOutput(raw: HeadlessRawExecutionResult): Promise<unknown>;
  /** 恢复前检查点（如 codex thread/read 校验 rollout、agy 校验 brain transcript） */
  checkpointResume?(
    threadId: string,
    ctx: HeadlessResumeContext,
  ): Promise<HeadlessResumeCheckpoint>;
}

export interface ControlRpcFacet {
  /** 单例只读/元数据控制通道（thread/read、thread/fork、model/list、hooks/list、auth status） */
  getSingletonClient(): ControlRpcClient;
  /** 按会话创建高隔离沙箱控制通道（side-chat 专用，独立权限配置与独立进程生命周期） */
  createSandboxedClient?(options: SandboxedRpcOptions): ControlRpcClient;
}

export interface TerminalAgentFacet {
  buildLaunchCommand(
    req: TerminalLaunchCommandRequest,
    spec: CliLaunchSpec,
  ): TerminalLaunchCommandResult;
  buildModelArgs(selection: {
    model?: string | null;
    effort?: string | null;
  }): string[];
  resolveResumeTarget(
    threadId: string,
    context: TerminalResumeContext,
  ): Promise<string | null>;
  canRecoverIdleSession?(session: TerminalRecoveryCandidate): boolean;
  replacePrompt?(ctx: TerminalPromptReplaceContext): Promise<void>;
  hooks: TerminalHookAdapter;
  liveSettings?: TerminalLiveSettingsAdapter;
  fork?: TerminalForkAdapter;
}

export interface BackendAgentProvider {
  readonly id: AgentProviderId;
  readonly manifest: AgentProviderManifest;
  readonly cliRuntime: CliRuntimeFacet;
  readonly modelCatalog?: ModelCatalogFacet;
  readonly headless?: HeadlessExecutionFacet;
  readonly controlRpc?: ControlRpcFacet;
  readonly terminal?: TerminalAgentFacet;
}
```

### 3.5 统一无头执行与归一化事件模型

为让 `task-supervision`、`experience`、`daily-overview`、`evolution`、`scheduled-tasks`、`screen-recording-analysis` 6 大消费方完全脱离对特定 CLI 输出格式的依赖，定义统一事件流与请求契约：

```ts
// backend/src/agent-providers/headless/types.ts
export type HeadlessSandboxPolicy =
  | "read_only"
  | "workspace_write"
  | "auto_review"
  | "full_access";

export type NormalizedHeadlessEvent =
  | { kind: "thread_started"; threadId: string }
  | { kind: "message"; text: string; final?: boolean }
  | { kind: "reasoning"; text?: string }
  | { kind: "structured_submit"; payload?: unknown } // 例如 agy 内置 submit_output，不应触发“禁止工具”误判
  | { kind: "tool_call"; toolName: string; readOnly?: boolean }
  | {
      kind: "usage";
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
    }
  | { kind: "error"; message: string };

export interface HeadlessRunRequest {
  provider: AgentProviderId;
  prompt: string;
  workingDirectory: string;
  sandboxPolicy: HeadlessSandboxPolicy;
  model?: string;
  effort?: string;
  outputSchema?: {
    /** 支持直接传 JSON Schema 对象或已有 schema 文件路径，由 Runner 统一管理临时文件生命周期 */
    schemaPath?: string;
    jsonSchema?: Record<string, unknown>;
    mode: "native" | "prompt";
  };
  images?: readonly string[];
  mcp?: { url: string; bearerToken: string };
  resumeThreadId?: string;
  isolation?: {
    ephemeral?: boolean;
    ignoreUserConfig?: boolean;
    ignoreRules?: boolean;
    disableFeatures?: readonly string[];
    /** 启用独立 Node watchdog，确保即使 Backend 崩溃也能清理敏感临时文件（如录屏截图） */
    watchdog?: { cleanupGlobs: readonly string[] };
  };
  limits: { maxWallTimeMs: number; maxOutputBytes: number };
  signal?: AbortSignal;
  callbacks?: {
    onSpawn?: (pid: number) => void | Promise<void>;
    onThread?: (threadId: string) => void | Promise<void>;
    onOutput?: (chunk: string) => void | Promise<boolean>;
    onEvent?: (event: NormalizedHeadlessEvent) => void;
  };
}

export interface HeadlessRunResult {
  provider: AgentProviderId;
  durationMs: number;
  threadId: string | null;
  output: unknown;
  events: NormalizedHeadlessEvent[];
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
  } | null;
  rawEvents: unknown[];
}
```

**关键设计收益**：

- **`task-supervision` 的无工具副作用守卫**：不再硬编码检查 Codex 原始 JSONL 中的 `item.type !== "agent_message"`，而是统一检查 `result.events.some(e => e.kind === "tool_call")`（`agy` 的内置 `submit_output` 归一化为 `structured_submit` 而不触发误报），从而使 `task-supervision` 天然可切换到 `agy` 或未来其他 CLI！
- **`agy` 大 Prompt 防护**：`HeadlessExecutionFacet` 对 `-p <prompt>` 在参数超过平台安全阈值时自动给出明确错误码或切换安全传递策略，而不是在深层 `spawn E2BIG` 崩溃。
- **统一 Provider 选择器（`HeadlessProviderSelector`）**：把 `evolution/providers/selection.ts`、`experience/provider-binding.ts` 和各服务的默认 `new CodexEvolutionProvider()` 收口为单一策略解析器，支持：
  1. 显式 `provider` + `model` / `effort`；
  2. 绑定已配置的 `profileId`（直接复用 `AgentProfilesService`）；
  3. 策略模式 `"auto"`（按优先级列表查询注册表可用性与能力匹配）或 `"mixed"`（多模型交叉分析，如 `evolution`）。

---

## 4. 关键边界、安全与兼容性细则

### 4.1 环境隔离与凭据安全边界

1. **严格白名单环境变量**：`CliRuntimeFacet.resolveLaunchSpec` 统一基于 `BASE_ENV_ALLOWLIST`（`PATH`、`HOME`、`XDG_CONFIG_HOME`、`TMPDIR`、`LANG`、`LC_ALL`、代理与证书变量）+ Provider 声明的专属变量（`codex`: `CODEX_HOME`；`traex`: `TRAE_HOME`；`claude`: `CLAUDE_CONFIG_DIR`；`agy`: `AGY_ENV_ALLOWLIST` + PATH 补齐）。
2. **禁止泄露宿主密钥**：严禁将父进程的 `SUIJI_MCP_TOKEN`、`FEISHU_*`、Runweave 登录密钥透传给任何 CLI 子进程；`RUNWEAVE_EVOLUTION_MCP_TOKEN` 仅在本次请求显式提供 `request.mcp` 时按需注入。
3. **只读能力探针不触发外部登录或计费调用**：`probeHealth` 仅运行无副作用的版本/本地登录态查询（`--version`、`login status`、`auth status --json`），带 3–5 秒超时、输出上限与 POSIX 进程组强杀。
4. **`claude` 门禁保持显式可控**：`manifest.integrationVerified = false` 使 `AgentCapabilitiesService` 在任何探针结果下对未验证操作返回 `unavailable("integration_unverified")`，不会因进入统一注册表而绕过门禁。

### 4.2 `trae` / `traex` / `traecli` 历史兼容策略

| 所在层                                                             | 现状值                           | 迁移后内部值                       | 兼容处理方式                                                                                                               |
| ------------------------------------------------------------------ | -------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `packages/shared` / 新 API                                         | 混用 3 种                        | `"traex"`                          | 入参全部过 `normalizeAgentProviderId()`                                                                                    |
| `GET /api/agent-capabilities`                                      | `"trae"`                         | 内部 `"traex"`                     | 兼容期内保留输出 `provider: "trae"`（同时新接口 `GET /api/agent-providers` 输出规范 `"traex"`），避免旧 Web/iOS 查不到能力 |
| `GET /api/scheduled-tasks/capabilities` 与 SQLite `tasks.provider` | `"trae"`                         | 内部 `"traex"`                     | 读取 SQLite 时经 `normalizeAgentProviderId`；HTTP 兼容层接受 `"trae"` 与 `"traex"`，返回维持既有字段直至前端/iOS 切换完成  |
| `evolution` SQLite 与 `ProviderPolicy`                             | `"trae"`                         | 内部 `"traex"`                     | 配置与 API 双向接受 `"trae"` / `"traex"`                                                                                   |
| `app-server` append-only event log                                 | `"trae" \| "traecli" \| "traex"` | 规范化归属 `traex` adapter         | **绝不改写历史 append-only 事件原文**；仅在读取/投影/路由层按 `aliases` 归属到 `traex` Provider                            |
| 进程检测 `ps` / `activeCommand`                                    | `trae` / `traecli` / `traex`     | 匹配 `traex` manifest 的 `aliases` | `commandMatcher` 统一匹配 `defaultBinary` + `aliases`                                                                      |

### 4.3 资源生命周期与并发控制（对齐 `backend/AGENTS.md`）

- `AgentProviderRegistry` 在 `backend/src/bootstrap/runtime-services.ts` 创建并立即登记到 `ResourceScope`：
  - `dispose()` 幂等执行：停止后台周期刷新定时器 → 中断/等待所有 `inFlight` 探测 → 关闭所有持有的单例 `ControlRpcClient` → 释放子进程探针器。
  - 单项清理失败使用 `Promise.allSettled` 聚合上报，不跳过其余 Provider 资源。
- 探测防风暴：对同一 `providerId` 的 `probeHealth`、`probeCatalog` 全部单飞去重（`inFlight` Map），TTL 缓存 30s，避免前端多页面同时打开时重复拉起大量子进程。

### 4.4 目标目录结构（控制在 600 行/文件以内）

```text
packages/shared/src/agent-providers/
  index.ts                      # 子路径聚合导出
  identity.ts                   # CANONICAL_AGENT_PROVIDERS, normalizeAgentProviderId
  manifest.ts                   # AgentProviderManifest + AGENT_PROVIDER_MANIFESTS 静态表
  snapshot.ts                   # GET /api/agent-providers DTO

backend/src/agent-providers/
  index.ts                      # 工厂函数与公共导出
  types.ts                      # 5 大分面接口与 BackendAgentProvider 契约
  registry.ts                   # AgentProviderRegistry（注册表、单飞探测缓存、生命周期）
  probe-runner.ts               # 统一受限子进程探针（合并 agent-capabilities/probe + cli-health）
  headless/
    types.ts                    # HeadlessRunRequest / Result / NormalizedHeadlessEvent
    process-runner.ts           # 统一子进程执行、限流、进程组强杀、可选 watchdog
    watchdog-entry.ts           # 从 screen-recording-analysis/provider-runner.ts 抽出的通用 watchdog
    service.ts                  # HeadlessExecutionService（能力校验、临时 schema 管理、执行）
    selector.ts                 # HeadlessProviderSelector（auto/mixed/explicit/profile 路由）
  rpc/
    json-rpc-stdio.ts           # 统一 JSON-RPC stdio 传输（供 voice/side-chat/code-review 复用）
  providers/
    codex/
      index.ts                  # 组装 codex BackendAgentProvider
      cli-runtime.ts            # 二进制（含 Windows 原生 .exe）、环境、版本/登录态、toolchain 检查
      catalog.ts                # codex debug models 解析
      headless.ts               # codex exec 参数构建、JSONL 归一化、last-message 读取、resume 校验
      control-rpc.ts            # 单例 & 沙箱 app-server 工厂
      terminal.ts               # 启动/恢复/Hook/实时切模型/回读/Fork
    agy/
      index.ts
      cli-runtime.ts            # authMode(keychain/ssh-token)、多路径 binary 探测
      catalog.ts                # agy models 解析 + effortBinding 精确标注
      headless.ts               # agy -p 参数构建、stream-json 归一化、envelope 解包、resume 校验
      terminal.ts               # 启动/恢复/Hook/ask_question/实时切模型/transcript 回读
    traex/
      index.ts
      cli-runtime.ts
      catalog.ts                # traex models --json + debug models
      headless.ts               # 复用 codex-family 构造 helper（无 effort）
      control-rpc.ts            # 单例 traex app-server
      terminal.ts               # 启动/恢复/Hook/实时切模型（含 MAX）
    claude/
      index.ts
      cli-runtime.ts            # CLAUDE_CONFIG_DIR + auth status --json + integration_unverified
      terminal.ts               # 启动/恢复/Hook/权限通知
    pi/
      index.ts
      cli-runtime.ts            # agents.pi.binary（补齐配置域）
      terminal.ts               # 启动/恢复/Hook/replacePiEditor IPC

app-server/src/providers/
  types.ts                      # AppServerProviderAdapter
  registry.ts                   # AppServerProviderRegistry（替代 if/else 链）
  codex.ts / agy.ts / traex.ts / claude.ts / pi.ts
```

---

## 5. 五期分阶段实施计划

每一期均可独立提交 PR、独立验证上线，且不破坏尚未迁移的模块。

### Phase 0：跨运行时规范身份、静态 Manifest 与配置域补齐（L2）

**目标**：建立唯一权威的 Provider 身份与元数据合同，不改动任何运行期业务行为。

- **修改/新建文件**：
  - 新建 `packages/shared/src/agent-providers/{identity,manifest,snapshot,index}.ts`；在 [packages/shared/package.json](../../packages/shared/package.json) 注册 `"./agent-providers"` 导出。
  - 更新 [packages/shared/src/agent-model-catalog.ts](../../packages/shared/src/agent-model-catalog.ts)：新增 `AgentCatalogModel.effortBinding?`、`AgentProviderCatalog.providerMeta?`。
  - 更新 [packages/shared/src/configuration/services.ts](../../packages/shared/src/configuration/services.ts)、[fields.ts](../../packages/shared/src/configuration/fields.ts)、[types.ts](../../packages/shared/src/configuration/types.ts)、[constraints.ts](../../packages/shared/src/configuration/constraints.ts)：
    - 补齐 `agents.pi` 配置域及 `agents.pi.binary` 字段（修复当前 `cli-health.ts:49` 引用未注册配置的缺陷）；
    - 将 `ConfigurationField.modelSelection.provider` 从 `"codex"` 扩展为 `AgentProviderId | { fromField: string }`；
    - `CONFIGURATION_ENUMS["agents.profiles[].provider"]` 与 `knowledge.experience.provider` 改为从 `AGENT_PROVIDER_MANIFESTS` 派生。
  - 更新 [packages/shared/src/terminal/agent-resume.ts](../../packages/shared/src/terminal/agent-resume.ts) 改为读取 `AGENT_PROVIDER_MANIFESTS[id].terminalInteraction.resumeArg`。
- **验证方式与验收标准**：
  - `pnpm --filter @runweave/shared typecheck` 通过；
  - `pnpm configuration:docs && pnpm configuration:check` 通过（确认 `agents.pi.binary` 进入配置文档且无校验告警）；
  - `pnpm typecheck && pnpm architecture:check` 通过，无新增循环依赖或超限文件。

---

### Phase 1：Backend 统一注册表 + CLI 探测/目录/能力/Profile/Toolchain 收口（L2）

**目标**：消除 6 处重复 CLI 探测与 `agent-model-catalog` / `agent-capabilities` / `agent-profiles` 中的硬编码分支，暴露 `GET /api/agent-providers`。

- **修改/新建文件**：
  - 新建 `backend/src/agent-providers/{types,probe-runner,registry,index}.ts` 及 5 个 Provider 的 `cli-runtime.ts`、`catalog.ts`、`index.ts`。
  - 重构 [backend/src/agent-model-catalog/service.ts](../../backend/src/agent-model-catalog/service.ts) 与 [store.ts](../../backend/src/agent-model-catalog/store.ts)：
    - 改为遍历 `registry.listWithFacet("modelCatalog")`；移除 `PROVIDERS` 硬编码、移除三元分发、移除 5 处 `if (provider === "agy")`（改调用 `getCachePartitionKey` / `getCatalogMetadata`）；
    - `store.ts` 改为动态字典读写，同时兼容读取旧版 `{ codex, traex, agy }` JSON 文件；
    - 顺带填充 `AgentProviderCatalog.binaryPath`（原合同已声明但未赋值）；
    - 修正 `agy` 的 `effortBinding` 标注（后缀模型标为 `baked_in_model_id`）。
  - 重构 [backend/src/agent-capabilities/service.ts](../../backend/src/agent-capabilities/service.ts)：复用 `registry.probeHealth()` 单飞缓存与 `manifest.integrationVerified` 门禁，输出层按兼容矩阵保持 `/api/agent-capabilities` 原有字段。
  - 重构 [backend/src/agent-profiles/service.ts](../../backend/src/agent-profiles/service.ts) 与 [packages/config-node/src/agent-profiles.ts](../../packages/config-node/src/agent-profiles.ts)：以 `manifest.profileEligible` 替代硬编码 `"codex" | "agy"`。
  - 重构 [backend/src/agent-toolchain/service.ts](../../backend/src/agent-toolchain/service.ts)：通过 `registry` 调用各 Provider 的 `cliRuntime.inspectToolchain()`，并修复 `codex` 忽略 `agents.codex.binary` 的问题。
  - 在 `backend/src/bootstrap/runtime-services.ts` 装配 `AgentProviderRegistry` 并登记到 `ResourceScope`；新增路由 `backend/src/routes/agent-providers.ts` 提供 `GET /api/agent-providers`。
- **验证方式与验收标准**：
  - `pnpm --filter @runweave/backend typecheck && pnpm --filter @runweave/backend lint && pnpm architecture:check`；
  - `pnpm backend:verify-lifecycle` 通过（验证注册表启动、并发读取与 `ResourceScope` 幂等关闭）；
  - `pnpm agy:verify-contract` 通过；
  - 真实运行后端后对比 `GET /api/agent-capabilities`、`GET /api/agent-model-catalogs`、`GET /api/agent-model-catalogs/cli-health`、`GET /api/agent-profiles` 与新增 `GET /api/agent-providers`，确认输出一致且 `claude` 仍严格保持 `integration_unverified`，无额外重复子进程风暴。

---

### Phase 2：Backend 统一无头执行层 + JSON-RPC 传输层收口（L3，高风险优先守边界）

**目标**：用 1 套 `HeadlessExecutionService` + 1 套 `JsonRpcStdioTransport` 替代 6 处无头实现与 3 处 `app-server` stdio 客户端。

- **修改/新建文件**：
  - 新建 `backend/src/agent-providers/headless/{types,process-runner,watchdog-entry,service,selector}.ts`，以及 `providers/{codex,agy,traex}/headless.ts`。
  - 新建 `backend/src/agent-providers/rpc/json-rpc-stdio.ts`，以及 `providers/{codex,traex}/control-rpc.ts`。
  - **按风险从低到高逐一迁移 6 个无头消费方**（每迁完一个独立验证）：
    1. `backend/src/evolution/providers/`：保留薄兼容壳或由 `orchestrator.ts` 直接调 `HeadlessExecutionService` + `HeadlessProviderSelector`（支持 `"mixed"` / `"auto"` / 显式策略），删除重复的 `process-runner.ts` / `availability.ts` / `launch.ts`。
    2. `backend/src/experience/provider-binding.ts`：删除重复的 `~/.local/bin/agy` 私有探测，改用 `HeadlessProviderSelector` + `HeadlessExecutionService`（保留 `agy` 默认 `gemini-4-carbon-low`、`outputSchemaMode: "native"`、`120_000ms` 及 `codex` 回退行为）。
    3. `backend/src/daily-overview/ai-analyzer.ts`：迁移到 `HeadlessExecutionService`（允许配置指定 Provider/Profile，默认回退 `codex`）。
    4. `backend/src/task-supervision/{classifier,goals,service}.ts`：迁移到 `HeadlessExecutionService`，并将无工具守卫从 Codex 原始事件检查改为 `NormalizedHeadlessEvent` 的 `tool_call` 检查（放行 `structured_submit`）。
    5. `backend/src/scheduled-tasks/providers/`：
       - `codex.ts` 与 `agy.ts` 无头执行收口为通用 `HeadlessScheduledTaskAdapter`（调用 `HeadlessExecutionService` + `checkpointResume` + streaming 回调）；
       - `capabilities.ts` 改读 `registry.probeHeadlessCapabilities()`；
       - `codex-terminal.ts` 与 `quick-input-terminal.ts` 保留在 `scheduled-tasks` 编排层（负责 tmux 租约与跨重启认领），不强行塞入 Provider 基础接口。
    6. `backend/src/screen-recording-analysis/provider.ts`：迁移到 `HeadlessExecutionService`（开启 `images` + `isolation.watchdog` 策略），删除重复的 `codex exec` 参数拼接与 `turn.completed.usage` 手工解析，确保 Backend 崩溃仍自动清理 `.jpg`。
  - **迁移 3 个 RPC 客户端**：
    - `backend/src/voice/codex-app-server-client.ts`（单例）与 `backend/src/terminal/code-review/hooks.ts`（`hooks/list`）复用 `controlRpc.getSingletonClient()`；
    - `backend/src/side-chat/provider.ts` 复用 `JsonRpcStdioTransport` 与 `controlRpc.createSandboxedClient()`，**严格保留独立进程与只读权限配置，不与单例共享进程或权限**。
- **验证方式与验收标准**：
  - `pnpm --filter @runweave/backend typecheck && pnpm --filter @runweave/backend lint && pnpm architecture:check`；
  - `pnpm scheduled-tasks:verify-runtime`、`pnpm evolution:verify-foundation`、`pnpm evolution:verify-analysis`、`pnpm evolution:verify-provider-smoke` 通过；
  - 参照既有测试计划做行为回归：
    - [background-commands/core.testplan.yaml](../../docs/testing/background-commands/core.testplan.yaml)
    - [experience/active-self-evolution.testplan.yaml](../../docs/testing/experience/active-self-evolution.testplan.yaml)
    - [terminal/task-supervision-classification.testplan.yaml](../../docs/testing/terminal/task-supervision-classification.testplan.yaml)
    - [screen-recording/analysis.testplan.yaml](../../docs/testing/screen-recording/analysis.testplan.yaml)
    - [terminal/codex-side-chat.testplan.yaml](../../docs/testing/terminal/codex-side-chat.testplan.yaml)
    - [terminal/independent-code-review-hooks.testplan.yaml](../../docs/testing/terminal/independent-code-review-hooks.testplan.yaml)

---

### Phase 3：终端交互层、App-Server 与 Agent History 注册表化（L2）

**目标**：消除终端运行态、App-Server 会话/预览/对账/额度以及 `agent-history-node` 的 provider 硬编码分支。

- **修改/新建文件**：
  - Backend 终端层：
    - 实现 `backend/src/agent-providers/providers/{codex,agy,traex,claude,pi}/terminal.ts`；
    - 重构 `backend/src/terminal/state/terminal-state-service.ts`、`completion/source-gate.ts`：从注册表自动生成命令匹配与别名表；
    - 重构 `backend/src/terminal/application/{agent-launch-command,agent-recovery,agent-fork,agent-hook-processor}.ts`、`backend/src/terminal/runtime/{agent-adapters,terminal-agent-settings,terminal-agent-model-readback,terminal-agent-target}.ts`、`backend/src/terminal/code-review/hooks.ts`：全部改为按 `registry.resolve(agent)?.terminal` 分派；
    - 面板与事件协议保持向后兼容：保留现有 `codexContext?`/`agy?`/`claude?`/`pi?` 可选字段的同时，在内部统一由 `TerminalHookAdapter` 生成归一化状态变更，避免旧客户端断流。
  - App-Server 层：
    - 新建 `app-server/src/providers/{types,registry,codex,agy,traex,claude,pi}.ts`；
    - 重构 `app-server/src/index.ts`、`agents/{conversation-reader,thread-readers,thread-previews}.ts`、`state/reconciler.ts`、`server/http.ts`；
    - **修复既有缺陷**：在 `AppServerProviderRegistry` 中显式注册 `agy` 的 thread summary 读取器，消除当前 `thread-readers.ts` 将 `agy` 静默落入 `codexThreadDetailReader` fallback 的问题；
    - 新增通用额度路由 `GET /providers/:provider/quota`，保留 `/codex/quota` 与 `/agy/quota` 作为薄别名。
  - Agent History 层：
    - 重构 `packages/agent-history-node/src/parser.ts`：改为 `Map<AgentProviderId, NativeHistoryRowParser>` 注册表分发（保留既有 16 MB 行限与 SHA-256 流式扫描语义）。
- **验证方式与验收标准**：
  - `pnpm typecheck && pnpm lint && pnpm architecture:check`；
  - `pnpm app-server:typecheck && pnpm --filter @runweave/app-server lint && pnpm app-server:verify && pnpm app-server:verify-state-sync`；
  - `pnpm recovery:verify`；
  - 参照既有测试计划回归终端与会话读取：
    - [terminal/runtime/agy-cli.testplan.yaml](../../docs/testing/terminal/runtime/agy-cli.testplan.yaml)
    - [terminal/runtime/pi-agent.testplan.yaml](../../docs/testing/terminal/runtime/pi-agent.testplan.yaml)
    - [terminal/runtime/claude-code-foundation.testplan.yaml](../../docs/testing/terminal/runtime/claude-code-foundation.testplan.yaml)
    - [terminal/conversation-reader.testplan.yaml](../../docs/testing/terminal/conversation-reader.testplan.yaml)
    - [terminal/agy-profiles-and-task-review.testplan.yaml](../../docs/testing/terminal/agy-profiles-and-task-review.testplan.yaml)

---

### Phase 4：Web & iOS 数据驱动去硬编码 + 新 Provider 扩展性实测（L2）

**目标**：让 Web 与 iOS 从 `GET /api/agent-providers` 驱动常规界面与交互参数，接入新 CLI 时无需改动客户端常规代码。

- **修改/新建文件**：
  - **Frontend (`frontend/src/`)**：
    - 新增 `services/agent-providers.ts` 与 Query Hook（对接旧 Backend 404 时静默回退到本地 `AGENT_PROVIDER_MANIFESTS` + 原 `/api/agent-capabilities`）。
    - 移除以下硬编码分支，改为读取 `AgentProviderSnapshot`：
      - `features/agent-profiles/mutations.ts`、`features/settings/pages/agent-profile-drawer.tsx`（去除 `["agy", "codex"]` 和 `FALLBACK_EFFORTS`）；
      - `components/terminal/workspace/worktree-launch-select.tsx`、`components/terminal/session/context-handoff-dialog.tsx`（按 `manifest.terminalLaunchEligible` 生成列表）；
      - `features/scheduled-tasks/{model-settings,task-editor}.tsx`（使用规范 ID 与 `manifest.displayName`，去除 `trae -> traex` 特判）；
      - `features/terminal/input/floating-composer.ts`、`features/terminal/state/session-name.ts`（读 `manifest.terminalInteraction.queueSubmitKey` 与 `aliases`）；
      - `components/terminal/session/session-tab.tsx`（Fork 菜单改由 `capabilities.fork.status === "available"` 驱动）。
  - **iOS (`packages/app-ios/Sources/RunweaveIOS/`)**：
    - 新增 `Contracts/AgentProviders.swift` 并在连接状态拉取 `GET /api/agent-providers`（旧 Backend 404 回退内置默认表）。
    - 去除以下硬编码判断：
      - `State/TerminalAgentSettingsStore.swift`（用 `aliases` 归一化替代手写 `if/switch`）；
      - `Features/Terminal/Input/TerminalAgentSettingsModel.swift`（`commitsModelOnSelection` 改读 `liveModelSelectionMode == "single_step_variant"`）；
      - `State/AppSession+Input.swift`（queue submit key 改读 `queueSubmitKey`）；
      - `Features/Home/NewWorktreeView.swift`、`Features/Terminal/ContextHandoffSheet.swift`、`Features/ScheduledTasks/ScheduledTaskEditorView.swift`（改由服务端 Provider 列表驱动）；
      - `Features/Terminal/TerminalScreenToolbar.swift` / `HomeTerminalRow.swift`（Fork 入口改读 `capabilities.fork`）。
  - **文档更新**（遵循 `.agents/rules/documentation.md`）：
    - 在 `docs/architecture/` 新增正式架构说明（如 `docs/architecture/agent-providers.md`）并在 `docs/architecture/README.md` 挂接索引；
    - 全部阶段完成后删除本过程计划文件。
- **验证方式与验收标准**：
  - `pnpm --filter @runweave/frontend typecheck && pnpm --filter @runweave/frontend lint`；
  - `pnpm docs:check && pnpm architecture:check`；
  - iOS 构建验证：`node packages/app-ios/scripts/ios.mjs build --simulator <UDID>`（按共享模拟器池流程执行）；
  - 参照 [ios-terminal-agent-settings.testplan.yaml](../../docs/testing/app/ios-terminal-agent-settings.testplan.yaml) 与 [cross-runtime-architecture-regressions.testplan.yaml](../../docs/testing/architecture/cross-runtime-architecture-regressions.testplan.yaml) 验收新老 Backend 双向兼容；
  - **扩展性真实闭环验收**：在独立验收分支上按第 6 节《新增本地 CLI Provider 清单》为 `claude`（或示例 CLI）补齐 `modelCatalog` 或 `headless` 分面，验证修改仅局限在单 Provider 目录 + 静态 Manifest 注册，零修改核心服务与 Web/iOS 通用组件即可生效。

---

## 6. 交付后的“新增本地 CLI Provider 黄金路径清单”

重构完成后，后续接入一个全新本地 CLI（例如 `gemini`、`opencode`、`kimi` 等），只需按以下最小清单完成：

1. **声明身份与静态元数据（1 处）**：在 `packages/shared/src/agent-providers/identity.ts` 与 `manifest.ts` 添加规范 ID 与 `AgentProviderManifest`，在 `packages/shared/src/configuration/` 注册 `agents.<id>.binary` 配置字段。
2. **实现必选 `CliRuntimeFacet`（1 文件）**：在 `backend/src/agent-providers/providers/<id>/cli-runtime.ts` 实现二进制解析、环境变量白名单与 `--version`/登录态探针。
3. **按需实现可选分面（每项 1 文件，互不耦合）**：
   - 想进入模型选择器与 Agent Profiles → 实现 `catalog.ts`（`ModelCatalogFacet`）并将 `profileEligible: true`；
   - 想跑后台定时任务 / 经验提炼 / 日报 / 监督分类 / 自进化 → 实现 `headless.ts`（`HeadlessExecutionFacet`）；
   - 想在终端启动、恢复、接收 Hook 或实时 `/model` 切换 → 实现 `terminal.ts`（`TerminalAgentFacet`）；
   - 想支持历史会话阅读、预览或全文搜索 → 在 `app-server/src/providers/<id>.ts` 与 `packages/agent-history-node/src/providers/<id>.ts` 注册适配器。
4. **注册装配（1 行）**：在 `backend/src/agent-providers/index.ts` 将该 Provider 加入默认注册列表。
5. **Web / iOS**：标准选模型、Profile、新建工作区启动、上下文交接、后台任务选择、快捷键提交**零改动自动生效**（仅当该 CLI 有特殊原生面板如专属 Quota 卡片时才需增量 UI）。

---

## 7. 关键风险与回滚策略

| 风险点                                            | 触发后果                                                                                                                       | 缓解与回滚手段                                                                                                                                      |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1 探测缓存语义变化**                      | 若 `cli-health` / `capabilities` / `catalog` 合并缓存后丢失 `forceRefresh` 语义，用户刚升级或刚登录 CLI 后 30 秒内仍看到旧状态 | 注册表显式提供 `invalidate(providerId)` 与 `{ forceProbe: true }` 透传；配置变更（如修改 `agents.*.binary` 或 `agy.authMode`）立即触发 `invalidate` |
| **Phase 2 `task-supervision` 误判工具调用**       | 归一化事件未区分 `agy` 的 `submit_output` 与普通写工具，导致健康监督任务被误判失败                                             | 显式设立 `kind: "structured_submit"` 事件类型，并通过真实 `agy` + `codex` 样本回归验证                                                              |
| **Phase 2 `screen-recording` 临时截图泄露**       | 统一 `process-runner` 若去掉独立 watchdog，Backend 异常崩溃时可能残留用户录屏帧                                                | 将原 `provider-runner.ts` 保留为 `HeadlessRunRequest.isolation.watchdog` 可选执行模式，录屏分析强制开启                                             |
| **Phase 2 `side-chat` 沙箱权限穿透**              | 误将 `side-chat` 复用到单例 `codexAppServerClient` 导致只读对话具备写文件或联网能力                                            | `ControlRpcFacet` 明确区分 `getSingletonClient()` 与 `createSandboxedClient()`，禁止 `side-chat` 引用单例                                           |
| **Phase 3 `trae`/`traex` 旧数据与旧客户端不兼容** | 历史定时任务、Evolution 记录或旧 iOS App 按 `"trae"` 读取失败                                                                  | 所有入参/DB 读取过 `normalizeAgentProviderId`；旧 API 兼容层按第 4.2 节保留原键名；每期独立 PR，发现回归可单期 `git revert` 无损回滚                |
