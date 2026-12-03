import { readFile } from "node:fs/promises";
import process from "node:process";
import type {
  InitialTerminalTaskDispatch,
  TerminalTaskObservation,
  TerminalTaskProvider,
  TerminalTaskReplyLocator,
} from "@runweave/shared/terminal/task";
import {
  getBooleanOption,
  getStringOption,
  requireStringOption,
  type ParsedArgs,
} from "../args.js";
import type { TerminalHttpClient } from "../client/terminal-http-client.js";
import { CliError, HttpError } from "../errors.js";

const MAX_PROMPT_CHARS = 64_000;
const MAX_STDIN_BYTES = 256 * 1024;
const GLOBAL_OPTIONS = [
  "json",
  "plain",
  "profile",
  "backend-port",
  "instance",
  "config-dir",
] as const;

const ACTION_OPTIONS: Record<string, readonly string[]> = {
  list: ["source-terminal", "deliver-to-source"],
  create: [
    "project-id",
    "cwd",
    "goal",
    "source-terminal",
    "deliver-to-source",
    "panel-id",
    "agent-profile",
    "provider",
    "model",
    "effort",
    "dispatch-id",
    "prompt-file",
    "stdin",
    "text",
  ],
  observe: ["after-turn"],
  start: ["revision", "wait-ms", "agent-start-command"],
  wait: ["cursor", "wait-ms", "after-turn"],
  send: [
    "revision",
    "dispatch-id",
    "delivery",
    "prompt-file",
    "stdin",
    "text",
    "panel-id",
  ],
  control: ["revision", "to", "draft-cleared"],
  review: [
    "revision",
    "dispatch-id",
    "review-id",
    "outcome",
    "summary",
    "evidence-json",
  ],
  interrupt: ["revision", "scope"],
};

export interface TerminalTaskCommandContext {
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadStream;
  verifyCommands?: string[];
}

export function formatTerminalTaskHelp(action?: string): string {
  const examples: Record<string, string> = {
    list: "Usage: rw terminal task list [--source-terminal <sessionId>] [--deliver-to-source] [--json]",
    create: [
      "Usage: rw terminal task create <taskId> --goal <goal> [options]",
      "Options: --deliver-to-source --dispatch-id <id> --prompt-file <path>|--text <str>|--stdin --verify <cmd> (repeatable)",
      "         --provider <codex|agy> --agent-profile <id> --model <m> --effort <e> --source-terminal <id> --panel-id <id> --project-id <id> --cwd <dir> --json",
    ].join("\n"),
    send: [
      "Usage: rw terminal task send <taskId> --revision <n> --dispatch-id <id> (--prompt-file <path>|--text <str>|--stdin) [options]",
      "Options: --delivery <when_idle|queue> --verify <cmd> (repeatable) --panel-id <id> --json",
    ].join("\n"),
    observe: "Usage: rw terminal task observe <taskId> [--after-turn <turnId>] [--json]",
    start: "Usage: rw terminal task start <taskId> --revision <n> [--wait-ms <ms>] [--agent-start-command <cmd>] [--json]",
    wait: "Usage: rw terminal task wait <taskId> [--cursor <c>] [--wait-ms <ms>] [--after-turn <turnId>] [--json]",
    control: "Usage: rw terminal task control <taskId> --revision <n> --to <supervisor|human> [--draft-cleared] [--json]",
    review: "Usage: rw terminal task review <taskId> --revision <n> --dispatch-id <id> --review-id <id> --outcome <accepted|changes_requested|blocked> --summary <text> [--evidence-json <json>] [--json]",
    interrupt: "Usage: rw terminal task interrupt <taskId> --revision <n> [--scope terminal] [--json]",
  };
  if (action && action in examples) return examples[action]!;
  return [
    "Usage: rw terminal task <list|create|start|observe|wait|send|control|review|interrupt> [taskId] [options]",
    "Run `rw terminal task <subcommand> --help` for subcommand options.",
    "Common subtask dispatch:",
    "  rw terminal task create <taskId> --deliver-to-source --goal \"<goal>\" --provider codex --dispatch-id r1 --prompt-file /tmp/prompt.md [--verify \"<cmd>\"] --json",
    "  rw terminal task list --source-terminal \"$RUNWEAVE_TERMINAL_SESSION_ID\" --deliver-to-source --json",
  ].join("\n");
}

