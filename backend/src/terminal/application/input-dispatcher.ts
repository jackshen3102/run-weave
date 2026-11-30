import { splitClipboardImagePaste, usesStandaloneClipboardImagePaste } from "../runtime/clipboard-image-paste";
import type { CodexInputContext } from "@runweave/shared/terminal/codex-context";
import { readCodexContext } from "../runtime/codex-context";
import { replaceManagedCodexPrompt } from "../runtime/codex-input";
import { resolveReplyThread } from "../completion/reply-preview";
import { resolveEffectivePanelActiveCommand } from "./panel-metadata";
import { getAgentAdapter } from "../runtime/agent-adapters";
import {
  applyUserInterruptTerminalStateFallback,
  getAgentForCommand,
  type TerminalStateService,
} from "../state/terminal-state-service";
import type {
  SendTerminalInputResponse,
  TerminalInputMode,
  TerminalPromptSubmitKey,
} from "@runweave/shared/terminal-protocol";
import { aiDiagnosticLog } from "../../diagnostic-logs/recorder";
import { logger } from "../../logging/index";
import type {
  TerminalSessionManager,
  TerminalSessionRecord,
} from "../manager/manager";
import type { PtyRuntime, PtyService } from "../runtime/pty-service";
import type { TerminalRuntimeRegistry } from "../runtime/registry";
import {
  ensureTerminalRuntime,
  isTmuxBackedSession,
  resolveTmuxTarget,
} from "../runtime/launcher";
import type {
  TmuxKeySequenceItem,
  TmuxPaneTarget,
  TmuxService,
} from "../tmux/service";
import type { TmuxOutputWatcher } from "../tmux/output-watcher";
import { beginTerminalInput, queueBehindTextAttachment } from "../runtime/input-admission";
import { rawTerminalInputIntent, type TerminalInputIntent } from "../runtime/input-intent";
import {
  buildTerminalInputOperationId,
  TERMINAL_INTERRUPT_ESCAPE_INPUT,
} from "./input-operation";

const CODEX_COMPOSER_SUBMIT_DELAY_MS = 200;
const PROMPT_REPLACE_CLEAR_DELAY_MS = 50;
const BRACKETED_PASTE_START = "\u001b[200~";
const BRACKETED_PASTE_END = "\u001b[201~";
const PROMPT_PASTE_CHUNK_SIZE = 3000;

type TerminalInputDispatchOptions = {
  /** Verified app login from the HTTP boundary; never accepted from request JSON. */
  mobileReplySessionId?: string;
  codexInputContext?: CodexInputContext;
  /** Internal task service already owns a supervisor delivery lease for the fixed pane. */
  supervisorInput?: boolean;
  handoffAgent?: import("@runweave/shared/terminal/context-handoff").HandoffTargetAgent;
  validateSupervisorTarget?: () => void;
  /** Internal shell launch after a pane respawn, before command observation catches up. */
  agentLaunch?: boolean;
  textAttachmentLease?: boolean;
  textAttachmentQueueDrain?: boolean;
  beforeTextAttachmentWrite?: () => void;
  ptyService?: PtyService;
  runtimeRegistry?: TerminalRuntimeRegistry;
  tmuxService?: TmuxService;
  tmuxOutputWatcher?: TmuxOutputWatcher;
  terminalStateService?: TerminalStateService;
};

function describeTerminalInput(data: string): Record<string, unknown> {
  return {
    byteLength: Buffer.byteLength(data, "utf8"),
    charLength: data.length,
    hasNewline: data.includes("\n") || data.includes("\r"),
    isEscapeOnly: data === TERMINAL_INTERRUPT_ESCAPE_INPUT,
    firstCodePoints: Array.from(data.slice(0, 8)).map((char) =>
      char.codePointAt(0),
    ),
  };
}

export function normalizeCodexSlashCommand(data: string): string | null {
  const command = data.trim();
  if (
    !command.startsWith("/") ||
    command.includes("\n") ||
    command.includes("\r")
  ) {
    return null;
  }
  return command;
}

function resolveTerminalInputData(
  data: string,
  mode: TerminalInputMode | undefined,
): string {
  if (mode === "line") {
    return `${data}\r`;
  }
  return data;
}

function buildCodexSlashCommandSequence(
  command: string,
  submitKey: "Enter" | "Tab",
): TmuxKeySequenceItem[] {
  return [
    { type: "key", key: "C-u" },
    {
      type: "literal",
      value: command,
      delayAfterMs: CODEX_COMPOSER_SUBMIT_DELAY_MS,
    },
    { type: "key", key: submitKey },
  ];
}

