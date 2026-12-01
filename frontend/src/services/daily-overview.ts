import type {
  DailyAiAnalysisSnapshot,
  DailyOverviewResponse,
  DailyOverviewWindowHours,
  TriggerDailyAiAnalysisRequest,
} from "@runweave/shared/daily-overview";
import type {
  CreateQualityIssueHandoffRequest,
  CreateQualityIssueHandoffResponse,
} from "@runweave/shared/quality-workflow";
import { requestJson } from "./http";

export function fetchDailyOverview(
  apiBase: string,
  token: string,
  windowHours: DailyOverviewWindowHours,
  signal?: AbortSignal,
): Promise<DailyOverviewResponse> {
  return requestJson<DailyOverviewResponse>(
    apiBase,
    `/api/daily-overview?windowHours=${windowHours}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    },
  );
}

export function triggerDailyOverviewAiAnalysis(
  apiBase: string,
  token: string,
  payload: TriggerDailyAiAnalysisRequest,
  signal?: AbortSignal,
): Promise<DailyAiAnalysisSnapshot> {
  return requestJson<DailyAiAnalysisSnapshot>(
    apiBase,
    "/api/daily-overview/analyze",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal,
    },
  );
}

export function handoffQualityIssue(
  apiBase: string,
  token: string,
  issueId: string,
  payload: CreateQualityIssueHandoffRequest,
  signal?: AbortSignal,
): Promise<CreateQualityIssueHandoffResponse> {
  return requestJson<CreateQualityIssueHandoffResponse>(
    apiBase,
    `/api/quality-workflow/issues/${encodeURIComponent(issueId)}/handoff`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal,
    },
  );
}
