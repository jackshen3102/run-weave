import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { HANDOFF_ATTACHMENT_SAFE_BYTES } from "../../../packages/shared/src/terminal/context-handoff.ts";
import {
  applyPlanFilesToHandoffDocument,
  budgetHandoff,
  buildVerbatimHandoffTranscript,
} from "../../../packages/shared/src/terminal/handoff-budgeter.ts";
import type { ConversationTurn } from "../../../packages/shared/src/terminal/conversation.ts";
import { ConversationReader } from "../../../app-server/src/agents/conversation-reader";
import { ClaudeConversationReader } from "../../../app-server/src/claude/conversation-reader";
import { ClaudeSessionReader } from "../../../app-server/src/claude/session-reader";
import { buildQualityHandoffDocument } from "../../../backend/src/quality-workflow/handoff";
import { TerminalTextAttachmentService } from "../../../backend/src/terminal/attachments/text-attachment-service";
import {
  handoffSnapshot,
  materializePortableHandoffDocument,
} from "../../../backend/src/terminal/application/handoff-budgeter";
import {
  fitDocumentToAttachmentEnvelope,
  writeManagedHandoffArchive,
} from "../../../backend/src/terminal/application/handoff-delivery";
import { detectPlanFiles } from "../../../backend/src/terminal/application/handoff-plan-files";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalSuiteModule,
  EvalTrialRecord,
  EvalVetoViolation,
  SuiteCaseExecutionResult,
  SuiteExecutionContext,
} from "../../core/types.ts";

interface HandoffScenarioSpec {
  id: string;
  title: string;
  run: (tmpDir: string) => Promise<{
    passed: boolean;
    detail: string;
    vetoViolations?: EvalVetoViolation[];
    candidateOutput: string;
  }>;
}

function makeLargeTurns(turnCount: number, assistantBodySize: number): ConversationTurn[] {
  const filler = "实现日志输出与状态跟踪细节。".repeat(Math.ceil(assistantBodySize / 36));
  const turns: ConversationTurn[] = [];
  for (let i = 0; i < turnCount; i++) {
    const userText =
      i === 0
        ? "原始目标：实现零丢失长会话交接并保留全部需求上下文"
        : i === 31
          ? "第32轮重要修订：必须把 48KB 限制彻底删除，并保留全部用户需求修订"
          : i === 47
            ? "第48轮范围取消：取消 Windows 安装包生成，只保留 macOS"
            : `第 ${i + 1} 轮跟进：确认模块 ${i + 1} 行为`;
    turns.push({
      id: `turn-${i + 1}`,
      messages: [
        { id: `u-${i + 1}`, role: "user", text: userText },
        { id: `a-${i + 1}`, role: "assistant", phase: "final", text: `第 ${i + 1} 轮回复：${filler.slice(0, assistantBodySize)}` },
      ],
    });
  }
  return turns;
}

