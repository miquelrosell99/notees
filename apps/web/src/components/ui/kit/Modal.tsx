import { useCallback, useEffect, useId, useRef, type ReactNode, type MouseEvent as ReactMouseEvent } from 'react';
import {
  ModalOverlay as RACModalOverlay,
  Modal as RACModal,
  Dialog as RACDialog,
} from 'react-aria-components';
import { X } from 'lucide-react';
import { Button } from './Button.js';
import { Icon } from './Icon.js';
import { useIsMobile } from './overlay-hooks.js';
import { FLEET_POPUP_ATTR, useHasOpenFleetPopups, hasOpenFleetPopups } from './usePopupDismissal.js';
import { withoutUndefined } from './props.js';
import {
  SHEET_DRAG_SLOP_PX,
  shouldEngageSheetDrag,
  shouldDismissSheet,
  type SheetDragRegion,
} from './sheetGesture.js';
import { cn } from './cn.js';
import './Modal.css';

export type ModalSize = 'sm' | 'md' | 'lg' | 'xl';
export type ModalVariant = 'dialog' | 'sheet' | 'auto';

export interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title?: string | undefined;
  ariaLabel?: string | undefined;
  headerLeftElement?: ReactNode | undefined;
  size?: ModalSize | undefined;
  variant?: ModalVariant | undefined;
  children: ReactNode;
  footer?: ReactNode | undefined;
  showCloseButton?: boolean | undefined;
  closeOnBackdrop?: boolean | undefined;
  closeOnEscape?: boolean | undefined;
  className?: string | undefined;
  contentClassName?: string | undefined;
}

