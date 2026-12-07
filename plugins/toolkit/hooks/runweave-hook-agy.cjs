/* global Buffer, module, process, require */
/* eslint-disable @typescript-eslint/no-require-imports */
const { spawnSync } = require("node:child_process");
const { performance } = require("node:perf_hooks");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const observedAt = performance.timeOrigin;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSCRIPT_POLL_DELAYS_MS = [0, 40, 80, 120, 160];
const TRANSCRIPT_POLL_BUDGET_MS = 400;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const PENDING_AGY_TOOLS_DIR = path.join(os.tmpdir(), "runweave-agy-pending-tools");
const PENDING_AGY_TOOL_TTL_MS = 10 * 60 * 1000;
const PENDING_AGY_TOOL_MAX_ITEMS = 20;

function readAgyIdentity() {
  const options = {
    encoding: "utf8",
    timeout: 3000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  };
  const processes = new Map();
  if (process.platform === "win32") {
    const script =
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,@{Name="StartedAt";Expression={if ($_.CreationDate) {([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()} else {0}}} | ConvertTo-Json -Compress';
    const result = spawnSync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      options,
    );
    if (result.error || result.status !== 0) return null;
    try {
      const rows = JSON.parse(String(result.stdout).replace(/^\uFEFF/, ""));
      for (const row of Array.isArray(rows) ? rows : [rows]) {
        processes.set(row.ProcessId, {
          parent: row.ParentProcessId,
          command: String(row.Name)
            .toLowerCase()
            .replace(/\.(exe|cmd|bat)$/, ""),
          startedAt: row.StartedAt,
        });
      }
    } catch {
      return null;
    }
  } else {
    const result = spawnSync("ps", ["-axo", "pid=,ppid=,comm="], options);
    if (result.error || result.status !== 0) return null;
    for (const line of String(result.stdout).split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (match) {
        processes.set(Number(match[1]), {
          parent: Number(match[2]),
          command: path.basename(match[3]),
        });
      }
    }
  }
  let agyPid = null;
  const visited = new Set();
  let childStartedAt = observedAt;
  for (let pid = process.ppid; pid > 1; ) {
    if (visited.has(pid)) return null;
    visited.add(pid);
    const entry = processes.get(pid);
    if (!entry || (process.platform === "win32" && entry.startedAt > childStartedAt)) {
      if (process.platform === "win32" && agyPid) break;
      return null;
    }
    if (process.platform === "win32") childStartedAt = entry.startedAt;
    if (["agy", "claude", "codex", "trae", "traex", "traecli", "pi"].includes(entry.command)) {
      if (agyPid || entry.command !== "agy") return null;
      agyPid = pid;
    }
    pid = entry.parent;
  }
  if (!agyPid) return null;
  let startedAt = processes.get(agyPid).startedAt;
  if (process.platform !== "win32") {
    const result = spawnSync("ps", ["-p", String(agyPid), "-o", "lstart="], {
      ...options,
      env: { TZ: "UTC", LC_ALL: "C" },
    });
    if (result.error || result.status !== 0) return null;
    startedAt = Date.parse(`${String(result.stdout).trim()} UTC`);
  }
  if (!Number.isFinite(startedAt) || startedAt <= 0 || startedAt > observedAt) {
    return null;
  }
  return { instanceId: `${agyPid}:${startedAt}`, startedAt };
}

function hasSubagentReg(brainDir, parentId, childId) {
  if (!parentId || parentId === childId || !UUID_PATTERN.test(parentId)) return false;
  const subagentRegPath = path.join(
    brainDir,
    parentId,
    ".system_generated",
    "subagents",
    `${childId}.json`,
  );
  try {
    const regStat = fs.lstatSync(subagentRegPath);
    return regStat.isFile() && !regStat.isSymbolicLink();
  } catch {
    return false;
  }
}

function isAgySubagentConversation(payload, conversationId) {
  const id =
    typeof conversationId === "string" && conversationId.trim()
      ? conversationId.trim()
      : typeof payload?.conversationId === "string" && payload.conversationId.trim()
        ? payload.conversationId.trim()
        : typeof payload?.conversation_id === "string" && payload.conversation_id.trim()
          ? payload.conversation_id.trim()
          : null;
  if (
    payload?.isSubagent === true ||
    payload?.is_subagent === true ||
    payload?.isSwarmWorker === true ||
    payload?.is_swarm_worker === true ||
    (typeof payload?.nestingDepth === "number" && payload.nestingDepth > 0) ||
    (typeof payload?.nesting_depth === "number" && payload.nesting_depth > 0)
  ) return true;
  const parentId =
    typeof payload?.parentConversationId === "string" && payload.parentConversationId.trim()
      ? payload.parentConversationId.trim()
      : typeof payload?.parent_conversation_id === "string" && payload.parent_conversation_id.trim()
        ? payload.parent_conversation_id.trim()
        : null;
  if (parentId) return true;
  const rootId =
    typeof payload?.rootConversationId === "string" && payload.rootConversationId.trim()
      ? payload.rootConversationId.trim()
      : typeof payload?.root_conversation_id === "string" && payload.root_conversation_id.trim()
        ? payload.root_conversation_id.trim()
        : null;
  if (rootId && id && rootId !== id) return true;
  if (!id || !UUID_PATTERN.test(id)) return false;
  const transcriptPath = payload?.transcriptPath ?? payload?.transcript_path;
  const metaDir = resolveSessionMetaDir(transcriptPath, id);
  if (!metaDir) return false;
  const brainDir = path.dirname(metaDir);
  const messagesDir = path.join(metaDir, ".system_generated", "messages");
  try {
    const entries = fs.readdirSync(messagesDir, { withFileTypes: true });
    const candidates = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name === "read.json") {
        continue;
      }
      const msgPath = path.join(messagesDir, entry.name);
      try {
        const stat = fs.lstatSync(msgPath);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 1024 * 1024) {
          candidates.push({ msgPath, orderTime: stat.birthtimeMs || stat.mtimeMs });
        }
      } catch {
        continue;
      }
    }
    candidates.sort((a, b) => a.orderTime - b.orderTime);
    for (const { msgPath } of candidates.slice(0, 500)) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(msgPath, "utf8"));
      } catch {
        continue;
      }
      if (typeof parsed?.recipient === "string" && parsed.recipient.trim() !== id) continue;
      const sender = typeof parsed?.sender === "string" ? parsed.sender.trim() : "";
      if (hasSubagentReg(brainDir, sender, id)) return true;
      const metaParent =
        typeof parsed?.sourceMetadata?.conversationId === "string"
          ? parsed.sourceMetadata.conversationId.trim()
          : "";
      if (hasSubagentReg(brainDir, metaParent, id)) return true;
    }
  } catch {
    // Missing or unreadable messages directory.
  }
  return false;
}

