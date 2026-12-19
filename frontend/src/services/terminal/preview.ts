import type {
  CreateTerminalVideoPreviewTicketResponse,
  TerminalPreviewBranchChangesResponse,
  TerminalPreviewBranchCommitsResponse,
  TerminalPreviewChangeKind,
  TerminalPreviewDeleteFileRequest,
  TerminalPreviewDeleteFileResponse,
  TerminalPreviewDirectoryResponse,
  TerminalPreviewContentSearchResponse,
  TerminalPreviewFileDiffResponse,
  TerminalPreviewFileResponse,
  TerminalPreviewFileSearchResponse,
  TerminalPreviewFolderSearchResponse,
  TerminalPreviewGitChangesResponse,
  TerminalPreviewRenameFileRequest,
  TerminalPreviewResetChangeRequest,
  TerminalPreviewResetChangeResponse,
  TerminalPreviewSaveFileRequest,
  TerminalPreviewSaveFileResponse,
} from "@runweave/shared/terminal/preview";
import type { TerminalFileLinkRequest, TerminalFileLinkResponse } from "@runweave/shared/terminal/file-link";
import { requestBlob, requestJson, requestVoid } from "../http";

export async function searchTerminalProjectPreviewFiles(
  apiBase: string,
  token: string,
  projectId: string,
  params: { query: string; limit?: number; signal?: AbortSignal },
): Promise<TerminalPreviewFileSearchResponse> {
  const query = new URLSearchParams();
  query.set("q", params.query);
  if (params.limit !== undefined) {
    query.set("limit", String(params.limit));
  }

  return requestJson<TerminalPreviewFileSearchResponse>(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/files/search?${query.toString()}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal: params.signal,
    },
  );
}

export async function searchTerminalProjectPreviewFolders(
  apiBase: string,
  token: string,
  projectId: string,
  params: { query: string; limit?: number; signal?: AbortSignal },
): Promise<TerminalPreviewFolderSearchResponse> {
  const query = new URLSearchParams();
  query.set("q", params.query);
  if (params.limit !== undefined) {
    query.set("limit", String(params.limit));
  }

  return requestJson<TerminalPreviewFolderSearchResponse>(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/folders/search?${query.toString()}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal: params.signal,
    },
  );
}

export async function searchTerminalProjectPreviewContent(
  apiBase: string,
  token: string,
  projectId: string,
  params: { query: string; limit?: number; signal?: AbortSignal },
): Promise<TerminalPreviewContentSearchResponse> {
  const query = new URLSearchParams();
  query.set("q", params.query);
  if (params.limit !== undefined) {
    query.set("limit", String(params.limit));
  }

  return requestJson<TerminalPreviewContentSearchResponse>(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/content/search?${query.toString()}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal: params.signal,
    },
  );
}

export async function refreshTerminalProjectPreviewSearchIndex(
  apiBase: string,
  token: string,
  projectId: string,
): Promise<void> {
  await requestVoid(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/search-index/refresh`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  );
}

export async function getTerminalProjectPreviewFile(
  apiBase: string,
  token: string,
  projectId: string,
  filePath: string,
): Promise<TerminalPreviewFileResponse> {
  const query = new URLSearchParams({ path: filePath });
  return requestJson<TerminalPreviewFileResponse>(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/file?${query.toString()}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  );
}

export async function saveTerminalProjectPreviewFile(
  apiBase: string,
  token: string,
  projectId: string,
  payload: TerminalPreviewSaveFileRequest,
): Promise<TerminalPreviewSaveFileResponse> {
  return requestJson<TerminalPreviewSaveFileResponse>(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/file`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    },
  );
}

export async function deleteTerminalProjectPreviewFile(
  apiBase: string,
  token: string,
  projectId: string,
  payload: TerminalPreviewDeleteFileRequest,
): Promise<TerminalPreviewDeleteFileResponse> {
  return requestJson<TerminalPreviewDeleteFileResponse>(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/file`,
    {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    },
  );
}

export async function renameTerminalProjectPreviewFile(
  apiBase: string,
  token: string,
  projectId: string,
  payload: TerminalPreviewRenameFileRequest,
): Promise<TerminalPreviewFileResponse> {
  return requestJson<TerminalPreviewFileResponse>(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/file/path`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    },
  );
}

