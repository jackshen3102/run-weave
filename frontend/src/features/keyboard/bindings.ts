export type KeyboardActionId =
  | "command-center.toggle"
  | "workspace.new-worktree"
  | "workspace.start-code-review"
  | "workspace.context-handoff"
  | "workspace.toggle-worktree-rail"
  | "workspace.undo-cleanup"
  | "workspace.previous-project"
  | "workspace.next-project"
  | "workspace.previous-session"
  | "workspace.next-session"
  | "preview.open-file"
  | "preview.close-expanded";

export type KeyboardShortcutSection =
  | "general"
  | "navigation"
  | "workspace"
  | "preview";

export interface ShortcutWhenCondition {
  editable?: false;
  terminal?: false;
  commandCenter?: false;
  overlay?: false;
  platform?: "mac" | "non-mac";
}

export interface KeyboardShortcutBinding {
  id: string;
  action: KeyboardActionId;
  combo: string;
  section: KeyboardShortcutSection;
  label: string;
  description?: string;
  when?: ShortcutWhenCondition;
  /** Non-primary fallback binding for the same action on the same platform. */
  secondary?: boolean;
}

export const KEYBOARD_SHORTCUT_SECTION_LABELS: Record<
  KeyboardShortcutSection,
  string
> = {
  general: "全局与命令中心",
  navigation: "项目与会话导航",
  workspace: "工作区操作",
  preview: "右侧预览",
};

export const KEYBOARD_SHORTCUT_SECTION_ORDER: readonly KeyboardShortcutSection[] =
  ["general", "navigation", "workspace", "preview"];

export const KEYBOARD_SHORTCUT_BINDINGS: readonly KeyboardShortcutBinding[] = [
  {
    id: "command-center.toggle.mac",
    action: "command-center.toggle",
    combo: "Mod+K",
    section: "general",
    label: "打开 / 关闭全局 Command Center",
    when: { editable: false, platform: "mac" },
  },
  {
    id: "command-center.toggle.non-mac-safe",
    action: "command-center.toggle",
    combo: "Shift+Mod+K",
    section: "general",
    label: "打开 / 关闭全局 Command Center",
    description: "终端内安全主绑定",
    when: { editable: false, platform: "non-mac" },
  },
  {
    id: "command-center.toggle.non-mac",
    action: "command-center.toggle",
    combo: "Mod+K",
    section: "general",
    label: "打开 / 关闭全局 Command Center（非终端区域）",
    when: { editable: false, terminal: false, platform: "non-mac" },
    secondary: true,
  },
  {
    id: "workspace.previous-project",
    action: "workspace.previous-project",
    combo: "Alt+BracketLeft",
    section: "navigation",
    label: "切换到上一个项目",
    when: { overlay: false },
  },
  {
    id: "workspace.next-project",
    action: "workspace.next-project",
    combo: "Alt+BracketRight",
    section: "navigation",
    label: "切换到下一个项目",
    when: { overlay: false },
  },
  {
    id: "workspace.previous-session",
    action: "workspace.previous-session",
    combo: "Shift+Alt+BracketLeft",
    section: "navigation",
    label: "切换到上一个终端会话",
    when: { overlay: false },
  },
  {
    id: "workspace.next-session",
    action: "workspace.next-session",
    combo: "Shift+Alt+BracketRight",
    section: "navigation",
    label: "切换到下一个终端会话",
    when: { overlay: false },
  },
  {
    id: "workspace.new-worktree",
    action: "workspace.new-worktree",
    combo: "Mod+N",
    section: "workspace",
    label: "新建 Worktree",
    when: { editable: false, overlay: false },
  },
  {
    id: "workspace.start-code-review",
    action: "workspace.start-code-review",
    combo: "Shift+Mod+R",
    section: "workspace",
    label: "发起独立代码 Review",
    when: { editable: false, overlay: false },
  },
  {
    id: "workspace.context-handoff",
    action: "workspace.context-handoff",
    combo: "Shift+Mod+H",
    section: "workspace",
    label: "换 Agent / 上下文交接",
    when: { editable: false, overlay: false },
  },
  {
    id: "workspace.toggle-worktree-rail",
    action: "workspace.toggle-worktree-rail",
    combo: "Mod+B",
    section: "workspace",
    label: "展开 / 收起 Worktree 侧栏",
    when: { editable: false, overlay: false },
  },
  {
    id: "workspace.undo-cleanup",
    action: "workspace.undo-cleanup",
    combo: "Mod+Z",
    section: "workspace",
    label: "撤销侧栏安全清理（6 秒撤销窗内）",
    when: { editable: false, terminal: false, commandCenter: false },
  },
  {
    id: "preview.open-file",
    action: "preview.open-file",
    combo: "Mod+P",
    section: "preview",
    label: "在右侧预览中快速搜索文件",
    when: { editable: false, terminal: false, overlay: false },
  },
  {
    id: "preview.close-expanded",
    action: "preview.close-expanded",
    combo: "Escape",
    section: "preview",
    label: "退出右侧预览全屏",
    when: { editable: false, terminal: false, overlay: false },
  },
];

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") {
    return true;
  }
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } })
      .userAgentData?.platform ??
    navigator.platform ??
    navigator.userAgent ??
    "";
  return /mac|iphone|ipad|ipod/iu.test(platform);
}

