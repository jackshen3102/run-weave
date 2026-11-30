import { useEffect, useMemo, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { Command } from "cmdk";
import { Search } from "lucide-react";
import {
  Dialog,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogSurface,
  DialogTitle,
} from "../ui/dialog";
import {
  KEYBOARD_SHORTCUT_BINDINGS,
  bindingAppliesToPlatform,
  formatShortcutForAction,
  isMacPlatform,
  matchesShortcutCombo,
} from "../../features/keyboard/bindings";
import { useKeyboardOverlay } from "../../features/keyboard/overlay-stack";
import { isImeComposingEvent } from "../../features/keyboard/use-global-shortcuts";
import {
  COMMAND_CENTER_TAB_LABELS,
  getVisibleCommandCenterTabs,
  normalizeCommandCenterTab,
  resolveNextCommandCenterTab,
} from "../../features/command-center/tabs";
import type {
  CommandCenterActionItem,
  CommandCenterFileItem,
  CommandCenterTabId,
  CommandCenterWorkspaceItem,
} from "../../features/command-center/types";
import {
  CommandCenterActionRow,
  CommandCenterFileRow,
  CommandCenterWorkspaceRow,
} from "./command-center-items";

const MAX_ALL_WORKSPACES = 6;
const MAX_ALL_ACTIONS = 6;
const MAX_ALL_FILES = 6;

const ALLOW_GLOBAL_ACTIONS = ["command-center.toggle"] as const;

export interface CommandCenterDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  view: {
    activeTab: CommandCenterTabId;
    onTabChange: (tab: CommandCenterTabId) => void;
    query: string;
    onQueryChange: (query: string) => void;
    hasWorkspaceFiles: boolean;
  };
  data: {
    workspaceItems: readonly CommandCenterWorkspaceItem[];
    actionItems: readonly CommandCenterActionItem[];
    fileItems: readonly CommandCenterFileItem[];
    filesLoading: boolean;
    filesError: string | null;
  };
  handlers: {
    onSelectWorkspace: (item: CommandCenterWorkspaceItem) => void;
    onSelectFile: (item: CommandCenterFileItem) => void;
    onSelectAction: (item: CommandCenterActionItem) => void;
  };
}

