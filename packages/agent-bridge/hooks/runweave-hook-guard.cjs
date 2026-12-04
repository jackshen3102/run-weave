/* global module, process, require */
/* eslint-disable @typescript-eslint/no-require-imports */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { extractToolHook } = require("./runweave-hook-payload.cjs");

const SHELL_TOOL_NAMES = new Set([
  "bash",
  "shell",
  "run_command",
  "exec_command",
  "functions.exec_command",
  "execute_command",
  "terminal",
  "local_shell",
]);

const FILE_WRITE_TOOL_NAMES = new Set([
  "write",
  "write_file",
  "create_file",
  "createfile",
  "edit",
  "edit_file",
  "multiedit",
  "multi_edit",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "functions.apply_patch",
]);

const SKIP_TEXT_COMMANDS = new Set([
  "echo",
  "printf",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "cat",
  "head",
  "tail",
  "sed",
  "awk",
  "true",
  "false",
]);

const UNIT_TEST_FILE_RE =
  /(?:^|\/)(?:__tests__\/.+|[^/]+\.(?:test|spec)\.(?:[cm]?[jt]sx?))$/i;

function isAllowedTestPath(relPath) {
  return (
    relPath.startsWith("frontend/tests/") ||
    /^packages\/[^/]+\/Tests\/.+\.swift$/i.test(relPath)
  );
}