export async function resetTerminalProjectPreviewChange(
  apiBase: string,
  token: string,
  projectId: string,
  payload: TerminalPreviewResetChangeRequest,
): Promise<TerminalPreviewResetChangeResponse> {
  return requestJson<TerminalPreviewResetChangeResponse>(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/git-change/reset`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    },
  );
}

export async function getTerminalProjectPreviewAsset(
  apiBase: string,
  token: string,
  projectId: string,
  filePath: string,
  change?: {
    kind: TerminalPreviewChangeKind;
    side: "old" | "new";
    version: string;
    baseOid?: string;
    commitOid?: string;
  },
): Promise<Blob> {
  const query = new URLSearchParams({ path: filePath });
  if (change) {
    query.set("kind", change.kind);
    query.set("side", change.side);
    query.set("version", change.version);
    if (change.baseOid) query.set("baseOid", change.baseOid);
    if (change.commitOid) query.set("commitOid", change.commitOid);
  }
  const resource = change ? "change-asset" : "asset";
  return requestBlob(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/${resource}?${query.toString()}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  );
}

export async function getTerminalProjectPreviewGitChanges(
  apiBase: string,
  token: string,
  projectId: string,
): Promise<TerminalPreviewGitChangesResponse> {
  return requestJson<TerminalPreviewGitChangesResponse>(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/git-changes`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  );
}

export async function getTerminalProjectPreviewGitBranchChanges(
  apiBase: string,
  token: string,
  projectId: string,
): Promise<TerminalPreviewBranchChangesResponse> {
  return requestJson<TerminalPreviewBranchChangesResponse>(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/git-branch-changes`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  );
}

export async function getTerminalProjectPreviewGitBranchCommits(
  apiBase: string,
  token: string,
  projectId: string,
  params?: { commitOid?: string },
): Promise<TerminalPreviewBranchCommitsResponse> {
  const query = new URLSearchParams();
  if (params?.commitOid) {
    query.set("commitOid", params.commitOid);
  }
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return requestJson<TerminalPreviewBranchCommitsResponse>(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/git-branch-commits${suffix}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  );
}

export async function getTerminalProjectPreviewFileDiff(
  apiBase: string,
  token: string,
  projectId: string,
  params: {
    path: string;
    kind: TerminalPreviewChangeKind;
    baseOid?: string;
    commitOid?: string;
  },
): Promise<TerminalPreviewFileDiffResponse> {
  const query = new URLSearchParams({
    path: params.path,
    kind: params.kind,
  });
  if (params.baseOid) query.set("baseOid", params.baseOid);
  if (params.commitOid) query.set("commitOid", params.commitOid);
  return requestJson<TerminalPreviewFileDiffResponse>(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/file-diff?${query.toString()}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  );
}

export async function listTerminalProjectPreviewDirectory(
  apiBase: string,
  token: string,
  projectId: string,
  params: { path?: string; limit?: number },
): Promise<TerminalPreviewDirectoryResponse> {
  const query = new URLSearchParams();
  if (params.path) {
    query.set("path", params.path);
  }
  if (params.limit !== undefined) {
    query.set("limit", String(params.limit));
  }

  return requestJson<TerminalPreviewDirectoryResponse>(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/directory?${query.toString()}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  );
}

export function resolveTerminalPreviewFileLink(
  apiBase: string, token: string, projectId: string,
  request: TerminalFileLinkRequest, signal?: AbortSignal,
): Promise<TerminalFileLinkResponse> {
  return requestJson<TerminalFileLinkResponse>(apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/resolve-link`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(request), signal,
    });
}

export function getTerminalVideoPreviewTicket(apiBase: string, token: string, projectId: string, path: string, signal?: AbortSignal): Promise<CreateTerminalVideoPreviewTicketResponse> {
  return requestJson(apiBase, `/api/terminal/project/${encodeURIComponent(projectId)}/preview/video-ticket`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ path }), signal,
  });
}

export function getTerminalProjectPreviewPdf(
  apiBase: string,
  token: string,
  projectId: string,
  filePath: string,
  options?: {
    signal?: AbortSignal;
    change?: {
      kind: TerminalPreviewChangeKind;
      side: "old" | "new";
      version: string;
      baseOid?: string;
      commitOid?: string;
    };
  },
): Promise<Blob> {
  const query = new URLSearchParams({ path: filePath });
  const change = options?.change;
  if (change) {
    query.set("kind", change.kind);
    query.set("side", change.side);
    query.set("version", change.version);
    if (change.baseOid) query.set("baseOid", change.baseOid);
    if (change.commitOid) query.set("commitOid", change.commitOid);
  }
  const resource = change ? "change-pdf" : "pdf";
  return requestBlob(
    apiBase,
    `/api/terminal/project/${encodeURIComponent(projectId)}/preview/${resource}?${query.toString()}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: options?.signal,
    },
  );
}
