import type { ResolvedAgentProfile } from "@runweave/shared/agent-profiles";
import type { CodeReviewRun } from "@runweave/shared/terminal/code-review";

export const FOLLOW_INSTANCE_DEFAULT_OPTION = "__instance_default__";
export const FORCE_HETEROGENEOUS_OPTION = "__force_heterogeneous__";
export const BUILTIN_CODEX_OPTION = "__builtin_codex__";
export const BUILTIN_AGY_OPTION = "__builtin_agy__";

export type ReviewerSelectionPayload = {
  profileId?: string;
  provider?: "codex" | "agy";
  heterogeneous?: boolean;
};

export function resolveReviewerSelectionPayload(
  selected: string,
): ReviewerSelectionPayload | undefined {
  if (selected === FOLLOW_INSTANCE_DEFAULT_OPTION) return undefined;
  if (selected === FORCE_HETEROGENEOUS_OPTION) return { heterogeneous: true };
  if (selected === BUILTIN_CODEX_OPTION) return { provider: "codex" };
  if (selected === BUILTIN_AGY_OPTION) return { provider: "agy" };
  return { profileId: selected };
}

export function isReviewerSelectionValid(
  selected: string,
  profiles: readonly ResolvedAgentProfile[],
): boolean {
  if (
    selected === FOLLOW_INSTANCE_DEFAULT_OPTION ||
    selected === FORCE_HETEROGENEOUS_OPTION ||
    selected === BUILTIN_CODEX_OPTION ||
    selected === BUILTIN_AGY_OPTION
  ) {
    return true;
  }
  return profiles.find((profile) => profile.id === selected)?.availability === "available";
}

export function ReviewerStrategyPicker({
  selected,
  onSelect,
  profiles,
  defaultProfileId,
  codeReviewHeterogeneous = false,
  latestReview,
  reviewAgain,
  pending,
  radioName,
  ariaLabel,
  testIdPrefix = "code-review",
}: {
  selected: string;
  onSelect: (value: string) => void;
  profiles: readonly ResolvedAgentProfile[];
  defaultProfileId: string | null;
  codeReviewHeterogeneous?: boolean;
  latestReview?: CodeReviewRun;
  reviewAgain: boolean;
  pending: boolean;
  radioName: string;
  ariaLabel: string;
  testIdPrefix?: string;
}) {
  const defaultProfile = defaultProfileId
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

  return (
    <div role="radiogroup" aria-label={ariaLabel} className="grid gap-2">
      <label
        data-testid={`${testIdPrefix}-option-instance-default`}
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
            name={radioName}
            value={FOLLOW_INSTANCE_DEFAULT_OPTION}
            checked={selected === FOLLOW_INSTANCE_DEFAULT_OPTION}
            disabled={pending}
            onChange={() => onSelect(FOLLOW_INSTANCE_DEFAULT_OPTION)}
          />
          <span className="font-medium text-slate-100">跟随实例默认策略</span>
          <span className="rounded bg-sky-500/20 px-1.5 py-0.5 text-[11px] text-sky-300">
            默认
          </span>
        </div>
        <p className="pl-6 text-xs text-slate-300">{instanceDefaultDescription}</p>
      </label>

      <label
        data-testid={`${testIdPrefix}-option-force-heterogeneous`}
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
            name={radioName}
            value={FORCE_HETEROGENEOUS_OPTION}
            checked={selected === FORCE_HETEROGENEOUS_OPTION}
            disabled={pending}
            onChange={() => onSelect(FORCE_HETEROGENEOUS_OPTION)}
          />
          <span className="font-medium text-slate-100">本轮强制异构（Codex ↔ AGY）</span>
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
            data-testid={`${testIdPrefix}-profile-option-${profile.id}`}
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
                name={radioName}
                value={profile.id}
                checked={checked}
                disabled={pending || unavailable}
                onChange={() => onSelect(profile.id)}
              />
              <span className="font-medium text-slate-100">{profile.label}</span>
              <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">
                {profile.provider}
                {profile.model ? ` · ${profile.model}` : ""}
                {profile.reasoningEffort ? ` (${profile.reasoningEffort})` : ""}
              </span>
              {profile.isDefaultCodeReview ? (
                <span className="rounded bg-sky-500/20 px-1.5 py-0.5 text-[11px] text-sky-300">
                  默认预设
                </span>
              ) : null}
            </div>
            {profile.notes ? <p className="pl-6 text-xs text-slate-300">{profile.notes}</p> : null}
            {unavailable && profile.availabilityReason ? (
              <p className="pl-6 text-xs text-amber-300">不可用：{profile.availabilityReason}</p>
            ) : null}
          </label>
        );
      })}

      <label
        data-testid={`${testIdPrefix}-profile-option-builtin-codex`}
        className={[
          "grid cursor-pointer gap-1 rounded-lg border px-3 py-2.5 transition-colors",
          selected === BUILTIN_CODEX_OPTION
            ? "border-sky-500 bg-sky-500/10"
            : "border-slate-800 bg-slate-900/60 hover:border-slate-700",
        ].join(" ")}
      >
        <div className="flex items-center gap-2">
          <input
            type="radio"
            name={radioName}
            value={BUILTIN_CODEX_OPTION}
            checked={selected === BUILTIN_CODEX_OPTION}
            disabled={pending}
            onChange={() => onSelect(BUILTIN_CODEX_OPTION)}
          />
          <span className="font-medium text-slate-100">Codex 默认配置</span>
          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">
            codex
          </span>
        </div>
      </label>

      <label
        data-testid={`${testIdPrefix}-profile-option-builtin-agy`}
        className={[
          "grid cursor-pointer gap-1 rounded-lg border px-3 py-2.5 transition-colors",
          selected === BUILTIN_AGY_OPTION
            ? "border-sky-500 bg-sky-500/10"
            : "border-slate-800 bg-slate-900/60 hover:border-slate-700",
        ].join(" ")}
      >
        <div className="flex items-center gap-2">
          <input
            type="radio"
            name={radioName}
            value={BUILTIN_AGY_OPTION}
            checked={selected === BUILTIN_AGY_OPTION}
            disabled={pending}
            onChange={() => onSelect(BUILTIN_AGY_OPTION)}
          />
          <span className="font-medium text-slate-100">AGY 默认配置</span>
          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">
            agy
          </span>
        </div>
      </label>
    </div>
  );
}
