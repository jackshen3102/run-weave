import { mkdir, writeFile, chmod } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { CodeReviewReport, CodeReviewSnapshot } from "@runweave/shared/terminal/code-review";
import { atomicJson, CodeReviewError, CodeReviewStore, MAX_REVIEW_REPORT_BYTES, readOwnedFile, REVIEW_REPORT_FILENAME } from "./store";
import type { ReviewRequirements } from "./requirements";
const text = z.string().min(1).max(16000);
const kind = z.enum(["staged", "working", "plan"]);
const refs = z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)).max(100);
export const codeReviewReportSchema = z.object({
  scope: z.enum(["code", "code_and_goals", "plan", "plan_and_goals"]).optional(),
  schemaVersion: z.literal(1), reviewId: z.string(), snapshotId: z.string(), fingerprint: z.string(),
  summary: text, findings: z.array(z.object({
    severity: z.enum(["P0", "P1", "P2", "P3"]), title: text, path: text, changeKind: kind,
    side: z.enum(["old", "new"]), lineStart: z.number().int().positive(), lineEnd: z.number().int().positive(),
    impact: text, basis: z.enum(["static", "runtime"]), evidenceRefs: refs,
  }).strict()).max(500),
  checks: z.array(z.object({ description: text, status: z.enum(["passed", "failed", "not_run"]),
    environment: text, observedResult: text, evidenceRefs: refs,
    beforeFingerprint: z.string().nullable(), afterFingerprint: z.string().nullable(),
  }).strict()).max(500),
  reviewedChanges: z.array(z.object({ path: text, changeKind: kind }).strict()).max(10000),
  limitations: z.array(text).max(10000), coverageComplete: z.boolean(), cleanup: text,
  artifacts: z.array(z.object({ artifactId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/), path: text,
    mimeType: z.enum(["text/plain", "application/json", "image/png", "image/jpeg"]),
  }).strict()).max(100),
}).strict();

