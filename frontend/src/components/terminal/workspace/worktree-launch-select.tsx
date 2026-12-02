import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useMemoizedFn } from "ahooks";
import type { AgentModelCatalogsResponse } from "@runweave/shared/agent-model-catalog";
import {
  AGENT_PROVIDER_MANIFEST_LIST,
  AGENT_PROVIDER_MANIFESTS,
  isAgentProviderId,
} from "@runweave/shared/agent-providers";
import type {
  AgentProfileProvider,
  ConfiguredAgentProfile,
  ResolvedAgentProfile,
} from "@runweave/shared/agent-profiles";
import type {
  CreateWorktreeContextRequest,
  RecyclableWorktreeSlot,
  WorktreeGovernanceItem,
} from "@runweave/shared/terminal/project-context";
import { CheckCircle2, ExternalLink, Loader2, Plus, X } from "lucide-react";
import {
  buildQuickPresetLabel,
  fetchAgentModelCatalogsCached,
  generateUniqueAgentProfileId,
  getCachedAgentModelCatalogs,
  saveAgentProfilesConfiguration,
  toConfiguredAgentProfile,
} from "../../../features/agent-profiles/mutations";
import { useAgentProviders } from "../../../features/agent-providers/use-agent-providers";
import { useSettingsNavigation } from "../../../features/settings/navigation";
import { listAgentProfiles } from "../../../services/agent-profiles";

const FALLBACK_TERMINAL_LAUNCH_PROVIDERS = AGENT_PROVIDER_MANIFEST_LIST.filter(
  (manifest) => manifest.terminalLaunchEligible,
);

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

interface SavedPresetNotice {
  profileId: string;
  label: string;
  previousSelection: string;
  previousProfiles: ConfiguredAgentProfile[];
  defaultCodeReviewProfileId: string | null;
}

