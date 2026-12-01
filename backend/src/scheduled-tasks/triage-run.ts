import { createHash, randomUUID } from "node:crypto";
import type {
  ScheduledExecutionPolicy,
  ScheduledRun,
  ScheduledRuntimeStatusTriageOrigin,
  ScheduledTask,
} from "@runweave/shared/scheduled-tasks";
import { probeCodexCatalog } from "../agent-model-catalog/codex";
import { ScheduledTaskError, scheduledTaskErrorFromStorage } from "./errors";
import type { ScheduledTaskStore } from "./storage/store";

export interface StartRuntimeStatusTriageRunInput {
  name: string;
  prompt: string;
  model: string;
  effort?: string | null;
  executionPolicy: ScheduledExecutionPolicy;
  origin: ScheduledRuntimeStatusTriageOrigin;
  idempotencyKey: string;
}

export async function startRuntimeStatusTriageRun(args: {
  input: StartRuntimeStatusTriageRunInput;
  store: ScheduledTaskStore;
  requireProvider: (provider: string) => void;
  requireExecutionPolicy: (
    provider: string,
    policy: ScheduledExecutionPolicy,
  ) => void;
  wake: () => void;
}): Promise<ScheduledRun> {
  const { input, store } = args;
  args.requireProvider("codex");
  args.requireExecutionPolicy("codex", input.executionPolicy);

  let catalog;
  try {
    catalog = await probeCodexCatalog(process.env);
  } catch {
    throw new ScheduledTaskError(
      "model_unavailable",
      409,
      "Codex model catalog is unavailable",
    );
  }
  const selected = catalog.models.find((item) => item.id === input.model);
  const effort = input.effort?.trim() || undefined;
  if (!selected || (effort && !selected.reasoningEfforts.includes(effort))) {
    throw new ScheduledTaskError(
      "model_unavailable",
      409,
      "Selected triage model or effort is unavailable",
    );
  }

  const now = new Date().toISOString();
  const task: ScheduledTask = {
    id: randomUUID(),
    revision: 1,
    name: input.name.trim().slice(0, 120) || "运行异常 AI 自动排查",
    provider: "codex",
    prompt: input.prompt,
    model: input.model,
    ...(effort ? { effort } : {}),
    executionPolicy: input.executionPolicy,
    continuationPolicy: { mode: "off" },
    schedule: { kind: "once", timezone: "UTC", runAt: now },
    misfirePolicy: { mode: "skip" },
    origin: input.origin,
    enabled: false,
    nextRunAt: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
  const requestHash = createHash("sha256")
    .update(
      JSON.stringify({
        incidentId: input.origin.incidentId,
        itemId: input.origin.itemId,
        mode: input.origin.mode,
        model: input.model,
        effort: effort ?? null,
        executionPolicy: input.executionPolicy,
      }),
    )
    .digest("hex");

  try {
    const run = await store.createRuntimeStatusTriageRun(
      task,
      input.idempotencyKey,
      requestHash,
    );
    args.wake();
    return run;
  } catch (error) {
    throw scheduledTaskErrorFromStorage(error);
  }
}
