export type TerminalPreviewChangeScope = "working" | "branch" | "commits";
export type TerminalPreviewWritableChangeKind = "staged" | "working";
export type TerminalPreviewChangeKind =
  | TerminalPreviewWritableChangeKind
  | "branch"
  | "commit";

export type TerminalPreviewComparisonUnavailableReason =
  | "not-repository"
  | "shallow-repository"
  | "base-unavailable"
  | "no-merge-base";

export interface TerminalPreviewBranchCommitItem {
  oid: string;
  shortOid: string;
  subject: string;
  authorName: string;
  committedAt: string;
}

export interface TerminalPreviewBranchChangesResponse {
  kind: "git-branch-changes";
  projectId: string;
  projectPath: string;
  repoRoot: string | null;
  state: "ready" | "unavailable";
  reason?: TerminalPreviewComparisonUnavailableReason;
  baseRef?: string;
  baseOid?: string;
  mergeBaseOid?: string;
  headOid?: string;
  files: TerminalPreviewChangeFile[];
}

export interface TerminalPreviewBranchCommitsResponse {
  kind: "git-branch-commits";
  projectId: string;
  projectPath: string;
  repoRoot: string | null;
  state: "ready" | "unavailable";
  reason?: TerminalPreviewComparisonUnavailableReason;
  baseRef?: string;
  mergeBaseOid?: string;
  headOid?: string;
  truncated: boolean;
  commits: TerminalPreviewBranchCommitItem[];
  selectedCommitOid: string | null;
  files: TerminalPreviewChangeFile[];
}
export type TerminalPreviewGitStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "untracked"
  | "unknown";

export type TerminalPreviewBase = "project" | "filesystem";

export interface TerminalPreviewFileSearchItem {
  path: string;
  basename: string;
  dirname: string;
  gitStatus?: TerminalPreviewGitStatus;
  reason: string;
  score: number;
}

export type TerminalPreviewQuickSearchMode = "files" | "content" | "folders";

export interface TerminalPreviewFolderSearchItem {
  path: string;
  basename: string;
  dirname: string;
  score: number;
}

export interface TerminalPreviewContentSearchRange {
  start: number;
  end: number;
}

export interface TerminalPreviewContentSearchItem {
  path: string;
  basename: string;
  dirname: string;
  line: number;
  column: number;
  lineText: string;
  ranges: TerminalPreviewContentSearchRange[];
}

export type TerminalPreviewTreeEntryKind = "directory" | "file";

export interface TerminalPreviewTreeEntry {
  kind: TerminalPreviewTreeEntryKind;
  path: string;
  basename: string;
  dirname: string;
  hasChildren?: boolean;
  sizeBytes?: number;
  mtimeMs?: number;
}

export interface TerminalPreviewDirectoryResponse {
  kind: "directory";
  projectId: string;
  projectPath: string;
  path: string;
  absolutePath: string;
  entries: TerminalPreviewTreeEntry[];
  limit: number;
  truncated: boolean;
}

export type TerminalPrototypeGalleryProjectStatus =
  | "available"
  | "project-path-missing"
  | "prototype-root-missing"
  | "prototype-root-unavailable";

export type TerminalPrototypeGallerySource =
  | "prototypes"
  | "architecture-flows";

export interface TerminalPrototypeGalleryItem {
  projectId: string;
  source: TerminalPrototypeGallerySource;
  slug: string;
  title: string;
  entry: "index.html" | null;
  files: string[];
}

export interface TerminalPrototypeGalleryProject {
  projectId: string;
  name: string;
  path: string | null;
  status: TerminalPrototypeGalleryProjectStatus;
  prototypes: TerminalPrototypeGalleryItem[];
}

export interface TerminalPrototypeGalleryResponse {
  projects: TerminalPrototypeGalleryProject[];
}

export interface CreateTerminalPrototypePreviewTicketResponse {
  path: string;
  expiresIn: number;
}

export interface CreateTerminalHtmlPreviewTicketResponse {
  path: string;
  expiresIn: number;
}