export function WorktreeLaunchSelect({
  label,
  value,
  profiles,
  selectedProfile,
  onChange,
  apiBase,
  token,
  defaultCodeReviewProfileId,
  onProfilesUpdated,
  onBeforeNavigateSettings,
}: {
  label: string;
  value: string;
  profiles: ResolvedAgentProfile[];
  selectedProfile: ResolvedAgentProfile | null;
  onChange: (next: string) => void;
  apiBase?: string;
  token?: string;
  defaultCodeReviewProfileId?: string | null;
  onProfilesUpdated?: (
    profiles: ResolvedAgentProfile[],
    defaultCodeReviewProfileId: string | null,
  ) => void;
  onBeforeNavigateSettings?: () => void;
}) {
  const queryClient = useQueryClient();
  const openSettings = useSettingsNavigation();
  const { data: providersSnapshot } = useAgentProviders(apiBase, token);
  const terminalLaunchProviders = providersSnapshot?.providers.length
    ? providersSnapshot.providers
        .map((entry) => entry.manifest)
        .filter((manifest) => manifest.terminalLaunchEligible)
    : FALLBACK_TERMINAL_LAUNCH_PROVIDERS;
  const selectedProviderManifest = isAgentProviderId(value)
    ? (providersSnapshot?.providers.find((entry) => entry.manifest.id === value)
        ?.manifest ?? AGENT_PROVIDER_MANIFESTS[value])
    : null;
  const editableProvider: AgentProfileProvider | null =
    isAgentProviderId(value) && selectedProviderManifest?.profileEligible
      ? (value as AgentProfileProvider)
      : null;

  const [catalogs, setCatalogs] = useState<AgentModelCatalogsResponse | null>(
    () => (apiBase ? getCachedAgentModelCatalogs(apiBase) : null),
  );
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [customModel, setCustomModel] = useState("");
  const [customEffort, setCustomEffort] = useState("");
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetError, setPresetError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<SavedPresetNotice | null>(null);
  const requestRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setCustomModel("");
    setCustomEffort("");
    setPresetError(null);
  }, [editableProvider]);

  useEffect(() => {
    if (!editableProvider || !apiBase || !token) return;
    const cached = getCachedAgentModelCatalogs(apiBase);
    if (cached) setCatalogs(cached);
    const controller = new AbortController();
    setCatalogLoading(true);
    void fetchAgentModelCatalogsCached(apiBase, token, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setCatalogs(next);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setCatalogLoading(false);
      });
    return () => controller.abort();
  }, [editableProvider, apiBase, token]);

  useEffect(() => () => requestRef.current?.abort(), []);

  const savedNoticeId = savedNotice?.profileId ?? null;
  useEffect(() => {
    if (!savedNoticeId) return;
    const timer = window.setTimeout(() => setSavedNotice(null), 8_000);
    return () => window.clearTimeout(timer);
  }, [savedNoticeId]);

  const providerCatalog = editableProvider
    ? catalogs?.catalogs[editableProvider]
    : undefined;
  const models = providerCatalog?.models ?? [];
  const selectedModelMeta = customModel
    ? models.find((item) => item.id === customModel) ?? null
    : null;
  const efforts = editableProvider
    ? selectedModelMeta?.reasoningEfforts.length
      ? selectedModelMeta.reasoningEfforts
      : [...AGENT_PROVIDER_MANIFESTS[editableProvider].terminalInteraction.fallbackEfforts]
    : [];

  const invalidateAgentProfiles = useMemoizedFn(async () => {
    await queryClient.invalidateQueries({
      predicate: (item) => item.queryKey.includes("agent-profiles"),
    });
  });

  const handleSaveAsPreset = useMemoizedFn(async () => {
    if (!editableProvider || !apiBase || !token || savingPreset) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setSavingPreset(true);
    setPresetError(null);
    try {
      const previousProfiles = profiles.map(toConfiguredAgentProfile);
      const idSeed = [editableProvider, customModel, customEffort]
        .filter(Boolean)
        .join("-");
      const newId = generateUniqueAgentProfileId(
        idSeed || editableProvider,
        previousProfiles.map((item) => item.id),
      );
      const modelLabel = selectedModelMeta?.label || customModel || null;
      const newLabel = buildQuickPresetLabel(
        editableProvider,
        modelLabel,
        customEffort || null,
      );
      const newProfile: ConfiguredAgentProfile = toConfiguredAgentProfile({
        id: newId,
        label: newLabel,
        provider: editableProvider,
        model: customModel || null,
        reasoningEffort: customEffort || null,
        notes: null,
      });
      const reviewId = defaultCodeReviewProfileId ?? null;
      await saveAgentProfilesConfiguration({
        apiBase,
        token,
        signal: controller.signal,
        profiles: [...previousProfiles, newProfile],
        defaultCodeReviewProfileId: reviewId,
      });
      if (controller.signal.aborted) return;
      const refreshed = await listAgentProfiles(apiBase, token, controller.signal);
      if (controller.signal.aborted) return;
      onProfilesUpdated?.(
        refreshed.profiles,
        refreshed.defaultCodeReviewProfileId,
      );
      onChange(`profile:${newId}`);
      setSavedNotice({
        profileId: newId,
        label: newLabel,
        previousSelection: value,
        previousProfiles,
        defaultCodeReviewProfileId: refreshed.defaultCodeReviewProfileId,
      });
      void invalidateAgentProfiles();
    } catch (cause) {
      if (controller.signal.aborted) return;
      setPresetError(cause instanceof Error ? cause.message : "保存预设失败");
    } finally {
      if (!controller.signal.aborted) setSavingPreset(false);
    }
  });

  const handleUndoSavedPreset = useMemoizedFn(async () => {
    const notice = savedNotice;
    if (!notice || !apiBase || !token || savingPreset) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setSavingPreset(true);
    setPresetError(null);
    try {
      const latest = await listAgentProfiles(apiBase, token, controller.signal);
      if (controller.signal.aborted) return;
      const remaining = latest.profiles
        .filter((item) => item.id !== notice.profileId)
        .map(toConfiguredAgentProfile);
      const nextDefaultReview =
        latest.defaultCodeReviewProfileId === notice.profileId
          ? null
          : latest.defaultCodeReviewProfileId;
      await saveAgentProfilesConfiguration({
        apiBase,
        token,
        signal: controller.signal,
        profiles: remaining,
        defaultCodeReviewProfileId: nextDefaultReview,
      });
      if (controller.signal.aborted) return;
      const refreshed = await listAgentProfiles(apiBase, token, controller.signal);
      if (controller.signal.aborted) return;
      onProfilesUpdated?.(
        refreshed.profiles,
        refreshed.defaultCodeReviewProfileId,
      );
      onChange(notice.previousSelection);
      setSavedNotice(null);
      void invalidateAgentProfiles();
    } catch (cause) {
      if (controller.signal.aborted) return;
      setPresetError(cause instanceof Error ? cause.message : "撤销保存失败");
    } finally {
      if (!controller.signal.aborted) setSavingPreset(false);
    }
  });

  const canQuickSave = Boolean(editableProvider && apiBase && token);

  return (
    <div className="grid gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0">{label}</span>
          <select
            data-testid="worktree-launch-select"
            className="min-w-0 flex-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-sm text-slate-100"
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
              {terminalLaunchProviders.map((manifest) => (
                <option key={manifest.id} value={manifest.id}>
                  {manifest.id}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        {canQuickSave ? (
          <button
            type="button"
            data-testid="worktree-launch-save-preset"
            disabled={savingPreset}
            onClick={() => void handleSaveAsPreset()}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-sky-500/40 bg-sky-500/10 px-2 text-xs font-medium text-sky-300 transition-colors hover:bg-sky-500/20 disabled:opacity-50"
          >
            {savingPreset ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Plus className="h-3 w-3" />
            )}
            存为预设
          </button>
        ) : null}
      </div>

      {canQuickSave ? (
        <div
          data-testid="worktree-launch-model-picker"
          className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-md border border-slate-800/90 bg-slate-900/50 p-2 text-xs"
        >
          <select
            aria-label="自定义启动模型"
            data-testid="worktree-launch-model-select"
            disabled={savingPreset || catalogLoading}
            value={customModel}
            onChange={(event) => {
              const nextModel = event.target.value;
              setCustomModel(nextModel);
              const meta = models.find((item) => item.id === nextModel);
              if (
                customEffort &&
                meta?.reasoningEfforts.length &&
                !meta.reasoningEfforts.includes(customEffort)
              ) {
                setCustomEffort("");
              }
            }}
            className="h-7 min-w-0 rounded border border-slate-700 bg-slate-950 px-2 text-xs text-slate-200 disabled:opacity-60"
          >
            <option value="">
              {catalogLoading && models.length === 0
                ? "正在读取模型目录…"
                : "跟随 CLI 默认模型"}
            </option>
            {models.map((model) => (
              <option key={model.id} value={model.id}>
                {model.label && model.label !== model.id
                  ? `${model.label} (${model.id})`
                  : model.id}
              </option>
            ))}
          </select>
          <select
            aria-label="推理强度"
            data-testid="worktree-launch-effort-select"
            disabled={savingPreset || catalogLoading}
            value={customEffort}
            onChange={(event) => setCustomEffort(event.target.value)}
            className="h-7 rounded border border-slate-700 bg-slate-950 px-2 text-xs text-slate-200 disabled:opacity-60"
          >
            <option value="">默认强度</option>
            {efforts.map((effort) => (
              <option key={effort} value={effort}>
                {effort}
              </option>
            ))}
          </select>
          {customModel || customEffort ? (
            <p className="col-span-2 text-[11px] text-slate-400">
              点击右侧「+ 存为预设」即可将此模型配置保存并自动选用。
            </p>
          ) : null}
        </div>
      ) : null}

      {presetError ? (
        <p role="alert" className="text-xs text-rose-400">
          {presetError}
        </p>
      ) : null}

      {selectedProfile?.notes ? (
        <p
          data-testid="worktree-launch-profile-notes"
          className="text-xs text-slate-400"
        >
          {selectedProfile.notes}
        </p>
      ) : null}

      {savedNotice ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="preset-saved-toast"
          className="relative flex items-start gap-2 rounded-lg border border-emerald-500/40 bg-slate-900/95 p-2.5 pr-8 text-xs text-slate-100 shadow-lg"
        >
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <p className="truncate font-medium">
              已保存预设「{savedNotice.label}」
            </p>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-testid="preset-toast-edit"
                onClick={() => {
                  const id = savedNotice.profileId;
                  setSavedNotice(null);
                  onBeforeNavigateSettings?.();
                  openSettings("agent-profiles", id);
                }}
                className="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[11px] text-slate-100 hover:bg-slate-700"
              >
                编辑
              </button>
              <button
                type="button"
                data-testid="preset-toast-undo"
                disabled={savingPreset}
                onClick={() => void handleUndoSavedPreset()}
                className="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[11px] text-amber-300 hover:bg-slate-700 disabled:opacity-50"
              >
                撤销
              </button>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => setSavedNotice(null)}
            className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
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
