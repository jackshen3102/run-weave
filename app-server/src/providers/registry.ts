import {
  normalizeAgentProviderId,
  type AgentProviderId,
} from "@runweave/shared/agent-providers";
import type { AppServerProviderAdapter } from "./types.js";

export class AppServerProviderRegistry {
  private readonly adapters = new Map<
    AgentProviderId,
    AppServerProviderAdapter
  >();

  constructor(initialAdapters: readonly AppServerProviderAdapter[] = []) {
    for (const adapter of initialAdapters) {
      this.adapters.set(adapter.id, adapter);
    }
  }

  register(adapter: AppServerProviderAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: AgentProviderId): AppServerProviderAdapter | undefined {
    return this.adapters.get(id);
  }

  resolve(
    rawAgent: string | null | undefined,
  ): AppServerProviderAdapter | undefined {
    const id = normalizeAgentProviderId(rawAgent);
    return id ? this.adapters.get(id) : undefined;
  }

  list(): AppServerProviderAdapter[] {
    return Array.from(this.adapters.values());
  }
}
