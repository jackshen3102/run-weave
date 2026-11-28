import path from "node:path";
import { ScheduledTaskMigration } from "./migration";
import { configuration, settingText } from "@runweave/config-node";
import type { ScheduledTaskCapabilities } from "@runweave/shared/scheduled-tasks";
import type { TerminalSessionManager } from "../terminal/manager/manager";
import { logger } from "../logging/index";
import { probeScheduledProviders } from "./providers/capabilities";
import { ScheduledTaskRuntime } from "./runtime";
import { ScheduledTaskService } from "./service";
import { ScheduledTaskStore } from "./storage/store";
import { ScheduledTerminalAttachment } from "./terminal-attachment";
import type { TerminalSessionCreationOptions } from "../terminal/application/create-session";
import { CodexTerminalScheduledTaskProvider } from "./providers/codex-terminal";
import { QuickInputTerminalScheduledTaskProvider } from "./providers/quick-input-terminal";

const DEFAULT_TIMEOUT_MS = 2 * 60 * 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1_024 * 1_024;
const DEFAULT_MAX_CONCURRENT_RUNS = 4;

export interface ScheduledTaskSubsystem {
  service: ScheduledTaskService;
  runtime: ScheduledTaskRuntime | null;
  store: ScheduledTaskStore | null;
}

export async function createScheduledTaskSubsystem(params: {
  databasePath: string;
  terminalSessionManager: TerminalSessionManager;
  env?: NodeJS.ProcessEnv;
  terminalOptions: TerminalSessionCreationOptions;
  tmuxShutdownPolicy?: "preserve" | "cleanup";
}): Promise<ScheduledTaskSubsystem> {
  const env = params.env ?? process.env;
  try { configuration().requireDomain("scheduledTasks"); }
  catch {
    return { service: new ScheduledTaskService(null, params.terminalSessionManager, {
      taskContextVersion: 2, enabled: false, reason: "Scheduled task configuration is invalid", providers: [],
      limits: { maxConcurrentRuns: DEFAULT_MAX_CONCURRENT_RUNS, timeoutMs: DEFAULT_TIMEOUT_MS, maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES },
    }, "Scheduled task configuration is invalid"), runtime: null, store: null };
  }

  const enabled =
    settingText("scheduledTasks.enabled")?.trim().toLowerCase() !== "false";
  const timeoutMs = positiveInteger(
    settingText("scheduledTasks.timeoutMs"),
    DEFAULT_TIMEOUT_MS,
  );
  const maxOutputBytes = positiveInteger(
    settingText("scheduledTasks.maxOutputBytes"),
    DEFAULT_MAX_OUTPUT_BYTES,
  );
  const maxConcurrentRuns = positiveInteger(
    settingText("scheduledTasks.maxConcurrentRuns"),
    DEFAULT_MAX_CONCURRENT_RUNS,
  );
  const preserveAcrossShutdown = params.tmuxShutdownPolicy === "preserve";
  const providerProbe = await probeScheduledProviders(env);
  const tmuxAvailable =
    (await params.terminalOptions.tmuxService?.isAvailable()) ?? false;
  if (!tmuxAvailable) {
    providerProbe.adapters.delete("codex");
    const codex = providerProbe.capabilities.find(
      (item) => item.provider === "codex",
    );
    if (codex) {
      codex.available = false;
      codex.reason =
        "tmux is unavailable, so persistent threads cannot be opened in a terminal";
    }
  }
  const capabilities: ScheduledTaskCapabilities = {
    taskContextVersion: 2,
    enabled,
    ...(enabled
      ? {}
      : { reason: "Scheduled tasks are disabled by Backend configuration" }),
    providers: providerProbe.capabilities,
    limits: { maxConcurrentRuns, timeoutMs, maxOutputBytes },
  };
  try {
    const store = await ScheduledTaskStore.create({
      databasePath: params.databasePath,
      env,
    });
    const runtime = new ScheduledTaskRuntime(
      store,
      params.terminalSessionManager,
      providerProbe.adapters,
      enabled,
      { maxConcurrentRuns, timeoutMs, maxOutputBytes },
      new CodexTerminalScheduledTaskProvider(params.terminalSessionManager, params.terminalOptions),
      new QuickInputTerminalScheduledTaskProvider(
        params.terminalSessionManager,
        params.terminalOptions,
        path.join(path.dirname(params.databasePath), "quick-input-classification"),
        undefined,
        undefined,
        undefined,
        preserveAcrossShutdown,
      ),
    );
    await runtime.initialize();
    const service = new ScheduledTaskService(
      store,
      params.terminalSessionManager,
      capabilities,
    );
    service.attachRuntime(runtime);
    service.attachTerminalAttachment(
      new ScheduledTerminalAttachment(
        store,
        params.terminalSessionManager,
        params.terminalOptions,
      ),
    );
    service.migration = new ScheduledTaskMigration(params.databasePath, params.terminalSessionManager);
    return { service, runtime, store };
  } catch (error) {
    logger.error("scheduled-tasks.initialize.failed", {
      component: "scheduled-tasks",
      message: "Scheduled task subsystem initialization failed",
      error,
    });
    const service = new ScheduledTaskService(
        null,
        params.terminalSessionManager,
        capabilities,
        error instanceof Error && error.message === "scheduled_tasks_migration_required"
          ? "migration_required: 请使用 rw scheduled-task migration preview 核对并显式迁移旧任务；迁移前不会启动任务。"
          : error instanceof Error &&
          /^scheduled_tasks_schema_(too_new|history_mismatch|legacy_mismatch|migration_failed)$/.test(
            error.message,
          )
          ? `Scheduled task database migration blocked (${error.message})`
          : "Scheduled task storage failed to initialize",
      );
    service.migration = new ScheduledTaskMigration(params.databasePath, params.terminalSessionManager);
    return { service, runtime: null, store: null };
  }
}

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}
