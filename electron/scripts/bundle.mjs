import { buildDevResources } from "../../scripts/dev-resources/build.mjs";
import { buildRunweaveLink } from "../../backend/scripts/build-runweave-link.mjs";
import { buildResourceSampler } from "../../backend/scripts/build-resource-sampler.mjs";
import { buildTmuxOutputWriter } from "../../backend/scripts/build-tmux-output-writer.mjs";
import { copyNativeLockRuntime } from "../../packages/runweave-cli/scripts/native-lock-runtime.mjs";
import { buildAgentAssets } from "../../scripts/agents/build.mjs";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { configurationLibrary } from "../../scripts/lib/configuration.mjs";
import { build } from "esbuild";
import path from "node:path";
import { finalizeActivitySqliteRuntime } from "./finalize-better-sqlite3-runtime.mjs";
import { buildCompanionAgent } from "./build-companion-agent.mjs";

import { publishComponentArtifact } from "../../scripts/release/component-artifact.mjs";

await buildAgentAssets();

const outputDir = process.env.RUNWEAVE_ELECTRON_BUNDLE_OUTDIR ?? "dist";

const shared = {
  bundle: true,
  platform: "node",
  external: ["electron", "fs-native-extensions"],
  sourcemap: true,
  target: "node20",
};

const desktopBuildDefines = {
  __RUNWEAVE_WHISTLE_PORTS__: JSON.stringify(process.env.RUNWEAVE_WHISTLE_PORTS ?? null),
  __RUNWEAVE_DESKTOP_CHANNEL__: JSON.stringify(
    process.env.RUNWEAVE_DESKTOP_CHANNEL === "beta" ? "beta" : "stable",
  ),
  __RUNWEAVE_DESKTOP_INSTANCE_ID__: JSON.stringify(
    process.env.RUNWEAVE_DESKTOP_INSTANCE_ID ?? null,
  ),
  __RUNWEAVE_DEV_SESSION_ID__: JSON.stringify(
    process.env.RUNWEAVE_DEV_SESSION_ID ?? null,
  ),
  __RUNWEAVE_DESKTOP_USER_DATA_DIR__: JSON.stringify(
    process.env.RUNWEAVE_DESKTOP_USER_DATA_DIR ?? null,
  ),
  __RUNWEAVE_DESKTOP_STATUS_PATH__: JSON.stringify(
    process.env.RUNWEAVE_DESKTOP_STATUS_PATH ?? null,
  ),
  __RUNWEAVE_DESKTOP_CDP_PORT__: JSON.stringify(
    process.env.RUNWEAVE_DESKTOP_CDP_PORT ?? null,
  ),
  __RUNWEAVE_TERMINAL_BROWSER_CDP_PORT__: JSON.stringify(
    process.env.RUNWEAVE_TERMINAL_BROWSER_CDP_PROXY_PORT ?? null,
  ),
  __RUNWEAVE_APP_SERVER_HOME__: JSON.stringify(
    process.env.RUNWEAVE_APP_SERVER_HOME ?? null,
  ),
};

// Map ESM `import.meta.url` to a CJS-safe equivalent so modules that read it
// (e.g. hook-installer resource resolution) work in the bundled CJS output.
// `define` values must be an identifier or JS literal, so point it at a
// constant injected via `banner` rather than an inline expression.
const importMetaUrlShim = {
  define: {
    "import.meta.url": "__IMPORT_META_URL__",
  },
  banner: {
    js: "const __IMPORT_META_URL__ = require('url').pathToFileURL(__filename).href;",
  },
};

await build({
  ...shared,
  ...importMetaUrlShim,
  define: {
    ...importMetaUrlShim.define,
    ...desktopBuildDefines,
  },
  entryPoints: [
    { in: "src/bootstrap.ts", out: "main" },
    { in: "src/desktop/responsiveness-worker.ts", out: "responsiveness-worker" },
  ],
  outdir: outputDir,
  format: "cjs",
  outExtension: { ".js": ".cjs" },
});

writeFileSync(path.join(outputDir, "configuration-compatibility.json"), JSON.stringify(configurationLibrary.CONFIGURATION_COMPATIBILITY));

await build({
  ...shared,
  entryPoints: ["src/preload.ts"],
  outdir: outputDir,
  platform: "browser",
  external: ["electron", "fs-native-extensions"],
  format: "cjs",
  outExtension: { ".js": ".cjs" },
});

await build({
  ...shared,
  entryPoints: ["src/configuration-setup-preload.ts"],
  outdir: outputDir,
  platform: "browser",
  external: ["electron"],
  format: "cjs",
  outExtension: { ".js": ".cjs" },
});

rmSync(`${outputDir}/backend`, { recursive: true, force: true });
rmSync(`${outputDir}/app-server`, { recursive: true, force: true });
rmSync(`${outputDir}/cli`, { recursive: true, force: true });

await build({
  ...shared,
  ...importMetaUrlShim,
  entryPoints: ["../backend/src/index.ts"],
  define: importMetaUrlShim.define,
  outdir: `${outputDir}/backend`,
  format: "cjs",
  external: ["node-pty", "better-sqlite3", "fs-native-extensions"],
  outExtension: { ".js": ".cjs" },
});

