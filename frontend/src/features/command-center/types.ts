import type { TerminalPreviewGitStatus } from "@runweave/shared/terminal/preview";
import type { KeyboardActionId } from "../keyboard/bindings";

export type CommandCenterTabId = "all" | "workspaces" | "files" | "actions";

export type CommandCenterStatusTone =
  | "attention"
  | "working"
  | "completed"
  | "idle";

export type CommandCenterActionIcon =
  | "sparkles"
  | "git-branch"
  | "arrow-left-right"
  | "file-diff"
  | "file-search"
  | "panel-left"
  | "terminal"
  | "copy"
  | "monitor"
  | "settings"
  | "keyboard"
  | "notebook"
  | "calendar";

export interface CommandCenterWorkspaceItem {
  id: string;
  kind: "workspace";
  title: string;
  subtitle: string;
  keywords: string[];
  parentProjectId: string;
  projectId: string;
  terminalSessionId: string | null;
  statusTone: CommandCenterStatusTone;
  statusLabel: string | null;
  isActive: boolean;
  priorityRank: number;
  lastActivityMs: number;
}

export interface CommandCenterFileItem {
  id: string;
  kind: "file";
  projectId: string;
  path: string;
  basename: string;
  dirname: string;
  gitStatus?: TerminalPreviewGitStatus;
}

export interface CommandCenterActionItem {
  id: string;
  kind: "action";
  title: string;
  subtitle: string;
  keywords: string[];
  icon: CommandCenterActionIcon;
  shortcutAction?: KeyboardActionId;
  shortcutHint?: string | null;
  group: "workspace" | "navigation" | "connection";
  disabled?: boolean;
  /** Keep focus restoration skipped because this action opens a dialog or moves focus elsewhere. */
  takesFocus?: boolean;
  run: () => void | Promise<void>;
}

export type CommandCenterItem =
  | CommandCenterWorkspaceItem
  | CommandCenterFileItem
  | CommandCenterActionItem;

export interface WorkspaceCommandTarget {
  parentProjectId: string;
  projectId: string;
  terminalSessionId: string | null;
}

export interface WorkspaceCommandCapabilities {
  scope: string | null;
  activeParentProjectId: string | null;
  activeProjectId: string | null;
  activeProjectName: string | null;
  activeProjectPath: string | null;
  activeBranchName: string | null;
  activeSessionId: string | null;
  hasActiveSession: boolean;
  canStartCodeReview: boolean;
  reviewAgain: boolean;
  canStartPlanReview: boolean;
  planReviewAgain: boolean;
  canDispatchSubtask: boolean;
  canCreateWorktree: boolean;
  worktreeRailCollapsed: boolean;
  onSelectWorkspaceTarget?: (target: WorkspaceCommandTarget) => void;
  onCreateWorktree?: () => void;
  onStartCodeReview?: () => void;
  onStartPlanReview?: () => void;
  onOpenSubtaskLaunch?: () => void;
  onOpenContextHandoff?: () => void;
  onToggleWorktreeRail?: () => void;
  onCreateSession?: () => void;
  onOpenDiff?: () => void;
  onOpenPreviewFileSearch?: () => void;
  onOpenFile?: (filePath: string) => void;
}
