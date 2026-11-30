import type { AgentModelCatalogsResponse } from "@runweave/shared/agent-model-catalog";
import {
  AGENT_PROFILES_MAX_COUNT,
  type ResolvedAgentProfile,
} from "@runweave/shared/agent-profiles";
import {
  ArrowDown,
  ArrowUp,
  Copy,
  Loader2,
  Pencil,
  Trash2,
} from "lucide-react";
import { Button } from "../../../components/ui/button";

function availabilitySummary(profile: ResolvedAgentProfile): {
  dotClass: string;
  textClass: string;
  label: string;
} {
  if (profile.availability === "available") {
    return {
      dotClass: "bg-emerald-400",
      textClass: "text-emerald-500 dark:text-emerald-400",
      label: "可用",
    };
  }
  if (profile.availability === "model_unavailable") {
    return {
      dotClass: "bg-amber-400",
      textClass: "text-amber-600 dark:text-amber-400",
      label: "模型不可用",
    };
  }
  return {
    dotClass: "bg-rose-400",
    textClass: "text-rose-600 dark:text-rose-400",
    label: "CLI 不可用",
  };
}

export function AgentProfilesList({
  profiles,
  filteredProfiles,
  catalogs,
  loading,
  saving,
  searchActive,
  selectedProfileId,
  onEdit,
  onMove,
  onDuplicate,
  onRequestDelete,
}: {
  profiles: ResolvedAgentProfile[];
  filteredProfiles: ResolvedAgentProfile[];
  catalogs: AgentModelCatalogsResponse | null;
  loading: boolean;
  saving: boolean;
  searchActive: boolean;
  selectedProfileId: string | null;
  onEdit: (profile: ResolvedAgentProfile) => void;
  onMove: (index: number, delta: -1 | 1) => void;
  onDuplicate: (profile: ResolvedAgentProfile) => void;
  onRequestDelete: (profile: ResolvedAgentProfile) => void;
}) {
  const modelDisplayFor = (profile: ResolvedAgentProfile): string => {
    const providerCatalog = catalogs?.catalogs[profile.provider];
    const matched = profile.model
      ? providerCatalog?.models.find((item) => item.id === profile.model)
      : null;
    const modelLabel = matched?.label ?? profile.model ?? "默认模型";
    return [profile.provider, modelLabel, profile.reasoningEffort]
      .filter(Boolean)
      .join(" · ");
  };

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card/40">
      <div className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,1.1fr)_minmax(0,1.3fr)_auto] items-center gap-3 border-b border-border bg-muted/40 px-3 py-2 text-xs font-medium text-muted-foreground">
        <span>预设名称</span>
        <span>模型与推理强度</span>
        <span>适用场景</span>
        <span className="text-right">操作</span>
      </div>

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          正在读取 Agent 预设…
        </div>
      ) : filteredProfiles.length === 0 ? (
        <div className="py-10 text-center text-sm text-muted-foreground">
          {profiles.length === 0
            ? "尚未配置任何 Agent 预设。点击右上角「新建预设」，或在新建 Worktree 启动选择器中点击「+ 存为预设」。"
            : "没有匹配当前搜索条件的预设。"}
        </div>
      ) : (
        <div className="divide-y divide-border/70">
          {filteredProfiles.map((profile) => {
            const realIndex = profiles.findIndex((item) => item.id === profile.id);
            const availability = availabilitySummary(profile);
            const selected = selectedProfileId === profile.id;
            return (
              <div
                key={profile.id}
                data-testid="agent-profile-row"
                data-profile-id={profile.id}
                className={[
                  "grid grid-cols-[minmax(0,1.2fr)_minmax(0,1.1fr)_minmax(0,1.3fr)_auto] items-center gap-3 px-3 py-2.5 text-sm transition-colors",
                  selected ? "bg-accent/50" : "hover:bg-muted/30",
                ].join(" ")}
              >
                <button
                  type="button"
                  className="min-w-0 text-left"
                  onClick={() => onEdit(profile)}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="w-4 shrink-0 text-xs tabular-nums text-muted-foreground">
                      {realIndex + 1}
                    </span>
                    <span className="truncate font-medium">{profile.label}</span>
                    {profile.isDefaultCodeReview ? (
                      <span
                        data-testid="agent-profile-default-review-badge"
                        className="rounded-full border border-sky-500/40 bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-600 dark:text-sky-300"
                      >
                        默认 Review
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 pl-5 text-xs">
                    <code className="text-[11px] text-muted-foreground">{profile.id}</code>
                    <span
                      title={profile.availabilityReason ?? availability.label}
                      className={`inline-flex items-center gap-1 text-[11px] ${availability.textClass}`}
                    >
                      <span className={`inline-block h-1.5 w-1.5 rounded-full ${availability.dotClass}`} />
                      {availability.label}
                    </span>
                  </div>
                </button>

                <div className="min-w-0">
                  <p className="truncate text-xs font-medium text-foreground/90">
                    {modelDisplayFor(profile)}
                  </p>
                  {profile.availabilityReason ? (
                    <p className="mt-0.5 truncate text-[11px] text-amber-600 dark:text-amber-400">
                      {profile.availabilityReason}
                    </p>
                  ) : null}
                </div>

                <p className="line-clamp-2 min-w-0 text-xs text-muted-foreground">
                  {profile.notes?.trim() || "—"}
                </p>

                <div className="flex shrink-0 items-center justify-end gap-0.5">
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7"
                    aria-label={`上移 ${profile.label}`}
                    title="上移"
                    disabled={saving || realIndex <= 0 || searchActive}
                    onClick={() => onMove(realIndex, -1)}
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7"
                    aria-label={`下移 ${profile.label}`}
                    title="下移"
                    disabled={
                      saving ||
                      realIndex < 0 ||
                      realIndex >= profiles.length - 1 ||
                      searchActive
                    }
                    onClick={() => onMove(realIndex, 1)}
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7"
                    aria-label={`复制 ${profile.label}`}
                    title="复制预设"
                    disabled={saving || profiles.length >= AGENT_PROFILES_MAX_COUNT}
                    onClick={() => onDuplicate(profile)}
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7"
                    aria-label={`编辑 ${profile.label}`}
                    title="编辑预设"
                    disabled={saving}
                    onClick={() => onEdit(profile)}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7 text-rose-500 hover:text-rose-400"
                    aria-label={`删除 ${profile.label}`}
                    title="删除预设"
                    disabled={saving}
                    onClick={() => onRequestDelete(profile)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