buildRunweaveLink(path.resolve(outputDir, "backend"));
buildResourceSampler(path.resolve(outputDir, "backend"));
buildTmuxOutputWriter(path.resolve(outputDir, "backend"));
await buildDevResources(path.resolve(outputDir, "backend"));

const activityWorkerEntry = path.resolve(
  outputDir,
  "backend",
  "activity-sqlite-worker.cjs",
);
const evolutionWorkerEntry = path.resolve(
  outputDir,
  "backend",
  "evolution-sqlite-worker.cjs",
);
await build({
  ...shared,
  entryPoints: ["../backend/src/activity/database/sqlite-worker.ts"],
  outfile: activityWorkerEntry,
  format: "cjs",
  external: ["better-sqlite3", "fs-native-extensions"],
});
await build({
  ...shared,
  entryPoints: ["../backend/src/evolution/storage/sqlite-worker.ts"],
  outfile: evolutionWorkerEntry,
  format: "cjs",
  external: ["better-sqlite3", "fs-native-extensions"],
});
const scheduledTasksWorkerEntry = path.resolve(
  outputDir,
  "backend",
  "scheduled-tasks-sqlite-worker.cjs",
);
await build({
  ...shared,
  entryPoints: ["../backend/src/scheduled-tasks/storage/sqlite-worker.ts"],
  outfile: scheduledTasksWorkerEntry,
  format: "cjs",
  external: ["better-sqlite3", "fs-native-extensions"],
});
await build({
  ...shared,
  ...importMetaUrlShim,
  entryPoints: ["../backend/src/quality-workflow/sqlite-worker.ts"],
  outfile: path.resolve(outputDir, "backend", "quality-workflow-sqlite-worker.cjs"),
  format: "cjs",
  external: ["better-sqlite3", "fs-native-extensions"],
});
await build({
  ...shared,
  ...importMetaUrlShim,
  entryPoints: ["../backend/src/session-search/worker.ts"],
  outfile: path.resolve(outputDir, "backend", "session-search-worker.cjs"),
  format: "cjs",
  external: ["better-sqlite3", "fs-native-extensions"],
});
await build({
  ...shared,
  ...importMetaUrlShim,
  entryPoints: ["../backend/src/experience/embedding-worker.ts"],
  outfile: path.resolve(
    outputDir,
    "backend",
    "experience-embedding-worker.cjs",
  ),
  format: "cjs",
  external: ["better-sqlite3", "fs-native-extensions"],
});
const ortWasmDistDir = path.resolve(
  "../backend/node_modules/onnxruntime-web/dist",
);
const ortWasmBundleDir = path.resolve(outputDir, "backend", "ort-wasm");
mkdirSync(ortWasmBundleDir, { recursive: true });
for (const wasmAsset of [
  "ort-wasm-simd-threaded.wasm",
  "ort-wasm-simd-threaded.mjs",
]) {
  cpSync(
    path.join(ortWasmDistDir, wasmAsset),
    path.join(ortWasmBundleDir, wasmAsset),
  );
}
finalizeActivitySqliteRuntime(
  activityWorkerEntry,
  evolutionWorkerEntry,
  scheduledTasksWorkerEntry,
);

await build({
  ...shared,
  ...importMetaUrlShim,
  entryPoints: ["../packages/runweave-cli/src/index.ts"],
  outdir: `${outputDir}/cli`,
  external: ["fs-native-extensions"],
  format: "cjs",
  outExtension: { ".js": ".cjs" },
});

copyNativeLockRuntime(path.join(outputDir, "cli"));

await buildCompanionAgent(outputDir);

console.log(
  "[bundle] electron main + preload + backend/cli + companion runtime built successfully",
);

copyNativeLockRuntime(outputDir);

for (const [component, packageDirectory, directory, entry] of [
  [
    "backend-electron",
    path.resolve("../backend"),
    path.join(outputDir, "backend"),
    "index.cjs",
  ],
  [
    "cli-electron",
    path.resolve("../packages/runweave-cli"),
    path.join(outputDir, "cli"),
    null,
  ],
  ["desktop-shell", path.resolve("."), outputDir, "main.cjs"],
]) {
  await publishComponentArtifact({
    component,
    packageDirectory,
    roots: [
      {
        name: component,
        directory,
        exclude:
          component === "desktop-shell" ? ["backend", "cli", "companion"] : [],
      },
      ...(component === "backend-electron" ? [
        { name: "node-pty", directory: path.resolve("../backend/node_modules/node-pty/lib") },
        { name: "node-pty-native", directory: path.resolve(`../backend/node_modules/node-pty/prebuilds/${process.platform}-${process.arch}`) },
      ] : []),
    ],
    descriptor: component === "backend-electron" ? {
      nodePty: readFileSync(path.resolve("../backend/node_modules/node-pty/package.json"), "utf8"),
    } : {},
    metadataFile: path.join(directory, "build-info.json"),
    entries: entry ? [path.join(directory, entry)] : [],
  });
}
