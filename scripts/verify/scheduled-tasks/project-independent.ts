import type { ScheduledTask, ScheduledRun } from "@runweave/shared/scheduled-tasks";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, rename, symlink } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import type { ScheduledTaskCapabilities, CreateScheduledTaskRequest } from "@runweave/shared/scheduled-tasks";
import { ScheduledTaskService } from "../../../backend/src/scheduled-tasks/service";
import { ScheduledTaskRuntime } from "../../../backend/src/scheduled-tasks/runtime";
import { ScheduledTaskStore } from "../../../backend/src/scheduled-tasks/storage/store";
import { createCorsMiddleware } from "../../../backend/src/server/cors";
import { createScheduledTasksRouter } from "../../../backend/src/routes/scheduled-tasks";
import { validateExecutionContext } from "../../../backend/src/scheduled-tasks/execution-context";
import type { TerminalSessionManager } from "../../../backend/src/terminal/manager/manager";
import { codexScheduledEnvironment } from "../../../backend/src/scheduled-tasks/providers/codex";
import { finalizeHeadlessScheduledResult } from "../../../backend/src/scheduled-tasks/providers/headless-adapter";

const requireBackend = createRequire(new URL("../../../backend/package.json", import.meta.url));

/** Actual router, service, worker, SQLite and scheduler; controlled provider only for deterministic boundaries. */
export async function verifyProjectIndependent(store: ScheduledTaskStore): Promise<void> {
  const manager = { getProject: () => { throw new Error("ordinary task queried a project"); } } as unknown as TerminalSessionManager;
  const capabilities: ScheduledTaskCapabilities = { taskContextVersion: 2, enabled: true,
    providers: [
      { provider: "codex", available: true, continuation: true },
      { provider: "agy", available: true, continuation: true },
    ],
    limits: { maxConcurrentRuns: 2, timeoutMs: 10000, maxOutputBytes: 10000 } };
  const service = new ScheduledTaskService(store, manager, capabilities);
  const express = requireBackend("express") as typeof import("express");
  const app = express();
  app.use(createCorsMiddleware(["runweave://app"]));
  app.use(express.json());
  app.use("/api/scheduled-tasks", createScheduledTasksRouter(service));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/scheduled-tasks`;
  const draft: CreateScheduledTaskRequest = { name: "project independent integration", provider: "codex", prompt: "write marker",
    schedule: { kind: "daily", timezone: "UTC", localTime: "09:00" }, misfirePolicy: { mode: "skip" }, enabled: false };
  const request = (route: string, body: unknown, key = crypto.randomUUID(), version = "2", method = "POST") => fetch(base + route, {
    method, headers: { "Content-Type": "application/json", "X-Runweave-Task-Context-Version": version, "Idempotency-Key": key }, body: JSON.stringify(body),
  });
  let invocations = 0;
  const runtime = new ScheduledTaskRuntime(store, manager, new Map([["codex", { provider: "codex", run: async (input) => {
    invocations += 1;
    assert.equal(input.projectId, undefined);
    assert.equal(path.basename(input.workingDirectory), input.runId);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(input.workingDirectory, "marker"), input.runId);
    return { provider: "codex", threadId: `fixture-${input.runId}`, summary: "verified", outcome: "succeeded", reason: "" };
  } }]]), true, capabilities.limits);
  try {
    const preflight = await fetch(base + "/capabilities", { method: "OPTIONS", headers: { Origin: "runweave://app", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization,x-runweave-task-context-version" } });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get("Access-Control-Allow-Headers")!, /X-Runweave-Task-Context-Version/);
    const validation = await request("/validate-create", draft);
    assert.equal(validation.status, 200);
    assert.equal("project" in await validation.json(), false);
    assert.equal((await store.listTasks()).length, 0);
    for (const invalid of [{ projectId: "old-project" }, { cwd: "/tmp" }, { executionContext: { kind: "task-workspace", cwd: "/tmp" } }]) {
      assert.equal((await request("", { ...draft, ...invalid })).status, 400);
    }
    const created = await request("", draft, "create-once");
    assert.equal(created.status, 201);
    const task = await created.json();
    assert.equal("projectId" in task, false);
    assert.equal((await (await request("", draft, "create-once")).json()).id, task.id);
    assert.equal((await request(`/${task.id}`, { enabled: true, expectedRevision: task.revision }, "old-client", "1", "PATCH")).status, 409);
    assert.equal((await store.getTask(task.id))!.enabled, false);
    assert.equal((await fetch(base + "?projectId=old")).status, 400);
    // Legacy executionPolicy strings are accepted and normalized to full-access; interval schedules validate and preview.
    const legacyPolicy = "sandbox";
    const legacyCreated = await request("", { ...draft, name: "legacy policy compat", executionPolicy: legacyPolicy, schedule: { kind: "interval", timezone: "Asia/Shanghai", everyMinutes: 120 } }, "create-interval-compat");
    assert.equal(legacyCreated.status, 201);
    const intervalTask = await legacyCreated.json();
    assert.equal(intervalTask.executionPolicy, "full-access");
    assert.equal(intervalTask.schedule.kind, "interval");
    const intervalPreview = await request("/preview", { schedule: { kind: "interval", timezone: "UTC", everyMinutes: 120 } });
    assert.equal(intervalPreview.status, 200);
    assert.equal((await intervalPreview.json()).occurrences.length, 3);
    assert.equal((await request("/preview", { schedule: { kind: "interval", timezone: "UTC", everyMinutes: 10 } })).status, 400);
    // AGY scheduled tasks must explicitly specify a fixed model (no default/null allowed).
    const agyMissingModel = await request("/validate-create", { ...draft, provider: "agy" });
    assert.equal(agyMissingModel.status, 400);
    assert.equal((await agyMissingModel.json()).code, "model_required");
    const agyCreatedRes = await request("", { ...draft, name: "agy fixed model", provider: "agy", model: "gemini-4-neon-high" }, "create-agy-fixed");
    assert.equal(agyCreatedRes.status, 201);
    const agyCreated = await agyCreatedRes.json();
    assert.equal(agyCreated.model, "gemini-4-neon-high");
    const agyClearModel = await request(`/${agyCreated.id}`, { model: null, expectedRevision: agyCreated.revision }, "clear-agy-model", "2", "PATCH");
    assert.equal(agyClearModel.status, 400);
    assert.equal((await agyClearModel.json()).code, "model_required");
    const agyFallbackMissingModel = await request("/validate-create", {
      ...draft,
      provider: "codex",
      fallback: { mode: "custom", provider: "agy" },
    });
    assert.equal(agyFallbackMissingModel.status, 400);
    assert.equal((await agyFallbackMissingModel.json()).code, "fallback_model_required");
    const sameFallback = await request("/validate-create", {
      ...draft,
      provider: "agy",
      model: "gemini-4-neon-high",
      fallback: { mode: "custom", provider: "agy", model: "gemini-4-neon-high" },
    });
    assert.equal(sameFallback.status, 400);
    assert.equal((await sameFallback.json()).code, "invalid_fallback");
    // Legacy pre-upgrade AGY task without model AND custom-fallback task with offline backup provider can still be paused.
    const legacyAgyId = crypto.randomUUID();
    await store.createTask({
      id: legacyAgyId, revision: 1, name: "legacy agy without model", provider: "agy", prompt: "legacy",
      misfirePolicy: { mode: "skip" }, schedule: { kind: "daily", timezone: "UTC", localTime: "09:00" },
      enabled: true, nextRunAt: "2099-01-01T09:00:00.000Z", createdAt: "2026-09-21T00:00:00.000Z",
      updatedAt: "2026-09-21T00:00:00.000Z", deletedAt: null,
    }, "seed-legacy-agy", "seed-legacy-agy-hash");
    const pauseLegacyAgy = await request(`/${legacyAgyId}`, { enabled: false, expectedRevision: 1 }, "pause-legacy-agy", "2", "PATCH");
    assert.equal(pauseLegacyAgy.status, 200);
    const pausedLegacyBody = await pauseLegacyAgy.json();
    assert.equal(pausedLegacyBody.enabled, false);
    assert.equal(pausedLegacyBody.nextRunAt, null);
    const reenableLegacyWithoutModel = await request(`/${legacyAgyId}`, { enabled: true, expectedRevision: 2 }, "reenable-legacy-agy", "2", "PATCH");
    assert.equal(reenableLegacyWithoutModel.status, 400);
    assert.equal((await reenableLegacyWithoutModel.json()).code, "model_required");
    const customFbCreatedRes = await request("", {
      ...draft, name: "custom fb pause when offline", enabled: true, provider: "codex",
      fallback: { mode: "custom", provider: "agy", model: "gemini-4-neon-high" },
    }, "create-custom-fb-pause");
    assert.equal(customFbCreatedRes.status, 201);
    const customFbCreated = await customFbCreatedRes.json();
    const agyCap = capabilities.providers.find((item) => item.provider === "agy")!;
    agyCap.available = false;
    try {
      const pauseOfflineFb = await request(`/${customFbCreated.id}`, { enabled: false, expectedRevision: customFbCreated.revision }, "pause-offline-fb", "2", "PATCH");
      assert.equal(pauseOfflineFb.status, 200);
      const pausedOfflineFbBody = await pauseOfflineFb.json();
      assert.equal(pausedOfflineFbBody.enabled, false);
      assert.equal(pausedOfflineFbBody.nextRunAt, null);
    } finally {
      agyCap.available = true;
    }
    service.attachRuntime(runtime);
    await runtime.initialize();
    const first = await service.start(task.id, "run-once");
    assert.equal((await service.start(task.id, "run-once")).id, first.id);
    await waitFor(async () => (await store.getRun(first.id))?.status === "completed");
    const second = await service.start(task.id, "run-twice");
    await waitFor(async () => (await store.getRun(second.id))?.status === "completed");
    assert.notEqual(first.executionContext.cwd, second.executionContext.cwd);
    assert.equal(await readFile(path.join(first.executionContext.cwd!, "marker"), "utf8"), first.id);
    assert.equal(await readFile(path.join(second.executionContext.cwd!, "marker"), "utf8"), second.id);
    assert.equal(invocations, 2);
    await rename(first.executionContext.cwd!, `${first.executionContext.cwd}.saved`);
    await assert.rejects(validateExecutionContext((await store.getRun(first.id))!, manager), /私有工作目录不可用/);
    await symlink(second.executionContext.cwd!, first.executionContext.cwd!);
    await assert.rejects(validateExecutionContext((await store.getRun(first.id))!, manager), /私有工作目录不可用/);
    const environment = codexScheduledEnvironment({ RUNWEAVE_PROJECT_ID: "inherited", PLAYWRIGHT_MCP_CDP_ENDPOINT: "http://127.0.0.1:9224?projectId=inherited&groupId=ambient" }, first.id, undefined);
    assert.equal(environment.RUNWEAVE_PROJECT_ID, undefined);
    const endpoint = new URL(environment.PLAYWRIGHT_MCP_CDP_ENDPOINT!);
    assert.equal(endpoint.searchParams.has("projectId"), false);
    assert.equal(endpoint.searchParams.get("groupId"), `browser-group-scheduled-${first.id}`);
  } finally {
    await runtime.dispose();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

async function waitFor(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10000;
  while (!await condition()) {
    if (Date.now() > deadline) throw new Error("project independent runtime timeout");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

export async function verifyPreviousBlocker(
  store: ScheduledTaskStore, directory: string,
  taskFixture: () => ScheduledTask,
  runFixture: (task: ScheduledTask, trigger: ScheduledRun["trigger"]) => ScheduledRun,
): Promise<void> {
    let task = taskFixture();
    await store.createTask(task, "carry-forward", "hash");
    const requests: Array<{ prompt: string; workingDirectory: string; resumeThreadId?: string; projectId?: string }> = [];
    const runtime = new ScheduledTaskRuntime(store, {} as TerminalSessionManager, new Map([["codex", {
      provider: "codex", run: async request => {
        requests.push(request);
        return { provider: "codex", threadId: `thread-${request.runId}`, summary: "existing-result; missing-access",
          outcome: requests.length === 2 ? "succeeded" : "blocked", reason: "missing-access" };
      },
    }]]), false, { timeoutMs: 10000, maxOutputBytes: 10000 });
    try {
      await runtime.initialize();
      for (let index = 0; index < 5; index++) {
        if (index === 3) {
          const previousRevision = task.revision;
          task = { ...task, revision: previousRevision + 1, prompt: "changed scope" };
          await store.updateTask(task, previousRevision);
        }
        const run = runFixture(task, index === 4 ? "manual" : "scheduled");
        run.scheduledFor = task.nextRunAt!;
        run.executionContext = { kind: "task-workspace", cwd: path.join(directory, "workspaces", run.id) };
        const nextAt = new Date(Date.parse(task.nextRunAt!) + 86400000).toISOString();
        if (run.trigger === "manual") await store.createManualRun(run, `manual-${index}`, "hash");
        else await store.materializeScheduledRun(run, `occurrence-${index}`, nextAt, task.revision, task.nextRunAt!);
        const claimed = await store.claimNextRun(runtime["ownerId"], new Date().toISOString());
        assert.equal(claimed?.id, run.id);
        await runtime["execute"](claimed!);
        assert.equal(requests.length, index + 1);
        const request = requests[index]!;
        assert.equal(request.resumeThreadId, undefined);
        assert.equal(request.projectId, undefined);
        assert.equal(request.workingDirectory, run.executionContext.cwd);
        if (index === 1) {
          assert.match(request.prompt, /missing-access/);
          assert.match(request.prompt, /existing-result/);
          assert.match(request.prompt, /existing-artifact/);
          assert.match(request.prompt, /只读检查/);
        } else assert.equal(request.prompt, task.prompt);
        const finished = (await store.getRun(run.id))!;
        assert.equal(finished.status, index === 1 ? "completed" : "failed");
        if (index === 0) await store.putRun({ ...finished, artifacts: [{ label: "existing-artifact", kind: "text", text: "preserve this result" }] });
        task = (await store.getTask(task.id))!;
      }
      assert.equal(new Set(requests.map(request => request.workingDirectory)).size, 5);
    } finally { await runtime.dispose(); }
}

export async function verifyCrossProviderFallback(
  store: ScheduledTaskStore,
  directory: string,
  taskFixture: () => ScheduledTask,
  runFixture: (task: ScheduledTask, trigger: ScheduledRun["trigger"]) => ScheduledRun,
): Promise<void> {
  const seenCalls: Array<{ provider: string; model?: string; prompt: string; resumeThreadId?: string }> = [];
  let agyMode: "quota_429_midrun" | "fake_write_claim" | "ok" = "quota_429_midrun";
  let codexMode: "zsh_timeout" | "quota_429_midrun" | "fake_write_claim" | "business_blocked" | "ok" = "ok";

  const runtime = new ScheduledTaskRuntime(
    store,
    {} as TerminalSessionManager,
    new Map([
      [
        "agy",
        {
          provider: "agy",
          run: async (req) => {
            seenCalls.push({ provider: "agy", model: req.model, prompt: req.prompt, resumeThreadId: req.resumeThreadId });
            if (agyMode === "quota_429_midrun") {
              await req.onThread?.("agy-thread-primary");
              await req.onOutput?.("step 1 completed\nAGY_ERROR: RESOURCE_EXHAUSTED (code 429): Third-party quota reached.\n");
              throw new Error("provider_exit_nonzero");
            }
            if (agyMode === "fake_write_claim") {
              return finalizeHeadlessScheduledResult({
                provider: "agy",
                threadId: `agy-fb-${req.runId}`,
                runId: req.runId,
                prompt: req.verificationPrompt ?? req.prompt,
                rawText: JSON.stringify({ outcome: "succeeded", summary: "已完成", reason: "" }),
                rawEvents: [{ result: "done" }],
              });
            }
            return { provider: "agy", threadId: `agy-fb-${req.runId}`, summary: "agy fallback done", outcome: "succeeded", reason: "" };
          },
        },
      ],
      [
        "codex",
        {
          provider: "codex",
          run: async (req) => {
            seenCalls.push({ provider: "codex", model: req.model, prompt: req.prompt, resumeThreadId: req.resumeThreadId });
            if (codexMode === "zsh_timeout") {
              throw new Error("Failed to launch terminal agent: Timed out waiting for the terminal zsh prompt before Agent launch");
            }
            if (codexMode === "quota_429_midrun") {
              await req.onThread?.("codex-thread-primary");
              await req.onOutput?.("HTTP 429 rate limit exceeded\n");
              throw new Error("provider_exit_nonzero");
            }
            if (codexMode === "fake_write_claim") {
              return finalizeHeadlessScheduledResult({
                provider: "codex",
                threadId: `codex-fb-${req.runId}`,
                runId: req.runId,
                prompt: req.verificationPrompt ?? req.prompt,
                rawText: JSON.stringify({ outcome: "succeeded", summary: "已完成", reason: "" }),
                rawEvents: [{ type: "turn.completed" }],
              });
            }
            if (codexMode === "business_blocked") {
              return { provider: "codex", threadId: `codex-biz-${req.runId}`, summary: "waiting user", outcome: "blocked", reason: "needs confirmation" };
            }
            return { provider: "codex", threadId: `codex-fb-${req.runId}`, summary: "codex fallback done", outcome: "succeeded", reason: "" };
          },
        },
      ],
    ]),
    false,
    { timeoutMs: 60000, maxOutputBytes: 65536 },
  );

  try {
    await runtime.initialize();

    // 1. Primary AGY hits 429 mid-run -> falls back to Codex with handoff prompt & thread replacement
    const agyTask: ScheduledTask = {
      ...taskFixture(),
      id: "task-agy-fb",
      provider: "agy",
      model: "gemini-4-neon-high",
      prompt: "run evolution cycle",
    };
    await store.createTask(agyTask, "create-agy-fb", "hash-1");
    const run1 = runFixture(agyTask, "manual");
    run1.executionContext = { kind: "task-workspace", cwd: path.join(directory, "workspaces", run1.id) };
    await store.createManualRun(run1, "manual-agy-fb", "hash-r1");
    const claimed1 = (await store.claimNextRun(runtime["ownerId"], new Date().toISOString()))!;
    await runtime["execute"](claimed1);
    const finished1 = (await store.getRun(run1.id))!;
    assert.equal(finished1.status, "completed");
    assert.equal(finished1.outcome, "succeeded");
    assert.equal(finished1.threadRef?.provider, "codex");
    assert.equal(finished1.threadRef?.threadId, `codex-fb-${run1.id}`);
    assert.equal(finished1.fallbackExecution?.fromProvider, "agy");
    assert.equal(finished1.fallbackExecution?.fromModel, "gemini-4-neon-high");
    assert.equal(finished1.fallbackExecution?.toProvider, "codex");
    assert.ok(finished1.fallbackExecution?.toModel);
    assert.equal(seenCalls.length, 2);
    assert.equal(seenCalls[1]!.provider, "codex");
    assert.equal(seenCalls[1]!.resumeThreadId, undefined);
    assert.match(seenCalls[1]!.prompt, /跨模型回退交接说明/);
    assert.match(seenCalls[1]!.prompt, /step 1 completed/);

    // 2. Primary Codex hits zsh startup timeout -> falls back to AGY fixed model gemini-4-neon-high
    seenCalls.length = 0;
    agyMode = "ok";
    codexMode = "zsh_timeout";
    const codexTask: ScheduledTask = {
      ...taskFixture(),
      id: "task-codex-fb",
      provider: "codex",
      model: "gpt-6.2-sol",
      prompt: "sync daily report",
    };
    await store.createTask(codexTask, "create-codex-fb", "hash-2");
    const run2 = runFixture(codexTask, "manual");
    run2.executionContext = { kind: "task-workspace", cwd: path.join(directory, "workspaces", run2.id) };
    await store.createManualRun(run2, "manual-codex-fb", "hash-r2");
    const claimed2 = (await store.claimNextRun(runtime["ownerId"], new Date().toISOString()))!;
    await runtime["execute"](claimed2);
    const finished2 = (await store.getRun(run2.id))!;
    assert.equal(finished2.status, "completed");
    assert.equal(finished2.threadRef?.provider, "agy");
    assert.equal(finished2.fallbackExecution?.toProvider, "agy");
    assert.equal(finished2.fallbackExecution?.toModel, "gemini-4-neon-high");
    assert.equal(seenCalls.length, 2);
    assert.equal(seenCalls[1]!.provider, "agy");
    assert.equal(seenCalls[1]!.model, "gemini-4-neon-high");

    // 3. Business outcome="blocked" must NOT trigger fallback
    seenCalls.length = 0;
    codexMode = "business_blocked";
    const run3 = runFixture(codexTask, "manual");
    run3.executionContext = { kind: "task-workspace", cwd: path.join(directory, "workspaces", run3.id) };
    await store.createManualRun(run3, "manual-codex-biz", "hash-r3");
    const claimed3 = (await store.claimNextRun(runtime["ownerId"], new Date().toISOString()))!;
    await runtime["execute"](claimed3);
    const finished3 = (await store.getRun(run3.id))!;
    assert.equal(finished3.status, "failed");
    assert.equal(finished3.outcome, "blocked");
    assert.equal(finished3.fallbackExecution, undefined);
    assert.equal(seenCalls.length, 1);

    // 4. Disabled fallback policy must NOT trigger fallback on infra failure
    seenCalls.length = 0;
    codexMode = "zsh_timeout";
    const disabledTask: ScheduledTask = {
      ...codexTask,
      id: "task-codex-fb-disabled",
      fallback: { mode: "disabled" },
    };
    await store.createTask(disabledTask, "create-codex-dis", "hash-4");
    const run4 = runFixture(disabledTask, "manual");
    run4.executionContext = { kind: "task-workspace", cwd: path.join(directory, "workspaces", run4.id) };
    await store.createManualRun(run4, "manual-codex-dis", "hash-r4");
    const claimed4 = (await store.claimNextRun(runtime["ownerId"], new Date().toISOString()))!;
    await runtime["execute"](claimed4);
    const finished4 = (await store.getRun(run4.id))!;
    assert.equal(finished4.status, "failed");
    assert.equal(finished4.fallbackExecution, undefined);
    assert.equal(seenCalls.length, 1);

    // 5. Fallback handoff prompt must NOT pollute task-contract write verification in either direction
    seenCalls.length = 0;
    agyMode = "quota_429_midrun";
    codexMode = "fake_write_claim";
    const writeAgyTask: ScheduledTask = {
      ...agyTask,
      id: "task-agy-write-gate",
      prompt: "请在当前目录创建文件 result.txt，内容为 42",
    };
    await store.createTask(writeAgyTask, "create-agy-write-gate", "hash-5");
    const run5 = runFixture(writeAgyTask, "manual");
    run5.executionContext = { kind: "task-workspace", cwd: path.join(directory, "workspaces", run5.id) };
    await store.createManualRun(run5, "manual-agy-write-gate", "hash-r5");
    const claimed5 = (await store.claimNextRun(runtime["ownerId"], new Date().toISOString()))!;
    await runtime["execute"](claimed5);
    const finished5 = (await store.getRun(run5.id))!;
    assert.equal(finished5.fallbackExecution?.toProvider, "codex");
    assert.equal(finished5.status, "failed");
    assert.equal(finished5.outcome, "blocked");
    assert.equal(finished5.error?.code, "task_blocked");
    assert.match(finished5.error?.message ?? "", /result\.txt/);

    seenCalls.length = 0;
    codexMode = "quota_429_midrun";
    agyMode = "fake_write_claim";
    const writeCodexTask: ScheduledTask = {
      ...codexTask,
      id: "task-codex-write-gate",
      prompt: "请在当前目录创建文件 result.txt，内容为 42",
    };
    await store.createTask(writeCodexTask, "create-codex-write-gate", "hash-6");
    const run6 = runFixture(writeCodexTask, "manual");
    run6.executionContext = { kind: "task-workspace", cwd: path.join(directory, "workspaces", run6.id) };
    await store.createManualRun(run6, "manual-codex-write-gate", "hash-r6");
    const claimed6 = (await store.claimNextRun(runtime["ownerId"], new Date().toISOString()))!;
    await runtime["execute"](claimed6);
    const finished6 = (await store.getRun(run6.id))!;
    assert.equal(finished6.fallbackExecution?.toProvider, "agy");
    assert.equal(finished6.status, "failed");
    assert.equal(finished6.outcome, "blocked");
    assert.equal(finished6.error?.code, "task_blocked");
    assert.match(finished6.error?.message ?? "", /result\.txt/);
  } finally {
    await runtime.dispose();
  }
}
