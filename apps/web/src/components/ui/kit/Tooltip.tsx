import { useEffect, useRef, useState, type FocusEvent, type ReactNode } from 'react';
import { Tooltip as RACTooltip, TooltipTrigger } from 'react-aria-components';
import './Tooltip.css';

export interface TooltipProps {
  content: ReactNode;
  children: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right' | undefined;
  delayMs?: number | undefined;
  disabled?: boolean | undefined;
}

export function Tooltip({ content, children, side = 'top', delayMs = 300, disabled = false }: TooltipProps) {
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const show = (delay: number) => {
    if (disabled) return;
    clearTimer();
    if (delay <= 0) setOpen(true);
    else timerRef.current = window.setTimeout(() => { timerRef.current = null; setOpen(true); }, delay);
  };

  const hide = () => {
    clearTimer();
    setOpen(false);
  };

  useEffect(() => () => clearTimer(), []);

  const onBlur = (e: FocusEvent<HTMLSpanElement>) => {
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
    hide();
  };

  if (disabled) return <>{children}</>;

  return (
    <TooltipTrigger isOpen={open} onOpenChange={setOpen} delay={0} closeDelay={0}>
      <span
        ref={anchorRef}
        className="tooltip-anchor"
        onPointerEnter={() => show(delayMs)}
        onPointerLeave={hide}
        onMouseEnter={() => show(delayMs)}
        onMouseLeave={hide}
        onFocus={() => show(0)}
        onBlur={onBlur}
      >
        {children}
      </span>
      <RACTooltip triggerRef={anchorRef} placement={side} offset={6} className="tooltip">
        {content}
      </RACTooltip>
    </TooltipTrigger>
  );
}
