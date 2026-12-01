import path from "node:path";
import { logger } from "../logging/index";
import type { RuntimeStatusRegistry } from "../runtime-status/registry";
import type { ScheduledTaskService } from "../scheduled-tasks/service";
import type { ScheduledTaskStore } from "../scheduled-tasks/storage/store";
import { RuntimeStatusTriageService } from "./service";
import { RuntimeStatusTriageStore } from "./store";
import type { TriageRunDispatcher } from "./types";

export function createScheduledTaskTriageDispatcher(
  service: ScheduledTaskService,
  store: ScheduledTaskStore | null,
): TriageRunDispatcher {
  return {
    startTriageRun: (input) => service.startRuntimeStatusTriageRun(input),
    getRun: async (runId) => {
      if (!store) return null;
      return store.getRun(runId);
    },
    getCapabilities: () => {
      const caps = service.capabilities();
      const codex = caps.providers.find((entry) => entry.provider === "codex");
      return {
        enabled: caps.enabled,
        codexAvailable: Boolean(codex?.available),
        supportsFullAccess: Boolean(
          codex?.executionPolicies?.includes("full-access"),
        ),
        reason: codex?.reason ?? caps.reason,
      };
    },
  };
}

export async function createRuntimeStatusTriageRuntime(input: {
  browserProfileDir: string;
  registry: RuntimeStatusRegistry;
  scheduledTaskService: ScheduledTaskService;
  scheduledTaskStore: ScheduledTaskStore | null;
}): Promise<RuntimeStatusTriageService | null> {
  let store: RuntimeStatusTriageStore | null = null;
  try {
    store = await RuntimeStatusTriageStore.create(
      path.join(input.browserProfileDir, "runtime-status-triage"),
    );
    const dispatcher = createScheduledTaskTriageDispatcher(
      input.scheduledTaskService,
      input.scheduledTaskStore,
    );
    return new RuntimeStatusTriageService(input.registry, store, dispatcher);
  } catch (error) {
    await store?.close();
    logger.warn("runtime-status-triage.initialize.failed", {
      component: "runtime-status-triage",
      message: "Failed to initialize runtime status triage service",
      error,
    });
    return null;
  }
}