function buildCodexSlashCommandPtyInput(
  command: string,
  submitKey: "Enter" | "Tab",
): string {
  return `\x15${command}${submitKey === "Tab" ? "\t" : "\r"}`;
}

function buildPromptPasteInput(text: string, attachClipboardImages = false): string {
  return (attachClipboardImages ? buildClipboardImagePaste(text) : null)
    ?? `${BRACKETED_PASTE_START}${text}${BRACKETED_PASTE_END}`;
}

function buildClipboardImagePaste(text: string): string | null {
  const parts = splitClipboardImagePaste(text);
  return parts?.map((value) => `${BRACKETED_PASTE_START}${value}${BRACKETED_PASTE_END}`).join("") ?? null;
}

function splitPromptPaste(value: string): string[] {
  const chunks: string[] = [];
  for (let index = 0; index < value.length; index += PROMPT_PASTE_CHUNK_SIZE) {
    chunks.push(value.slice(index, index + PROMPT_PASTE_CHUNK_SIZE));
  }
  return chunks;
}

function buildPromptPasteSequence(
  text: string,
  submitKey: "Enter" | "Tab",
  attachClipboardImages = false,
): TmuxKeySequenceItem[] {
  return [
    ...splitPromptPaste(buildPromptPasteInput(text, attachClipboardImages)).map((value) => ({
      type: "literal" as const,
      value,
    })),
    { type: "key", key: submitKey },
  ];
}

function buildPromptReplaceSequence(
  text: string,
  submit: boolean,
  submitKey: TerminalPromptSubmitKey,
  attachClipboardImages = false,
  bracketedPaste = false,
): TmuxKeySequenceItem[] {
  return [
    { type: "key", key: "C-u" },
    {
      type: "literal",
      value: (attachClipboardImages ? buildClipboardImagePaste(text) : null)
        ?? (submitKey === "Enter" && !bracketedPaste ? text : buildPromptPasteInput(text)),
      delayAfterMs: submit ? CODEX_COMPOSER_SUBMIT_DELAY_MS : undefined,
    },
    ...(submit ? [{ type: "key" as const, key: submitKey }] : []),
  ];
}

async function writePromptReplacePtyInput(
  runtime: PtyRuntime,
  text: string,
  submit: boolean,
  submitKey: TerminalPromptSubmitKey,
  attachClipboardImages = false,
  flushPasteBuffer = false,
  operationId?: string,
  beforeWrite?: () => void,
): Promise<void> {
  const submitInput = `${flushPasteBuffer && submitKey === "Enter" ? "\x05" : ""}${submitKey === "Tab" ? "\t" : submitKey === "M-Enter" ? "\x1b\r" : "\r"}`;
  if (runtime.hosted) {
    const paste = (attachClipboardImages ? buildClipboardImagePaste(text) : null)
      ?? (submitKey === "Enter" ? text : buildPromptPasteInput(text));
    beforeWrite?.();
    await runtime.hosted.writeSteps([
      { type: "text", data: "\x15" }, { type: "delay", ms: PROMPT_REPLACE_CLEAR_DELAY_MS },
      { type: "text", data: "\x01" }, { type: "delay", ms: PROMPT_REPLACE_CLEAR_DELAY_MS },
      { type: "text", data: "\x0b" }, { type: "delay", ms: PROMPT_REPLACE_CLEAR_DELAY_MS },
      ...(text ? [{ type: "text" as const, data: paste }] : []),
      ...(submit ? [{ type: "delay" as const, ms: CODEX_COMPOSER_SUBMIT_DELAY_MS },
        { type: "text" as const, data: submitInput }] : []),
    ], operationId);
    return;
  }
  beforeWrite?.();
  runtime.write("\x15");
  await delay(PROMPT_REPLACE_CLEAR_DELAY_MS);
  beforeWrite?.();
  runtime.write("\x01");
  await delay(PROMPT_REPLACE_CLEAR_DELAY_MS);
  beforeWrite?.();
  runtime.write("\x0b");
  await delay(PROMPT_REPLACE_CLEAR_DELAY_MS);
  if (text) {
    beforeWrite?.();
    runtime.write((attachClipboardImages ? buildClipboardImagePaste(text) : null)
      ?? (submitKey === "Enter" ? text : buildPromptPasteInput(text)));
  }
  if (submit) {
    await delay(CODEX_COMPOSER_SUBMIT_DELAY_MS);
    beforeWrite?.();
    runtime.write(submitInput);
  }
}

