import { deepEqual, equal, ok } from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentModelCatalogService } from "../../../backend/src/agent-model-catalog/service.ts";
import { AgentModelCatalogStore } from "../../../backend/src/agent-model-catalog/store.ts";
import { agyProvider } from "../../../backend/src/agent-providers/providers/agy/index.ts";
import { AgentProviderRegistry } from "../../../backend/src/agent-providers/registry.ts";
import { flushAndCloseLogger, initializeLogger } from "../../../backend/src/logging/logger.ts";
import { resolveStoragePaths } from "../../../backend/src/utils/path.ts";
import {
  configurationArguments,
  emptyConfiguration,
  initializeConfiguration,
  withConfigurationArguments,
} from "../../../packages/config-node/src/index.ts";

const fingerprint = "qw-ev:2ceb852966d15ba2";
const configRoot = await mkdtemp(join(tmpdir(), "catalog-repro-"));
const env = { AGY_BIN: process.execPath, AGY_CONFIG_DIR: configRoot, HOME: configRoot };
const registry = new AgentProviderRegistry([agyProvider], env);
const store = new AgentModelCatalogStore(join(configRoot, "catalog.json"));
const service = new AgentModelCatalogService(store, env, registry);
const runner = registry.createProbeContext().probeRunner;
const run = runner.run.bind(runner);
const calls: string[] = [];
const responses = ["timeout", "success", "timeout", "timeout", "failed"];

// Substitute only the CLI. Keep real child timeout, cleanup, parsing and catalog fallback.
runner.run = (binary, args, _env, options) => {
  equal(binary, process.execPath);
  const command = args.join(" ");
  calls.push(command);
  const opts = { ...options, cwd: configRoot };
  if (command === "--version") return run(binary, args, {}, opts);
  equal(command, "models");
  if (calls.length === 3) ok(opts.timeoutMs && opts.timeoutMs <= 5_000);
  const response = responses.shift();
  ok(response);
  if (response === "timeout") {
    return run(binary, ["-e", "setInterval(() => {}, 1000)"], {}, { ...opts, timeoutMs: 100 });
  }
  const script = response === "failed" ? "process.exit(1)" : 'console.log("fixture-low Fixture Low")';
  return run(binary, ["-e", script], {}, opts);
};

try {
  const context = { kind: "dev" as const, instanceId: "catalog-repro", configRoot };
  await writeFile(join(configRoot, "settings.yaml"), JSON.stringify(emptyConfiguration(context)), { mode: 0o600 });
  initializeConfiguration(context);
  await store.initialize();
  // Never open a log transport outside the isolated configuration.
  const logDir = join(configRoot, "data", "backend", "logs", "backend");
  withConfigurationArguments(configurationArguments(context), () => {
    equal(resolveStoragePaths().backendLogDir, logDir);
    initializeLogger();
  });
  const first = await service.getProviderCatalogCachedFirst("agy");
  const failed = first.errorCode === "catalog_unavailable";
  if (failed) {
    deepEqual(calls, ["--version", "models"]);
    equal(first.availability, "unavailable");
    equal(first.source, "none");
    equal(store.getCatalog("agy"), null);
  } else {
    deepEqual(calls, ["--version", "models", "models"]);
    equal(first.errorCode, null);
    equal(first.source, "fresh");
    equal(first.availability, "available");
    equal(first.models[0]?.id, "fixture-low");
    deepEqual(store.getCatalog("agy")?.models, first.models);

    // A persistent timeout gets one retry. A nonzero exit gets none.
    for (const expected of [["--version", "models", "models"], ["--version", "models"]]) {
      calls.length = 0;
      const fallback = await service.getProviderCatalogCachedFirst("agy", { forceProbe: true });
      deepEqual(calls, expected);
      equal(fallback.source, "cache");
      equal(fallback.errorCode, "catalog_unavailable");
      deepEqual(fallback.models, first.models);
    }
  }
  await flushAndCloseLogger();
  const failures: string[] = [];
  for (const file of (await readdir(logDir)).filter(name => name.endsWith(".jsonl")).sort()) {
    for (const line of (await readFile(join(logDir, file), "utf8")).split("\n").filter(Boolean)) {
      const record = JSON.parse(line);
      if (record.event !== "agent.model-catalog.probe-failed") continue;
      equal(record.level, "warn");
      equal(record.provider, "agy");
      failures.push(record.failure.code);
    }
  }
  deepEqual(failures, failed ? ["probe_timeout"] : ["probe_timeout", "probe_failed"]);
  if (failed) {
    console.log(`REPRO_FAILED:${fingerprint}:AGENT_MODEL_CATALOG_PROBE_FAILED`);
    process.exitCode = 42;
  } else {
    console.log(`REPRO_PASSED:${fingerprint}`);
  }
} finally {
  await service.dispose();
  await registry.dispose();
  await store.dispose();
  await rm(configRoot, { recursive: true, force: true });
}
