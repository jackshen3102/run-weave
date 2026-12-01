import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useMemoizedFn } from "ahooks";
import type { DailyOpenQualityIssue } from "@runweave/shared/daily-overview";
import type { QualityIssueHandoffTargetAgent } from "@runweave/shared/quality-workflow";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../components/ui/dialog";
import { handoffQualityIssue } from "../../services/daily-overview";
import { listTerminalProjects } from "../../services/terminal/index";

interface QualityHandoffDialogProps {
  apiBase: string;
  token: string;
  issue: DailyOpenQualityIssue | null;
  onClose: () => void;
  onDelivered: (terminalSessionId: string) => void;
}

const TARGET_AGENTS: { value: QualityIssueHandoffTargetAgent; label: string }[] = [
  { value: "codex", label: "Codex" },
  { value: "agy", label: "Antigravity (agy)" },
  { value: "claude", label: "Claude" },
];

export function QualityHandoffDialog({
  apiBase,
  token,
  issue,
  onClose,
  onDelivered,
}: QualityHandoffDialogProps) {
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [selectedAgent, setSelectedAgent] =
    useState<QualityIssueHandoffTargetAgent>("codex");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const projectsQuery = useQuery({
    queryKey: ["daily-overview", "handoff-projects", apiBase],
    enabled: Boolean(issue && token),
    queryFn: () => listTerminalProjects(apiBase, token),
  });

  useEffect(() => {
    if (!issue) {
      setError(null);
      return;
    }
    const list = projectsQuery.data ?? [];
    if (!selectedProjectId && list.length > 0) {
      const preferred = list.find((p) => p.isDefault) ?? list[0];
      if (preferred) setSelectedProjectId(preferred.projectId);
    }
  }, [issue, projectsQuery.data, selectedProjectId]);

  const handleSubmit = useMemoizedFn(async () => {
    if (!issue || !selectedProjectId || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await handoffQualityIssue(apiBase, token, issue.issueId, {
        operationId: crypto.randomUUID(),
        targetProjectId: selectedProjectId,
        targetAgent: selectedAgent,
        submitPrompt: true,
        allowHypothesis: issue.attribution === "hypothesis",
      });
      onDelivered(res.terminalSessionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "交接终端失败，请重试");
    } finally {
      setSubmitting(false);
    }
  });

  const projects = projectsQuery.data ?? [];

  return (
    <Dialog open={Boolean(issue)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>交接质量问题至新终端修复</DialogTitle>
          <DialogDescription>
            {issue ? `${issue.issueId}：${issue.summary}` : ""}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2 text-sm">
          <div>
            <label
              htmlFor="handoff-project"
              className="mb-1.5 block text-xs font-medium text-muted-foreground"
            >
              目标项目
            </label>
            <select
              id="handoff-project"
              value={selectedProjectId}
              onChange={(e) => setSelectedProjectId(e.target.value)}
              className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
            >
              {projects.length === 0 ? (
                <option value="">暂无已登记项目</option>
              ) : (
                projects.map((p) => (
                  <option key={p.projectId} value={p.projectId}>
                    {p.name} ({p.path})
                  </option>
                ))
              )}
            </select>
          </div>

          <div>
            <label
              htmlFor="handoff-agent"
              className="mb-1.5 block text-xs font-medium text-muted-foreground"
            >
              执行 Agent
            </label>
            <select
              id="handoff-agent"
              value={selectedAgent}
              onChange={(e) =>
                setSelectedAgent(
                  e.target.value as QualityIssueHandoffTargetAgent,
                )
              }
              className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
            >
              {TARGET_AGENTS.map((a) => (
                <option key={a.value} value={a.value}>
                  {a.label}
                </option>
              ))}
            </select>
          </div>

          {error ? (
            <p role="alert" className="text-xs text-rose-400">
              {error}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button
            onClick={() => void handleSubmit()}
            disabled={!selectedProjectId || submitting}
          >
            {submitting ? "正在交接…" : "创建终端并交接"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