function readAgyContext(payload, eventId) {
  const conversationId =
    typeof payload?.conversationId === "string" && payload.conversationId.trim()
      ? payload.conversationId.trim()
      : typeof payload?.conversation_id === "string" && payload.conversation_id.trim()
        ? payload.conversation_id.trim()
        : null;
  if (!conversationId || conversationId.length > 256) return null;
  if (isAgySubagentConversation(payload, conversationId)) return null;
  const identity = readAgyIdentity();
  if (!identity) return null;
  const event = String(payload.hookEventName || payload.hook_event_name || "")
    .toLowerCase()
    .replace(/[_\s-]/g, "");
  const terminationReason =
    typeof payload.terminationReason === "string" && payload.terminationReason.trim()
      ? payload.terminationReason.trim()
      : undefined;
  const modelName =
    typeof payload.modelName === "string" && payload.modelName.trim()
      ? payload.modelName.trim()
      : undefined;
  const transcriptPath =
    typeof payload.transcriptPath === "string" && payload.transcriptPath.trim()
      ? payload.transcriptPath.trim()
      : typeof payload.transcript_path === "string" && payload.transcript_path.trim()
        ? payload.transcript_path.trim()
        : undefined;
  return {
    version: 1,
    ...identity,
    observedAt,
    eventId,
    conversationId,
    event: event || "unknown",
    ...(terminationReason ? { terminationReason } : {}),
    ...(typeof payload.fullyIdle === "boolean" ? { fullyIdle: payload.fullyIdle } : {}),
    ...(modelName ? { modelName } : {}),
    ...(transcriptPath ? { transcriptPath } : {}),
  };
}

function resolveSessionMetaDir(transcriptPath, conversationId) {
  if (typeof transcriptPath !== "string" || !path.isAbsolute(transcriptPath)) {
    return null;
  }
  const normalized = path.normalize(transcriptPath);
  const logsSegment = `${path.sep}.system_generated${path.sep}logs${path.sep}`;
  const idx = normalized.indexOf(logsSegment);
  if (idx > 0) {
    const candidate = normalized.slice(0, idx);
    if (
      path.basename(path.dirname(candidate)) === "brain" &&
      (!conversationId || path.basename(candidate) === conversationId)
    ) {
      return candidate;
    }
  }
  return null;
}

