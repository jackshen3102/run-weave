import type { ResolvedAgentProfile } from "@runweave/shared/agent-profiles";
import type {
  CreateWorktreeContextRequest,
  RecyclableWorktreeSlot,
  WorktreeGovernanceItem,
} from "@runweave/shared/terminal/project-context";
import { ExternalLink } from "lucide-react";

export function formatSlotPrSummary(
  slot: RecyclableWorktreeSlot,
  prNumber?: number | null,
): string {
  if (slot.prState === "none" || slot.prState === "unknown") return "";
  const status =
    slot.prState === "merged"
      ? "已合并"
      : slot.prState === "open"
        ? "开放"
        : "已关闭";
  return prNumber ? ` · PR #${prNumber} · ${status}` : ` · PR · ${status}`;
}

export function resolveWorktreeLaunchFields(
  launchSelection: string,
  profiles: ResolvedAgentProfile[],
): {
  selectedProfile: ResolvedAgentProfile | null;
  launchFields: {
    launchAgent: CreateWorktreeContextRequest["launchAgent"];
    launchProfileId?: string;
  };
} {
  const selectedProfile = launchSelection.startsWith("profile:")
    ? (profiles.find((profile) => `profile:${profile.id}` === launchSelection) ??
      null)
    : null;
  return {
    selectedProfile,
    launchFields: selectedProfile
      ? {
          launchAgent: selectedProfile.provider,
          launchProfileId: selectedProfile.id,
        }
      : {
          launchAgent:
            launchSelection as CreateWorktreeContextRequest["launchAgent"],
        },
  };
}

export function WorktreeLaunchSelect({
  label,
  value,
  profiles,
  selectedProfile,
  onChange,
}: {
  label: string;
  value: string;
  profiles: ResolvedAgentProfile[];
  selectedProfile: ResolvedAgentProfile | null;
  onChange: (next: string) => void;
}) {
  return (
    <div className="grid gap-1">
      <label className="flex items-center gap-2">
        <span>{label}</span>
        <select
          data-testid="worktree-launch-select"
          className="rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-sm text-slate-100"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="none">Shell</option>
          {profiles.length > 0 ? (
            <optgroup label="命名预设 (Agent Profiles)">
              {profiles.map((profile) => (
                <option
                  key={profile.id}
                  value={`profile:${profile.id}`}
                  disabled={profile.availability !== "available"}
                >
                  {profile.label} ({profile.provider}
                  {profile.model ? ` · ${profile.model}` : ""}
                  {profile.availability !== "available" ? " · 不可用" : ""})
                </option>
              ))}
            </optgroup>
          ) : null}
          <optgroup label="内置 CLI">
            {["codex", "claude", "pi", "traex", "agy"].map((agent) => (
              <option key={agent} value={agent}>
                {agent}
              </option>
            ))}
          </optgroup>
        </select>
      </label>
      {selectedProfile?.notes ? (
        <p
          data-testid="worktree-launch-profile-notes"
          className="text-xs text-slate-400"
        >
          {selectedProfile.notes}
        </p>
      ) : null}
    </div>
  );
}

export function WorktreeRecyclePrBadge({
  slot,
  meta,
}: {
  slot?: RecyclableWorktreeSlot;
  meta?: WorktreeGovernanceItem;
}) {
  if (!slot || slot.prState === "none" || slot.prState === "unknown") {
    return null;
  }
  const summaryText = formatSlotPrSummary(slot, meta?.prNumber).replace(
    /^ · /u,
    "",
  );
  return (
    <div className="flex items-center gap-1.5 text-xs text-slate-400">
      <span>关联 PR：</span>
      {meta?.prUrl?.startsWith("https://") ? (
        <a
          href={meta.prUrl}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="worktree-recycle-slot-pr-badge"
          className="inline-flex items-center gap-1 rounded border border-purple-500/40 bg-purple-500/15 px-1.5 py-0.5 text-[11px] text-purple-200 hover:underline"
        >
          {summaryText}
          <ExternalLink className="h-3 w-3" />
        </a>
      ) : (
        <span
          data-testid="worktree-recycle-slot-pr-badge"
          className="inline-flex items-center rounded border border-purple-500/40 bg-purple-500/15 px-1.5 py-0.5 text-[11px] text-purple-200"
        >
          {summaryText}
        </span>
      )}
    </div>
  );
}
