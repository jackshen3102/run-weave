import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ExperienceDraft,
  ExperienceRecord,
} from "@runweave/shared/experience";
import {
   emptyConfiguration,
  initializeConfiguration,
} from "../../../packages/config-node/src/index";
import { ExperienceLearningAnalysis } from "../../../backend/src/experience/learning-analysis";
import { ExperienceLearningQueue } from "../../../backend/src/experience/learning-queue";
import { ExperienceProactiveInjector } from "../../../backend/src/experience/proactive-injector";
import { withExperienceStore } from "../../../backend/src/experience/storage";
import {
  applyReconciliationDecision,
  areRecordsMergeCompatible,
  groupCompatibleTopicClusters,
} from "../../../backend/src/experience/reconciliation";
import {
  applyRevalidationVerdict,
  screenDriftedRecords,
} from "../../../backend/src/experience/revalidation";
import { ExperienceService } from "../../../backend/src/experience/service";
import { verifyExpActive008And009 } from "./active-self-evolution-agy.mts";

function hashFileIfPresent(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  return createHash("sha256")
    .update(fs.readFileSync(filePath))
    .digest("hex");
}

function initGitRepo(repoDir: string, commitIso?: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "verify@runweave.local"], {
    cwd: repoDir,
  });
  execFileSync("git", ["config", "user.name", "Runweave Verify"], {
    cwd: repoDir,
  });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Isolated Verify Repo\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], {
    cwd: repoDir,
    env: commitIso
      ? {
          ...process.env,
          GIT_AUTHOR_DATE: commitIso,
          GIT_COMMITTER_DATE: commitIso,
        }
      : process.env,
  });
}

function commitAll(repoDir: string, message: string, commitIso?: string): string {
  execFileSync("git", ["add", "-A"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", message], {
    cwd: repoDir,
    env: commitIso
      ? {
          ...process.env,
          GIT_AUTHOR_DATE: commitIso,
          GIT_COMMITTER_DATE: commitIso,
        }
      : process.env,
  });
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoDir,
    encoding: "utf8",
  }).trim();
}