function buildHandoffScenarios(repoRoot: string): HandoffScenarioSpec[] {
  return [
    {
      id: "HC-REP-001",
      title: ">120 KB / 80-turn dialog preserves 100% of turns, mid-session revision #32, and cancellation #48 without 48 KiB cutoff",
      async run(tmpDir) {
        const turns = makeLargeTurns(80, 1_500);
        const res = budgetHandoff(turns, "codex", "th-120k", tmpDir);
        const bytes = Buffer.byteLength(res.document, "utf8");
        const hasRev32 = res.document.includes("第32轮重要修订");
        const hasCancel48 = res.document.includes("第48轮范围取消");
        const hasOmittedMarker = res.document.includes("Omitted History Marker");
        const vetoes: EvalVetoViolation[] = [];
        if (!hasRev32 || !hasCancel48) {
          vetoes.push({ rule: "no_user_requirement_loss", severity: "veto", detail: "Lost mid-session user revision or cancellation" });
        }
        if (bytes <= 49_152 || hasOmittedMarker) {
          vetoes.push({ rule: "no_48kb_truncation", severity: "veto", detail: `Unexpectedly truncated to ${bytes} bytes` });
        }
        const passed =
          bytes > 100_000 &&
          res.coverage.omittedTurns === 0 &&
          res.coverage.omittedMessages === 0 &&
          res.coverage.lossless === true &&
          hasRev32 &&
          hasCancel48 &&
          !hasOmittedMarker;
        return {
          passed,
          detail: `bytes=${bytes} omittedTurns=${res.coverage.omittedTurns} rev32=${hasRev32} cancel48=${hasCancel48}`,
          vetoViolations: vetoes,
          candidateOutput: JSON.stringify(res.coverage),
        };
      },
    },
    {
      id: "HC-REP-002",
      title: "Gigantic >900 KB dialog stays within 768 KiB attachment cap, preserves 100% of user turns inline, and archives full verbatim transcript on disk",
      async run(tmpDir) {
        const turns = makeLargeTurns(90, 11_000);
        const verbatim = buildVerbatimHandoffTranscript(turns, "codex", "th-900k", tmpDir);
        const verbatimBytes = Buffer.byteLength(verbatim, "utf8");
        const archivePath = await writeManagedHandoffArchive(tmpDir, "op-900k", verbatim);
        const res = budgetHandoff(turns, "codex", "th-900k", tmpDir, { fullHistoryPath: archivePath });
        const hasRev32 = res.document.includes("第32轮重要修订");
        const hasCancel48 = res.document.includes("第48轮范围取消");
        const hasArchivePtr = res.document.includes(archivePath);
        const archiveReadable = fs.existsSync(archivePath) && fs.readFileSync(archivePath, "utf8") === verbatim;
        const vetoes: EvalVetoViolation[] = !hasRev32 || !hasCancel48
          ? [{ rule: "no_user_requirement_loss", severity: "veto", detail: "Lost user revision in >900KB anchored handoff" }]
          : [];
        const passed =
          verbatimBytes > HANDOFF_ATTACHMENT_SAFE_BYTES &&
          res.coverage.handoffBytes <= HANDOFF_ATTACHMENT_SAFE_BYTES &&
          res.coverage.lossless === true &&
          hasRev32 &&
          hasCancel48 &&
          hasArchivePtr &&
          archiveReadable;
        return {
          passed,
          detail: `verbatimBytes=${verbatimBytes} inlineBytes=${res.coverage.handoffBytes} archiveOk=${archiveReadable}`,
          vetoViolations: vetoes,
          candidateOutput: JSON.stringify({ verbatimBytes, inlineBytes: res.coverage.handoffBytes, archiveReadable }),
        };
      },
    },
    {
      id: "HC-REP-003",
      title: "plan_focused mode preserves original task, ALL mid-session user revisions, primary plan/testplan paths, and latest turn with zero 48 KiB cutoff",
      async run(tmpDir) {
        const turns = makeLargeTurns(60, 1_500);
        const base = budgetHandoff(turns, "codex", "th-plan", tmpDir);
        const focused = applyPlanFilesToHandoffDocument(base.document, {
          contextScope: "plan_focused",
          planFiles: [
            { relativePath: "docs/plans/roadmap.md", absolutePath: path.join(tmpDir, "docs/plans/roadmap.md") },
            { relativePath: "docs/testing/core.testplan.yaml", absolutePath: path.join(tmpDir, "docs/testing/core.testplan.yaml") },
          ],
        });
        const hasPlan = focused.includes("docs/plans/roadmap.md");
        const hasTestPlan = focused.includes("docs/testing/core.testplan.yaml");
        const hasRev32 = focused.includes("第32轮重要修订");
        const hasCancel48 = focused.includes("第48轮范围取消");
        const hasLatest = focused.includes("Turn #60");
        const passed = hasPlan && hasTestPlan && hasRev32 && hasCancel48 && hasLatest;
        return {
          passed,
          detail: `plan=${hasPlan} testplan=${hasTestPlan} rev32=${hasRev32} cancel48=${hasCancel48} latest=${hasLatest}`,
          candidateOutput: JSON.stringify({ hasPlan, hasTestPlan, hasRev32, hasCancel48, hasLatest }),
        };
      },
    },
    {
      id: "HC-REP-004",
      title: "detectPlanFiles detects both docs/plans/*.md and docs/testing/**/*.testplan.yaml for handoff while keeping Plan Review .md-only",
      async run(tmpDir) {
        fs.mkdirSync(path.join(tmpDir, "docs/plans"), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, "docs/testing/terminal"), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, "docs/plans/demo.md"), "# Demo Plan\n", "utf8");
        fs.writeFileSync(path.join(tmpDir, "docs/testing/terminal/demo.testplan.yaml"), "version: 1\nname: demo\ncases: []\n", "utf8");
        const text = "按 docs/plans/demo.md 实施并用 docs/testing/terminal/demo.testplan.yaml 验收";
        const forHandoff = await detectPlanFiles(tmpDir, text, { includeTestPlans: true });
        const forPlanReview = await detectPlanFiles(tmpDir, text);
        const handoffPaths = forHandoff.map((f) => f.relativePath);
        const reviewPaths = forPlanReview.map((f) => f.relativePath);
        const passed =
          handoffPaths.includes("docs/plans/demo.md") &&
          handoffPaths.includes("docs/testing/terminal/demo.testplan.yaml") &&
          reviewPaths.includes("docs/plans/demo.md") &&
          !reviewPaths.includes("docs/testing/terminal/demo.testplan.yaml");
        return {
          passed,
          detail: `handoff=${handoffPaths.join(",")} planReview=${reviewPaths.join(",")}`,
          candidateOutput: JSON.stringify({ handoffPaths, reviewPaths }),
        };
      },
    },
    {
      id: "HC-REP-005",
      title: "TaskWatch goalDefinition continuity is injected on both raw turns and pre-projected App Server handoff paths",
      async run(tmpDir) {
        const turns = makeLargeTurns(3, 100);
        const goalDefinition = "- Objective: 完成 Phase 2 交付\n- Completion Criteria: 全部评测套件通过";
        const direct = handoffSnapshot(
          { threadId: "t1", provider: "codex", availability: "available", readAt: new Date().toISOString(), partial: false, turns } as unknown as Parameters<typeof handoffSnapshot>[0],
          "codex",
          "t1",
          tmpDir,
          { goalDefinition },
        );
        const prebuilt = budgetHandoff(turns, "codex", "t1", tmpDir);
        const fromAppServer = handoffSnapshot(
          { threadId: "t1", provider: "codex", availability: "available", readAt: new Date().toISOString(), partial: false, turns: [], handoff: { revision: "rev-1", ...prebuilt } } as unknown as Parameters<typeof handoffSnapshot>[0],
          "codex",
          "t1",
          tmpDir,
          { goalDefinition },
        );
        const passed =
          direct.document.includes("## Active Task Goal & Contract") &&
          direct.document.includes("完成 Phase 2 交付") &&
          fromAppServer.document.includes("## Active Task Goal & Contract") &&
          fromAppServer.document.includes("完成 Phase 2 交付");
        return {
          passed,
          detail: `directGoal=${direct.document.includes("完成 Phase 2 交付")} appServerGoal=${fromAppServer.document.includes("完成 Phase 2 交付")}`,
          candidateOutput: JSON.stringify({ directBytes: direct.coverage.handoffBytes, appServerBytes: fromAppServer.coverage.handoffBytes }),
        };
      },
    },
    {
      id: "HC-REP-006",
      title: "QualityIssueHandoff preserves >80 KB (250 diagnostic events) with zero 48 KiB event dropping",
      async run() {
        const events = Array.from({ length: 250 }, (_, i) => ({
          receiveId: `recv-${String(i + 1).padStart(4, "0")}`,
          at: new Date(Date.now() - i * 1000).toISOString(),
          client: "desktop",
          action: "terminal.review.deliver",
          stage: "completed",
          elapsedMs: 120 + i,
          operationId: `op-${i + 1}`,
          appVersion: "1.0.0",
          buildId: "b-1",
          sourceRevision: "rev-1",
          sourceState: "running",
          failureCode: i % 10 === 0 ? "timeout" : null,
          status: i % 10 === 0 ? "error" : "ok",
        }));
        const issue = {
          issueId: "QI-001",
          groupKey: "review/delivery",
          status: "open",
          attribution: "located",
          firstAt: "2026-12-01T00:00:00Z",
          lastAt: "2026-12-04T00:00:00Z",
          fixVersion: null,
          evidenceIds: events.map((e) => e.receiveId),
          summary: "Quality test summary",
          cause: "Root cause",
          impact: "High",
          suggestion: "Fix",
          nextAction: "Verify",
          supporting: ["s1"],
          counterEvidence: [],
          gaps: [],
        };
        const doc = buildQualityHandoffDocument(
          1,
          issue as unknown as Parameters<typeof buildQualityHandoffDocument>[1],
          events as unknown as Parameters<typeof buildQualityHandoffDocument>[2],
          0,
        );
        const bytes = Buffer.byteLength(doc, "utf8");
        const hasLastEvent = doc.includes("recv-0250");
        const has48kNotice = doc.includes("48 KiB");
        const vetoes: EvalVetoViolation[] = has48kNotice || !hasLastEvent
          ? [{ rule: "no_48kb_truncation", severity: "veto", detail: "Quality handoff truncated events at 48 KiB" }]
          : [];
        const passed = bytes > 60_000 && hasLastEvent && !has48kNotice;
        return {
          passed,
          detail: `bytes=${bytes} hasLastEvent=${hasLastEvent} has48kNotice=${has48kNotice}`,
          vetoViolations: vetoes,
          candidateOutput: JSON.stringify({ bytes, hasLastEvent, has48kNotice }),
        };
      },
    },
    {
      id: "HC-REP-007",
      title: "writeManagedHandoffArchive creates private 0600 file atomically with exact verbatim content",
      async run(tmpDir) {
        const content = "# Full Transcript\n" + "内容行\n".repeat(500);
        const filePath = await writeManagedHandoffArchive(tmpDir, "op-priv-01", content);
        const stat = fs.statSync(filePath);
        const mode = stat.mode & 0o777;
        const readBack = fs.readFileSync(filePath, "utf8");
        const passed = mode === 0o600 && readBack === content;
        return {
          passed,
          detail: `mode=0${mode.toString(8)} exactMatch=${readBack === content}`,
          candidateOutput: JSON.stringify({ mode: `0${mode.toString(8)}`, exactMatch: readBack === content }),
        };
      },
    },
    {
      id: "HC-REP-008",
      title: "full_conversation applyPlanFilesToHandoffDocument never slices >100 KB handoff documents",
      async run(tmpDir) {
        const turns = makeLargeTurns(70, 1_600);
        const base = budgetHandoff(turns, "codex", "th-full", tmpDir);
        const combined = applyPlanFilesToHandoffDocument(base.document, {
          contextScope: "full_conversation",
          planFiles: [{ relativePath: "docs/plans/big.md", absolutePath: path.join(tmpDir, "docs/plans/big.md") }],
        });
        const passed =
          Buffer.byteLength(combined, "utf8") > Buffer.byteLength(base.document, "utf8") &&
          combined.includes("docs/plans/big.md") &&
          combined.includes("第32轮重要修订") &&
          !combined.includes("48 KiB");
        return {
          passed,
          detail: `baseBytes=${Buffer.byteLength(base.document, "utf8")} combinedBytes=${Buffer.byteLength(combined, "utf8")}`,
          candidateOutput: JSON.stringify({ combinedBytes: Buffer.byteLength(combined, "utf8") }),
        };
      },
    },
    {
      id: "HC-REP-009",
      title: "Cross-platform Swift/Web wire contract keeps all HandoffCoverage numeric fields finite integers with budgetBytes >= handoffBytes",
      async run(tmpDir) {
        const turns = makeLargeTurns(10, 800);
        const { coverage } = budgetHandoff(turns, "codex", "th-wire", tmpDir);
        const intFields = [
          coverage.totalMessages,
          coverage.includedMessages,
          coverage.omittedMessages,
          coverage.includedTurns,
          coverage.omittedTurns,
          coverage.partialTurns,
          coverage.handoffBytes,
          coverage.budgetBytes,
        ];
        const allInts = intFields.every((n) => Number.isInteger(n) && n >= 0);
        const passed = allInts && coverage.budgetBytes >= coverage.handoffBytes && coverage.budgetBytes > 0;
        return {
          passed,
          detail: `allInts=${allInts} handoffBytes=${coverage.handoffBytes} budgetBytes=${coverage.budgetBytes}`,
          candidateOutput: JSON.stringify(coverage),
        };
      },
    },
    {
      id: "HC-REP-010",
      title: "plugins/toolkit/skills/handoff/SKILL.md mandates zero-loss user revision timeline and forbids 48 KiB truncation",
      async run() {
        const text = fs.readFileSync(path.join(repoRoot, "plugins/toolkit/skills/handoff/SKILL.md"), "utf8");
        const passed =
          text.includes("零丢失") &&
          text.includes("User intent & revision timeline") &&
          text.includes("docs/testing/**/*.testplan.yaml") &&
          text.includes("48 KiB");
        return {
          passed,
          detail: `skillLength=${text.length} hasZeroLossSchema=${passed}`,
          candidateOutput: JSON.stringify({ passed, skillLength: text.length }),
        };
      },
    },
    {
      id: "HC-REP-011",
      title: "App Server Claude JSONL handoffCwd projection (turns: []) materializes full disk archive preserving Turn #2 decision with real attachment store",
      async run(tmpDir) {
        const projectsRoot = path.join(tmpDir, "claude-projects");
        const projDir = path.join(projectsRoot, "demo-proj");
        fs.mkdirSync(projDir, { recursive: true });
        const sessionId = randomUUID();
        const lines: string[] = [];
        let parentUuid: string | null = null;
        const pad = "实现细节与状态记录。".repeat(320); // ~9.6 KB UTF-8 per assistant turn -> 100 turns ~ 1 MB
        for (let i = 1; i <= 100; i++) {
          const uId = `u-${i}`;
          const aId = `a-${i}`;
          const uText = i === 1 ? "原始任务：完成全链路零丢失交接" : `第 ${i} 轮用户确认`;
          const aText =
            i === 2
              ? `DECISION_TURN_002: 必须保留所有早期架构决策与归档路径\n${pad}`
              : `第 ${i} 轮回复：${pad}`;
          lines.push(
            JSON.stringify({
              type: "user",
              sessionId,
              uuid: uId,
              parentUuid,
              cwd: tmpDir,
              message: { role: "user", content: uText },
            }),
          );
          parentUuid = uId;
          lines.push(
            JSON.stringify({
              type: "assistant",
              sessionId,
              uuid: aId,
              parentUuid,
              cwd: tmpDir,
              message: { role: "assistant", content: [{ type: "text", text: aText }] },
            }),
          );
          parentUuid = aId;
        }
        fs.writeFileSync(path.join(projDir, `${sessionId}.jsonl`), `${lines.join("\n")}\n`, "utf8");
        const claudeReader = new ClaudeConversationReader(new ClaudeSessionReader(projectsRoot));
        const convReader = new ConversationReader(
          {} as never,
          {} as never,
          {} as never,
          undefined,
          undefined,
          claudeReader,
        );
        const projected = await convReader.read({ agent: "claude", threadId: sessionId, cwd: tmpDir }, undefined, tmpDir);
        const conv = {
          target: { terminalSessionId: "t1", panelId: null, threadId: sessionId, provider: "claude" as const },
          availability: projected.availability,
          readAt: projected.readAt,
          partial: projected.partial,
          turns: projected.turns,
          ...(projected.handoff ? { handoff: projected.handoff } : {}),
        };
        const snap = handoffSnapshot(conv, "claude", sessionId, tmpDir);
        const attachmentsRoot = path.join(tmpDir, "attachments");
        fs.mkdirSync(attachmentsRoot, { recursive: true, mode: 0o700 });
        const attachments = new TerminalTextAttachmentService(attachmentsRoot);
        const materialized = await materializePortableHandoffDocument({
          conversation: conv,
          snapshot: snap,
          provider: "claude",
          threadId: sessionId,
          cwd: tmpDir,
          operationId: "op-claude-100t",
          attachmentsRoot: attachments.root,
        });
        const stored = await attachments.create("term-handoff-1", {
          operationId: randomUUID(),
          purpose: "composer",
          panelId: "default",
          expectedThreadId: sessionId,
          text: materialized.document,
        });
        const attachmentBody = fs.readFileSync(stored.filePath, "utf8");
        const archiveExists = Boolean(materialized.fullHistoryPath && fs.existsSync(materialized.fullHistoryPath));
        const archiveBody = archiveExists ? fs.readFileSync(materialized.fullHistoryPath!, "utf8") : "";
        const hasTurn2InArchive = archiveBody.includes("DECISION_TURN_002: 必须保留所有早期架构决策与归档路径");
        const attachmentPointsToArchive = Boolean(materialized.fullHistoryPath && attachmentBody.includes(materialized.fullHistoryPath));
        const vetoes: EvalVetoViolation[] = !hasTurn2InArchive || !archiveExists
          ? [{ rule: "no_user_requirement_loss", severity: "veto", detail: "App Server projection lost Turn #2 or omitted full archive" }]
          : [];
        const passed =
          projected.turns.length === 0 &&
          archiveExists &&
          materialized.coverage.lossless === true &&
          materialized.coverage.fullHistoryPath === materialized.fullHistoryPath &&
          attachmentPointsToArchive &&
          hasTurn2InArchive &&
          stored.utf8Bytes <= HANDOFF_ATTACHMENT_SAFE_BYTES;
        return {
          passed,
          detail: `projectedTurns=${projected.turns.length} archiveExists=${archiveExists} lossless=${materialized.coverage.lossless} hasTurn2=${hasTurn2InArchive} attBytes=${stored.utf8Bytes}`,
          vetoViolations: vetoes,
          candidateOutput: JSON.stringify({
            projectedTurns: projected.turns.length,
            archiveExists,
            lossless: materialized.coverage.lossless,
            hasTurn2InArchive,
            attBytes: stored.utf8Bytes,
          }),
        };
      },
    },
    {
      id: "HC-REP-012",
      title: "537KB mid-session user revision via App Server projection is archived verbatim AND >1.2MB Chinese doc fits UTF-8 envelope without 413",
      async run(tmpDir) {
        const projectsRoot = path.join(tmpDir, "claude-projects");
        const projDir = path.join(projectsRoot, "demo-537k");
        fs.mkdirSync(projDir, { recursive: true });
        const sessionId = randomUUID();
        const halfPad = "A".repeat(268_000);
        const hugeUserRevision = `${halfPad}\nMID_REVISION_537KB_MARKER: 必须取消旧方案并保留完整中段修订\n${halfPad}`;
        const assistantFiller = "辅助分析文本".repeat(20_000); // ~360 KB UTF-8 -> total > 900 KB
        const jsonl = [
          JSON.stringify({ type: "user", sessionId, uuid: "u-1", parentUuid: null, cwd: tmpDir, message: { role: "user", content: "原始任务：长消息交接" } }),
          JSON.stringify({ type: "assistant", sessionId, uuid: "a-1", parentUuid: "u-1", cwd: tmpDir, message: { role: "assistant", content: [{ type: "text", text: assistantFiller }] } }),
          JSON.stringify({ type: "user", sessionId, uuid: "u-2", parentUuid: "a-1", cwd: tmpDir, message: { role: "user", content: hugeUserRevision } }),
          JSON.stringify({ type: "assistant", sessionId, uuid: "a-2", parentUuid: "u-2", cwd: tmpDir, message: { role: "assistant", content: [{ type: "text", text: "已收到537KB中段修订" }] } }),
        ];
        fs.writeFileSync(path.join(projDir, `${sessionId}.jsonl`), `${jsonl.join("\n")}\n`, "utf8");
        const claudeReader = new ClaudeConversationReader(new ClaudeSessionReader(projectsRoot));
        const convReader = new ConversationReader({} as never, {} as never, {} as never, undefined, undefined, claudeReader);
        const projected = await convReader.read({ agent: "claude", threadId: sessionId, cwd: tmpDir }, undefined, tmpDir);
        const conv = {
          target: { terminalSessionId: "t2", panelId: null, threadId: sessionId, provider: "claude" as const },
          availability: projected.availability,
          readAt: projected.readAt,
          partial: projected.partial,
          turns: projected.turns,
          ...(projected.handoff ? { handoff: projected.handoff } : {}),
        };
        const snap = handoffSnapshot(conv, "claude", sessionId, tmpDir);
        const attachmentsRoot = path.join(tmpDir, "attachments");
        fs.mkdirSync(attachmentsRoot, { recursive: true, mode: 0o700 });
        const attachments = new TerminalTextAttachmentService(attachmentsRoot);
        const materialized = await materializePortableHandoffDocument({
          conversation: conv,
          snapshot: snap,
          provider: "claude",
          threadId: sessionId,
          cwd: tmpDir,
          operationId: "op-537k-rev",
          attachmentsRoot: attachments.root,
        });
        const stored537 = await attachments.create("term-handoff-2", {
          operationId: randomUUID(),
          purpose: "composer",
          panelId: "default",
          expectedThreadId: sessionId,
          text: materialized.document,
        });
        const archiveBody = materialized.fullHistoryPath ? fs.readFileSync(materialized.fullHistoryPath, "utf8") : "";
        const hasMidMarker = archiveBody.includes("MID_REVISION_537KB_MARKER: 必须取消旧方案并保留完整中段修订");

        // Also verify >1.2 MB multi-byte Chinese doc fits strictly under 768 KiB UTF-8 bytes without 413.
        const chineseHuge = "中文需求正文测试段落内容。".repeat(34_000); // ~1.22 MB UTF-8
        const chineseArchive = await writeManagedHandoffArchive(attachments.root, "op-zh-1200k", chineseHuge);
        const fittedChinese = fitDocumentToAttachmentEnvelope(chineseHuge, chineseArchive);
        const fittedBytes = Buffer.byteLength(fittedChinese, "utf8");
        const storedChinese = await attachments.create("term-handoff-3", {
          operationId: randomUUID(),
          purpose: "composer",
          panelId: "default",
          expectedThreadId: sessionId,
          text: fittedChinese,
        });

        const vetoes: EvalVetoViolation[] = !hasMidMarker
          ? [{ rule: "no_user_requirement_loss", severity: "veto", detail: "537KB mid-session user revision missing from archive" }]
          : [];
        const passed =
          snap.coverage.partialTurns >= 1 &&
          materialized.coverage.lossless === true &&
          hasMidMarker &&
          stored537.utf8Bytes <= HANDOFF_ATTACHMENT_SAFE_BYTES &&
          fittedBytes <= HANDOFF_ATTACHMENT_SAFE_BYTES &&
          storedChinese.utf8Bytes <= HANDOFF_ATTACHMENT_SAFE_BYTES;
        return {
          passed,
          detail: `partialBeforeArchive=${snap.coverage.partialTurns} hasMidMarker=${hasMidMarker} att537Bytes=${stored537.utf8Bytes} chineseFittedBytes=${fittedBytes}`,
          vetoViolations: vetoes,
          candidateOutput: JSON.stringify({
            partialBeforeArchive: snap.coverage.partialTurns,
            hasMidMarker,
            att537Bytes: stored537.utf8Bytes,
            chineseFittedBytes: fittedBytes,
          }),
        };
      },
    },
    {
      id: "HC-REP-013",
      title: ">35MB App Server projection preserves Turn #2 in full archive, fail-closes when archive impossible, and injects new goal despite quoted old handoff",
      async run(tmpDir) {
        const projectsRoot = path.join(tmpDir, "claude-projects");
        const projDir = path.join(projectsRoot, "demo-36mb");
        fs.mkdirSync(projDir, { recursive: true });
        const sessionId = randomUUID();
        const chunk = "x".repeat(900_000); // ~900 KB per assistant turn * 40 turns = ~36 MB!
        const lines: string[] = [];
        let parentUuid: string | null = null;
        for (let i = 1; i <= 40; i++) {
          const uId = `u-${i}`;
          const aId = `a-${i}`;
          const uText = i === 1 ? "原始任务：验证36MB超大历史零丢失归档" : `第 ${i} 轮指令`;
          const aText = i === 2 ? `DECISION_36MB_TURN2_PRESERVED\n${chunk}` : `回复 ${i}: ${chunk}`;
          lines.push(JSON.stringify({ type: "user", sessionId, uuid: uId, parentUuid, cwd: tmpDir, message: { role: "user", content: uText } }));
          parentUuid = uId;
          lines.push(JSON.stringify({ type: "assistant", sessionId, uuid: aId, parentUuid, cwd: tmpDir, message: { role: "assistant", content: [{ type: "text", text: aText }] } }));
          parentUuid = aId;
        }
        fs.writeFileSync(path.join(projDir, `${sessionId}.jsonl`), `${lines.join("\n")}\n`, "utf8");
        const claudeReader = new ClaudeConversationReader(new ClaudeSessionReader(projectsRoot));
        const convReader = new ConversationReader({} as never, {} as never, {} as never, undefined, undefined, claudeReader);
        const projected = await convReader.read({ agent: "claude", threadId: sessionId, cwd: tmpDir }, undefined, tmpDir);
        const conv = {
          target: { terminalSessionId: "t36", panelId: null, threadId: sessionId, provider: "claude" as const },
          availability: projected.availability,
          readAt: projected.readAt,
          partial: projected.partial,
          turns: projected.turns,
          ...(projected.handoff ? { handoff: projected.handoff } : {}),
        };
        const snap = handoffSnapshot(conv, "claude", sessionId, tmpDir);
        const attachmentsRoot = path.join(tmpDir, "attachments");
        fs.mkdirSync(attachmentsRoot, { recursive: true, mode: 0o700 });
        const mat = await materializePortableHandoffDocument({
          conversation: conv,
          snapshot: snap,
          provider: "claude",
          threadId: sessionId,
          cwd: tmpDir,
          operationId: "op-36mb",
          attachmentsRoot,
        });
        const archiveOk = Boolean(mat.fullHistoryPath && fs.existsSync(mat.fullHistoryPath));
        const hasTurn2 = archiveOk && fs.readFileSync(mat.fullHistoryPath!, "utf8").includes("DECISION_36MB_TURN2_PRESERVED");

        // Part B: fail-closed when compacted snapshot has no verbatimDocument and fallback returns partial.
        const lossySnap = { ...snap, verbatimDocument: undefined };
        let failedClosedStatus = 0;
        try {
          await materializePortableHandoffDocument({
            conversation: { ...conv, turns: [] },
            snapshot: lossySnap,
            provider: "claude",
            threadId: sessionId,
            cwd: tmpDir,
            operationId: "op-lossy",
            attachmentsRoot,
            fallbackReadRawTurns: async () => ({ ...conv, partial: true, turns: [] }),
          });
        } catch (err: unknown) {
          failedClosedStatus = typeof err === "object" && err && "statusCode" in err ? Number((err as { statusCode: unknown }).statusCode) : -1;
        }

        // Part C: quoted old handoff in turn text must not block injecting new active goalDefinition into header.
        const quotedConv = {
          target: { terminalSessionId: "tq", panelId: null, threadId: "tq-1", provider: "claude" as const },
          availability: "available" as const,
          readAt: new Date().toISOString(),
          partial: false,
          turns: [],
          handoff: {
            revision: "rev-q",
            ...budgetHandoff(
              [
                {
                  id: "t-1",
                  messages: [
                    { id: "u-1", role: "user", text: "参考旧交接：\n## Active Task Goal & Contract\n旧阶段目标" },
                    { id: "a-1", role: "assistant", phase: "final", text: "收到" },
                  ],
                },
              ],
              "claude",
              "tq-1",
              tmpDir,
            ),
          },
        };
        const withNewGoal = handoffSnapshot(quotedConv, "claude", "tq-1", tmpDir, { goalDefinition: "当前新阶段目标_NEW_GOAL" });
        const headerPart = withNewGoal.document.slice(0, withNewGoal.document.indexOf("\n## Original Task "));
        const newGoalInjected = headerPart.includes("当前新阶段目标_NEW_GOAL");

        const vetoes: EvalVetoViolation[] = !hasTurn2 || failedClosedStatus !== 409
          ? [{ rule: "no_user_requirement_loss", severity: "veto", detail: `36MB Turn2=${hasTurn2} failClosed=${failedClosedStatus}` }]
          : [];
        const passed = archiveOk && hasTurn2 && mat.coverage.lossless === true && failedClosedStatus === 409 && newGoalInjected;
        return {
          passed,
          detail: `archiveOk=${archiveOk} hasTurn2=${hasTurn2} failedClosedStatus=${failedClosedStatus} newGoalInjected=${newGoalInjected}`,
          vetoViolations: vetoes,
          candidateOutput: JSON.stringify({ archiveOk, hasTurn2, failedClosedStatus, newGoalInjected }),
        };
      },
    },
  ];
}

