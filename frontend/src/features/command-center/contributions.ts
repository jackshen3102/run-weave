import type { ConnectionConfig } from "../connection/types";
import { formatShortcutForAction } from "../keyboard/bindings";
import type {
  CommandCenterActionItem,
  WorkspaceCommandCapabilities,
} from "./types";
import { scoreCommandQuery } from "./workspace-items";

export {
  useCommandCenterStore,
  useRegisterCommandCenterCapabilities,
} from "./store";
export {
  buildCommandCenterWorkspaceItems,
  scoreCommandQuery,
  type BuildWorkspaceItemsInput,
} from "./workspace-items";

export interface BuildActionItemsInput {
  query: string;
  isWorkspaceView: boolean;
  capabilities: Partial<WorkspaceCommandCapabilities>;
  connections: readonly ConnectionConfig[];
  activeConnectionId: string | null;
  onSelectConnection?: (connectionId: string) => void;
  onReturnToWorkspace: () => void;
  onOpenSettings: (page?: "appearance" | "shortcuts" | "connections") => void;
  onOpenSuiji: () => void;
  onOpenDailyOverview: () => void;
  onOpenScheduledTasks: () => void;
  onCopyText: (label: string, text: string) => void;
}

export function buildCommandCenterActionItems(
  input: BuildActionItemsInput,
): CommandCenterActionItem[] {
  const { capabilities, isWorkspaceView } = input;
  const actions: CommandCenterActionItem[] = [];

  if (isWorkspaceView) {
    if (capabilities.onStartCodeReview && capabilities.hasActiveSession) {
      actions.push({
        id: "action:code-review",
        kind: "action",
        title: capabilities.reviewAgain
          ? "重新发起代码 Review"
          : "发起独立代码 Review",
        subtitle: capabilities.activeProjectName
          ? `当前工作区 · ${capabilities.activeProjectName}`
          : "启动独立 Review Agent 审查当前改动",
        keywords: ["review", "code review", "代码审查", "审查", "cr"],
        icon: "sparkles",
        shortcutAction: "workspace.start-code-review",
        shortcutHint: formatShortcutForAction("workspace.start-code-review"),
        group: "workspace",
        disabled: !capabilities.canStartCodeReview,
        takesFocus: true,
        run: () => capabilities.onStartCodeReview?.(),
      });
    }

    if (capabilities.onStartPlanReview && capabilities.hasActiveSession) {
      actions.push({
        id: "action:plan-review",
        kind: "action",
        title: capabilities.planReviewAgain
          ? "重新发起计划 Review"
          : "发起独立计划 Review",
        subtitle: capabilities.activeProjectName
          ? `选中 Markdown 直接审查 · ${capabilities.activeProjectName}`
          : "选中 Markdown 计划文件直接发起独立审查，无需代码改动",
        keywords: ["plan review", "plan", "markdown", "md", "计划审查", "计划", "review"],
        icon: "notebook",
        group: "workspace",
        disabled: !capabilities.canStartPlanReview,
        takesFocus: true,
        run: () => capabilities.onStartPlanReview?.(),
      });
    }

    if (capabilities.onOpenSubtaskLaunch && capabilities.hasActiveSession) {
      actions.push({
        id: "action:dispatch-subtask",
        kind: "action",
        title: "派发同工作区子任务",
        subtitle: capabilities.canDispatchSubtask
          ? "在当前工作区启动自动回传子终端"
          : "当前终端不支持派发子任务（子任务或 Review 终端不可套娃）",
        keywords: ["subtask", "delegate", "task", "子任务", "派发"],
        icon: "git-branch",
        group: "workspace",
        disabled: !capabilities.canDispatchSubtask,
        takesFocus: true,
        run: () => capabilities.onOpenSubtaskLaunch?.(),
      });
    }

    if (capabilities.onCreateWorktree && capabilities.canCreateWorktree) {
      actions.push({
        id: "action:new-worktree",
        kind: "action",
        title: "新建 Worktree",
        subtitle: capabilities.activeProjectName
          ? `在 ${capabilities.activeProjectName} 中创建隔离 Git Worktree`
          : "创建或复用隔离 Git Worktree",
        keywords: ["new worktree", "worktree", "新建", "分支", "wt"],
        icon: "git-branch",
        shortcutAction: "workspace.new-worktree",
        shortcutHint: formatShortcutForAction("workspace.new-worktree"),
        group: "workspace",
        takesFocus: true,
        run: () => capabilities.onCreateWorktree?.(),
      });
    }

    if (capabilities.onOpenContextHandoff && capabilities.hasActiveSession) {
      actions.push({
        id: "action:context-handoff",
        kind: "action",
        title: "换 Agent / 上下文交接",
        subtitle: "将当前终端上下文交接到新会话或其他 Agent",
        keywords: ["handoff", "context", "交接", "换 agent", "agent"],
        icon: "arrow-left-right",
        shortcutAction: "workspace.context-handoff",
        shortcutHint: formatShortcutForAction("workspace.context-handoff"),
        group: "workspace",
        takesFocus: true,
        run: () => capabilities.onOpenContextHandoff?.(),
      });
    }

    if (capabilities.onOpenDiff && capabilities.activeProjectId) {
      actions.push({
        id: "action:open-diff",
        kind: "action",
        title: "打开变更 Diff",
        subtitle: "在右侧面板查看当前工作区的 Git 变更与 Diff",
        keywords: ["diff", "changes", "git", "变更", "改动"],
        icon: "file-diff",
        group: "workspace",
        takesFocus: true,
        run: () => capabilities.onOpenDiff?.(),
      });
    }

    if (capabilities.onOpenPreviewFileSearch && capabilities.activeProjectPath) {
      actions.push({
        id: "action:preview-open-file",
        kind: "action",
        title: "在右侧预览中快速搜索文件",
        subtitle: "打开右侧面板文件与内容快速搜索",
        keywords: ["open file", "preview", "search", "文件", "搜索"],
        icon: "file-search",
        shortcutAction: "preview.open-file",
        shortcutHint: formatShortcutForAction("preview.open-file"),
        group: "workspace",
        takesFocus: true,
        run: () => capabilities.onOpenPreviewFileSearch?.(),
      });
    }

    if (capabilities.onToggleWorktreeRail) {
      actions.push({
        id: "action:toggle-worktree-rail",
        kind: "action",
        title: capabilities.worktreeRailCollapsed
          ? "展开 Worktree 侧栏"
          : "收起 Worktree 侧栏",
        subtitle: "切换左侧 Worktree 列表显示状态",
        keywords: ["sidebar", "rail", "worktree", "侧栏", "展开", "收起"],
        icon: "panel-left",
        shortcutAction: "workspace.toggle-worktree-rail",
        shortcutHint: formatShortcutForAction("workspace.toggle-worktree-rail"),
        group: "workspace",
        run: () => capabilities.onToggleWorktreeRail?.(),
      });
    }

    if (capabilities.onCreateSession && capabilities.activeProjectId) {
      actions.push({
        id: "action:new-session",
        kind: "action",
        title: "新建终端会话",
        subtitle: capabilities.activeProjectName
          ? `在 ${capabilities.activeProjectName} 中启动新终端`
          : "在当前工作区启动新终端",
        keywords: ["new terminal", "session", "新建终端", "终端"],
        icon: "terminal",
        group: "workspace",
        takesFocus: true,
        run: () => capabilities.onCreateSession?.(),
      });
    }

    if (capabilities.activeProjectPath) {
      const targetPath = capabilities.activeProjectPath;
      actions.push({
        id: "action:copy-workspace-path",
        kind: "action",
        title: "复制当前工作区路径",
        subtitle: targetPath,
        keywords: ["copy path", "path", "路径", "复制"],
        icon: "copy",
        group: "workspace",
        run: () => input.onCopyText("工作区路径", targetPath),
      });
    }

    if (capabilities.activeBranchName) {
      const targetBranch = capabilities.activeBranchName;
      actions.push({
        id: "action:copy-branch-name",
        kind: "action",
        title: "复制当前分支名",
        subtitle: targetBranch,
        keywords: ["copy branch", "branch", "分支", "复制"],
        icon: "copy",
        group: "workspace",
        run: () => input.onCopyText("分支名", targetBranch),
      });
    }
  } else {
    actions.push({
      id: "action:return-workspace",
      kind: "action",
      title: "返回终端工作区",
      subtitle: "回到主工作区与终端视图",
      keywords: ["terminal", "workspace", "工作区", "终端", "返回"],
      icon: "terminal",
      group: "navigation",
      takesFocus: true,
      run: () => input.onReturnToWorkspace(),
    });
  }

  if (input.onSelectConnection && input.connections.length > 1) {
    for (const connection of input.connections) {
      if (connection.id === input.activeConnectionId) {
        continue;
      }
      actions.push({
        id: `action:switch-connection:${connection.id}`,
        kind: "action",
        title: `切换电脑连接：${connection.name}`,
        subtitle: connection.url,
        keywords: [
          "connection",
          "switch",
          "computer",
          "切换电脑",
          "连接",
          connection.name,
          connection.url,
        ],
        icon: "monitor",
        group: "connection",
        disabled: connection.available === false,
        takesFocus: true,
        run: () => input.onSelectConnection?.(connection.id),
      });
    }
  }

  actions.push(
    {
      id: "action:open-suiji",
      kind: "action",
      title: "打开随记",
      subtitle: "查看或记录随记待办与上下文",
      keywords: ["suiji", "notes", "随记", "待办"],
      icon: "notebook",
      group: "navigation",
      takesFocus: true,
      run: () => input.onOpenSuiji(),
    },
    {
      id: "action:open-daily-overview",
      kind: "action",
      title: "打开每日大盘",
      subtitle: "查看 AI 每日数据异常分析、失败或受阻定时任务与未闭环问题",
      keywords: ["daily", "overview", "dashboard", "每日大盘", "大盘", "异常"],
      icon: "monitor",
      group: "navigation",
      takesFocus: true,
      run: () => input.onOpenDailyOverview(),
    },
    {
      id: "action:open-scheduled-tasks",
      kind: "action",
      title: "打开定时任务",
      subtitle: "查看和管理后台定时任务",
      keywords: ["scheduled", "tasks", "cron", "定时任务"],
      icon: "calendar",
      group: "navigation",
      takesFocus: true,
      run: () => input.onOpenScheduledTasks(),
    },
    {
      id: "action:open-shortcuts",
      kind: "action",
      title: "查看快捷键设置",
      subtitle: "打开设置 → 快捷键总览",
      keywords: ["shortcuts", "keybindings", "keyboard", "快捷键", "设置"],
      icon: "keyboard",
      group: "navigation",
      takesFocus: true,
      run: () => input.onOpenSettings("shortcuts"),
    },
    {
      id: "action:open-settings",
      kind: "action",
      title: "打开全局设置",
      subtitle: "外观、连接、快捷键与运行态配置",
      keywords: ["settings", "preferences", "设置"],
      icon: "settings",
      group: "navigation",
      takesFocus: true,
      run: () => input.onOpenSettings("appearance"),
    },
  );

  const scored = actions
    .map((action, index) => ({
      action,
      index,
      score: scoreCommandQuery(input.query, action.title, [
        action.subtitle,
        ...action.keywords,
      ]),
    }))
    .filter((entry) => entry.score > 0);

  if (input.query.trim()) {
    scored.sort(
      (left, right) => right.score - left.score || left.index - right.index,
    );
  }

  return scored.map((entry) => entry.action);
}
