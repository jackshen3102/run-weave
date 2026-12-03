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

const FOLLOW_INSTANCE_DEFAULT_OPTION = "__instance_default__";
const FORCE_HETEROGENEOUS_OPTION = "__force_heterogeneous__";
const BUILTIN_CODEX_OPTION = "__builtin_codex__";
const BUILTIN_AGY_OPTION = "__builtin_agy__";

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
  onConfirm: (options?: {
    profileId?: string;
    provider?: "codex" | "agy";
    heterogeneous?: boolean;
  }) => Promise<void>;
}) {
  const [selected, setSelected] = useState<string>(FOLLOW_INSTANCE_DEFAULT_OPTION);

  useEffect(() => {
    if (open) {
      setSelected(FOLLOW_INSTANCE_DEFAULT_OPTION);
    }
  }, [open]);

  const defaultProfile =
    defaultProfileId
      ? (profiles.find((profile) => profile.id === defaultProfileId) ?? null)
      : null;

  const instanceDefaultDescription = (() => {
    if (reviewAgain && latestReview?.caseStatus === "open") {
      const prevProvider = latestReview.reviewerProvider ?? "codex";
      const prevProfile = latestReview.reviewerProfileId
        ? profiles.find((profile) => profile.id === latestReview.reviewerProfileId)
        : null;
      if (prevProfile) {
        return `延续当前事项 Reviewer：${prevProfile.label}（${prevProfile.provider}）`;
      }
      return `延续当前事项 Reviewer（${prevProvider}）`;
    }
    if (defaultProfile) {
      return `将使用实例默认预设：${defaultProfile.label}（${defaultProfile.provider}）`;
    }
    if (codeReviewHeterogeneous) {
      return "已开启全局异构互审（Codex ↔ AGY），按当前运行会话自动选择异构 Reviewer，缺 AGY 时自动回退 codex";
    }
    return "将使用默认 Codex 配置（codex）";
  })();

  const isBuiltinOption =
    selected === FOLLOW_INSTANCE_DEFAULT_OPTION ||
    selected === FORCE_HETEROGENEOUS_OPTION ||
    selected === BUILTIN_CODEX_OPTION ||
    selected === BUILTIN_AGY_OPTION;
  const selectedProfile = isBuiltinOption
    ? null
    : (profiles.find((profile) => profile.id === selected) ?? null);
  const canSubmit =
    !pending &&
    (isBuiltinOption || selectedProfile?.availability === "available");

  const handleSubmit = useMemoizedFn(async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    if (selected === FOLLOW_INSTANCE_DEFAULT_OPTION) {
      await onConfirm(undefined);
    } else if (selected === FORCE_HETEROGENEOUS_OPTION) {
      await onConfirm({ heterogeneous: true });
    } else if (selected === BUILTIN_CODEX_OPTION) {
      await onConfirm({ provider: "codex" });
    } else if (selected === BUILTIN_AGY_OPTION) {
      await onConfirm({ provider: "agy" });
    } else {
      await onConfirm({ profileId: selected });
    }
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
          <div
            role="radiogroup"
            aria-label="代码 Review 预设"
            className="grid gap-2"
          >
            <label
              data-testid="code-review-option-instance-default"
              className={[
                "grid cursor-pointer gap-1 rounded-lg border px-3 py-2.5 transition-colors",
                selected === FOLLOW_INSTANCE_DEFAULT_OPTION
                  ? "border-sky-500 bg-sky-500/10"
                  : "border-slate-800 bg-slate-900/60 hover:border-slate-700",
              ].join(" ")}
            >
              <div className="flex items-center gap-2">
                <input
                  type="radio"
                  name="code-review-profile"
                  value={FOLLOW_INSTANCE_DEFAULT_OPTION}
                  checked={selected === FOLLOW_INSTANCE_DEFAULT_OPTION}
                  disabled={pending}
                  onChange={() => setSelected(FOLLOW_INSTANCE_DEFAULT_OPTION)}
                />
                <span className="font-medium text-slate-100">
                  跟随实例默认策略
                </span>
                <span className="rounded bg-sky-500/20 px-1.5 py-0.5 text-[11px] text-sky-300">
                  默认
                </span>
              </div>
              <p className="pl-6 text-xs text-slate-300">
                {instanceDefaultDescription}
              </p>
            </label>

            <label
              data-testid="code-review-option-force-heterogeneous"
              className={[
                "grid cursor-pointer gap-1 rounded-lg border px-3 py-2.5 transition-colors",
                selected === FORCE_HETEROGENEOUS_OPTION
                  ? "border-sky-500 bg-sky-500/10"
                  : "border-slate-800 bg-slate-900/60 hover:border-slate-700",
              ].join(" ")}
            >
              <div className="flex items-center gap-2">
                <input
                  type="radio"
                  name="code-review-profile"
                  value={FORCE_HETEROGENEOUS_OPTION}
                  checked={selected === FORCE_HETEROGENEOUS_OPTION}
                  disabled={pending}
                  onChange={() => setSelected(FORCE_HETEROGENEOUS_OPTION)}
                />
                <span className="font-medium text-slate-100">
                  本轮强制异构（Codex ↔ AGY）
                </span>
              </div>
              <p className="pl-6 text-xs text-slate-300">
                Codex 写由裸 AGY 审、AGY 写由裸 Codex 审；目标 CLI 不可用或来源非 Codex/AGY 时严格报错，不回退自审
              </p>
            </label>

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
                selected === BUILTIN_CODEX_OPTION
                  ? "border-sky-500 bg-sky-500/10"
                  : "border-slate-800 bg-slate-900/60 hover:border-slate-700",
              ].join(" ")}
            >
              <div className="flex items-center gap-2">
                <input
                  type="radio"
                  name="code-review-profile"
                  value={BUILTIN_CODEX_OPTION}
                  checked={selected === BUILTIN_CODEX_OPTION}
                  disabled={pending}
                  onChange={() => setSelected(BUILTIN_CODEX_OPTION)}
                />
                <span className="font-medium text-slate-100">
                  Codex 默认配置
                </span>
                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">
                  codex
                </span>
              </div>
            </label>

            <label
              data-testid="code-review-profile-option-builtin-agy"
              className={[
                "grid cursor-pointer gap-1 rounded-lg border px-3 py-2 transition-colors",
                selected === BUILTIN_AGY_OPTION
                  ? "border-sky-500 bg-sky-500/10"
                  : "border-slate-800 bg-slate-900/60 hover:border-slate-700",
              ].join(" ")}
            >
              <div className="flex items-center gap-2">
                <input
                  type="radio"
                  name="code-review-profile"
                  value={BUILTIN_AGY_OPTION}
                  checked={selected === BUILTIN_AGY_OPTION}
                  disabled={pending}
                  onChange={() => setSelected(BUILTIN_AGY_OPTION)}
                />
                <span className="font-medium text-slate-100">
                  AGY 默认配置
                </span>
                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">
                  agy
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
