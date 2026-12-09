import path from "node:path";
import { constants } from "node:fs";
import { cp, lstat, mkdtemp, mkdir, rename, rm } from "node:fs/promises";
import { command } from "./commands.mts";

// pnpm links between workspace packages are relative. Preserve those links in the
// candidate, otherwise typecheck/dev:session can silently import primary-checkout code.
export async function prepareDependencies(repo: string, work: string) {
  const packages = (await command(repo, "git", ["ls-files", "-z", "package.json", "*/package.json"]))
    .split("\0")
    .filter(Boolean);
  for (const file of packages) {
    const rel = path.join(path.dirname(file), "node_modules"),
      source = path.join(repo, rel),
      dest = path.join(work, rel);
    const info = await lstat(source).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (!info?.isDirectory()) continue;
    try {
      const stat = await lstat(dest);
      if (!stat.isDirectory()) throw new Error("Invalid candidate dependencies");
      continue;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    await mkdir(path.dirname(dest), { recursive: true });
    const temporary = await mkdtemp(path.join(path.dirname(dest), ".evolution-deps-"));
    try {
      const copy = path.join(temporary, "node_modules");
      if (process.platform === "darwin") {
        try {
          await command(temporary, "cp", ["-cR", source, copy], { timeout: 300_000 });
        } catch {
          await cp(source, copy, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
        }
      } else {
        await cp(source, copy, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
      }
      await rename(copy, dest);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
  // Dev Sessions started inside candidate worktrees require a built CLI bundle for bound-cli installation.
  const cliDistRel = path.join("packages", "runweave-cli", "dist");
  const cliDistSource = path.join(repo, cliDistRel);
  const cliDistDest = path.join(work, cliDistRel);
  const cliDistInfo = await lstat(cliDistSource).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (cliDistInfo?.isDirectory()) {
    const destExists = await lstat(cliDistDest)
      .then(() => true)
      .catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return false;
        throw err;
      });
    if (!destExists) {
      await mkdir(path.dirname(cliDistDest), { recursive: true });
      const temporary = await mkdtemp(path.join(path.dirname(cliDistDest), ".evolution-cli-dist-"));
      try {
        const copy = path.join(temporary, "dist");
        await cp(cliDistSource, copy, { recursive: true, verbatimSymlinks: true });
        await rename(copy, cliDistDest);
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    }
  }
}
