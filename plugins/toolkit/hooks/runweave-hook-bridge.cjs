#!/usr/bin/env node
/* global Buffer, __filename, module, process, require, URL */
/* eslint-disable @typescript-eslint/no-require-imports */

const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { readClaudeContext } = require("./runweave-hook-claude.cjs");
const {
  isAgySubagentConversation,
  readAgyContext,
  writeAgySessionMeta,
  writeAgyHookStdout,
  isAgyCompletionEligible,
  readAgyLatestUserInputStepIndex,
  recordPendingAgyTool,
  flushPendingAgyTools,
} = require("./runweave-hook-agy.cjs");
const { computeHookBundleSha256, postAgentHook, postCompletionHook, notifyFeishu: dispatchFeishu, notifyFeishuOnWindows } = require("./runweave-hook-completion.cjs");
const { deriveHookDiagnosticsEndpoint, postHookDiagnostic } = require("./runweave-hook-diagnostics.cjs");
const {
  STOP_EVENTS,
  isCodexSubagentPayload,
  isNestedCodexProcess,
  isFeishuAttentionHook,
  buildAppServerBaseEvent,
  buildCompletionHookBody,
  deriveAgentHookEndpoint,
  deriveCompletionEndpoint,
  extractCompletionSummary,
  extractToolHook,
  extractUserPrompt,
  normalizeEventName,
  normalizeReason,
  normalizeSource,
  parseArgs,
  parsePayload,
  readHookEvent,
  readNotificationType,
  readThreadId,
  readTrajectoryContext,
  toAgentHookStateEvent,
} = require("./runweave-hook-payload.cjs");
const { normalizeTmuxSocketPath, parseTmuxSocketPath, readTmuxPaneContext, readTmuxSessionEnv } = require("./runweave-hook-tmux.cjs");
const { evaluatePreToolGuard } = require("./runweave-hook-guard.cjs");
const {
  discoverAppServer,
  postAppServerEvent,
} = require("./app-server-client.cjs");

function redactEndpoint(endpoint) {
  if (!endpoint) {
    return undefined;
  }
  try {
    const url = new URL(endpoint);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "[invalid endpoint]";
  }
}

const HOOK_DEBUG_LOG_MAX_BYTES = 5 * 1024 * 1024;

function appendDebugLog(message, details) {
  const logPath = process.env.RUNWEAVE_HOOK_DEBUG_LOG;
  if (!logPath) return;
  try {
    const line = `${JSON.stringify({ at: new Date().toISOString(), source: "hook-bridge", message, details })}\n`;
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    let currentSize = 0;
    try {
      currentSize = fs.statSync(logPath).size;
    } catch { /* File does not exist yet. */ }
    if (currentSize + Buffer.byteLength(line, "utf8") > HOOK_DEBUG_LOG_MAX_BYTES) {
      try {
        fs.renameSync(logPath, `${logPath}.1`);
      } catch { /* Ignore concurrent rotation race. */ }
    }
    fs.appendFileSync(logPath, line, "utf8");
  } catch { /* Ignore diagnostic logging failures. */ }
}

function notifyDesktop(source, options = {}) {
  if (process.env.RUNWEAVE_HOOK_SUPPRESS_DESKTOP_NOTIFY === "1" || process.platform !== "darwin") return;
  const labels = { claude: "Claude", codex: "Codex", trae: "Trae", agy: "AGY" };
  const name = source === "pi" ? "Pi" : labels[source] || "AI";
  const isPrompt = options.notificationType === "permission_prompt" || options.notificationType === "idle_prompt";
  const title = isPrompt ? `${name} 需要你选择/确认` : `${name} 完成了`;
  const body = isPrompt ? "回到终端处理" : "回来接管终端";
  try {
    spawn("/usr/bin/osascript", ["-e", `display notification "${body}" with title "${title}"`], { stdio: "ignore", detached: true }).unref();
    spawn("/usr/bin/afplay", ["/System/Library/Sounds/Glass.aiff"], { stdio: "ignore", detached: true }).unref();
  } catch { /* Ignore desktop notification failures. */ }
}

function notifyFeishu(...args) {
  dispatchFeishu(...args, __filename);
}

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.resume();
  });
}

