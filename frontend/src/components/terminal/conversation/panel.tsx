import { useEffect, useRef, useState } from "react";
import type { TerminalFileReference } from "@runweave/shared/terminal/file-link";
import { useMemoizedFn } from "ahooks";
import { useLocalBrowserSource } from "../../../features/terminal/navigation/local-preview";
import { openTerminalBrowserUrl } from "../../../features/terminal/navigation/open-browser";
import { useTerminalPreviewStore } from "../../../features/terminal/preview/store";
import { useConversationLocation } from "../../../features/terminal/conversation/navigation";
import { ArrowDown, BookOpen, ChevronDown, ChevronUp, RefreshCw } from "lucide-react";
import { useDisclosureHold } from "../../../features/terminal/conversation/disclosure-hold";
import { useConversationReadingPosition } from "../../../features/terminal/conversation/reading-position";
import { useConversation } from "../../../features/terminal/conversation/use-conversation";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { TerminalMarkdownPreview } from "../preview/renderers/markdown";
import { TerminalPreviewFileLink, type TerminalPreviewFileLinkIntent } from "../preview/panel/file-link";
import { ContextHandoffDialog } from "../session/context-handoff-dialog";
import {
  ConversationSessionMetricsPill,
  formatCompactTokens,
  formatTurnElapsed,
} from "./session-metrics-pill";
import { Button } from "../../ui/button";