export async function runTerminalTaskCommand(
  client: TerminalHttpClient,
  parsed: ParsedArgs,
  readText: () => Promise<string>,
  context: TerminalTaskCommandContext = {},
): Promise<unknown> {
  const [action, id, extra] = parsed.positionals;
  if (!action || !(action in ACTION_OPTIONS)) {
    throw new CliError(
      action
        ? `Unknown terminal task command: ${action}`
        : "Usage: rw terminal task <list|create|start|observe|wait|send|control|review|interrupt> [taskId]",
      2,
    );
  }
  if (extra) {
    throw new CliError(
      `Unexpected positional argument "${extra}" for terminal task ${action}`,
      2,
    );
  }

  const allowed = new Set<string>([
    ...GLOBAL_OPTIONS,
    ...(ACTION_OPTIONS[action] ?? []),
  ]);
  for (const key of Object.keys(parsed.options)) {
    if (!allowed.has(key)) {
      throw new CliError(
        `Unsupported option --${key} for terminal task ${action}`,
        2,
      );
    }
  }

  const env = context.env ?? process.env;
  const rawVerifyCommands = context.verifyCommands ?? [];
  if (rawVerifyCommands.length > 0 && action !== "create" && action !== "send") {
    throw new CliError(
      "--verify is only supported for terminal task create and send",
      2,
    );
  }
  const verifyCommands = normalizeVerifyCommands(rawVerifyCommands);

  const option = (name: string) => getStringOption(parsed.options, name);
  const required = (name: string) => requireStringOption(parsed.options, name);
  const revision = () => {
    const value = Number(required("revision"));
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new CliError("--revision must be a non-negative integer", 2);
    }
    return value;
  };

  if (action === "list") {
    if (id) {
      throw new CliError(
        "Unexpected positional argument for terminal task list (use --source-terminal <id>)",
        2,
      );
    }
    const deliverToSource = getBooleanOption(
      parsed.options,
      "deliver-to-source",
    );
    const explicitSourceTerminal = option("source-terminal")?.trim();
    const sourceTerminalSessionId =
      explicitSourceTerminal ||
      (deliverToSource ? env.RUNWEAVE_TERMINAL_SESSION_ID?.trim() : undefined);
    return client.listTasks({
      ...(sourceTerminalSessionId ? { sourceTerminalSessionId } : {}),
      ...(deliverToSource ? { deliverToSource: true } : {}),
    });
  }

  if (!id) {
    throw new CliError(
      "Usage: rw terminal task <create|start|observe|wait|send|control|review|interrupt> <taskId>",
      2,
    );
  }

  if (action === "create") {
    const deliverToSource = getBooleanOption(
      parsed.options,
      "deliver-to-source",
    );
    const callerTerminalId = env.RUNWEAVE_TERMINAL_SESSION_ID?.trim();
    const explicitSourceTerminal = option("source-terminal")?.trim();
    const sourceTerminalSessionId =
      explicitSourceTerminal ||
      (deliverToSource ? callerTerminalId : undefined);
    const profileId = option("agent-profile")?.trim();
    const rawProvider = option("provider");
    const provider = rawProvider?.trim();
    if (rawProvider !== undefined && !provider) {
      throw new HttpError(
        400,
        "invalid_provider (HTTP 400): --provider must be codex or agy",
        { code: "invalid_provider" },
      );
    }
    const model = option("model")?.trim();
    const reasoningEffort = option("effort")?.trim();
    const goal = required("goal");

    if (!deliverToSource) {
      if (
        option("dispatch-id") !== undefined ||
        option("prompt-file") !== undefined ||
        getBooleanOption(parsed.options, "stdin") ||
        option("text") !== undefined ||
        option("panel-id") !== undefined ||
        verifyCommands.length > 0
      ) {
        throw new CliError(
          "--dispatch-id, --prompt-file/--stdin/--text, --panel-id, and --verify on create require --deliver-to-source",
          2,
        );
      }
      return client.createTask({
        taskId: id,
        projectId: required("project-id"),
        cwd: required("cwd"),
        goal,
        ...(sourceTerminalSessionId ? { sourceTerminalSessionId } : {}),
        ...(profileId ? { profileId } : {}),
        ...(provider ? { provider: provider as TerminalTaskProvider } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });
    }

    let projectId = option("project-id")?.trim();
    let cwd = option("cwd")?.trim();
    const currentTerminal = Boolean(
      callerTerminalId && sourceTerminalSessionId === callerTerminalId,
    );
    if ((!projectId || !cwd) && sourceTerminalSessionId) {
      const sourceSession = await client
        .getSession(sourceTerminalSessionId)
        .catch(() => null);
      projectId ||= sourceSession?.projectId?.trim();
      cwd ||= sourceSession?.cwd?.trim();
    }
    if (currentTerminal) {
      projectId ||= env.RUNWEAVE_PROJECT_ID?.trim();
      cwd ||= process.cwd();
    }
    if (!projectId && !sourceTerminalSessionId) {
      throw new HttpError(
        400,
        "missing_source_terminal (HTTP 400): Specify --source-terminal or run inside a Runweave terminal (RUNWEAVE_TERMINAL_SESSION_ID)",
        { code: "missing_source_terminal" },
      );
    }
    projectId ||= env.RUNWEAVE_PROJECT_ID?.trim() || "unknown";
    cwd ||= process.cwd();

    const replyTo = buildReplyLocator(
      option("panel-id"),
      currentTerminal,
      env,
      true,
    );
    const dispatchId = option("dispatch-id")?.trim();
    const promptText = await resolveOptionalPromptText(
      parsed.options,
      context.stdin,
      readText,
    );
    const initialDispatch: InitialTerminalTaskDispatch | undefined =
      dispatchId && promptText !== undefined
        ? {
            dispatchId,
            text: promptText,
            ...(verifyCommands.length > 0 ? { verifyCommands } : {}),
          }
        : undefined;

    try {
      return await client.createTask({
        taskId: id,
        projectId,
        cwd,
        goal,
        ...(sourceTerminalSessionId ? { sourceTerminalSessionId } : {}),
        ...(profileId ? { profileId } : {}),
        ...(provider ? { provider: provider as TerminalTaskProvider } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        deliverToSource: true,
        ...(replyTo ? { replyTo } : {}),
        ...(initialDispatch ? { initialDispatch } : {}),
      });
    } catch (error) {
      if (
        error instanceof HttpError &&
        error.code === "subtask_nested_forbidden" &&
        env.RUNWEAVE_SUBTASK_DEPTH === "1"
      ) {
        throw new HttpError(
          error.status,
          `${error.message} (RUNWEAVE_SUBTASK_DEPTH=1: nested deliver-to-source subtasks are forbidden)`,
          { code: error.code, payload: error.payload },
        );
      }
      throw error;
    }
  }

  if (action === "observe") {
    return client.observeTask(id, option("after-turn"));
  }

  if (action === "start" || action === "wait") {
    const waitMs = Number(
      option("wait-ms") ?? (action === "start" ? "120000" : "30000"),
    );
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 120000) {
      throw new CliError("--wait-ms must be between 0 and 120000", 2);
    }
    if (action === "start") {
      await client.startTask(id, {
        expectedRevision: revision(),
        commandLine: option("agent-start-command"),
      });
    }
    const deadline = Date.now() + waitMs;
    const cursor = action === "wait" ? required("cursor") : undefined;
    let observation: TerminalTaskObservation;
    do {
      observation = await client.observeTask(id, option("after-turn"));
      const done =
        action === "start"
          ? observation.task.phase === "ready" ||
            observation.task.phase === "unavailable" ||
            observation.availability === "target_changed" ||
            observation.task.control === "human"
          : observation.cursor !== cursor;
      if (done) return { ...observation, waitTimedOut: false };
      if (Date.now() >= deadline) break;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(1000, deadline - Date.now())),
      );
    } while (Date.now() <= deadline);
    return { ...observation!, waitTimedOut: true };
  }

  if (action === "send") {
    const delivery = option("delivery") ?? "when_idle";
    if (delivery !== "when_idle" && delivery !== "queue") {
      throw new CliError("--delivery must be when_idle or queue", 2);
    }
    const text = await resolveRequiredPromptText(
      parsed.options,
      context.stdin,
      readText,
    );
    const callerTerminalId = env.RUNWEAVE_TERMINAL_SESSION_ID?.trim();
    const replyTo = buildReplyLocator(
      option("panel-id"),
      Boolean(callerTerminalId),
      env,
      false,
    );
    return client.sendTask(id, {
      expectedRevision: revision(),
      dispatchId: required("dispatch-id"),
      text,
      delivery,
      ...(verifyCommands.length > 0 ? { verifyCommands } : {}),
      ...(replyTo ? { replyTo } : {}),
    });
  }

  if (action === "control") {
    const control = required("to");
    if (control !== "human" && control !== "supervisor") {
      throw new CliError("--to must be human or supervisor", 2);
    }
    return client.controlTask(id, {
      expectedRevision: revision(),
      control,
      draftCleared: getBooleanOption(parsed.options, "draft-cleared"),
    });
  }

  if (action === "review") {
    const outcome = required("outcome");
    if (
      outcome !== "accepted" &&
      outcome !== "changes_requested" &&
      outcome !== "blocked"
    ) {
      throw new CliError("Invalid review outcome", 2);
    }
    let evidence: unknown;
    try {
      evidence = JSON.parse(required("evidence-json"));
    } catch {
      throw new CliError("--evidence-json must be a JSON string array", 2);
    }
    if (
      !Array.isArray(evidence) ||
      !evidence.every((item) => typeof item === "string")
    ) {
      throw new CliError("--evidence-json must be a JSON string array", 2);
    }
    return client.reviewTask(id, {
      expectedRevision: revision(),
      dispatchId: required("dispatch-id"),
      reviewId: required("review-id"),
      outcome,
      summary: required("summary"),
      evidence,
    });
  }

  if (action === "interrupt") {
    if (required("scope") !== "terminal") {
      throw new CliError(
        "TUI interruption requires --scope terminal; exact turn cancellation is unsupported",
        2,
      );
    }
    return client.interruptTask(id, {
      expectedRevision: revision(),
      scope: "terminal",
    });
  }

  throw new CliError(`Unknown terminal task command: ${action}`, 2);
}

