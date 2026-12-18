# 主动经验混合语义检索与结构校准重排实施计划

用户在终端提交日常口语化排障提问或遭遇变体工具报错（不含内部函数名、表名或字面触发词）时，系统通过「本地零延迟查询理解 + 前置生命周期过滤 + 精确词法快路 + SQLite FTS5 BM25 与独立 Worker 本地 ONNX 向量双路 RRF 融合 + 轻量结构语义拒答门禁」在 150ms 同步 Hook 预算内精准召回并注入最多 2 条有效历史经验，同时对日常功能开发与同模块泛化讨论保持零误报打扰，并在向量模型未就绪时无损降级至现有词法检索。

---

## 1. 背景与实测依据

基于 485 条真实生产经验库与 225 题六切面基准的实测结论：

- **现网痛点**：当前 [`evaluateHybridSearch`](../../backend/src/experience/fts-index.ts) 依赖字面 `triggers` 词组与 FTS5 词项匹配，在含代码符号的官方精确题上 `Recall@2 = 100%`（50/50），但在剥离内部标识符的口语症状复述、中英跨语言描述与变体报错难例上 `Recall@2 = 0.0%`（0/50）。
- **架构选型依据**：
  - 同步路径引入 CLI LLM 查询扩展（P50 `12,337 ms`）或 Cross-Encoder 重排（`bge-reranker-v2-m3-int8` Top-10 P50 `1,281–3,230 ms`，内存 `+1.13 GB`）均击穿客户端 Hook `1,000 ms`、服务端路由 `950 ms` 硬超时与评测 `150 ms` 护栏。
  - 采用独立 Worker 线程运行跨平台 WebAssembly SIMD128（`onnxruntime-web/wasm`，Node 22 实测 40-token 查询推理 P50 `22.8 ms`，零 C++ `.node` 原生多平台编译矩阵）加载量化 `BAAI/bge-small-zh-v1.5`（512 维，INT8 模型约 24 MB），配合双路 RRF（`k = 20`）与轻量结构-语义校准门禁，在官方 90 题负样本 `0.0%` 误报下将语义难例 `Recall@2` 提升至 `68.0%`。
  - 生产库中 `51.3%`（249/485）记录处于 `expired` / `retired` / `needs_revalidation`，必须将生命周期有效性过滤与 `retired -> supersededBy` 重定向前置到双路 `Top 20` 截断之前，消除 `RRF Top 10` 槽位饥饿。

---

## 2. 目标与非目标

### 目标

1. **修复并增强本地零延迟 Query Understanding（`< 0.2 ms`）**：修复 [`proactive-format.ts`](../../backend/src/experience/proactive-format.ts) 中 `PASTED_REVIEW_FINDING_RE` 中文词边界失效问题，补齐技能直接调用指令过滤、排障意图门禁与非稀释式领域双语概念扩展（分离保真原查询 `Q_raw` 与扩展查询 `Q_exp`）。
2. **前置有效候选池与替代重定向**：在检索快照中预筛有效候选并解析 `retired -> supersededBy`（最多 3 跳），确保进入 BM25 `Top 20`、向量 `Top 20` 与 `RRF Top 10` 的候选 100% 为有效可注入版本。
3. **独立 Worker 本地 ONNX 向量索引与增量同步**：使用 `onnxruntime-web/wasm` + 纯 TypeScript BERT WordPiece 分词器在独立 Worker 线程按需懒加载 `BAAI/bge-small-zh-v1.5`（INT8），在 `store.sqlite` 辅助表 `experience_embeddings` 持久化 512 维归一化向量，并在主线程缓存 `Float32Array` 快照实现 `< 0.1 ms` 余弦检索。
4. **词法快路短路 + 双路 RRF 融合 + 结构语义拒答门禁**：保留 `Q_raw` 高置信精确词法快路（命中直接短路跳过向量推理）；快路未饱和时执行 `BM25 Top 20 ∪ Embedding Top 20 -> RRF(k=20) Top 10 -> 轻量结构语义融合打分 + Prompt/Tool 双通道锚点拒答门禁 -> Top 0..2`。
5. **Fail-Open 无损降级与热开关**：提供 `knowledge.experience.semanticSearch` 配置开关（默认 `true`，支持 `reload`）；模型未下载、离线网络不可达、校验失败或 Worker 超时（`> 120 ms`）时静默降级至步骤 3 纯词法快路，不阻塞 Backend 启动与任何终端 Hook。
6. **评测集与验收资产升级**：将语义改写难例与同模块适用性混淆负样本纳入 `evals/suites/experience-memory/` 回放套件，并在 [`active-self-evolution.testplan.yaml`](../testing/experience/active-self-evolution.testplan.yaml) 补齐验收用例。

