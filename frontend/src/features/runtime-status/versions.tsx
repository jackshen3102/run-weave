import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { useMemoizedFn } from "ahooks";
import {
  RUNTIME_VERSION_FACT_PREFIX,
  runtimeBuildInfo,
  runtimeVersionFacts,
} from "@runweave/shared/runtime-version";
import type {
  RuntimeStatusFact,
  RuntimeStatusItem,
  RuntimeStatusReport,
} from "@runweave/shared/runtime-status";
import { copyRuntimeStatusText } from "./copy";
import { buildRuntimeServiceMap } from "./services";

const COMPONENTS = [
  ["backend.process", "Backend"],
  ["backend.cli-version", "CLI（节点 rw）"],
  ["app-server.process", "App Server"],
  ["electron.process", "Desktop"],
  ["feishu.bridge-lease", "飞书 Bridge"],
  ["research-mcp.process", "调查 MCP"],
  ["snapshot-host.process", "快照分享 Host"],
  ["push-gateway.process", "推送网关"],
  ["suiji-server.process", "随记服务"],
  ["remote-desktop-host.process", "RemoteDesk Host"],
] as const;

const frontendFacts = runtimeVersionFacts(runtimeBuildInfo());

function CompactVersionRow({
  label,
  facts,
  historical = false,
  installation = "unknown",
  serviceId,
}: {
  label: string;
  facts: RuntimeStatusFact[];
  historical?: boolean;
  installation?: "current" | "restart-required" | "unknown";
  serviceId?: string;
}) {
  const [copied, setCopied] = useState(false);
  const copy = useMemoizedFn(async () => {
    await copyRuntimeStatusText(
      `${label}\n${facts.map((fact) => `${fact.label}: ${fact.value}`).join("\n")}`,
    );
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  });
  const version = facts.find(
    (fact) => fact.id === `${RUNTIME_VERSION_FACT_PREFIX}number`,
  );
  const extraFacts = facts.filter((fact) => fact !== version);

  return (
    <div
      className="min-w-0 border-t border-border/50 py-2.5 first:border-0"
      data-runtime-version={label}
      data-runtime-service={serviceId}
      data-runtime-installation={serviceId ? installation : undefined}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="text-xs font-medium text-foreground">{label}</span>
          {installation === "restart-required" ? (
            <span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
              需重启生效
            </span>
          ) : null}
          {historical ? (
            <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
              历史
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <span className="font-mono text-xs text-muted-foreground">
            {version?.value ?? "未上报"}
          </span>
          {facts.length > 0 ? (
            <button
              type="button"
              aria-label={`复制 ${label} 版本`}
              className="shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => void copy()}
            >
              {copied ? (
                <Check className="h-3 w-3 text-emerald-600" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
            </button>
          ) : null}
        </div>
      </div>
      {extraFacts.length > 0 ? (
        <details className="mt-1 text-[11px] text-muted-foreground">
          <summary className="cursor-pointer select-none hover:text-foreground">
            构建详情
          </summary>
          <dl className="mt-1.5 space-y-0.5 rounded-md bg-muted/40 px-2.5 py-2">
            {extraFacts.map((fact) => (
              <div key={fact.id} className="flex flex-wrap gap-x-1">
                <dt className="text-muted-foreground">{fact.label}：</dt>
                <dd className="break-all font-mono text-foreground/90">
                  {fact.value}
                </dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}
    </div>
  );
}

export function RuntimeVersions({
  items,
  reports = [],
  includeFrontend = false,
}: {
  items: RuntimeStatusItem[];
  reports?: RuntimeStatusReport[];
  includeFrontend?: boolean;
}) {
  const [showUnreported, setShowUnreported] = useState(false);
  const serviceMap = buildRuntimeServiceMap(reports);

  const entries = COMPONENTS.filter(
    ([id]) => id !== "electron.process" || items.some((item) => item.id === id),
  ).map(([id, label]) => {
    const item = items.find((entry) => entry.id === id);
    const service = serviceMap.get(id);
    const facts =
      item?.facts.filter((fact) =>
        fact.id.startsWith(RUNTIME_VERSION_FACT_PREFIX),
      ) ?? [];
    const historical =
      !!item && ["blocked", "unhealthy", "disabled"].includes(item.state);
    const reported =
      facts.length > 0 || service?.installation === "restart-required";
    return {
      id,
      label,
      facts,
      historical,
      installation: service?.installation ?? "unknown",
      reported,
    };
  });

  const reportedEntries = entries.filter((entry) => entry.reported);
  const unreportedEntries = entries.filter((entry) => !entry.reported);
  const visibleEntries = showUnreported ? entries : reportedEntries;

  return (
    <section
      className="rounded-xl border border-border/70 bg-card/50 px-3.5 py-3"
      aria-label="组件版本"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-foreground">组件版本</h3>
        <span className="text-[11px] text-muted-foreground">
          CLI 为此节点可调用的 rw
        </span>
      </div>
      <div className="mt-1.5">
        {includeFrontend ? (
          <CompactVersionRow label="Web（当前页面）" facts={frontendFacts} />
        ) : null}
        {visibleEntries.map((entry) => (
          <CompactVersionRow
            key={entry.id}
            label={entry.label}
            facts={entry.facts}
            historical={entry.historical}
            installation={entry.installation}
            serviceId={entry.id}
          />
        ))}
        {!includeFrontend && visibleEntries.length === 0 ? (
          <p className="py-2 text-xs text-muted-foreground">暂无已上报版本。</p>
        ) : null}
      </div>
      {unreportedEntries.length > 0 ? (
        <div className="mt-2 border-t border-border/50 pt-2">
          <button
            type="button"
            className="text-[11px] text-muted-foreground hover:text-foreground"
            onClick={() => setShowUnreported((current) => !current)}
          >
            {showUnreported
              ? "收起未上报组件"
              : `展开其余 ${unreportedEntries.length} 个未上报/未启用组件`}
          </button>
        </div>
      ) : null}
    </section>
  );
}

export function FrontendVersion() {
  return (
    <section
      className="rounded-xl border border-border/70 px-3.5"
      aria-label="当前页面版本"
    >
      <CompactVersionRow label="Web（当前页面）" facts={frontendFacts} />
    </section>
  );
}
