import {
  runtimeStatusItemAttention,
  type RuntimeStatusAttention,
  type RuntimeStatusCapabilityId,
  type RuntimeStatusCapabilitySnapshot,
  type RuntimeStatusItem,
  type RuntimeStatusState,
} from "@runweave/shared/runtime-status";
import type { RuntimeStatusNodeView } from "./registry";

export type PanelTab = "overview" | "capabilities" | "versions";
export type CapabilityFilter = "enabled" | "issues" | "all";

export const CAPABILITY_LABELS: Record<RuntimeStatusCapabilityId, string> = {
  node: "节点连接",
  terminal: "Terminal",
  feishu: "飞书接入",
  "app-server": "App Server",
  "workspace-services": "Workspace Services",
  desktop: "Desktop",
  "background-tasks": "后台任务",
  "research-mcp": "调查 MCP",
  "agent-toolchain": "Agent 工具链",
};

export const STATE_LABELS: Record<RuntimeStatusState, string> = {
  healthy: "正常",
  recovering: "恢复中",
  unhealthy: "异常",
  blocked: "无法判断",
  checking: "检查中",
  unconfigured: "未配置",
  disabled: "已停用",
  unsupported: "版本不支持",
};

export const STATE_DOT: Record<RuntimeStatusState, string> = {
  unhealthy: "bg-red-500",
  recovering: "bg-amber-500",
  checking: "bg-slate-400",
  blocked: "bg-slate-400",
  healthy: "bg-emerald-500",
  unconfigured: "bg-slate-400",
  disabled: "bg-slate-400",
  unsupported: "bg-slate-400",
};

export interface RootCauseIssue {
  item: RuntimeStatusItem;
  attention: Exclude<RuntimeStatusAttention, "none">;
  impactedCount: number;
}

export function formatObservedAt(value: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(value);
}

export function isAwaitingLogin(items: RuntimeStatusItem[]): boolean {
  return (
    items.some(
      (item) => item.id === "frontend.node.http" && item.state === "healthy",
    ) &&
    items.some(
      (item) => item.id === "frontend.node.auth" && item.state === "blocked",
    )
  );
}

export function extractRootCauseIssues(
  capabilities: readonly RuntimeStatusCapabilitySnapshot[],
): RootCauseIssue[] {
  const allItems = capabilities.flatMap((capability) => capability.items);
  const byId = new Map(allItems.map((item) => [item.id, item]));
  const impactedByUpstream = new Map<string, number>();

  for (const item of allItems) {
    if (item.state !== "blocked") continue;
    for (const depId of item.dependsOn) {
      const upstream = byId.get(depId);
      if (
        upstream &&
        (upstream.state === "unhealthy" || upstream.state === "blocked")
      ) {
        impactedByUpstream.set(depId, (impactedByUpstream.get(depId) ?? 0) + 1);
      }
    }
  }

  const issues: RootCauseIssue[] = [];
  for (const item of allItems) {
    const attention = runtimeStatusItemAttention(item.capabilityId, item.state);
    if (attention === "none") continue;
    if (
      item.state === "blocked" &&
      item.dependsOn.some((depId) => {
        const upstream = byId.get(depId);
        return (
          upstream !== undefined &&
          (upstream.state === "unhealthy" || upstream.state === "blocked")
        );
      })
    ) {
      continue;
    }
    issues.push({
      item,
      attention,
      impactedCount: impactedByUpstream.get(item.id) ?? 0,
    });
  }

  const stateRank: Record<RuntimeStatusState, number> = {
    unhealthy: 0,
    recovering: 1,
    blocked: 2,
    unconfigured: 3,
    unsupported: 4,
    checking: 5,
    healthy: 6,
    disabled: 7,
  };

  return issues.sort((a, b) => {
    if (a.attention !== b.attention) {
      return a.attention === "error" ? -1 : 1;
    }
    return stateRank[a.item.state] - stateRank[b.item.state];
  });
}

export function nodeStatusTone(node: RuntimeStatusNodeView): {
  dot: string;
  label: string;
  pillClass: string;
} {
  const awaitingLogin = node.capabilities.some((capability) =>
    isAwaitingLogin(capability.items),
  );
  if (node.unhealthyCapabilityCount > 0) {
    return {
      dot: "bg-red-500",
      label: `${node.unhealthyCapabilityCount} 项异常`,
      pillClass:
        "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300",
    };
  }
  if (node.warningCapabilityCount > 0) {
    return {
      dot: "bg-amber-500",
      label: `${node.warningCapabilityCount} 项需关注`,
      pillClass:
        "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
    };
  }
  if (node.state === "blocked" && awaitingLogin) {
    return {
      dot: "bg-slate-400",
      label: "待登录",
      pillClass: "border-border bg-muted/60 text-muted-foreground",
    };
  }
  if (node.state === "healthy") {
    return {
      dot: "bg-emerald-500",
      label: "全部正常",
      pillClass:
        "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    };
  }
  return {
    dot: STATE_DOT[node.state],
    label: STATE_LABELS[node.state],
    pillClass: "border-border bg-muted/60 text-muted-foreground",
  };
}