### 非目标（明确不做）

- **不引入同步 Cross-Encoder Reranker 或同步 LLM 调用**。
- **不依赖任何外部在线 Embedding SaaS API 或 API Key**。
- **不引入 `onnxruntime-node` / `sharp` 等平台相关 C++ `.node` 原生依赖**，不增加 Electron 安装包与 `@runweave/server` npm 包内置模型体积（模型走按需下载并缓存至 `<experienceHome>/_models/`）。
- **不破坏现有 HTTP / CLI / Hook 跨进程 DTO 协议**（[`packages/shared/src/experience.ts`](../../packages/shared/src/experience.ts) 保持向后兼容）。
- **严格遵守全仓零单测硬约束**：不新增任何 `*.test.*`、`*.spec.*` 或 `__tests__/` 文件。

---

## 3. 核心业务规则、数据结构与接口合约

### 3.1 在线七步检索与门禁规则

1. **步骤 1：本地 Query Understanding（[`backend/src/experience/query-understanding.ts`](../../backend/src/experience/) 新建 + [`proactive-format.ts`](../../backend/src/experience/proactive-format.ts) 修正）**
   - 将 `PASTED_REVIEW_FINDING_RE` 末尾 `\b` 修正为 `(?:\s|$)`，并将常规技能直调过滤扩展为通用 `^(?:(?:\$toolkit:|\/toolkit:)[a-z0-9_-]+|调用\s*[a-z0-9_-]+\s*技能)$`。
   - **排障意图识别（仅作用于主动 Hook `prompt_submit` 通道；显式 CLI `search` / `diagnose` 豁免）**：若清洗后文本以新建功能/常规整理动词开头（如 `帮我给...新增`、`给...加一个`、`把...配色/字号/顺序改成`、`写一个独立的`、`解释一下...区别`）且不含任何排障/异常/边界核对信号词，直接判定为非排障意图并返回空结果（0 注入）。
   - **双查询输出**：保留未扩展的 `rawQuery`（用于精确词法快路与原始 IDF 计算，严禁将扩展词拼入 `rawQuery` 稀释 `totalQueryIdf`），同时按领域双语概念词表生成 `expandedQuery`（供扩展 BM25 与 Embedding 召回使用）。

2. **步骤 2：前置生命周期有效池与替代映射**
   - 在检索阶段预先计算每条记录的可用态：`available === true`（`state === "active"`、`expiresAt > now`、`inspectEvidence` 通过、非 `detectMemoryPoisoning`）；主动注入模式（`allowProbationStatic === false`）进一步排除 `L1_probation_static`。
   - 对 `state === "retired"` 且含 `supersededBy` 的记录，沿替代链最多 3 跳解析到现行有效目标记录：若旧记录在词法或向量通道命中，将其得分与 `redirectedFrom` 归并至现行有效目标记录后参与排序，旧记录自身记入 `excluded`。

3. **步骤 3：高置信词法快路（Fast-Path Short-Circuit）**
   - 先对 `rawQuery` 运行现有精确触发组与 `matchesErrorPattern` 门禁。
   - 若在主动注入模式下已产出 `>= limit`（2 条）满足 `errorHit` 或 `fullTriggerMatch` 的高置信有效结果，或 `knowledge.experience.semanticSearch === false`，或 Embedding Worker 当前未就绪（`status !== "ready"`），直接按快路得分输出，不发起 Worker 向量推理。

