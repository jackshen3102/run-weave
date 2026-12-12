import type { QualityIssue } from "@runweave/shared/quality-workflow";

export interface RecentQualityFault {
  receiveId: number;
  at: string;
  receivedAt: string;
  action: string;
  stage: string;
  failureCode: string | null;
  projectId: string | null;
  sourceRevision: string | null;
  buildId: string | null;
  groupKey: string | null;
  status: number | null;
}

export interface ActiveEvolutionIssueRef {
  fingerprint: string;
  failureClass: string;
  rootCauseKey: string;
  title: string;
  lastSeenAt: string;
}

export function normalizeToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "unknown" || lower === "unassigned" || lower === "none" || lower === "null") {
    return null;
  }
  return trimmed;
}

// Versions and builds identify individual observations, not separate dashboard groups.
export function classifyObservation(
  issue: QualityIssue,
  faults: readonly RecentQualityFault[],
  activeIssues: readonly ActiveEvolutionIssueRef[],
) {
  const parts = issue.groupKey.split("|");
  const project = normalizeToken(parts[1]);
  const action = normalizeToken(parts[2]);
  const code = normalizeToken(parts.length === 1 ? issue.groupKey : parts[4])?.toLowerCase();
  const revision = normalizeToken(parts[5]);
  const build = normalizeToken(parts[6]);
  const qualifiers = parts.slice(7);
  const label = [parts[4] || issue.groupKey, action, parts[3], ...qualifiers].filter(Boolean).join(" · ");
  const since = Date.parse(issue.lastAt);
  const reasons: string[] = [];
  if (!Number.isFinite(since) || (!action && !code)) {
    return { status: "review" as const, label, reasons: ["缺少有效时间或故障标识"] };
  }
  let matched = 0;
  let uncertain = 0;
  let latest = "";
  for (const ev of faults) {
    if (Math.max(Date.parse(ev.at) || 0, Date.parse(ev.receivedAt) || 0) <= since) continue;
    if (ev.groupKey !== issue.groupKey) {
      if (code ? ev.failureCode?.toLowerCase() !== code && ev.action !== issue.groupKey : ev.action !== action) continue;
      if ((action && action !== ev.action) || (project && ev.projectId && ev.projectId !== project)) continue;
      // A similar symptom alone neither proves recurrence nor justifies closing the issue.
      if (!action || !code || ev.groupKey || qualifiers.length ||
          (project && project !== ev.projectId) || (revision && revision !== ev.sourceRevision) ||
          (build && build !== ev.buildId)) {
        uncertain++;
        continue;
      }
    }
    matched++;
    if (ev.receivedAt > latest) latest = ev.receivedAt;
  }
  if (matched) reasons.push(`近 7 日匹配 ${matched} 条故障（最新 ${latest}）`);
  let recurring = matched > 0;
  for (const evo of activeIssues) {
    if (Date.parse(evo.lastSeenAt) <= since) continue;
    const root = evo.rootCauseKey.toLowerCase();
    const id = issue.issueId.toLowerCase();
    const direct = root === issue.groupKey.toLowerCase() || evo.failureClass === issue.groupKey ||
      (id && (root.includes(id) || evo.fingerprint.toLowerCase().includes(id)));
    const sameCode = code && evo.failureClass.toLowerCase() === code;
    if (direct || (sameCode && action === "backend_incident" && !project && !build && !revision &&
        !qualifiers.length && root === `be-log:${code}`)) {
      recurring = true;
      reasons.push(`匹配活跃问题 ${evo.fingerprint}（${evo.lastSeenAt}）`);
      break;
    }
    if (code && (sameCode || root.includes(code) || evo.title.toLowerCase().includes(code))) uncertain++;
  }
  if (uncertain) reasons.push(`${uncertain} 条相似证据无法确认同一故障`);
  const status = recurring ? "recurring" : uncertain ? "review" : "closable";
  return { status, label, reasons } as const;
}
