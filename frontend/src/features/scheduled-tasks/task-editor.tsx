import { useEffect, useRef, useState } from "react";
import { useMemoizedFn, useDebounce } from "ahooks";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  AGENT_PROVIDER_MANIFESTS,
  normalizeAgentProviderId,
} from "@runweave/shared/agent-providers";
import {
  DEFAULT_FIXED_AGY_SCHEDULED_MODEL,
  scheduledProviderRequiresExplicitModel,
  type CreateScheduledTaskRequest,
  type ScheduledTask,
  type ScheduledTaskCapabilities,
  type TaskSchedule,
} from "@runweave/shared/scheduled-tasks";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "../../components/ui/dialog";
import { TaskFallbackSettings } from "./fallback-settings";
import { TaskModelSettings } from "./model-settings";
import { useScheduledApi, useRefreshTasks, scheduledKeys } from "./queries";
import { displayTime, fieldClass, RequestError } from "./presentation";

function isValidIntervalSchedule(schedule: TaskSchedule): boolean {
  return (
    schedule.kind !== "interval" ||
    (Number.isInteger(schedule.everyMinutes) &&
      schedule.everyMinutes >= 15 &&
      schedule.everyMinutes <= 1440)
  );
}

export function TaskEditor({
  task,
  capabilities,
  onClose,
  onSaved,
}: {
  task?: ScheduledTask;
  capabilities: ScheduledTaskCapabilities;
  onClose: () => void;
  onSaved: (task: ScheduledTask) => void;
}) {
  const { api, scope } = useScheduledApi();
  const refresh = useRefreshTasks();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [draft, setDraft] = useState<CreateScheduledTaskRequest>(() => ({
    name: task?.name ?? "",
    provider: task?.provider ?? "codex",
    prompt: task?.prompt ?? "",
    model:
      task?.model ||
      (task && scheduledProviderRequiresExplicitModel(task.provider)
        ? DEFAULT_FIXED_AGY_SCHEDULED_MODEL
        : ""),
    effort: task?.effort ?? "",
    fallback: task?.fallback,
    continuationPolicy: task?.continuationPolicy ?? {
      mode:
        !task &&
        capabilities.providers.find((item) => item.provider === "codex")
          ?.continuation
          ? "bounded"
          : "off",
    },
    misfirePolicy: task
      ? task.misfirePolicy
      : { mode: "catch-up-latest", maxDelaySeconds: 86400 },
    enabled: task?.enabled ?? true,
    schedule: task?.schedule ?? {
      kind: "daily",
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      localTime: "09:00",
    },
  }));
  const [validationError, setValidationError] = useState<string | null>(null);
  const requestIdentity = useRef<{ body: string; key: string } | null>(null);
  const provider = capabilities.providers.find(
    (item) => item.provider === draft.provider,
  );
  const schedule = useDebounce(draft.schedule, { wait: 350 });
  const preview = useQuery({
    queryKey: [...scheduledKeys.all(scope), "preview", schedule],
    queryFn: ({ signal }) => api.preview(schedule, signal),
    enabled:
      (schedule.kind !== "once" || Boolean(schedule.runAt)) &&
      isValidIntervalSchedule(schedule),
    staleTime: 0,
  });
  const save = useMutation({
    mutationFn: async () => {
      const normalizedFallback =
        draft.fallback?.mode === "custom"
          ? {
              mode: "custom" as const,
              provider: draft.fallback.provider,
              model: draft.fallback.model?.trim() || undefined,
              effort: draft.fallback.effort?.trim() || undefined,
            }
          : draft.fallback;
      const body = {
        ...draft,
        name: draft.name.trim(),
        prompt: draft.prompt.trim(),
        model: draft.model?.trim() || undefined,
        effort: draft.effort?.trim() || undefined,
        fallback: normalizedFallback,
      };
      if (task)
        return api.update(task.id, {
          ...body,
          expectedRevision: task.revision,
          model: body.model ?? null,
          effort: body.effort ?? null,
          fallback: normalizedFallback ?? null,
        });
      const serialized = JSON.stringify(body);
      if (requestIdentity.current?.body !== serialized)
        requestIdentity.current = {
          body: serialized,
          key: crypto.randomUUID(),
        };
      return api.create(body, requestIdentity.current.key);
    },
    onSuccess: (result) => {
      void refresh();
      if (mounted.current) onSaved(result);
    },
    onError: () => {
      void refresh();
    },
  });
  const change = <K extends keyof CreateScheduledTaskRequest>(
    key: K,
    value: CreateScheduledTaskRequest[K],
  ) => setDraft((current) => ({ ...current, [key]: value }));
  const changeKind = (kind: TaskSchedule["kind"]) => {
    const timezone = draft.schedule.timezone;
    const localTime =
      "localTime" in draft.schedule ? draft.schedule.localTime : "09:00";
    const everyMinutes =
      draft.schedule.kind === "interval" ? draft.schedule.everyMinutes : 120;
    change(
      "schedule",
      kind === "once"
        ? { kind, timezone, runAt: "" }
        : kind === "interval"
          ? { kind, timezone, everyMinutes }
          : kind === "weekly"
            ? { kind, timezone, localTime, weekdays: [1] }
            : { kind, timezone, localTime },
    );
  };
  const submit = useMemoizedFn((event: React.FormEvent) => {
    event.preventDefault();
    if (!draft.name.trim() || !draft.prompt.trim()) {
      setValidationError("请填写名称和提示词。");
      return;
    }
    if (
      scheduledProviderRequiresExplicitModel(draft.provider) &&
      !draft.model?.trim()
    ) {
      setValidationError("AGY 定时任务必须选择固定模型。");
      return;
    }
    if (draft.fallback?.mode === "custom") {
      if (
        scheduledProviderRequiresExplicitModel(draft.fallback.provider) &&
        !draft.fallback.model?.trim()
      ) {
        setValidationError("备选 Agent 为 AGY 时必须选择固定模型。");
        return;
      }
      if (
        draft.fallback.provider === draft.provider &&
        (draft.fallback.model?.trim() || "") === (draft.model?.trim() || "")
      ) {
        setValidationError("备选模型不能与主 Agent 及主模型完全相同。");
        return;
      }
    }
    if (draft.schedule.kind === "weekly" && !draft.schedule.weekdays.length) {
      setValidationError("请至少选择一个运行日期。");
      return;
    }
    if (!isValidIntervalSchedule(draft.schedule)) {
      setValidationError("循环间隔须为 15–1440 分钟的整数。");
      return;
    }
    if (
      !capabilities.enabled ||
      !provider?.available ||
      !preview.data ||
      !preview.data.occurrences.length ||
      preview.isError ||
      preview.isFetching ||
      schedule !== draft.schedule
    ) {
      setValidationError("请先选择可用 Agent 并等待时间预览通过。");
      return;
    }
    setValidationError(null);
    save.mutate();
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) onClose();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogTitle>{task ? "编辑任务" : "新建定时任务"}</DialogTitle>
        <DialogDescription>
          每次运行建立独立对话，时间预览由当前 Backend 计算。
        </DialogDescription>
        <form className="grid gap-4" onSubmit={submit}>
          <label className="grid gap-1 text-sm">
            任务名称
            <Input
              required
              maxLength={80}
              value={draft.name}
              onChange={(e) => change("name", e.target.value)}
            />
          </label>
          {provider?.continuation ? (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={draft.continuationPolicy?.mode === "bounded"}
                onChange={(event) =>
                  change("continuationPolicy", {
                    mode: event.target.checked ? "bounded" : "off",
                  })
                }
              />
              自动继续（最多 3 次，保留原对话和进度）
            </label>
          ) : null}
          <label className="grid gap-1 text-sm">
            Agent
            <select
              className={fieldClass}
              value={draft.provider}
              onChange={(e) => {
                const nextProvider = e.target
                  .value as CreateScheduledTaskRequest["provider"];
                setDraft((current) => ({
                  ...current,
                  provider: nextProvider,
                  model: scheduledProviderRequiresExplicitModel(nextProvider)
                    ? DEFAULT_FIXED_AGY_SCHEDULED_MODEL
                    : "",
                  effort: "",
                  fallback:
                    current.fallback?.mode === "disabled"
                      ? current.fallback
                      : undefined,
                  continuationPolicy: { mode: "off" },
                }));
              }}
            >
              {capabilities.providers.map((item) => {
                const canonical = normalizeAgentProviderId(item.provider);
                const label = canonical
                  ? AGENT_PROVIDER_MANIFESTS[canonical].displayName
                  : item.provider;
                return (
                  <option
                    key={item.provider}
                    value={item.provider}
                    disabled={!item.available}
                  >
                    {label}
                    {item.available ? "" : ` · ${item.reason ?? "暂不可用"}`}
                  </option>
                );
              })}
            </select>
          </label>
          {!provider?.available ? (
            <p className="text-sm text-destructive">
              {provider?.reason ?? "当前 Agent 不可用"}
            </p>
          ) : null}
          <TaskModelSettings
            key={draft.provider}
            provider={draft.provider}
            model={draft.model ?? ""}
            effort={draft.effort ?? ""}
            onChange={(model, effort) =>
              setDraft((current) => ({ ...current, model, effort }))
            }
          />
          <TaskFallbackSettings
            primaryProvider={draft.provider}
            fallback={draft.fallback}
            capabilities={capabilities}
            onChange={(fallback) =>
              setDraft((current) => ({ ...current, fallback }))
            }
          />
          <label className="grid gap-1 text-sm">
            任务提示词
            <textarea
              className={`${fieldClass} min-h-32`}
              required
              maxLength={12000}
              value={draft.prompt}
              onChange={(e) => change("prompt", e.target.value)}
              placeholder="描述任务、执行要求和期望产出；可以引用 Skill。"
            />
          </label>
          <section className="grid gap-3 rounded-lg border p-3">
            <label className="grid gap-1 text-sm">
              时间规则
              <select
                className={fieldClass}
                value={draft.schedule.kind}
                onChange={(e) =>
                  changeKind(e.target.value as TaskSchedule["kind"])
                }
              >
                <option value="daily">每天</option>
                <option value="weekdays">工作日</option>
                <option value="weekly">每周</option>
                <option value="interval">按间隔重复</option>
                <option value="once">仅一次</option>
              </select>
            </label>
            {draft.schedule.kind === "once" ? (
              <label className="grid gap-1 text-sm">
                执行时间（UTC）
                <Input
                  type="datetime-local"
                  required
                  value={draft.schedule.runAt.slice(0, 16)}
                  onChange={(e) =>
                    change("schedule", {
                      kind: "once",
                      timezone: draft.schedule.timezone,
                      runAt: e.target.value ? `${e.target.value}:00.000Z` : "",
                    })
                  }
                />
                <span className="text-xs text-muted-foreground">
                  下方预览按所选时区显示。
                </span>
              </label>
            ) : draft.schedule.kind === "interval" ? (
              <label className="grid gap-1 text-sm">
                重复间隔（分钟，15–1440）
                <Input
                  type="number"
                  required
                  min={15}
                  max={1440}
                  step={1}
                  value={
                    Number.isFinite(draft.schedule.everyMinutes) &&
                    draft.schedule.everyMinutes > 0
                      ? draft.schedule.everyMinutes
                      : ""
                  }
                  onChange={(e) =>
                    change("schedule", {
                      kind: "interval",
                      timezone: draft.schedule.timezone,
                      everyMinutes:
                        e.target.value === ""
                          ? Number.NaN
                          : Number(e.target.value),
                    })
                  }
                />
                <span className="text-xs text-muted-foreground">
                  支持 15–1440 分钟（例如 120 表示每 2 小时执行一次）。
                </span>
              </label>
            ) : (
              <label className="grid gap-1 text-sm">
                当地时间
                <Input
                  type="time"
                  required
                  value={draft.schedule.localTime}
                  onChange={(e) =>
                    change("schedule", {
                      ...draft.schedule,
                      localTime: e.target.value,
                    } as TaskSchedule)
                  }
                />
              </label>
            )}
            {draft.schedule.kind === "weekly" ? (
              <div className="flex flex-wrap gap-3">
                {[1, 2, 3, 4, 5, 6, 0].map((day) => (
                  <label key={day} className="flex items-center gap-1 text-sm">
                    <input
                      type="checkbox"
                      checked={
                        draft.schedule.kind === "weekly" &&
                        draft.schedule.weekdays.includes(day)
                      }
                      onChange={(e) => {
                        if (draft.schedule.kind === "weekly")
                          change("schedule", {
                            ...draft.schedule,
                            weekdays: e.target.checked
                              ? [...draft.schedule.weekdays, day]
                              : draft.schedule.weekdays.filter(
                                  (d) => d !== day,
                                ),
                          });
                      }}
                    />
                    周{"日一二三四五六"[day]}
                  </label>
                ))}
              </div>
            ) : null}
            <label className="grid gap-1 text-sm">
              时区
              <Input
                required
                value={draft.schedule.timezone}
                onChange={(e) =>
                  change("schedule", {
                    ...draft.schedule,
                    timezone: e.target.value,
                  })
                }
                placeholder="Asia/Shanghai"
              />
            </label>
            <div aria-live="polite" className="text-xs text-muted-foreground">
              {!isValidIntervalSchedule(draft.schedule) ? (
                "循环间隔须为 15–1440 分钟的整数。"
              ) : preview.isFetching || schedule !== draft.schedule ? (
                "正在计算…"
              ) : preview.data ? (
                <>
                  接下来运行：
                  {preview.data.occurrences.map((at) => (
                    <div key={at}>
                      {displayTime(at, draft.schedule.timezone)}
                    </div>
                  ))}
                  {!preview.data.occurrences.length ? "没有未来执行时间" : null}
                </>
              ) : null}
            </div>
            <RequestError error={preview.error} />
          </section>
          <section className="grid gap-3 rounded-lg border p-3">
            <label className="grid gap-1 text-sm">
              错过执行时间
              <select
                className={fieldClass}
                value={draft.misfirePolicy.mode}
                onChange={(e) =>
                  change(
                    "misfirePolicy",
                    e.target.value === "skip"
                      ? { mode: "skip" }
                      : { mode: "catch-up-latest", maxDelaySeconds: 86400 },
                  )
                }
              >
                <option value="catch-up-latest">恢复后补最近一次</option>
                <option value="skip">错过就跳过</option>
              </select>
            </label>
            {draft.misfirePolicy.mode === "catch-up-latest" ? (
              <label className="grid gap-1 text-sm">
                允许延迟（小时）
                <Input
                  type="number"
                  required
                  min={1}
                  max={168}
                  step={1}
                  value={draft.misfirePolicy.maxDelaySeconds / 3600 || ""}
                  onChange={(e) =>
                    change("misfirePolicy", {
                      mode: "catch-up-latest",
                      maxDelaySeconds: Number(e.target.value) * 3600,
                    })
                  }
                />
              </label>
            ) : null}
            <p className="text-xs text-muted-foreground">
              {draft.misfirePolicy.mode === "catch-up-latest"
                ? "在允许延迟内只补最近一次，更早的安排合并忽略；已有运行时不重复启动。"
                : "超过计划时间 60 秒仍未调度则跳过，等待下一次安排。"}
            </p>
          </section>
          {validationError ? (
            <p role="alert" className="text-sm text-destructive">
              {validationError}
            </p>
          ) : null}
          <RequestError error={save.error} />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={save.isPending}
              onClick={onClose}
            >
              取消
            </Button>
            <Button
              type="submit"
              disabled={
                save.isPending || !capabilities.enabled || !provider?.available
              }
            >
              {save.isPending ? "正在保存…" : "保存任务"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