4. **步骤 4 & 5：双路 Top 20 召回与 RRF 融合（`k = 20`）**
   - **词法路（BM25 Top 20）**：在 SQLite `experience_fts` 上检索 `expandedQuery`（取前 60 行后过滤至有效池前 20 条，小库 `< 12` 条保留平滑 IDF 兜底）。
   - **向量路（Embedding Top 20）**：向 Embedding Worker 发送 `embedQuery`（自动拼接 BGE 检索前缀 `"为这个句子生成表示以用于检索相关文章："`），单次 RPC 预算 `120 ms`；拿到 512 维单位向量后，在主线程缓存的有效池 `Float32Array` 矩阵上计算精确余弦相似度，取有效池前 20 条。
   - **RRF 排名融合**：对两路有效池 Top 20 计算 $\text{score}_{\text{RRF}}(d) = \frac{1}{20 + r_{\text{bm25}}(d)} + \frac{1}{20 + r_{\text{emb}}(d)}$（未上榜项对应分量为 0），取前 10 名进入步骤 6。

5. **步骤 6：轻量结构-语义校准重排与双通道拒答门禁**
   - 对 RRF Top 10 候选计算归一化结构-语义综合得分：
     $$S(d) = 0.65 \cdot \text{Cosine}(Q_{\text{exp}}, d) + 0.15 \cdot \min\left(1, \frac{\text{BM25}(d)}{20}\right) + 0.12 \cdot \frac{\text{matchedGroupCount}(d)}{\max(1, \text{totalGroups}(d))} + 0.08 \cdot \text{idfCoverage}(d) + \text{clamp}\left(\frac{\text{priorBonus}(d)}{50}, -0.04, 0.04\right)$$
   - **双通道适用性拒答门禁**（与现有精确词法门禁呈 `OR` 关系，确保精确题零退化）：
     - `prompt_submit` 通道：要求 `independentSpecificCount >= 1 || matchedGroupCount >= 1`（防止同模块无锚点泛化抱怨产生主题幻觉），且 `Cosine >= 0.57` 且 `S >= 0.552`。
     - `tool_failure` 通道：要求 `independentSpecificCount >= 2`，且 `Cosine >= 0.62` 且 `S >= 0.592`。
     - `default` 通道（显式 CLI `rw experience search` / `diagnose`）：要求通过现有词法门禁，或（`independentSpecificCount >= 1` 且 `S >= 0.525`）。

6. **步骤 7：会话去重、预算裁剪与归因闭环**
   - 保持 [`ExperienceProactiveInjector`](../../backend/src/experience/proactive-injector.ts) 现有会话级 `deliveredKeys`（`id@revision`）去重、Agy `PostToolUse` 15 秒暂存自愈丢弃、1800 字节 UTF-8 XML 封装与 `onTurnCompleted` / `ToolCompleted` 自动轨迹回执完全不变。

### 3.2 SQLite 存储扩展与向后兼容契约

在 [`ExperienceStore`](../../backend/src/experience/storage.ts) 中新增与 `experience_fts` 平级的衍生索引表，**不修改 `documents` 主表结构、不改变 `EXPERIENCE_SCHEMA_VERSION` 主文档格式、不纳入 `knowledgeFingerprint()` 计算**（保证评测克隆库指纹与旧版 Backend 100% 兼容）：

```sql
CREATE TABLE IF NOT EXISTS experience_embeddings (
  id TEXT PRIMARY KEY,
  revision TEXT NOT NULL,
  model_id TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  updated_at TEXT NOT NULL
);
```

- `model_id` 固定常量 `"bge-small-zh-v1.5-q8-v1"`，`dim = 512`，`vector` 为 `Float32Array` 归一化向量的原始字节 `Buffer`（每条固定 `2048` 字节，500 条约 `1 MB`）。
- 向量化文档拼接模板（控制在 380 字符内高信噪比摘要，不拼入大段归档证据原文）：
  `标题: ${title}\n触发症状: ${triggers}\n报错特征: ${errorPatterns}\n适用前提: ${applicability}\n路径符号: ${pathsAndSymbols}\n要点: ${avoidTop2}`。