function normalizeVerifyCommands(values: string[]): string[] {
  return values.map((raw) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new CliError("--verify command must not be empty", 2);
    }
    if (trimmed.length > 4096) {
      throw new CliError(
        "--verify command must not exceed 4096 characters",
        2,
      );
    }
    return trimmed;
  });
}

function buildReplyLocator(
  explicitPanelId: string | undefined,
  allowManagedEnvPane: boolean,
  env: NodeJS.ProcessEnv,
  alwaysReturnObject: boolean,
): TerminalTaskReplyLocator | undefined {
  const panelId = explicitPanelId?.trim();
  if (panelId) {
    return { panelId };
  }
  if (allowManagedEnvPane) {
    const rawTmuxPane = env.TMUX_PANE?.trim();
    if (rawTmuxPane && /^%\d+$/.test(rawTmuxPane)) {
      return { tmuxPaneId: rawTmuxPane };
    }
    const inheritedPanel = env.RUNWEAVE_TERMINAL_PANEL_ID?.trim();
    if (inheritedPanel) {
      return { panelId: inheritedPanel };
    }
  }
  return alwaysReturnObject ? {} : undefined;
}

async function resolveOptionalPromptText(
  options: Record<string, string | boolean>,
  stdin: NodeJS.ReadStream | undefined,
  fallbackReadText: () => Promise<string>,
): Promise<string | undefined> {
  const promptFile = getStringOption(options, "prompt-file");
  const useStdin = getBooleanOption(options, "stdin");
  const inlineText = getStringOption(options, "text");
  const count =
    Number(promptFile !== undefined) +
    Number(useStdin) +
    Number(inlineText !== undefined);
  if (count === 0) {
    return undefined;
  }
  if (count > 1) {
    throw new CliError("Pass only one of --prompt-file, --stdin, or --text", 2);
  }
  return readAndValidatePromptText(promptFile, useStdin, inlineText, stdin, fallbackReadText);
}

