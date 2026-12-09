import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, readFile, rename, unlink, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type { CodeReviewRun, CreateCodeReviewRequest, CodeReviewSnapshot, CodeReviewReport } from "@runweave/shared/terminal/code-review";
import type { SourceReplyBaseline } from "../source-reply/index";
import { syncCaseReviewBudgetFields } from "./limits";


export class CodeReviewError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
/** Frozen user sources only. Never hand off implementation reasoning or self-assessment. */
export interface ReviewRequirements {
  version: 1;
  availability: "available" | "unavailable";
  reason: string;
  digest: string;
  messages: Array<{ id: string; text: string }>;
  plans: Array<{ path: string; sourceMessageIds: string[]; digest: string; text: string }>;
  omissions: string[];
  /** Absolute path to complete verbatim archive when full user requirements exceed inline comfort size. */
  fullHistoryPath?: string;
  /** Total filtered user messages captured before any inline anchoring. */
  totalUserMessages?: number;
}

export interface SourceBinding {
  terminalId: string; projectId: string; rootPath: string;
  replyTarget?: { panelId: string | null; threadId: string; provider?: string; baseline?: SourceReplyBaseline };
  /** Safety binding for non-replyTo review delivery (code & plan); prevents writing into a switched or busy session. */
  deliveryGuard?: { bound: false } | { bound: true; panelId: string | null; threadId: string; provider: string; baseline?: SourceReplyBaseline };
}
export interface ReviewSleepInterval {
  startAt: number;
  endAt: number;
  adjustedMs: number;
}
export interface ReviewRecord {
  run: CodeReviewRun;
  trajectoryId?: string;
  parentSpanId?: string;
  requests: Array<{ terminalId: string; request: CreateCodeReviewRequest }>;
  source: SourceBinding;
  snapshotId: string | null;
  snapshotFingerprint?: string | null;
  reviewerTaskId: string;
  reviewerThreadId: string | null;
  reviewerModel?: string | null;
  reviewerReasoningEffort?: string | null;
  reuseFromReviewId?: string;
  startedAt: number;
  activeElapsedMs?: number;
  lastProgressTickAt?: number;
  sleepAdjustedMs?: number;
  sleepIntervals?: ReviewSleepInterval[];
  dispatchId: string;
  /** Number of 1-turn 422 report_invalid repair prompts already sent in this review run. */
  repairAttempts?: number;
  /** Older dispatched turns submit their report in the native final. */
  reportSource?: "file";
  recovered: boolean;
  delivery: {
    deliveryId: string;
    reportHash: string | null;
    attemptedAt: string | null;
    firstDeferredAt?: string | null;
    firstDraftDeferredAt?: string | null;
  };
}
export const REVIEW_REPORT_FILENAME = "report.json";
export const MAX_REVIEW_REPORT_BYTES = 2 * 1024 * 1024;

export function getReviewRecordSourceThreadId(record: ReviewRecord): string | null {
  if (record.run.sourceThreadId !== undefined) return record.run.sourceThreadId;
  if (record.source.replyTarget?.threadId) return record.source.replyTarget.threadId;
  if (record.source.deliveryGuard?.bound && record.source.deliveryGuard.threadId) {
    return record.source.deliveryGuard.threadId;
  }
  return null;
}

export function resetReviewPhaseClock(record: ReviewRecord, now: number): void {
  record.startedAt = now;
  record.activeElapsedMs = 0;
  record.lastProgressTickAt = now;
  record.sleepAdjustedMs = 0;
  record.sleepIntervals = [];
}

export async function atomicJson(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(value)); await handle.sync(); await handle.close();
    await rename(temporary, file);
  } finally { await handle.close().catch(() => undefined); await unlink(temporary).catch(() => undefined); }
}

/** Reject every symlink component, including links that happen to point inside. */
export async function readOwnedFile(root: string, relative: string, maxBytes: number): Promise<Buffer> {
  if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).some((part) => !part || part === "." || part === ".."))
    throw new CodeReviewError(403, "artifact_invalid", "产物路径无效");
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || await realpath(root) !== path.resolve(root))
    throw new CodeReviewError(403, "artifact_invalid", "产物目录不可越界或使用符号链接");
  let current = root;
  for (const part of relative.split("/")) {
    current = path.join(current, part);
    if ((await lstat(current)).isSymbolicLink()) throw new CodeReviewError(403, "artifact_invalid", "产物不能使用符号链接");
  }
  const handle = await open(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new CodeReviewError(413, "artifact_invalid", "产物类型或大小不支持");
    const buffer = Buffer.alloc(Math.min(stat.size + 1, maxBytes + 1));
    let length = 0;
    while (length < buffer.length) {
      const result = await handle.read(buffer, length, buffer.length - length, length);
      if (!result.bytesRead) break;
      length += result.bytesRead;
    }
    const after = await handle.stat();
    const listed = await lstat(current);
    if (await realpath(current) !== current || listed.ino !== stat.ino || listed.dev !== stat.dev ||
        length !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs)
      throw new CodeReviewError(409, "artifact_changed", "产物读取时已变化");
    return buffer.subarray(0, length);
  } finally { await handle.close(); }
}

