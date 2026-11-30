import { useMemoizedFn } from "ahooks";
import { Check, Copy, ExternalLink, RefreshCw, Terminal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  AgentCliHealthEntry,
  AgentCliHealthResponse,
} from "@runweave/shared/agent-model-catalog";
import { Button } from "../../components/ui/button";
import { getAgentCliHealth } from "../../services/agent-model-catalog";
import { copyRuntimeStatusText } from "./copy";

const PACKAGE_MANAGER_LABELS: Record<
  AgentCliHealthEntry["packageManager"],
  string
> = {
  npm: "npm",
  pnpm: "pnpm",
  homebrew: "Homebrew",
  unknown: "未识别包管理器",
};

function formatTimestamp(iso: string | null): string {
  if (!iso) return "尚未刷新";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "尚未刷新";
  return new Intl.DateTimeFormat(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(parsed);
}

export function AgentCliHealthCard({
  apiBase,
  token,
}: {
  apiBase: string;
  token: string | null;
}) {
  const [data, setData] = useState<AgentCliHealthResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const load = useMemoizedFn(async (forceRefresh: boolean) => {
    if (!token) {
      setData(null);
      setError(null);
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    if (forceRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const response = await getAgentCliHealth(apiBase, token, {
        refresh: forceRefresh,
        signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        setData(response);
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(
          cause instanceof Error
            ? cause.message
            : "无法读取本机 Agent CLI 状态",
        );
      }
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  });

  useEffect(() => {
    void load(false);
    return () => {
      abortRef.current?.abort();
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, [apiBase, token, load]);

  const copyValue = useMemoizedFn(async (key: string, value: string) => {
    const ok = await copyRuntimeStatusText(value);
    if (!ok) {
      setError("复制失败，请检查系统剪贴板权限。");
      return;
    }
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    setCopiedKey(key);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey(null);
      copyTimerRef.current = null;
    }, 1800);
  });

  const openDocs = useMemoizedFn((url: string) => {
    if (window.electronAPI?.openExternal) {
      void window.electronAPI.openExternal(url);
      return;
    }
    window.open(url, "_blank", "noreferrer");
  });

  if (!token) return null;

  const visibleClis = (data?.clis ?? []).filter(
    (entry) => entry.id !== "traex" || entry.installed,
  );
  const refreshMinutes = data
    ? Math.max(1, Math.round(data.backgroundRefreshIntervalMs / 60_000))
    : 30;

  return (
    <section
      className="space-y-3 rounded-2xl border border-border/70 bg-card/60 p-4"
      aria-label="Agent CLI 版本与目录"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 font-semibold">
            <Terminal className="h-4 w-4 text-muted-foreground" />
            Agent CLI 版本与模型目录
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            集中展示当前电脑的 agy / codex / claude / pi 安装路径、版本与目录刷新时间；活跃 Provider 每 {refreshMinutes} 分钟静默刷新目录。
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          disabled={loading || refreshing}
          onClick={() => void load(true)}
        >
          <RefreshCw
            className={`mr-1.5 h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`}
          />
          {refreshing ? "刷新目录中…" : "刷新目录"}
        </Button>
      </div>

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {loading && !data ? (
        <p className="py-4 text-xs text-muted-foreground">
          正在读取 Agent CLI 版本信息…
        </p>
      ) : (
        <div className="divide-y divide-border/60 rounded-xl border border-border/60 bg-background/60">
          {visibleClis.map((cli) => {
            const pathKey = `path:${cli.id}`;
            const upgradeKey = `upgrade:${cli.id}`;
            return (
              <div
                key={cli.id}
                data-agent-cli-health={cli.id}
                data-agent-cli-installed={String(cli.installed)}
                className="space-y-1.5 p-3 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`h-2 w-2 rounded-full ${cli.installed ? "bg-emerald-500" : "bg-slate-400"}`}
                    />
                    <span className="text-sm font-medium">{cli.label}</span>
                    <span className="rounded-full border border-border px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                      {cli.installed ? (cli.version ?? "已安装") : "未安装"}
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    {cli.upgradeCommand ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 gap-1 px-2 text-xs"
                        title={cli.upgradeCommand}
                        onClick={() =>
                          void copyValue(upgradeKey, cli.upgradeCommand!)
                        }
                      >
                        {copiedKey === upgradeKey ? (
                          <Check className="h-3 w-3 text-emerald-500" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        {copiedKey === upgradeKey ? "已复制命令" : "复制升级命令"}
                      </Button>
                    ) : cli.docsUrl ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 gap-1 px-2 text-xs"
                        onClick={() => openDocs(cli.docsUrl!)}
                      >
                        升级说明
                        <ExternalLink className="h-3 w-3" />
                      </Button>
                    ) : null}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="shrink-0">路径：</span>
                    <span
                      className="truncate font-mono"
                      title={cli.binaryPath ?? cli.command}
                    >
                      {cli.binaryPath ?? `未在 PATH 中找到 ${cli.command}`}
                    </span>
                    {cli.binaryPath ? (
                      <button
                        type="button"
                        aria-label={`复制 ${cli.label} 路径`}
                        className="shrink-0 rounded p-0.5 hover:bg-muted hover:text-foreground"
                        onClick={() => void copyValue(pathKey, cli.binaryPath!)}
                      >
                        {copiedKey === pathKey ? (
                          <Check className="h-3 w-3 text-emerald-500" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </button>
                    ) : null}
                  </div>
                  <span className="shrink-0">
                    安装方式：{PACKAGE_MANAGER_LABELS[cli.packageManager]}
                  </span>
                </div>

                {cli.catalogSource !== null ? (
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
                    <span>
                      目录刷新：{formatTimestamp(cli.catalogRefreshedAt)}
                    </span>
                    <span>模型数：{cli.modelCount ?? 0}</span>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
