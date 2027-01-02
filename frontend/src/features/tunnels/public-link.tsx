import { useEffect, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import type { LinkStatus } from "@runweave/shared/link";
import { Button } from "../../components/ui/button";
import { QrCanvas } from "../mobile-login/mobile-login-dialog";

const labels: Record<LinkStatus["state"], string> = {
  unconfigured: "未配置",
  disabled: "已关闭",
  connecting: "正在连接 Hub",
  offline: "正在重新连接",
  ready: "已连接 Hub，等待手机验证",
  verified: "手机已验证",
  failed: "连接失败",
};

export function PublicLink({ base, token }: { base: string; token: string }) {
  const [status, setStatus] = useState<LinkStatus>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [show, setShow] = useState(false);
  const busy = useRef(false);
  const epoch = useRef({ revision: 0 }).current;
  const refresh = useMemoizedFn(async (enabled?: boolean) => {
    const request = ++epoch.revision;
    try {
      const target = new URL(base || window.location.origin);
      if (
        !token ||
        !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) ||
        !["http:", "https:"].includes(target.protocol) ||
        target.pathname !== "/" ||
        target.username ||
        target.password ||
        target.search ||
        target.hash
      )
        throw new Error("请先在本机登录 Stable Backend。");
      const res = await fetch(target.origin + "/api/local/link", {
        method: enabled === undefined ? "GET" : "PUT",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: enabled === undefined ? undefined : JSON.stringify({ enabled }),
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok)
        throw new Error(
          res.status === 409
            ? "请检查本机 Link 配置和文件权限。"
            : "请使用本机 Stable Backend，并检查登录和隧道鉴权设置。",
        );
      const value = (await res.json()) as LinkStatus;
      if (epoch.revision !== request) return;
      setStatus(value);
      setError("");
    } catch (e) {
      if (epoch.revision === request) {
        setError(e instanceof Error ? e.message : "无法读取状态，请重试。");
        setStatus(undefined);
      }
    }
  });
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (!busy.current) await refresh();
      if (!stopped) timer = setTimeout(poll, 4000);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
      epoch.revision++;
    };
  }, [base, token, refresh, epoch]);
  const toggle = useMemoizedFn(async () => {
    if (!status || busy.current) return;
    busy.current = true;
    setShow(false);
    setSaving(true);
    try {
      await refresh(!status.enabled);
    } finally {
      busy.current = false;
      setSaving(false);
    }
  });
  return (
    <section className="max-w-lg space-y-4 rounded-lg border border-border p-5">
      <h2 className="font-medium">从外网访问这台 Mac</h2>
      <p className="text-sm text-muted-foreground">
        Mac 保持唤醒并运行 Backend 时，已登录的手机通过 Hub
        享有与局域网直连相同的应用权限，包括读写文件和运行指令。关闭后外网连接会断开。
      </p>
      {error && (
        <p role="alert" className="text-sm text-red-500">
          {error}
        </p>
      )}
      {status && (
        <>
          <p role="status">
            {labels[status.state]} {status.code}
          </p>
          {status.state === "unconfigured" ? (
            <p className="text-sm">
              请先在当前 Backend 的 profile 目录中配置
              link/profile.json、接入凭据和证书。
            </p>
          ) : (
            <Button
              variant="outline"
              disabled={saving}
              onClick={() => void toggle()}
            >
              {status.enabled ? "关闭外网访问" : "启用外网访问"}
            </Button>
          )}
          {status.route && (
            <div className="space-y-3">
              <p className="break-all font-mono text-sm">
                {status.route.origin}
              </p>
              <Button variant="outline" onClick={() => setShow(!show)}>
                {show ? "收起二维码" : "显示线路二维码"}
              </Button>
              {show && (
                <>
                  <p className="text-sm">
                    在 iPhone 已登录的电脑中打开「连接线路 → 添加线路 → 扫描 Hub
                    线路」。
                  </p>
                  <QrCanvas payload={JSON.stringify(status.route)} />
                </>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
