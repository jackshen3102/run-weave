import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { configuration } from "@runweave/config-node";
import path from "node:path";
import { isInteractiveShellLaunch, terminalShellName } from "@runweave/shared/terminal/shell";
import { resolveTerminalExecutable } from "./default-shell";
import { logger } from "../../logging/index";

const ESC = "\\u001b";
const BEL = "\\u0007";
const OSC_7_PATTERN = new RegExp(
  `${ESC}]7;(file:\\/\\/[^${BEL}${ESC}]+)(?:${BEL}|${ESC}\\\\)`,
  "g",
);
const OSC_COMMAND_PATTERN = new RegExp(
  `${ESC}]633;(?:RunweaveCommand|BrowserViewerCommand)=([^${BEL}${ESC}]*)(?:${BEL}|${ESC}\\\\)`,
  "g",
);
const ZSH_HOOK_PREFIX = "runweave-zsh-";

function isManagedZshHookDirectory(value: string | undefined): boolean {
  const normalized = value?.trim();
  return Boolean(
    normalized && path.basename(normalized).startsWith(ZSH_HOOK_PREFIX),
  );
}

function resolveOriginalZdotdir(env: NodeJS.ProcessEnv): string {
  const candidates = [
    env.RUNWEAVE_ORIGINAL_ZDOTDIR,
    env.BROWSER_VIEWER_ORIGINAL_ZDOTDIR,
    env.ZDOTDIR,
  ];

  return (
    candidates.find(
      candidate => candidate?.trim() && !isManagedZshHookDirectory(candidate),
    )?.trim() ?? ""
  );
}

export function buildDirectoryLabel(cwd: string): string {
  const normalized = cwd.replace(/\/+$/, "") || cwd;
  const baseName = path.basename(normalized);
  return baseName || normalized || "/";
}

interface ShellPromptTrackerState {
  cwd: string | null;
  activeCommand: string | null;
}

export function createShellPromptTracker(
  initialState?: Partial<ShellPromptTrackerState>,
): {
  consume(chunk: string): {
    output: string;
    cwd: string | null;
    activeCommand: string | null;
    metadataChanged: boolean;
  };
} {
  const state: ShellPromptTrackerState = {
    cwd: initialState?.cwd ?? null,
    activeCommand: initialState?.activeCommand ?? null,
  };

  return {
    consume(chunk: string) {
      let metadataChanged = false;
      const outputWithoutCwd = chunk.replaceAll(
        OSC_7_PATTERN,
        (_match, rawUrl: string) => {
          try {
            const parsedUrl = new URL(rawUrl);
            const pathname = decodeURIComponent(parsedUrl.pathname);
            const nextCwd = process.platform === "win32" && /^\/[a-z]:\//i.test(pathname)
              ? path.win32.normalize(pathname.slice(1)) : pathname;
            if (nextCwd !== state.cwd) {
              state.cwd = nextCwd;
              metadataChanged = true;
            }
          } catch {
            // Ignore malformed cwd markers and keep the previous metadata state.
          }

          return "";
        },
      );

      const output = outputWithoutCwd.replaceAll(
        OSC_COMMAND_PATTERN,
        (_match, rawCommand: string) => {
          const nextCommand = rawCommand.trim() ? rawCommand.trim() : null;
          if (nextCommand !== state.activeCommand) {
            state.activeCommand = nextCommand;
            metadataChanged = true;
          }

          return "";
        },
      );

      return {
        output,
        cwd: state.cwd,
        activeCommand: state.activeCommand,
        metadataChanged,
      };
    },
  };
}

export function extractShellPromptMetadata(chunk: string): {
  output: string;
  cwd: string | null;
  activeCommand: string | null;
} {
  const tracker = createShellPromptTracker();
  const metadata = tracker.consume(chunk);

  return {
    output: metadata.output,
    cwd: metadata.cwd,
    activeCommand: metadata.activeCommand,
  };
}

const cachedZshHookDirs = new Map<string, string>();

function shellPath(value: string, command: string, env: NodeJS.ProcessEnv): string {
  if (process.platform !== "win32" || !value) return value;
  const executable = resolveTerminalExecutable(command, env);
  if (!executable) throw new Error("Cannot resolve zsh executable for path conversion");
  const converted = execFileSync(path.join(path.dirname(executable), "cygpath.exe"), ["-u", "-a", "--", value], {
    env, encoding: "utf8", timeout: 2000, maxBuffer: 64 * 1024, windowsHide: true,
  }).trim();
  if (!converted) throw new Error("cygpath returned an empty path");
  return converted;
}