- 当记录被删除、版次 `revision` 变更或未来 `model_id` 升级时，通过对比 `records` 与 `experience_embeddings` 的 `(id, revision, model_id)` 增量重算差异项并清理孤儿行。
- **回滚安全性**：若回滚至旧版代码，旧版只读写 `documents` 与 `experience_fts`，`experience_embeddings` 表静默保留且互不干扰，零迁移锁死风险。

### 3.3 Embedding Worker 协议、模型资产管理与打包边界

1. **运行时选型与 Node 22 初始化硬约束**：
   - `backend/package.json` 新增纯 JS/WASM 依赖 `"onnxruntime-web"`（固定具体版本）。
   - **已验证避坑规则**：在 Node 22 中初始化 `onnxruntime-web/wasm` 时，`ort.env.wasm.numThreads = 1`（防止 Worker 内再派生子线程争抢主控面 CPU），`ort.env.wasm.wasmPaths` **必须**传入以 `/` 结尾的 `pathToFileURL(wasmDir).href`（不能传裸 POSIX 文件路径，否则触发 `ERR_MODULE_NOT_FOUND`），且 `InferenceSession.create(Uint8Array, { executionProviders: ["wasm"] })` 传入模型字节 Buffer；输出 `last_hidden_state`（`[1, seqLen, 512]`）取首个 `[CLS]` 向量 `data.subarray(0, 512)` 并做 L2 归一化。
   - BERT WordPiece 分词器在 `backend/src/experience/wordpiece-tokenizer.ts` 用纯 TypeScript 实现（读取模型目录下 `vocab.txt`，支持 NFKC 归一化、小写化、CJK 单字切分、标点切分与 `##` 子词最长前缀匹配，最大长度 `256` tokens），不引入原生 `tokenizers` 绑定。

2. **模型按需获取与完整性校验**：
   - 缓存路径：`<experienceStorage.home>/_models/bge-small-zh-v1.5-q8/`（权限 `0700`，文件 `0600`），包含 `model_quantized.onnx`（`24,010,842` 字节，约 22.9 MiB）与 `vocab.txt`（`109,540` 字节）。
   - 权威制品源：固定 `Xenova/bge-small-zh-v1.5` 指定 commit revision 下的 `onnx/model_quantized.onnx` 与 `vocab.txt`（主源 `huggingface.co`，超时/失败自动回退 `hf-mirror.com`），并在代码中硬编码两文件的预期 **SHA-256 常量校验值**；下载写入同目录 `.part.<pid>` 临时文件，校验 SHA-256 通过后原子 `rename` 就位。
   - **测试与离线边界**：在评测回放或无网环境下，若本地缓存已存在且哈希校验通过则直接离线加载；若不存在且网络不可达（连接超时 `5s`），记录单次 `debug/info` 状态并进入冷却退避（`10 分钟` 内不重试），检索平滑走纯词法快路。可通过进程上下文环境变量 `RUNWEAVE_EXPERIENCE_MODEL_DIR` 显式指定预置模型目录（供确定性离线验收与评测使用）。

