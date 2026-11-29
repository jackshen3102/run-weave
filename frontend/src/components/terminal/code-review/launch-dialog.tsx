import { useEffect, useState } from "react";
import { useMemoizedFn } from "ahooks";
import type { ResolvedAgentProfile } from "@runweave/shared/agent-profiles";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from "../../ui/dialog";
import { Button } from "../../ui/button";

const BUILTIN_DEFAULT_OPTION = "__builtin_codex__";

export function CodeReviewLaunchDialog({
  open,
  onOpenChange,
  profiles,
  defaultProfileId,
  reviewAgain,
  pending,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  profiles: ResolvedAgentProfile[];
  defaultProfileId: string | null;
  reviewAgain: boolean;
  pending: boolean;
  onConfirm: (options?: { profileId?: string }) => Promise<void>;
}) {
  const computeDefaultSelection = () => {
    if (
      defaultProfileId &&
      profiles.some((profile) => profile.id === defaultProfileId)
    ) {
      return defaultProfileId;
    }
    const firstAvailable = profiles.find(
      (profile) => profile.availability === "available",
    );
    return firstAvailable?.id ?? BUILTIN_DEFAULT_OPTION;
  };

  const [selected, setSelected] = useState<string>(computeDefaultSelection);

  useEffect(() => {
    if (open) {
      setSelected(computeDefaultSelection());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, defaultProfileId, profiles]);

  const selectedProfile =
    selected === BUILTIN_DEFAULT_OPTION
      ? null
      : (profiles.find((profile) => profile.id === selected) ?? null);
  const canSubmit =
    !pending &&
    (selected === BUILTIN_DEFAULT_OPTION ||
      selectedProfile?.availability === "available");

  const handleSubmit = useMemoizedFn(async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    await onConfirm(
      selected === BUILTIN_DEFAULT_OPTION ? undefined : { profileId: selected },
    );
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
            选择执行冻结快照与用户目标审查的 Reviewer 预设：
          </p>
          <div
            role="radiogroup"
            aria-label="代码 Review 预设"
            className="grid gap-2"
          >
            {profiles.map((profile) => {
              const unavailable = profile.availability !== "available";
              const checked = selected === profile.id;
              return (
                <label
                  key={profile.id}
                  data-testid={`code-review-profile-option-${profile.id}`}
                  className={[
                    "grid cursor-pointer gap-1 rounded-lg border px-3 py-2.5 transition-colors",
                    checked
                      ? "border-sky-500 bg-sky-500/10"
                      : "border-slate-800 bg-slate-900/60 hover:border-slate-700",
                    unavailable ? "opacity-60" : "",
                  ].join(" ")}
                >
                  <div className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="code-review-profile"
                      value={profile.id}
                      checked={checked}
                      disabled={pending || unavailable}
                      onChange={() => setSelected(profile.id)}
                    />
                    <span className="font-medium text-slate-100">
                      {profile.label}
                    </span>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">
                      {profile.provider}
                      {profile.model ? ` · ${profile.model}` : ""}
                      {profile.reasoningEffort
                        ? ` (${profile.reasoningEffort})`
                        : ""}
                    </span>
                    {profile.isDefaultCodeReview ? (
                      <span className="rounded bg-sky-500/20 px-1.5 py-0.5 text-[11px] text-sky-300">
                        默认预设
                      </span>
                    ) : null}
                  </div>
                  {profile.notes ? (
                    <p className="pl-6 text-xs text-slate-300">
                      {profile.notes}
                    </p>
                  ) : null}
                  {unavailable && profile.availabilityReason ? (
                    <p className="pl-6 text-xs text-amber-300">
                      不可用：{profile.availabilityReason}
                    </p>
                  ) : null}
                </label>
              );
            })}
            <label
              data-testid="code-review-profile-option-builtin-codex"
              className={[
                "grid cursor-pointer gap-1 rounded-lg border px-3 py-2 transition-colors",
                selected === BUILTIN_DEFAULT_OPTION
                  ? "border-sky-500 bg-sky-500/10"
                  : "border-slate-800 bg-slate-900/60 hover:border-slate-700",
              ].join(" ")}
            >
              <div className="flex items-center gap-2">
                <input
                  type="radio"
                  name="code-review-profile"
                  value={BUILTIN_DEFAULT_OPTION}
                  checked={selected === BUILTIN_DEFAULT_OPTION}
                  disabled={pending}
                  onChange={() => setSelected(BUILTIN_DEFAULT_OPTION)}
                />
                <span className="font-medium text-slate-100">
                  Codex 默认配置
                </span>
                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">
                  codex
                </span>
              </div>
            </label>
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
