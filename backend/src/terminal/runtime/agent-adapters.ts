import { settingText } from "@runweave/config-node";
import {
  AGENT_PROVIDER_MANIFESTS,
  normalizeAgentProviderId,
} from "@runweave/shared/agent-providers";
import { buildAgentResumeArgs } from "@runweave/shared/terminal/agent-resume";
import type { TerminalPromptSubmitKey } from "@runweave/shared/terminal/input";
import type { PiAgentContext } from "@runweave/shared/terminal/pi-agent";
import { terminalShellName } from "@runweave/shared/terminal/shell";
import type { TerminalAgentKind } from "@runweave/shared/terminal/state";
import { DEFAULT_BACKEND_AGENT_PROVIDERS } from "../../agent-providers";
import type { TmuxPaneTarget, TmuxService } from "../tmux/service";
import { resolveAgyConversationHierarchy } from "./agy-conversation-hierarchy";
import { replacePiEditor } from "./pi-editor";
import { resolvePiResumeFile } from "./pi-session";

interface PromptContext {
  target: TmuxPaneTarget;
  tmux: TmuxService;
  terminalSessionId: string;
  pi?: PiAgentContext;
  requestId: string;
  text: string;
  submit: boolean;
  submitKey?: TerminalPromptSubmitKey;
}

interface AgentAdapter {
  /** Absence means the terminal's existing key-sequence input protocol. */
  replacePrompt?: (context: PromptContext) => Promise<void>;
  resolveResumeTarget: (
    threadId: string,
    pi?: PiAgentContext,
  ) => Promise<string>;
}

const inputOwners = new Set<string>();
const terminalAdapter: AgentAdapter = {
  resolveResumeTarget: async (threadId) => threadId,
};

const piAdapter: AgentAdapter = {
  resolveResumeTarget: resolvePiResumeFile,
  async replacePrompt({
    target,
    tmux,
    terminalSessionId,
    pi,
    requestId,
    text,
    submit,
    submitKey = "Enter",
  }) {
    if (!pi)
      throw new Error("Pi pane identity unavailable; draft was retained");
    const ownerKey = `${target.socketPath}:${target.paneId}`;
    if (inputOwners.has(ownerKey))
      throw new Error("Pi input is busy; draft was retained");
    inputOwners.add(ownerKey);
    try {
      await tmux.cancelCopyMode(target, { strict: true });
      await replacePiEditor(target, {
        version: 1,
        terminalSessionId,
        threadId: pi.sessionId,
        instanceId: pi.instanceId,
        requestId,
        text,
      });
      if (submit)
        await tmux.sendKeySequence(target, [{ type: "key", key: submitKey }]);
    } finally {
      inputOwners.delete(ownerKey);
    }
  },
};

export function getAgentAdapter(
  agent: string | null | undefined,
): AgentAdapter {
  const canonical = normalizeAgentProviderId(agent);
  if (!canonical) return terminalAdapter;
  if (canonical === "pi") return piAdapter;
  const provider = DEFAULT_BACKEND_AGENT_PROVIDERS.find(
    (item) => item.id === canonical,
  );
  const facet = provider?.terminal;
  if (!facet?.resolveResumeTarget) return terminalAdapter;
  return {
    resolveResumeTarget: async (threadId) => {
      const resolved = await facet.resolveResumeTarget!(threadId, {
        resolveRootId:
          canonical === "agy"
            ? (id) => resolveAgyConversationHierarchy(id).rootConversationId
            : undefined,
      });
      return resolved ?? threadId;
    },
  };
}

const CODEX_SKIP_UPDATE_ON_STARTUP_ARGS = [
  "-c",
  "check_for_update_on_startup=false",
] as const;

export function buildAgentResumeCommand(thread: {
  provider: TerminalAgentKind;
  threadId: string;
  sessionFile?: string;
  executable?: string;
  operationId?: string;
  shell?: string;
}): string {
  const canonical = normalizeAgentProviderId(thread.provider);
  const args = [
    ...(canonical === "codex" ? CODEX_SKIP_UPDATE_ON_STARTUP_ARGS : []),
    ...buildAgentResumeArgs(
      thread.provider,
      thread.sessionFile ?? thread.threadId,
    ),
  ];
  const configKey = canonical
    ? `${AGENT_PROVIDER_MANIFESTS[canonical].configDomain}.binary`
    : null;
  let configured: string | undefined;
  if (configKey) {
    try {
      configured = settingText(configKey)?.trim() || undefined;
    } catch {
      configured = undefined;
    }
  }
  const executable = thread.executable ?? configured ?? thread.provider;
  const shell = terminalShellName(thread.shell ?? "sh");
  if (["powershell", "pwsh", "cmd"].includes(shell)) {
    const parts = [executable, ...args];
    if (
      parts.some((part) =>
        [...part].some(
          (character) =>
            character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        ),
      )
    )
      throw new Error(
        "Agent resume arguments contain terminal control characters",
      );
    const invocation = `& ${parts.map((part) => `'${part.replaceAll("'", "''")}'`).join(" ")}`;
    const operationEnv = "$env:RUNWEAVE_TERMINAL_AGENT_OPERATION_ID";
    const command = thread.operationId
      ? [
          `& { $previous = ${operationEnv};`,
          `try { ${operationEnv} = '${thread.operationId.replaceAll("'", "''")}'; ${invocation} }`,
          `finally { ${operationEnv} = $previous } }`,
        ].join(" ")
      : invocation;
    return shell === "cmd"
      ? `powershell.exe -NoProfile -EncodedCommand ${Buffer.from(command, "utf16le").toString("base64")}\n`
      : `${command}\n`;
  }
  const prefix = thread.operationId ? `RUNWEAVE_TERMINAL_AGENT_OPERATION_ID=${shellQuote(thread.operationId)} ` : "";
  return `${prefix}${shellQuote(executable)} ${args.map(shellQuote).join(" ")}\n`;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}