3. **Worker 启动、生命周期与全链路打包清单**：
   - Worker 入口解析对齐 [`SessionSearchService`](../../backend/src/session-search/service.ts) 既有模式：
     - 源码开发态（`.ts`）：通过 `tsx/cjs` eval 加载 `./embedding-worker.ts`；
     - 编译态（`.js`）：加载 `./embedding-worker.js`；
     - 打包发布态（`.cjs`）：加载同级 `./experience-embedding-worker.cjs`，并从同级 `ort-wasm/` 目录定位 `ort-wasm-simd-threaded.wasm`（及配套 `.mjs` glue 文件）。
   - **生命周期登记（遵循 [`backend/AGENTS.md`](../../backend/AGENTS.md)）**：`createExperienceLearning` 创建 `ExperienceEmbeddingRuntime` 并注入 `ExperienceService`；在 [`runtime-services.ts`](../../backend/src/bootstrap/runtime-services.ts) 立即执行 `resources.defer("experience-embedding", () => experienceEmbedding.dispose())`（位于 `experience-learning` 旁），`dispose()` 先置 `closing = true` 停止后台增量索引队列、拒绝新请求，再调用 [`finishWorkerShutdown`](../../backend/src/utils/worker-shutdown.ts) 优雅退出 Worker 后才释放存储。
   - **必须同步登记 `experience-embedding-worker.cjs` 与 `ort-wasm/` 资产的 7 处打包文件**：
     1. [`scripts/release/build-backend.mjs`](../../scripts/release/build-backend.mjs)：esbuild 入口列表新增 `["backend/src/experience/embedding-worker.ts", "experience-embedding-worker.cjs"]`，并将 `onnxruntime-web/dist/ort-wasm-simd-threaded.{wasm,mjs}` 拷贝至 `backendDir/ort-wasm/`。
     2. [`electron/scripts/bundle.mjs`](../../electron/scripts/bundle.mjs)：新增 `experience-embedding-worker.cjs` 构建产物与 `ort-wasm/` 拷贝。
     3. [`electron/electron-builder.yml`](../../electron/electron-builder.yml)：`extraResources` 的 `dist/backend` `filter` 新增 `"experience-embedding-worker.cjs"` 与 `"ort-wasm/**/*"`。
     4. [`electron/scripts/finalize-better-sqlite3-runtime.mjs`](../../electron/scripts/finalize-better-sqlite3-runtime.mjs)：运行时清单包含 `experience-embedding-worker.cjs`。
     5. [`electron/src/activity/runtime-release.ts`](../../electron/src/activity/runtime-release.ts)：组件校验列表同步登记。
     6. [`scripts/electron/dist-retry.mjs`](../../scripts/electron/dist-retry.mjs)：打包产物完整性核对列表同步登记。
     7. [`scripts/release/build-runtime.mjs`](../../scripts/release/build-runtime.mjs)：存在性断言新增 `experience-embedding-worker.cjs`。

### 3.4 配置项治理合约

- 在 [`packages/shared/src/configuration/fields.ts`](../../packages/shared/src/configuration/fields.ts) 的 `knowledge` 域新增字段：
  - `path`: `"knowledge.experience.semanticSearch"`
  - `type`: `"boolean"`，`domain`: `"knowledge"`，`sensitive`: `false`，`remote`: `false`，`apply`: `"reload"`
  - `description`: `"启用经验检索的本地轻量语义向量召回与混合重排（模型未就绪时自动回退词法检索）"`
  - `environmentKeys`: `[]`，`owner`: `"backend/experience"`，`scope`: `"instance"`，`storage`: `"settings.yaml"`
  - `default`: `{ "value": true }`，`migrationSources`: `["new-field:no-legacy-source"]`
- 所有新增的 `settingText("knowledge.experience.semanticSearch")` 及测试用 `process.env.RUNWEAVE_EXPERIENCE_MODEL_DIR` 访问点必须同步登记进 [`scripts/quality/configuration-accesses.json`](../../scripts/quality/configuration-accesses.json)，并运行 `pnpm configuration:docs` 更新自动生成的配置参考文档。

---

## 4. 文件修改与新建范围清单