export function TerminalConversationPanel({ sessionId, panelId, projectId, title, currentThreadId, onOpenFile }: {
  sessionId: string; panelId: string | null; projectId: string; title: string;
  currentThreadId?: string | null;
  onOpenFile: (path: string, target?: Pick<TerminalFileReference, "line" | "column">) => void;
}) {
  const pending = useConversationLocation(state => state.pending);
  const { scope } = useTerminalRuntime();
  const location = pending?.scope === scope && pending.target.terminalSessionId === sessionId && pending.target.panelId === panelId ? pending : null;
  const { data, loading, error, unchanged, targetChanged, load, reopen } = useConversation(sessionId, panelId, location?.target.threadId);
  const staleThreadNotice = Boolean(
    !targetChanged &&
    currentThreadId &&
    data?.target?.threadId &&
    data.target.provider !== "claude" &&
    data.target.threadId !== currentThreadId,
  );
  const [highlight, setHighlight] = useState<string | null>(null);
  const [locationError, setLocationError] = useState("");
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [fileLink, setFileLink] = useState<TerminalPreviewFileLinkIntent | null>(null);
  const fileLinkSequence = useRef(0);
  const handleOpenFile = useMemoizedFn((path: string) => {
    onOpenFile(path);
  });
  const openFileReference = useMemoizedFn((reference: TerminalFileReference) => {
    capture();
    setFileLink({ ...reference, id: ++fileLinkSequence.current, scope, projectId,
      terminalSessionId: sessionId, ...(panelId ? { panelId } : {}) });
  });
  const { apiBase, token, activeConnectionId, remote } = useTerminalRuntime();
  const browserSource = useLocalBrowserSource(sessionId);
  const openWebLink = useMemoizedFn(async (url: string): Promise<void> => {
    const profileId = await openTerminalBrowserUrl({
      url,
      source: browserSource,
      projectId: remote && activeConnectionId ? `${activeConnectionId}:${projectId}` : projectId,
      profileId: remote?.browserProfileId ?? undefined,
      placement: { kind: "active-group" },
    });
    if (profileId) useTerminalPreviewStore.getState().activateBrowser(profileId, projectId);
  });
  const positionKey = data?.target ? JSON.stringify([
    activeConnectionId ?? (apiBase.trim().replace(/\/+$/, "") || "same-origin"),
    remote?.endpointId ?? null, data.target.provider, data.target.threadId,
  ]) : null;
  const { scroll, capture, latest } = useConversationReadingPosition(positionKey, data?.readAt);
  const [collapsedMessages, setCollapsedMessages] = useState<Record<string, boolean>>({});
  const disclosureHold = useDisclosureHold(scroll, collapsedMessages);
  const toggleMessageDisclosure = useMemoizedFn(
    (messageId: string, anchor: HTMLElement | null, edge: "top" | "bottom") => {
      disclosureHold.hold(anchor, edge);
      setCollapsedMessages((current) => ({
        ...current,
        [messageId]: !current[messageId],
      }));
    },
  );
  useEffect(() => {
    if (!location || loading) return;
    if (error) { setLocationError("原会话当前不可用；请返回查看来源摘录"); useConversationLocation.getState().consume(location.requestId); return; }
    if (!data) return;
    if (JSON.stringify(data.target) !== JSON.stringify(location.target)) {
      setLocationError("会话已变化，无法定位原始回复");
    } else if (location.messageId) {
      const message = Array.from(scroll.current?.querySelectorAll<HTMLElement>("[data-conversation-message]") ?? []).find(item => item.dataset.conversationMessage === location.messageId);
      if (message) {
        message.scrollIntoView({ block: "center" }); setHighlight(location.messageId); capture();
      } else setLocationError("无法定位该条回复，当前读取范围未包含该消息");
    }
    useConversationLocation.getState().consume(location.requestId);
  }, [location, data, loading, error, scroll, capture]);
  const availability = data?.availability;
  const empty = availability === "no_thread" ? "当前终端暂无关联会话"
    : availability === "provider_unsupported" ? "当前 Agent 暂不支持会话阅读"
    : availability === "source_missing" ? "会话记录已不可用"
    : "暂无可读取的对话";
  return <section className="flex h-full min-h-0 flex-col bg-slate-950" aria-label="会话阅读">
    {handoffOpen ? <ContextHandoffDialog key={scope + sessionId} id={sessionId} close={() => setHandoffOpen(false)} /> : null}
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-5 py-3">
      <span className="flex items-center gap-2 text-sm font-medium text-emerald-200"><BookOpen className="h-4 w-4" />会话阅读</span>
      <div className="flex flex-wrap items-center gap-2">
        <ConversationSessionMetricsPill
          metrics={data?.sessionMetrics}
          provider={data?.target?.provider}
          onHandoff={() => setHandoffOpen(true)}
        />
        <Button variant="ghost" size="sm" disabled={loading} onClick={() => {
          if (targetChanged) { void reopen(); return; }
          capture(); void load();
        }}>
          <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          {loading ? "读取中" : targetChanged ? "读取当前会话" : "刷新"}
        </Button>
      </div>
    </div>
    {locationError ? <p role="status" className="px-5 py-2 text-xs text-amber-200">{locationError}</p> : null}
    {staleThreadNotice ? <div role="status" className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-900/70 bg-amber-950/30 px-5 py-2 text-xs text-amber-200">
      <span>当前终端已切换到新会话，正文仍为上一会话快照</span>
      <Button variant="ghost" size="sm" disabled={loading} className="h-6 px-2 text-xs text-amber-100 hover:bg-amber-900/50"
        onClick={() => void reopen()}>读取最新会话</Button>
    </div> : null}
    {error ? <div role="alert" className="flex shrink-0 items-center justify-between gap-2 border-b border-rose-900 px-5 py-2 text-xs text-rose-200">
      <span>{error}</span>
      {targetChanged ? <Button variant="ghost" size="sm" disabled={loading} className="h-6 shrink-0 px-2 text-xs text-rose-100 hover:bg-rose-900/50"
        onClick={() => void reopen()}>读取当前会话</Button> : null}
    </div> : null}
    <div ref={scroll} onScroll={capture} data-testid="conversation-scroll" className="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]">
      <div className="mx-auto max-w-4xl px-5 py-7">
        <p className="text-xs text-emerald-300">{data?.target?.provider ?? "Agent"}</p>
        <h1 className="mb-2 mt-3 break-words text-2xl font-semibold text-slate-100">{title || "当前会话"}</h1>
        <p className="mb-7 text-xs text-slate-500">{data?.turns.length ?? 0} 轮对话</p>
        {data?.turns.map((turn, index) => <div key={turn.id} className="mb-7 border-t border-slate-800 pt-6">
          {turn.messages.map((message) => {
            const collapsed = Boolean(collapsedMessages[message.id]);
            const previewLine = message.text.trim().split(/\r?\n/, 1)[0]?.slice(0, 140) ?? "";
            return <article key={message.id} data-conversation-message={message.id}
              data-source-highlight={highlight === message.id ? "true" : undefined}
              style={highlight === message.id ? { outline: "2px solid #0e7490", outlineOffset: "4px" } : undefined}
              className={message.role === "user" ? "mb-5 rounded-xl border border-slate-700/70 bg-slate-900/70 p-4" : "mb-6 py-1"}>
              <div className="mb-2 flex items-center gap-2 text-xs text-emerald-200/70">
                <span>{message.role === "user" ? `你 · 第 ${index + 1} 轮` : data.target?.provider ?? "Agent"}</span>
                {message.role === "assistant" && turn.metrics && (turn.metrics.inputTokens != null || turn.metrics.elapsedMs != null) ? (
                  <span className="text-[11px] tabular-nums text-slate-500">
                    {[
                      turn.metrics.inputTokens != null ? `${formatCompactTokens(turn.metrics.inputTokens)} ctx` : null,
                      turn.metrics.outputTokens != null ? `↑${formatCompactTokens(turn.metrics.outputTokens)}` : null,
                      turn.metrics.elapsedMs != null ? formatTurnElapsed(turn.metrics.elapsedMs) : null,
                    ].filter(Boolean).join(" · ")}
                  </span>
                ) : null}
                {message.createdAt && <time className="ml-auto text-slate-500">{new Date(message.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>}
                <button
                  type="button"
                  data-disclosure-toggle="top"
                  aria-expanded={!collapsed}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slate-400 hover:bg-slate-800/80 hover:text-slate-200"
                  onClick={(event) => toggleMessageDisclosure(message.id, event.currentTarget, "top")}
                >
                  {collapsed ? <ChevronDown className="h-3 w-3" /> : <ChevronUp className="h-3 w-3" />}
                  {collapsed ? "展开" : "收起"}
                </button>
              </div>
              {collapsed ? (
                <div className="rounded-lg border border-slate-800/80 bg-slate-900/40 px-3 py-2 text-xs text-slate-400">
                  <p className="truncate">{previewLine || "已折叠消息"}</p>
                  <button
                    type="button"
                    data-disclosure-toggle="bottom"
                    className="mt-2 inline-flex items-center gap-1 text-cyan-300 hover:text-cyan-200"
                    onClick={(event) => toggleMessageDisclosure(message.id, event.currentTarget, "bottom")}
                  >
                    <ChevronDown className="h-3 w-3" />
                    展开更多
                  </button>
                </div>
              ) : (
                <TerminalMarkdownPreview apiBase={apiBase} token={token} projectId={projectId}
                  content={message.text} externalScroll onOpenFile={handleOpenFile}
                  onOpenFileReference={openFileReference} onOpenWebLink={openWebLink} />
              )}
            </article>;
          })}
        </div>)}
        {!data?.turns.length ? <div className="py-12 text-center text-sm text-slate-400">
          <p>{loading ? "正在读取会话…" : targetChanged ? "当前终端已切换到新会话" : error && !data ? "点击刷新重试" : empty}</p>
          {targetChanged && !loading ? <Button variant="outline" size="sm" className="mt-3" onClick={() => void reopen()}>读取当前会话</Button> : null}
        </div> : null}
      </div>
    </div>
    {fileLink && fileLink.scope === scope && fileLink.projectId === projectId && fileLink.terminalSessionId === sessionId ? <TerminalPreviewFileLink
      key={fileLink.id} intent={fileLink} onOpen={onOpenFile} onDone={() => setFileLink(null)}
      onError={(cause) => cause instanceof Error ? cause.message : "无法打开文件"} /> : null}
    <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-slate-800 px-5 py-3 text-xs text-slate-500" aria-live="polite">
      <span>{data ? `读取于 ${new Date(data.readAt).toLocaleTimeString()}` : "尚未读取"}{data?.partial ? " · 部分内容不可读" : unchanged ? " · 内容无变化" : ""}</span>
      <button className="flex items-center gap-1 text-emerald-200" onClick={latest}>回到最新<ArrowDown className="h-3 w-3" /></button>
    </footer>
  </section>;
}
