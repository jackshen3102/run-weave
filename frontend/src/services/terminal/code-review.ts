import type { CodeReviewDetail, CodeReviewKind, CodeReviewPage, CodeReviewRun, CreateCodeReviewRequest, PlanReviewCandidatesResponse } from "@runweave/shared/terminal/code-review";
import { requestBlob, requestJson } from "../http";
const sessionPath = (id: string) => `/api/terminal/session/${encodeURIComponent(id)}/code-reviews`;
export function createCodeReview(apiBase: string, token: string, id: string, request: CreateCodeReviewRequest): Promise<CodeReviewRun> {
  return requestJson(apiBase, sessionPath(id), { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(request) });
}
export function listCodeReviews(apiBase: string, token: string, id: string, signal?: AbortSignal, before?: string, kind?: CodeReviewKind, panelId?: string | null): Promise<CodeReviewPage> {
  const params = new URLSearchParams();
  if (before) params.set("before", before);
  if (kind) params.set("kind", kind);
  if (panelId && panelId !== "default") params.set("panelId", panelId);
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  return requestJson(apiBase, `${sessionPath(id)}${suffix}`, { headers: { Authorization: `Bearer ${token}` }, signal });
}
export function getPlanReviewCandidates(apiBase: string, token: string, id: string, signal?: AbortSignal): Promise<PlanReviewCandidatesResponse> {
  return requestJson(apiBase, `${sessionPath(id)}/plan-candidates`, { headers: { Authorization: `Bearer ${token}` }, signal });
}
export function getCodeReview(apiBase: string, token: string, id: string, signal?: AbortSignal): Promise<CodeReviewDetail> {
  return requestJson(apiBase, `/api/terminal/code-reviews/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${token}` }, signal });
}
export function closeCodeReview(apiBase: string, token: string, id: string): Promise<CodeReviewRun> {
  return requestJson(apiBase, `/api/terminal/code-reviews/${encodeURIComponent(id)}/close`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` },
  });
}
export function getCodeReviewArtifact(apiBase: string, token: string, id: string, artifactId: string): Promise<Blob> {
  return requestBlob(apiBase, `/api/terminal/code-reviews/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(artifactId)}`, { headers: { Authorization: `Bearer ${token}` } });
}
