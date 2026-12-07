import { useEffect, useRef, useState, type MouseEvent } from "react";
import { useMemoizedFn } from "ahooks";
import { useLocation } from "react-router-dom";
import { normalizeTerminalBrowserUrl } from "../terminal/navigation/browser-url";
import { openTerminalBrowserUrl } from "../terminal/navigation/open-browser";
import { useTerminalPreviewStore } from "../terminal/preview/store";
import { useManagementExit } from "../settings/edit-session";
import { useTaskNavigation } from "./navigation";

/**
 * Click handling for scheduled-task run links (summary Markdown and artifacts).
 * On desktop, web links open in the built-in Browser; after the tab exists the
 * view returns to the terminal workspace through the authorized management exit.
 * On Web the anchor keeps its default new-tab behavior.
 */
export function useScheduledLinkClick(onOpened?: () => void) {
  const location = useLocation();
  const routeId = `${location.key}\0${location.pathname}\0${location.search}`;
  const currentRoute = useRef(routeId);
  currentRoute.current = routeId;
  const { back } = useTaskNavigation();
  const managementExit = useManagementExit();
  const pending = useRef(false);
  const alive = useRef(true);
  const [failure, setFailure] = useState<{ url: string; message: string } | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    setFailure(null);
  }, [routeId]);

  const open = useMemoizedFn(async (url: string) => {
    if (pending.current) return;
    pending.current = true;
    setFailure(null);
    const route = currentRoute.current;
    const before = useTerminalPreviewStore.getState();
    const profileId = before.activeBrowserProfileId;
    const activationRevision = before.browserActivationRevision;
    const isCurrent = () => {
      const preview = useTerminalPreviewStore.getState();
      return (
        alive.current &&
        route === currentRoute.current &&
        preview.activeBrowserProfileId === profileId &&
        preview.browserActivationRevision === activationRevision
      );
    };
    try {
      await openTerminalBrowserUrl({ url, profileId, placement: { kind: "new-group" } });
      if (!isCurrent()) return;
      useTerminalPreviewStore.getState().activateBrowser(profileId, null);
      onOpened?.();
      if (location.pathname.startsWith("/terminal")) return;
      if (managementExit?.active) managementExit.exitTo(back);
      else back();
    } catch (error) {
      if (alive.current && route === currentRoute.current)
        setFailure({
          url,
          message: error instanceof Error ? error.message : "打开网页失败，请重试。",
        });
    } finally {
      pending.current = false;
    }
  });

  const handleLinkEvent = useMemoizedFn(
    (event: MouseEvent<HTMLElement>, expectedButton: 0 | 1) => {
      if (event.defaultPrevented || event.button !== expectedButton) return;
      const bridge = window.electronAPI;
      if (bridge?.isElectron !== true || !bridge.terminalBrowserCreateTab) return;
      const anchor =
        event.target instanceof Element
          ? event.target.closest<HTMLAnchorElement>("a[href]")
          : null;
      if (!anchor || !event.currentTarget.contains(anchor)) return;
      if (anchor.protocol !== "http:" && anchor.protocol !== "https:") return;
      const normalized = normalizeTerminalBrowserUrl(anchor.href);
      if (!normalized.ok) return;
      event.preventDefault();
      void open(normalized.url);
    },
  );

  const onClick = useMemoizedFn((event: MouseEvent<HTMLElement>) =>
    handleLinkEvent(event, 0),
  );
  const onAuxClick = useMemoizedFn((event: MouseEvent<HTMLElement>) =>
    handleLinkEvent(event, 1),
  );

  const notice = failure ? (
    <div role="alert" className="mt-2 space-y-1 text-xs text-destructive">
      <p className="break-all">在内置 Browser 打开失败：{failure.message}</p>
      <div className="flex gap-3">
        <button type="button" className="underline" onClick={() => void open(failure.url)}>
          重试打开
        </button>
        <button type="button" className="underline" onClick={() => setFailure(null)}>
          关闭提示
        </button>
      </div>
    </div>
  ) : null;

  return { onClick, onAuxClick, notice };
}