function writeAgySessionMeta(payload) {
  try {
    const conversationId =
      typeof payload?.conversationId === "string" && payload.conversationId.trim()
        ? payload.conversationId.trim()
        : typeof payload?.conversation_id === "string" && payload.conversation_id.trim()
          ? payload.conversation_id.trim()
          : null;
    if (!conversationId || !UUID_PATTERN.test(conversationId)) return false;
    const transcriptPath = payload?.transcriptPath ?? payload?.transcript_path;
    const metaDir = resolveSessionMetaDir(transcriptPath, conversationId);
    if (!metaDir) return false;
    const workspacePaths = Array.isArray(payload?.workspacePaths)
      ? payload.workspacePaths.filter((p) => typeof p === "string" && path.isAbsolute(p))
      : [];
    const cwd =
      typeof payload?.cwd === "string" && path.isAbsolute(payload.cwd)
        ? payload.cwd
        : workspacePaths[0] || null;
    if (!cwd) return false;
    const metaPath = path.join(metaDir, ".runweave-agy-meta.json");
    const tmpPath = `${metaPath}.${crypto.randomUUID()}.tmp`;
    const meta = {
      conversationId,
      cwd,
      workspacePaths: workspacePaths.length > 0 ? workspacePaths : [cwd],
      ...(typeof payload?.modelName === "string" && payload.modelName.trim()
        ? { modelName: payload.modelName.trim() }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    fs.mkdirSync(metaDir, { recursive: true });
    fs.writeFileSync(tmpPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, metaPath);
    return true;
  } catch {
    return false;
  }
}

function writeAgyHookStdout(
  normalizedEvent,
  experienceInjection,
  preToolDecision,
  writeFn = (chunk) => process.stdout.write(chunk),
) {
  if (normalizedEvent === "pretooluse" || normalizedEvent === "pre_tool_use") {
    if (preToolDecision?.decision === "deny") {
      writeFn(
        `${JSON.stringify({
          decision: "deny",
          reason: preToolDecision.reason,
        })}\n`,
      );
      return;
    }
    writeFn('{"decision":"allow"}\n');
    return;
  }
  // Agy PostToolUse strictly requires {} on stdout; staged failures are delivered on PreInvocation.
  if (
    (normalizedEvent === "sessionstart" ||
      normalizedEvent === "session_start" ||
      normalizedEvent === "preinvocation" ||
      normalizedEvent === "pre_invocation") &&
    typeof experienceInjection?.formattedBlock === "string" &&
    experienceInjection.formattedBlock.startsWith(
      '<project-experience-reference advisory="true"',
    ) &&
    Buffer.byteLength(experienceInjection.formattedBlock, "utf8") <= 4096
  ) {
    writeFn(
      `${JSON.stringify({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: experienceInjection.formattedBlock,
            },
          },
        ],
      })}\n`,
    );
    return;
  }
  writeFn("{}\n");
}

function stripAgyPromptTags(text) {
  if (typeof text !== "string") return "";
  let trimmed = text.trim();
  for (;;) {
    const next = trimmed
      .replace(
        /\s*<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>(?:(?!<\/?\1>)[\s\S])*?<\/\1>\s*$/,
        "",
      )
      .trim();
    if (next === trimmed) break;
    trimmed = next;
  }
  const wrapped = /^<USER_REQUEST>\s*([\s\S]*)\s*<\/USER_REQUEST>$/.exec(trimmed);
  if (wrapped) return wrapped[1].trim();
  return trimmed
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
}

function isAgyCompletionEligible(payload, normalizedEvent) {
  return (
    Boolean(payload.agy) &&
    normalizedEvent === "stop" &&
    (payload.terminationReason === undefined ||
      payload.terminationReason === "NO_TOOL_CALL") &&
    payload.fullyIdle !== false
  );
}

function sleepSyncMs(ms) {
  if (ms <= 0) return;
  try { Atomics.wait(SLEEP_BUFFER, 0, 0, ms); } catch { /* ignore */ }
}

function parseAgyHeaderExitCode(content) {
  if (typeof content !== "string" || !content.startsWith("Created At:")) return undefined;
  const splitIdx = content.indexOf("\n\nCommand output:");
  const header = (splitIdx >= 0 ? content.slice(0, splitIdx) : content.slice(0, 320)).split(/\r?\n/, 4).join("\n");
  const match = /^Command exited with code (-?\d+)\.$/m.exec(header);
  const code = match ? Number.parseInt(match[1], 10) : Number.NaN;
  return Number.isSafeInteger(code) ? code : undefined;
}

function readTranscriptToolOutcomeOnce(files, stepIdx, toolUseId) {
  let anyFileExists = false;
  for (const filePath of files) {
    let fd;
    try {
      fd = fs.openSync(filePath, "r");
      anyFileExists = true;
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size === 0) continue;
      const start = Math.max(0, stat.size - 512 * 1024);
      const buf = Buffer.alloc(stat.size - start);
      const tail = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, start)).toString("utf8");
      const lines = (start ? tail.slice(tail.indexOf("\n") + 1) : tail).split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        if (!lines[i]) continue;
        let rec;
        try { rec = JSON.parse(lines[i]); } catch { continue; }
        if (stepIdx !== undefined && rec?.step_index === stepIdx) {
          const status = typeof rec.status === "string" ? rec.status.toUpperCase() : "";
          const hasErr = typeof rec.error === "string" && rec.error.trim().length > 0;
          const content = typeof rec.content === "string"
            ? (rec.content.length <= 32000 ? rec.content : `${rec.content.slice(0, 32000)}\n...[truncated]`)
            : undefined;
          const exitCode = typeof rec.content === "string" ? parseAgyHeaderExitCode(rec.content) : undefined;
          if (status === "ERROR" || status === "FAILED" || hasErr) {
            return { found: true, anyFileExists, outcome: { content, exitCode, isError: true } };
          }
          if (status === "DONE") {
            return { found: true, anyFileExists, outcome: { content, exitCode, isError: exitCode !== undefined && exitCode !== 0 } };
          }
          return { found: false, anyFileExists, outcome: null };
        }
        const item = toolUseId && rec?.type === "event_msg" && rec?.payload?.type === "item_completed" ? rec.payload.item : null;
        if (item && item.id === toolUseId) {
          const exitCode = Number.isSafeInteger(item.exit_code) ? item.exit_code : undefined;
          const isError = item.status === "failed" || (exitCode !== undefined && exitCode !== 0)
            ? true : item.status === "completed" || exitCode === 0 ? false : undefined;
          if (exitCode !== undefined || isError !== undefined) return { found: true, anyFileExists, outcome: { exitCode, isError } };
        }
      }
    } catch { /* Missing or unflushed transcript is recovered asynchronously. */ } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  return { found: false, anyFileExists, outcome: null };
}