|  操作  | 文件路径                                                                                                        | 职责说明                                                                                                        |
| :----: | :-------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------- |
|  修改  | `backend/package.json` + `pnpm-lock.yaml`                                                                       | 新增 `onnxruntime-web` 依赖                                                                                     |
|  修改  | `packages/shared/src/configuration/fields.ts`                                                                   | 注册 `knowledge.experience.semanticSearch` 配置元数据                                                           |
|  修改  | `scripts/quality/configuration-accesses.json` + 配置生成文档                                                    | 登记新增配置/环境变量访问签名并同步配置参考文档                                                                 |
|  修改  | `backend/src/experience/proactive-format.ts`                                                                    | 修复 `PASTED_REVIEW_FINDING_RE` 中文词边界，扩展技能直调模板识别                                                |
|  新建  | `backend/src/experience/query-understanding.ts`                                                                 | 排障意图分类器与非稀释领域双语概念扩展（产出 `rawQuery` / `expandedQuery`）                                     |
|  新建  | `backend/src/experience/wordpiece-tokenizer.ts`                                                                 | 纯 TS 标准 BERT WordPiece 分词器（读取 `vocab.txt`，支持中英混合与子词切分）                                    |
|  新建  | `backend/src/experience/embedding-model-manager.ts`                                                             | 模型本地缓存解析、SHA-256 校验、原子懒下载与失败冷却退避                                                        |
|  新建  | `backend/src/experience/embedding-protocol.ts`                                                                  | 主线程与 Embedding Worker 间的强类型 RPC 消息定义                                                               |
|  新建  | `backend/src/experience/embedding-worker.ts`                                                                    | 独立 Worker 线程：加载 `onnxruntime-web/wasm`、执行 Query / Batch 向量推理与 `[CLS]` L2 归一化                  |
|  新建  | `backend/src/experience/embedding-runtime.ts`                                                                   | Worker 生命周期管理、`120 ms` 查询超时保护、后台增量向量回填调度与内存 `Float32Array` 缓存                      |
|  修改  | `backend/src/experience/storage.ts`                                                                             | 新增 `experience_embeddings` 表读写、版本列举与孤儿清理方法                                                     |
|  修改  | `backend/src/experience/fts-index.ts`                                                                           | 升级 `evaluateHybridSearch`：前置有效池与替代映射、精确词法快路、双路 RRF(`k=20`) 融合及结构-语义双通道拒答门禁 |
|  修改  | `backend/src/experience/service.ts`                                                                             | 接入 `ExperienceEmbeddingRuntime`，在 `save` / `reviewCandidate` / 快照刷新时触发异步增量向量同步               |
|  修改  | `backend/src/experience/bootstrap.ts` + `backend/src/bootstrap/runtime-services.ts`                             | 装配 `ExperienceEmbeddingRuntime` 并在 `ResourceScope` 登记幂等关闭                                             |
|  修改  | 第 3.3 节所列 7 个打包脚本与 `electron-builder.yml`                                                             | 打包 `experience-embedding-worker.cjs` 与 `ort-wasm/` 运行时文件                                                |
|  新建  | `scripts/verify/experience/hybrid-semantic-retrieval.mts`                                                       | 隔离临时库端到端验证脚本（覆盖精确快路、口语/跨语言召回、同模块非排障拒答、Fail-Open 降级与延迟预算）           |
|  修改  | `evals/suites/experience-memory/cases/replay-corpus.json` + `replay-retrieval.ts` + `cases/live-scenarios.yaml` | 扩充口语/跨语言语义正样本与同模块适用性混淆负样本回放评测                                                       |
|  修改  | `docs/cli/experience-cli.md`                                                                                    | 同步混合检索、降级边界与配置开关活文档说明                                                                      |
| 已更新 | `docs/testing/experience/active-self-evolution.testplan.yaml`                                                   | 新增 `EXPACTIVE-010`（语义混合召回与拒答）与 `EXPACTIVE-011`（Fail-Open 词法降级与恢复）                        |

---

## 5. 分阶段实施任务与逐阶段验证

### 任务 1：配置注册、Query Understanding 修复与双查询扩展

- [ ] 在 `packages/shared/src/configuration/fields.ts` 注册 `knowledge.experience.semanticSearch`。
- [ ] 修复 `backend/src/experience/proactive-format.ts` 的 `PASTED_REVIEW_FINDING_RE` 中文边界与技能调用过滤。
- [ ] 新建 `backend/src/experience/query-understanding.ts`，实现 `< 0.2 ms` 排障意图门禁与双语概念扩展，返回 `{ isDiagnosticIntent, rawQuery, expandedQuery }`。
- **阶段验证**：运行 `pnpm configuration:docs && pnpm configuration:check && pnpm --filter @runweave/backend typecheck`，确认退出码为 `0`。

### 任务 2：SQLite 向量表扩展与纯 TS WordPiece + ONNX WASM Worker

