import {
  buildAgyProcessEnvironment,
  resolveAgyConfiguration,
} from "@runweave/config-node/agy";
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
    binary = resolveAgyConfiguration().binary,
    autoReviewSupported = false,
    fullAccessSupported = false,
    registry?: AgentProviderRegistry,
  ) {
    this.adapter = new HeadlessScheduledTaskAdapter("agy", {
      binary,
      autoReviewSupported,
      fullAccessSupported,
      requireTurnCompleted: false,
      buildEnv: agyScheduledEnvironment,
      registry,
    });
  }

  run(request: ScheduledProviderRequest): Promise<ScheduledProviderResult> {
    return this.adapter.run(request);
  }
}