function readTranscriptToolOutcome(payload, stepIdx, toolUseId, options = {}) {
  const rawPath = payload?.transcriptPath ?? payload?.transcript_path;
  if (typeof rawPath !== "string" || !rawPath) return null;
  const files = /[/\\]transcript\.jsonl$/.test(rawPath) ? [rawPath.replace(/transcript\.jsonl$/, "transcript_full.jsonl"), rawPath] : [rawPath];
  const maxAttempts = Number.isInteger(options.maxAttempts) && options.maxAttempts >= 1
    ? Math.min(options.maxAttempts, TRANSCRIPT_POLL_DELAYS_MS.length) : TRANSCRIPT_POLL_DELAYS_MS.length;
  const budgetMs = Number.isFinite(options.budgetMs) ? Math.max(0, options.budgetMs) : TRANSCRIPT_POLL_BUDGET_MS;
  const startedAt = Date.now();
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0) {
      const remaining = budgetMs - (Date.now() - startedAt);
      if (remaining <= 0) break;
      sleepSyncMs(Math.min(TRANSCRIPT_POLL_DELAYS_MS[attempt] ?? 80, remaining));
    }
    const probe = readTranscriptToolOutcomeOnce(files, stepIdx, toolUseId);
    if (probe.found && probe.outcome) return probe.outcome;
    if (!probe.anyFileExists && attempt === 0) {
      if (!files.some((f) => { try { return fs.existsSync(path.dirname(f)); } catch { return false; } })) return null;
    }
  }
  return null;
}

function readAgyLatestUserInputStepIndex(payload) {
  const direct = payload?.userInputStepIndex ?? payload?.user_input_step_index;
  if (Number.isSafeInteger(direct) && direct >= 0) return direct;
  const rawPath = payload?.transcriptPath ?? payload?.transcript_path;
  if (typeof rawPath !== "string" || !rawPath) return undefined;
  const files = /[/\\]transcript\.jsonl$/.test(rawPath) ? [rawPath, rawPath.replace(/transcript\.jsonl$/, "transcript_full.jsonl")] : [rawPath];
  for (const filePath of files) {
    let fd;
    try {
      fd = fs.openSync(filePath, "r");
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size === 0) continue;
      const start = Math.max(0, stat.size - 512 * 1024);
      const buf = Buffer.alloc(stat.size - start);
      const tail = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, start)).toString("utf8");
      const lines = (start ? tail.slice(tail.indexOf("\n") + 1) : tail).split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        if (!lines[i]) continue;
        let rec;
        try { rec = JSON.parse(lines[i]); } catch { continue; }
        if (rec?.type === "USER_INPUT" && (rec.source === "USER_EXPLICIT" || !rec.source) && Number.isSafeInteger(rec.step_index) && rec.step_index >= 0) {
          return rec.step_index;
        }
      }
    } catch { /* Fail-open when transcript is unavailable. */ } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  return undefined;
}

