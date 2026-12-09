import { useState } from "react";
import { useMemoizedFn } from "ahooks";
import type { CodeReviewRun } from "@runweave/shared/terminal/code-review";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import { useAgentProfiles } from "../../../features/terminal/queries/agent-profiles";
import {
  selectCodeReviewsForCurrentThread,
  useCodeReviewActionState,
  useCodeReviews,
  useStartCodeReview,
} from "../../../features/terminal/queries/code-review";
import { CodeReviewLaunchDialog } from "./launch-dialog";
import { PlanReviewLaunchDialog } from "./plan-launch-dialog";

function isReviewRunBusy(run?: CodeReviewRun): boolean {
  return Boolean(
    run &&
      (["preparing", "starting", "reviewing"].includes(run.phase) ||
        ["pending", "writing"].includes(run.delivery)),
  );
}

export function useHeaderReviewController({
  loading,
  activeSession,
  activeSessionId,
}: {
  loading: boolean;
  activeSession: TerminalSessionListItem | null;
  activeSessionId: string | null;
}) {
  const startCodeReview = useStartCodeReview(activeSession);
  const agentProfilesQuery = useAgentProfiles();
  const agentProfiles = agentProfilesQuery.data?.profiles ?? [];
  const defaultCodeReviewProfileId =
    agentProfilesQuery.data?.defaultCodeReviewProfileId ?? null;
  const codeReviewHeterogeneous = Boolean(
    agentProfilesQuery.data?.codeReviewHeterogeneous,
  );
  const [reviewDialogOpen, setReviewDialogOpen] = useState(false);
  const [planReviewDialogOpen, setPlanReviewDialogOpen] = useState(false);
  const codeReviewAction = useCodeReviewActionState(activeSessionId, "code");
  const planReviewAction = useCodeReviewActionState(activeSessionId, "plan");
  const codeReviews = useCodeReviews(activeSessionId);
  const { allRuns: allReviewRuns, threadRuns: threadReviewRuns } =
    selectCodeReviewsForCurrentThread(codeReviews.data);
  const latestReview = threadReviewRuns[0] ?? allReviewRuns[0];
  const latestCodeReview = threadReviewRuns.find(
    (run) => (run.kind ?? "code") === "code",
  );
  const latestPlanReview = threadReviewRuns.find((run) => run.kind === "plan");
  const reviewAgain =
    latestCodeReview?.caseStatus === "open" && Boolean(latestCodeReview.reportId);
  const planReviewAgain =
    latestPlanReview?.caseStatus === "open" && Boolean(latestPlanReview.reportId);
  const canStartCodeReview = Boolean(
    !loading &&
      activeSession &&
      !codeReviewAction?.pending &&
      !isReviewRunBusy(latestCodeReview),
  );
  const canStartPlanReview = Boolean(
    !loading &&
      activeSession &&
      !planReviewAction?.pending &&
      !isReviewRunBusy(latestPlanReview),
  );
  const openCodeReviewDialog = useMemoizedFn(() => setReviewDialogOpen(true));
  const openPlanReviewDialog = useMemoizedFn(() => setPlanReviewDialogOpen(true));

  return {
    latestReview,
    latestCodeReview,
    latestPlanReview,
    reviewAgain,
    planReviewAgain,
    canStartCodeReview,
    canStartPlanReview,
    openCodeReviewDialog,
    openPlanReviewDialog,
    dialogsProps: {
      sessionId: activeSessionId,
      projectId: activeSession?.projectId ?? null,
      profiles: agentProfiles,
      defaultProfileId: defaultCodeReviewProfileId,
      codeReviewHeterogeneous,
      reviewDialogOpen,
      setReviewDialogOpen,
      planReviewDialogOpen,
      setPlanReviewDialogOpen,
      latestCodeReview,
      latestPlanReview,
      reviewAgain,
      codePending: Boolean(codeReviewAction?.pending),
      planPending: Boolean(planReviewAction?.pending),
      onConfirm: startCodeReview,
    },
  };
}

export function HeaderReviewDialogs({
  sessionId,
  projectId,
  profiles,
  defaultProfileId,
  codeReviewHeterogeneous,
  reviewDialogOpen,
  setReviewDialogOpen,
  planReviewDialogOpen,
  setPlanReviewDialogOpen,
  latestCodeReview,
  latestPlanReview,
  reviewAgain,
  codePending,
  planPending,
  onConfirm,
}: ReturnType<typeof useHeaderReviewController>["dialogsProps"]) {
  return (
    <>
      <CodeReviewLaunchDialog
        open={reviewDialogOpen}
        onOpenChange={setReviewDialogOpen}
        profiles={profiles}
        defaultProfileId={defaultProfileId}
        codeReviewHeterogeneous={codeReviewHeterogeneous}
        latestReview={latestCodeReview}
        reviewAgain={reviewAgain}
        pending={codePending}
        onConfirm={onConfirm}
      />
      <PlanReviewLaunchDialog
        open={planReviewDialogOpen}
        onOpenChange={setPlanReviewDialogOpen}
        sessionId={sessionId}
        projectId={projectId}
        profiles={profiles}
        defaultProfileId={defaultProfileId}
        codeReviewHeterogeneous={codeReviewHeterogeneous}
        latestPlanReview={latestPlanReview}
        pending={planPending}
        onConfirm={onConfirm}
      />
    </>
  );
}
