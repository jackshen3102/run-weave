import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useMemoizedFn } from "ahooks";
import { useSearchParams } from "react-router-dom";
import type { AgentModelCatalogsResponse } from "@runweave/shared/agent-model-catalog";
import {
  AGENT_PROFILES_MAX_COUNT,
  type ConfiguredAgentProfile,
  type ResolvedAgentProfile,
} from "@runweave/shared/agent-profiles";
import type { PublicConfigurationStatus } from "@runweave/shared/configuration";
import { Plus, RefreshCw, Search } from "lucide-react";
import { listAgentProfiles } from "../../../services/agent-profiles";
import { requestConfiguration } from "../../../services/configuration";
import { HttpError } from "../../../services/http";
import {
  fetchAgentModelCatalogsCached,
  generateUniqueAgentProfileId,
  getCachedAgentModelCatalogs,
  saveAgentProfilesConfiguration,
  toConfiguredAgentProfile,
  validateAgentProfileDraft,
} from "../../agent-profiles/mutations";
import { useAgentProviders } from "../../agent-providers/use-agent-providers";
import { useSettingsDraft } from "../edit-session";
import { useSettingsTarget } from "../target-context";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../../components/ui/alert-dialog";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import {
  AgentProfileEditorDrawer,
  type ProfileEditorDraft,
} from "./agent-profile-drawer";
import { AgentProfilesList } from "./agent-profiles-list";

function emptyDraft(existingIds: Iterable<string>): ProfileEditorDraft {
  return {
    mode: "create",
    originalId: null,
    id: generateUniqueAgentProfileId("agy-profile", existingIds),
    idManuallyEdited: false,
    label: "",
    provider: "agy",
    model: "",
    reasoningEffort: "",
    notes: "",
    isDefaultCodeReview: false,
  };
}

function draftFromProfile(profile: ResolvedAgentProfile): ProfileEditorDraft {
  return {
    mode: "edit",
    originalId: profile.id,
    id: profile.id,
    idManuallyEdited: true,
    label: profile.label,
    provider: profile.provider,
    model: profile.model ?? "",
    reasoningEffort: profile.reasoningEffort ?? "",
    notes: profile.notes ?? "",
    isDefaultCodeReview: profile.isDefaultCodeReview,
  };
}

function isDraftEqual(
  a: ProfileEditorDraft | null,
  b: ProfileEditorDraft | null,
): boolean {
  if (!a || !b) return a === b;
  return (
    a.id === b.id &&
    a.label === b.label &&
    a.provider === b.provider &&
    a.model === b.model &&
    a.reasoningEffort === b.reasoningEffort &&
    a.notes === b.notes &&
    a.isDefaultCodeReview === b.isDefaultCodeReview
  );
}

