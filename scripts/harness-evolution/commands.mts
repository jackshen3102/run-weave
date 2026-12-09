import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
export async function command(
  cwd: string,
  bin: string,
  args: string[],
  options: { timeout?: number; accepted?: number[]; env?: NodeJS.ProcessEnv } = {},
) {
  try {
    return (
      await exec(bin, args, {
        cwd,
        encoding: "utf8",
        timeout: options.timeout ?? 90_000,
        maxBuffer: 32 * 1024 * 1024,
        env: { ...(options.env ?? process.env), GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
      })
    ).stdout;
  } catch (error) {
    const e = error as { code?: number | string; stdout?: string };
    if (typeof e.code === "number" && options.accepted?.includes(e.code)) return e.stdout ?? "";
    // git diffs, model output and CLI errors may contain local captures or credentials.
    throw new Error(`${bin} ${args[0] ?? ""} failed (${e.code ?? "no exit status"})`, { cause: error });
  }
}
export const git = async (repo: string, ...args: string[]) => (await command(repo, "git", args)).trimEnd();
export const fullSha = (v: unknown): v is string =>
  typeof v === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);
export async function isAncestor(repo: string, ancestor: string, head: string) {
  if (!fullSha(ancestor) || !fullSha(head)) throw new Error("Invalid Git revision");
  try {
    await git(repo, "merge-base", "--is-ancestor", ancestor, head);
    return true;
  } catch (e) {
    if (((e as Error).cause as { code?: number })?.code === 1) return false;
    throw e;
  }
}
export interface OpenPr {
  number: number;
  headRefName: string;
  url: string;
  isDraft: boolean;
}
export async function openPrs(repo: string): Promise<OpenPr[]> {
  const rows = JSON.parse(
    await command(repo, "gh", [
      "pr",
      "list",
      "--state",
      "open",
      "--label",
      "harness-auto",
      "--limit",
      "1000",
      "--json",
      "number,headRefName,url,isDraft",
    ]),
  );
  if (
    !Array.isArray(rows) ||
    rows.some((r) => typeof r.headRefName !== "string" || typeof r.url !== "string")
  )
    throw new Error("Invalid PR inventory");
  return rows;
}
