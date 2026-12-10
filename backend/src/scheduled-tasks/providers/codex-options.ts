import type { ScheduledTaskConfig } from "@runweave/shared/scheduled-tasks";

export function codexScheduledArgs(
  config: Pick<ScheduledTaskConfig, "model" | "effort">,
): string[] {
  return [
    "--dangerously-bypass-hook-trust",
    "--sandbox",
    "danger-full-access",
    "--config",
    'approval_policy="never"',
    ...(config.model ? ["--model", config.model] : []),
    ...(config.effort
      ? ["--config", `model_reasoning_effort=${JSON.stringify(config.effort)}`]
      : []),
  ];
}