export class CodeReviewStore {
  backendIdentity = randomUUID();
  readonly records = new Map<string, ReviewRecord>();
  private tail = Promise.resolve();
  private failed = false;
  constructor(public directory: string) {}
  input(id: string) { return path.join(this.directory, id, "input"); }
  output(id: string) { return path.join(this.directory, id, "output"); }
  saved(id: string) { return path.join(this.directory, id, "saved"); }
  async initialize() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    this.directory = await realpath(this.directory);
    await chmod(this.directory, 0o700);
    try {
      const ledger = JSON.parse(await readFile(path.join(this.directory, "state.json"), "utf8"));
      if (ledger.schemaVersion !== 1 || !Array.isArray(ledger.records)) throw new Error("Invalid code review ledger");
      if (typeof ledger.backendIdentity === "string") this.backendIdentity = ledger.backendIdentity;
      for (const record of ledger.records as ReviewRecord[]) {
        if (!/^[a-f0-9-]{36}$/.test(record.run.reviewId) || this.records.has(record.run.reviewId)) throw new Error("Invalid code review ID");
        record.run.kind ??= "code";
        record.run.sourceThreadId = getReviewRecordSourceThreadId(record);
        record.run.caseId ??= record.run.reviewId;
        record.run.round ??= 1;
        record.run.caseStatus ??= record.run.phase === "completed" && record.run.findingCount === 0 ? "passed" : "open";
        record.run.reviewerProvider ??= "codex";
        record.run.reviewerProfileId ??= null;
        record.run.reviewerSelectionNote ??= null;
        record.recovered = true;
        if (record.run.delivery === "writing") { record.run.delivery = "unknown"; record.run.deliveryError = "Backend 重启前回传结果不确定，不自动重复注入"; }
        this.records.set(record.run.reviewId, record);
      }
      const seenCases = new Set<string>();
      for (const record of this.records.values()) {
        if (seenCases.has(record.run.caseId)) continue;
        seenCases.add(record.run.caseId);
        syncCaseReviewBudgetFields(this.records.values(), record.run.caseId);
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await this.save();
  }
  async prepare(id: string) {
    for (const dir of [path.join(this.directory, id), this.input(id), this.output(id), this.saved(id)]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (await realpath(dir) !== path.resolve(dir) || (await lstat(dir)).isSymbolicLink())
        throw new CodeReviewError(403, "directory_invalid", "Review 目录不能使用符号链接");
    }
  }
  assertWritable() { if (this.failed) throw new CodeReviewError(503, "storage_unavailable", "Review 存储不可用，自动输入已停用"); }
  save(): Promise<void> {
    this.assertWritable();
    const body = structuredClone({ schemaVersion: 1, backendIdentity: this.backendIdentity, records: [...this.records.values()] });
    const work = this.tail.then(() => atomicJson(path.join(this.directory, "state.json"), body));
    this.tail = work;
    void work.catch(() => { this.failed = true; });
    return work;
  }
  async snapshot(id: string): Promise<CodeReviewSnapshot> {
    return JSON.parse((await readOwnedFile(this.input(id), "snapshot.json", 128 * 1024 * 1024)).toString("utf8"));
  }
  async requirements(id: string): Promise<ReviewRequirements | null> {
    try { return JSON.parse((await readOwnedFile(this.input(id), "requirements.json", 16 * 1024 * 1024)).toString("utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }
  async report(id: string): Promise<CodeReviewReport> {
    return JSON.parse((await readOwnedFile(this.saved(id), REVIEW_REPORT_FILENAME, MAX_REVIEW_REPORT_BYTES)).toString("utf8"));
  }
  async submittedReport(id: string): Promise<string> {
    try {
      return (await readOwnedFile(this.output(id), REVIEW_REPORT_FILENAME, MAX_REVIEW_REPORT_BYTES)).toString("utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new CodeReviewError(422, "report_invalid", "Reviewer 未写入报告文件");
      throw error;
    }
  }
  async close() { await this.tail; }
}
