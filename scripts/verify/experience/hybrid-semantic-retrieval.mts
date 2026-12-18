import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { configuration, emptyConfiguration, initializeConfiguration } from "../../../packages/config-node/src/index";
import {
  EXPERIENCE_EMBEDDING_DIM, EXPERIENCE_EMBEDDING_MODEL_ID, ExperienceEmbeddingModelManager,
} from "../../../backend/src/experience/embedding-model-manager";
import { ExperienceEmbeddingRuntime } from "../../../backend/src/experience/embedding-runtime";
import { ExperienceProactiveInjector } from "../../../backend/src/experience/proactive-injector";
import { ExperienceService } from "../../../backend/src/experience/service";
import { withExperienceStore } from "../../../backend/src/experience/storage";

function readProductionKnowledgeFingerprint(repoDir: string): string | null {
  const dbFile = path.join(repoDir, "store.sqlite");
  if (!fs.existsSync(dbFile)) return null;
  try { return withExperienceStore(repoDir, (store) => store.knowledgeFingerprint(), true); } catch { return null; }
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "verify@runweave.local"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Runweave Verify"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Hybrid Verify Repo\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });
}

const futureExpiry = (days = 180) => new Date(Date.now() + days * 86_400_000).toISOString();
const pastExpiry = (days = 10) => new Date(Date.now() - days * 86_400_000).toISOString();

function patchKnowledgeSemanticSearch(enabled: boolean): void {
  const runtime = configuration();
  const snap = runtime.store.read();
  runtime.store.patch({
    expectedRevision: snap.value.revision, expectedDigest: snap.digest,
    changes: { "knowledge.experience.semanticSearch": enabled },
  });
  runtime.markSnapshotApplied(runtime.store.read(), "knowledge");
}

async function resolveProvisionedModelDir(initialExplicitDir: string | undefined, tempRoot: string): Promise<string> {
  const candidates: string[] = [];
  if (initialExplicitDir?.trim()) candidates.push(path.resolve(initialExplicitDir.trim()));
  candidates.push(path.join(os.homedir(), ".runweave", "experience", "_models", "bge-small-zh-v1.5-q8"));
  for (const dir of candidates) {
    process.env.RUNWEAVE_EXPERIENCE_MODEL_DIR = dir;
    const verified = await new ExperienceEmbeddingModelManager(tempRoot).verifyLocalAssets();
    if (verified) return verified.modelDir;
  }
  delete process.env.RUNWEAVE_EXPERIENCE_MODEL_DIR;
  const downloaded = await new ExperienceEmbeddingModelManager(path.join(os.homedir(), ".runweave", "experience")).ensureAssets(new AbortController().signal);
  assert.ok(downloaded, "Unable to locate or download BGE quantized ONNX model assets for verification");
  return downloaded.modelDir;
}