async function resolveRequiredPromptText(
  options: Record<string, string | boolean>,
  stdin: NodeJS.ReadStream | undefined,
  fallbackReadText: () => Promise<string>,
): Promise<string> {
  const text = await resolveOptionalPromptText(options, stdin, fallbackReadText);
  if (text === undefined) {
    throw new CliError(
      "Missing required prompt option (--prompt-file <path>, --stdin, or --text <text>)",
      2,
    );
  }
  return text;
}

async function readAndValidatePromptText(
  promptFile: string | undefined,
  useStdin: boolean,
  inlineText: string | undefined,
  stdin: NodeJS.ReadStream | undefined,
  fallbackReadText: () => Promise<string>,
): Promise<string> {
  let decoded: string;
  if (promptFile !== undefined) {
    let bytes: Buffer;
    try {
      bytes = await readFile(promptFile);
    } catch (error) {
      throw new CliError(
        `Cannot read --prompt-file "${promptFile}": ${error instanceof Error ? error.message : String(error)}`,
        2,
      );
    }
    decoded = decodeStrictUtf8(bytes, `--prompt-file "${promptFile}"`);
  } else if (useStdin && stdin) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stdin) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buffer.byteLength;
      if (size > MAX_STDIN_BYTES) {
        throw new CliError("stdin input exceeds 256 KiB limit", 2);
      }
      chunks.push(buffer);
    }
    decoded = decodeStrictUtf8(Buffer.concat(chunks), "--stdin");
  } else if (inlineText !== undefined) {
    decoded = decodeStrictUtf8(Buffer.from(inlineText, "utf8"), "--text");
  } else {
    decoded = await fallbackReadText();
  }

  if (!decoded.trim()) {
    throw new HttpError(
      400,
      "invalid_prompt (HTTP 400): Prompt text must not be empty",
      { code: "invalid_prompt" },
    );
  }
  if (decoded.length > MAX_PROMPT_CHARS) {
    throw new HttpError(
      400,
      `invalid_prompt (HTTP 400): Prompt text exceeds ${MAX_PROMPT_CHARS} characters (${decoded.length})`,
      { code: "invalid_prompt" },
    );
  }
  return decoded;
}

function decodeStrictUtf8(bytes: Uint8Array, sourceLabel: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new CliError(`${sourceLabel} is not valid UTF-8 text`, 2);
  }
}
