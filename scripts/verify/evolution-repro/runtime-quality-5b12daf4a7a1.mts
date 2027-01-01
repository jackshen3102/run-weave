import { deepEqual, equal, ok } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExperienceLearningRuntime } from "../../../backend/src/experience/learning-runtime.ts";
import { isExperienceProviderAutoMode } from "../../../backend/src/experience/provider-binding.ts";
import { ExperienceService } from "../../../backend/src/experience/service.ts";
import {
  emptyConfiguration, initializeConfiguration, setConfigurationValue, settingText,
} from "../../../packages/config-node/src/index.ts";

const fingerprint = "qw-ev:5b12daf4a7a15cd3";
const home = await mkdtemp(join(tmpdir(), "learning-auth-"));
const context = { kind: "dev" as const, instanceId: "learning-auth", configRoot: home };
const storage = { home, namespace: context.instanceId };
const service = new ExperienceService(storage);
const repositoryId = "fixture";
service.scope = async () => ({ ...storage, repositoryId, root: home, directory: join(home, "records") });
const incidents: string[] = [];
const runtime = new ExperienceLearningRuntime(storage, service, null, true, "dev", error => {
  ok(error instanceof Error);
  incidents.push(error.message);
});
const { queue } = runtime;
const agy = join(home, "agy");
const codex = join(home, "codex");
const login = `echo 'Authentication required. Please visit the URL to log in:
https://example.invalid/login
Waiting for authentication (timeout 60s)...
error: authentication failed or timed out' >&2
exit 1`;
const version = '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0.0; exit 0; fi\n';

async function attempt(script: string) {
  await writeFile(agy, version + script, { mode: 0o700 });
  await runtime.retry(home, "job");
  await runtime["running"];
  const [job] = queue.list(repositoryId);
  ok(job);
  return job;
}

try {
  const config = emptyConfiguration(context);
  setConfigurationValue(config, "agents.agy.binary", agy);
  setConfigurationValue(config, "agents.codex.binary", codex);
  setConfigurationValue(config, "knowledge.experience.provider", "agy");
  const settings = join(home, "settings.yaml");
  await writeFile(settings, JSON.stringify(config), { mode: 0o600 });
  const configuration = initializeConfiguration(context);
  equal(settingText("agents.agy.binary"), agy);
  equal(settingText("agents.codex.binary"), codex);
  equal(isExperienceProviderAutoMode(), false);
  await writeFile(codex, version + `case "$(cat)" in
  *'"candidate":{'*) echo '{"reason":"no reusable finding","candidate":null}' ;;
  *'"coverage":{'*) echo '{"coverage":"complete","observations":"checked","limitations":"","evidenceIds":[]}' ;;
  *) echo '{"evidenceIds":["request","result:part:1"],"reason":"paired facts"}' ;;
esac > last-message.json`, { mode: 0o700 });

  // Resume a segmented turn from a persisted source without consulting activity history.
  const createdAt = "2026-01-01T00:00:00.000Z";
  queue.enqueue({
    jobId: "job", repositoryId, cwd: home, threadId: "thread", createdAt,
    source: { terminalSessionId: "session", threadId: "thread", panelId: null, completedAt: createdAt, channel: "dev" },
  });
  const claim = queue.claim();
  ok(claim);
  const tool = { toolName: "shell", toolUseId: "call" };
  queue.saveCheckpoint(claim, "source-v1", [
    { ...tool, id: "request", kind: "agent.tool.requested", text: "build" },
    { ...tool, id: "result", kind: "agent.tool.completed", text: "failed\n".repeat(6000) },
  ]);
  queue.update(claim, { status: "failed" });

  const ordinary = await attempt("echo 'build failed' >&2; exit 1");
  equal(ordinary.reason, "provider_exit_nonzero");
  deepEqual(incidents.splice(0), ["provider_exit_nonzero"]);

  const pinned = await attempt(login);
  equal(pinned.status, "failed");
  const receipt = pinned.failureReceipts?.at(-1);
  equal(receipt?.provider, "agy");
  equal(receipt?.phase, "segment");
  equal(receipt?.callAttempt, 1);
  const pinnedErrors = incidents.splice(0);

  // Agy can also demand login on the one schema-repair call in auto mode.
  config.revision++;
  setConfigurationValue(config, "knowledge.experience.provider", "auto");
  await writeFile(settings, JSON.stringify(config));
  configuration.register("knowledge", () => {});
  await configuration.reload();
  equal(isExperienceProviderAutoMode(), true);
  const resumed = await attempt(`if [ ! -f first ]; then touch first; echo '{}'; exit 0; fi
${login}`);
  if (pinnedErrors.length) {
    deepEqual(pinnedErrors, ["provider_exit_nonzero"]);
    equal(pinned.reason, "provider_exit_nonzero");
    ok(receipt?.outputExcerpt.includes("Authentication required"));
    equal(resumed.status, "failed");
    deepEqual(incidents, ["provider_exit_nonzero"]);
    console.log(`REPRO_FAILED:${fingerprint}:EXPERIENCE_LEARNING_FAILED`);
    process.exitCode = 42;
  } else {
    equal(pinned.reason, "provider_agy_auth_required");
    equal(receipt?.code, pinned.reason);
    equal(receipt?.outputExcerpt, "");
    deepEqual(incidents, []);
    equal(resumed.status, "queued");
    equal(resumed.reason, "experience_partial:summary:3/3");
    equal(resumed.failureReceipts?.at(-1)?.callAttempt, 2);

    // The next batch hits login on the first call. Only the remaining segment,
    // evidence selection and extraction should run before reaching a final result.
    await writeFile(agy, version + login);
    await runtime["work"]();
    const [finished] = queue.list(repositoryId);
    equal(finished?.status, "skipped");
    equal(finished.reason, "no reusable finding");
    deepEqual(finished.failureReceipts?.slice(-3).map(r => r.phase), ["segment", "segment", "extraction"]);
    ok(!JSON.stringify(finished.failureReceipts).includes("example.invalid"));
    deepEqual(incidents, []);
    console.log(`REPRO_PASSED:${fingerprint}`);
  }
} finally {
  await runtime.dispose();
  await rm(home, { recursive: true, force: true });
}