const NORMALIZE_COMMAND_SHELL_LINES = [
  "_runweave_normalize_command() {",
  '  local raw_command="$1"',
  '  local token=""',
  '  raw_command="${raw_command#"${raw_command%%[![:space:]]*}"}"',
  '  while [[ -n "$raw_command" ]]; do',
  '    token="${raw_command%%[[:space:]]*}"',
  '    if [[ "$token" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then',
  '      if [[ "$raw_command" != *[[:space:]]* ]]; then',
  '        raw_command=""',
  "        break",
  "      fi",
  '      raw_command="${raw_command#"$token"}"',
  '      raw_command="${raw_command#"${raw_command%%[![:space:]]*}"}"',
  "      continue",
  "    fi",
  '    if [[ "$token" == "exec" ]]; then',
  '      if [[ "$raw_command" != *[[:space:]]* ]]; then',
  '        raw_command=""',
  "        break",
  "      fi",
  '      raw_command="${raw_command#"$token"}"',
  '      raw_command="${raw_command#"${raw_command%%[![:space:]]*}"}"',
  '      while [[ -n "$raw_command" ]]; do',
  '        token="${raw_command%%[[:space:]]*}"',
  '        if [[ "$token" == "--" ]]; then',
  '          raw_command="${raw_command#"$token"}"',
  '          raw_command="${raw_command#"${raw_command%%[![:space:]]*}"}"',
  "          break",
  '        elif [[ "$token" == "-a" ]]; then',
  '          raw_command="${raw_command#"$token"}"',
  '          raw_command="${raw_command#"${raw_command%%[![:space:]]*}"}"',
  '          if [[ "$raw_command" != *[[:space:]]* ]]; then',
  '            raw_command=""',
  "            break",
  "          fi",
  '          raw_command="${raw_command#"${raw_command%%[[:space:]]*}"}"',
  '          raw_command="${raw_command#"${raw_command%%[![:space:]]*}"}"',
  '        elif [[ "$token" == -* ]]; then',
  '          if [[ "$raw_command" != *[[:space:]]* ]]; then',
  '            raw_command=""',
  "            break",
  "          fi",
  '          raw_command="${raw_command#"$token"}"',
  '          raw_command="${raw_command#"${raw_command%%[![:space:]]*}"}"',
  "        else",
  "          break",
  "        fi",
  "      done",
  "      continue",
  "    fi",
  "    break",
  "  done",
  '  token="${raw_command%%[[:space:]]*}"',
  '  case "$token" in',
  "    \\'*\\'|\\\"*\\\")",
  '      token="${token#?}"',
  '      token="${token%?}"',
  "      ;;",
  "  esac",
  '  printf "%s" "$token"',
  "}",
] as const;