async function runHookBridge(options = {}) {
  const argv = Array.isArray(options.argv) ? options.argv : process.argv.slice(2);
  const writeStdout = typeof options.writeStdout === "function"
    ? options.writeStdout
    : (chunk) => process.stdout.write(chunk);
  const args = parseArgs(argv);
  let source = normalizeSource(args.source);
  let normalizedEvent = "unknown";
  let experienceInjection = null;
  let preToolDecision = null;
  try {
    const rawStdin = typeof options.stdinText === "string"
      ? options.stdinText
      : await readStdin();
    const payload = parsePayload(rawStdin);
    const rawEvent = readHookEvent(payload);
    normalizedEvent = normalizeEventName(rawEvent);
    // Subagents inherit the parent pane/thread identity, but do not end its turn.
    if (normalizedEvent === "subagent_stop" || normalizedEvent === "subagentstop") {
      appendDebugLog("hook bridge skipped subagent stop", {
        threadId: readThreadId(payload),
      });
      return;
    }
    // Fail-closed PreToolUse guard runs synchronously in <1ms before any tmux/ps/HTTP I/O.
    if (normalizedEvent === "pretooluse" || normalizedEvent === "pre_tool_use") {
      preToolDecision = evaluatePreToolGuard(payload, { env: process.env });
      if (preToolDecision?.decision === "deny") {
        appendDebugLog("hook bridge denied tool via PreToolUse guard", {
          source,
          rule: preToolDecision.rule,
        });
        if (source !== "agy") {
          writeStdout(
            `${JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: preToolDecision.reason,
              },
            })}\n`,
          );
        }
        return;
      }
    }
    // Fast-path: external non-tmux, non-Runweave terminals need zero tmux/ps/HTTP work.
    if (
      !process.env.RUNWEAVE_HOOK_TOKEN &&
      !process.env.RUNWEAVE_TERMINAL_SESSION_ID &&
      !process.env.TMUX
    ) {
      return;
    }
    const expectedTmuxSession = process.env.RUNWEAVE_TMUX_SESSION_NAME;
    const expectedTmuxSocket = normalizeTmuxSocketPath(process.env.RUNWEAVE_TMUX_SOCKET_PATH);
    const actualTmuxSocket = normalizeTmuxSocketPath(parseTmuxSocketPath(process.env.TMUX));
    const isForeignSocket = Boolean(
      expectedTmuxSocket &&
      actualTmuxSocket &&
      actualTmuxSocket !== expectedTmuxSocket,
    );
    const isToolHotPath =
      normalizedEvent === "pretooluse" ||
      normalizedEvent === "pre_tool_use" ||
      normalizedEvent === "posttooluse" ||
      normalizedEvent === "post_tool_use" ||
      normalizedEvent === "posttoolusefailure" ||
      normalizedEvent === "post_tool_use_failure";
    const hasWarmRunweaveEnv = Boolean(
      process.env.RUNWEAVE_HOOK_TOKEN && process.env.RUNWEAVE_TERMINAL_SESSION_ID,
    );
    const tmuxEnvRefresh =
      normalizedEvent === "interrupt" ||
      isForeignSocket ||
      (isToolHotPath && hasWarmRunweaveEnv)
        ? { refreshed: false }
        : readTmuxSessionEnv(spawnSync);
    const tmuxPaneContext =
      normalizedEvent === "interrupt"
        ? { panelId: process.env.RUNWEAVE_TERMINAL_PANEL_ID }
        : readTmuxPaneContext(spawnSync);
    const isForeignSession = Boolean(
      expectedTmuxSession &&
      tmuxPaneContext.sessionName &&
      tmuxPaneContext.sessionName !== expectedTmuxSession,
    );
    if (isForeignSocket || isForeignSession) {
      const diagnostic = expectedTmuxSession
        ? await postHookDiagnostic({
            endpoint: deriveHookDiagnosticsEndpoint(process.env.RUNWEAVE_HOOK_ENDPOINT),
            token: process.env.RUNWEAVE_HOOK_TOKEN,
            body: {
              terminalSessionId: process.env.RUNWEAVE_TERMINAL_SESSION_ID,
              source: normalizeSource(args.source),
              reason: "foreign_tmux_session",
              expectedSession: expectedTmuxSession,
              actualSession: tmuxPaneContext.sessionName || expectedTmuxSession,
              ...(expectedTmuxSocket && actualTmuxSocket
                ? {
                    expectedSocket: expectedTmuxSocket,
                    actualSocket: actualTmuxSocket,
                  }
                : {}),
              observedAt: Date.now(),
            },
          })
        : { ok: false, reason: "missing_expected_session" };
      appendDebugLog("hook bridge skipped foreign tmux session", {
        reason: "foreign_tmux_session",
        foreignSocket: isForeignSocket,
        foreignSession: isForeignSession,
        diagnostic,
      });
      return;
    }
    if (tmuxPaneContext.panelId) {
      process.env.RUNWEAVE_TERMINAL_PANEL_ID = tmuxPaneContext.panelId;
    } else if (actualTmuxSocket && process.env.TMUX_PANE) {
      delete process.env.RUNWEAVE_TERMINAL_PANEL_ID;
    }
    const commandName = args.commandName || tmuxPaneContext.commandName;
    const normalizedCommandName = process.platform === "win32"
      ? String(commandName || "").trim().replace(/\\/g, "/")
        .split("/").at(-1).toLowerCase().replace(/\.(exe|cmd|bat)$/i, "")
      : String(commandName || "").toLowerCase();
    if (source === "unknown") {
      if (["codex", "claude", "trae", "traecli", "traex", "agy"].includes(normalizedCommandName)) {
        source = normalizedCommandName;
      }
    }
    const completionReason = normalizeReason(args.reason);
    const threadId = readThreadId(payload);
    payload.runweaveHookEventId = crypto.randomUUID();
    if (source === "claude") payload.claude = readClaudeContext(payload, payload.runweaveHookEventId);
    if (source === "agy") {
      if (isAgySubagentConversation(payload, threadId)) {
        appendDebugLog("hook bridge skipped agy subagent hook", {
          threadId,
          normalizedEvent,
        });
        return;
      }
      payload.agy = readAgyContext(payload, payload.runweaveHookEventId);
      writeAgySessionMeta(payload);
    }
    const stateHookEvent = source === "claude"
      ? (payload.claude ? toAgentHookStateEvent(normalizedEvent) || "AgentMetadata" : null)
      : source === "agy"
        ? (payload.agy ? toAgentHookStateEvent(normalizedEvent) || "AgentMetadata" : null)
        : ["pi", "codex", "trae", "traecli", "traex"].includes(source)
          ? toAgentHookStateEvent(normalizedEvent)
          : null;
    // Compaction continues the turn; child CLIs and native subagents do not own the parent terminal.
    if (
      source === "codex" &&
      ((stateHookEvent === "SessionStart" && payload.source === "compact") ||
        isNestedCodexProcess(spawnSync) ||
        isCodexSubagentPayload(payload))
    ) {
      appendDebugLog("hook bridge skipped codex hook", {
        threadId,
        reason:
          payload.source === "compact"
            ? "compaction"
            : isCodexSubagentPayload(payload)
              ? "codex_subagent"
              : "nested_codex",
      });
      return;
    }
    const toolHook = extractToolHook(payload);
    // Preserve Traex's existing completion/desktop attention behavior. Other
    // structured attention events below send only Feishu, without a completion.
    const notificationType =
      normalizedEvent === "notification" ? readNotificationType(payload) : null;
    const isTraexAttentionNotification =
      (source === "trae" || source === "traex" || source === "traecli") &&
      (notificationType === "permission_prompt" ||
        notificationType === "idle_prompt");
    const effectiveCompletionReason = isTraexAttentionNotification
      ? "notify"
      : completionReason;
    // Claude Stop is only a candidate; its notification adapter waits for native
    // idle confirmation and publishes through the Backend's canonical feed.
    const agyCompletionEligible =
      source !== "agy" || isAgyCompletionEligible(payload, normalizedEvent);
    const shouldRecordCompletion =
      source !== "claude" &&
      agyCompletionEligible &&
      (source !== "pi" || payload.pi?.outcome === "completed") &&
      (isTraexAttentionNotification ||
        effectiveCompletionReason !== "hook_stop" ||
        STOP_EVENTS.has(normalizedEvent));

    // The managed TUI owns the primary/side relationship. Never let child or
    // unclassified events enter completion, Activity, notification or supervision paths.
    if (source === "codex" && process.env.RUNWEAVE_CODEX_CONTEXT_PATH) {
      let context;
      try { context = JSON.parse(fs.readFileSync(process.env.RUNWEAVE_CODEX_CONTEXT_PATH, "utf8")); }
      catch { return; }
      const sameLaunch = context.generation === process.env.RUNWEAVE_CODEX_CONTEXT_GENERATION &&
        context.operationId === process.env.RUNWEAVE_TERMINAL_AGENT_OPERATION_ID;
      const initialPrimary = normalizedEvent === "sessionstart" && payload.source === "startup" && !context.primaryThreadId;
      if (!sameLaunch || context.closed || (!initialPrimary && context.primaryThreadId !== threadId)) return;
    }

    const endpoint = process.env.RUNWEAVE_HOOK_ENDPOINT;
    const stateEndpoint = deriveAgentHookEndpoint(endpoint);
    const completionEndpoint =
      process.env.RUNWEAVE_COMPLETION_HOOK_ENDPOINT ||
      deriveCompletionEndpoint(endpoint);
    const token = process.env.RUNWEAVE_HOOK_TOKEN;
    const terminalSessionId = process.env.RUNWEAVE_TERMINAL_SESSION_ID;
    const terminalPanelId = process.env.RUNWEAVE_TERMINAL_PANEL_ID || null;
    const tmuxPaneId = process.env.TMUX_PANE || null;
    appendDebugLog("hook bridge invoked", {
      rawEvent: String(rawEvent || "Unknown"),
      normalizedEvent,
      source,
      terminalSessionId: terminalSessionId || null,
      terminalPanelId,
      tmuxPaneId,
      tmuxPaneContext,
      projectId: process.env.RUNWEAVE_PROJECT_ID || null,
      hasToken: Boolean(token),
      endpoint: redactEndpoint(endpoint),
      stateEndpoint: redactEndpoint(stateEndpoint),
      completionEndpoint: redactEndpoint(completionEndpoint),
      threadId,
      stateHookEvent,
      commandName,
      notificationType,
      isTraexAttentionNotification,
      shouldRecordCompletion,
      tmuxEnvRefresh,
    });
    // Only notify / report for completions inside a Runweave terminal. The hook
    // can be installed through AI CLI hook config or plugins, so without
    // this gate every AI CLI stop in any external terminal would trigger desktop
    // and Feishu notifications.
    if (!token || !terminalSessionId) {
      appendDebugLog("hook bridge skipped missing env", {
        rawEvent: String(rawEvent || "Unknown"),
        hasToken: Boolean(token),
        hasTerminalSessionId: Boolean(terminalSessionId),
        endpoint: redactEndpoint(endpoint),
        completionEndpoint: redactEndpoint(completionEndpoint),
      });
      return;
    }

    if (normalizedEvent === "stop") {
      const summary = extractCompletionSummary(payload);
      if (summary) payload.last_assistant_message = summary;
    }
    const appServerClient = await discoverAppServer();
    if (!appServerClient) {
      appendDebugLog("hook bridge app-server unavailable", {
        terminalSessionId,
      });
    } else {
      const result = await postAppServerEvent(
        appServerClient,
        buildAppServerBaseEvent({
          kind: "agent.hook",
          payload,
          rawEvent,
          normalizedEvent,
          stateHookEvent,
          source,
          terminalSessionId,
          threadId,
          commandName,
          dedupePrefix: "hook",
        }),
      );
      appendDebugLog("hook bridge posted app-server hook event", { terminalSessionId, ...result });
      if (!result.ok) appendDebugLog("hook bridge app-server post failed", { terminalSessionId, kind: "agent.hook", ...result });
    }

    if (stateHookEvent && stateEndpoint) {
      const activityEventId = payload.runweaveHookEventId;
      const { trajectoryId, parentSpanId } = readTrajectoryContext();
      const hookBundleSha256 = computeHookBundleSha256();
      const userInputStepIndex =
        source === "agy" && stateHookEvent === "UserPromptSubmit"
          ? readAgyLatestUserInputStepIndex(payload)
          : undefined;
      if (source === "agy" && threadId) {
        await flushPendingAgyTools(postAgentHook, {
          conversationId: threadId, stateEndpoint, token, terminalSessionId,
          projectId: process.env.RUNWEAVE_PROJECT_ID || undefined,
          panelId: terminalPanelId, tmuxPaneId, commandName, agyContext: payload.agy, hookBundleSha256,
        });
      }
      const result = await postAgentHook({
        endpoint: stateEndpoint,
        token,
        terminalSessionId,
        projectId: process.env.RUNWEAVE_PROJECT_ID || undefined,
        agent: source,
        hookEvent: stateHookEvent,
        threadId,
        turnId: source === "codex" && normalizedEvent === "pretooluse"
          && (toolHook?.toolName === "request_user_input" || toolHook?.toolName === "functions.request_user_input")
          && toolHook.toolUseId
          && typeof payload.turn_id === "string" && payload.turn_id.length <= 256
          ? payload.turn_id : undefined,
        panelId: terminalPanelId,
        tmuxPaneId,
        commandName,
        rawHookEvent: rawEvent,
        sessionSource:
          payload.source === "startup" || payload.source === "resume"
            ? payload.source
            : undefined,
        query:
          stateHookEvent === "UserPromptSubmit"
            ? extractUserPrompt(payload)
            : undefined,
        assistantResponse:
          normalizedEvent === "stop"
            ? extractCompletionSummary(payload)
            : undefined,
        toolHook:
          stateHookEvent === "ToolRequested" || stateHookEvent === "ToolCompleted"
            ? toolHook
            : undefined,
        userInputStepIndex,
        hookBundleSha256,
        activityEventId,
        ...(source === "pi" ? { pi: payload.pi } : {}),
        ...(source === "claude" ? { claude: payload.claude } : {}),
        ...(source === "agy" ? { agy: payload.agy } : {}),
        operationId: process.env.RUNWEAVE_TERMINAL_AGENT_OPERATION_ID || null,
        trajectoryId: trajectoryId ?? undefined,
        parentSpanId: parentSpanId ?? undefined,
      });
      if (source === "agy" && stateHookEvent === "ToolCompleted" && !toolHook?.toolExecution &&
        toolHook?.toolUseId && toolHook?.toolName && toolHook?.toolStepIndex !== undefined &&
        threadId && typeof (payload.transcriptPath ?? payload.transcript_path) === "string") {
        recordPendingAgyTool(threadId, {
          toolUseId: toolHook.toolUseId, toolName: toolHook.toolName, toolStepIndex: toolHook.toolStepIndex,
          transcriptPath: payload.transcriptPath ?? payload.transcript_path, threadId,
          projectId: process.env.RUNWEAVE_PROJECT_ID || undefined, panelId: terminalPanelId,
          tmuxPaneId, commandName, trajectoryId: trajectoryId ?? undefined, parentSpanId: parentSpanId ?? undefined,
        });
      }
      appendDebugLog("hook bridge posted agent hook", {
        terminalSessionId,
        hookEvent: stateHookEvent,
        endpoint: redactEndpoint(stateEndpoint),
        ...result,
      });
      if (result.experienceInjection) {
        experienceInjection = result.experienceInjection;
      }
      if (
        (source === "codex" || source === "claude") &&
        (stateHookEvent === "SessionStart" ||
          stateHookEvent === "UserPromptSubmit" ||
          stateHookEvent === "ToolCompleted") &&
        typeof experienceInjection?.formattedBlock === "string" &&
        experienceInjection.formattedBlock.startsWith(
          '<project-experience-reference advisory="true"',
        ) &&
        Buffer.byteLength(experienceInjection.formattedBlock, "utf8") <= 4096
      ) {
        const hookEventName =
          stateHookEvent === "ToolCompleted" ? "PostToolUse" : stateHookEvent;
        writeStdout(
          `${JSON.stringify({
            hookSpecificOutput: {
              hookEventName,
              additionalContext: experienceInjection.formattedBlock,
            },
          })}\n`,
        );
      }
    }

    if (source === "claude") {
      const result = await postCompletionHook({ endpoint: completionEndpoint, token, terminalSessionId,
        payload, source, completionReason, rawEvent, commandName });
      if (result.accepted) notifyFeishu({ ...payload, hook_event_name: "Stop",
        last_assistant_message: result.summary || "任务需要你确认或处理，请回到对应终端。",
        feishuNotificationId: result.notificationId }, source, terminalSessionId, terminalPanelId);
      return;
    }

    if (isFeishuAttentionHook(payload, source) && !shouldRecordCompletion && completionEndpoint) {
      const attentionPayload = { ...payload, feishuNotificationOnly: true, last_assistant_message: "任务需要你确认或处理，请回到对应终端。" };
      const result = await postCompletionHook({ endpoint: completionEndpoint, token, terminalSessionId,
        payload: attentionPayload, source, completionReason: "notify", rawEvent, commandName });
      if (result.accepted) {
        notifyFeishu({ ...attentionPayload, hook_event_name: "Stop", feishuNotificationId: result.notificationId }, source, terminalSessionId, terminalPanelId);
      }
    }

    if (shouldRecordCompletion && completionEndpoint) {
      if (source !== "pi") {
        notifyDesktop(source, { notificationType });
      }
      if (appServerClient) {
        const completionBody = buildCompletionHookBody({
          terminalSessionId,
          payload,
          source,
          completionReason: effectiveCompletionReason,
          rawEvent,
          commandName,
        });
        const completionEvent = buildAppServerBaseEvent({
          kind: "agent.completion",
          payload,
          rawEvent,
          normalizedEvent,
          stateHookEvent,
          source,
          terminalSessionId,
          threadId,
          commandName,
          dedupePrefix: "completion",
        });
        completionEvent.payload = {
          ...(completionBody.pi ? { pi: completionBody.pi } : {}),
          ...(completionBody.agy ? { agy: completionBody.agy } : {}),
          source: completionBody.source,
          completionReason: completionBody.completionReason,
          commandName: completionBody.commandName,
          rawHookEvent: completionBody.rawHookEvent,
          hookEvent: completionBody.hookEvent,
          cwd: completionBody.cwd,
          summary: completionBody.summary,
          operationId: completionBody.operationId,
        };
        const result = await postAppServerEvent(appServerClient, completionEvent);
        appendDebugLog("hook bridge posted app-server completion event", { terminalSessionId, ...result });
        if (!result.ok) appendDebugLog("hook bridge app-server post failed", { terminalSessionId, kind: "agent.completion", ...result });
      }
      const result = await postCompletionHook({
        endpoint: completionEndpoint,
        token,
        terminalSessionId,
        payload,
        source,
        completionReason: effectiveCompletionReason,
        rawEvent,
        commandName,
      });
      if (source === "pi" && result.accepted) {
        notifyDesktop(source, { notificationType });
      }
      if (result.accepted) {
        notifyFeishu({ ...payload, ...(isTraexAttentionNotification ? { hook_event_name: "Stop", last_assistant_message: "任务需要你确认或处理，请回到对应终端。" } : {}), feishuNotificationId: result.notificationId }, source, terminalSessionId, terminalPanelId);
      }
      appendDebugLog("hook bridge posted completion hook", {
        terminalSessionId,
        rawEvent: String(rawEvent || "Stop"),
        endpoint: redactEndpoint(completionEndpoint),
        ...result,
      });
    }
  } finally {
    if (source === "agy") {
      writeAgyHookStdout(normalizedEvent, experienceInjection, preToolDecision, writeStdout);
    }
  }
}

module.exports = { runHookBridge };

if (require.main === module) {
  const run = process.platform === "win32" && process.argv.includes("--feishu-notify-worker")
    ? async () => notifyFeishuOnWindows(await readStdin())
    : () => runHookBridge();
  run().catch((error) => {
    appendDebugLog("hook bridge failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 0;
  });
}
