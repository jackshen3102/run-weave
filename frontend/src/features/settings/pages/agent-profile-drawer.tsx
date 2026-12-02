import type { AgentModelCatalogsResponse } from "@runweave/shared/agent-model-catalog";
import {
  AGENT_PROVIDER_MANIFESTS,
  listProfileEligibleAgentProviders,
  type AgentProvidersResponse,
} from "@runweave/shared/agent-providers";
import {
  AGENT_PROFILE_NOTES_MAX_LENGTH,
  AGENT_PROFILES_MAX_COUNT,
  type AgentProfileProvider,
  type ResolvedAgentProfile,
} from "@runweave/shared/agent-profiles";
import { Copy, Loader2, Trash2 } from "lucide-react";
import {
  generateUniqueAgentProfileId,
  slugifyAgentProfileId,
} from "../../agent-profiles/mutations";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "../../../components/ui/sheet";

const PROFILE_ELIGIBLE_PROVIDERS =
  listProfileEligibleAgentProviders() as AgentProfileProvider[];

export interface ProfileEditorDraft {
  mode: "create" | "edit";
  originalId: string | null;
  id: string;
  idManuallyEdited: boolean;
  label: string;
  provider: AgentProfileProvider;
  model: string;
  reasoningEffort: string;
  notes: string;
  isDefaultCodeReview: boolean;
}

