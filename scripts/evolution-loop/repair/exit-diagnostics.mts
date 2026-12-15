import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSensitiveText } from "../harvester/paths.mts";
import type { EvolutionIssueRecord } from "../types.mts";
import type { ExecResult } from "./git-ops.mts";
import type { AgentProvider } from "./worker.mts";

const SYNTHETIC_STDERR_RE = /^command (?:exited with code \d+|timed out after \d+ms) \(signal=[^)]+\)$/;
const AGY_SINGLE_TURN_STEP_CEILING = 99;
const MAX_TRANSCRIPT_INSPECT_BYTES = 8 * 1024 * 1024;

function extractStructuredCliError(text: string): string | null {
  const agyMatch = /AGY_ERROR:\s*(\{[^\r\n]+\})/.exec(text);
  if (agyMatch?.[1]) {
    try {
      const parsed = JSON.parse(agyMatch[1]) as Record<string, unknown>;
      const shortErr = typeof parsed.short_error === "string" ? parsed.short_error.trim() : "";
      const status = typeof parsed.status === "string" ? parsed.status.trim() : "";
      const code = typeof parsed.error_code === "number" ? ` (code ${parsed.error_code})` : "";
      if (shortErr) return shortErr;
      if (status) return `${status}${code}`;
    } catch {
      /* fall through to raw text */
    }
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const errField =
        obj.error ??
        (obj.item && typeof obj.item === "object"
          ? (obj.item as Record<string, unknown>).message
          : undefined);
      if (typeof errField === "string" && errField.trim()) return errField.trim();
      if (
        errField &&
        typeof errField === "object" &&
        typeof (errField as Record<string, unknown>).message === "string"
      ) {
        return String((errField as Record<string, unknown>).message).trim();
      }
      if (obj.result && typeof obj.result === "object") {
        const resObj = obj.result as Record<string, unknown>;
        if (typeof resObj.error === "string" && resObj.error.trim()) return resObj.error.trim();
        if (typeof resObj.status === "string" && resObj.status !== "SUCCESS") {
          const resp = typeof resObj.response === "string" ? resObj.response.trim().slice(-300) : "";
          return resp ? `${resObj.status}: ${resp}` : `result status=${resObj.status}`;
        }
      }
    } catch {
      /* non-JSON line */
    }
  }
  return null;
}

function headContainsFingerprint(filePath: string, fingerprint: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(4096);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return false;
    const firstLineEnd = buf.indexOf(0x0a);
    const firstLine = buf.toString("utf8", 0, firstLineEnd > 0 ? firstLineEnd : bytesRead);
    return firstLine.includes(fingerprint);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function inspectAgyTranscriptFailure(params: {
  fingerprint: string;
  startedAtMs: number;
  endedAtMs?: number;
  brainDir?: string;
}): string | null {
  const root =
    params.brainDir?.trim() ||
    process.env.AGY_BRAIN_DIR?.trim() ||
    path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
  if (!fs.existsSync(root)) return null;
  let candidates: Array<{ id: string; file: string; mtimeMs: number }> = [];
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(root, entry.name, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = fs.lstatSync(file);
        if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_TRANSCRIPT_INSPECT_BYTES) continue;
        if (st.mtimeMs < params.startedAtMs - 2_000) continue;
        if (params.endedAtMs !== undefined && st.mtimeMs > params.endedAtMs + 5_000) continue;
        candidates.push({ id: entry.name, file, mtimeMs: st.mtimeMs });
      } catch {
        /* ignore unreadable dir */
      }
    }
  } catch {
    return null;
  }
  candidates = candidates.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 200);
  for (const cand of candidates) {
    try {
      if (!headContainsFingerprint(cand.file, params.fingerprint)) continue;
      const lines = fs.readFileSync(cand.file, "utf8").split(/\r?\n/).filter(Boolean);
      if (lines.length === 0) continue;

      let maxStepIndex = -1;
      let lastTool = "";
      let lastError = "";
      for (let i = Math.max(0, lines.length - 8); i < lines.length; i += 1) {
        try {
          const row = JSON.parse(lines[i]!) as Record<string, unknown>;
          if (typeof row.step_index === "number" && row.step_index > maxStepIndex) {
            maxStepIndex = row.step_index;
          }
          if (Array.isArray(row.tool_calls) && row.tool_calls.length > 0) {
            const tc = row.tool_calls[row.tool_calls.length - 1] as Record<string, unknown> | undefined;
            if (typeof tc?.name === "string") lastTool = tc.name;
          }
          if (typeof row.error === "string" && row.error.trim()) lastError = row.error.trim();
        } catch {
          /* ignore malformed line */
        }
      }
      const toolSuffix = lastTool ? `, last_tool=${lastTool}` : "";
      if (lastError) {
        return `transcript error at step_index=${maxStepIndex} (conversation=${cand.id}${toolSuffix}): ${redactSensitiveText(lastError).slice(0, 300)}`;
      }
      if (maxStepIndex >= AGY_SINGLE_TURN_STEP_CEILING) {
        return `reached 100-step single-turn limit without committing (step_index=${maxStepIndex}, conversation=${cand.id}${toolSuffix})`;
      }
      if (maxStepIndex >= 0) {
        return `terminated at step_index=${maxStepIndex} without output (conversation=${cand.id}${toolSuffix})`;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

export function extractAgentExitDiagnostic(
  ctx: { provider: AgentProvider; issue: Pick<EvolutionIssueRecord, "fingerprint"> },
  res: ExecResult,
  options?: { startedAtMs?: number; agyBrainDir?: string },
): string {
  const realStderr =
    res.rawStderr !== undefined
      ? res.rawStderr.trim()
      : SYNTHETIC_STDERR_RE.test(res.stderr.trim())
        ? ""
        : res.stderr.trim();
  const realStdout = (res.stdout ?? "").trim();

  const structuredFromStderr = realStderr ? extractStructuredCliError(realStderr) : null;
  if (structuredFromStderr) return redactSensitiveText(structuredFromStderr).slice(-1200);
  if (realStderr) return redactSensitiveText(realStderr.slice(-1200));

  const structuredFromStdout = realStdout ? extractStructuredCliError(realStdout) : null;
  if (structuredFromStdout) return redactSensitiveText(structuredFromStdout).slice(-1200);
  if (realStdout) return redactSensitiveText(realStdout.slice(-1200));

  if (ctx.provider === "agy" && options?.startedAtMs !== undefined) {
    const transcriptDiag = inspectAgyTranscriptFailure({
      fingerprint: ctx.issue.fingerprint,
      startedAtMs: options.startedAtMs,
      brainDir: options.agyBrainDir,
    });
    if (transcriptDiag) return transcriptDiag;
  }

  const fallback = res.stderr.trim() || `command exited with code ${res.exitCode}`;
  return redactSensitiveText(fallback.slice(-1200));
}