function normalizeForCompare(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isInsideTmpDir(dirPath) {
  const norm = normalizeForCompare(dirPath);
  const candidates = [os.tmpdir(), "/tmp", "/private/tmp"];
  for (const tmp of candidates) {
    const tNorm = normalizeForCompare(tmp);
    if (norm === tNorm || norm.startsWith(`${tNorm}${path.sep}`)) return true;
  }
  return false;
}

function findGitCheckoutRoot(startDir) {
  if (!startDir || typeof startDir !== "string") return null;
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 32; depth += 1) {
    const dotGit = path.join(current, ".git");
    try {
      const stat = fs.lstatSync(dotGit);
      if (stat.isDirectory() || stat.isFile()) return normalizeForCompare(current);
    } catch {
      // keep walking up
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function findGitParentRoot(startDir) {
  if (!startDir || typeof startDir !== "string") return null;
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 32; depth += 1) {
    const dotGit = path.join(current, ".git");
    try {
      const stat = fs.lstatSync(dotGit);
      if (stat.isDirectory()) return normalizeForCompare(current);
      if (stat.isFile()) {
        const text = fs.readFileSync(dotGit, "utf8");
        const m = text.match(/^\s*gitdir:\s*(.+?)\s*$/m);
        if (m) {
          const gitDirAbs = path.resolve(current, m[1]);
          const wtMatch = gitDirAbs.match(/^(.*)[/\\]\.git[/\\]worktrees[/\\][^/\\]+$/);
          if (wtMatch) return normalizeForCompare(wtMatch[1]);
        }
        return normalizeForCompare(current);
      }
    } catch {
      // keep walking up
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function isRunweaveRepoRoot(repoRoot) {
  if (!repoRoot) return false;
  return (
    fs.existsSync(path.join(repoRoot, "AGENTS.md")) &&
    fs.existsSync(path.join(repoRoot, "scripts", "update", "index.mjs")) &&
    fs.existsSync(path.join(repoRoot, "packages", "shared"))
  );
}

function splitShellSegments(commandLine) {
  const segments = [];
  let current = "";
  let quote = null;
  let escaped = false;
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(commandLine[i - 1]))) {
      while (i < commandLine.length && commandLine[i] !== "\n") i += 1;
      segments.push(current);
      current = "";
      continue;
    }
    if (ch === "\n" || ch === ";") {
      segments.push(current);
      current = "";
      continue;
    }
    if (
      (ch === "&" && commandLine[i + 1] === "&") ||
      (ch === "|" && commandLine[i + 1] === "|")
    ) {
      segments.push(current);
      current = "";
      i += 1;
      continue;
    }
    if (ch === "|") {
      segments.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current);
  return segments.map((s) => s.trim()).filter(Boolean);
}

function tokenizeSegment(segment) {
  const tokens = [];
  let current = "";
  let quote = null;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function stripLeadingCommandWrappers(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    if (tok === "env") {
      idx += 1;
      while (idx < tokens.length) {
        if (tokens[idx] === "-u" || tokens[idx] === "--unset") {
          idx += 2;
        } else if (
          tokens[idx].startsWith("-") ||
          /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])
        ) {
          idx += 1;
        } else {
          break;
        }
      }
      continue;
    }
    if (tok === "command" || tok === "exec" || tok === "sudo" || tok === "time") {
      idx += 1;
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

function checkGitWorktreeAdd(tokens, cwd) {
  if (path.basename(tokens[0] || "") !== "git") return null;
  let gitC = null;
  let i = 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === "-C" && tokens[i + 1]) {
      gitC = tokens[i + 1];
      i += 2;
      continue;
    }
    if (t.startsWith("-C") && t.length > 2) {
      gitC = t.slice(2);
      i += 1;
      continue;
    }
    if (
      ["-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(t) &&
      tokens[i + 1]
    ) {
      i += 2;
      continue;
    }
    if (t.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }
  if (tokens[i] !== "worktree" || tokens[i + 1] !== "add") return null;

  let j = i + 2;
  let targetPath = null;
  while (j < tokens.length) {
    const t = tokens[j];
    if (t === "--") {
      targetPath = tokens[j + 1] ?? null;
      break;
    }
    if (["-b", "-B", "--reason", "--orphan"].includes(t) && tokens[j + 1]) {
      j += 2;
      continue;
    }
    if (t.startsWith("-")) {
      j += 1;
      continue;
    }
    targetPath = t;
    break;
  }
  if (!targetPath) return null;

  const repoBase = gitC ? path.resolve(cwd, gitC) : path.resolve(cwd);
  const parentRoot = findGitParentRoot(repoBase);
  if (!parentRoot || isInsideTmpDir(parentRoot)) return null;

  const targetAbs = path.resolve(repoBase, targetPath);
  const allowedBase = path.join(parentRoot, ".worktree");
  const rel = path.relative(allowedBase, targetAbs);
  const parts = rel.split(path.sep).filter(Boolean);
  const isValid =
    rel !== "" &&
    !rel.startsWith("..") &&
    !path.isAbsolute(rel) &&
    !parts.includes(".worktree");

  if (isValid) return null;
  return {
    decision: "deny",
    rule: "worktree_path_boundary",
    reason: `Runweave 硬门禁拦截 [worktree_path_boundary]：新建 Git Worktree 必须位于父项目 ${allowedBase}/<slug>（禁止建在仓库外或嵌套在子 worktree 内；检测到目标路径 ${targetPath}）。正确命令：git worktree add "${allowedBase}/<slug>" -b <branch>`,
  };
}

function checkPlaywrightOpenInRunweave(tokens, env) {
  if (!env || !env.RUNWEAVE_TERMINAL_SESSION_ID) return null;
  const cmd0 = path.basename(tokens[0] || "");
  let rest = null;
  if (cmd0 === "playwright-cli") {
    rest = tokens.slice(1);
  } else if (cmd0 === "playwright" && tokens[1] === "cli") {
    rest = tokens.slice(2);
  } else if (
    (cmd0 === "pnpm" && tokens[1] === "exec" && tokens[2] === "playwright" && tokens[3] === "cli")
  ) {
    rest = tokens.slice(4);
  } else if (
    (cmd0 === "pnpm" && tokens[1] === "exec" && tokens[2] === "playwright-cli") ||
    (cmd0 === "npx" && tokens[1] === "playwright-cli")
  ) {
    rest = tokens.slice(3);
  } else if (cmd0 === "npx" && tokens[1] === "playwright" && tokens[2] === "cli") {
    rest = tokens.slice(3);
  }
  if (!rest) return null;

  let subcommand = null;
  for (let i = 0; i < rest.length; i += 1) {
    const t = rest[i];
    if (["-s", "--session", "--config", "--browser"].includes(t)) {
      i += 1;
      continue;
    }
    if (t.startsWith("-")) continue;
    subcommand = t;
    break;
  }
  if (subcommand !== "open") return null;
  return {
    decision: "deny",
    rule: "no_playwright_open_in_runweave",
    reason:
      'Runweave 硬门禁拦截 [no_playwright_open_in_runweave]：在 Runweave 托管终端中禁止运行 playwright-cli open（会覆盖用户当前页面）。请先解析 Profile 并附着已有桌面浏览器：RW_RES="$(${RUNWEAVE_CLI_BIN:-rw} browser profile resolve --json)" && pnpm exec playwright cli -s="runweave-..." attach --cdp="<cdpEndpoint>"',
  };
}

function hasIsolatedTestHomeArg(tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.startsWith("--home=") || t.startsWith("--app-server-home=")) {
      const val = t.slice(t.indexOf("=") + 1);
      if (/app-server-test|\/tmp\/|\/var\/folders\//i.test(val)) return true;
    }
    if ((t === "--home" || t === "--app-server-home") && tokens[i + 1]) {
      if (/app-server-test|\/tmp\/|\/var\/folders\//i.test(tokens[i + 1])) return true;
    }
  }
  return false;
}

function checkForbiddenLocalUpdateCommands(tokens, cwd) {
  const repoRoot = findGitParentRoot(cwd);
  if (!isRunweaveRepoRoot(repoRoot)) return null;
  const cmd0 = path.basename(tokens[0] || "");
  let blocked = null;

  if (cmd0 === "pnpm" || cmd0 === "npm") {
    const arg1 = tokens[1] === "run" ? tokens[2] : tokens[1];
    if (
      arg1 === "publish:electron:local-updates" ||
      arg1 === "serve:electron:local-updates" ||
      arg1 === "electron:local-update"
    ) {
      blocked = `${cmd0} ${arg1}`;
    } else if (arg1 === "app-server:install" && !hasIsolatedTestHomeArg(tokens)) {
      blocked = `${cmd0} ${arg1}`;
    }
  } else if (cmd0 === "rw" && tokens[1] === "app-server" && tokens[2] === "install") {
    if (!hasIsolatedTestHomeArg(tokens)) {
      blocked = "rw app-server install";
    }
  }

  if (!blocked) return null;
  return {
    decision: "deny",
    rule: "no_forbidden_local_update_commands",
    reason: `Runweave 硬门禁拦截 [no_forbidden_local_update_commands]：禁止直接运行底层本地更新命令 "${blocked}"。请使用统一更新器：env -u RUNWEAVE_DEV_SESSION_ID -u RUNWEAVE_DESKTOP_INSTANCE_ID RUNWEAVE_UPDATE_TARGET=stable pnpm runweave:update --verify-desktop --instance stable --config-dir "$HOME/.runweave"`,
  };
}

function extractShellCommandText(toolInput) {
  if (typeof toolInput === "string") return toolInput;
  if (!toolInput || typeof toolInput !== "object") return null;
  for (const key of ["command", "CommandLine", "cmd", "script", "input"]) {
    if (typeof toolInput[key] === "string" && toolInput[key].trim()) {
      return toolInput[key];
    }
  }
  return null;
}

function extractWrittenPaths(toolName, toolInput) {
  const paths = [];
  if (typeof toolInput === "string") {
    if (toolName.includes("apply_patch")) {
      for (const m of toolInput.matchAll(/^\*\*\*\s+(?:Add|Update)\s+File:\s+(.+?)\s*$/gm)) {
        paths.push(m[1].trim());
      }
    }
    return paths;
  }
  if (!toolInput || typeof toolInput !== "object") return paths;
  for (const key of ["Path", "path", "file_path", "filePath", "target_file", "TargetFile"]) {
    if (typeof toolInput[key] === "string" && toolInput[key].trim()) {
      paths.push(toolInput[key].trim());
    }
  }
  if (typeof toolInput.patch === "string" || typeof toolInput.input === "string") {
    const patchText = toolInput.patch || toolInput.input;
    for (const m of patchText.matchAll(/^\*\*\*\s+(?:Add|Update)\s+File:\s+(.+?)\s*$/gm)) {
      paths.push(m[1].trim());
    }
  }
  return paths;
}

function checkUnitTestFileWrite(toolName, toolInput, cwd) {
  const candidatePaths = extractWrittenPaths(toolName, toolInput);
  if (candidatePaths.length === 0) return null;
  for (const rawPath of candidatePaths) {
    const absPath = normalizeForCompare(path.resolve(cwd, rawPath));
    const checkoutRoot =
      findGitCheckoutRoot(path.dirname(absPath)) || findGitCheckoutRoot(cwd);
    if (!isRunweaveRepoRoot(checkoutRoot)) continue;
    const relPath = path.relative(checkoutRoot, absPath).replace(/\\/g, "/");
    if (relPath.startsWith("..")) continue;
    if (!isAllowedTestPath(relPath) && UNIT_TEST_FILE_RE.test(relPath)) {
      return {
        decision: "deny",
        rule: "no_unit_test_file_write",
        reason: `Runweave 硬门禁拦截 [no_unit_test_file_write]：本仓库禁止新增单元测试文件 "${relPath}"（见 AGENTS.md）。请改用 docs/testing/**/*.testplan.yaml（运行 pnpm testplan:validate <path>）、scripts/verify/ 或 rw eval 做真实行为验证。`,
      };
    }
  }
  return null;
}

function evaluatePreToolGuard(payload, options = {}) {
  const toolHook = extractToolHook(payload);
  const rawName = String(toolHook?.toolName || "").trim().toLowerCase();
  if (!rawName) return null;

  const cwd =
    (typeof payload?.cwd === "string" && payload.cwd.trim() ? payload.cwd.trim() : null) ||
    (typeof options.cwd === "string" && options.cwd.trim() ? options.cwd.trim() : null) ||
    process.cwd();
  const env = options.env || process.env;

  if (FILE_WRITE_TOOL_NAMES.has(rawName)) {
    const hit = checkUnitTestFileWrite(rawName, toolHook.toolInput, cwd);
    if (hit) return hit;
  }

  if (SHELL_TOOL_NAMES.has(rawName)) {
    const commandText = extractShellCommandText(toolHook.toolInput);
    if (!commandText) return null;
    for (const segment of splitShellSegments(commandText)) {
      const tokens = stripLeadingCommandWrappers(tokenizeSegment(segment));
      if (tokens.length === 0) continue;
      if (SKIP_TEXT_COMMANDS.has(path.basename(tokens[0]))) continue;
      const worktreeHit = checkGitWorktreeAdd(tokens, cwd);
      if (worktreeHit) return worktreeHit;
      const playwrightHit = checkPlaywrightOpenInRunweave(tokens, env);
      if (playwrightHit) return playwrightHit;
      const updateHit = checkForbiddenLocalUpdateCommands(tokens, cwd);
      if (updateHit) return updateHit;
    }
  }

  return null;
}

module.exports = {
  evaluatePreToolGuard,
};