export function AgentProfileEditorDrawer({
  draft,
  profiles,
  catalogs,
  providersSnapshot,
  catalogLoading,
  saving,
  diskError,
  error,
  onChangeDraft,
  onSave,
  onRequestClose,
  onDuplicate,
  onRequestDelete,
}: {
  draft: ProfileEditorDraft | null;
  profiles: ResolvedAgentProfile[];
  catalogs: AgentModelCatalogsResponse | null;
  providersSnapshot?: AgentProvidersResponse | null;
  catalogLoading: boolean;
  saving: boolean;
  diskError: boolean;
  error: string | null;
  onChangeDraft: (updater: (current: ProfileEditorDraft) => ProfileEditorDraft) => void;
  onSave: () => void;
  onRequestClose: () => void;
  onDuplicate: (profile: ResolvedAgentProfile) => void;
  onRequestDelete: (profile: ResolvedAgentProfile) => void;
}) {
  const serverManifests = providersSnapshot?.providers.map(
    (entry) => entry.manifest,
  );
  const eligibleProviders: AgentProfileProvider[] = serverManifests?.length
    ? (serverManifests
        .filter((manifest) => manifest.profileEligible)
        .map((manifest) => manifest.id) as AgentProfileProvider[])
    : PROFILE_ELIGIBLE_PROVIDERS;
  const activeManifest = draft
    ? (serverManifests?.find((manifest) => manifest.id === draft.provider) ??
      AGENT_PROVIDER_MANIFESTS[draft.provider])
    : null;
  const activeCatalog = draft ? catalogs?.catalogs[draft.provider] : undefined;
  const catalogModels = activeCatalog?.models ?? [];
  const selectedModelMeta = draft?.model
    ? catalogModels.find((item) => item.id === draft.model) ?? null
    : null;
  const savedModelMissingFromCatalog = Boolean(
    draft?.model &&
      !selectedModelMeta &&
      (catalogModels.length > 0 || activeCatalog?.availability === "unavailable"),
  );
  const effortOptions = draft
    ? selectedModelMeta?.reasoningEfforts.length
      ? selectedModelMeta.reasoningEfforts
      : [...(activeManifest?.terminalInteraction.fallbackEfforts ?? [])]
    : [];
  const savedEffortMissing = Boolean(
    draft?.reasoningEffort && !effortOptions.includes(draft.reasoningEffort),
  );

  return (
    <Sheet
      open={draft !== null}
      onOpenChange={(open) => {
        if (!open) onRequestClose();
      }}
    >
      <SheetContent
        side="right"
        className="flex w-full flex-col overflow-y-auto sm:max-w-md"
        data-testid="agent-profile-editor-drawer"
      >
        <SheetHeader>
          <div className="flex items-center justify-between gap-2 pr-6">
            <SheetTitle>
              {draft?.mode === "create" ? "新建 Agent 预设" : "编辑 Agent 预设"}
            </SheetTitle>
            {draft?.mode === "edit" && draft.originalId ? (
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  title="复制预设"
                  disabled={saving || profiles.length >= AGENT_PROFILES_MAX_COUNT}
                  onClick={() => {
                    const current = profiles.find((item) => item.id === draft.originalId);
                    if (current) onDuplicate(current);
                  }}
                >
                  <Copy className="h-3.5 w-3.5" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 text-rose-500 hover:text-rose-400"
                  title="删除预设"
                  disabled={saving}
                  onClick={() => {
                    const current = profiles.find((item) => item.id === draft.originalId);
                    if (current) onRequestDelete(current);
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            ) : null}
          </div>
          <SheetDescription>
            保存至当前电脑 <code>settings.yaml</code> 并实时同步到 Worktree 与 Code Review 选择器。
          </SheetDescription>
        </SheetHeader>

        {draft ? (
          <form
            className="mt-4 flex flex-1 flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              onSave();
            }}
          >
            <label className="grid gap-1.5 text-sm">
              <span className="font-medium">展示名称</span>
              <Input
                required
                maxLength={80}
                data-testid="agent-profile-label-input"
                placeholder="例如：AGY Carbon 深度编码"
                disabled={saving}
                value={draft.label}
                onChange={(event) => {
                  const nextLabel = event.target.value;
                  onChangeDraft((current) => {
                    const nextId =
                      current.mode === "create" && !current.idManuallyEdited
                        ? generateUniqueAgentProfileId(
                            slugifyAgentProfileId(nextLabel || `${current.provider}-profile`),
                            profiles.map((item) => item.id),
                          )
                        : current.id;
                    return { ...current, label: nextLabel, id: nextId };
                  });
                }}
              />
            </label>

            <label className="grid gap-1.5 text-sm">
              <span className="font-medium">预设 ID</span>
              <Input
                required
                maxLength={40}
                data-testid="agent-profile-id-input"
                placeholder="例如：agy-carbon"
                disabled={saving}
                value={draft.id}
                onChange={(event) =>
                  onChangeDraft((current) => ({
                    ...current,
                    id: event.target.value,
                    idManuallyEdited: true,
                  }))
                }
              />
              <span className="text-xs text-muted-foreground">
                供 CLI（<code>rw agent-profile list</code>）与配置引用的唯一标识。
              </span>
            </label>

            <div className="grid gap-1.5 text-sm">
              <span className="font-medium">Provider</span>
              <div className="grid grid-cols-2 gap-1.5 rounded-md border border-border bg-muted/40 p-1">
                {eligibleProviders.map((provider) => {
                  const providerManifest =
                    serverManifests?.find((manifest) => manifest.id === provider) ??
                    AGENT_PROVIDER_MANIFESTS[provider];
                  return (
                  <button
                    key={provider}
                    type="button"
                    data-testid={`agent-profile-provider-${provider}`}
                    disabled={saving}
                    onClick={() =>
                      onChangeDraft((current) =>
                        current.provider !== provider
                          ? { ...current, provider, model: "", reasoningEffort: "" }
                          : current,
                      )
                    }
                    className={[
                      "rounded px-3 py-1.5 text-xs font-medium transition-colors",
                      draft.provider === provider
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:bg-background/60 hover:text-foreground",
                    ].join(" ")}
                  >
                    {`${providerManifest?.displayName ?? provider} (${provider})`}
                  </button>
                  );
                })}
              </div>
            </div>

            <div className="grid gap-1.5 text-sm">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="agent-profile-model-select" className="font-medium">
                  模型
                </label>
                <span className="inline-flex h-4 items-center gap-1 text-[11px] text-muted-foreground">
                  {catalogLoading ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin" />
                      更新目录中…
                    </>
                  ) : activeCatalog?.availability === "unavailable" ? (
                    "目录暂不可用"
                  ) : null}
                </span>
              </div>
              <select
                id="agent-profile-model-select"
                data-testid="agent-profile-model-select"
                disabled={saving || catalogLoading}
                className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm disabled:opacity-60"
                value={draft.model}
                onChange={(event) => {
                  const nextModel = event.target.value;
                  const modelMeta = catalogModels.find((item) => item.id === nextModel);
                  onChangeDraft((current) => {
                    const keepEffort =
                      !current.reasoningEffort ||
                      !modelMeta?.reasoningEfforts.length ||
                      modelMeta.reasoningEfforts.includes(current.reasoningEffort);
                    return {
                      ...current,
                      model: nextModel,
                      reasoningEffort: keepEffort ? current.reasoningEffort : "",
                    };
                  });
                }}
              >
                <option value="">跟随 CLI 默认模型</option>
                {savedModelMissingFromCatalog ? (
                  <option value={draft.model}>
                    {draft.model}（当前目录不可用 · 保留已保存值）
                  </option>
                ) : null}
                {catalogModels.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.label && model.label !== model.id
                      ? `${model.label} (${model.id})`
                      : model.id}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid gap-1.5 text-sm">
              <span className="font-medium">推理强度</span>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  disabled={saving || catalogLoading}
                  onClick={() =>
                    onChangeDraft((current) => ({ ...current, reasoningEffort: "" }))
                  }
                  className={[
                    "rounded-md border px-2.5 py-1 text-xs transition-colors disabled:opacity-60",
                    draft.reasoningEffort === ""
                      ? "border-primary bg-primary/15 font-medium text-primary"
                      : "border-border bg-background text-muted-foreground hover:text-foreground",
                  ].join(" ")}
                >
                  默认
                </button>
                {savedEffortMissing ? (
                  <button
                    type="button"
                    disabled={saving || catalogLoading}
                    onClick={() =>
                      onChangeDraft((current) => ({
                        ...current,
                        reasoningEffort: draft.reasoningEffort,
                      }))
                    }
                    className="rounded-md border border-amber-500/50 bg-amber-500/15 px-2.5 py-1 text-xs font-medium text-amber-500"
                  >
                    {draft.reasoningEffort}（已保存）
                  </button>
                ) : null}
                {effortOptions.map((effort) => (
                  <button
                    key={effort}
                    type="button"
                    data-testid={`agent-profile-effort-${effort}`}
                    disabled={saving || catalogLoading}
                    onClick={() =>
                      onChangeDraft((current) => ({ ...current, reasoningEffort: effort }))
                    }
                    className={[
                      "rounded-md border px-2.5 py-1 text-xs transition-colors disabled:opacity-60",
                      draft.reasoningEffort === effort
                        ? "border-primary bg-primary/15 font-medium text-primary"
                        : "border-border bg-background text-muted-foreground hover:text-foreground",
                    ].join(" ")}
                  >
                    {effort}
                  </button>
                ))}
              </div>
            </div>

            <label className="grid gap-1.5 text-sm">
              <div className="flex items-center justify-between">
                <span className="font-medium">适用场景说明</span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {[...draft.notes].length}/{AGENT_PROFILE_NOTES_MAX_LENGTH}
                </span>
              </div>
              <textarea
                rows={3}
                data-testid="agent-profile-notes-input"
                disabled={saving}
                placeholder="例如：复杂架构设计与多文件重构、或独立冻结快照 Code Review…"
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-60"
                value={draft.notes}
                onChange={(event) =>
                  onChangeDraft((current) => ({ ...current, notes: event.target.value }))
                }
              />
            </label>

            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                data-testid="agent-profile-default-review-checkbox"
                disabled={saving}
                checked={draft.isDefaultCodeReview}
                onChange={(event) =>
                  onChangeDraft((current) => ({
                    ...current,
                    isDefaultCodeReview: event.target.checked,
                  }))
                }
              />
              <span>设为默认代码 Review 预设</span>
            </label>

            {error ? (
              <p role="alert" className="text-xs text-rose-500">
                {error}
              </p>
            ) : null}

            <div className="mt-auto flex items-center justify-end gap-2 border-t border-border pt-4">
              <Button
                type="button"
                variant="ghost"
                disabled={saving}
                onClick={onRequestClose}
              >
                取消
              </Button>
              <Button
                type="submit"
                data-testid="agent-profile-save-button"
                disabled={saving || diskError}
              >
                {saving ? "保存中…" : "保存预设"}
              </Button>
            </div>
          </form>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
