import { useEffect, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { X } from "lucide-react";
import type { ResolvedAgentProfile } from "@runweave/shared/agent-profiles";
import {
  PLAN_REVIEW_MAX_FILES,
  type CodeReviewRun,
} from "@runweave/shared/terminal/code-review";
import { usePlanReviewCandidates } from "../../../features/terminal/queries/code-review";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { searchTerminalProjectPreviewFiles } from "../../../services/terminal/preview";
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "../../ui/dialog";
import { Button } from "../../ui/button";
import { PlanFileChecklist } from "../session/plan-file-checklist";
import {
  FOLLOW_INSTANCE_DEFAULT_OPTION,
  isReviewerSelectionValid,
  resolveReviewerSelectionPayload,
  ReviewerStrategyPicker,
  type ReviewerSelectionPayload,
} from "./reviewer-strategy-picker";

const SEARCH_DEBOUNCE_MS = 120;

function isMarkdownPath(value: string): boolean {
  return value.trim().toLowerCase().endsWith(".md");
}

function normalizeManualPath(value: string): string {
  return value.trim().replace(/^\.\//, "");
}

function samePathSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((item, index) => item === b[index]);
}

export function PlanReviewLaunchDialog({
  open,
  onOpenChange,
  sessionId,
  projectId,
  profiles,
  defaultProfileId,
  codeReviewHeterogeneous = false,
  latestPlanReview,
  pending,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string | null;
  projectId: string | null;
  profiles: readonly ResolvedAgentProfile[];
  defaultProfileId: string | null;
  codeReviewHeterogeneous?: boolean;
  latestPlanReview?: CodeReviewRun;
  pending: boolean;
  onConfirm: (options: ReviewerSelectionPayload & { kind: "plan"; planFilePaths: string[] }) => Promise<void>;
}) {
  const { apiBase, token } = useTerminalRuntime();
  const candidatesQuery = usePlanReviewCandidates(sessionId, open);
  const [selectedReviewer, setSelectedReviewer] = useState<string>(
    FOLLOW_INSTANCE_DEFAULT_OPTION,
  );
  const [selectedPlanPaths, setSelectedPlanPaths] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<string[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [selectionNote, setSelectionNote] = useState<string | null>(null);
  const initializedSelectionRef = useRef(false);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      initializedSelectionRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    setSelectedReviewer(FOLLOW_INSTANCE_DEFAULT_OPTION);
    setSearchQuery("");
    setSearchResults([]);
    setSearchError(null);
    setSelectionNote(null);
    if (
      latestPlanReview?.caseStatus === "open" &&
      latestPlanReview.planFilePaths?.length
    ) {
      setSelectedPlanPaths(latestPlanReview.planFilePaths);
      initializedSelectionRef.current = true;
    } else {
      setSelectedPlanPaths([]);
      initializedSelectionRef.current = false;
    }
  }, [open, latestPlanReview?.reviewId, latestPlanReview?.caseStatus, latestPlanReview?.planFilePaths]);

  useEffect(() => {
    if (!open || initializedSelectionRef.current) return;
    const candidates = candidatesQuery.data?.candidates;
    if (!candidates) return;
    initializedSelectionRef.current = true;
    if (candidates[0]) {
      setSelectedPlanPaths((prev) =>
        prev.length > 0 ? prev : [candidates[0]!.relativePath],
      );
    }
  }, [open, candidatesQuery.data?.candidates]);

  const effectiveProjectId = candidatesQuery.data?.projectId ?? projectId;

  useEffect(() => {
    if (!open || !effectiveProjectId) {
      setSearchResults([]);
      setSearching(false);
      setSearchError(null);
      return;
    }
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setSearchResults([]);
      setSearching(false);
      setSearchError(null);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    setSearchError(null);
    const timer = window.setTimeout(() => {
      void searchTerminalProjectPreviewFiles(apiBase, token, effectiveProjectId, {
        query: trimmed,
        limit: 40,
        signal: controller.signal,
      })
        .then((response) => {
          if (controller.signal.aborted) return;
          const markdownPaths = response.items
            .map((item) => item.path)
            .filter(isMarkdownPath);
          setSearchResults(markdownPaths);
          setSearching(false);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setSearchResults([]);
          setSearching(false);
          setSearchError(error instanceof Error ? error.message : String(error));
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [apiBase, effectiveProjectId, open, searchQuery, token]);

  const togglePlanPath = useMemoizedFn((relativePath: string) => {
    initializedSelectionRef.current = true;
    setSelectionNote(null);
    setSelectedPlanPaths((prev) => {
      if (prev.includes(relativePath)) {
        return prev.filter((item) => item !== relativePath);
      }
      if (prev.length >= PLAN_REVIEW_MAX_FILES) {
        setSelectionNote(`单次计划 Review 最多选择 ${PLAN_REVIEW_MAX_FILES} 份 Markdown 文件`);
        return prev;
      }
      return [...prev, relativePath];
    });
  });

  const addManualPath = useMemoizedFn(() => {
    const normalized = normalizeManualPath(searchQuery);
    if (!normalized) return;
    if (!isMarkdownPath(normalized)) {
      setSelectionNote("仅支持选择 .md 结尾的 Markdown 计划文件");
      return;
    }
    if (normalized.startsWith("/")) {
      setSelectionNote("请输入工作区内的相对路径（例如 docs/plans/xxx.md）");
      return;
    }
    initializedSelectionRef.current = true;
    setSelectionNote(null);
    setSelectedPlanPaths((prev) => {
      if (prev.includes(normalized)) return prev;
      if (prev.length >= PLAN_REVIEW_MAX_FILES) {
        setSelectionNote(`单次计划 Review 最多选择 ${PLAN_REVIEW_MAX_FILES} 份 Markdown 文件`);
        return prev;
      }
      return [...prev, normalized];
    });
    setSearchQuery("");
  });

  const candidates = candidatesQuery.data?.candidates ?? [];
  const continuingSamePlan = Boolean(
    latestPlanReview?.caseStatus === "open" &&
      latestPlanReview.reportId &&
      latestPlanReview.planFilePaths?.length &&
      samePathSet(latestPlanReview.planFilePaths, selectedPlanPaths),
  );
  const canSubmit =
    !pending &&
    selectedPlanPaths.length > 0 &&
    isReviewerSelectionValid(selectedReviewer, profiles);

  const handleSubmit = useMemoizedFn(async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    const strategy = resolveReviewerSelectionPayload(selectedReviewer);
    await onConfirm({
      kind: "plan",
      planFilePaths: selectedPlanPaths,
      ...(strategy ?? {}),
    });
    onOpenChange(false);
  });

  const normalizedSearch = normalizeManualPath(searchQuery);
  const canAddManualPath =
    Boolean(normalizedSearch) &&
    isMarkdownPath(normalizedSearch) &&
    !normalizedSearch.startsWith("/") &&
    !searchResults.includes(normalizedSearch) &&
    !selectedPlanPaths.includes(normalizedSearch);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        data-testid="plan-review-launch-dialog"
        className="max-h-[88vh] max-w-xl overflow-auto"
      >
        <DialogTitle>
          {continuingSamePlan ? "重新发起独立计划 Review" : "发起独立计划 Review"}
        </DialogTitle>
        <form className="grid gap-3 text-sm" onSubmit={handleSubmit}>
          <p className="text-xs text-slate-400">
            选中工作区内的 Markdown 计划文件直接审查（即使工作区没有代码改动）；发审时立即冻结当前文本快照，发现 P0/P1 问题自动回传当前终端定位并修复闭环。
          </p>

          <div className="grid gap-2 rounded-lg border border-slate-800 bg-slate-900/60 p-3">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-slate-200">
                选择 Markdown 计划文件（{selectedPlanPaths.length}/{PLAN_REVIEW_MAX_FILES}）
              </span>
              <span className="text-[11px] text-slate-400">复用对话提及与最近计划，也支持搜索任意 .md</span>
            </div>

            {candidatesQuery.isLoading ? (
              <p className="text-xs text-slate-400">正在扫描候选计划文件…</p>
            ) : candidates.length > 0 ? (
              <PlanFileChecklist
                files={candidates}
                selectedPaths={selectedPlanPaths}
                disabled={pending}
                onToggle={togglePlanPath}
              />
            ) : (
              <p className="text-xs text-slate-400">
                未检测到近期计划文件，可在下方搜索工作区内的任意 .md 文件。
              </p>
            )}

            <div className="grid gap-1.5 border-t border-slate-800 pt-2">
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  data-testid="plan-review-file-search"
                  value={searchQuery}
                  disabled={pending}
                  onChange={(event) => {
                    setSelectionNote(null);
                    setSearchQuery(event.target.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && canAddManualPath) {
                      event.preventDefault();
                      addManualPath();
                    }
                  }}
                  placeholder="搜索工作区 .md 文件或输入相对路径（如 docs/plans/xxx.md）"
                  className="min-w-0 flex-1 rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
                />
                {canAddManualPath ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={pending}
                    onClick={addManualPath}
                    className="h-7 shrink-0 text-xs"
                  >
                    添加路径
                  </Button>
                ) : null}
              </div>

              {searching ? (
                <p className="text-[11px] text-slate-400">搜索中…</p>
              ) : searchError ? (
                <p className="text-[11px] text-rose-400">{searchError}</p>
              ) : searchQuery.trim() ? (
                searchResults.length > 0 ? (
                  <div
                    data-testid="plan-review-search-results"
                    className="grid max-h-36 gap-1 overflow-y-auto rounded border border-slate-800 bg-slate-950/70 p-1.5"
                  >
                    {searchResults.map((filePath) => {
                      const checked = selectedPlanPaths.includes(filePath);
                      return (
                        <label
                          key={filePath}
                          className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs text-slate-200 hover:bg-slate-800/70"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={pending}
                            onChange={() => togglePlanPath(filePath)}
                          />
                          <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                            {filePath}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-[11px] text-slate-400">未匹配到工作区内的 .md 文件</p>
                )
              ) : null}
            </div>

            {selectedPlanPaths.length > 0 ? (
              <div
                data-testid="plan-review-selected-files"
                className="flex flex-wrap gap-1.5 border-t border-slate-800 pt-2"
              >
                {selectedPlanPaths.map((filePath) => (
                  <span
                    key={filePath}
                    className="inline-flex max-w-full items-center gap-1 rounded bg-sky-500/15 px-2 py-0.5 font-mono text-[11px] text-sky-200"
                  >
                    <span className="truncate">{filePath}</span>
                    <button
                      type="button"
                      disabled={pending}
                      aria-label={`移除 ${filePath}`}
                      onClick={() => togglePlanPath(filePath)}
                      className="shrink-0 text-sky-300/80 hover:text-sky-100"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            ) : null}

            {selectionNote ? (
              <p className="text-xs text-amber-300">{selectionNote}</p>
            ) : null}
            {candidatesQuery.isError ? (
              <p className="text-xs text-amber-300">
                候选列表读取失败，仍可通过上方搜索或输入相对路径选择 .md 文件。
              </p>
            ) : null}
          </div>

          <div className="grid gap-1.5">
            <span className="text-xs text-slate-400">选择 Reviewer 策略或预设：</span>
            <ReviewerStrategyPicker
              selected={selectedReviewer}
              onSelect={setSelectedReviewer}
              profiles={profiles}
              defaultProfileId={defaultProfileId}
              codeReviewHeterogeneous={codeReviewHeterogeneous}
              latestReview={continuingSamePlan ? latestPlanReview : undefined}
              reviewAgain={continuingSamePlan}
              pending={pending}
              radioName="plan-review-profile"
              ariaLabel="计划 Review 预设"
              testIdPrefix="plan-review"
            />
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={pending}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button
              type="submit"
              data-testid="confirm-start-plan-review"
              disabled={!canSubmit}
            >
              {pending
                ? "启动中…"
                : continuingSamePlan
                  ? "重新发起计划 Review"
                  : "发起计划 Review"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
