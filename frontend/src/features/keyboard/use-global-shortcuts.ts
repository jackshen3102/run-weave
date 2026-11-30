import { useEffect, useId, useRef } from "react";
import { hasPresentOverlay } from "../overlay/registry";
import {
  KEYBOARD_SHORTCUT_BINDINGS,
  bindingAppliesToPlatform,
  isMacPlatform,
  matchesShortcutCombo,
  type KeyboardActionId,
  type KeyboardShortcutBinding,
} from "./bindings";
import {
  getTopKeyboardOverlay,
  hasKeyboardOverlay,
  isCommandCenterOverlayOpen,
} from "./overlay-stack";

export type KeyboardActionHandler = () => boolean | void;
export type KeyboardActionHandlerMap = Partial<
  Record<KeyboardActionId, KeyboardActionHandler>
>;

interface RegisteredShortcutConsumer {
  id: string;
  getHandlers: () => KeyboardActionHandlerMap;
}

const consumers: RegisteredShortcutConsumer[] = [];
let attached = false;

export function isImeComposingEvent(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

export function isTerminalFocusTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return Boolean(target.closest(".xterm-helper-textarea, .xterm"));
}

export function isEditableFocusTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (isTerminalFocusTarget(target)) {
    return false;
  }
  if (target.isContentEditable) {
    return true;
  }
  return Boolean(
    target.closest(
      "input, textarea, select, [contenteditable='true'], [contenteditable=''], [role='textbox'], .monaco-editor",
    ),
  );
}

/**
 * Bare Ctrl+<key> combinations (without Meta/Alt/Shift) are core terminal
 * control signals (Ctrl+C, Ctrl+D, Ctrl+Z, Ctrl+R, Ctrl+L, Ctrl+K, etc.) and
 * must never be intercepted while focus is inside xterm.
 */
function isProtectedTerminalControlKey(event: KeyboardEvent): boolean {
  return event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
}

function isAllowedInTerminal(
  event: KeyboardEvent,
  binding: KeyboardShortcutBinding,
): boolean {
  if (binding.when?.terminal === false) {
    return false;
  }
  if (isProtectedTerminalControlKey(event)) {
    return false;
  }
  return (
    event.metaKey ||
    event.altKey ||
    (event.ctrlKey && event.shiftKey)
  );
}

function dispatchAction(action: KeyboardActionId): boolean {
  for (let index = consumers.length - 1; index >= 0; index -= 1) {
    const handler = consumers[index]?.getHandlers()[action];
    if (!handler) {
      continue;
    }
    const result = handler();
    if (result !== false) {
      return true;
    }
  }
  return false;
}

function canMatchBindingInContext(
  event: KeyboardEvent,
  binding: KeyboardShortcutBinding,
  context: {
    inTerminal: boolean;
    inEditable: boolean;
    overlayOpen: boolean;
    commandCenterOpen: boolean;
    isMac: boolean;
  },
): boolean {
  if (!bindingAppliesToPlatform(binding, context.isMac)) {
    return false;
  }
  if (!matchesShortcutCombo(event, binding.combo, context.isMac)) {
    return false;
  }
  if (context.inTerminal && !isAllowedInTerminal(event, binding)) {
    return false;
  }
  if (context.inEditable && binding.when?.editable === false) {
    return false;
  }
  if (context.overlayOpen && binding.when?.overlay === false) {
    return false;
  }
  if (context.commandCenterOpen && binding.when?.commandCenter === false) {
    return false;
  }
  return true;
}

function handleGlobalKeyDown(event: KeyboardEvent): void {
  if (event.defaultPrevented) {
    return;
  }
  if (isImeComposingEvent(event)) {
    return;
  }

  const isMac = isMacPlatform();
  const topOverlay = getTopKeyboardOverlay();
  if (topOverlay) {
    const consumed = topOverlay.onKeyDown?.(event) === true;
    if (consumed) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    const allowedActions = topOverlay.allowGlobalActions;
    if (!allowedActions?.length) {
      return;
    }
    const inTerminal = isTerminalFocusTarget(event.target);
    const inEditable = isEditableFocusTarget(event.target);
    for (const binding of KEYBOARD_SHORTCUT_BINDINGS) {
      if (!allowedActions.includes(binding.action)) {
        continue;
      }
      if (
        !canMatchBindingInContext(event, binding, {
          inTerminal,
          inEditable,
          overlayOpen: false,
          commandCenterOpen: false,
          isMac,
        })
      ) {
        continue;
      }
      if (dispatchAction(binding.action)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }
    return;
  }

  const inTerminal = isTerminalFocusTarget(event.target);
  const inEditable = isEditableFocusTarget(event.target);
  const overlayOpen = hasKeyboardOverlay() || hasPresentOverlay();
  const commandCenterOpen = isCommandCenterOverlayOpen();

  for (const binding of KEYBOARD_SHORTCUT_BINDINGS) {
    if (
      !canMatchBindingInContext(event, binding, {
        inTerminal,
        inEditable,
        overlayOpen,
        commandCenterOpen,
        isMac,
      })
    ) {
      continue;
    }
    if (dispatchAction(binding.action)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
  }
}

function ensureGlobalListener(): void {
  if (attached || typeof window === "undefined") {
    return;
  }
  window.addEventListener("keydown", handleGlobalKeyDown, true);
  attached = true;
}

function releaseGlobalListenerIfUnused(): void {
  if (!attached || consumers.length > 0 || typeof window === "undefined") {
    return;
  }
  window.removeEventListener("keydown", handleGlobalKeyDown, true);
  attached = false;
}

export function useGlobalShortcuts(
  handlers: KeyboardActionHandlerMap,
  enabled = true,
): void {
  const id = useId();
  const handlersRef = useRef<KeyboardActionHandlerMap>(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const entry: RegisteredShortcutConsumer = {
      id,
      getHandlers: () => handlersRef.current,
    };
    consumers.push(entry);
    ensureGlobalListener();
    return () => {
      const index = consumers.findIndex((item) => item.id === id);
      if (index >= 0) {
        consumers.splice(index, 1);
      }
      releaseGlobalListenerIfUnused();
    };
  }, [enabled, id]);
}
