import { deepEqual, equal } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushAndCloseLogger, initializeLogger } from "../../../backend/src/logging/logger.ts";
import { QualityLogReader } from "../../../backend/src/quality-workflow/log-reader.ts";
import { registerTerminalPreviewRoutes } from "../../../backend/src/routes/terminal/preview/index.ts";
import { createTestRouter } from "../../../backend/src/routes/test.ts";
import { resolveStoragePaths } from "../../../backend/src/utils/path.ts";
import {
  configurationArguments,
  emptyConfiguration,
  initializeConfiguration,
  withConfigurationArguments,
} from "../../../packages/config-node/src/index.ts";

const fingerprint = "qw-ev:d25e9d4f8a5fd574";
const feature = "TERMINAL_PREVIEW_READ_CONFLICT";
const configRoot = await mkdtemp(join(tmpdir(), "preview-conflict-"));
const router = createTestRouter();
type Manager = Parameters<typeof registerTerminalPreviewRoutes>[1];
type Store = ConstructorParameters<typeof QualityLogReader>[0];

function request(method: string, url: string, body: object) {
  return new Promise<{ status: number; code: string }>((resolve, reject) => {
    const response = {
      statusCode: 200,
      status(value: number) { this.statusCode = value; return this; },
      json(payload: { code: string }) { resolve({ status: this.statusCode, code: payload.code }); },
    };
    router(
      { method, url, body } as Parameters<typeof router>[0],
      response as Parameters<typeof router>[1],
      error => reject(error ?? new Error("Preview route not found")),
    );
  });
}

try {
  const context = { kind: "dev" as const, instanceId: "preview-repro", configRoot };
  await writeFile(join(configRoot, "settings.yaml"), JSON.stringify(emptyConfiguration(context)), { mode: 0o600 });
  initializeConfiguration(context);
  // Fail before opening any transport if dependencies resolved a separate configuration instance.
  const logDir = join(configRoot, "data", "backend", "logs", "backend");
  withConfigurationArguments(configurationArguments(context), () => {
    equal(resolveStoragePaths().backendLogDir, logDir);
    initializeLogger();
  });
  try {
    registerTerminalPreviewRoutes(router, {
      getProject: (id: string) => id === "demo" ? { id, path: configRoot } : undefined,
      getProjectContext: () => ({ id: "offline" }),
      getSession: () => ({ id: "session", projectId: "demo" }),
      listPanels: () => [{ id: "left" }, { id: "right" }],
    } as unknown as Manager);

    // A relative link captured before the split cannot safely choose a pane's cwd.
    deepEqual(await request("POST", "/project/demo/preview/resolve-link", {
      path: "notes.md", terminalSessionId: "session",
    }), { status: 409, code: "terminal_file_link_panel_context_stale" });
    // A real mutation conflict must still reach the incident collector.
    deepEqual(await request("DELETE", "/project/offline/preview/file", {
      path: "notes.md",
    }), { status: 409, code: "terminal_preview_project_context_unavailable" });
  } finally {
    await flushAndCloseLogger();
  }

  const failures: string[] = [];
  const store = {
    offsets: async () => ({}),
    coverage: async () => ({ sources: [] }),
    ingest: async (batch: Parameters<Store["ingest"]>[0]) => {
      for (const event of batch.events) {
        equal(event.action, "backend_incident");
        equal(event.stage, "failed");
        failures.push(event.failureCode!);
      }
    },
  };
  await new QualityLogReader(store as unknown as Store, "fixture", logDir, () => null).poll();
  const mutation = "TERMINAL_PREVIEW_FILE_MUTATION_CONFLICT";
  if (failures.includes(feature)) {
    deepEqual(failures, [feature, mutation]);
    console.log(`REPRO_FAILED:${fingerprint}:${feature}`);
    process.exitCode = 42;
  } else {
    deepEqual(failures, [mutation]);
    console.log(`REPRO_PASSED:${fingerprint}`);
  }
} finally {
  await rm(configRoot, { recursive: true, force: true });
}