interface ParsedCombo {
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

function parseCombo(combo: string, isMac: boolean): ParsedCombo {
  const parts = combo.split("+").map((part) => part.trim()).filter(Boolean);
  let ctrl = false;
  let meta = false;
  let alt = false;
  let shift = false;
  let key = "";

  for (const part of parts) {
    switch (part) {
      case "Mod":
        if (isMac) meta = true;
        else ctrl = true;
        break;
      case "Ctrl":
      case "Control":
        ctrl = true;
        break;
      case "Meta":
      case "Cmd":
        meta = true;
        break;
      case "Alt":
      case "Option":
        alt = true;
        break;
      case "Shift":
        shift = true;
        break;
      default:
        key = part;
        break;
    }
  }

  return { ctrl, meta, alt, shift, key };
}

function matchesKeyToken(event: KeyboardEvent, token: string): boolean {
  if (!token) return false;
  if (token === "BracketLeft") {
    return (
      event.code === "BracketLeft" ||
      event.key === "[" ||
      event.key === "{"
    );
  }
  if (token === "BracketRight") {
    return (
      event.code === "BracketRight" ||
      event.key === "]" ||
      event.key === "}"
    );
  }
  if (token === "Escape") {
    return event.key === "Escape" || event.code === "Escape";
  }
  if (/^[A-Za-z]$/u.test(token)) {
    const upper = token.toUpperCase();
    return (
      event.code === `Key${upper}` ||
      event.key.toUpperCase() === upper
    );
  }
  if (/^[0-9]$/u.test(token)) {
    return event.code === `Digit${token}` || event.key === token;
  }
  return event.code === token || event.key.toLowerCase() === token.toLowerCase();
}

export function matchesShortcutCombo(
  event: KeyboardEvent,
  combo: string,
  isMac = isMacPlatform(),
): boolean {
  const parsed = parseCombo(combo, isMac);
  if (
    event.ctrlKey !== parsed.ctrl ||
    event.metaKey !== parsed.meta ||
    event.altKey !== parsed.alt ||
    event.shiftKey !== parsed.shift
  ) {
    return false;
  }
  return matchesKeyToken(event, parsed.key);
}

export function bindingAppliesToPlatform(
  binding: KeyboardShortcutBinding,
  isMac = isMacPlatform(),
): boolean {
  if (!binding.when?.platform) return true;
  return binding.when.platform === (isMac ? "mac" : "non-mac");
}

function formatKeyToken(token: string): string {
  switch (token) {
    case "BracketLeft":
      return "[";
    case "BracketRight":
      return "]";
    case "Escape":
      return "Esc";
    default:
      return token.length === 1 ? token.toUpperCase() : token;
  }
}

export function formatShortcutCombo(
  combo: string,
  isMac = isMacPlatform(),
): string {
  const parsed = parseCombo(combo, isMac);
  const keyLabel = formatKeyToken(parsed.key);

  if (isMac) {
    const modifiers = [
      parsed.ctrl ? "⌃" : "",
      parsed.alt ? "⌥" : "",
      parsed.shift ? "⇧" : "",
      parsed.meta ? "⌘" : "",
    ].join("");
    return `${modifiers}${keyLabel}`;
  }

  const parts = [
    parsed.ctrl ? "Ctrl" : null,
    parsed.alt ? "Alt" : null,
    parsed.shift ? "Shift" : null,
    parsed.meta ? "Meta" : null,
    keyLabel,
  ].filter((part): part is string => Boolean(part));
  return parts.join("+");
}

export function getPrimaryShortcutForAction(
  action: KeyboardActionId,
  isMac = isMacPlatform(),
): KeyboardShortcutBinding | undefined {
  const candidates = KEYBOARD_SHORTCUT_BINDINGS.filter(
    (binding) =>
      binding.action === action && bindingAppliesToPlatform(binding, isMac),
  );
  return candidates.find((binding) => !binding.secondary) ?? candidates[0];
}

export function formatShortcutForAction(
  action: KeyboardActionId,
  isMac = isMacPlatform(),
): string | null {
  const binding = getPrimaryShortcutForAction(action, isMac);
  return binding ? formatShortcutCombo(binding.combo, isMac) : null;
}

export function getVisibleShortcutBindingsForPlatform(
  isMac = isMacPlatform(),
): KeyboardShortcutBinding[] {
  return KEYBOARD_SHORTCUT_BINDINGS.filter((binding) =>
    bindingAppliesToPlatform(binding, isMac),
  );
}