export default function AgentProfilesSettingsPage() {
  const target = useSettingsTarget();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const { apiBase, auth } = target;
  const token = auth.token;
  const { data: providersSnapshot } = useAgentProviders(apiBase, token);

  const [configStatus, setConfigStatus] = useState<PublicConfigurationStatus | null>(null);
  const [profiles, setProfiles] = useState<ResolvedAgentProfile[]>([]);
  const [defaultReviewId, setDefaultReviewId] = useState<string | null>(null);
  const [codeReviewHeterogeneous, setCodeReviewHeterogeneous] = useState(false);
  const [catalogs, setCatalogs] = useState<AgentModelCatalogsResponse | null>(() =>
    getCachedAgentModelCatalogs(apiBase),
  );
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [drawerDraft, setDrawerDraft] = useState<ProfileEditorDraft | null>(null);
  const [drawerBaseline, setDrawerBaseline] = useState<ProfileEditorDraft | null>(null);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ResolvedAgentProfile | null>(null);

  const loadRequestRef = useRef<AbortController | null>(null);
  const catalogRequestRef = useRef<AbortController | null>(null);
  const saveRequestRef = useRef<AbortController | null>(null);
  const deepLinkedRef = useRef<string | null>(null);

  const invalidateAgentProfileQueries = useMemoizedFn(async () => {
    await queryClient.invalidateQueries({
      predicate: (item) => item.queryKey.includes("agent-profiles"),
    });
  });

  const loadCatalogs = useMemoizedFn(async () => {
    if (!token) return;
    catalogRequestRef.current?.abort();
    const controller = new AbortController();
    catalogRequestRef.current = controller;
    setCatalogLoading(true);
    try {
      const next = await fetchAgentModelCatalogsCached(apiBase, token, controller.signal);
      if (!controller.signal.aborted) setCatalogs(next);
    } catch {
      // Cached options remain usable.
    } finally {
      if (!controller.signal.aborted) setCatalogLoading(false);
    }
  });

  const loadAll = useMemoizedFn(async () => {
    if (!token) return;
    loadRequestRef.current?.abort();
    const controller = new AbortController();
    loadRequestRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const [nextConfig, nextProfiles] = await Promise.all([
        requestConfiguration(apiBase, token, controller.signal),
        listAgentProfiles(apiBase, token, controller.signal),
      ]);
      if (controller.signal.aborted) return;
      setConfigStatus(nextConfig);
      setProfiles(nextProfiles.profiles);
      setDefaultReviewId(nextProfiles.defaultCodeReviewProfileId);
      setCodeReviewHeterogeneous(Boolean(nextProfiles.codeReviewHeterogeneous));
      setLoaded(true);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof HttpError && cause.status === 401) {
        auth.clearToken();
        return;
      }
      setError(cause instanceof Error ? cause.message : "加载 Agent 预设失败");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  });

  useEffect(() => {
    setLoaded(false);
    setCatalogs(getCachedAgentModelCatalogs(apiBase));
    void loadAll();
    void loadCatalogs();
    return () => {
      loadRequestRef.current?.abort();
      catalogRequestRef.current?.abort();
      saveRequestRef.current?.abort();
    };
  }, [apiBase, token, loadAll, loadCatalogs]);

  const requestedProfileId = searchParams.get("profile") ?? searchParams.get("section");
  useEffect(() => {
    if (!requestedProfileId || loading || deepLinkedRef.current === requestedProfileId) return;
    const found = profiles.find((item) => item.id === requestedProfileId);
    if (!found) return;
    deepLinkedRef.current = requestedProfileId;
    const nextDraft = draftFromProfile(found);
    setDrawerDraft(nextDraft);
    setDrawerBaseline(nextDraft);
    setDrawerError(null);
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete("profile");
    nextParams.delete("section");
    setSearchParams(nextParams, { replace: true });
  }, [requestedProfileId, loading, profiles, searchParams, setSearchParams]);

  const drawerDirty = drawerDraft !== null && !isDraftEqual(drawerDraft, drawerBaseline);
  useSettingsDraft(drawerDirty, saving);

  const filteredProfiles = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return profiles;
    return profiles.filter((profile) =>
      [profile.id, profile.label, profile.provider, profile.model ?? "", profile.reasoningEffort ?? "", profile.notes ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(keyword),
    );
  }, [profiles, query]);

  const persistProfiles = useMemoizedFn(
    async (
      nextProfiles?: ConfiguredAgentProfile[],
      nextDefaultReviewId?: string | null,
      nextCodeReviewHeterogeneous?: boolean,
    ): Promise<boolean> => {
      if (!token || saving) return false;
      saveRequestRef.current?.abort();
      const controller = new AbortController();
      saveRequestRef.current = controller;
      setSaving(true);
      setError(null);
      setDrawerError(null);
      try {
        const updatedConfig = await saveAgentProfilesConfiguration({
          apiBase,
          token,
          signal: controller.signal,
          status: configStatus,
          ...(nextProfiles !== undefined ? { profiles: nextProfiles } : {}),
          ...(nextDefaultReviewId !== undefined
            ? { defaultCodeReviewProfileId: nextDefaultReviewId }
            : {}),
          ...(nextCodeReviewHeterogeneous !== undefined
            ? { codeReviewHeterogeneous: nextCodeReviewHeterogeneous }
            : {}),
        });
        if (controller.signal.aborted) return false;
        setConfigStatus(updatedConfig);
        const resolved = await listAgentProfiles(apiBase, token, controller.signal);
        if (controller.signal.aborted) return false;
        setProfiles(resolved.profiles);
        setDefaultReviewId(resolved.defaultCodeReviewProfileId);
        setCodeReviewHeterogeneous(Boolean(resolved.codeReviewHeterogeneous));
        setLoaded(true);
        await invalidateAgentProfileQueries();
        return true;
      } catch (cause) {
        if (controller.signal.aborted) return false;
        if (cause instanceof HttpError && cause.status === 401) {
          auth.clearToken();
          return false;
        }
        const message = cause instanceof Error ? cause.message : "保存 Agent 预设失败";
        setError(message);
        setDrawerError(message);
        return false;
      } finally {
        if (!controller.signal.aborted) setSaving(false);
      }
    },
  );

  const openCreateDrawer = useMemoizedFn(() => {
    if (profiles.length >= AGENT_PROFILES_MAX_COUNT) {
      setError(`最多只能配置 ${AGENT_PROFILES_MAX_COUNT} 个预设。`);
      return;
    }
    const next = emptyDraft(profiles.map((item) => item.id));
    setDrawerDraft(next);
    setDrawerBaseline(next);
    setDrawerError(null);
  });

  const openEditDrawer = useMemoizedFn((profile: ResolvedAgentProfile) => {
    const next = draftFromProfile(profile);
    setDrawerDraft(next);
    setDrawerBaseline(next);
    setDrawerError(null);
  });

  const requestCloseDrawer = useMemoizedFn(() => {
    if (saving) return;
    if (drawerDirty && !window.confirm("有未保存的预设修改，确定放弃并关闭抽屉吗？")) return;
    setDrawerDraft(null);
    setDrawerBaseline(null);
    setDrawerError(null);
  });

  const handleSaveDrawer = useMemoizedFn(async () => {
    if (!drawerDraft || saving) return;
    const candidate = toConfiguredAgentProfile({
      id: drawerDraft.id,
      label: drawerDraft.label,
      provider: drawerDraft.provider,
      model: drawerDraft.model || null,
      reasoningEffort: drawerDraft.reasoningEffort || null,
      notes: drawerDraft.notes || null,
    });
    const validationError = validateAgentProfileDraft(
      candidate,
      new Set(profiles.map((item) => item.id)),
      drawerDraft.originalId,
      providersSnapshot,
    );
    if (validationError) {
      setDrawerError(validationError);
      return;
    }

    const baseList = profiles.map(toConfiguredAgentProfile);
    const nextProfiles =
      drawerDraft.mode === "create"
        ? [...baseList, candidate]
        : baseList.map((item) => (item.id === drawerDraft.originalId ? candidate : item));

    let nextDefaultReviewId = defaultReviewId;
    if (drawerDraft.isDefaultCodeReview) {
      nextDefaultReviewId = candidate.id;
    } else if (
      drawerDraft.mode === "edit" &&
      drawerDraft.originalId &&
      defaultReviewId === drawerDraft.originalId
    ) {
      nextDefaultReviewId = null;
    }

    const ok = await persistProfiles(nextProfiles, nextDefaultReviewId);
    if (ok) {
      setDrawerDraft(null);
      setDrawerBaseline(null);
      setDrawerError(null);
    }
  });

  const handleDuplicate = useMemoizedFn(async (profile: ResolvedAgentProfile) => {
    if (saving) return;
    if (profiles.length >= AGENT_PROFILES_MAX_COUNT) {
      setError(`最多只能配置 ${AGENT_PROFILES_MAX_COUNT} 个预设。`);
      return;
    }
    const newId = generateUniqueAgentProfileId(
      `${profile.id}-copy`,
      profiles.map((item) => item.id),
    );
    const cloned = toConfiguredAgentProfile({
      id: newId,
      label: `${profile.label} (副本)`.slice(0, 80),
      provider: profile.provider,
      model: profile.model,
      reasoningEffort: profile.reasoningEffort,
      notes: profile.notes,
    });
    const idx = profiles.findIndex((item) => item.id === profile.id);
    const nextList = profiles.map(toConfiguredAgentProfile);
    nextList.splice(idx >= 0 ? idx + 1 : nextList.length, 0, cloned);
    await persistProfiles(nextList, defaultReviewId);
  });

  const handleMove = useMemoizedFn(async (index: number, delta: -1 | 1) => {
    if (saving) return;
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= profiles.length) return;
    const nextList = profiles.map(toConfiguredAgentProfile);
    const [moved] = nextList.splice(index, 1);
    if (!moved) return;
    nextList.splice(targetIndex, 0, moved);
    await persistProfiles(nextList, defaultReviewId);
  });

  const handleToggleCodeReviewHeterogeneous = useMemoizedFn(
    async (checked: boolean) => {
      if (!loaded || saving || loading || Boolean(configStatus?.diskError)) return;
      await persistProfiles(undefined, undefined, checked);
    },
  );

  const handleConfirmDelete = useMemoizedFn(async () => {
    const targetProfile = pendingDelete;
    if (!targetProfile || saving) return;
    const nextList = profiles
      .filter((item) => item.id !== targetProfile.id)
      .map(toConfiguredAgentProfile);
    const nextDefaultReviewId =
      defaultReviewId === targetProfile.id ? null : defaultReviewId;
    const ok = await persistProfiles(nextList, nextDefaultReviewId);
    if (ok) {
      if (drawerDraft?.originalId === targetProfile.id) {
        setDrawerDraft(null);
        setDrawerBaseline(null);
      }
      setPendingDelete(null);
    }
  });

  return (
    <div className="space-y-4" data-testid="agent-profiles-settings-page">
      <p className="text-sm text-muted-foreground">
        可视化管理当前电脑的命名 Agent 预设（<code>agents.profiles</code>
        ），用于新建 Worktree 启动与独立 Code Review；仅保存模型与推理强度选择，不存储凭据。
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label="搜索 Agent 预设"
            placeholder="搜索预设名称、ID、模型或用途…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-9 pl-8 text-sm"
          />
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={loading || catalogLoading || saving}
          onClick={() => {
            void loadAll();
            void loadCatalogs();
          }}
        >
          <RefreshCw
            className={`mr-1.5 h-3.5 w-3.5 ${loading || catalogLoading ? "animate-spin" : ""}`}
          />
          刷新目录
        </Button>
        <Button
          type="button"
          size="sm"
          data-testid="agent-profiles-new-button"
          disabled={loading || saving || profiles.length >= AGENT_PROFILES_MAX_COUNT}
          onClick={openCreateDrawer}
        >
          <Plus className="mr-1.5 h-3.5 w-3.5" />
          新建预设
        </Button>
      </div>

      {error ? (
        <p
          role="alert"
          data-testid="agent-profiles-error"
          className="rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-sm text-rose-500 dark:text-rose-300"
        >
          {error}
        </p>
      ) : null}

      {configStatus?.diskError ? (
        <p role="alert" className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-600 dark:text-amber-300">
          磁盘配置无法读取，请在当前电脑运行 <code>rw config doctor</code>。
        </p>
      ) : null}

      <div
        data-testid="agent-profiles-code-review-defaults"
        className="rounded-lg border border-border/70 bg-muted/20 px-4 py-3"
      >
        <label className="flex cursor-pointer items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <p className="text-sm font-medium text-foreground">
              默认异构互审（Codex ↔ AGY）
            </p>
            <p className="text-xs text-muted-foreground">
              开启后热重载生效（<code>agents.defaults.codeReviewHeterogeneous</code>
              ）：未显式指定预设或 Provider 且未设置默认代码 Review 预设时，Codex 终端自动由裸 AGY 审查，AGY 终端自动由裸 Codex 审查。
            </p>
            {defaultReviewId ? (
              <p className="text-xs text-amber-600 dark:text-amber-300">
                当前已设置默认代码 Review 预设（<code>{defaultReviewId}</code>
                ），新开首轮会优先使用该命名预设；清空默认预设后异构互审会自动生效。
              </p>
            ) : null}
          </div>
          <input
            type="checkbox"
            role="switch"
            aria-label="默认异构互审（Codex ↔ AGY）"
            data-testid="agent-profiles-code-review-heterogeneous-switch"
            checked={codeReviewHeterogeneous}
            disabled={!loaded || loading || saving || Boolean(configStatus?.diskError)}
            className="mt-1 h-4 w-4 shrink-0 accent-primary"
            onChange={(event) => {
              void handleToggleCodeReviewHeterogeneous(event.target.checked);
            }}
          />
        </label>
      </div>

      <AgentProfilesList
        profiles={profiles}
        filteredProfiles={filteredProfiles}
        catalogs={catalogs}
        loading={loading}
        saving={saving}
        searchActive={query.trim().length > 0}
        selectedProfileId={drawerDraft?.originalId ?? null}
        onEdit={openEditDrawer}
        onMove={(index, delta) => void handleMove(index, delta)}
        onDuplicate={(profile) => void handleDuplicate(profile)}
        onRequestDelete={setPendingDelete}
      />

      <AgentProfileEditorDrawer
        draft={drawerDraft}
        profiles={profiles}
        catalogs={catalogs}
        providersSnapshot={providersSnapshot}
        catalogLoading={catalogLoading}
        saving={saving}
        diskError={Boolean(configStatus?.diskError)}
        error={drawerError}
        onChangeDraft={(updater) =>
          setDrawerDraft((current) => (current ? updater(current) : current))
        }
        onSave={() => void handleSaveDrawer()}
        onRequestClose={requestCloseDrawer}
        onDuplicate={(profile) => void handleDuplicate(profile)}
        onRequestDelete={setPendingDelete}
      />

      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open && !saving) setPendingDelete(null);
        }}
      >
        <AlertDialogContent data-testid="agent-profile-delete-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>删除 Agent 预设</AlertDialogTitle>
            <AlertDialogDescription>
              确定删除预设「{pendingDelete?.label}」（<code>{pendingDelete?.id}</code>）吗？
              {pendingDelete?.isDefaultCodeReview ? (
                <span className="mt-2 block text-amber-500">
                  该预设当前为默认代码 Review 预设，删除后将同步清空默认 Review 预设引用。
                </span>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={saving}>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={saving}
              data-testid="agent-profile-delete-confirm"
              className="bg-rose-500 text-white hover:bg-rose-500/90"
              onClick={(event) => {
                event.preventDefault();
                void handleConfirmDelete();
              }}
            >
              {saving ? "删除中…" : "确认删除"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
