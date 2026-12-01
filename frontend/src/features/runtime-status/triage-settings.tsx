import { useMemoizedFn } from "ahooks";
import { Bot } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AgentModelCatalogsResponse } from "@runweave/shared/agent-model-catalog";
import type {
  ConfigurationValue,
  PublicConfigurationStatus,
} from "@runweave/shared/configuration";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { getAgentModelCatalogs } from "../../services/agent-model-catalog";
import { requestConfiguration } from "../../services/configuration";
import { ConfigurationModelSetting } from "../configuration/model-setting";
import { useRuntimeStatusTriage } from "./use-runtime-status-triage";

export function RuntimeStatusTriageSettings({
  apiBase,
  token,
}: {
  apiBase: string;
  token: string | null;
}) {
  const triage = useRuntimeStatusTriage(apiBase, token, Boolean(token));
  const [config, setConfig] = useState<PublicConfigurationStatus | null>(null);
  const [catalogs, setCatalogs] = useState<AgentModelCatalogsResponse | null>(
    null,
  );
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(false);
  const [includeWarnings, setIncludeWarnings] = useState(false);
  const [graceMinutes, setGraceMinutes] = useState("10");
  const [cooldownMinutes, setCooldownMinutes] = useState("30");
  const [maxAttempts, setMaxAttempts] = useState("2");
  const [maxRunsPer24Hours, setMaxRunsPer24Hours] = useState("6");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");

  const abortRef = useRef<AbortController | null>(null);

  const syncFromConfig = useMemoizedFn((next: PublicConfigurationStatus) => {
    setConfig(next);
    setEnabled(next.values["runtimeStatusTriage.enabled"] === true);
    setIncludeWarnings(
      next.values["runtimeStatusTriage.includeWarnings"] === true,
    );
    const graceSec =
      typeof next.values["runtimeStatusTriage.gracePeriodSeconds"] === "number"
        ? next.values["runtimeStatusTriage.gracePeriodSeconds"]
        : 600;
    setGraceMinutes(String(Math.max(1, Math.round(graceSec / 60))));
    const cd =
      typeof next.values["runtimeStatusTriage.cooldownMinutes"] === "number"
        ? next.values["runtimeStatusTriage.cooldownMinutes"]
        : 30;
    setCooldownMinutes(String(cd));
    const attempts =
      typeof next.values["runtimeStatusTriage.maxAttemptsPerEpisode"] ===
      "number"
        ? next.values["runtimeStatusTriage.maxAttemptsPerEpisode"]
        : 2;
    setMaxAttempts(String(attempts));
    const daily =
      typeof next.values["runtimeStatusTriage.maxRunsPer24Hours"] === "number"
        ? next.values["runtimeStatusTriage.maxRunsPer24Hours"]
        : 6;
    setMaxRunsPer24Hours(String(daily));
    setModel(
      typeof next.values["runtimeStatusTriage.model"] === "string"
        ? next.values["runtimeStatusTriage.model"]
        : "",
    );
    setEffort(
      typeof next.values["runtimeStatusTriage.effort"] === "string"
        ? next.values["runtimeStatusTriage.effort"]
        : "",
    );
  });

  const loadCatalogs = useMemoizedFn(async (signal?: AbortSignal) => {
    if (!token) return;
    setCatalogLoading(true);
    try {
      const cat = await getAgentModelCatalogs(apiBase, token, signal);
      if (!signal?.aborted) setCatalogs(cat);
    } catch {
      // Keep existing values editable if model catalog probing fails.
    } finally {
      if (!signal?.aborted) setCatalogLoading(false);
    }
  });

  const loadAll = useMemoizedFn(async () => {
    if (!token) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    setError(null);
    void loadCatalogs(controller.signal);
    try {
      const cfg = await requestConfiguration(apiBase, token, controller.signal);
      if (controller.signal.aborted) return;
      syncFromConfig(cfg);
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : "读取自动排查配置失败");
      }
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false);
      }
    }
  });

  useEffect(() => {
    void loadAll();
    return () => abortRef.current?.abort();
  }, [apiBase, token, loadAll]);

  const handleSave = useMemoizedFn(async () => {
    if (!token || !config || config.savedRevision == null || !config.digest)
      return;
    const graceSec = Math.round(Number(graceMinutes) * 60);
    const cdMin = Math.round(Number(cooldownMinutes));
    const attemptsNum = Math.round(Number(maxAttempts));
    const dailyNum = Math.round(Number(maxRunsPer24Hours));
    if (
      !Number.isFinite(graceSec) ||
      graceSec < 60 ||
      graceSec > 3600 ||
      !Number.isFinite(cdMin) ||
      cdMin < 5 ||
      cdMin > 1440 ||
      !Number.isFinite(attemptsNum) ||
      attemptsNum < 1 ||
      attemptsNum > 5 ||
      !Number.isFinite(dailyNum) ||
      dailyNum < 1 ||
      dailyNum > 24
    ) {
      setError("数值超出允许范围（宽限 1–60 分钟、冷却 5–1440 分钟、单周期 1–5 次、24 小时 1–24 次）。");
      return;
    }

    setBusy(true);
    setError(null);
    setSavedNotice(null);
    const controller = new AbortController();
    abortRef.current = controller;
    const changes: Record<string, ConfigurationValue> = {
      "runtimeStatusTriage.enabled": enabled,
      "runtimeStatusTriage.includeWarnings": includeWarnings,
      "runtimeStatusTriage.gracePeriodSeconds": graceSec,
      "runtimeStatusTriage.cooldownMinutes": cdMin,
      "runtimeStatusTriage.maxAttemptsPerEpisode": attemptsNum,
      "runtimeStatusTriage.maxRunsPer24Hours": dailyNum,
      "runtimeStatusTriage.model": model.trim() || null,
      "runtimeStatusTriage.effort": effort.trim() || null,
    };
    try {
      const next = await requestConfiguration(
        apiBase,
        token,
        controller.signal,
        {
          expectedRevision: config.savedRevision,
          expectedDigest: config.digest,
          expectedEnvironment: config.environment,
          changes,
        },
      );
      if (controller.signal.aborted) return;
      syncFromConfig(next);
      setSavedNotice("配置已保存并热重载生效。");
      void triage.refresh();
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : "保存失败");
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  });

  if (!token || !triage.supported) return null;

  const modelField = config?.fields.find(
    (field) => field.path === "runtimeStatusTriage.model",
  );
  const currentMode =
    triage.snapshot?.policy.mode ??
    (config?.values["runtimeStatusTriage.mode"] === "read-only"
      ? "read-only"
      : "safe-remediate");

  return (
    <section
      className="space-y-4 rounded-xl border border-border/70 bg-card/50 p-4"
      aria-label="运行异常 AI 自动排查设置"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <Bot className="h-4 w-4" />
            运行异常 AI 自动排查
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Runtime Status 根因异常持续超过宽限时间仍未自愈时，自动在隔离工作目录拉起后台 Codex 排查并按权限恢复复验。
          </p>
        </div>
        {triage.snapshot ? (
          <span className="rounded-full border border-border/70 bg-background px-2.5 py-0.5 text-[11px] text-muted-foreground">
            今日配额 {triage.snapshot.quota.usedInLast24Hours} /{" "}
            {triage.snapshot.quota.limitPer24Hours}
          </span>
        ) : null}
      </div>

      {triage.snapshot?.readinessMessage && enabled ? (
        <p
          role="status"
          className="rounded-lg border border-amber-500/35 bg-amber-500/[0.06] px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        >
          {triage.snapshot.readinessMessage}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-red-500">
          {error}
        </p>
      ) : null}
      {savedNotice ? (
        <p role="status" className="text-xs text-emerald-600 dark:text-emerald-400">
          {savedNotice}
        </p>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/60 px-3 py-2.5 text-xs">
          <span>启用异常自动排查</span>
          <input
            type="checkbox"
            checked={enabled}
            disabled={busy}
            onChange={(event) => setEnabled(event.target.checked)}
          />
        </label>
        <label className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/60 px-3 py-2.5 text-xs">
          <span>同时包含 Warning 级别项</span>
          <input
            type="checkbox"
            checked={includeWarnings}
            disabled={busy}
            onChange={(event) => setIncludeWarnings(event.target.checked)}
          />
        </label>
      </div>

      <div className="rounded-lg border border-border/60 bg-background/60 px-3 py-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-foreground">权限档位</span>
          <span className="rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground">
            {currentMode === "safe-remediate"
              ? "分级自动修复（safe-remediate）"
              : "仅只读排查（read-only）"}
          </span>
        </div>
        <p className="mt-1 text-[11px] text-muted-foreground">
          为防止远端提权，权限档位仅允许在目标电脑本机通过{" "}
          <code className="font-mono">rw config set runtimeStatusTriage.mode</code>{" "}
          修改。
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-4">
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">延迟宽限（分钟）</span>
          <Input
            type="number"
            min={1}
            max={60}
            value={graceMinutes}
            disabled={busy}
            onChange={(event) => setGraceMinutes(event.target.value)}
          />
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">首次冷却（分钟）</span>
          <Input
            type="number"
            min={5}
            max={1440}
            value={cooldownMinutes}
            disabled={busy}
            onChange={(event) => setCooldownMinutes(event.target.value)}
          />
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">单周期上限（次）</span>
          <Input
            type="number"
            min={1}
            max={5}
            value={maxAttempts}
            disabled={busy}
            onChange={(event) => setMaxAttempts(event.target.value)}
          />
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">24h 配额（次）</span>
          <Input
            type="number"
            min={1}
            max={24}
            value={maxRunsPer24Hours}
            disabled={busy}
            onChange={(event) => setMaxRunsPer24Hours(event.target.value)}
          />
        </label>
      </div>

      {modelField ? (
        <div className="space-y-1.5 rounded-lg border border-border/60 bg-background/60 p-3">
          <p className="text-xs font-medium text-foreground">排查模型</p>
          <ConfigurationModelSetting
            field={modelField}
            model={model}
            effort={effort}
            defaultEffort=""
            catalog={catalogs?.catalogs.codex}
            loading={catalogLoading}
            disabled={busy}
            onRetry={() => void loadAll()}
            onChange={(nextModel, nextEffort) => {
              setModel(nextModel ?? "");
              setEffort(nextEffort ?? "");
            }}
          />
        </div>
      ) : null}

      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => void loadAll()}
        >
          重新读取
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={busy || !config || config.savedRevision == null}
          onClick={() => void handleSave()}
        >
          {busy ? "保存中…" : "保存策略"}
        </Button>
      </div>
    </section>
  );
}
