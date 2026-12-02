import type { AgentProviderId } from "../agent-providers";
import type { AppHomeBranchStatus } from "./runtime/session";

const CHILD_PROJECT_ID_PREFIX = "wt";

export interface TerminalProjectContextBranchStatus
  extends Omit<AppHomeBranchStatus, "terminalSessionId" | "cwd"> {
  projectId: string;
  path: string | null;
  head: string | null;
}

export interface TerminalProjectContextBranchStatusRequest {
  projectIds: string[];
}

export interface TerminalProjectContextBranchStatusResponse {
  statuses: TerminalProjectContextBranchStatus[];
}

export type TerminalProjectContextAvailability =
  | "available"
  | "path_unavailable"
  | "missing";

export interface TerminalProjectContextListItem {
  projectId: string;
  parentProjectId: string;
  name: string;
  branch: string | null;
  head: string | null;
  path: string | null;
  isPrimary: boolean;
  pinned: boolean;
  pinOrder: number | null;
  availability: TerminalProjectContextAvailability;
}

export interface TerminalWorktreeCleanupWarning {
  devSessionId: string | null;
  message: string;
}

export interface TerminalWorktreeDeletionResult {
  cleanupWarnings: TerminalWorktreeCleanupWarning[];
}

export interface ParsedTerminalChildProjectId {
  parentProjectId: string;
  worktreeName: string;
}

function encodeBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function decodeBase64Url(value: string): string | null {
  if (!value || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    return null;
  }
  const paddingLength = (4 - (value.length % 4)) % 4;
  try {
    const binary = atob(
      value.replaceAll("-", "+").replaceAll("_", "/") +
        "=".repeat(paddingLength),
    );
    const bytes = Uint8Array.from(binary, (character) =>
      character.charCodeAt(0),
    );
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function normalizeWorktreeName(value: string): string {
  return value.normalize("NFC");
}

function isValidWorktreeName(value: string): boolean {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes("\0")
  );
}

export function buildTerminalChildProjectId(
  parentProjectId: string,
  worktreeName: string,
): string {
  const normalizedParentProjectId = parentProjectId.trim();
  const normalizedWorktreeName = normalizeWorktreeName(worktreeName);
  if (
    !normalizedParentProjectId ||
    !isValidWorktreeName(normalizedWorktreeName)
  ) {
    throw new Error("Parent project ID and Worktree name are required");
  }
  return `${CHILD_PROJECT_ID_PREFIX}:${encodeBase64Url(normalizedParentProjectId)}:${encodeBase64Url(normalizedWorktreeName)}`;
}

export function buildTerminalChildProjectIdPrefix(
  parentProjectId: string,
): string {
  const normalizedParentProjectId = parentProjectId.trim();
  if (!normalizedParentProjectId) {
    throw new Error("Parent project ID is required");
  }
  return `${CHILD_PROJECT_ID_PREFIX}:${encodeBase64Url(normalizedParentProjectId)}:`;
}

export function parseTerminalChildProjectId(
  projectId: string,
): ParsedTerminalChildProjectId | null {
  const segments = projectId.split(":");
  if (segments.length !== 3 || segments[0] !== CHILD_PROJECT_ID_PREFIX) {
    return null;
  }
  const parentProjectId = decodeBase64Url(segments[1] ?? "");
  const decodedWorktreeName = decodeBase64Url(segments[2] ?? "");
  if (!parentProjectId?.trim() || decodedWorktreeName === null) {
    return null;
  }
  const worktreeName = normalizeWorktreeName(decodedWorktreeName);
  if (!isValidWorktreeName(worktreeName)) {
    return null;
  }
  try {
    if (
      buildTerminalChildProjectId(parentProjectId, worktreeName) !== projectId
    ) {
      return null;
    }
  } catch {
    return null;
  }
  return { parentProjectId, worktreeName };
}

export function isTerminalChildProjectIdLike(projectId: string): boolean {
  return projectId.startsWith(`${CHILD_PROJECT_ID_PREFIX}:`);
}

export function resolveTerminalParentProjectId(projectId: string): string {
  return parseTerminalChildProjectId(projectId)?.parentProjectId ?? projectId;
}

export type WorktreeGovernanceBucket =
  | "pinned"
  | "active"
  | "idle_hot_slot"
  | "cleanable_merged"
  | "cleanable_stale"
  | "dirty_abandoned";

export type WorktreePrState =
  | "open"
  | "merged"
  | "closed"
  | "none"
  | "unknown";

export interface WorktreeGovernancePolicy {
  autoReclaimEnabled: boolean;
  maxIdleWorktrees: number;
  mergedGraceMinutes: number;
  maxUnpinnedSoftLimit: number;
  deleteMergedLocalBranches: boolean;
  autoPruneMetadata: boolean;
  staleDays: number;
  autoCleanupStaleArtifacts: boolean;
}

export const DEFAULT_WORKTREE_GOVERNANCE_POLICY: WorktreeGovernancePolicy = {
  autoReclaimEnabled: true,
  maxIdleWorktrees: 1,
  mergedGraceMinutes: 10,
  maxUnpinnedSoftLimit: 3,
  deleteMergedLocalBranches: true,
  autoPruneMetadata: true,
  staleDays: 7,
  autoCleanupStaleArtifacts: false,
};

export interface WorktreeGovernanceItem {
  projectId: string;
  name: string;
  branch: string | null;
  head: string | null;
  pinned: boolean;
  bucket: WorktreeGovernanceBucket;
  isDirty: boolean;
  dirtyPreviewFiles: string[];
  changedFilesCount: number;
  untrackedFilesCount: number;
  mergedIntoBase: boolean | null;
  prState: WorktreePrState;
  prNumber: number | null;
  prUrl: string | null;
  runningAgentCount: number;
  terminalCount: number;
  lastActivityAt: string | null;
  diskUsageBytes: number | null;
  canSafeDelete: boolean;
  canForceDeleteWithConfirm: boolean;
  canRecycle: boolean;
  canShareParallel: boolean;
  blockReason: string | null;
}

export interface PrunableWorktreeRecord {
  worktreePath: string;
  branch: string | null;
  reason: string;
}

export interface WorktreeGovernanceResponse {
  parentProjectId: string;
  baseRef: string | null;
  generatedAt: string;
  items: WorktreeGovernanceItem[];
  prunable: PrunableWorktreeRecord[];
  policy: WorktreeGovernancePolicy;
}

export interface BatchCleanupWorktreesRequest {
  operationId: string;
  childProjectIds: string[];
  forceConfirmedProjectIds?: string[];
  deleteMergedLocalBranches?: boolean;
  pruneMetadata?: boolean;
}

export interface BatchCleanupWorktreeItemResult {
  childProjectId: string;
  status: "deleted" | "failed";
  branchDeleted?: boolean;
  cleanupWarnings?: TerminalWorktreeCleanupWarning[];
  errorCode?: string;
  message?: string;
}

export interface BatchCleanupWorktreesResponse {
  results: BatchCleanupWorktreeItemResult[];
  prunedCount: number;
}

export interface RecycleWorktreeRequest {
  operationId: string;
  newBranch: string;
  baseRef: string;
  fetchBase?: boolean;
  deletePreviousBranch?: boolean;
  closeIdleTerminals?: boolean;
  runSetup?: boolean;
  approvedSetupRevision?: string;
  launchAgent?: "none" | AgentProviderId;
  launchProfileId?: string;
}

export interface RecycleWorktreeResponse {
  context: TerminalProjectContextListItem;
  previousBranch: string | null;
  previousBranchDeleted: boolean;
  terminalSessionId: string | null;
  setupStatus: "skipped" | "running" | "revision_mismatch_skipped";
}

export interface RecyclableWorktreeSlot {
  childProjectId: string;
  name: string;
  branch: string | null;
  pinned: boolean;
  lastActivityAt: string | null;
  prState: WorktreePrState;
}

export interface ShareableWorktreeContext {
  projectId: string;
  name: string;
  branch: string | null;
  pinned: boolean;
  runningAgentCount: number;
  isDirty: boolean;
}

export interface WorktreeCreatePreviewResponse {
  parentProjectId: string;
  defaultBaseRef: string;
  currentBranch: string | null;
  branches: string[];
  worktreeNames: string[];
  setup: (import("./workspace-service").WorktreeSetupDefinition & {
    revision: string;
    approved: boolean;
  }) | null;
  recyclableSlots?: RecyclableWorktreeSlot[];
  shareableContexts?: ShareableWorktreeContext[];
  unpinnedWorktreeCount?: number;
  maxUnpinnedSoftLimit?: number;
}

export interface CreateWorktreeContextRequest {
  operationId: string;
  name: string;
  branch?: string;
  baseRef?: string;
  checkoutExistingBranch?: boolean;
  runSetup?: boolean;
  approvedSetupRevision?: string;
  launchAgent?: "none" | AgentProviderId;
  launchProfileId?: string;
}

export interface CreateWorktreeContextResponse {
  context: TerminalProjectContextListItem;
  terminalSessionId: string;
  setupStatus: "skipped" | "running" | "revision_mismatch_skipped";
}
