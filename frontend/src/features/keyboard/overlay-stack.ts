import { useEffect, useRef, type MutableRefObject } from "react";
import { useMemoizedFn } from "ahooks";
import type { KeyboardActionId } from "./bindings";

export type KeyboardOverlayKind = "command-center" | "modal" | "drawer";

export interface KeyboardOverlayEntry {
  id: string;
  kind: KeyboardOverlayKind;
  onKeyDown?: (event: KeyboardEvent) => boolean | void;
  allowGlobalActions?: readonly KeyboardActionId[];
}

const overlayStack: KeyboardOverlayEntry[] = [];

export function pushKeyboardOverlay(entry: KeyboardOverlayEntry): () => void {
  const existingIndex = overlayStack.findIndex((item) => item.id === entry.id);
  if (existingIndex >= 0) {
    overlayStack.splice(existingIndex, 1);
  }
  overlayStack.push(entry);
  return () => {
    const index = overlayStack.findIndex((item) => item.id === entry.id);
    if (index >= 0) {
      overlayStack.splice(index, 1);
    }
  };
}

export function getTopKeyboardOverlay(): KeyboardOverlayEntry | null {
  return overlayStack[overlayStack.length - 1] ?? null;
}

export function hasKeyboardOverlay(): boolean {
  return overlayStack.length > 0;
}

export function isCommandCenterOverlayOpen(): boolean {
  return overlayStack.some((entry) => entry.kind === "command-center");
}

function restoreElementFocus(element: HTMLElement | null): void {
  if (!element || !element.isConnected) {
    return;
  }
  requestAnimationFrame(() => {
    if (!element.isConnected) {
      return;
    }
    try {
      element.focus({ preventScroll: true });
    } catch {
      element.focus();
    }
  });
}

export interface UseKeyboardOverlayOptions {
  id: string;
  open: boolean;
  kind?: KeyboardOverlayKind;
  onKeyDown?: (event: KeyboardEvent) => boolean | void;
  allowGlobalActions?: readonly KeyboardActionId[];
  restoreFocus?: boolean;
  skipRestoreFocusRef?: MutableRefObject<boolean>;
}

export function useKeyboardOverlay({
  id,
  open,
  kind = "modal",
  onKeyDown,
  allowGlobalActions,
  restoreFocus = true,
  skipRestoreFocusRef,
}: UseKeyboardOverlayOptions): void {
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const stableOnKeyDown = useMemoizedFn((event: KeyboardEvent) =>
    onKeyDown ? onKeyDown(event) : false,
  );
  const allowGlobalActionsRef = useRef(allowGlobalActions);
  allowGlobalActionsRef.current = allowGlobalActions;

  useEffect(() => {
    if (!open) {
      return;
    }

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    if (skipRestoreFocusRef) {
      skipRestoreFocusRef.current = false;
    }

    const release = pushKeyboardOverlay({
      id,
      kind,
      onKeyDown: (event) => stableOnKeyDown(event),
      get allowGlobalActions() {
        return allowGlobalActionsRef.current;
      },
    });

    return () => {
      release();
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      const skipped = skipRestoreFocusRef?.current ?? false;
      if (skipRestoreFocusRef) {
        skipRestoreFocusRef.current = false;
      }
      if (restoreFocus && !skipped) {
        restoreElementFocus(target);
      }
    };
  }, [id, kind, open, restoreFocus, skipRestoreFocusRef, stableOnKeyDown]);
}
