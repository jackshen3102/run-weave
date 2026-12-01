import {
  runtimeServiceInventory,
  type ManagedRuntimeService,
} from "@runweave/shared/service-management";
import type {
  RuntimeStatusReport,
  RuntimeStatusState,
} from "@runweave/shared/runtime-status";

const labels: Record<RuntimeStatusState, string> = {
  healthy: "正常",
  unhealthy: "异常",
  blocked: "无法判断",
  recovering: "恢复中",
  checking: "检查中",
  disabled: "已停用",
  unconfigured: "未配置 / 未上报",
  unsupported: "未上报 / 需更新",
};

export function buildRuntimeServiceMap(
  reports: readonly RuntimeStatusReport[],
): Map<string, ManagedRuntimeService> {
  const map = new Map<string, ManagedRuntimeService>();
  for (const service of runtimeServiceInventory(reports)) {
    map.set(service.id, service);
  }
  return map;
}

export function listRestartRequiredServices(
  reports: readonly RuntimeStatusReport[],
): ManagedRuntimeService[] {
  return runtimeServiceInventory(reports).filter(
    (service) => service.installation === "restart-required",
  );
}

export function RuntimeServices({
  reports,
}: {
  reports: RuntimeStatusReport[];
}) {
  const services = runtimeServiceInventory(reports);
  const unconfirmed = services.filter((service) =>
    ["unsupported", "unconfigured", "blocked", "checking"].includes(
      service.state,
    ),
  ).length;
  const restart = services.filter(
    (service) => service.installation === "restart-required",
  ).length;
  return (
    <section
      className="rounded-xl border border-border/70 p-3.5"
      aria-label="本机服务清单"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-foreground">
          服务清单 · {services.length} 项
        </h3>
        <span className="text-[11px] text-muted-foreground">
          {unconfirmed > 0 ? `${unconfirmed} 项未确认` : ""}
          {unconfirmed > 0 && restart > 0 ? " · " : ""}
          {restart > 0 ? `${restart} 项需重启` : ""}
        </span>
      </div>
      <div className="mt-2 divide-y divide-border/50">
        {services.map((service) => (
          <details
            key={service.id}
            className="py-1.5"
            data-runtime-service={service.id}
            data-runtime-installation={service.installation}
          >
            <summary className="flex cursor-pointer items-center justify-between gap-3 text-xs">
              <span className="font-medium">{service.label}</span>
              <span
                className={
                  service.state === "unhealthy"
                    ? "text-red-600 dark:text-red-400"
                    : service.installation === "restart-required" ||
                        [
                          "unsupported",
                          "unconfigured",
                          "blocked",
                          "recovering",
                        ].includes(service.state)
                      ? "text-amber-600 dark:text-amber-400"
                      : "text-muted-foreground"
                }
              >
                {labels[service.state]}
                {service.installation === "restart-required"
                  ? " · 需要重启"
                  : ""}
              </span>
            </summary>
            <p className="mt-1.5 text-xs text-muted-foreground">
              {service.summary}
            </p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              运行版本：{service.version ?? "未上报"} · 安装对照：
              {service.installation === "current"
                ? "与安装产物一致"
                : service.installation === "restart-required"
                  ? "已安装新产物待重启"
                  : "无法确认"}
            </p>
            {service.observedAt !== null ? (
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                最近证据：{new Date(service.observedAt).toLocaleString()}
              </p>
            ) : null}
          </details>
        ))}
      </div>
    </section>
  );
}