function ensureZshHookDirectory(command: string, env: NodeJS.ProcessEnv): string {
  const key = process.platform === "win32" ? resolveTerminalExecutable(command, env) ?? command : "posix";
  const cached = cachedZshHookDirs.get(key);
  if (cached) return cached;

  const runtimeRoot = path.join(configuration().context.configRoot, "runtime");
  mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
  const hookDir = mkdtempSync(path.join(runtimeRoot, ZSH_HOOK_PREFIX));
  const hookShellDir = shellPath(hookDir, command, env);
  const boundBin = shellPath(path.join(runtimeRoot, "bin"), command, env).replace(/'/g, "'\\''");
  const sourceOriginalScript = (startupFile: string) =>
    [
      '_runweave_original_zdotdir="${RUNWEAVE_ORIGINAL_ZDOTDIR:-${BROWSER_VIEWER_ORIGINAL_ZDOTDIR:-$HOME}}"',
      `if [[ "$_runweave_original_zdotdir" != */${ZSH_HOOK_PREFIX}* && -r "$_runweave_original_zdotdir/${startupFile}" ]]; then`,
      `  source "$_runweave_original_zdotdir/${startupFile}"`,
      "fi",
      `export ZDOTDIR='${hookShellDir.replace(/'/g, "'\\''")}'`,
      "",
    ].join("\n");
  const zshrcScript = [
    '_runweave_original_zdotdir="${RUNWEAVE_ORIGINAL_ZDOTDIR:-${BROWSER_VIEWER_ORIGINAL_ZDOTDIR:-$HOME}}"',
    "DISABLE_AUTO_UPDATE=true",
    "ZSH_DISABLE_COMPFIX=true",
    "POWERLEVEL9K_DISABLE_CONFIGURATION_WIZARD=true",
    `if [[ "$_runweave_original_zdotdir" != */${ZSH_HOOK_PREFIX}* && -r "$_runweave_original_zdotdir/.zshrc" ]]; then`,
    '  source "$_runweave_original_zdotdir/.zshrc"',
    "fi",
    `export PATH='${boundBin}':"$PATH"`,
    'typeset -ga precmd_functions',
    'typeset -ga preexec_functions',
    ...NORMALIZE_COMMAND_SHELL_LINES,
    '_runweave_emit_command() {',
    '  local command="$(_runweave_normalize_command "$1")"',
    '  printf "\\033]633;RunweaveCommand=%s\\007" "$command"',
    '  if [[ -n "${TMUX:-}" && -n "${TMUX_PANE:-}" ]] && command -v tmux >/dev/null 2>&1; then',
    '    tmux set-option -p -q @runweave_command "$command" >/dev/null 2>&1 || true',
    "  fi",
    '}',
    '_runweave_clear_command() {',
    '  printf "\\033]633;RunweaveCommand=\\007"',
    '  if [[ -n "${TMUX:-}" && -n "${TMUX_PANE:-}" ]] && command -v tmux >/dev/null 2>&1; then',
    '    tmux set-option -p -q @runweave_command "" >/dev/null 2>&1 || true',
    "  fi",
    '}',
    '_runweave_emit_cwd() {',
    ...(process.platform === "win32" ? [
      `  local cwd="$( '${shellPath(path.join(path.dirname(resolveTerminalExecutable(command, env) ?? command), "cygpath.exe"), command, env).replace(/'/g, "'\\''")}' -m -- "$PWD" )"`,
      '  printf "\\033]7;file://%s/%s\\007" "${HOST:-localhost}" "$cwd"',
    ] : ['  printf "\\033]7;file://%s%s\\007" "${HOST:-localhost}" "$PWD"']),
    '}',
    '_runweave_precmd() {',
    '  _runweave_clear_command',
    '  _runweave_emit_cwd',
    '}',
    '_runweave_preexec() {',
    '  _runweave_emit_command "$1"',
    '}',
    'if [[ "${precmd_functions[(Ie)_runweave_precmd]}" -eq 0 ]]; then',
    '  precmd_functions+=(_runweave_precmd)',
    "fi",
    'if [[ "${preexec_functions[(Ie)_runweave_preexec]}" -eq 0 ]]; then',
    '  preexec_functions+=(_runweave_preexec)',
    "fi",
    // Signal only from a real prompt, after login startup files have finished.
    'if [[ -n "${RUNWEAVE_ZSH_PROMPT_OPERATION:-}" ]]; then',
    '  _runweave_signal_prompt() {',
    '    "${RUNWEAVE_RUNTIME_TMUX_BINARY:-tmux}" set-option -p -t "$TMUX_PANE" @runweave_zsh_prompt_operation "$RUNWEAVE_ZSH_PROMPT_OPERATION" || return',
    '    unset RUNWEAVE_ZSH_PROMPT_OPERATION',
    '    precmd_functions[(Ie)_runweave_signal_prompt]=()',
    '  }',
    '  precmd_functions+=(_runweave_signal_prompt)',
    'fi',
    '_runweave_signal_prompt_ready() {',
    '  if [[ -n "${TMUX:-}" && -n "${TMUX_PANE:-}" ]]; then',
    '    "${RUNWEAVE_RUNTIME_TMUX_BINARY:-tmux}" set-option -p -q -t "$TMUX_PANE" @runweave_prompt_ready 1 >/dev/null 2>&1 || return',
    '  fi',
    '  precmd_functions[(Ie)_runweave_signal_prompt_ready]=()',
    '}',
    'if [[ "${precmd_functions[(Ie)_runweave_signal_prompt_ready]}" -eq 0 ]]; then',
    '  precmd_functions+=(_runweave_signal_prompt_ready)',
    'fi',
    "_runweave_precmd",
    // Nested login shells also need the bound CLI. The managed startup files
    // source the user's original files before restoring this instance's PATH.
    "",
  ].join("\n");

  writeFileSync(path.join(hookDir, ".zshenv"), sourceOriginalScript(".zshenv"), "utf8");
  writeFileSync(
    path.join(hookDir, ".zprofile"),
    sourceOriginalScript(".zprofile"),
    "utf8",
  );
  writeFileSync(path.join(hookDir, ".zshrc"), zshrcScript, "utf8");
  cachedZshHookDirs.set(key, hookShellDir);
  return hookShellDir;
}

// Startup-file operands are safe for prompt integration, but must not relax
// the shared classifier used to decide whether a failed launch can be replayed.
export function isShellIntegrationLaunch(launch: {
  command: string;
  args: readonly string[];
}): boolean {
  if (terminalShellName(launch.command) !== "bash") {
    return isInteractiveShellLaunch(launch);
  }
  const args: string[] = [];
  for (let index = 0; index < launch.args.length; index += 1) {
    const arg = launch.args[index]!;
    if (arg === "--rcfile" || arg === "--init-file") {
      if (index + 1 >= launch.args.length) return false;
      index += 1;
    } else {
      args.push(arg);
    }
  }
  return isInteractiveShellLaunch({ command: launch.command, args });
}

export function applyShellIntegration(
  command: string,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const shellName = terminalShellName(command);

  if (shellName === "zsh") {
    try {
      const hookDir = ensureZshHookDirectory(command, env);
      const originalZdotdir = shellPath(resolveOriginalZdotdir(env), command, env);
      return {
        ...env,
        RUNWEAVE_ORIGINAL_ZDOTDIR: originalZdotdir,
        BROWSER_VIEWER_ORIGINAL_ZDOTDIR: originalZdotdir,
        ZDOTDIR: hookDir,
      };
    } catch (error) {
      logger.warn("terminal.shell-integration.unavailable", { message: "Cannot prepare zsh integration paths; starting without integration", command, error });
      return env;
    }
  }

  if (shellName === "bash") {
    const emitBashHooks = [
      ...NORMALIZE_COMMAND_SHELL_LINES,
      '_runweave_emit_command() {',
      '  local command="$(_runweave_normalize_command "$1")"',
      '  printf "\\033]633;RunweaveCommand=%s\\007" "$command"',
      '  if [[ -n "${TMUX:-}" && -n "${TMUX_PANE:-}" ]] && command -v tmux >/dev/null 2>&1; then',
      '    tmux set-option -p -q @runweave_command "$command" >/dev/null 2>&1 || true',
      "  fi",
      '}',
      '_runweave_clear_command() {',
      '  printf "\\033]633;RunweaveCommand=\\007"',
      '  if [[ -n "${TMUX:-}" && -n "${TMUX_PANE:-}" ]] && command -v tmux >/dev/null 2>&1; then',
      '    tmux set-option -p -q @runweave_command "" >/dev/null 2>&1 || true',
      "  fi",
      '}',
      '_runweave_emit_cwd() {',
      '  printf "\\033]7;file://%s%s\\007" "${HOSTNAME:-localhost}" "$PWD"',
      '}',
      '_runweave_preexec() {',
      '  if [[ -n "${RUNWEAVE_IN_PROMPT_COMMAND:-}" ]]; then',
      "    return",
      "  fi",
      '  local command="$(_runweave_normalize_command "$BASH_COMMAND")"',
      '  if [[ -z "$command" || "$command" == "$RUNWEAVE_LAST_COMMAND" ]]; then',
      "    return",
      "  fi",
      '  RUNWEAVE_LAST_COMMAND="$command"',
      '  _runweave_emit_command "$command"',
      '}',
      '_runweave_precmd() {',
      '  RUNWEAVE_IN_PROMPT_COMMAND=1',
      '  RUNWEAVE_LAST_COMMAND=""',
      '  _runweave_clear_command',
      '  _runweave_emit_cwd',
      '  if [[ -z "${_runweave_prompt_ready_emitted:-}" && -n "${TMUX:-}" && -n "${TMUX_PANE:-}" ]]; then',
      '    "${RUNWEAVE_RUNTIME_TMUX_BINARY:-tmux}" set-option -p -q -t "$TMUX_PANE" @runweave_prompt_ready 1 >/dev/null 2>&1 && _runweave_prompt_ready_emitted=1',
      '  fi',
      '  unset RUNWEAVE_IN_PROMPT_COMMAND',
      '}',
      "trap '_runweave_preexec' DEBUG",
    ].join("\n");
    const existingPromptCommand = env.PROMPT_COMMAND?.trim();
    return {
      ...env,
      RUNWEAVE_LAST_COMMAND: "",
      PROMPT_COMMAND: existingPromptCommand
        ? `${emitBashHooks};_runweave_precmd;${existingPromptCommand}`
        : `${emitBashHooks};_runweave_precmd`,
    };
  }

  return env;
}
