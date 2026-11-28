import { useEffect, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { CornerDownLeft, RefreshCw, Send } from "lucide-react";
import { messageSequence, type SideChatModel } from "../../../features/side-chat/model";
import { insertSideChatDraft } from "../../../features/terminal/input/handoff-guard";
import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { SideChatComposer } from "./composer";
import { SideChatContext } from "./context";
import { SideChatMarkdown } from "./markdown";

const turnLabels: Record<string, string> = {
  accepted: "正在回答…",
  running: "正在回答…",
  stopping: "正在停止…",
  stopped: "已停止回答",
  failed: "回答失败，请重新提问",
  unknown: "执行结果不明，请查询状态或结束旁聊",
};

const providerLabels: Record<string, string> = {
  agy: "AGY",
  codex: "Codex",
  claude: "Claude",
  pi: "Pi",
  traex: "Trae",
};

export function SideChatView({
  model,
  title,
  mainStatus,
}: {
  model: SideChatModel;
  title: string;
  mainStatus: string;
}) {
  const {
    capabilities,
    snapshot,
    stale,
    error,
    pending,
    syncing,
    syncNotice,
    injectingMessageId,
    selectedModel,
  } = model.state;
  const availableModels =
    capabilities?.executors?.find((item) => item.available)?.models ?? [];
  const [context, setContext] = useState(false);
  const [ending, setEnding] = useState(false);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const messages = useRef<HTMLDivElement>(null);
  const pinnedToBottom = useRef(true);
  const sequence = messageSequence(snapshot?.messages ?? []);
  const lastMessageId = snapshot?.messages.at(-1)?.id;

  useEffect(() => {
    const list = messages.current;
    if (list && pinnedToBottom.current) list.scrollTop = list.scrollHeight;
  }, [lastMessageId]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const list = messages.current;
      if (list && list.scrollHeight - list.clientHeight - list.scrollTop < 120) {
        model.presented();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [sequence, stale, model]);

  useEffect(() => {
    const list = messages.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [snapshot?.sideChat.id]);

  const fillMainDraft = useMemoizedFn(async (text: string) => {
    const wrapped = `[来自旁聊的结论参考]\n${text.trim()}`;
    model.view(false);
    const handled = insertSideChatDraft({
      apiBase: model.apiBase,
      terminalSessionId: model.terminalId,
      panelId: model.currentPanelId,
      text: wrapped,
    });
    if (!handled) {
      try {
        await navigator.clipboard.writeText(wrapped);
        setLocalNotice("主终端浮动输入框当前不可用，已复制结论到剪贴板");
      } catch {
        setLocalNotice("主终端浮动输入框当前不可用，请手动复制该条回复");
      }
    }
  });

  const injectWhenIdle = useMemoizedFn(async (messageId: string) => {
    setLocalNotice(null);
    await model.injectToTerminal(messageId);
  });

  const turn = snapshot?.currentTurn;
  const source = snapshot?.sideChat.source;
  const sourceProviderLabel =
    providerLabels[source?.sourceProvider ?? "codex"] ??
    (source?.sourceProvider ?? "Codex");
  const modeLabel =
    source?.executorMode === "portable_snapshot" ? "统一只读快照" : "原生分支";
  const mainIsIdle = snapshot?.sourceStatus === "idle";

  return (
    <section
      aria-label="消息旁聊"
      className="absolute inset-0 z-20 flex min-h-0 flex-col bg-background font-sans text-foreground"
    >
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-3">
        <Button variant="ghost" size="sm" onClick={() => model.view(false)}>
          返回主对话
        </Button>
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-sm font-medium">旁聊 · {title}</h2>
          {source ? (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
              {sourceProviderLabel} · {modeLabel}
              {source.model && source.model !== "default" ? ` · ${source.model}` : ""}
            </span>
          ) : null}
        </div>
        <Button
          variant="ghost"
          size="sm"
          disabled={!model.canEnd}
          onClick={() => setEnding(true)}
        >
          结束旁聊
        </Button>
      </header>
      {snapshot ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2 text-xs text-muted-foreground">
          <div className="flex items-center gap-3">
            <Button
              variant="link"
              size="sm"
              className="h-auto p-0 text-xs"
              onClick={() => setContext(true)}
            >
              主对话 ·{" "}
              {snapshot.sideChat.source.turnNumber
                ? `第 ${snapshot.sideChat.source.turnNumber} 轮`
                : "固定来源轮次"}
            </Button>
            {snapshot.sideChat.status === "active" ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="side-chat-sync-button"
                disabled={syncing || model.busy || stale}
                className="h-6 gap-1 px-2 text-[11px]"
                onClick={() => {
                  setLocalNotice(null);
                  void model.syncContext();
                }}
              >
                <RefreshCw
                  className={cn("h-3 w-3", syncing ? "animate-spin" : "")}
                />
                {syncing ? "同步中…" : "同步主会话进展"}
              </Button>
            ) : null}
            {snapshot.hasPendingContextDelta ? (
              <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-400">
                已就绪 · 下次提问自动带入
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            {availableModels.length > 1 ? (
              <label className="flex items-center gap-1 text-[11px]">
                <span className="text-muted-foreground">下次旁聊模型</span>
                <select
                  aria-label="下次旁聊模型"
                  data-testid="side-chat-model-select"
                  className="h-6 rounded border border-border bg-background px-1.5 text-[11px] text-foreground"
                  value={selectedModel ?? ""}
                  onChange={(event) => {
                    model.setSelectedModel(event.target.value || null);
                  }}
                >
                  <option value="">默认（跟随来源/推荐）</option>
                  {availableModels.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <span>主任务：{mainStatus}</span>
          </div>
        </div>
      ) : null}
      {stale ? (
        <div
          role="status"
          className="flex shrink-0 items-center justify-between gap-2 px-4 py-2 text-sm text-destructive"
        >
          连接中断或数据已过期
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void model.refresh();
            }}
          >
            刷新
          </Button>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="px-4 py-2 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {syncNotice || localNotice ? (
        <p
          role="status"
          data-testid="side-chat-status-notice"
          className="border-b border-border bg-muted/40 px-4 py-1.5 text-xs text-muted-foreground"
        >
          {localNotice ?? syncNotice}
        </p>
      ) : null}
      {pending ? (
        <div role="status" className="flex items-center gap-3 px-4 py-2 text-sm">
          <span>操作已提交，正在核对结果…</span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void model.reconcilePending();
            }}
          >
            查询操作
          </Button>
        </div>
      ) : null}
      <div
        ref={messages}
        role="log"
        aria-label="旁聊消息记录"
        className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-5"
        onScroll={() => {
          const list = messages.current;
          if (!list) return;
          pinnedToBottom.current =
            list.scrollHeight - list.clientHeight - list.scrollTop < 80;
          if (pinnedToBottom.current) model.presented();
        }}
      >
        {snapshot?.beforeSequence ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              void model.older();
            }}
          >
            加载更早消息
          </Button>
        ) : null}
        {!snapshot?.messages.length ? (
          <p className="m-auto text-center text-sm text-muted-foreground">
            在这里就当前任务独立提问（只读沙箱，不打断主终端）。
            <br />
            返回后仍可继续，或把结论一键带回主终端。
          </p>
        ) : null}
        {snapshot?.messages.map((message) => (
          <article
            key={message.id}
            data-message-id={message.id}
            className={cn(
              "flex min-w-0 flex-col gap-2",
              message.role === "user"
                ? "max-w-[80%] self-end"
                : "w-full self-stretch",
            )}
          >
            {message.role === "assistant" ? (
              <>
                <SideChatMarkdown text={message.text} />
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="side-chat-fill-draft"
                    className="h-6 gap-1 px-2 text-[11px]"
                    onClick={() => {
                      void fillMainDraft(message.text);
                    }}
                  >
                    <CornerDownLeft className="h-3 w-3" />
                    填入主终端草稿
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="side-chat-inject-idle"
                    disabled={!mainIsIdle || Boolean(injectingMessageId) || stale}
                    title={
                      mainIsIdle
                        ? "主终端空闲且无草稿时直接投递"
                        : "主终端正在执行或不可用，请使用「填入主终端草稿」"
                    }
                    className="h-6 gap-1 px-2 text-[11px]"
                    onClick={() => {
                      void injectWhenIdle(message.id);
                    }}
                  >
                    <Send className="h-3 w-3" />
                    {injectingMessageId === message.id
                      ? "直发中…"
                      : "空闲直发主终端"}
                  </Button>
                </div>
              </>
            ) : (
              <p className="whitespace-pre-wrap break-words rounded-2xl bg-primary px-4 py-3 text-sm leading-relaxed text-primary-foreground">
                {message.text}
              </p>
            )}
            {message.role === "user" &&
            message.turnId !== turn?.id &&
            ["stopped", "failed", "unknown"].includes(message.turnState ?? "") ? (
              <span className="text-xs text-muted-foreground">
                {turnLabels[message.turnState!]}
              </span>
            ) : null}
          </article>
        ))}
        {turn && turnLabels[turn.state] ? (
          <div
            role="status"
            className="flex items-center gap-3 text-sm text-muted-foreground"
          >
            <span>{turnLabels[turn.state]}</span>
            {["accepted", "running"].includes(turn.state) ? (
              <Button
                variant="outline"
                size="sm"
                disabled={stale || Boolean(pending)}
                onClick={() => {
                  void model.stop();
                }}
              >
                停止
              </Button>
            ) : null}
          </div>
        ) : null}
        {snapshot &&
        ["ended", "unavailable", "ending"].includes(snapshot.sideChat.status) ? (
          <p role="status" className="text-sm text-muted-foreground">
            {snapshot.sideChat.status === "ended"
              ? "旁聊已结束。记录和本机未发送文字仍可查看、复制。"
              : snapshot.sideChat.status === "ending"
                ? "正在结束旁聊…"
                : "旁聊分支不可用。已收消息和草稿已保留。"}
          </p>
        ) : null}
      </div>
      <SideChatComposer model={model} />
      {snapshot ? (
        <SideChatContext
          source={snapshot.sideChat.source}
          open={context}
          onOpenChange={setContext}
        />
      ) : null}
      <AlertDialog open={ending} onOpenChange={setEnding}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>结束这段旁聊？</AlertDialogTitle>
            <AlertDialogDescription>
              当前回答会停止。结束后保留记录，下次进入会建立新的旁聊。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                void model.end();
              }}
            >
              结束旁聊
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