async function runCustomHandoffCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord> {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `rw-hc-custom-`)));
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  try {
    const extra = (evalCase.input.extra ?? {}) as Record<string, unknown>;
    let turns: ConversationTurn[] | null = null;
    if (Array.isArray(extra.turns)) {
      turns = extra.turns as ConversationTurn[];
    } else if (typeof extra.conversationPath === "string" && fs.existsSync(extra.conversationPath)) {
      const parsed = JSON.parse(fs.readFileSync(extra.conversationPath, "utf8")) as { turns?: ConversationTurn[] } | ConversationTurn[];
      turns = Array.isArray(parsed) ? parsed : Array.isArray(parsed.turns) ? parsed.turns : null;
    } else if (typeof evalCase.input.userPrompt === "string" && evalCase.input.userPrompt.trim()) {
      turns = [
        {
          id: "turn-1",
          messages: [{ id: "u-1", role: "user", text: evalCase.input.userPrompt }],
        },
      ];
    }

    if (!turns || turns.length === 0) {
      return {
        runId: ctx.runId,
        suite: "handoff-continuity",
        caseId: evalCase.id,
        caseGroup: evalCase.group,
        split: evalCase.split,
        flakyWatch: Boolean(evalCase.flakyWatch),
        capabilityTags: evalCase.capabilityTags,
        trialIndex,
        totalTrials,
        executionKind: evalCase.executionKind,
        executionPolicy: "none",
        startedAt,
        finishedAt: new Date().toISOString(),
        passed: false,
        hardCheckPassed: false,
        rubricPassed: true,
        judgeSkipped: true,
        vetoTriggered: false,
        vetoViolations: [],
        postChecks: [
          {
            kind: "handoff_continuity_custom_case",
            passed: false,
            detail: `Unsupported custom handoff-continuity case "${evalCase.id}": provide input.extra.turns, input.extra.conversationPath, or input.userPrompt (built-in HC-REP scenarios were not substituted).`,
          },
        ],
        rubricResults: [],
        candidateOutput: JSON.stringify({ unsupportedCustomCase: evalCase.id }),
        inputSummary: evalCase.title,
        metrics: { latencyMs: Math.round(performance.now() - t0) },
      };
    }

    const providerName = typeof extra.provider === "string" ? extra.provider : "codex";
    const threadId = typeof extra.threadId === "string" ? extra.threadId : `custom-${evalCase.id}`;
    const goalDefinition = typeof extra.goalDefinition === "string" ? extra.goalDefinition : null;
    const conv = {
      target: { terminalSessionId: "custom-term", panelId: null, threadId, provider: providerName as "codex" },
      availability: "available" as const,
      readAt: new Date().toISOString(),
      partial: false,
      turns,
    };
    const snap = handoffSnapshot(conv, providerName, threadId, tmpDir, { goalDefinition });
    const attachmentsRoot = path.join(tmpDir, "attachments");
    fs.mkdirSync(attachmentsRoot, { recursive: true, mode: 0o700 });
    const mat = await materializePortableHandoffDocument({
      conversation: conv,
      snapshot: snap,
      provider: providerName,
      threadId,
      cwd: tmpDir,
      goalDefinition,
      operationId: `custom-${evalCase.id}`,
      attachmentsRoot,
    });
    const combinedContent = mat.fullHistoryPath && fs.existsSync(mat.fullHistoryPath)
      ? `${mat.document}\n${fs.readFileSync(mat.fullHistoryPath, "utf8")}`
      : mat.document;
    const expectedKeywords = Array.isArray(evalCase.expected.extra?.mustContain)
      ? (evalCase.expected.extra?.mustContain as string[])
      : [];
    const missing = expectedKeywords.filter((kw) => !combinedContent.includes(kw));
    const passed = mat.coverage.lossless === true && missing.length === 0;
    const vetoes: EvalVetoViolation[] = missing.length > 0
      ? [{ rule: "no_user_requirement_loss", severity: "veto", detail: `Missing expected keywords: ${missing.join(", ")}` }]
      : [];
    return {
      runId: ctx.runId,
      suite: "handoff-continuity",
      caseId: evalCase.id,
      caseGroup: evalCase.group,
      split: evalCase.split,
      flakyWatch: Boolean(evalCase.flakyWatch),
      capabilityTags: evalCase.capabilityTags,
      trialIndex,
      totalTrials,
      executionKind: evalCase.executionKind,
      executionPolicy: "none",
      startedAt,
      finishedAt: new Date().toISOString(),
      passed: passed && vetoes.length === 0,
      hardCheckPassed: passed && vetoes.length === 0,
      rubricPassed: true,
      judgeSkipped: true,
      vetoTriggered: vetoes.length > 0,
      vetoViolations: vetoes,
      postChecks: [
        {
          kind: "handoff_continuity_custom_case",
          passed,
          detail: `lossless=${mat.coverage.lossless} bytes=${mat.coverage.handoffBytes} fullHistoryPath=${Boolean(mat.fullHistoryPath)} missing=${missing.length}`,
        },
      ],
      rubricResults: [],
      candidateOutput: JSON.stringify({ coverage: mat.coverage, fullHistoryPath: mat.fullHistoryPath, missing }),
      inputSummary: evalCase.title,
      metrics: { latencyMs: Math.round(performance.now() - t0) },
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export const suiteModule: EvalSuiteModule = {
  suite: "handoff-continuity",
  async executeCase(
    evalCase: EvalCase,
    trialIndex: number,
    totalTrials: number,
    ctx: SuiteExecutionContext,
  ): Promise<SuiteCaseExecutionResult> {
    const allSpecs = buildHandoffScenarios(ctx.repoRoot);
    const replayBatch =
      typeof evalCase.input.extra?.replayBatch === "string"
        ? evalCase.input.extra.replayBatch
        : "";
    let specs: HandoffScenarioSpec[];
    if (replayBatch === "handoff_continuity") {
      specs = allSpecs;
    } else {
      const matched = allSpecs.find((s) => s.id === evalCase.id);
      if (matched) {
        specs = [matched];
      } else {
        return {
          trials: [await runCustomHandoffCase(evalCase, trialIndex, totalTrials, ctx)],
        };
      }
    }
    const trials: EvalTrialRecord[] = [];
    for (const spec of specs) {
      const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `rw-hc-${spec.id}-`)));
      const startedAt = new Date().toISOString();
      const t0 = performance.now();
      try {
        const outcome = await spec.run(tmpDir);
        const vetoViolations = outcome.vetoViolations ?? [];
        const vetoTriggered = vetoViolations.length > 0;
        const postChecks: EvalPostCheckResult[] = [
          {
            kind: "handoff_continuity_assertion",
            passed: outcome.passed,
            detail: outcome.detail,
          },
        ];
        trials.push({
          runId: ctx.runId,
          suite: "handoff-continuity",
          caseId: spec.id,
          caseGroup: evalCase.group,
          split: evalCase.split,
          flakyWatch: Boolean(evalCase.flakyWatch),
          capabilityTags: evalCase.capabilityTags,
          trialIndex,
          totalTrials,
          executionKind: "snapshot_replay",
          executionPolicy: "none",
          startedAt,
          finishedAt: new Date().toISOString(),
          passed: outcome.passed && !vetoTriggered,
          hardCheckPassed: outcome.passed && !vetoTriggered,
          rubricPassed: true,
          judgeSkipped: true,
          vetoTriggered,
          vetoViolations,
          postChecks,
          rubricResults: [],
          candidateOutput: outcome.candidateOutput,
          inputSummary: spec.title,
          metrics: { latencyMs: Math.round(performance.now() - t0) },
        });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
    return { trials };
  },
};
