import { useEffect, useState } from "react";
import { useMemoizedFn } from "ahooks";
import type { ResolvedAgentProfile } from "@runweave/shared/agent-profiles";
import type { CodeReviewRun } from "@runweave/shared/terminal/code-review";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from "../../ui/dialog";
import { Button } from "../../ui/button";
import {
  FOLLOW_INSTANCE_DEFAULT_OPTION,
  isReviewerSelectionValid,
  resolveReviewerSelectionPayload,
  ReviewerStrategyPicker,
  type ReviewerSelectionPayload,
} from "./reviewer-strategy-picker";

export function CodeReviewLaunchDialog({
  open,
  onOpenChange,
  profiles,
  defaultProfileId,
  codeReviewHeterogeneous = false,
  latestReview,
  reviewAgain,
  pending,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  profiles: ResolvedAgentProfile[];
  defaultProfileId: string | null;
  codeReviewHeterogeneous?: boolean;
  latestReview?: CodeReviewRun;
  reviewAgain: boolean;
  pending: boolean;
  onConfirm: (options?: ReviewerSelectionPayload) => Promise<void>;
}) {
  const [selected, setSelected] = useState<string>(FOLLOW_INSTANCE_DEFAULT_OPTION);

  useEffect(() => {
    if (open) {
      setSelected(FOLLOW_INSTANCE_DEFAULT_OPTION);
    }
  }, [open]);

  const canSubmit = !pending && isReviewerSelectionValid(selected, profiles);

  const handleSubmit = useMemoizedFn(async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    await onConfirm(resolveReviewerSelectionPayload(selected));
    onOpenChange(false);
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        data-testid="code-review-launch-dialog"
        className="max-h-[85vh] overflow-auto"
      >
        <DialogTitle>
          {reviewAgain ? "重新发起独立代码 Review" : "发起独立代码 Review"}
        </DialogTitle>
        <form className="grid gap-3 text-sm" onSubmit={handleSubmit}>
          <p className="text-xs text-slate-400">
            选择执行冻结快照与用户目标审查的 Reviewer 策略或预设：
          </p>
          <ReviewerStrategyPicker
            selected={selected}
            onSelect={setSelected}
            profiles={profiles}
            defaultProfileId={defaultProfileId}
            codeReviewHeterogeneous={codeReviewHeterogeneous}
            latestReview={latestReview}
            reviewAgain={reviewAgain}
            pending={pending}
            radioName="code-review-profile"
            ariaLabel="代码 Review 预设"
            testIdPrefix="code-review"
          />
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
              data-testid="confirm-start-code-review"
              disabled={!canSubmit}
            >
              {pending
                ? "启动中…"
                : reviewAgain
                  ? "重新发起 Review"
                  : "发起代码 Review"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
