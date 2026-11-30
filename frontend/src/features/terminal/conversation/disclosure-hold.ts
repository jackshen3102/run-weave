import { useMemoizedFn } from "ahooks";
import { useLayoutEffect, useRef, type RefObject } from "react";

export type DisclosureAnchorEdge = "top" | "bottom";

interface PendingAnchorHold {
  element: HTMLElement;
  edge: DisclosureAnchorEdge;
  viewportOffset: number;
}

function measureEdgeOffset(
  container: HTMLElement,
  element: HTMLElement,
  edge: DisclosureAnchorEdge,
): number {
  const containerRect = container.getBoundingClientRect();
  const elementRect = element.getBoundingClientRect();
  return edge === "top"
    ? elementRect.top - containerRect.top
    : elementRect.bottom - containerRect.bottom;
}

/**
 * Keeps a disclosure trigger visually anchored on either its `top` edge
 * (header toggle) or `bottom` edge (footer "expand more" control) by
 * correcting `scrollTop` synchronously before the first paint after a
 * layout-changing disclosure toggle.
 */
export function useDisclosureHold(
  scrollRef: RefObject<HTMLElement | null>,
  layoutSignal?: unknown,
) {
  const pendingRef = useRef<PendingAnchorHold | null>(null);

  const hold = useMemoizedFn(
    (element: HTMLElement | null, edge: DisclosureAnchorEdge = "top") => {
      const container = scrollRef.current;
      if (!container || !element || !container.contains(element)) {
        pendingRef.current = null;
        return;
      }
      pendingRef.current = {
        element,
        edge,
        viewportOffset: measureEdgeOffset(container, element, edge),
      };
    },
  );

  const clear = useMemoizedFn(() => {
    pendingRef.current = null;
  });

  useLayoutEffect(() => {
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;
    const container = scrollRef.current;
    if (
      !container ||
      !pending.element.isConnected ||
      !container.contains(pending.element)
    ) {
      return;
    }
    const nextOffset = measureEdgeOffset(
      container,
      pending.element,
      pending.edge,
    );
    const delta = nextOffset - pending.viewportOffset;
    if (Math.abs(delta) > 0.5) {
      container.scrollTop += delta;
    }
  }, [scrollRef, layoutSignal]);

  return { hold, clear };
}
