import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export function mergeAgyHooksJson(existing, command) {
  const hookCommand = `${command} --source agy`;
  return {
    ...existing,
    runweave: {
      enabled: true,
      SessionStart: [{ type: "command", command: hookCommand, timeout: 10 }],
      PreInvocation: [{ type: "command", command: hookCommand, timeout: 10 }],
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCommand, timeout: 10 }] }],
      PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCommand, timeout: 10 }] }],
      Stop: [{ type: "command", command: hookCommand, timeout: 30 }],
    },
  };
}

export async function installPackagedAgyHooks(configDir, command) {
  const target = path.join(configDir, "hooks.json");
  let current;
  try {
    if (!(await lstat(target)).isFile()) return "unsupported configuration";
    current = await readFile(target, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  let existing = {};
  if (current !== undefined) {
    try { existing = JSON.parse(current); }
    catch { return "invalid configuration"; }
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) return "invalid configuration";
    // Desktop or a previous installation may own this block, including its enabled setting.
    if (Object.hasOwn(existing, "runweave")) return "already configured";
  }

  await mkdir(configDir, { recursive: true });
  const staged = `${target}.${randomUUID()}.tmp`;
  await writeFile(staged, `${JSON.stringify(mergeAgyHooksJson(existing, command), null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    if (current === undefined) {
      try { await link(staged, target); }
      catch (error) {
        if (error.code === "EEXIST") return "configuration changed during sync";
        throw error;
      }
    } else {
      try { await writeFile(`${target}.runweave-hook-backup`, current, { mode: 0o600, flag: "wx" }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
      if (await readFile(target, "utf8").catch((error) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      }) !== current) return "configuration changed during sync";
      await rename(staged, target);
    }
  } finally {
    await rm(staged, { force: true });
  }
  return "installed";
}
