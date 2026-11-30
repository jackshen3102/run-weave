import type { CommandCenterTabId } from "./types";

export const COMMAND_CENTER_TAB_LABELS: Record<CommandCenterTabId, string> = {
  all: "全部",
  workspaces: "终端与工作区",
  files: "文件",
  actions: "动作",
};

export function getVisibleCommandCenterTabs(
  hasWorkspaceFiles: boolean,
): CommandCenterTabId[] {
  return hasWorkspaceFiles
    ? ["all", "workspaces", "files", "actions"]
    : ["all", "workspaces", "actions"];
}

export function normalizeCommandCenterTab(
  current: CommandCenterTabId,
  visibleTabs: readonly CommandCenterTabId[],
): CommandCenterTabId {
  if (visibleTabs.includes(current)) {
    return current;
  }
  return visibleTabs[0] ?? "all";
}

export function resolveNextCommandCenterTab(
  current: CommandCenterTabId,
  visibleTabs: readonly CommandCenterTabId[],
  direction: 1 | -1,
): CommandCenterTabId {
  if (visibleTabs.length === 0) {
    return "all";
  }
  const index = visibleTabs.indexOf(current);
  const baseIndex = index >= 0 ? index : 0;
  const nextIndex = (baseIndex + direction + visibleTabs.length) % visibleTabs.length;
  return visibleTabs[nextIndex] ?? "all";
}
