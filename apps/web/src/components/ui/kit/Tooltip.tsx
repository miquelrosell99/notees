/**
 * Tooltip — the kit's styled hover/focus hint, replacing the native `title`
 * attribute on chrome whose hint deserves the themed surface (icon-only
 * buttons, status badges, truncated values).
 *
 * The trigger renders inside an inline-flex anchor span that carries the
 * hover/focus listeners (no ref forwarding required of the child); the
 * bubble portals to document.body so modal overflow never clips it, and
 * positions through the shared useAnchoredPopup pass — prefer the `side`,
 * flip when there is no room, clamp into the viewport, follow scroll/resize.
 *
 * A11y register: role="tooltip" + aria-describedby on the anchor while open,
 * shown on keyboard focus as well as hover, Escape dismisses, and the bubble
 * is pointer-events:none so it can never steal hover from its own anchor.
 *
 * Not for: menu rows that open submenus (a bubble would fight the submenu —
 * ContextMenu keeps the native title) or plain text truncation reveals,
 * where the native title is still fine.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { useAnchoredPopup } from "./useAnchoredPopup.js";
import "./Tooltip.css";

export interface TooltipProps {
  /** The hint body — keep it to a short line or two. */
  content: ReactNode;
  /** The trigger; any renderable works (the anchor span does the measuring). */
  children: ReactNode;
  /** Preferred side of the anchor; flips when there is no room (default "top"). */
  side?: "top" | "bottom" | undefined;
  /** Hover-intent delay in ms (default 300). Keyboard focus shows immediately. */
  delayMs?: number | undefined;
  /** Renders the children bare, with no tooltip. */
  disabled?: boolean | undefined;
}

export function Tooltip({ content, children, side = "top", delayMs = 300, disabled = false }: TooltipProps) {
  const tooltipId = useId();
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const show = useCallback(
    (delay: number) => {
      clearTimer();
      if (delay <= 0) {
        setOpen(true);
      } else {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setOpen(true);
        }, delay);
      }
    },
    [clearTimer],
  );

  const hide = useCallback(() => {
    clearTimer();
    setOpen(false);
  }, [clearTimer]);

  useEffect(() => clearTimer, [clearTimer]);

  useAnchoredPopup({
    popupRef,
    getAnchorRect: () => anchorRef.current?.getBoundingClientRect() ?? null,
    enabled: open,
    prefer: side === "bottom" ? "below" : "above",
    gap: 6,
  });

  // Escape dismisses while open (capture, so a modal's own Escape still runs after).
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open, hide]);

  if (disabled) return <>{children}</>;

  return (
    <>
      <span
        ref={anchorRef}
        className="tooltip-anchor"
        aria-describedby={open ? tooltipId : undefined}
        onPointerEnter={() => show(delayMs)}
        onPointerLeave={hide}
        onPointerDown={hide}
        onFocus={() => show(0)}
        onBlur={hide}
      >
        {children}
      </span>
      {open &&
        createPortal(
          <div ref={popupRef} id={tooltipId} role="tooltip" className="tooltip">
            {content}
          </div>,
          document.body,
        )}
    </>
  );
}