export interface CreateTerminalHtmlPreviewTicketRequest {
  path: string;
  changeKind?: TerminalPreviewChangeKind;
  version?: string;
  baseOid?: string;
  commitOid?: string;
}

export interface TerminalPreviewFileSearchResponse {
  kind: "file-search";
  projectId: string;
  projectPath: string;
  query: string;
  absoluteInput: boolean;
  items: TerminalPreviewFileSearchItem[];
  truncated: boolean;
}

export interface TerminalPreviewFolderSearchResponse {
  kind: "folder-search";
  projectId: string;
  projectPath: string;
  query: string;
  items: TerminalPreviewFolderSearchItem[];
  truncated: boolean;
}

export interface TerminalPreviewContentSearchResponse {
  kind: "content-search";
  projectId: string;
  projectPath: string;
  query: string;
  items: TerminalPreviewContentSearchItem[];
  truncated: boolean;
}

export interface TerminalPreviewFileResponse {
  kind: "file";
  projectId: string;
  path: string;
  absolutePath: string;
  base: TerminalPreviewBase;
  projectPath: string | null;
  language: string;
  content: string;
  sizeBytes: number;
  mtimeMs: number;
  readonly: boolean;
}

export interface TerminalPreviewSaveFileRequest {
  path: string;
  content: string;
  expectedMtimeMs: number;
  overwrite?: boolean;
}

export interface TerminalPreviewSaveFileResponse extends TerminalPreviewFileResponse {
  readonly: false;
}

export interface TerminalPreviewDeleteFileRequest {
  path: string;
  expectedMtimeMs?: number;
}

export interface TerminalPreviewDeleteFileResponse {
  kind: "file-delete";
  projectId: string;
  path: string;
  absolutePath: string;
}

export interface TerminalPreviewRenameFileRequest {
  path: string;
  nextPath: string;
  expectedMtimeMs?: number;
}

export interface TerminalPreviewResetChangeRequest {
  path: string;
  kind: TerminalPreviewWritableChangeKind;
}

export interface TerminalPreviewResetChangeResponse {
  kind: "git-change-reset";
  projectId: string;
  path: string;
  changeKind: TerminalPreviewWritableChangeKind;
}

export interface TerminalPreviewChangeFile {
  path: string;
  oldPath?: string;
  status: TerminalPreviewGitStatus;
}

export interface TerminalPreviewGitChangesResponse {
  kind: "git-changes";
  projectId: string;
  projectPath: string;
  /** Null only when the project is not in a Git working tree. Other Git errors fail the request. */
  repoRoot: string | null;
  staged: TerminalPreviewChangeFile[];
  working: TerminalPreviewChangeFile[];
}

export interface TerminalPreviewContentSide {
  source: "head" | "index" | "working" | "merge-base" | "commit-parent" | "commit";
  path: string;
  state: "ready" | "missing" | "too-large" | "unsupported" | "read-failed";
  contentKind?: "text" | "image" | "pdf" | "binary";
  sizeBytes?: number;
  mimeType?: string;
  /** Digest of the exact bytes returned by the versioned resource endpoint. */
  version?: string;
}

export interface TerminalPreviewFileDiffRequest {
  path: string;
  kind: TerminalPreviewChangeKind;
  baseOid?: string;
  commitOid?: string;
}

export interface TerminalPreviewFileDiffResponse {
  kind: "file-diff";
  projectId: string;
  projectPath: string;
  repoRoot: string;
  changeKind: TerminalPreviewChangeKind;
  baseOid?: string;
  commitOid?: string;
  path: string;
  absolutePath: string;
  status: TerminalPreviewGitStatus;
  oldContent: string;
  newContent: string;
  oldPath?: string;
  contentKind?: "text" | "image" | "pdf" | "binary";
  diffState?: "available" | "unchanged" | "unavailable";
  oldSide?: TerminalPreviewContentSide;
  newSide?: TerminalPreviewContentSide;
  readonly: true;
}

/** A short-lived, session-bound URL for one current filesystem video. Never persist it. */
export interface CreateTerminalVideoPreviewTicketResponse {
  path: string;
  expiresIn: number;
  mimeType: string;
  sizeBytes: number;
}