/** Structural validation cannot establish semantic correctness or actual reproduction. */
export async function saveReviewReport(store: CodeReviewStore, reviewId: string, snapshot: CodeReviewSnapshot, submission: string, requirements?: ReviewRequirements | null): Promise<CodeReviewReport> {
  if (Buffer.byteLength(submission) > MAX_REVIEW_REPORT_BYTES) throw new CodeReviewError(413, "report_invalid", "报告超过大小上限");
  let report: CodeReviewReport;
  try { report = codeReviewReportSchema.parse(JSON.parse(submission.replace(/^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/, "$1"))); }
  catch { throw new CodeReviewError(422, "report_invalid", "最终报告不是约定的完整 JSON"); }
  const invalid = (message: string): never => { throw new CodeReviewError(422, "report_invalid", message); };
  if (report.reviewId !== reviewId || report.snapshotId !== snapshot.snapshotId || report.fingerprint !== snapshot.fingerprint)
    invalid("报告身份或快照指纹不匹配");
  const isPlan = snapshot.kind === "plan";
  const key = (item: { path: string; changeKind: string }) => JSON.stringify([item.changeKind, item.path]);
  const entries = new Map(snapshot.entries.map((entry) => [key(entry), entry]));
  const reviewed = new Set(report.reviewedChanges.map(key));
  if (reviewed.size !== report.reviewedChanges.length || [...reviewed].some((id) => !entries.has(id))) invalid("报告包含重复或范围外的受审项");
  for (const entry of snapshot.entries) {
    if (!entry.omission && !reviewed.has(key(entry))) invalid("报告未逐项交代受审文件");
  }
  for (const finding of report.findings) {
    if (isPlan) {
      if (finding.changeKind !== "plan" || finding.side !== "new") {
        invalid("计划 Review 问题必须定位到冻结计划文件（changeKind=plan, side=new）");
      }
    } else {
      if (finding.changeKind === "plan") invalid("代码 Review 不允许使用 changeKind=plan");
      const isDeterministicStaticP0 = finding.basis === "static" && finding.severity === "P0";
      if (finding.basis !== "runtime" && !isDeterministicStaticP0) {
        invalid("代码 Review 仅接受已实际复现的问题（basis=runtime），或具备确定性编译/类型/安全工具证据的静态 P0 阻断问题（basis=static 且 severity=P0）");
      }
    }
    const entry = entries.get(key(finding));
    const content = entry?.[finding.side].content;
    if (content === null || content === undefined || finding.lineEnd < finding.lineStart || finding.lineEnd > content.split("\n").length)
      invalid("问题位置不属于快照可读侧");
    if (!finding.evidenceRefs.length) invalid("问题缺少复现证据引用");
  }
  for (const check of report.checks) {
    if (check.status !== "not_run" && (check.beforeFingerprint !== snapshot.fingerprint || check.afterFingerprint !== snapshot.fingerprint || !check.evidenceRefs.length)) {
      check.status = "not_run";
      check.observedResult = "缺少同版指纹或运行证据，原结果不能作为快照验证。";
      report.coverageComplete = false;
    }
  }
  // Reproduction, source provenance and version checks may supply separate
  // evidence. Every reference must be covered, but not by the same check.
  const executedEvidence = new Set(report.checks.filter((check) => check.status !== "not_run" &&
    check.beforeFingerprint === snapshot.fingerprint && check.afterFingerprint === snapshot.fingerprint)
    .flatMap((check) => check.evidenceRefs));
  for (const finding of report.findings) {
    if (!finding.evidenceRefs.every((id) => executedEvidence.has(id)))
      invalid(isPlan ? "计划问题缺少关联的同版已执行核查" : "运行时问题缺少关联的同版已执行检查");
  }
  if (isPlan) {
    if (report.scope && !["plan", "plan_and_goals"].includes(report.scope)) {
      invalid("计划 Review 报告 scope 必须为 plan 或 plan_and_goals");
    }
    report.scope = requirements?.availability === "available" ? report.scope ?? "plan_and_goals" : "plan";
    if (report.scope === "plan") {
      report.summary = `仅计划文档审查，未核验用户目标。${report.summary}`;
    } else if (!report.checks.some((check) => check.description.startsWith("目标核验："))) {
      report.limitations.push("未逐项交代目标核验，仅有计划审查结果。");
    }
  } else {
    if (report.scope && !["code", "code_and_goals"].includes(report.scope)) {
      invalid("代码 Review 报告 scope 必须为 code 或 code_and_goals");
    }
    report.scope = requirements?.availability === "available" ? report.scope ?? "code_and_goals" : "code";
    if (report.scope === "code") {
      report.summary = `仅代码审查，未核验用户目标。${report.summary}`;
    } else {
      if (!report.checks.some((check) => check.description.startsWith("目标核验：")))
        report.limitations.push("未逐项交代目标核验，仅有代码审查结果。");
    }
  }
  report.limitations = [...new Set([...report.limitations, ...snapshot.omissions])];
  if (snapshot.omissions.length || report.checks.some((check) => check.status !== "passed") || report.limitations.length)
    report.coverageComplete = false;
  const ids = new Set<string>();
  let total = 0;
  const artifactDir = path.join(store.saved(reviewId), "artifacts");
  await mkdir(artifactDir, { recursive: true, mode: 0o700 });
  for (const artifact of report.artifacts) {
    if (ids.has(artifact.artifactId)) invalid("重复产物 ID");
    ids.add(artifact.artifactId);
    const bytes = await readOwnedFile(store.output(reviewId), artifact.path, 20 * 1024 * 1024);
    total += bytes.length;
    if (total > 64 * 1024 * 1024) invalid("证据超过本轮大小上限");
    // Copy into Backend-owned names. HTTP never opens the model's path again.
    const file = path.join(artifactDir, artifact.artifactId);
    await writeFile(file, bytes, { mode: 0o600 }); await chmod(file, 0o600);
  }
  for (const item of [...report.findings, ...report.checks])
    if (item.evidenceRefs.some((id) => !ids.has(id))) invalid("报告引用未登记的证据");
  if (Buffer.byteLength(JSON.stringify(report)) > MAX_REVIEW_REPORT_BYTES) invalid("归档报告超过大小上限");
  await atomicJson(path.join(store.saved(reviewId), REVIEW_REPORT_FILENAME), report);
  return report;
}