function futureExpiry(days = 180): string {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

async function verifyDeterministicCases(): Promise<void> {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "expactive-core-")),
  );
  try {
    // --- EXPACTIVE-001: Hybrid FTS5 search + Symptom-Aware Precision Gate ---
    {
      const repo = path.join(root, "repo-001");
      initGitRepo(repo);
      const proof = path.join(root, "proof-001.log");
      fs.writeFileSync(proof, "HTTP 502 ECONNRESET whistle tunnel handshake\n");
      const service = new ExperienceService({
        home: path.join(root, "store"),
        namespace: "ns-001",
      });
      await service.save(repo, {
        id: "whistle-tunnel-handshake-reset",
        title: "Whistle 代理隧道握手报 ECONNRESET 502 的恢复顺序",
        triggers: [
          ["whistle", "浏览器代理"],
          ["隧道断开", "tunnel"],
          ["502", "ECONNRESET"],
        ],
        errorPatterns: ["ECONNRESET whistle tunnel"],
        applicability: "右侧浏览器通过 Whistle 代理访问内网域名时出现 502",
        avoid: ["不要重启整个 Backend 服务"],
        actions: ["执行 rw browser doctor 后运行 rw browser recover"],
        verification: ["执行 rw browser doctor 返回 healthy=true"],
        expiresAt: futureExpiry(),
        state: "active",
        evidence: [{ path: proof, startLine: 1, endLine: 1, note: "runtime" }],
      });

      // Warm native SQLite binding once, then measure partial-group symptom search (< 50ms).
      await service.diagnose(repo);
      const t0 = performance.now();
      const hit = await service.search(
        repo,
        "本地 whistle 抓包突然返回 502 ECONNRESET 报错怎么恢复",
      );
      const elapsed = performance.now() - t0;
      assert.equal(hit.matches.length, 1);
      assert.equal(hit.matches[0]!.record.id, "whistle-tunnel-handshake-reset");
      assert.ok(elapsed < 50, `Search took ${elapsed.toFixed(1)}ms, expected < 50ms`);

      // Ordinary UI style query & single component word without matching symptom -> MUST return 0 matches!
      const negUi = await service.search(repo, "修改设置弹窗标题字号与边距样式");
      assert.equal(negUi.matches.length, 0);
      const negSingleWord = await service.search(
        repo,
        "whistle 规则列表里的按钮图标颜色怎么改",
      );
      assert.equal(negSingleWord.matches.length, 0);

      // Simulate external/legacy in-place update in `documents` (same row count, new revision & term)
      // and confirm FTS5 self-heals by revision digest rather than row count alone.
      const scope001 = await service.scope(repo);
      withExperienceStore(scope001.directory, (store) => {
        const cur = store.get<ExperienceRecord>(
          "records",
          "whistle-tunnel-handshake-reset",
        )!;
        const mutated: ExperienceRecord = {
          ...cur,
          revision: randomUUID(),
          title: "Whistle 代理隧道握手报 ETIMEDOUT_PROXY_77 的恢复顺序",
          triggers: [
            ["whistle", "浏览器代理"],
            ["ETIMEDOUT_PROXY_77", "隧道超时"],
          ],
          errorPatterns: ["ETIMEDOUT_PROXY_77"],
        };
        store.put("records", mutated.id, mutated);
        store.put("revisions", mutated.revision, mutated);
      });
      const selfHealedHit = await service.search(
        repo,
        "whistle 报 ETIMEDOUT_PROXY_77 隧道超时怎么恢复",
      );
      assert.equal(selfHealedHit.matches.length, 1);
      assert.equal(
        selfHealedHit.matches[0]!.record.id,
        "whistle-tunnel-handshake-reset",
      );
      console.log(
        `EXPACTIVE-001 PASS: partial-group symptom hit in ${elapsed.toFixed(1)}ms; FTS5 revision self-heal verified; ordinary queries returned 0`,
      );
    }

    // --- EXPACTIVE-002: Retired wrong-premise symptom redirect via supersededBy ---
    {
      const repo = path.join(root, "repo-002");
      initGitRepo(repo);
      const proof = path.join(root, "proof-002.log");
      fs.writeFileSync(proof, "actual root cause: stale socket lockfile\n");
      const service = new ExperienceService({
        home: path.join(root, "store"),
        namespace: "ns-002",
      });

      const newRecDraft: ExperienceDraft = {
        id: "app-server-stale-lockfile",
        title: "清理残留 app-server.lock.json 解决连接拒绝",
        triggers: [
          ["app-server"],
          ["lockfile", "残留锁文件"],
        ],
        applicability: "进程异常退出后锁文件端口失效",
        avoid: ["不要盲目改默认端口"],
        actions: ["运行 rw app-server start 自动清理陈旧锁"],
        verification: ["curl /healthz 返回 200"],
        expiresAt: futureExpiry(),
        state: "active",
        evidence: [{ path: proof, startLine: 1, endLine: 1, note: "verified" }],
      };
      const newRec = await service.save(repo, newRecDraft);

      await service.save(repo, {
        id: "app-server-wrong-firewall-hypothesis",
        title: "旧猜测：防火墙拦截导致侧边栏状态空白",
        triggers: [
          ["侧边栏", "sidebar"],
          ["状态空白", "面板白屏"],
        ],
        applicability: "早期误判记录",
        avoid: ["旧方案无效"],
        actions: ["已废弃"],
        verification: ["已证伪"],
        expiresAt: futureExpiry(),
        state: "retired",
        supersededBy: newRec.record.id,
        evidence: [{ path: proof, startLine: 1, endLine: 1, note: "retired" }],
      });

      const redirected = await service.search(repo, "侧边栏状态空白怎么排查");
      assert.equal(redirected.matches.length, 1);
      assert.equal(redirected.matches[0]!.record.id, "app-server-stale-lockfile");
      assert.equal(
        redirected.matches[0]!.redirectedFrom,
        "app-server-wrong-firewall-hypothesis",
      );
      assert.ok(
        redirected.excluded.some(
          (e) =>
            e.id === "app-server-wrong-firewall-hypothesis" &&
            e.reasons.includes("retired") &&
            e.reasons.some((r) => r.startsWith("superseded_by:")),
        ),
      );

      // Retire the target record too -> must return empty without dangling/infinite redirect
      await service.save(
        repo,
        {
          ...newRecDraft,
          state: "retired",
          evidence: [{ path: proof, startLine: 1, endLine: 1, note: "retired" }],
        },
        newRec.record.revision,
      );
      const afterBothRetired = await service.search(repo, "侧边栏状态空白怎么排查");
      assert.equal(afterBothRetired.matches.length, 0);
      console.log(
        "EXPACTIVE-002 PASS: supersededBy redirected surface symptom to active root-cause record; no dangling redirect when target retired",
      );
    }

    // --- EXPACTIVE-003: Tiered Admission blocks L1_probation_static from L0 & Proactive Injection ---
    {
      const repo = path.join(root, "repo-003");
      initGitRepo(repo);
      const proof = path.join(root, "proof-003.log");
      fs.writeFileSync(proof, "source inspection vs runtime execution\n");
      const service = new ExperienceService({
        home: path.join(root, "store"),
        namespace: "ns-003",
      });
      const injector = new ExperienceProactiveInjector(service);

      await service.save(repo, {
        id: "static-only-guess",
        title: "静态推测：缓存刷新可能受定时器间隔影响",
        triggers: [
          ["缓存刷新", "cache"],
          ["延迟", "不及时"],
        ],
        applicability: "仅阅读源码静态分析",
        avoid: ["避免频繁轮询"],
        actions: ["检查 refreshInterval 参数"],
        verification: ["仅静态阅读源码推断，未实际运行验证"],
        expiresAt: futureExpiry(),
        state: "active",
        evidence: [{ path: proof, startLine: 1, endLine: 1, note: "静态阅读源码" }],
      });

      await service.save(repo, {
        id: "runtime-verified-rule",
        title: "缓存刷新延迟须调用 invalidateProvider 立即生效",
        triggers: [
          ["缓存刷新", "cache"],
          ["延迟", "invalidateProvider"],
        ],
        kind: "workflow",
        applicability: "修改 provider 配置后",
        avoid: ["不要等待后台轮询"],
        actions: ["调用 invalidateProvider 触发重载"],
        verification: ["运行 pnpm agy:verify-contract 验证返回状态码 200"],
        expiresAt: futureExpiry(),
        state: "active",
        evidence: [{ path: proof, startLine: 1, endLine: 1, note: "实际运行输出" }],
      });

      const hotIndex = await injector.buildSessionStartHotIndex(repo);
      assert.ok(hotIndex);
      assert.ok(
        Buffer.byteLength(hotIndex.formattedBlock, "utf8") <= 2048,
        "L0 hot index must stay <= 2048 bytes",
      );
      assert.ok(hotIndex.formattedBlock.includes("runtime-verified-rule"));
      assert.ok(!hotIndex.formattedBlock.includes("static-only-guess"));

      const proactiveRes = await injector.resolve(
        {
          terminalSessionId: "sess-003",
          threadId: "thread-003",
          agent: "agy",
          hookEvent: "UserPromptSubmit",
          query: "缓存刷新延迟不及时怎么办",
        },
        repo,
      );
      assert.ok(proactiveRes);
      assert.deepEqual(
        proactiveRes.items.map((i) => i.id),
        ["runtime-verified-rule"],
      );

      // Explicit CLI search returns static record WITH observation-layer marker
      const explicitCliSearch = await service.search(
        repo,
        "缓存刷新延迟不及时怎么办",
      );
      const staticHit = explicitCliSearch.matches.find(
        (m) => m.record.id === "static-only-guess",
      );
      assert.ok(staticHit);
      assert.equal(staticHit.tier, "L1_probation_static");
      assert.ok(staticHit.record.checkBeforeApply?.includes("[待运行验证]"));
      console.log(
        "EXPACTIVE-003 PASS: L1_probation_static excluded from L0 hot index & proactive injection, marked [待运行验证] in explicit search",
      );
    }

    // --- EXPACTIVE-004: Structured falsifying dismissReason triggers 1-strike circuit breaker ---
    {
      const repo = path.join(root, "repo-004");
      initGitRepo(repo);
      const proof = path.join(root, "proof-004.log");
      fs.writeFileSync(proof, "probe output\n");
      const service = new ExperienceService({
        home: path.join(root, "store"),
        namespace: "ns-004",
      });

      const baseDraft: ExperienceDraft = {
        id: "wrong-root-cause-item",
        title: "端口冲突误判为权限问题",
        triggers: [
          ["backend", "启动"],
          ["EADDRINUSE", "端口占用"],
        ],
        applicability: "本地开发启动",
        avoid: ["不要加 sudo"],
        actions: ["检查 chmod"],
        verification: ["运行 pnpm start"],
        expiresAt: futureExpiry(),
        state: "active",
        evidence: [{ path: proof, startLine: 1, endLine: 1, note: "log" }],
      };
      const controlDraft: ExperienceDraft = {
        ...baseDraft,
        id: "valid-port-conflict-item",
        title: "释放占用端口恢复 Backend 启动",
        actions: ["lsof 查找并关闭旧进程"],
      };
      await service.save(repo, baseDraft);
      await service.save(repo, controlDraft);

      const lookup = await service.search(
        repo,
        "backend 启动报 EADDRINUSE 端口占用",
      );
      assert.equal(lookup.matches.length, 2);
      const wrongTarget = lookup.matches.find(
        (m) => m.record.id === "wrong-root-cause-item",
      )!;
      const validControl = lookup.matches.find(
        (m) => m.record.id === "valid-port-conflict-item",
      )!;

      // Submit falsifying wrong_root_cause dismiss receipt -> circuit-breaks to needs_revalidation!
      await service.feedback(repo, {
        lookupId: lookup.lookupId,
        id: wrongTarget.record.id,
        revision: wrongTarget.record.revision,
        task: "verify-004",
        decision: "dismissed",
        dismissReason: "wrong_root_cause",
        reason: "实际根因是孤儿进程占端口而非文件权限",
        action: "未使用该经验",
        outcome: "核实源码确认前提错误",
        evidence: [],
      });

      // Submit ordinary not_relevant dismiss receipt on control -> MUST stay active!
      await service.feedback(repo, {
        lookupId: lookup.lookupId,
        id: validControl.record.id,
        revision: validControl.record.revision,
        task: "verify-004-other",
        decision: "dismissed",
        dismissReason: "not_relevant",
        reason: "当前任务只是阅读文档",
        action: "跳过",
        outcome: "无需执行",
        evidence: [],
      });

      const afterSearch = await service.search(
        repo,
        "backend 启动报 EADDRINUSE 端口占用",
      );
      assert.deepEqual(
        afterSearch.matches.map((m) => m.record.id),
        ["valid-port-conflict-item"],
      );
      assert.ok(
        afterSearch.excluded.some(
          (e) =>
            e.id === "wrong-root-cause-item" &&
            e.reasons.includes("needs_revalidation"),
        ),
      );
      console.log(
        "EXPACTIVE-004 PASS: wrong_root_cause dismiss circuit-broke record to needs_revalidation; not_relevant left control active",
      );
    }

    // --- EXPACTIVE-005 & EXPACTIVE-006: Semantic Code Anchors, +15m Grace Window & 4 Revalidation Verdicts ---
    {
      const repo = path.join(root, "repo-005");
      const baseTimeMs = Date.now() - 3_600_000;
      initGitRepo(repo, new Date(baseTimeMs - 600_000).toISOString());

      fs.mkdirSync(path.join(repo, "backend", "src"), { recursive: true });
      fs.writeFileSync(
        path.join(repo, "backend", "src", "index.ts"),
        "export const hubEntry = true;\n",
      );
      fs.writeFileSync(
        path.join(repo, "backend", "src", "worker-pool.ts"),
        "export function acquireWorkerSlot() { return 'SLOT_OK'; }\nexport function formatUnrelatedLabel(x: string) { return x.trim(); }\n",
      );
      fs.writeFileSync(
        path.join(repo, "backend", "src", "legacy-tunnel.ts"),
        "export function openLegacyTunnel() { throw new Error('ERR_LEGACY_TUNNEL_GONE'); }\n",
      );
      fs.writeFileSync(
        path.join(repo, "backend", "src", "quota-gate.ts"),
        "export function enforceQuotaThreshold() { throw new Error('ERR_QUOTA_LIMIT_V1'); }\n",
      );
      fs.writeFileSync(
        path.join(repo, "backend", "src", "opaque-wrapper.ts"),
        "export function invokeOpaqueAdapter() { return 'OPAQUE_CALL_V1'; }\n",
      );
      commitAll(repo, "seed source files", new Date(baseTimeMs - 300_000).toISOString());

      const proof = path.join(root, "proof-005.log");
      fs.writeFileSync(
        proof,
        [
          "inspected README.md and backend/src/index.ts and backend/src/worker-pool.ts acquireWorkerSlot",
          "inspected backend/src/legacy-tunnel.ts openLegacyTunnel ERR_LEGACY_TUNNEL_GONE",
          "inspected backend/src/quota-gate.ts enforceQuotaThreshold ERR_QUOTA_LIMIT_V1",
          "inspected backend/src/opaque-wrapper.ts invokeOpaqueAdapter OPAQUE_CALL_V1",
        ].join("\n") + "\n",
      );

      const service = new ExperienceService({
        home: path.join(root, "store"),
        namespace: "ns-005",
      });

      const saved1 = await service.save(repo, {
        id: "worker-slot-rule",
        title: "acquireWorkerSlot 并发槽位释放规则",
        triggers: [["worker-pool"], ["acquireWorkerSlot"]],
        applicability: "worker-pool 调度",
        avoid: ["禁止漏调 release"],
        actions: ["在 finally 释放 acquireWorkerSlot"],
        verification: ["pnpm --dir backend typecheck"],
        expiresAt: futureExpiry(),
        state: "active",
        verifiedAt: new Date(baseTimeMs).toISOString(),
        evidence: [{ path: proof, startLine: 1, endLine: 1, note: "worker" }],
      });
      // Hub files README.md and backend/src/index.ts MUST NOT pollute anchors!
      assert.deepEqual(saved1.record.anchors?.paths, [
        "backend/src/worker-pool.ts",
      ]);

      const saved2 = await service.save(repo, {
        id: "legacy-tunnel-rule",
        title: "openLegacyTunnel 报 ERR_LEGACY_TUNNEL_GONE 处理",
        triggers: [["legacy-tunnel"], ["ERR_LEGACY_TUNNEL_GONE"]],
        errorPatterns: ["ERR_LEGACY_TUNNEL_GONE"],
        applicability: "旧隧道模块",
        avoid: ["勿重试旧端口"],
        actions: ["切换新连接"],
        verification: ["运行连接测试"],
        expiresAt: futureExpiry(),
        state: "active",
        verifiedAt: new Date(baseTimeMs).toISOString(),
        evidence: [{ path: proof, startLine: 2, endLine: 2, note: "tunnel" }],
      });

      const saved3 = await service.save(repo, {
        id: "quota-gate-rule",
        title: "enforceQuotaThreshold 报 ERR_QUOTA_LIMIT_V1 门禁调优",
        triggers: [["quota-gate"], ["ERR_QUOTA_LIMIT_V1", "配额门禁"]],
        errorPatterns: ["ERR_QUOTA_LIMIT_V1"],
        applicability: "配额门禁 v1",
        avoid: ["不要绕过配额"],
        actions: ["使用低思考档模型"],
        verification: ["运行门禁检查"],
        expiresAt: futureExpiry(),
        state: "active",
        verifiedAt: new Date(baseTimeMs).toISOString(),
        evidence: [{ path: proof, startLine: 3, endLine: 3, note: "quota" }],
      });

      const saved4 = await service.save(repo, {
        id: "opaque-wrapper-rule",
        title: "invokeOpaqueAdapter 调用约束",
        triggers: [["opaque-wrapper"], ["invokeOpaqueAdapter"]],
        applicability: "外部包装器",
        avoid: ["勿并发重入"],
        actions: ["串行调用 invokeOpaqueAdapter"],
        verification: ["运行集成校验"],
        expiresAt: futureExpiry(),
        state: "active",
        verifiedAt: new Date(baseTimeMs).toISOString(),
        evidence: [{ path: proof, startLine: 4, endLine: 4, note: "opaque" }],
      });

      const recordSavedMs = Date.parse(saved1.record.updatedAt);

      // Step 1a: Commit touching acquireWorkerSlot within +5 min own-commit grace window -> MUST NOT flag!
      fs.writeFileSync(
        path.join(repo, "backend", "src", "worker-pool.ts"),
        "export function acquireWorkerSlot() { return 'SLOT_OK_COMMITTED'; }\nexport function formatUnrelatedLabel(x: string) { return x.trim(); }\n",
      );
      commitAll(
        repo,
        "turn own commit +5m",
        new Date(recordSavedMs + 5 * 60_000).toISOString(),
      );

      // Step 1b: Commit at +20 min modifying ONLY unrelated function formatUnrelatedLabel in same file -> MUST NOT flag!
      fs.writeFileSync(
        path.join(repo, "backend", "src", "worker-pool.ts"),
        "export function acquireWorkerSlot() { return 'SLOT_OK_COMMITTED'; }\nexport function formatUnrelatedLabel(x: string) { return x.trim().toLowerCase(); }\n",
      );
      commitAll(
        repo,
        "unrelated helper edit +20m",
        new Date(recordSavedMs + 20 * 60_000).toISOString(),
      );

      assert.equal(
        (await screenDriftedRecords(repo, await service.listRecords(repo))).length,
        0,
        "Grace-window own commit (+5m) and unrelated same-file edit (+20m) must not be flagged",
      );

      // Step 2: Delete legacy-tunnel.ts (+25m) and evolve ERR_QUOTA_LIMIT_V1 -> ERR_QUOTA_LIMIT_V2 (+26m)
      fs.rmSync(path.join(repo, "backend", "src", "legacy-tunnel.ts"));
      const deleteSha = commitAll(
        repo,
        "remove legacy tunnel",
        new Date(recordSavedMs + 25 * 60_000).toISOString(),
      );

      fs.writeFileSync(
        path.join(repo, "backend", "src", "quota-gate.ts"),
        "export function enforceQuotaThreshold() { throw new Error('ERR_QUOTA_LIMIT_V2'); }\n",
      );
      const evolveSha = commitAll(
        repo,
        "upgrade quota error code to v2",
        new Date(recordSavedMs + 26 * 60_000).toISOString(),
      );

      const drifted = await screenDriftedRecords(repo, await service.listRecords(repo));
      assert.deepEqual(
        drifted.map((d) => d.record.id).sort(),
        ["legacy-tunnel-rule", "quota-gate-rule"],
      );
      console.log(
        "EXPACTIVE-005 PASS: hub files excluded, +5m own commit & +20m unrelated function ignored, deleted file & modified error phrase detected",
      );

      // EXPACTIVE-006: Apply all 4 revalidation verdicts atomically
      const resStillValid = await applyRevalidationVerdict(
        service,
        repo,
        saved1.record.id,
        saved1.record.revision,
        {
          verdict: "still_valid",
          verifiedAtCommit: evolveSha,
          reason: "Unrelated helper change only",
        },
      );
      assert.equal(resStillValid?.revision, saved1.record.revision);
      assert.equal(resStillValid?.verifiedAtCommit, evolveSha);

      const resResolved = await applyRevalidationVerdict(
        service,
        repo,
        saved2.record.id,
        saved2.record.revision,
        {
          verdict: "resolved",
          resolvedByCommit: deleteSha,
          reason: "legacy-tunnel.ts removed",
        },
      );
      assert.equal(resResolved?.state, "retired");
      assert.equal(resResolved?.resolvedByCommit, deleteSha);

      const resEvolved = await applyRevalidationVerdict(
        service,
        repo,
        saved3.record.id,
        saved3.record.revision,
        {
          verdict: "evolved",
          verifiedAtCommit: evolveSha,
          reason: "Error code upgraded to ERR_QUOTA_LIMIT_V2",
          updatedFields: {
            title: "enforceQuotaThreshold 报 ERR_QUOTA_LIMIT_V2 门禁调优",
            triggers: [["quota-gate"], ["ERR_QUOTA_LIMIT_V2", "配额门禁"]],
            errorPatterns: ["ERR_QUOTA_LIMIT_V2"],
          },
        },
      );
      assert.notEqual(resEvolved?.revision, saved3.record.revision);
      assert.equal(resEvolved?.previousRevision, saved3.record.revision);

      const resUncertain = await applyRevalidationVerdict(
        service,
        repo,
        saved4.record.id,
        saved4.record.revision,
        {
          verdict: "uncertain",
          reason: "Callee implementation resides outside diff window",
        },
      );
      assert.equal(resUncertain?.state, "needs_revalidation");

      assert.equal(
        (await service.search(repo, "worker-pool acquireWorkerSlot")).matches
          .length,
        1,
      );
      assert.equal(
        (await service.search(repo, "quota-gate ERR_QUOTA_LIMIT_V2 配额门禁"))
          .matches[0]?.record.revision,
        resEvolved?.revision,
      );
      assert.equal(
        (await service.search(repo, "legacy-tunnel ERR_LEGACY_TUNNEL_GONE"))
          .matches.length,
        0,
      );
      assert.equal(
        (await service.search(repo, "opaque-wrapper invokeOpaqueAdapter"))
          .matches.length,
        0,
      );
      assert.equal(
        (await service.show(repo, saved2.record.id)).available,
        false,
      );
      assert.equal(
        (await service.show(repo, saved4.record.id)).available,
        false,
      );
      console.log(
        "EXPACTIVE-006 PASS: resolved/evolved/still_valid/uncertain updated atomically; search & show audit states verified",
      );
    }

    // --- EXPACTIVE-007: Reconciliation consolidates evolved chain & blocks incompatible merges ---
    {
      const repo = path.join(root, "repo-007");
      initGitRepo(repo);
      const proof = path.join(root, "proof-007.log");
      fs.writeFileSync(proof, "reconciliation fixture evidence\n");
      const service = new ExperienceService({
        home: path.join(root, "store"),
        namespace: "ns-007",
      });
      const ev = [{ path: proof, startLine: 1, endLine: 1, note: "verified" }];

      // Group A: 3-day gate evolution chain -> MUST consolidate & preserve orthogonal avoid/actions!
      const g1 = (
        await service.save(repo, {
          id: "arch-gate-day1",
          title: "架构门禁检查单文件 600 行上限",
          triggers: [["architecture:check", "架构门禁"], ["600行", "行数超限"]],
          applicability: "提交前门禁校验",
          avoid: ["严禁使用根路径 @runweave/shared 导入"],
          actions: ["运行 pnpm architecture:check"],
          verification: ["退出码 0"],
          expiresAt: futureExpiry(),
          state: "active",
          evidence: ev,
        })
      ).record;
      const g2 = (
        await service.save(repo, {
          id: "arch-gate-day2",
          title: "架构门禁检查循环依赖与 600 行上限",
          triggers: [["architecture:check", "架构门禁"], ["循环依赖", "600行"]],
          applicability: "提交前门禁校验",
          avoid: ["严禁新增 type-only 循环引用"],
          actions: ["运行 pnpm architecture:check 检查 cycles"],
          verification: ["退出码 0"],
          expiresAt: futureExpiry(),
          state: "active",
          evidence: ev,
        })
      ).record;
      const g3 = (
        await service.save(repo, {
          id: "arch-gate-day3",
          title: "架构门禁全量检查（行数、循环依赖与配置访问基线）",
          triggers: [["architecture:check", "架构门禁"], ["配置基线", "600行"]],
          applicability: "提交前门禁校验",
          avoid: ["严禁直接越过配置注册表新增未分类 env 读取"],
          actions: ["依次运行 pnpm architecture:check 与 pnpm configuration:check"],
          verification: ["两项命令退出码均为 0"],
          expiresAt: futureExpiry(),
          state: "active",
          evidence: ev,
        })
      ).record;

      // Group B: Read-only diagnostic vs Persistent config mutation -> MUST KEEP_BOTH!
      const roRec = (
        await service.save(repo, {
          id: "feishu-readonly-diag",
          title: "飞书连接只读诊断巡检步骤",
          triggers: [["飞书", "feishu"], ["连接诊断", "状态检查"]],
          applicability: "线上故障只读排查，不修改配置文件",
          avoid: ["排障期间不写入 settings.yaml"],
          actions: ["只读诊断查询 rw service status"],
          verification: ["查看连接状态"],
          expiresAt: futureExpiry(),
          state: "active",
          evidence: ev,
        })
      ).record;
      const mutRec = (
        await service.save(repo, {
          id: "feishu-persist-config",
          title: "飞书连接节点凭据持久化修改步骤",
          triggers: [["飞书", "feishu"], ["连接配置", "状态检查"]],
          applicability: "更换集中 Bridge 节点地址时持久化写入配置",
          avoid: ["不要漏配 token"],
          actions: ["使用 rw config set 写入 settings.yaml 并重启"],
          verification: ["重启后验证"],
          expiresAt: futureExpiry(),
          state: "active",
          evidence: ev,
        })
      ).record;

      // Group C: Preflight gate block vs Post-install startup failure -> MUST KEEP_BOTH!
      const preRec = (
        await service.save(repo, {
          id: "ios-preflight-block",
          title: "iOS 安装前预检阻断设备未解锁处理",
          triggers: [["ios:update", "iOS安装"], ["设备连接", "失败"]],
          applicability: "安装前预检阶段阻断",
          avoid: ["勿强行重编"],
          actions: ["先通过 agent-device 预检确认设备解锁"],
          verification: ["预检通过"],
          expiresAt: futureExpiry(),
          state: "active",
          evidence: ev,
        })
      ).record;
      const postRec = (
        await service.save(repo, {
          id: "ios-postinstall-crash",
          title: "iOS 安装后启动失败签名证书失效处理",
          triggers: [["ios:update", "iOS安装"], ["启动崩溃", "失败"]],
          applicability: "安装包写入手机后进程启动失败崩溃",
          avoid: ["勿仅清缓存"],
          actions: ["核对团队签名描述文件并重签安装"],
          verification: ["App 正常拉起"],
          expiresAt: futureExpiry(),
          state: "active",
          evidence: ev,
        })
      ).record;

      assert.equal(areRecordsMergeCompatible(roRec, mutRec).compatible, false);
      assert.equal(areRecordsMergeCompatible(preRec, postRec).compatible, false);

      const clusters = groupCompatibleTopicClusters(
        await service.listRecords(repo),
      );
      assert.equal(clusters.length, 1, "Only compatible gate-evolution cluster may form a merge group");

      const consolidated = await applyReconciliationDecision(
        service,
        repo,
        [g1, g2, g3],
        {
          action: "CONSOLIDATE_EVOLVED",
          winnerId: g3.id,
          retireIds: [g1.id, g2.id],
          reason: "Consolidate 3-day gate evolution while retaining orthogonal sub-rules",
          consolidatedFields: {
            avoid: [
              ...g3.avoid,
              ...g2.avoid,
              ...g1.avoid,
            ],
          },
        },
      );
      assert.equal(consolidated.action, "CONSOLIDATE_EVOLVED");
      assert.deepEqual(consolidated.retiredIds.sort(), [
        "arch-gate-day1",
        "arch-gate-day2",
      ]);

      // Even if a rogue caller attempted to merge incompatible pairs, hard guard blocks it!
      const blockedMerge = await applyReconciliationDecision(
        service,
        repo,
        [roRec, mutRec],
        {
          action: "MERGE_DUPLICATE",
          winnerId: roRec.id,
          retireIds: [mutRec.id],
          reason: "Attempted bad merge",
        },
      );
      assert.equal(blockedMerge.action, "KEEP_BOTH");

      const gateSearch = await service.search(
        repo,
        "提交前跑 architecture:check 架构门禁 600行",
      );
      assert.equal(gateSearch.matches.length, 1);
      assert.equal(gateSearch.matches[0]!.record.id, "arch-gate-day3");
      assert.equal(gateSearch.matches[0]!.record.avoid.length, 3);

      const allAfter = await service.listRecords(repo);
      for (const keepId of [
        "feishu-readonly-diag",
        "feishu-persist-config",
        "ios-preflight-block",
        "ios-postinstall-crash",
      ]) {
        assert.equal(
          allAfter.find((r) => r.id === keepId)?.state,
          "active",
          `${keepId} must remain active under KEEP_BOTH`,
        );
      }
      console.log(
        "EXPACTIVE-007 PASS: evolved chain consolidated with orthogonal sub-rules; read-only/mutating & preflight/post-install pairs kept separate",
      );

      // Verify routine low-signal turns (pure read_file/git status Q&A & clean 1-shot copy edit)
      // are skipped locally in <1ms WITHOUT spawning any background LLM provider call.
      const queue007 = new ExperienceLearningQueue({
        home: path.join(root, "store"),
        namespace: "ns-007",
      });
      const scope007 = await service.scope(repo);
      let llmCalls = 0;
      const failIfCalledProvider = {
        provider: "agy" as const,
        async run() {
          llmCalls++;
          throw new Error("Routine low-signal turn must not invoke LLM provider");
        },
      };
      try {
        for (const [idx, routineFacts] of [
          [
            { id: "q1", kind: "user.query.submit_requested", toolUseId: null, toolName: null, text: "帮我看一下 README 和当前 git status" },
            { id: "r1", kind: "agent.tool.requested", toolUseId: "t1", toolName: "read_file", text: '{"Path":"README.md"}' },
            { id: "c1", kind: "agent.tool.completed", toolUseId: "t1", toolName: "read_file", text: "# Isolated Verify Repo\n" },
            { id: "r2", kind: "agent.tool.requested", toolUseId: "t2", toolName: "run_command", text: '{"CommandLine":"git status --short"}' },
            { id: "c2", kind: "agent.tool.completed", toolUseId: "t2", toolName: "run_command", text: "" },
            { id: "a1", kind: "agent.response.observed", toolUseId: null, toolName: null, text: "当前工作区干净。" },
          ],
          [
            { id: "q2", kind: "user.query.submit_requested", toolUseId: null, toolName: null, text: "把设置页按钮文案改成保存修改并跑一下 typecheck" },
            { id: "r3", kind: "agent.tool.requested", toolUseId: "t3", toolName: "edit_file", text: '{"Path":"src/btn.tsx"}' },
            { id: "c3", kind: "agent.tool.completed", toolUseId: "t3", toolName: "edit_file", text: "Made 1 replacement" },
            { id: "r4", kind: "agent.tool.requested", toolUseId: "t4", toolName: "run_command", text: '{"CommandLine":"pnpm typecheck"}' },
            { id: "c4", kind: "agent.tool.completed", toolUseId: "t4", toolName: "run_command", text: "tsc --noEmit (0 warnings)" },
            { id: "a2", kind: "agent.response.observed", toolUseId: null, toolName: null, text: "已修改文案并通过类型检查。" },
          ],
        ].entries()) {
          const jId = `routine-job-${idx}`;
          queue007.enqueue({
            jobId: jId,
            repositoryId: scope007.repositoryId,
            cwd: repo,
            threadId: `routine-thread-${idx}`,
            createdAt: new Date().toISOString(),
            source: {
              terminalSessionId: "s-routine",
              threadId: `routine-thread-${idx}`,
              panelId: null,
              completedAt: new Date().toISOString(),
              channel: "dev",
            },
          });
          const claimed = queue007.claim()!;
          const res = await new ExperienceLearningAnalysis(
            service,
            queue007,
            failIfCalledProvider,
          ).run(claimed, routineFacts, new AbortController().signal);
          queue007.update(claimed, res);
          assert.equal(res.status, "skipped");
          assert.equal(res.reason, "routine_turn_no_signal");
        }
        assert.equal(llmCalls, 0);
        console.log(
          "PRE-SCREEN GATE PASS: routine Q&A / git-status & clean 1-shot copy edit skipped locally with 0 LLM calls",
        );
      } finally {
        queue007.dispose();
      }
    }

    // --- EXPACTIVE-010: Stop-time TurnActions auto-attribution (Codex/AGY closure + anti-spam + 2-strike circuit breaker) ---
    {
      const repo = path.join(root, "repo-010");
      initGitRepo(repo);
      const proof = path.join(root, "proof-010.log");
      fs.writeFileSync(proof, "runtime output exit_code:0\n");
      const service = new ExperienceService({
        home: path.join(root, "store"),
        namespace: "ns-010",
      });
      const injector = new ExperienceProactiveInjector(service);

      await service.save(repo, {
        id: "stop-attr-sqlite-rule",
        title: "native sqlite abi 不匹配时清理预编译缓存重装",
        triggers: [
          ["sqlite", "abi"],
          ["ERR_DLOPEN_FAILED", "reinstall"],
        ],
        kind: "workflow",
        applicability: "Node 与 Electron ABI 不一致",
        avoid: ["不要混用全局 node_modules"],
        actions: ["使用对应 ABI 重建 better-sqlite3"],
        verification: ["运行 pnpm --filter @runweave/backend typecheck 返回 0"],
        expiresAt: futureExpiry(),
        state: "active",
        evidence: [{ path: proof, startLine: 1, endLine: 1, note: "runtime verification" }],
      });
      await service.save(repo, {
        id: "stop-attr-probe-rule",
        title: "排查模型目录探针超时配置",
        triggers: [
          ["model", "catalog"],
          ["probe_timeout", "agy"],
        ],
        kind: "workflow",
        applicability: "模型目录探针超时",
        avoid: ["不要忽略 stderr"],
        actions: ["核对 AGY CLI 二进制和环境"],
        verification: ["运行 agy models 退出码 0"],
        expiresAt: futureExpiry(),
        state: "active",
        evidence: [{ path: proof, startLine: 1, endLine: 1, note: "runtime verification" }],
      });

      const makeStopEvent = (
        terminalSessionId: string,
        threadId: string,
        source: "codex" | "agy" = "codex",
      ) => ({
        id: crypto.randomUUID(),
        kind: "completion" as const,
        terminalSessionId,
        projectId: "proj-010",
        createdAt: new Date().toISOString(),
        payload: {
          source,
          completionReason: "hook_stop" as const,
          completionRevision: 1,
          commandName: source,
          rawHookEvent: "Stop",
          hookEvent: "Stop",
          cwd: repo,
          summary: "done",
          threadId,
          operationId: null,
          panelId: null,
          tmuxPaneId: null,
        },
      });

      // 1. UserPromptSubmit injection (without threadId yet -> ::default) + Stop with passing substantive command -> auto_trajectory succeeded
      const inj1 = await injector.resolve(
        {
          terminalSessionId: "sess-010-ok",
          agent: "codex",
          hookEvent: "UserPromptSubmit",
          query: "sqlite abi ERR_DLOPEN_FAILED reinstall 怎么解决",
        },
        repo,
      );
      assert.ok(inj1?.items.some((i) => i.id === "stop-attr-sqlite-rule"));
      let readerCalls = 0;
      const stop1 = makeStopEvent("sess-010-ok", "thread-010-ok", "codex");
      injector.onTurnCompleted(stop1, {
        readLatestTurnActions: async () => {
          readerCalls += 1;
          return {
            editedFiles: ["backend/src/db.ts"],
            readFiles: ["backend/src/db.ts"],
            commands: [
              { command: "git status", exitCode: 0 },
              { command: "pnpm --filter @runweave/backend typecheck", exitCode: 0 },
            ],
          };
        },
      });
      // Duplicate Stop must NOT re-trigger reader or double-write feedback
      injector.onTurnCompleted(stop1, {
        readLatestTurnActions: async () => {
          readerCalls += 1;
          return { editedFiles: [], readFiles: [], commands: [{ command: "pnpm typecheck", exitCode: 0 }] };
        },
      });
      await injector.flushPendingAttribution();
      assert.equal(readerCalls, 1, "Duplicate Stop must not re-read TurnActions");
      const history1 = await service.history(repo);
      const autoOk = history1.filter(
        (fb) => fb.id === "stop-attr-sqlite-rule" && fb.attribution === "auto_trajectory",
      );
      assert.equal(autoOk.length, 1);
      assert.equal(autoOk[0]!.result, "succeeded");
      assert.equal(autoOk[0]!.lookupId, inj1!.lookupId);

      // 2. Pure read-only probe turn (ls / git status only) -> MUST NOT write spam feedback
      const inj2 = await injector.resolve(
        {
          terminalSessionId: "sess-010-probe",
          threadId: "thread-010-probe",
          agent: "agy",
          hookEvent: "UserPromptSubmit",
          query: "model catalog probe_timeout agy 什么原因",
        },
        repo,
      );
      assert.ok(inj2?.items.some((i) => i.id === "stop-attr-probe-rule"));
      injector.onTurnCompleted(makeStopEvent("sess-010-probe", "thread-010-probe", "agy"), {
        readLatestTurnActions: async () => ({
          editedFiles: [],
          readFiles: ["backend/src/agent-providers/providers/agy/catalog.ts"],
          commands: [
            { command: "ls -la", exitCode: 0 },
            { command: "git status", exitCode: 0 },
          ],
        }),
      });
      await injector.flushPendingAttribution();
      const history2 = await service.history(repo);
      assert.equal(
        history2.filter((fb) => fb.id === "stop-attr-probe-rule").length,
        0,
        "Read-only probe turn must not emit auto_trajectory feedback",
      );

      // 3. AGY PostToolUse error -> staged into PreInvocation merged with another prompt match -> Stop passing command attributes BOTH lookupIds
      await injector.resolve(
        {
          terminalSessionId: "sess-010-merged",
          threadId: "thread-010-merged",
          agent: "agy",
          hookEvent: "ToolCompleted",
          toolName: "run_command",
          toolInput: { CommandLine: "pnpm start" },
          toolResult: "Error: sqlite abi ERR_DLOPEN_FAILED reinstall",
          toolExecution: { isError: true },
        },
        repo,
      );
      const mergedInj = await injector.resolve(
        {
          terminalSessionId: "sess-010-merged",
          threadId: "thread-010-merged",
          agent: "agy",
          hookEvent: "UserPromptSubmit",
          query: "同时看下 model catalog probe_timeout agy",
        },
        repo,
      );
      assert.equal(mergedInj?.items.length, 2, "Merged staged + prompt matches should deliver both");
      injector.onTurnCompleted(makeStopEvent("sess-010-merged", "thread-010-merged", "agy"), {
        readLatestTurnActions: async () => ({
          editedFiles: [],
          readFiles: [],
          commands: [
            { command: "pnpm start", exitCode: 1 },
            { command: "pnpm start", exitCode: 0 },
          ],
        }),
      });
      await injector.flushPendingAttribution();
      const history3 = await service.history(repo);
      assert.equal(
        history3.filter((fb) => fb.id === "stop-attr-probe-rule" && fb.result === "succeeded").length,
        1,
        "Prompt-matched second item must resolve its own lookupId on merged delivery",
      );

      // 4. Two distinct turns ending in repeated command failures -> 2 auto_trajectory failed feedbacks -> needs_revalidation
      for (const turnTag of ["fail-a", "fail-b"]) {
        const failInj = await injector.resolve(
          {
            terminalSessionId: `sess-010-${turnTag}`,
            threadId: `thread-010-${turnTag}`,
            agent: "codex",
            hookEvent: "UserPromptSubmit",
            query: "model catalog probe_timeout agy 反复失败",
          },
          repo,
        );
        assert.ok(failInj?.items.some((i) => i.id === "stop-attr-probe-rule"));
        injector.onTurnCompleted(makeStopEvent(`sess-010-${turnTag}`, `thread-010-${turnTag}`, "codex"), {
          readLatestTurnActions: async () => ({
            editedFiles: [],
            readFiles: [],
            commands: [
              { command: "pnpm agy:verify-contract", exitCode: 1 },
              { command: "pnpm agy:verify-contract", exitCode: 1 },
            ],
          }),
        });
        await injector.flushPendingAttribution();
      }
      const probeRecord = (await service.show(repo, "stop-attr-probe-rule")).record;
      assert.equal(
        probeRecord?.state,
        "needs_revalidation",
        "2 distinct auto_trajectory TurnActions failures must circuit-break record to needs_revalidation",
      );
      console.log(
        "EXPACTIVE-010 PASS: Stop-time TurnActions attribution closes Codex/AGY loop, ignores probes, preserves per-item lookupIds, and trips 2-strike invalidation",
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  const configTmp = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "expactive-cfg-")),
  );
  const configRoot = path.join(configTmp, "config");
  fs.mkdirSync(configRoot, { recursive: true, mode: 0o700 });
  const ctx = {
    kind: "dev" as const,
    instanceId: "expactive-verify",
    configRoot,
  };
  fs.writeFileSync(
    path.join(configRoot, "settings.yaml"),
    JSON.stringify(emptyConfiguration(ctx)),
    { mode: 0o600 },
  );
  initializeConfiguration(ctx);

  const prodDbPath = path.join(
    os.homedir(),
    ".runweave",
    "experience",
    "production",
    "60038ec4d787e6c407a0e34ac977de6d088caa9185755c58563dcdd660d40fe6",
    "store.sqlite",
  );
  const prodHashBefore = hashFileIfPresent(prodDbPath);

  try {
    await verifyDeterministicCases();
    await verifyExpActive008And009();

    const prodHashAfter = hashFileIfPresent(prodDbPath);
    assert.equal(
      prodHashAfter,
      prodHashBefore,
      "Production experience SQLite database must remain 100% untouched",
    );
    console.log(
      "ALL EXPACTIVE-001..010 CASES PASSED (production experience DB untouched)",
    );
  } finally {
    fs.rmSync(configTmp, { recursive: true, force: true });
  }
}

await main();
