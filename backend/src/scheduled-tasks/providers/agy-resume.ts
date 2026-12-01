import { resolveAgyConfiguration } from "@runweave/config-node/agy";
import type { ScheduledTaskConfig } from "@runweave/shared/scheduled-tasks";
import { agyHookStatus } from "@runweave/shared/terminal/agy-agent";
import { execFile } from "node:child_process";
import { lstat, open, readFile, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { TerminalPanelRecord } from "../../terminal/manager/manager";
import { resolveAgyConversationHierarchy } from "../../terminal/runtime/agy-conversation-hierarchy";
import { ScheduledTaskError } from "../errors";

const exec = promisify(execFile);
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AgyResumeCheckpoint {
  targetId: string;
  path: string;
  inode: number;
  device: number;
}

export function agyScheduledArgs(
  config: Pick<ScheduledTaskConfig, "model" | "effort" | "executionPolicy">,
): string[] {
  const policyArgs =
    config.executionPolicy === "full-access"
      ? ["--dangerously-skip-permissions"]
      : config.executionPolicy === "auto-review"
        ? ["--mode", "auto"]
        : ["--sandbox"];
  return [
    ...policyArgs,
    ...(config.model ? ["--model", config.model] : []),
    ...(config.effort ? ["--effort", config.effort] : []),
  ];
}

async function canonicalPath(value: string): Promise<string> {
  return realpath(value).catch(() => path.resolve(value));
}

export async function checkpointAgyResume(
  threadId: string,
  cwd: string,
): Promise<AgyResumeCheckpoint> {
  try {
    const normalized = threadId.trim();
    if (!UUID_PATTERN.test(normalized)) {
      throw new Error("invalid_agy_thread_id");
    }
    const targetId = resolveAgyConversationHierarchy(normalized).rootConversationId;
    const { brainDirectory } = resolveAgyConfiguration();
    const rootReal = await realpath(brainDirectory);
    const conversationDir = path.join(brainDirectory, targetId);

    const metaPath = path.join(conversationDir, ".runweave-agy-meta.json");
    const metaStat = await lstat(metaPath).catch(() => null);
    if (metaStat && !metaStat.isSymbolicLink() && metaStat.isFile()) {
      const resolvedMeta = await realpath(metaPath);
      if (!resolvedMeta.startsWith(`${rootReal}${path.sep}`)) {
        throw new Error("agy_meta_outside_brain");
      }
      const raw = JSON.parse(await readFile(resolvedMeta, "utf8")) as {
        conversationId?: string;
        cwd?: string;
        workspacePaths?: string[];
      };
      if (
        raw.conversationId &&
        raw.conversationId !== targetId &&
        raw.conversationId !== normalized
      ) {
        throw new Error("agy_meta_conversation_mismatch");
      }
      const expectedCwd = await canonicalPath(cwd);
      const recordedPaths = [
        ...(typeof raw.cwd === "string" ? [raw.cwd] : []),
        ...(Array.isArray(raw.workspacePaths)
          ? raw.workspacePaths.filter((item): item is string => typeof item === "string")
          : []),
      ];
      if (recordedPaths.length > 0) {
        const canonicalRecorded = await Promise.all(
          recordedPaths.map((entry) => canonicalPath(entry)),
        );
        if (!canonicalRecorded.includes(expectedCwd)) {
          throw new Error("agy_meta_cwd_mismatch");
        }
      }
    }

    const logsDir = path.join(conversationDir, ".system_generated", "logs");
    for (const filename of ["transcript_full.jsonl", "transcript.jsonl"]) {
      const transcriptPath = path.join(logsDir, filename);
      const entryStat = await lstat(transcriptPath).catch(() => null);
      if (!entryStat || entryStat.isSymbolicLink() || !entryStat.isFile()) {
        continue;
      }
      const resolved = await realpath(transcriptPath);
      if (!resolved.startsWith(`${rootReal}${path.sep}`)) {
        throw new Error("agy_transcript_outside_brain");
      }
      const file = await open(resolved, "r");
      try {
        const info = await file.stat();
        if (!info.isFile()) throw new Error("agy_transcript_not_file");
        return {
          targetId,
          path: resolved,
          inode: info.ino,
          device: info.dev,
        };
      } finally {
        await file.close();
      }
    }
    throw new Error("agy_transcript_missing");
  } catch {
    throw new ScheduledTaskError(
      "thread_unavailable",
      409,
      "The original AGY thread history is unavailable",
    );
  }
}

export async function confirmAgyResume(
  checkpoint: AgyResumeCheckpoint,
  threadId: string,
  cwd: string,
  owner: { panePid: number; panel: TerminalPanelRecord; operationId: string },
): Promise<"agent_idle" | "agent_running" | null> {
  try {
    const info = await stat(checkpoint.path);
    if (info.ino !== checkpoint.inode || info.dev !== checkpoint.device) {
      return null;
    }
    const { stdout: group } = await exec(
      "ps",
      ["-p", String(owner.panePid), "-o", "tpgid="],
      { timeout: 3000 },
    );
    const foreground = Number(group.trim());
    if (!Number.isSafeInteger(foreground) || foreground <= 0) return null;
    const { stdout } = await exec("ps", ["-axo", "pid=,pgid="], {
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const pids = stdout.split("\n").flatMap((line) => {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s*$/);
      return match && Number(match[2]) === foreground ? [Number(match[1])] : [];
    });
    if (pids.length === 0) return null;

    const agyContext = owner.panel.agy;
    if (
      agyContext &&
      (agyContext.conversationId === checkpoint.targetId ||
        agyContext.conversationId === threadId)
    ) {
      const hookPid = Number(agyContext.instanceId.split(":")[0]);
      if (Number.isSafeInteger(hookPid) && pids.includes(hookPid)) {
        const status = agyHookStatus(agyContext);
        if (status === "running") return "agent_running";
        if (status === "idle") return "agent_idle";
      }
    }

    const expectedCwd = await canonicalPath(cwd);
    const targetIds = new Set([checkpoint.targetId, threadId]);
    for (const pid of pids) {
      if (!(await isAgyResumeProcess(pid, targetIds))) continue;
      const processCwd = await readProcessCwd(pid);
      if (!processCwd) continue;
      if ((await canonicalPath(processCwd)) === expectedCwd) {
        return owner.panel.terminalState?.state === "agent_running"
          ? "agent_running"
          : "agent_idle";
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function isAgyResumeProcess(
  pid: number,
  targetIds: ReadonlySet<string>,
): Promise<boolean> {
  try {
    const { stdout } = await exec("ps", ["-ww", "-p", String(pid), "-o", "args="], {
      timeout: 3000,
    });
    const commandLine = stdout.trim();
    if (!commandLine) return false;
    const firstToken = commandLine.split(/\s+/, 1)[0] ?? "";
    const binaryName = path.basename(firstToken);
    if (binaryName !== "agy") return false;
    for (const targetId of targetIds) {
      if (
        commandLine.includes(`--resume ${targetId}`) ||
        commandLine.includes(`--resume=${targetId}`) ||
        commandLine.includes(`--conversation ${targetId}`) ||
        commandLine.includes(`--conversation=${targetId}`) ||
        commandLine.includes(`-r ${targetId}`)
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function readProcessCwd(pid: number): Promise<string | null> {
  try {
    if (process.platform === "linux") {
      return await readlink(`/proc/${pid}/cwd`);
    }
    if (process.platform !== "darwin") return null;
    const { stdout } = await exec(
      "/usr/sbin/lsof",
      ["-nP", "-a", "-p", String(pid), "-d", "cwd", "-Fn"],
      { timeout: 3000, maxBuffer: 1024 * 1024 },
    );
    for (const line of stdout.split("\n")) {
      if (line.startsWith("n")) return line.slice(1);
    }
    return null;
  } catch {
    return null;
  }
}
