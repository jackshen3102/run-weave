import type { ResolvedAgentProfile } from "@runweave/shared/agent-profiles";

export function HandoffPostReviewField({
  enabled,
  profileId,
  profiles,
  defaultProfileId,
  onEnabledChange,
  onProfileChange,
}: {
  enabled: boolean;
  profileId: string;
  profiles: ResolvedAgentProfile[];
  defaultProfileId: string | null;
  onEnabledChange: (enabled: boolean) => void;
  onProfileChange: (profileId: string) => void;
}) {
  const defaultReviewProfile = profiles.find(
    (profile) => profile.id === defaultProfileId,
  );

  return (
    <div className="grid gap-1.5 rounded-md border border-slate-800 bg-slate-900/50 p-2.5">
      <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-200">
        <input
          type="checkbox"
          data-testid="handoff-post-review-checkbox"
          checked={enabled}
          onChange={(e) => onEnabledChange(e.target.checked)}
        />
        <span className="font-medium">完成后发起独立 Review</span>
      </label>
      <p className="pl-5 text-[11px] leading-relaxed text-slate-400">
        计划全部实施并验证完后，由目标 Agent 异步发起独立 Review
        并直接结束本轮，不等待结果；中途需要你确认或阻塞时不触发。
      </p>
      {enabled && profiles.length > 0 ? (
        <label className="grid gap-1 pl-5 pt-1 text-xs text-slate-300">
          <span>Reviewer 预设</span>
          <select
            data-testid="handoff-post-review-profile"
            className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100"
            value={profileId}
            onChange={(e) => onProfileChange(e.target.value)}
          >
            <option value="">
              {defaultReviewProfile
                ? `跟随默认预设（${defaultReviewProfile.label} · ${defaultReviewProfile.provider}）`
                : "跟随系统默认 Review 预设"}
            </option>
            {profiles.map((profile) => {
              const unavailable = profile.availability !== "available";
              return (
                <option
                  key={profile.id}
                  value={profile.id}
                  disabled={unavailable}
                >
                  {profile.label} · {profile.provider}
                  {profile.model ? ` · ${profile.model}` : ""}
                  {unavailable ? "（不可用）" : ""}
                </option>
              );
            })}
          </select>
        </label>
      ) : null}
    </div>
  );
}