export function CommandCenterDialog({
  open,
  onOpenChange,
  view,
  data,
  handlers,
}: CommandCenterDialogProps) {
  const { activeTab, onTabChange, query, onQueryChange, hasWorkspaceFiles } =
    view;
  const { workspaceItems, actionItems, fileItems, filesLoading, filesError } =
    data;
  const { onSelectWorkspace, onSelectFile, onSelectAction } = handlers;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const skipRestoreFocusRef = useRef(false);
  const [selectedValue, setSelectedValue] = useState("");
  const userMovedSelectionRef = useRef(false);
  const toggleShortcutLabel =
    formatShortcutForAction("command-center.toggle") ?? "⌘K";

  const visibleTabs = useMemo(
    () => getVisibleCommandCenterTabs(hasWorkspaceFiles),
    [hasWorkspaceFiles],
  );
  const effectiveTab = normalizeCommandCenterTab(activeTab, visibleTabs);

  useEffect(() => {
    if (effectiveTab !== activeTab) {
      onTabChange(effectiveTab);
    }
  }, [activeTab, effectiveTab, onTabChange]);

  const displayedWorkspaces = useMemo(() => {
    if (effectiveTab !== "all" && effectiveTab !== "workspaces") return [];
    return effectiveTab === "all"
      ? workspaceItems.slice(0, MAX_ALL_WORKSPACES)
      : workspaceItems;
  }, [effectiveTab, workspaceItems]);

  const displayedActions = useMemo(() => {
    if (effectiveTab !== "all" && effectiveTab !== "actions") return [];
    return effectiveTab === "all"
      ? actionItems.slice(0, MAX_ALL_ACTIONS)
      : actionItems;
  }, [actionItems, effectiveTab]);

  const displayedFiles = useMemo(() => {
    if (!hasWorkspaceFiles) return [];
    if (effectiveTab !== "all" && effectiveTab !== "files") return [];
    if (effectiveTab === "all" && !query.trim()) return [];
    return effectiveTab === "all"
      ? fileItems.slice(0, MAX_ALL_FILES)
      : fileItems;
  }, [effectiveTab, fileItems, hasWorkspaceFiles, query]);

  const orderedIds = useMemo(
    () => [
      ...displayedWorkspaces.map((item) => item.id),
      ...displayedActions.map((item) => item.id),
      ...displayedFiles.map((item) => item.id),
    ],
    [displayedActions, displayedFiles, displayedWorkspaces],
  );

  // Reset manual selection lock when query, tab, or open state changes.
  useEffect(() => {
    userMovedSelectionRef.current = false;
    setSelectedValue(orderedIds[0] ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, effectiveTab, query]);

  // Preserve the user's highlighted row across async file search updates.
  useEffect(() => {
    if (orderedIds.length === 0) {
      setSelectedValue("");
      return;
    }
    if (selectedValue && orderedIds.includes(selectedValue)) {
      return;
    }
    if (!userMovedSelectionRef.current || !orderedIds.includes(selectedValue)) {
      setSelectedValue(orderedIds[0] ?? "");
    }
  }, [orderedIds, selectedValue]);

  useEffect(() => {
    if (!open) return;
    const frameId = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frameId);
  }, [open]);

  const switchTab = useMemoizedFn((direction: 1 | -1) => {
    const nextTab = resolveNextCommandCenterTab(
      effectiveTab,
      visibleTabs,
      direction,
    );
    onTabChange(nextTab);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  });

  useKeyboardOverlay({
    id: "global-command-center",
    open,
    kind: "command-center",
    allowGlobalActions: ALLOW_GLOBAL_ACTIONS,
    restoreFocus: true,
    skipRestoreFocusRef,
    onKeyDown: (event) => {
      if (isImeComposingEvent(event)) {
        return false;
      }
      const isMac = isMacPlatform();
      const matchesToggle = KEYBOARD_SHORTCUT_BINDINGS.some(
        (binding) =>
          binding.action === "command-center.toggle" &&
          bindingAppliesToPlatform(binding, isMac) &&
          matchesShortcutCombo(event, binding.combo, isMac),
      );
      if (matchesToggle) {
        onOpenChange(false);
        return true;
      }
      if (event.key === "Escape") {
        onOpenChange(false);
        return true;
      }
      if (
        event.key === "Tab" &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        switchTab(event.shiftKey ? -1 : 1);
        return true;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        userMovedSelectionRef.current = true;
      }
      return false;
    },
  });

  const handleSelectWorkspace = useMemoizedFn(
    (item: CommandCenterWorkspaceItem) => {
      skipRestoreFocusRef.current = true;
      onOpenChange(false);
      onSelectWorkspace(item);
    },
  );

  const handleSelectFile = useMemoizedFn((item: CommandCenterFileItem) => {
    skipRestoreFocusRef.current = true;
    onOpenChange(false);
    onSelectFile(item);
  });

  const handleSelectAction = useMemoizedFn((item: CommandCenterActionItem) => {
    if (item.disabled) return;
    if (item.takesFocus) {
      skipRestoreFocusRef.current = true;
    }
    onOpenChange(false);
    onSelectAction(item);
  });

  const hasAnyResults =
    displayedWorkspaces.length > 0 ||
    displayedActions.length > 0 ||
    displayedFiles.length > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay className="bg-slate-950/65 backdrop-blur-[2px]" />
        <DialogSurface
          data-testid="command-center-dialog"
          aria-label="全局命令中心"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            inputRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
          }}
          onEscapeKeyDown={(event) => {
            if (isImeComposingEvent(event)) {
              event.preventDefault();
            }
          }}
          className="fixed left-1/2 top-[12vh] z-50 w-[min(640px,calc(100vw-2rem))] -translate-x-1/2 overflow-hidden rounded-2xl border border-slate-700/80 bg-slate-950/95 text-slate-100 shadow-2xl shadow-black/70 outline-none"
        >
          <DialogTitle className="sr-only">全局 Command Center</DialogTitle>
          <DialogDescription className="sr-only">
            搜索并切换终端、Worktree、工作区文件与常用操作
          </DialogDescription>
          <Command
            shouldFilter={false}
            loop
            value={selectedValue}
            onValueChange={(value) => {
              userMovedSelectionRef.current = true;
              setSelectedValue(value);
            }}
            className="flex max-h-[72vh] flex-col"
          >
            <div className="flex items-center gap-2.5 border-b border-slate-800/90 px-4 py-3">
              <Search className="h-4 w-4 shrink-0 text-slate-400" />
              <Command.Input
                ref={inputRef}
                data-testid="command-center-input"
                value={query}
                onValueChange={onQueryChange}
                onKeyDown={(event) => {
                  if (isImeComposingEvent(event.nativeEvent)) {
                    event.stopPropagation();
                  }
                }}
                placeholder="搜索终端、Worktree、文件或执行动作…"
                className="h-7 w-full bg-transparent text-sm text-slate-100 placeholder:text-slate-500 outline-none"
              />
              <button
                type="button"
                aria-label="关闭命令中心"
                onClick={() => onOpenChange(false)}
                className="shrink-0 rounded-md border border-slate-700/80 bg-slate-900 px-1.5 py-0.5 text-[10px] font-medium text-slate-400 hover:border-slate-600 hover:text-slate-200"
              >
                ESC
              </button>
            </div>

            <div
              role="tablist"
              aria-label="命令中心视图切换"
              className="flex items-center justify-between gap-2 border-b border-slate-800/80 px-3 py-2"
            >
              <div className="flex items-center gap-1">
                {visibleTabs.map((tab) => {
                  const selected = effectiveTab === tab;
                  return (
                    <button
                      key={tab}
                      type="button"
                      role="tab"
                      tabIndex={-1}
                      aria-selected={selected}
                      data-testid={`command-center-tab-${tab}`}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        onTabChange(tab);
                        inputRef.current?.focus();
                      }}
                      className={[
                        "rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                        selected
                          ? "bg-sky-500 text-slate-950"
                          : "text-slate-400 hover:bg-slate-800/80 hover:text-slate-200",
                      ].join(" ")}
                    >
                      {COMMAND_CENTER_TAB_LABELS[tab]}
                    </button>
                  );
                })}
              </div>
              <span className="hidden text-[11px] text-slate-500 sm:inline">
                Tab 切换视图
              </span>
            </div>

            <Command.List className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
              {displayedWorkspaces.length > 0 ? (
                <Command.Group
                  heading={
                    <span className="block px-2 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                      {query.trim() ? "匹配的终端与工作区" : "待处理与最近访问"}
                    </span>
                  }
                >
                  {displayedWorkspaces.map((item) => (
                    <CommandCenterWorkspaceRow
                      key={item.id}
                      item={item}
                      onSelect={handleSelectWorkspace}
                    />
                  ))}
                </Command.Group>
              ) : null}

              {displayedActions.length > 0 ? (
                <Command.Group
                  heading={
                    <span className="block px-2 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                      常用动作
                    </span>
                  }
                >
                  {displayedActions.map((item) => (
                    <CommandCenterActionRow
                      key={item.id}
                      item={item}
                      onSelect={handleSelectAction}
                    />
                  ))}
                </Command.Group>
              ) : null}

              {hasWorkspaceFiles &&
              (effectiveTab === "files" ||
                (effectiveTab === "all" && query.trim().length > 0)) ? (
                <Command.Group
                  heading={
                    <span className="flex items-center justify-between px-2 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                      <span>
                        {query.trim() ? "工作区文件" : "当前工作区变更文件"}
                      </span>
                      {filesLoading ? (
                        <span className="normal-case tracking-normal text-sky-400">
                          搜索中…
                        </span>
                      ) : null}
                    </span>
                  }
                >
                  {filesError ? (
                    <div
                      role="alert"
                      className="px-3 py-2 text-xs text-rose-300"
                    >
                      {filesError}
                    </div>
                  ) : null}
                  {displayedFiles.map((item) => (
                    <CommandCenterFileRow
                      key={item.id}
                      item={item}
                      onSelect={handleSelectFile}
                    />
                  ))}
                  {!filesLoading &&
                  !filesError &&
                  effectiveTab === "files" &&
                  displayedFiles.length === 0 ? (
                    <div className="px-3 py-6 text-center text-xs text-slate-500">
                      {query.trim()
                        ? "未找到匹配的文件"
                        : "输入文件名或路径以搜索当前工作区文件"}
                    </div>
                  ) : null}
                </Command.Group>
              ) : null}

              {!hasAnyResults && !filesLoading ? (
                <div className="px-4 py-8 text-center text-sm text-slate-400">
                  未找到与 “{query.trim()}” 匹配的结果
                </div>
              ) : null}
            </Command.List>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/90 bg-slate-900/60 px-4 py-2 text-[11px] text-slate-400">
              <div className="flex items-center gap-3">
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-slate-700 bg-slate-900 px-1 py-0.5 font-mono text-[10px] text-slate-300">
                    ↑↓
                  </kbd>
                  导航
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-slate-700 bg-slate-900 px-1 py-0.5 font-mono text-[10px] text-slate-300">
                    ↵
                  </kbd>
                  打开
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-slate-700 bg-slate-900 px-1 py-0.5 font-mono text-[10px] text-slate-300">
                    Tab
                  </kbd>
                  切换页签
                </span>
              </div>
              <span className="inline-flex items-center gap-1">
                <kbd className="rounded border border-slate-700 bg-slate-900 px-1 py-0.5 font-mono text-[10px] text-slate-300">
                  {toggleShortcutLabel}
                </kbd>
                关闭
              </span>
            </div>
          </Command>
        </DialogSurface>
      </DialogPortal>
    </Dialog>
  );
}