export function Modal({
  isOpen,
  onClose,
  title,
  ariaLabel,
  headerLeftElement,
  size = 'md',
  variant = 'auto',
  children,
  footer,
  showCloseButton = true,
  closeOnBackdrop = true,
  closeOnEscape = true,
  className,
  contentClassName = '',
}: ModalProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const backdropDownRef = useRef(false);
  const titleId = useId();
  const isMobile = useIsMobile();
  const fleetPopupOpen = useHasOpenFleetPopups();
  const isSheet = variant === 'sheet' || (variant === 'auto' && isMobile);

  const handleOpenChange = useCallback((open: boolean) => {
    if (!open) onClose();
  }, [onClose]);

  // Escape closes only the topmost modal and yields to open fleet popups.
  useEffect(() => {
    if (!isOpen || !closeOnEscape) return;
    const onDocKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || hasOpenFleetPopups()) return;
      if (event.target instanceof Element && event.target.closest('.modal')) return;
      const backdrops = document.querySelectorAll('.modal-backdrop');
      if (backdrops[backdrops.length - 1] !== backdropRef.current) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onDocKeyDown);
    return () => document.removeEventListener('keydown', onDocKeyDown);
  }, [isOpen, closeOnEscape, onClose]);

  const handleBackdropPointerDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!closeOnBackdrop || e.target !== e.currentTarget) return;
    backdropDownRef.current = true;
    onClose();
  };

  const handleBackdropClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!closeOnBackdrop || e.target !== e.currentTarget) return;
    if (backdropDownRef.current) {
      backdropDownRef.current = false;
      return;
    }
    onClose();
  };

  // Bottom-sheet touch drag-to-dismiss.
  useEffect(() => {
    if (!isOpen || !isSheet) return;
    const sheet = containerRef.current;
    if (!sheet) return;
    const backdrop = backdropRef.current;

    let rafId: number | null = null;
    const drag = {
      touchId: null as number | null,
      region: null as SheetDragRegion | null,
      scrollerEl: null as HTMLElement | null,
      startY: 0,
      startTime: 0,
      offset: 0,
      sheetHeight: 0,
      engaged: false,
    };

    const setDragVars = (offset: number, scrimOpacity: number) => {
      sheet.style.setProperty('--sheet-drag-offset', `${offset}px`);
      backdrop?.style.setProperty('--sheet-scrim-opacity', String(scrimOpacity));
    };

    const resetDragVars = () => {
      sheet.style.removeProperty('--sheet-drag-offset');
      backdrop?.style.removeProperty('--sheet-scrim-opacity');
      sheet.classList.remove('modal--dragging');
    };

    const findTrackedTouch = (list: TouchList): Touch | null => {
      for (const touch of Array.from(list)) {
        if (touch.identifier === drag.touchId) return touch;
      }
      return null;
    };

    const findScrollableAncestor = (el: HTMLElement): HTMLElement | null => {
      let node: HTMLElement | null = el;
      while (node && node !== sheet) {
        if (node.scrollHeight > node.clientHeight) {
          const overflowY = window.getComputedStyle(node).overflowY;
          if (overflowY === 'auto' || overflowY === 'scroll') return node;
        }
        node = node.parentElement;
      }
      return null;
    };

    const onTouchStart = (e: TouchEvent) => {
      if (drag.touchId !== null) return;
      const target = e.target as HTMLElement;
      const contentEl = sheet.querySelector<HTMLElement>('.modal__content');
      let region: SheetDragRegion | null = null;
      let scrollerEl: HTMLElement | null = null;
      if (target.closest('.modal__drag-handle') || target.closest('.modal__header')) {
        region = 'chrome';
      } else if (contentEl?.contains(target)) {
        region = 'content';
        scrollerEl = findScrollableAncestor(target);
      }
      if (!region) return;
      const touch = e.changedTouches[0];
      if (!touch) return;
      drag.touchId = touch.identifier;
      drag.region = region;
      drag.scrollerEl = scrollerEl;
      drag.startY = touch.clientY;
      drag.startTime = Date.now();
      drag.offset = 0;
      drag.sheetHeight = sheet.getBoundingClientRect().height;
      drag.engaged = false;
    };

    const onTouchMove = (e: TouchEvent) => {
      const touch = findTrackedTouch(e.changedTouches);
      if (!touch || !drag.region) return;
      const dy = touch.clientY - drag.startY;
      if (!drag.engaged) {
        if (dy < -SHEET_DRAG_SLOP_PX) {
          drag.touchId = null;
          return;
        }
        if (!shouldEngageSheetDrag(drag.region, drag.scrollerEl?.scrollTop ?? 0, dy)) return;
        drag.engaged = true;
        sheet.classList.add('modal--dragging');
      }
      e.preventDefault();
      const offset = Math.max(0, dy);
      drag.offset = offset;
      const scrimOpacity = Math.max(0, 1 - offset / (drag.sheetHeight || 1));
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => setDragVars(offset, scrimOpacity));
    };

    const onTouchEnd = (e: TouchEvent) => {
      const touch = findTrackedTouch(e.changedTouches);
      if (!touch) return;
      drag.touchId = null;
      if (!drag.engaged) return;
      drag.engaged = false;
      const dt = Date.now() - drag.startTime;
      const velocity = dt > 0 ? drag.offset / dt : 0;
      const dismiss = shouldDismissSheet(drag.offset, velocity, drag.sheetHeight);
      resetDragVars();
      if (dismiss) onClose();
    };

    const onTouchCancel = () => {
      if (drag.touchId === null) return;
      drag.touchId = null;
      drag.engaged = false;
      resetDragVars();
    };

    sheet.addEventListener('touchstart', onTouchStart, { passive: true });
    sheet.addEventListener('touchmove', onTouchMove, { passive: false });
    sheet.addEventListener('touchend', onTouchEnd, { passive: true });
    sheet.addEventListener('touchcancel', onTouchCancel, { passive: true });
    return () => {
      sheet.removeEventListener('touchstart', onTouchStart);
      sheet.removeEventListener('touchmove', onTouchMove);
      sheet.removeEventListener('touchend', onTouchEnd);
      sheet.removeEventListener('touchcancel', onTouchCancel);
      if (rafId !== null) cancelAnimationFrame(rafId);
      resetDragVars();
    };
  }, [isOpen, isSheet, onClose]);

  return (
    <RACModalOverlay
      ref={backdropRef}
      isOpen={isOpen}
      onOpenChange={handleOpenChange}
      isDismissable={false}
      isKeyboardDismissDisabled
      className="modal-backdrop"
      {...({ onPointerDown: handleBackdropPointerDown, onClick: handleBackdropClick } as Record<string, unknown>)}
    >
      <RACModal className="modal-positioner">
        <RACDialog
          ref={containerRef}
          {...withoutUndefined({ "aria-label": title ? undefined : (ariaLabel ?? "Dialog"), "aria-labelledby": title ? titleId : undefined })}
          className={cn('modal', `modal--${size}`, isSheet && 'modal--sheet', className)}
        >
          <div
            className="modal__esc-scope"
            onKeyDown={(e) => {
              if (e.key !== 'Escape' || !closeOnEscape || hasOpenFleetPopups()) return;
              e.stopPropagation();
              e.preventDefault();
              onClose();
            }}
          >
            {isSheet && <div className="modal__drag-handle" aria-hidden="true" />}
            {(title || headerLeftElement || showCloseButton) && (
              <div className="modal__header">
                {headerLeftElement && <div className="modal__header-left">{headerLeftElement}</div>}
                {title && <h2 id={titleId} className="modal__title">{title}</h2>}
                {showCloseButton && (
                  <Button aria-label="Close modal" className="modal__close" onClick={onClose} size="sm" variant="ghost">
                    <Icon icon={X} size="sm" />
                  </Button>
                )}
              </div>
            )}
            <div className={cn('modal__content', contentClassName)}>{children}</div>
            {footer && <div className="modal__footer">{footer}</div>}
          </div>
        </RACDialog>
      </RACModal>
    </RACModalOverlay>
  );
}