function getPendingAgyToolsPath(conversationId) {
  if (typeof conversationId !== "string" || !/^[A-Za-z0-9._-]+$/.test(conversationId)) return null;
  return path.join(PENDING_AGY_TOOLS_DIR, `${conversationId}.json`);
}

function readPendingAgyTools(conversationId) {
  const filePath = getPendingAgyToolsPath(conversationId);
  if (!filePath) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const now = Date.now();
    return Array.isArray(raw)
      ? raw.filter((item) => item && typeof item.recordedAt === "number" && now - item.recordedAt <= PENDING_AGY_TOOL_TTL_MS)
      : [];
  } catch { return []; }
}

function writePendingAgyTools(conversationId, items) {
  const filePath = getPendingAgyToolsPath(conversationId);
  if (!filePath) return;
  try {
    if (!items.length) { try { fs.unlinkSync(filePath); } catch { /* ignore */ } return; }
    fs.mkdirSync(PENDING_AGY_TOOLS_DIR, { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(items.slice(-PENDING_AGY_TOOL_MAX_ITEMS)), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch { /* Best-effort */ }
}

function recordPendingAgyTool(conversationId, entry) {
  if (!conversationId) return;
  const pending = readPendingAgyTools(conversationId).filter((item) => item.toolUseId !== entry.toolUseId);
  pending.push({ ...entry, recordedAt: Date.now() });
  writePendingAgyTools(conversationId, pending);
}

async function flushPendingAgyTools(postAgentHook, params) {
  const { conversationId, stateEndpoint, token, terminalSessionId, projectId, panelId, tmuxPaneId, commandName, agyContext, hookBundleSha256 } = params;
  if (!conversationId || !stateEndpoint || !token || !terminalSessionId) return;
  const pending = readPendingAgyTools(conversationId);
  if (!pending.length) return;
  const remaining = [];
  for (const item of pending) {
    const out = readTranscriptToolOutcome({ transcriptPath: item.transcriptPath }, item.toolStepIndex, item.toolUseId, { maxAttempts: 1, budgetMs: 0 });
    if (!out || (typeof out.isError !== "boolean" && !Number.isSafeInteger(out.exitCode))) {
      remaining.push(item);
      continue;
    }
    const followUpEventId = crypto.randomUUID();
    const followUpAgy = agyContext ? { ...agyContext, eventId: followUpEventId, event: "posttooluse", observedAt: Date.now() } : undefined;
    await postAgentHook({
      endpoint: stateEndpoint, token, terminalSessionId, projectId: item.projectId ?? projectId,
      agent: "agy", hookEvent: "ToolCompleted", threadId: item.threadId ?? conversationId,
      panelId: item.panelId ?? panelId, tmuxPaneId: item.tmuxPaneId ?? tmuxPaneId, commandName: item.commandName ?? commandName,
      rawHookEvent: "PostToolUse",
      toolHook: {
        toolUseId: item.toolUseId, toolName: item.toolName, toolStepIndex: item.toolStepIndex,
        ...(out.content !== undefined ? { toolResult: out.content } : {}),
        toolExecution: { ...(Number.isSafeInteger(out.exitCode) ? { exitCode: out.exitCode } : {}), ...(typeof out.isError === "boolean" ? { isError: out.isError } : {}) },
      },
      hookBundleSha256, activityEventId: followUpEventId, ...(followUpAgy ? { agy: followUpAgy } : {}),
      operationId: process.env.RUNWEAVE_TERMINAL_AGENT_OPERATION_ID || null,
      trajectoryId: item.trajectoryId, parentSpanId: item.parentSpanId,
    }).catch(() => undefined);
  }
  writePendingAgyTools(conversationId, remaining);
}

module.exports = {
  isAgySubagentConversation,
  readAgyContext,
  writeAgySessionMeta,
  writeAgyHookStdout,
  stripAgyPromptTags,
  isAgyCompletionEligible,
  readTranscriptToolOutcome,
  readAgyLatestUserInputStepIndex,
  recordPendingAgyTool,
  flushPendingAgyTools,
};