- [ ] 安装 `onnxruntime-web`，实现 `wordpiece-tokenizer.ts`、`embedding-model-manager.ts`、`embedding-protocol.ts`、`embedding-worker.ts` 与 `embedding-runtime.ts`。
- [ ] 在 `backend/src/experience/storage.ts` 实现 `ensureEmbeddingsTable()`、`listEmbeddingRevisions(modelId)`、`loadEmbeddings(modelId)`、`upsertEmbeddings(...)` 与 `deleteEmbeddings(ids)`（全部通过短同步事务写入，不长持 SQLite 锁）。
- [ ] 确保 `ExperienceEmbeddingRuntime` 在模型未就绪时 `queryVector()` 立即返回 `null`（0 等待），就绪后单次查询设置 `120 ms` 超时定时器并在 `dispose()` 时通过 `finishWorkerShutdown` 回收 Worker。
- **阶段验证**：在隔离临时目录运行 `pnpm --filter @runweave/backend typecheck` 与 `pnpm backend:verify-lifecycle`，确认生命周期启停无句柄泄漏、无未登记资源。

### 任务 3：前置有效性过滤、双路 RRF(`k=20`) 与结构语义双通道门禁接入

- [ ] 升级 `backend/src/experience/fts-index.ts` 与 `service.ts`：
  - 前置计算有效记录集合与 `retired -> supersededBy`（最多 3 跳）目标映射；
  - 优先执行 `rawQuery` 精确词法快路，满足短路条件直接返回；
  - 快路未饱和且获得 `queryEmbedding` 时，对有效池执行 `FTS5 BM25 Top 20` 与 `Embedding Top 20` 的 `RRF(k=20)` 融合，按第 3.1 节综合得分公式 $S(d)$ 与双通道锚点/阈值门禁筛选 `Top 0..2`；
  - 在 `save()`、`reviewCandidate()` 与快照首次加载发现缺失向量时，非阻塞触发后台增量向量同步，完成后刷新内存快照缓存。
- [ ] 在 `bootstrap.ts` 与 `runtime-services.ts` 完成装配与 `resources.defer` 关闭登记，更新 `scripts/quality/configuration-accesses.json`。
- **阶段验证**：
  - 运行 `env -u RUNWEAVE_ACTIVITY_WORKER_ENTRY -u RUNWEAVE_EVOLUTION_WORKER_ENTRY -u RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR -u RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING pnpm --filter @runweave/backend exec tsx ../scripts/verify/experience/active-self-evolution.mts`；
  - 运行新建的 `scripts/verify/experience/hybrid-semantic-retrieval.mts`，验证模型缺失时词法快路 100% 正常、模型就绪后无符号口语/跨语言查询命中且同模块新需求查询返回 0 条。

### 任务 4：7 处打包链路对齐与构建产物校验

- [ ] 按第 3.3 节清单更新 `build-backend.mjs`、`electron/scripts/bundle.mjs`、`electron/electron-builder.yml`、`finalize-better-sqlite3-runtime.mjs`、`runtime-release.ts`、`dist-retry.mjs` 与 `build-runtime.mjs`。
- **阶段验证**：运行 `pnpm server:build`（或 `pnpm backend:release`），检查产物目录存在 `experience-embedding-worker.cjs` 与 `ort-wasm/ort-wasm-simd-threaded.wasm`，并在打包后 CJS 入口验证 Worker 正常握手与优雅关闭。

### 任务 5：`experience-memory` 评测集扩充、文档同步与全门禁回归

- [ ] 在 `evals/suites/experience-memory/` 中补充口语症状改写/中英跨语言正样本组与同模块适用性混淆负样本组（保持生产克隆库只读不污染），更新 [`docs/cli/experience-cli.md`](../cli/experience-cli.md)。
- **阶段验证**：运行第 6 节全部门禁命令并核对指标达标。

---

## 6. 验收标准与验证命令

### 6.1 量化与行为验收红线

1. **零官方回归**：`experience-memory` 既有 247 项回放用例 **100% 通过**，既有 50 题精确正样本 `Recall@2 = 100%`，既有 90 题日常与线上同域负样本误注入率 **`= 0.0%`**，5 题记忆投毒拦截率 **`= 100%`**。
2. **语义召回与抗混淆增益**：新增无内部符号的口语/跨语言语义难例组 `Recall@2 >= 65%`（现网基线 `0%`），新增同模块新功能/常规修改混淆负样本误注入率 **`<= 7%`**。
3. **性能与主线程保护**：活跃查询 Hook 延迟 **P50 `<= 35 ms`、P95 `<= 100 ms`**（硬断言 `<= 150 ms`），冷启动 `SessionStart <= 250 ms`，主线程 `eventLoopMax <= 250 ms`。
4. **Fail-Open 降级**：设置 `knowledge.experience.semanticSearch = false` 或指向空离线模型目录时，检索不抛错、不超时（`< 25 ms`），既有精确题仍 100% 通过。
5. **配套测试计划**：满足 [`docs/testing/experience/active-self-evolution.testplan.yaml`](../testing/experience/active-self-evolution.testplan.yaml)（含新增 `EXPACTIVE-010`、`EXPACTIVE-011`）与 [`docs/testing/experience/ordinary-session.testplan.yaml`](../testing/experience/ordinary-session.testplan.yaml) 全部契约。

