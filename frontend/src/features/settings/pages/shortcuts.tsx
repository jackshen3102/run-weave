import {
  KEYBOARD_SHORTCUT_SECTION_LABELS,
  KEYBOARD_SHORTCUT_SECTION_ORDER,
  formatShortcutCombo,
  getVisibleShortcutBindingsForPlatform,
  isMacPlatform,
  type KeyboardShortcutBinding,
} from "../../keyboard/bindings";

const SYSTEM_MENU_SHORTCUTS: ReadonlyArray<
  readonly [label: string, macCombo: string, nonMacCombo: string]
> = [
  ["新窗口", "⇧⌘N", "Ctrl+Shift+N"],
  ["关闭窗口", "⌘W", "Ctrl+W"],
  ["系统监控", "⇧⌘M", "Ctrl+Shift+M"],
  ["撤销", "⌘Z", "Ctrl+Z"],
  ["重做", "⇧⌘Z", "Ctrl+Shift+Z"],
  ["剪切", "⌘X", "Ctrl+X"],
  ["复制", "⌘C", "Ctrl+C"],
  ["粘贴", "⌘V", "Ctrl+V"],
  ["全选", "⌘A", "Ctrl+A"],
  ["重新加载页面", "⌘R", "Ctrl+R"],
  ["强制重新加载", "⇧⌘R", "Ctrl+Shift+R"],
  ["开发者工具", "⌥⌘I", "Ctrl+Shift+I"],
  ["实际大小", "⌘0", "Ctrl+0"],
  ["放大", "⌘+", "Ctrl++"],
  ["缩小", "⌘−", "Ctrl+-"],
  ["全屏", "⌃⌘F", "F11"],
  ["最小化", "⌘M", "Alt+F9"],
  ["退出应用", "⌘Q", "Ctrl+Q"],
];

function ShortcutRow({
  testId,
  label,
  description,
  keyLabel,
}: {
  testId?: string;
  label: string;
  description?: string;
  keyLabel: string;
}) {
  return (
    <div
      data-testid={testId}
      className="flex items-center justify-between gap-3 px-3 py-1.5 text-xs"
    >
      <div className="min-w-0">
        <span>{label}</span>
        {description ? (
          <span className="ml-2 text-[11px] text-muted-foreground">
            {description}
          </span>
        ) : null}
      </div>
      <kbd className="shrink-0 rounded border bg-muted px-1.5 py-0.5 font-mono text-[11px]">
        {keyLabel}
      </kbd>
    </div>
  );
}

export default function Shortcuts() {
  const isMac = isMacPlatform();
  const workspaceBindings = getVisibleShortcutBindingsForPlatform(isMac);
  const grouped = new Map<string, KeyboardShortcutBinding[]>();
  for (const section of KEYBOARD_SHORTCUT_SECTION_ORDER) {
    grouped.set(section, []);
  }
  for (const binding of workspaceBindings) {
    grouped.get(binding.section)?.push(binding);
  }

  return (
    <div data-testid="settings-shortcuts-page" className="space-y-4">
      {KEYBOARD_SHORTCUT_SECTION_ORDER.map((section) => {
        const items = grouped.get(section) ?? [];
        if (items.length === 0) return null;
        return (
          <div key={section} className="space-y-1.5">
            <h3 className="text-xs font-medium text-muted-foreground">
              {KEYBOARD_SHORTCUT_SECTION_LABELS[section]}
            </h3>
            <section className="divide-y rounded-md border">
              {items.map((binding) => (
                <ShortcutRow
                  key={binding.id}
                  testId={`shortcut-row-${binding.id}`}
                  label={binding.label}
                  description={binding.description}
                  keyLabel={formatShortcutCombo(binding.combo, isMac)}
                />
              ))}
            </section>
          </div>
        );
      })}

      <div className="space-y-1.5">
        <h3 className="text-xs font-medium text-muted-foreground">
          系统菜单（桌面应用）
        </h3>
        <section className="divide-y rounded-md border">
          {SYSTEM_MENU_SHORTCUTS.map(([name, macKey, nonMacKey]) => (
            <ShortcutRow
              key={name}
              label={name}
              keyLabel={isMac ? macKey : nonMacKey}
            />
          ))}
        </section>
      </div>

      <p className="text-sm text-muted-foreground">
        工作区快捷键由统一声明表实时驱动，自动避让输入法组合态与终端核心控制键（如
        Ctrl+C / Ctrl+D / Ctrl+Z / Ctrl+R / Ctrl+L）。系统菜单另在 File
        菜单提供 Reload Local Runtime 与 Export Desktop Diagnostics。
      </p>
    </div>
  );
}
