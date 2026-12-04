import { listProfileEligibleAgentProviders } from "../agent-providers";

/** Shared validation metadata used by the validator and generated reference. */
export const CONFIGURATION_ENUMS: Readonly<Record<string, readonly string[]>> = {
  "backend.taskSupervision.effort": ["low", "medium", "high", "xhigh", "max", "ultra"],
  "agents.agy.authMode": ["inherit", "keychain", "ssh-token"],
  get "agents.profiles[].provider"() {
    return listProfileEligibleAgentProviders();
  },
  "backend.tunnelAuth.scope": ["all", "forwarded"],
  "storage.activityKeyStorage": ["system", "file"],
  "appServer.discovery": ["auto", "explicit", "disabled"],
  "logging.level": ["error", "warn", "info", "http", "verbose", "debug", "silly"],
  "terminal.tmux.shutdownPolicy": ["preserve", "cleanup"],
  "services.suiji.ai.provider": ["disabled", "codex-cli"],
  "services.feishu.role": ["standalone", "hub", "node"],
  "services.feishu.legacyWebhook.transport": ["app", "webhook"],
  "runtimeStatusTriage.mode": ["read-only", "safe-remediate"],
  get "knowledge.experience.provider"() {
    return ["auto", ...listProfileEligibleAgentProviders()];
  },
};
export const CONFIGURATION_CREDENTIAL_GROUPS: Readonly<Record<string, readonly string[]>> = {
  "backend.auth": ["username", "password", "jwtSecret"],
  "services.snapshotPublisher": ["url", "token"],
  "services.pushSender": ["gatewayURL", "senderToken", "hostId"],
  "services.feishu": ["appId", "appSecret"],
};
export const TERMINAL_TASK_CONFIG_DOMAIN = "terminal.task";
export const DEFAULT_TERMINAL_TASK_MAX_ACTIVE_PER_SOURCE = 6;
export const DEFAULT_TERMINAL_TASK_IDLE_RECYCLE_MINUTES = 30;

export function configurationNumberRange(key: string): { min?: number; max?: number; exclusiveMin?: number } {
  if (key === "terminal.task.maxActivePerSource") return { min: 1, max: 12 };
  if (key === "terminal.task.idleRecycleMinutes") return { min: 0, max: 1440 };
  if (key === "backend.taskSupervision.classificationTimeoutMs") return { min: 1000, max: 300000 };
  if (key === "runtimeStatusTriage.gracePeriodSeconds") return { min: 60, max: 3600 };
  if (key === "runtimeStatusTriage.cooldownMinutes") return { min: 5, max: 1440 };
  if (key === "runtimeStatusTriage.maxAttemptsPerEpisode") return { min: 1, max: 5 };
  if (key === "runtimeStatusTriage.maxRunsPer24Hours") return { min: 1, max: 24 };
  if (/port$/i.test(key)) return { min: 1, max: 65535 };
  if (/(?:TtlSeconds|timeoutMs|maxOutputBytes|maxConcurrentRuns|Seconds|IntervalMs)$/.test(key)) return { exclusiveMin: 0 };
  if (/DelayMs$/.test(key)) return { min: 0 };
  return {};
}
export function configurationOwnedPath(key: string): boolean {
  return (key.startsWith("storage.") && key !== "storage.activityKeyStorage") || key === "logging.backendDirectory" || ["appServer.stateDirectory", "appServer.cloudSyncDirectory", "services.snapshotHost.directory", "services.pushGateway.directory", "services.suiji.storageDirectory"].includes(key);
}
export function configurationServiceOrigin(key: string): boolean {
  return ["services.snapshotPublisher.url", "services.pushSender.gatewayURL", "services.feishu.node.url"].includes(key);
}
