import type {
  TerminalInputMode,
  TerminalPromptSubmitKey,
} from "@runweave/shared/terminal-protocol";
import { splitClipboardImagePaste } from "../runtime/clipboard-image-paste";
import type { PtyRuntime } from "../runtime/pty-service";
import type { TmuxKeySequenceItem } from "../tmux/service";
import { TERMINAL_INTERRUPT_ESCAPE_INPUT } from "./input-operation";

export const CODEX_COMPOSER_SUBMIT_DELAY_MS = 200;
const PROMPT_REPLACE_CLEAR_DELAY_MS = 50;
const BRACKETED_PASTE_START = "\u001b[200~";
const BRACKETED_PASTE_END = "\u001b[201~";
const PROMPT_PASTE_CHUNK_SIZE = 3000;

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function describeTerminalInput(data: string): Record<string, unknown> {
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

export function resolveTerminalInputData(
  data: string,
  mode: TerminalInputMode | undefined,
): string {
  if (mode === "line") {
    return `${data}\r`;
  }
  return data;
}

export function buildCodexSlashCommandSequence(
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

export function buildCodexSlashCommandPtyInput(
  command: string,
  submitKey: "Enter" | "Tab",
): string {
  return `\x15${command}${submitKey === "Tab" ? "\t" : "\r"}`;
}

export function buildClipboardImagePaste(text: string): string | null {
  const parts = splitClipboardImagePaste(text);
  return (
    parts
      ?.map((value) => `${BRACKETED_PASTE_START}${value}${BRACKETED_PASTE_END}`)
      .join("") ?? null
  );
}

export function buildPromptPasteInput(
  text: string,
  attachClipboardImages = false,
): string {
  return (
    (attachClipboardImages ? buildClipboardImagePaste(text) : null) ??
    `${BRACKETED_PASTE_START}${text}${BRACKETED_PASTE_END}`
  );
}

function splitPromptPaste(value: string): string[] {
  const chunks: string[] = [];
  for (let index = 0; index < value.length; index += PROMPT_PASTE_CHUNK_SIZE) {
    chunks.push(value.slice(index, index + PROMPT_PASTE_CHUNK_SIZE));
  }
  return chunks;
}

export function buildPromptPasteSequence(
  text: string,
  submitKey: "Enter" | "Tab" | "M-m",
  attachClipboardImages = false,
): TmuxKeySequenceItem[] {
  const chunks = splitPromptPaste(
    buildPromptPasteInput(text, attachClipboardImages),
  );
  return [
    ...chunks.map((value, index) => ({
      type: "literal" as const,
      value,
      ...(index === chunks.length - 1
        ? { delayAfterMs: CODEX_COMPOSER_SUBMIT_DELAY_MS }
        : {}),
    })),
    { type: "key", key: submitKey },
  ];
}

export function promptSubmitKeyToPtyInput(
  submitKey: TerminalPromptSubmitKey,
): string {
  if (submitKey === "Tab") return "\t";
  if (submitKey === "M-Enter") return "\x1b\r";
  if (submitKey === "M-m") return "\x1bm";
  return "\r";
}

export function buildPromptReplaceSequence(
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
      value:
        (attachClipboardImages ? buildClipboardImagePaste(text) : null) ??
        (submitKey === "Enter" && !bracketedPaste
          ? text
          : buildPromptPasteInput(text)),
      delayAfterMs: submit ? CODEX_COMPOSER_SUBMIT_DELAY_MS : undefined,
    },
    ...(submit ? [{ type: "key" as const, key: submitKey }] : []),
  ];
}

export async function writePromptReplacePtyInput(
  runtime: PtyRuntime,
  text: string,
  submit: boolean,
  submitKey: TerminalPromptSubmitKey,
  attachClipboardImages = false,
  flushPasteBuffer = false,
  operationId?: string,
  beforeWrite?: () => void,
  bracketedPaste = false,
): Promise<void> {
  const submitInput = `${flushPasteBuffer && submitKey === "Enter" ? "\x05" : ""}${promptSubmitKeyToPtyInput(submitKey)}`;
  if (runtime.hosted) {
    const paste =
      (attachClipboardImages ? buildClipboardImagePaste(text) : null) ??
      (submitKey === "Enter" && !bracketedPaste
        ? text
        : buildPromptPasteInput(text));
    beforeWrite?.();
    await runtime.hosted.writeSteps(
      [
        { type: "text", data: "\x15" },
        { type: "delay", ms: PROMPT_REPLACE_CLEAR_DELAY_MS },
        { type: "text", data: "\x01" },
        { type: "delay", ms: PROMPT_REPLACE_CLEAR_DELAY_MS },
        { type: "text", data: "\x0b" },
        { type: "delay", ms: PROMPT_REPLACE_CLEAR_DELAY_MS },
        ...(text ? [{ type: "text" as const, data: paste }] : []),
        ...(submit
          ? [
              { type: "delay" as const, ms: CODEX_COMPOSER_SUBMIT_DELAY_MS },
              { type: "text" as const, data: submitInput },
            ]
          : []),
      ],
      operationId,
    );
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
    runtime.write(
      (attachClipboardImages ? buildClipboardImagePaste(text) : null) ??
        (submitKey === "Enter" && !bracketedPaste
          ? text
          : buildPromptPasteInput(text)),
    );
  }
  if (submit) {
    await delay(CODEX_COMPOSER_SUBMIT_DELAY_MS);
    beforeWrite?.();
    runtime.write(submitInput);
  }
}

export function buildTerminalLineSequence(
  data: string,
  submitKey: "Enter" | "M-m" = "Enter",
): TmuxKeySequenceItem[] {
  return [
    {
      type: "literal",
      value: data,
      delayAfterMs: CODEX_COMPOSER_SUBMIT_DELAY_MS,
    },
    { type: "key", key: submitKey },
  ];
}
