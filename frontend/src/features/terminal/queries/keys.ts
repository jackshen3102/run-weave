import type { TerminalPreviewChangeKind } from "@runweave/shared/terminal/preview";

export const terminalQueryKeys = {
  all: (scope: string) => ["connection", scope, "terminal"] as const,
  projects: (scope: string) =>
    [...terminalQueryKeys.all(scope), "projects"] as const,
  projectContexts: (scope: string, parentProjectId: string) =>
    [
      ...terminalQueryKeys.all(scope),
      "project-contexts",
      parentProjectId,
    ] as const,
  projectContextBranchStatuses: (scope: string, parentProjectId: string) =>
    [...terminalQueryKeys.all(scope), "project-context-branch-statuses", parentProjectId] as const,
  worktreeGovernance: (scope: string, parentProjectId: string) =>
    [...terminalQueryKeys.all(scope), "worktree-governance", parentProjectId] as const,
  workspaceServices: (
    scope: string,
    parentProjectId: string,
    projectId: string,
  ) =>
    [
      ...terminalQueryKeys.all(scope),
      "workspace-services",
      parentProjectId,
      projectId,
    ] as const,
  sessions: (scope: string) =>
    [...terminalQueryKeys.all(scope), "sessions"] as const,
  tasks: (scope: string) =>
    [...terminalQueryKeys.all(scope), "tasks"] as const,
  taskDispatchReceipt: (scope: string, taskId: string, dispatchId: string) =>
    [...terminalQueryKeys.tasks(scope), "receipt", taskId, dispatchId] as const,
  preview: (scope: string, projectId: string) =>
    [...terminalQueryKeys.all(scope), "preview", projectId] as const,
  previewFileSearch: (input: {
    scope: string;
    projectId: string;
    query: string;
  }) =>
    [
      ...terminalQueryKeys.preview(input.scope, input.projectId),
      "file-search",
      input.query,
    ] as const,
  previewFile: (input: { scope: string; projectId: string; path: string }) =>
    [
      ...terminalQueryKeys.preview(input.scope, input.projectId),
      "file",
      input.path,
    ] as const,
  previewChanges: (scope: string, projectId: string) =>
    [...terminalQueryKeys.preview(scope, projectId), "changes"] as const,
  previewBranchChanges: (scope: string, projectId: string) =>
    [...terminalQueryKeys.preview(scope, projectId), "branch-changes"] as const,
  previewBranchCommits: (input: {
    scope: string;
    projectId: string;
    commitOid?: string;
  }) =>
    [
      ...terminalQueryKeys.preview(input.scope, input.projectId),
      "branch-commits",
      input.commitOid ?? "",
    ] as const,
  previewDiff: (input: {
    scope: string;
    projectId: string;
    path: string;
    kind: TerminalPreviewChangeKind;
    baseOid?: string;
    commitOid?: string;
  }) =>
    [
      ...terminalQueryKeys.preview(input.scope, input.projectId),
      "diff",
      input.kind,
      input.baseOid ?? input.commitOid ?? "",
      input.path,
    ] as const,
};
