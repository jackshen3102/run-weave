import { buildAgyProcessEnvironment } from "@runweave/config-node/agy";
import { DEFAULT_FIXED_AGY_SCHEDULED_MODEL } from "@runweave/shared/scheduled-tasks";
import type { AgentProviderRegistry } from "../../agent-providers";
import { extractAgyStreamEvent } from "../../agent-providers/providers/agy/headless";
import { codexScheduledEnvironment } from "./codex";
import { HeadlessScheduledTaskAdapter } from "./headless-adapter";
import type {
  ScheduledProviderAdapter,
  ScheduledProviderRequest,
  ScheduledProviderResult,
} from "./types";

export { extractAgyStreamEvent };

export function agyScheduledEnvironment(
  source: NodeJS.ProcessEnv,
  runId: string,
  projectId: string | undefined,
): NodeJS.ProcessEnv {
  return buildAgyProcessEnvironment(
    codexScheduledEnvironment(source, runId, projectId),
  );
}

export class AgyScheduledTaskProvider implements ScheduledProviderAdapter {
  readonly provider = "agy" as const;
  private readonly adapter: HeadlessScheduledTaskAdapter;

  constructor(
    binary?: string,
    registry?: AgentProviderRegistry,
  ) {
    this.adapter = new HeadlessScheduledTaskAdapter("agy", {
      binary,
      requireTurnCompleted: false,
      buildEnv: agyScheduledEnvironment,
      registry,
    });
  }

  run(request: ScheduledProviderRequest): Promise<ScheduledProviderResult> {
    return this.adapter.run({
      ...request,
      model: request.model?.trim() || DEFAULT_FIXED_AGY_SCHEDULED_MODEL,
    });
  }
}
