import { randomUUID } from "node:crypto";
import type {
  InboxLiveCheckFact,
  InboxLiveCheckResult,
  InboxLiveCheckState,
} from "@runweave/shared/knowledge-inbox";
import type { RuntimeStatusItem } from "@runweave/shared/runtime-status";
import {
  createDefaultAgentProviderRegistry,
  type AgentProviderRegistry,
} from "../agent-providers";
import type { EvolutionRepositoryScopes } from "../evolution/repository-scope";
import { resolveRepositoryIdentity } from "../repository/identity";

const PASSED_TTL_MS = 60_000;
const BLOCKED_TTL_MS = 15_000;

interface CachedResult {
  result: InboxLiveCheckResult;
  expiresAt: number;
}

/** Owns bounded, read-only toolchain checks delegated via AgentProviderRegistry. */
export class AgentToolchainService {
  private readonly registry: AgentProviderRegistry;
  private readonly ownsRegistry: boolean;
  private closed = false;
  private readonly running = new Map<string, Promise<InboxLiveCheckResult>>();
  private readonly cache = new Map<string, CachedResult>();

  constructor(
    private readonly repositories: EvolutionRepositoryScopes | null,
    registry?: AgentProviderRegistry,
  ) {
    this.registry = registry ?? createDefaultAgentProviderRegistry();
    this.ownsRegistry = !registry;
  }

  async toolkit(): Promise<InboxLiveCheckResult> {
    return this.run("toolkit-cache-consistency", async () => {
      const inspections = await this.registry.inspectToolchain("codex");
      const toolkitCheck = inspections.find(
        (item) => item.id === "backend.agent-toolchain.toolkit",
      );
      if (!toolkitCheck) {
        return this.result(
          "unsupported",
          "当前节点未配置 Codex Toolkit 检查",
          [],
          PASSED_TTL_MS,
        );
      }
      return toolkitCheck.check;
    });
  }

  async resolveRepositoryRoot(repositoryId: string): Promise<string | null> {
    if (!this.repositories) return null;
    const repository = (await this.repositories.list()).find(
      (item) => item.repositoryId === repositoryId && item.available,
    );
    if (!repository?.paths[0]) return null;
    const identity = await resolveRepositoryIdentity(repository.paths[0]).catch(
      () => null,
    );
    return identity?.repositoryId === repositoryId
      ? identity.worktreeRoot
      : null;
  }

  async runtimeStatusItems(now = Date.now()): Promise<RuntimeStatusItem[]> {
    const toolkit = await this.toolkit();
    return [
      this.runtimeItem(
        "backend.agent-toolchain.toolkit",
        "Toolkit 内容一致性",
        toolkit,
        now,
      ),
    ];
  }

  async dispose(): Promise<void> {
    this.closed = true;
    const cleanups: Promise<unknown>[] = [...this.running.values()];
    if (this.ownsRegistry) {
      cleanups.push(this.registry.dispose());
    }
    await Promise.allSettled(cleanups);
  }

  private run(
    key: string,
    operation: () => Promise<InboxLiveCheckResult>,
  ): Promise<InboxLiveCheckResult> {
    if (this.closed) {
      return Promise.resolve(
        this.result("blocked", "Agent 工具链检查已关闭", [], BLOCKED_TTL_MS),
      );
    }
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return Promise.resolve(cached.result);
    }
    const active = this.running.get(key);
    if (active) return active;
    const result = operation()
      .catch(() =>
        this.result("blocked", "现场检查未能得出结论", [], BLOCKED_TTL_MS),
      )
      .then((value) => {
        this.cache.set(key, {
          result: value,
          expiresAt:
            value.observedAt +
            (value.state === "blocked" || value.state === "failed"
              ? BLOCKED_TTL_MS
              : PASSED_TTL_MS),
        });
        return value;
      })
      .finally(() => this.running.delete(key));
    this.running.set(key, result);
    return result;
  }

  private result(
    state: InboxLiveCheckState,
    summary: string,
    facts: InboxLiveCheckFact[],
    validForMs: number,
  ): InboxLiveCheckResult {
    return {
      runId: randomUUID(),
      state,
      observedAt: Date.now(),
      summary: summary.trim().slice(0, 240),
      facts: facts.slice(0, 12),
      validForMs,
    };
  }

  private runtimeItem(
    id: string,
    label: string,
    result: InboxLiveCheckResult,
    now: number,
  ): RuntimeStatusItem {
    return {
      id,
      capabilityId: "agent-toolchain",
      label,
      state:
        result.state === "passed"
          ? "healthy"
          : result.state === "failed"
            ? "unhealthy"
            : result.state === "unsupported"
              ? "unconfigured"
              : "blocked",
      summary: result.summary,
      observedAt: result.observedAt || now,
      dependsOn: ["backend.process"],
      recovery: null,
      facts: result.facts.map((fact) => ({
        ...fact,
        kind: "text" as const,
        copyable: false,
      })),
      navigation: null,
    };
  }
}
