import { useRef, type MouseEvent, type PointerEvent } from "react";

const HOLD_MS = 500;
/** A finger that moves further is scrolling. */
const SLOP = 10;

/**
 * Handlers that call `onHold` when a touch rests on the element. The tap that ends a hold does not
 * press it.
 */
export function useTouchHold(onHold: (element: HTMLElement) => void) {
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(
    null,
  );
  const held = useRef(false);
  const cancel = () => {
    if (pending.current !== null) clearTimeout(pending.current.timer);
    pending.current = null;
  };
  const hold = (element: HTMLElement) => {
    cancel();
    held.current = true;
    if (element.isConnected) onHold(element);
  };
  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      cancel();
      held.current = false;
      if (event.pointerType !== "touch") return;
      const element = event.currentTarget;
      pending.current = {
        timer: setTimeout(() => hold(element), HOLD_MS),
        x: event.clientX,
        y: event.clientY,
      };
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const start = pending.current;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > SLOP) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    // Android asks for its menu when a touch rests, which may come before the timer.
    onContextMenu: (event: MouseEvent<HTMLElement>) => {
      if (pending.current !== null) hold(event.currentTarget);
      if (held.current) event.preventDefault();
    },
    onClickCapture: (event: MouseEvent<HTMLElement>) => {
      if (!held.current) return;
      held.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
