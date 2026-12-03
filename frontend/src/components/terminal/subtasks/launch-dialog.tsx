import { useMemoizedFn } from "ahooks";
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AgentModelCatalogsResponse } from "@runweave/shared/agent-model-catalog";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import type { TerminalTaskProvider } from "@runweave/shared/terminal/task";
import { useAgentProfiles } from "../../../features/terminal/queries/agent-profiles";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { useCreateTerminalSubtaskMutation } from "../../../features/terminal/queries/tasks";
import { useSubtaskUiStore } from "../../../features/terminal/state/subtask-ui-store";
import { formatTerminalSessionName } from "../../../features/terminal/state/session-name";
import {
  effortLabel,
  ModelEffortPicker,
} from "../../../features/agent-models/model-effort-picker";
import { getAgentModelCatalogs } from "../../../services/agent-model-catalog";
import { HttpError } from "../../../services/http";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";

const BARE_CODEX_OPTION = "__bare_codex__";
const BARE_AGY_OPTION = "__bare_agy__";
const MAX_INSTRUCTION_CHARS = 64_000;

function generateSubtaskId(): string {
  const bytes = new Uint8Array(4);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `sub-${hex}`;
}

export function SubtaskLaunchDialog({
  open,
  session,
  activePanelId,
  onClose,
}: {
  open: boolean;
  session: TerminalSessionListItem | null;
  activePanelId: string | null;
  onClose: () => void;
}) {
  const { apiBase, token, scope } = useTerminalRuntime();
  const agentProfilesQuery = useAgentProfiles();
  const profiles = useMemo(
    () => agentProfilesQuery.data?.profiles ?? [],
    [agentProfilesQuery.data?.profiles],
  );
  const catalogsQuery = useQuery<AgentModelCatalogsResponse>({
    queryKey: ["connection", scope, "agent-model-catalogs"],
    enabled: Boolean(open && apiBase && token),
    queryFn: ({ signal }) => getAgentModelCatalogs(apiBase, token, signal),
    staleTime: 60_000,
    retry: false,
  });

  const createMutation = useCreateTerminalSubtaskMutation();
  const showNotice = useSubtaskUiStore((state) => state.showNotice);

  const [goal, setGoal] = useState("");
  const [text, setText] = useState("");
  const [verifyCommandsText, setVerifyCommandsText] = useState("");
  const [selection, setSelection] = useState<string>(BARE_CODEX_OPTION);
  const [customModel, setCustomModel] = useState("");
  const [customEffort, setCustomEffort] = useState("");
  const [submitError, setSubmitError] = useState<string | null>(null);

  const refetchAgentProfiles = useMemoizedFn(() => {
    void agentProfilesQuery.refetch();
  });

  useEffect(() => {
    if (!open) return;
    refetchAgentProfiles();
    setGoal("");
    setText("");
    setVerifyCommandsText("");
    setCustomModel("");
    setCustomEffort("");
    setSubmitError(null);
    const firstAvailable = profiles.find(
      (profile) => profile.availability === "available",
    );
    setSelection(firstAvailable?.id ?? BARE_CODEX_OPTION);
  }, [open, profiles, refetchAgentProfiles, session?.terminalSessionId]);

  const isBareProvider =
    selection === BARE_CODEX_OPTION || selection === BARE_AGY_OPTION;
  const bareProvider: TerminalTaskProvider =
    selection === BARE_AGY_OPTION ? "agy" : "codex";
  const selectedProfile = isBareProvider
    ? null
    : (profiles.find((profile) => profile.id === selection) ?? null);

  const providerCatalog = catalogsQuery.data?.catalogs?.[bareProvider];

  const catalogModels = useMemo(
    () =>
      providerCatalog?.availability === "available"
        ? providerCatalog.models
        : [],
    [providerCatalog],
  );

  const selectedModelMeta = useMemo(
    () => catalogModels.find((item) => item.id === customModel) ?? null,
    [catalogModels, customModel],
  );

  const modelSummary = customModel
    ? `${selectedModelMeta?.label ?? customModel} · ${customEffort ? effortLabel(customEffort) : "模型默认强度"}`
    : "使用默认模型与思考强度";

  const canSubmit = Boolean(
    session &&
      !createMutation.isPending &&
      goal.trim().length > 0 &&
      text.trim().length > 0 &&
      text.length <= MAX_INSTRUCTION_CHARS &&
      (isBareProvider || selectedProfile?.availability === "available"),
  );

  const handleSubmit = useMemoizedFn(async (event: React.FormEvent) => {
    event.preventDefault();
    if (!session || !canSubmit) return;
    setSubmitError(null);

    const verifyCommands = verifyCommandsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    try {
      const created = await createMutation.mutateAsync({
        taskId: generateSubtaskId(),
        projectId: session.projectId,
        cwd: session.cwd,
        goal: goal.trim(),
        sourceTerminalSessionId: session.terminalSessionId,
        deliverToSource: true,
        ...(activePanelId ? { replyTo: { panelId: activePanelId } } : {}),
        ...(isBareProvider
          ? {
              provider: bareProvider,
              ...(customModel.trim() ? { model: customModel.trim() } : {}),
              ...(customEffort.trim()
                ? { reasoningEffort: customEffort.trim() }
                : {}),
            }
          : { profileId: selection }),
        initialDispatch: {
          dispatchId: "r1",
          text,
          ...(verifyCommands.length > 0 ? { verifyCommands } : {}),
        },
      });
      onClose();
      showNotice({
        tone: "success",
        title: "子任务已在后台启动",
        message: `${created.goal}（${created.taskId}），完成后将自动回传当前父终端`,
      });
    } catch (error) {
      if (error instanceof HttpError) {
        setSubmitError(error.message);
      } else {
        setSubmitError(error instanceof Error ? error.message : String(error));
      }
    }
  });

  if (!open || !session) {
    return null;
  }

  const parentLabel = formatTerminalSessionName({
    alias: session.alias,
    cwd: session.cwd,
    activeCommand: session.activeCommand,
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !createMutation.isPending) {
          onClose();
        }
      }}
    >
      <DialogContent
        data-testid="subtask-launch-dialog"
        className="max-h-[85vh] max-w-xl overflow-y-auto border-slate-700 bg-slate-950 text-slate-100"
      >
        <DialogHeader>
          <DialogTitle>派发同工作区子任务</DialogTitle>
          <DialogDescription className="truncate text-slate-400">
            父终端：{parentLabel} · 工作目录：{session.cwd}
          </DialogDescription>
        </DialogHeader>
        <form className="grid gap-3.5 text-sm" onSubmit={handleSubmit}>
          <div className="grid gap-1.5">
            <Label htmlFor="subtask-goal">职责目标（必填）</Label>
            <Input
              id="subtask-goal"
              data-testid="subtask-launch-goal-input"
              value={goal}
              maxLength={240}
              autoFocus
              disabled={createMutation.isPending}
              placeholder="例如：补充 API 错误映射并运行 backend typecheck"
              onChange={(event) => setGoal(event.target.value)}
            />
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="subtask-text">任务说明（必填）</Label>
            <textarea
              id="subtask-text"
              data-testid="subtask-launch-text-input"
              value={text}
              rows={5}
              maxLength={MAX_INSTRUCTION_CHARS}
              disabled={createMutation.isPending}
              className="flex min-h-[112px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              placeholder="详细描述范围、验收口径及不要改动的文件；将写入 0600 任务单交由子终端非交互执行。"
              onChange={(event) => setText(event.target.value)}
            />
          </div>

          <div className="grid gap-2">
            <Label>目标 Agent 与模型</Label>
            <div
              role="radiogroup"
              aria-label="选择子任务 Agent"
              className="grid gap-1.5"
            >
              {profiles.map((profile) => {
                const unavailable = profile.availability !== "available";
                const checked = selection === profile.id;
                return (
                  <label
                    key={profile.id}
                    data-testid={`subtask-profile-option-${profile.id}`}
                    className={[
                      "grid cursor-pointer gap-0.5 rounded-lg border px-3 py-2 text-xs transition-colors",
                      checked
                        ? "border-sky-500 bg-sky-500/10"
                        : "border-slate-800 bg-slate-900/60 hover:border-slate-700",
                      unavailable ? "opacity-55" : "",
                    ].join(" ")}
                  >
                    <div className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="subtask-agent-selection"
                        value={profile.id}
                        checked={checked}
                        disabled={createMutation.isPending || unavailable}
                        onChange={() => {
                          setSelection(profile.id);
                          setCustomModel("");
                          setCustomEffort("");
                        }}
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
                    </div>
                    {unavailable && profile.availabilityReason ? (
                      <p className="pl-5 text-[11px] text-amber-300">
                        不可用：{profile.availabilityReason}
                      </p>
                    ) : null}
                  </label>
                );
              })}

              <div className="grid grid-cols-2 gap-1.5">
                {[
                  {
                    value: BARE_CODEX_OPTION,
                    label: "Codex（自定义/默认）",
                    testId: "subtask-provider-option-codex",
                  },
                  {
                    value: BARE_AGY_OPTION,
                    label: "AGY（自定义/默认）",
                    testId: "subtask-provider-option-agy",
                  },
                ].map((option) => {
                  const checked = selection === option.value;
                  return (
                    <label
                      key={option.value}
                      data-testid={option.testId}
                      className={[
                        "flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-xs transition-colors",
                        checked
                          ? "border-sky-500 bg-sky-500/10"
                          : "border-slate-800 bg-slate-900/60 hover:border-slate-700",
                      ].join(" ")}
                    >
                      <input
                        type="radio"
                        name="subtask-agent-selection"
                        value={option.value}
                        checked={checked}
                        disabled={createMutation.isPending}
                        onChange={() => {
                          setSelection(option.value);
                          setCustomModel("");
                          setCustomEffort("");
                        }}
                      />
                      <span className="font-medium text-slate-100">
                        {option.label}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>

            {isBareProvider ? (
              <div className="flex flex-col gap-1.5 pt-1">
                <ModelEffortPicker
                  models={catalogModels}
                  model={customModel}
                  effort={customEffort}
                  summary={modelSummary}
                  label={`${bareProvider} 模型与推理强度`}
                  allowDefaultEffort
                  disabled={
                    createMutation.isPending ||
                    catalogsQuery.isPending ||
                    catalogModels.length === 0
                  }
                  onChange={(model, effort) => {
                    setCustomModel(model);
                    setCustomEffort(effort);
                  }}
                />
                {customModel ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 self-start px-2 text-xs text-slate-400"
                    onClick={() => {
                      setCustomModel("");
                      setCustomEffort("");
                    }}
                  >
                    恢复默认模型
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="subtask-verify-commands">
              验证命令（可选，每行一条）
            </Label>
            <textarea
              id="subtask-verify-commands"
              data-testid="subtask-launch-verify-input"
              value={verifyCommandsText}
              rows={2}
              disabled={createMutation.isPending}
              className="flex min-h-[60px] w-full rounded-md border border-input bg-transparent px-3 py-2 font-mono text-xs shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              placeholder={"pnpm --filter @runweave/backend typecheck"}
              onChange={(event) => setVerifyCommandsText(event.target.value)}
            />
          </div>

          {submitError ? (
            <p
              role="alert"
              data-testid="subtask-launch-error"
              className="rounded-md border border-rose-800 bg-rose-950/40 px-3 py-2 text-xs text-rose-200"
            >
              {submitError}
            </p>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={createMutation.isPending}
              onClick={onClose}
            >
              取消
            </Button>
            <Button
              type="submit"
              data-testid="subtask-launch-submit-button"
              disabled={!canSubmit}
            >
              {createMutation.isPending ? "正在启动子任务…" : "启动子任务"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
