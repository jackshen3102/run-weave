import { Info } from "lucide-react";
import { useState } from "react";
import type { DesktopNotificationPreferences } from "@runweave/shared/attention";
import { useNotificationPreference } from "../../system-monitor/notification-preference";
import { useResources } from "../../system-monitor/resource-monitor-provider";

const NOTIFICATION_ITEMS: ReadonlyArray<{
  key: keyof DesktopNotificationPreferences;
  title: string;
  description: string;
}> = [
  {
    key: "needsInput",
    title: "待确认与提问",
    description: "当 Agent 等待权限确认、回答问题或需要人工接管时弹出系统通知。",
  },
  {
    key: "turnCompleted",
    title: "轮次完成",
    description: "当运行中的终端完成本轮任务回到空闲时弹出系统通知。",
  },
  {
    key: "resourceAlerts",
    title: "系统资源告警",
    description: "CPU、内存或电池能耗占用持续较高时弹出系统通知。",
  },
];

export default function Notifications() {
  const { notificationError } = useResources();
  const needsInput = useNotificationPreference((state) => state.needsInput);
  const turnCompleted = useNotificationPreference(
    (state) => state.turnCompleted,
  );
  const resourceAlerts = useNotificationPreference(
    (state) => state.resourceAlerts,
  );
  const setPreference = useNotificationPreference(
    (state) => state.setPreference,
  );
  const [error, setError] = useState("");
  const supported = Boolean(
    window.electronAPI?.showAttentionNotification ||
      window.electronAPI?.showResourceNotification,
  );
  const values: DesktopNotificationPreferences = {
    needsInput,
    turnCompleted,
    resourceAlerts,
  };

  return (
    <section
      className="space-y-4 rounded-md border p-4"
      aria-label="桌面系统通知"
    >
      <div>
        <h2 className="font-medium">桌面系统通知（macOS）</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          按事件类型分别控制 macOS 系统弹窗；关闭系统弹窗后，应用内角标与提醒仍保留。
        </p>
      </div>

      <div className="divide-y divide-border/60">
        {NOTIFICATION_ITEMS.map((item) => {
          const checked = values[item.key];
          return (
            <label
              key={item.key}
              className="flex cursor-pointer items-center justify-between gap-4 py-3 first:pt-1 last:pb-1"
            >
              <div className="min-w-0">
                <p className="text-sm font-medium">{item.title}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {item.description}
                </p>
              </div>
              <input
                type="checkbox"
                role="switch"
                aria-label={item.title}
                data-notification-pref={item.key}
                checked={checked}
                disabled={!supported}
                className="h-4 w-4 shrink-0 accent-primary"
                onChange={(event) => {
                  try {
                    setPreference(item.key, event.target.checked);
                    setError("");
                  } catch {
                    setError("无法保存通知偏好，请重试。");
                  }
                }}
              />
            </label>
          );
        })}
      </div>

      <div className="flex items-start gap-2 rounded-md border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <p>
          标为已读仅清除「已完成」未读角标，待确认的权限请求与提问红点仍会保留直至处理完成。
        </p>
      </div>

      {!supported && (
        <p className="text-xs text-muted-foreground">
          当前宿主不提供 Mac 桌面系统通知。
        </p>
      )}
      {(error || notificationError) && (
        <p role="alert" className="text-sm text-destructive">
          {error || notificationError}
        </p>
      )}
    </section>
  );
}