### 6.2 必跑自动化验证命令清单

```bash
# 1. 静态类型、架构边界、配置门禁、零单测门禁与文档校验
pnpm configuration:docs:check
pnpm configuration:check
pnpm --filter @runweave/backend typecheck
pnpm --filter @runweave/backend lint
pnpm eval:typecheck
pnpm eval:integrity
pnpm architecture:check
pnpm quality:no-unit-tests
pnpm testplan:validate docs/testing/experience/active-self-evolution.testplan.yaml
pnpm docs:check

# 2. Backend 生命周期与经验子系统专项脚本验证（清除安装态继承的 Worker/SQLite 环境变量）
env -u RUNWEAVE_ACTIVITY_WORKER_ENTRY -u RUNWEAVE_EVOLUTION_WORKER_ENTRY \
    -u RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR -u RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING \
    pnpm backend:verify-lifecycle

env -u RUNWEAVE_ACTIVITY_WORKER_ENTRY -u RUNWEAVE_EVOLUTION_WORKER_ENTRY \
    -u RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR -u RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING \
    pnpm --dir backend exec tsx ../scripts/verify/experience/hybrid-semantic-retrieval.mts

# 3. AI Harness 全量 experience-memory 回放评测（克隆真实生产库验证召回、误报与 150ms 延迟护栏）
env -u RUNWEAVE_ACTIVITY_WORKER_ENTRY -u RUNWEAVE_EVOLUTION_WORKER_ENTRY \
    -u RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR -u RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING \
    pnpm eval:run -- --suite experience-memory --mode replay --skip-judge --json
```

**失败判定**：任一命令退出码非 `0`、`summary.overallPassed !== true`、`vetoTriggered === true`、`falseInjectionRate > 0`（官方回归集）或生产库指纹校验 `untouched !== true` 均判为未通过。

---

## 7. 高风险点与回滚预案

| 风险点                                      | 影响                                        | 缓解与回滚措施                                                                                                                                                                                      |
| :------------------------------------------ | :------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **内网/离线机器首次运行无法下载 ONNX 模型** | 若同步等待下载会拖慢或卡死 Hook             | 模型下载严格在后台异步进行，连接超时 `5s` + `10 分钟` 退避；未就绪期间 `queryVector()` 0ms 返回 `null`，自动走纯 FTS5 词法快路。                                                                    |
| **打包态 CJS 路径下 `.wasm` 定位失败**      | `onnxruntime-web` 报 `ERR_MODULE_NOT_FOUND` | 统一打包至 `experience-embedding-worker.cjs` 同级 `ort-wasm/` 目录，并使用 `pathToFileURL(wasmDir).href` 显式设置 `ort.env.wasm.wasmPaths`；任何加载异常捕获后置 `failed = true` 自动降级词法检索。 |
| **多仓库/大批历史记录首次回填占满 CPU**     | 影响终端响应流畅度                          | 仅在独立单线程 Worker（`numThreads = 1`）内按批（每批 8 条、`setImmediate` 让出时间片）渐进回填，且仅回填 `state === "active"` 未过期记录（跳过半数已过期/退役记录）。                              |
| **线上突发语义误召回需紧急止血**            | 注入无关经验干扰 Agent                      | 支持通过 `knowledge.experience.semanticSearch: false` 热重载（`apply: reload`）或 `RUNWEAVE_EXPERIENCE_PROACTIVE=false` 秒级切回纯词法/关闭状态，无需重启或迁移数据库。                             |
