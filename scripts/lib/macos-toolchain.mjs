import { spawnSync } from "node:child_process";

// Keep the entire build on one SDK, including Swift, clang and DMG packaging.
// Respect explicit toolchain choices and never retry failed compilations.
export function configureMacOSBuild() {
  if (process.platform !== "darwin" || process.env.DEVELOPER_DIR) return;
  const hasSDK = (env) =>
    spawnSync("/usr/bin/xcrun", ["--sdk", "macosx", "--show-sdk-path"], {
      env,
      stdio: "ignore",
    }).status === 0;
  if (hasSDK(process.env)) return;

  const tools = "/Library/Developer/CommandLineTools";
  if (!hasSDK({ ...process.env, DEVELOPER_DIR: tools })) return;
  console.warn("[build] Default macOS SDK unavailable, using Command Line Tools");
  process.env.DEVELOPER_DIR = tools;
}