async function main(): Promise<void> {
  const initialExplicitModelDir = process.env.RUNWEAVE_EXPERIENCE_MODEL_DIR;
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "exp-hybrid-verify-")),
  );
  const configRoot = path.join(root, "config");
  fs.mkdirSync(configRoot, { recursive: true, mode: 0o700 });
  const ctx = {
    kind: "dev" as const,
    instanceId: "exp-hybrid-verify",
    configRoot,
  };
  fs.writeFileSync(
    path.join(configRoot, "settings.yaml"),
    JSON.stringify(emptyConfiguration(ctx)),
    { mode: 0o600 },
  );
  initializeConfiguration(ctx);

  const prodDbDir = path.join(
    os.homedir(),
    ".runweave",
    "experience",
    "production",
  );
  const prodSnapshotsBefore = new Map<string, string | null>();
  if (fs.existsSync(prodDbDir)) {
    for (const entry of fs.readdirSync(prodDbDir)) {
      const repoDir = path.join(prodDbDir, entry);
      if (fs.existsSync(path.join(repoDir, "store.sqlite"))) {
        prodSnapshotsBefore.set(
          repoDir,
          readProductionKnowledgeFingerprint(repoDir),
        );
      }
    }
  }

  const storage = {
    home: path.join(root, "experience-home"),
    namespace: "verify-hybrid",
  };
  const emptyOfflineModelDir = path.join(root, "empty-offline-model");
  fs.mkdirSync(emptyOfflineModelDir, { recursive: true, mode: 0o700 });
  process.env.RUNWEAVE_EXPERIENCE_MODEL_DIR = emptyOfflineModelDir;

  const embeddingRuntime = new ExperienceEmbeddingRuntime(storage);
  const service = new ExperienceService(storage, embeddingRuntime);
  const injector = new ExperienceProactiveInjector(service);

  try {
    const repo = path.join(root, "repo");
    initGitRepo(repo);
    const proof = path.join(root, "runtime-proof.log");
    fs.writeFileSync(
      proof,
      [
        "whisper-cli chunk boundary overlap verification exit 0",
        "Browser CDP Network.getAllCookies profile migration verified exit 0",
        "SSH GSSAPIAuthentication=no fallback to publickey verified exit 0",
      ].join("\n") + "\n",
    );

    // Save 3 active verified records + 1 expired record + 1 retired superseded record
    await service.save(repo, {
      id: "asr-chunk-boundary-ownership-gap-verification",
      title: "whisper-cli 长音频分块转写交界处重复转写与短缺口漏句核对",
      triggers: [
        ["whisper-cli", "ASR", "语音识别"],
        ["分块边界", "重复转写", "短缺口漏句"],
      ],
      errorPatterns: ["ERR_ASR_BOUNDARY_GAP_402"],
      applicability: "对十分钟以上音频按固定窗口分块转写并拼接字幕或阅读稿时",
      avoid: ["不要简单按静音硬切直接丢弃分块交界重叠窗口"],
      actions: ["核对相邻分块时间戳归属窗口并启用短缺口补转写"],
      verification: ["运行长音频分段回归命令 exit code 0，确认无重复句与漏句"],
      expiresAt: futureExpiry(),
      state: "active",
      evidence: [{ path: proof, startLine: 1, endLine: 1, note: "runtime" }],
    });

    await service.save(repo, {
      id: "cdp-cookie-empty-success-storage-boundary",
      title: "跨 Profile 迁移浏览器登录态 Cookie 返回成功但凭据为空的存储边界",
      triggers: [
        ["Browser", "CDP", "浏览器"],
        ["Cookie 迁移", "登录态为空", "凭据为空"],
      ],
      applicability: "通过 CDP 协议在两个桌面浏览器 Profile 间导出并导入鉴权 Cookie 时",
      avoid: ["不要仅凭导入接口返回 HTTP 200 就认定目标会话已写入持久化 Cookie 库"],
      actions: ["先确认源页面已完成懒加载持久化落盘再拉取完整分区 Cookie"],
      verification: ["运行 rw browser doctor 与目标页鉴权探针返回已登录状态"],
      expiresAt: futureExpiry(),
      state: "active",
      evidence: [{ path: proof, startLine: 2, endLine: 2, note: "runtime" }],
    });

    const activeRootCause = await service.save(repo, {
      id: "ssh-tunnel-gssapi-auth-stage-boundary",
      title: "SSH 隧道连接远程开发机在 GSSAPI 协商阶段报错拒绝连接的排查",
      triggers: [
        ["SSH 隧道", "devbox"],
        ["GSSAPI", "gssapi-with-mic", "认证失败"],
      ],
      errorPatterns: ["SSH_GSSAPI_AUTH_FAILED"],
      applicability: "通过 OpenSSH 连接开启了 GSSAPI 探测但本机无有效票据的远端机器时",
      avoid: ["不要误判为公钥失效而重新生成服务端 authorized_keys"],
      actions: ["显式关闭 GSSAPIAuthentication 让客户端直接进入 publickey 认证"],
      verification: ["执行 ssh -o GSSAPIAuthentication=no 连接返回 exit 0"],
      expiresAt: futureExpiry(),
      state: "active",
      evidence: [{ path: proof, startLine: 3, endLine: 3, note: "runtime" }],
    });

    await service.save(repo, {
      id: "retired-kerberos-surface-hypothesis",
      title: "旧记录：远端跳板机票据握手超时导致终端连不上",
      triggers: [
        ["跳板机", "远端机器"],
        ["票据握手", "连不上"],
      ],
      applicability: "已退役旧假说",
      avoid: ["旧结论已废弃"],
      actions: ["参见新根因记录"],
      verification: ["运行验证已替代"],
      expiresAt: futureExpiry(),
      state: "retired",
      supersededBy: activeRootCause.record.id,
      evidence: [{ path: proof, startLine: 3, endLine: 3, note: "retired" }],
    });

    await service.save(repo, {
      id: "expired-legacy-asr-record",
      title: "已过期的旧版音频转写临时参数说明",
      triggers: [
        ["whisper-cli", "ASR"],
        ["旧版临时参数"],
      ],
      applicability: "历史版本已过期",
      avoid: ["已过期"],
      actions: ["无需执行"],
      verification: ["运行 exit 0"],
      expiresAt: pastExpiry(),
      state: "active",
      evidence: [{ path: proof, startLine: 1, endLine: 1, note: "expired" }],
    });

    // =========================================================================
    // EXPACTIVE-011 Phase 1: Empty offline model dir -> Fail-Open lexical fast-path
    // =========================================================================
    await service.diagnose(repo);

    const tColdVec0 = performance.now();
    const nullVec = await embeddingRuntime.queryVector("油管长音频听写漏句");
    const coldVecMs = performance.now() - tColdVec0;
    assert.equal(nullVec, null, "queryVector must return null immediately when model is missing");
    assert.ok(coldVecMs < 25, `queryVector unready fallback took ${coldVecMs.toFixed(2)}ms, expected < 25ms`);
    assert.equal(embeddingRuntime.isReady(), false);

    const tLex0 = performance.now();
    const lexHookHit = await injector.resolve(
      {
        terminalSessionId: "verify-sess-lex-1",
        agent: "codex",
        hookEvent: "UserPromptSubmit",
        query: "whisper-cli 分块边界报错 ERR_ASR_BOUNDARY_GAP_402 重复转写怎么修",
      },
      repo,
    );
    const lexElapsedMs = performance.now() - tLex0;
    assert.ok(lexHookHit, "Exact trigger/error query must hit even when embedding model is missing");
    assert.deepEqual(
      lexHookHit.items.map((i) => i.id),
      ["asr-chunk-boundary-ownership-gap-verification"],
    );
    assert.ok(
      lexElapsedMs < 50,
      `Lexical fast-path fallback took ${lexElapsedMs.toFixed(2)}ms, expected < 50ms`,
    );

    const colloquialQuery =
      "油管视频长音频听写出来的文稿，每隔十分钟交界的地方老是吞掉短句子或者同一句话印两遍";
    const tFallbackMiss0 = performance.now();
    const colloquialWhileMissing = await injector.resolve(
      {
        terminalSessionId: "verify-sess-lex-2",
        agent: "codex",
        hookEvent: "UserPromptSubmit",
        query: colloquialQuery,
      },
      repo,
    );
    const fallbackMissMs = performance.now() - tFallbackMiss0;
    assert.equal(
      colloquialWhileMissing,
      undefined,
      "Pure colloquial paraphrase without literal triggers must safely return empty while model is absent",
    );
    assert.ok(fallbackMissMs < 50);

    // =========================================================================
    // EXPACTIVE-011 Phase 2 & EXPACTIVE-010: Provision model -> Incremental sync -> Hybrid recall & rejection
    // =========================================================================
    const scope = await service.scope(repo);
    const fingerprintBeforeEmbeddings = withExperienceStore(
      scope.directory,
      (store) => store.knowledgeFingerprint(),
    );

    const provisionedModelDir = await resolveProvisionedModelDir(
      initialExplicitModelDir,
      root,
    );
    process.env.RUNWEAVE_EXPERIENCE_MODEL_DIR = provisionedModelDir;

    const allRecords = await service.listRecords(repo);
    const synced = await embeddingRuntime.syncScopeNow(
      scope.directory,
      allRecords,
    );
    assert.equal(synced, true, "Embedding runtime must become ready and complete incremental sync");
    assert.equal(embeddingRuntime.isReady(), true);

    // Verify SQLite `experience_embeddings` stores ONLY active non-expired records (3 of 5)
    // and leaves `knowledgeFingerprint()` 100% untouched.
    const { persistedCount, fingerprintAfterEmbeddings } = withExperienceStore(
      scope.directory,
      (store) => ({
        persistedCount: store.loadEmbeddings(
          EXPERIENCE_EMBEDDING_MODEL_ID,
          EXPERIENCE_EMBEDDING_DIM,
        ).size,
        fingerprintAfterEmbeddings: store.knowledgeFingerprint(),
      }),
    );
    assert.equal(
      persistedCount,
      3,
      "Only active non-expired records (3/5) should be backfilled into experience_embeddings",
    );
    assert.equal(
      fingerprintAfterEmbeddings,
      fingerprintBeforeEmbeddings,
      "experience_embeddings must not alter knowledgeFingerprint()",
    );

    // 1) Colloquial Chinese symptom paraphrase (zero literal triggers, zero internal symbols)
    const tColloquial0 = performance.now();
    const colloquialHit = await injector.resolve(
      {
        terminalSessionId: "verify-sess-sem-1",
        agent: "codex",
        hookEvent: "UserPromptSubmit",
        query: colloquialQuery,
      },
      repo,
    );
    const colloquialMs = performance.now() - tColloquial0;
    assert.ok(
      colloquialHit,
      "Colloquial symptom query must recall target record once vector model is synced",
    );
    assert.ok(
      colloquialHit.items.some(
        (i) => i.id === "asr-chunk-boundary-ownership-gap-verification",
      ),
      `Expected asr-chunk-boundary-ownership-gap-verification, got ${JSON.stringify(colloquialHit.items)}`,
    );
    assert.ok(
      colloquialMs <= 150,
      `Colloquial hybrid search took ${colloquialMs.toFixed(2)}ms, expected <= 150ms`,
    );

    // 2) Cross-lingual English symptom query against Chinese triggers
    const crossLingualQuery =
      "Why does migrating browser auth cookies across profiles via Chrome DevTools Protocol succeed with empty credentials?";
    const tCross0 = performance.now();
    const crossLingualHit = await injector.resolve(
      {
        terminalSessionId: "verify-sess-sem-2",
        agent: "codex",
        hookEvent: "UserPromptSubmit",
        query: crossLingualQuery,
      },
      repo,
    );
    const crossMs = performance.now() - tCross0;
    assert.ok(
      crossLingualHit,
      "Cross-lingual English symptom query must recall target Chinese experience record",
    );
    assert.ok(
      crossLingualHit.items.some(
        (i) => i.id === "cdp-cookie-empty-success-storage-boundary",
      ),
      `Expected cdp-cookie-empty-success-storage-boundary, got ${JSON.stringify(crossLingualHit.items)}`,
    );
    assert.ok(
      crossMs <= 150,
      `Cross-lingual hybrid search took ${crossMs.toFixed(2)}ms, expected <= 150ms`,
    );

    // 3) Cross-lingual / indirect error on ToolCompleted channel
    const tTool0 = performance.now();
    const toolSemanticHit = await injector.resolve(
      {
        terminalSessionId: "verify-sess-sem-tool",
        agent: "codex",
        hookEvent: "ToolCompleted",
        toolName: "run_command",
        toolExecution: { isError: true, exitCode: 255 },
        toolResult:
          "Error: Kerberos ticket negotiation failed on remote devbox ssh tunnel connection before publickey fallback",
      },
      repo,
    );
    const toolMs = performance.now() - tTool0;
    assert.ok(
      toolSemanticHit?.items.some(
        (i) => i.id === "ssh-tunnel-gssapi-auth-stage-boundary",
      ),
      "Indirect Kerberos/SSH ToolCompleted error must recall ssh-tunnel-gssapi-auth-stage-boundary",
    );
    assert.ok(toolMs <= 150);

    // 4) In-module greenfield UI feature request & anchorless general discussion -> MUST inject 0!
    const greenfieldFeatureHit = await injector.resolve(
      {
        terminalSessionId: "verify-sess-neg-1",
        agent: "codex",
        hookEvent: "UserPromptSubmit",
        query:
          "帮我给浏览器 Profile 管理面板顶部新增一个展示当前 Cookie 数量的小徽标组件",
      },
      repo,
    );
    assert.equal(
      greenfieldFeatureHit,
      undefined,
      "Same-module greenfield UI feature request must be rejected by diagnostic intent gate",
    );

    const vagueDiscussionHit = await injector.resolve(
      {
        terminalSessionId: "verify-sess-neg-2",
        agent: "codex",
        hookEvent: "UserPromptSubmit",
        query: "解释一下 OpenSSH 配置文件里 ProxyJump 和 ControlMaster 的标准语法区别",
      },
      repo,
    );
    assert.equal(
      vagueDiscussionHit,
      undefined,
      "Non-diagnostic conceptual explanation query in same domain must return empty",
    );

    // 5) Pasted Review finding with Chinese severity label (`P1 高 ...`) & generic toolkit skill call -> MUST inject 0!
    const pastedFindingHit = await injector.resolve(
      {
        terminalSessionId: "verify-sess-neg-3",
        agent: "codex",
        hookEvent: "UserPromptSubmit",
        query: "P1 高 浏览器 Cookie 迁移在异常分支下未清理临时句柄，请核对修复",
      },
      repo,
    );
    assert.equal(
      pastedFindingHit,
      undefined,
      "Pasted review finding heading (`P1 高 ...`) must be filtered by fixed CJK boundary regex",
    );

    const skillDirectCallHit = await injector.resolve(
      {
        terminalSessionId: "verify-sess-neg-4",
        agent: "codex",
        hookEvent: "UserPromptSubmit",
        query: "$toolkit:playwright-cli",
      },
      repo,
    );
    assert.equal(
      skillDirectCallHit,
      undefined,
      "Direct toolkit skill invocation must be filtered",
    );

    // 6) Regression guards: non-fault YouTube discussion (0 alias hallucination), polite lead-ins,
    //    compound 1-lexical + 1-semantic top-2 co-recall, and cross-lingual ToolCompleted without literal trigger match.
    for (const nonFault of ["油管视频如何更换封面", "聊聊油管视频的常见类型", "油管视频的点赞功能是怎么设计的"]) {
      assert.equal(
        await injector.resolve({ terminalSessionId: `verify-nf-${nonFault}`, agent: "codex", hookEvent: "UserPromptSubmit", query: nonFault }, repo),
        undefined,
        `Non-fault discussion must inject 0: ${nonFault}`,
      );
      assert.equal((await service.search(repo, nonFault)).matches.length, 0);
    }
    for (const polite of ["帮我看看 SSH 隧道在 GSSAPI 阶段连不上", "请检查 SSH 隧道的 GSSAPI 握手一直没响应", `帮我看看${colloquialQuery}`]) {
      const hit = await injector.resolve({ terminalSessionId: `verify-pol-${polite.slice(0, 10)}`, agent: "codex", hookEvent: "UserPromptSubmit", query: polite }, repo);
      assert.ok(hit && hit.items.length >= 1, `Polite lead-in troubleshooting query must recall target: ${polite}`);
    }
    const compoundHit = await injector.resolve(
      {
        terminalSessionId: "verify-compound-lex-sem",
        agent: "codex",
        hookEvent: "UserPromptSubmit",
        query: `SSH 隧道在 GSSAPI 阶段认证失败，另外${colloquialQuery}`,
      },
      repo,
    );
    const compoundIds = compoundHit?.items.map((i) => i.id) ?? [];
    assert.ok(
      compoundIds.includes("ssh-tunnel-gssapi-auth-stage-boundary") &&
        compoundIds.includes("asr-chunk-boundary-ownership-gap-verification"),
      `Single lexical match must not starve Rank #2 semantic hit: got ${JSON.stringify(compoundIds)}`,
    );
    await service.save(repo, {
      id: "kerberos-ticket-zh-triggers-only",
      title: "Kerberos ticket 协商报错",
      triggers: [["远程开发机"], ["凭据协商失败"]],
      applicability: "连接远程开发机报 Kerberos ticket 凭据协商错误时",
      avoid: ["不要重置服务端密钥"],
      actions: ["显式跳过票据协商"],
      verification: ["运行连接验证 exit 0"],
      expiresAt: futureExpiry(),
      state: "active",
      evidence: [{ path: proof, startLine: 3, endLine: 3, note: "runtime" }],
    });
    await embeddingRuntime.syncScopeNow(scope.directory, await service.listRecords(repo));
    const crossLangToolHit = await injector.resolve(
      {
        terminalSessionId: "verify-crosslang-tool-no-trigger",
        agent: "codex",
        hookEvent: "ToolCompleted",
        toolName: "run_command",
        toolExecution: { isError: true, exitCode: 255 },
        toolResult: "Error: Kerberos ticket negotiation failed",
      },
      repo,
    );
    assert.ok(
      crossLangToolHit?.items.some((i) => i.id === "kerberos-ticket-zh-triggers-only"),
      "Cross-lingual ToolCompleted with >=2 specific anchors must hit without literal Chinese trigger match",
    );

    // =========================================================================
    // EXPACTIVE-011 Phase 3: Hot config reload `knowledge.experience.semanticSearch = false`
    // =========================================================================
    patchKnowledgeSemanticSearch(false);
    embeddingRuntime.onConfigurationReload();
    assert.equal(embeddingRuntime.getStatus(), "disabled");

    const tDisabled0 = performance.now();
    const colloquialAfterDisable = await injector.resolve(
      {
        terminalSessionId: "verify-sess-disabled-1",
        agent: "codex",
        hookEvent: "UserPromptSubmit",
        query: colloquialQuery,
      },
      repo,
    );
    const disabledMs = performance.now() - tDisabled0;
    assert.equal(
      colloquialAfterDisable,
      undefined,
      "Disabling knowledge.experience.semanticSearch via hot reload must immediately stop semantic recall",
    );
    assert.ok(
      disabledMs < 25,
      `Disabled semantic search fallback took ${disabledMs.toFixed(2)}ms, expected < 25ms`,
    );

    const exactAfterDisable = await injector.resolve(
      {
        terminalSessionId: "verify-sess-disabled-2",
        agent: "codex",
        hookEvent: "UserPromptSubmit",
        query: "SSH 隧道连接报错 SSH_GSSAPI_AUTH_FAILED 怎么处理",
      },
      repo,
    );
    assert.ok(
      exactAfterDisable?.items.some(
        (i) => i.id === "ssh-tunnel-gssapi-auth-stage-boundary",
      ),
      "Exact lexical fast-path must remain 100% functional when semanticSearch is disabled",
    );

    console.log(
      JSON.stringify({
        ok: true,
        verifiedCases: ["EXPACTIVE-010", "EXPACTIVE-011"],
        persistedActiveVectors: persistedCount,
        latenciesMs: {
          unreadyColdVecMs: Math.round(coldVecMs * 100) / 100,
          lexicalFallbackMs: Math.round(lexElapsedMs * 100) / 100,
          colloquialHybridMs: Math.round(colloquialMs * 100) / 100,
          crossLingualHybridMs: Math.round(crossMs * 100) / 100,
          toolFailureHybridMs: Math.round(toolMs * 100) / 100,
          hotDisabledFallbackMs: Math.round(disabledMs * 100) / 100,
        },
      }),
    );
  } finally {
    // Idempotent Worker teardown verification
    await Promise.all([embeddingRuntime.dispose(), embeddingRuntime.dispose()]);
    if (initialExplicitModelDir === undefined) {
      delete process.env.RUNWEAVE_EXPERIENCE_MODEL_DIR;
    } else {
      process.env.RUNWEAVE_EXPERIENCE_MODEL_DIR = initialExplicitModelDir;
    }
    fs.rmSync(root, { recursive: true, force: true });

    for (const [repoDir, fingerprintBefore] of prodSnapshotsBefore) {
      assert.equal(
        readProductionKnowledgeFingerprint(repoDir),
        fingerprintBefore,
        `Production experience knowledge fingerprint must remain untouched: ${repoDir}`,
      );
    }
  }
}

await main();