function buildTerminalLineSequence(data: string): TmuxKeySequenceItem[] {
  return [
    {
      type: "literal",
      value: data,
      delayAfterMs: CODEX_COMPOSER_SUBMIT_DELAY_MS,
    },
    { type: "key", key: "Enter" },
  ];
}

export function isMissingTerminalRuntimeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /can't find (pane|session)|no server running/i.test(message);
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sendInputToSession(
  terminalSessionManager: TerminalSessionManager,
  options: TerminalInputDispatchOptions | undefined,
  session: TerminalSessionRecord,
  data: string,
  mode?: TerminalInputMode,
  operationId?: string,
  paneTarget?: TmuxPaneTarget,
  submit?: boolean,
  submitKey: TerminalPromptSubmitKey = "Enter",
  expectedThreadId?: string,
): Promise<SendTerminalInputResponse> {
  operationId ??= buildTerminalInputOperationId();
  if (!options?.runtimeRegistry || !options.ptyService) {
    throw new Error("Terminal runtime service unavailable");
  }
  if (isTmuxBackedSession(session) && !options.tmuxService) {
    throw new Error("Terminal tmux service unavailable");
  }

  const inputPanelId = terminalSessionManager.getPanelWorkspace(session.id)?.activePanelId;
  const inputPaneId = paneTarget?.paneId ?? (inputPanelId ? terminalSessionManager.getPanel(inputPanelId)?.tmuxPaneId : null) ?? null;
  const intent: TerminalInputIntent = !mode || mode === "raw" ? rawTerminalInputIntent(data)
    : mode === "tmux_exit_copy_mode" ? { kind: "browse", source: mode }
    : { kind: "edit", source: mode, submit: mode !== "prompt_replace" || submit === true };
  if (!options.supervisorInput && !options.textAttachmentLease && !options.textAttachmentQueueDrain) {
    const panelId = terminalSessionManager.getPanelWorkspace(session.id)?.activePanelId;
    const panel = panelId ? terminalSessionManager.getPanel(panelId) : undefined;
    const fixedPane = paneTarget ?? (panel && options.tmuxService ? { ...resolveTmuxTarget(session, options.tmuxService), paneId: panel.tmuxPaneId } : undefined);
    let result: SendTerminalInputResponse | undefined;
    const queued = queueBehindTextAttachment(session, async () => {
      if (terminalSessionManager.getSession(session.id) !== session || session.status !== "running") throw new Error("Terminal target exited; input was not written");
      result = await sendInputToSession(terminalSessionManager, { ...options, textAttachmentQueueDrain: true }, session, data, mode, operationId, fixedPane, submit, submitKey, expectedThreadId);
    }, inputPaneId, intent);
    if (queued) { await queued; return result!; }
  }
  const release =
    mode === "tmux_exit_copy_mode" || options.textAttachmentLease || options.supervisorInput || options.textAttachmentQueueDrain ? () => {} : beginTerminalInput(session, inputPaneId, intent);
  let mobileInput: { id: string; panelId: string | null } | undefined;
  const expectMobileReply = async (panelId: string | null) => {
    if (!options.mobileReplySessionId || !(mode === "line" || mode === "prompt_paste" || (mode === "prompt_replace" && submit))) return;
    const owner = panelId ? terminalSessionManager.getPanel(panelId) : session;
    if (!getAgentForCommand(owner?.activeCommand ?? null)) return;
    try {
      const id = await terminalSessionManager.mobileReplies?.expectReply(session.id, panelId, data, options.mobileReplySessionId);
      if (id) mobileInput = { id, panelId };
    } catch (error) { logger.warn("terminal-reply.input.failed", { error }); }
  };
  try {
    const existingOnlyPty = (options.textAttachmentLease || options.supervisorInput) && !isTmuxBackedSession(session);
    const existing = existingOnlyPty ? options.runtimeRegistry.getSessionRuntime(session.id) : undefined;
    if (existingOnlyPty && !existing) throw new Error("Original PTY target is unavailable; no runtime was restored");
    const ensured = existing ? { runtime: existing } : options.supervisorInput ? null : await ensureTerminalRuntime({
      session,
      terminalSessionManager,
      runtimeRegistry: options.runtimeRegistry,
      ptyService: options.ptyService,
      tmuxService: options.tmuxService,
      tmuxOutputWatcher: options.tmuxOutputWatcher,
    });
    const currentTerminalState = options.terminalStateService?.getCurrent(
      session.id,
      session,
    );
    const codexSlashCommand =
      mode === "codex_slash_command" ? normalizeCodexSlashCommand(data) : null;
    // Extended key protocols distinguish Ctrl+M from the Enter key.
    const composerSubmitKey =
      currentTerminalState?.state === "agent_running" ? "Tab" : "Enter";
    const dispatchData =
      codexSlashCommand === null ? resolveTerminalInputData(data, mode) : null;
    // AGY stores media separately from prompt text. A draft sync followed by
    // a submit would attach the same media twice, since Ctrl+U only clears text.
    const attachImagesOnReplace = (agent: ReturnType<typeof getAgentForCommand>) =>
      usesStandaloneClipboardImagePaste(agent) && (agent !== "agy" || submit === true);
    const exitTmuxCopyMode = mode === "tmux_exit_copy_mode";
    aiDiagnosticLog("terminal input dispatch requested", {
      terminalSessionId: session.id,
      runtimeKind: isTmuxBackedSession(session) ? "tmux" : "pty",
      operationId: operationId ?? null,
      inputMode: mode ?? "raw",
      input: describeTerminalInput(dispatchData ?? codexSlashCommand ?? data),
      codexSlashSubmitKey: codexSlashCommand ? composerSubmitKey : null,
      promptPasteSubmitKey: mode === "prompt_paste" ? composerSubmitKey : null,
      promptReplaceSubmit: mode === "prompt_replace" ? submit === true : null,
      promptReplaceSubmitKey:
        mode === "prompt_replace" && submit ? submitKey : null,
      exitTmuxCopyMode,
    });
    if (isTmuxBackedSession(session) && options.tmuxService) {
      let target: ReturnType<typeof resolveTmuxTarget> | TmuxPaneTarget =
        paneTarget ?? resolveTmuxTarget(session, options.tmuxService);
      const structuredInput =
        mode === "line" || mode === "prompt_paste" || mode === "prompt_replace";
      if (structuredInput && !("paneId" in target)) {
        const active = (await options.tmuxService.listPanes(target)).find(
          (pane) => pane.active,
        );
        if (active) target = { ...target, paneId: active.paneId };
      }
      const panel =
        "paneId" in target
          ? terminalSessionManager
              .listPanels(session.id)
              .find((candidate) => candidate.tmuxPaneId === target.paneId)
          : undefined;
      const panelSubmitKey = (panel?.terminalState ?? currentTerminalState)?.state === "agent_running" ? "Tab" : "Enter";
      const agent = getAgentForCommand(panel?.activeCommand ?? session.activeCommand);
      const attachClipboardImages = usesStandaloneClipboardImagePaste(agent);
      if (options.supervisorInput) {
        if (!("paneId" in target)) throw new Error("Supervisor input requires a fixed pane");
        const actual = (await options.tmuxService.listPanes(target)).find((candidate) => candidate.paneId === target.paneId);
        if (!actual || actual.runweavePanelId !== panel?.id ||
          (!options.agentLaunch && (!panel || getAgentForCommand(resolveEffectivePanelActiveCommand(actual, panel.activeCommand)) !== (options.handoffAgent ?? getAgentForCommand(panel.activeCommand)))))
          throw new Error("Original Agent pane is unavailable; no runtime was restored");
        options.validateSupervisorTarget?.();
      }
      const codexObservation = panel ? readCodexContext(panel) : null;
      if (expectedThreadId) {
        const owner = panel ?? session;
        const identity = codexObservation?.context?.displayedThreadId
          ? { id: codexObservation.context.displayedThreadId, provider: "codex" } : resolveReplyThread(owner);
        if (identity?.id !== expectedThreadId || identity.provider !== "codex" || (codexObservation?.managed ? codexObservation.context?.displayedRunning !== false : owner.terminalState?.state !== "agent_idle")) throw new Error("会话已切换或 Agent 正在运行，未发送交接内容。");
      }
      const adapter = getAgentAdapter(
        options.handoffAgent ?? agent,
      );
      const replacePrompt =
        !options.agentLaunch && structuredInput
          ? adapter.replacePrompt
          : undefined;
      aiDiagnosticLog("terminal tmux input dispatch selected", {
        terminalSessionId: session.id,
        operationId: operationId ?? null,
        tmuxSessionName: target.sessionName,
        socketPath: target.socketPath,
        inputMode: mode ?? "raw",
        input: describeTerminalInput(dispatchData ?? codexSlashCommand ?? data),
        codexSlashSubmitKey: codexSlashCommand ? composerSubmitKey : null,
        promptPasteSubmitKey:
          mode === "prompt_paste" ? composerSubmitKey : null,
        promptReplaceSubmit: mode === "prompt_replace" ? submit === true : null,
        exitTmuxCopyMode,
      });
      if (operationId?.startsWith("feishu:") && mode === "prompt_replace" && submit) {
        await terminalSessionManager.feishuNotifications.expectReply(session.id, panel?.id ?? null, data, operationId);
      }
      await expectMobileReply(panel?.id ?? null);
      if (!options.agentLaunch && structuredInput && panel && codexObservation?.managed && "paneId" in target) {
        options.beforeTextAttachmentWrite?.();
        options.validateSupervisorTarget?.();
        await replaceManagedCodexPrompt({ panel, target, tmux: options.tmuxService,
          expected: options.codexInputContext, supervisor: options.supervisorInput === true,
          text: data, submit: mode !== "prompt_replace" || submit === true,
          submitKey: mode === "prompt_replace" ? submitKey : "auto" });
      } else if (replacePrompt) {
        if (!("paneId" in target) || typeof target.paneId !== "string")
          throw new Error(
            "Agent pane identity unavailable; draft was retained",
          );
        await replacePrompt({
          target: { ...target, paneId: target.paneId },
          tmux: options.tmuxService,
          terminalSessionId: session.id,
          pi: panel?.pi,
          requestId: operationId ?? buildTerminalInputOperationId(),
          text: data,
          submit: mode !== "prompt_replace" || submit === true,
          submitKey: mode === "prompt_replace" ? submitKey : undefined,
        });
      } else if (exitTmuxCopyMode) {
        await options.tmuxService.cancelCopyMode(target);
      } else if (codexSlashCommand) {
        await options.tmuxService.sendKeySequence(
          target,
          buildCodexSlashCommandSequence(codexSlashCommand, panelSubmitKey),
        );
      } else if (mode === "prompt_paste") {
        // Copy mode consumes pasted bytes as navigation commands, truncating the
        // supervision marker. Leave it on the fixed pane before writing any text.
        await options.tmuxService.cancelCopyMode(target, { strict: true });
        options.validateSupervisorTarget?.();
        await options.tmuxService.sendKeySequence(
          target,
          buildPromptPasteSequence(data, panelSubmitKey, attachClipboardImages),
        );
      } else if (mode === "prompt_replace") {
        // Replace the prompt only after leaving scrollback on the same target pane.
        await options.tmuxService.cancelCopyMode(target, { strict: true });
        options.beforeTextAttachmentWrite?.();
        await options.tmuxService.sendKeySequence(
          target,
          buildPromptReplaceSequence(data, submit === true, submitKey, attachImagesOnReplace(agent), !!options.handoffAgent),
        );
      } else if (mode === "line") {
        options.validateSupervisorTarget?.();
        await options.tmuxService.sendKeySequence(
          target,
          buildTerminalLineSequence(agent === "agy" && !options.agentLaunch ? buildClipboardImagePaste(data) ?? data : data),
        );
      } else {
        await options.tmuxService.sendInput(target, dispatchData ?? "");
        if (
          intent.kind === "interrupt" &&
          !options.supervisorInput &&
          !options.textAttachmentLease
        ) {
          const targetPanel =
            panel ??
            (inputPanelId
              ? terminalSessionManager.getPanel(inputPanelId)
              : undefined);
          await applyUserInterruptTerminalStateFallback({
            terminalSessionManager,
            terminalStateService: options.terminalStateService,
            session,
            panel: targetPanel,
          });
        }
      }
    } else {
      if (!ensured) throw new Error("Supervisor input requires an existing terminal runtime");
      if (expectedThreadId) {
        const identity = resolveReplyThread(session);
        if (identity?.id !== expectedThreadId || identity.provider !== "codex" || session.terminalState?.state !== "agent_idle") throw new Error("会话已切换或 Agent 正在运行，未发送交接内容。");
      }
      if (operationId?.startsWith("feishu:") && mode === "prompt_replace" && submit) {
        await terminalSessionManager.feishuNotifications.expectReply(session.id, null, data, operationId);
      }
      await expectMobileReply(null);
      if (options.supervisorInput) {
        if (terminalSessionManager.getSession(session.id) !== session || session.status !== "running" ||
          options.runtimeRegistry.getSessionRuntime(session.id) !== ensured.runtime || !options.validateSupervisorTarget)
          throw new Error("Original PTY target is unavailable; no runtime was restored");
        options.validateSupervisorTarget();
      }
      if (!exitTmuxCopyMode) {
        const activeAgent = getAgentForCommand(session.activeCommand);
        const attachClipboardImages = usesStandaloneClipboardImagePaste(activeAgent);
        const agent = activeAgent ?? session.terminalState?.agent;
        const flushPasteBuffer = process.platform === "win32" &&
          (agent === "codex" || agent === "trae" || agent === "traecli" || agent === "traex");
        if (mode === "prompt_replace") {
          await writePromptReplacePtyInput(
            ensured.runtime,
            data,
            submit === true,
            submitKey,
            attachImagesOnReplace(activeAgent),
            flushPasteBuffer,
            operationId,
            options.beforeTextAttachmentWrite,
          );
        } else if (mode === "line" || mode === "prompt_paste") {
          // Match tmux: a TUI can treat text and Enter in one PTY write as paste.
          const text = mode === "prompt_paste"
            ? buildPromptPasteInput(data, attachClipboardImages)
            : activeAgent === "agy" && !options.agentLaunch ? buildClipboardImagePaste(data) ?? data : data;
          let submitInput = mode === "prompt_paste" && composerSubmitKey === "Tab" ? "\t" : "\r";
          // Codex and TraeX buffer fast Windows paste bursts; flush before submitting.
          if (flushPasteBuffer || (mode === "prompt_paste" && process.platform === "win32" && activeAgent === "codex"))
            submitInput = `\x05${submitInput}`;
          if (ensured.runtime.hosted) await ensured.runtime.hosted.writeSteps([
            { type: "text", data: text }, { type: "delay", ms: CODEX_COMPOSER_SUBMIT_DELAY_MS },
            { type: "text", data: submitInput },
          ], operationId);
          else {
            ensured.runtime.write(text);
            await delay(CODEX_COMPOSER_SUBMIT_DELAY_MS);
            options.validateSupervisorTarget?.();
            ensured.runtime.write(submitInput);
          }
        } else {
          const value = (
            codexSlashCommand
              ? buildCodexSlashCommandPtyInput(
                  codexSlashCommand,
                  composerSubmitKey,
                )
              : (dispatchData ?? "")
          );
          if (ensured.runtime.hosted) await ensured.runtime.hosted.writeSteps([{ type: "text", data: value }], operationId);
          else ensured.runtime.write(value);
          if (
            intent.kind === "interrupt" &&
            !options.supervisorInput &&
            !options.textAttachmentLease
          ) {
            await applyUserInterruptTerminalStateFallback({
              terminalSessionManager,
              terminalStateService: options.terminalStateService,
              session,
            });
          }
        }
      }
    }

    return {
      operationId: operationId ?? buildTerminalInputOperationId(),
      terminalSessionId: session.id,
      inputAccepted: true,
      inputEnqueued: true,
      runtimeKind: isTmuxBackedSession(session) ? "tmux" : "pty",
      acceptedAt: new Date().toISOString(),
    };
  } catch (error) {
    if (mobileInput) await terminalSessionManager.mobileReplies?.cancelInput(session.id, mobileInput.panelId, mobileInput.id)
      .catch((error) => { logger.warn("terminal-reply.cancel.failed", { error }); });
    throw error;
  } finally {
    release();
  }
}

/** Caller owns input admission; paste into the captured PTY without clearing or submitting. */
export async function pastePtyTextAttachmentReference(
  runtime: PtyRuntime,
  reference: string,
  recheck: () => void,
  attachClipboardImages = false,
  operationId?: string,
): Promise<void> {
  const data = buildPromptPasteInput(reference, attachClipboardImages);
  recheck();
  if (runtime.hosted) await runtime.hosted.writeSteps([{ type: "text", data }], operationId);
  else runtime.write(data);
}

/** Caller owns input admission and supplies a fixed pane; never submits or replaces a draft. */
export async function pasteTextAttachmentReference(
  tmux: TmuxService,
  target: TmuxPaneTarget,
  reference: string,
  recheck: () => void,
  attachClipboardImages = false,
): Promise<void> {
  await tmux.cancelCopyMode(target, { strict: true });
  recheck();
  await tmux.sendKeySequence(target, [{ type: "literal", value: buildPromptPasteInput(reference, attachClipboardImages) }]);
}
