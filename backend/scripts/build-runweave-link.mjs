import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(here), "../..");
export function buildRunweaveLink(
  directory = path.join(root, "backend/.native-artifacts"),
) {
  if (process.platform !== "darwin") return;
  const output = path.join(directory, "runweave-link");
  mkdirSync(directory, { recursive: true });
  execFileSync(
    "go",
    [
      "build",
      "-mod=readonly",
      "-trimpath",
      "-o",
      output,
      "./cmd/runweave-link",
    ],
    {
      cwd: path.join(root, "go/link"),
      stdio: "inherit",
      env: {
        ...process.env,
        GOOS: "darwin",
        GOARCH: "arm64",
        CGO_ENABLED: "0",
      },
    },
  );
  execFileSync("/usr/bin/codesign", [
    "--force",
    "--sign",
    process.env.RUNWEAVE_CODESIGN_IDENTITY?.trim() || "-",
    output,
  ]);
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", output]);
}
if (process.argv[1] && path.resolve(process.argv[1]) === here)
  buildRunweaveLink();
