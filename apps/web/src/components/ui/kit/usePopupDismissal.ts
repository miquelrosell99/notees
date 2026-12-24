import { useEffect, useRef, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { useOverlay } from 'react-aria/useOverlay';

export const FLEET_POPUP_ATTR = 'data-fleet-popup';

let openPopupCount = 0;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const l of listeners) l();
}

export function hasOpenFleetPopups(): boolean {
  return openPopupCount > 0;
}

/** Reactive count read: underlying RAC modals pause Escape while a stamped popup is open. */
export function useHasOpenFleetPopups(): boolean {
  return useSyncExternalStore(
    (onStoreChange) => {
      listeners.add(onStoreChange);
      return () => { listeners.delete(onStoreChange); };
    },
    () => openPopupCount > 0,
    () => false,
  );
}

export interface UsePopupDismissalOptions {
  popupRef: RefObject<HTMLElement | null>;
  anchorRefs?: RefObject<HTMLElement | null>[] | undefined;
  respectFleetPopups?: boolean | undefined;
  isOpen: boolean;
  onClose: () => void;
  closeOnEscape?: boolean | undefined;
  closeOnOutsidePress?: boolean | undefined;
}

/**
 * Bridge non-RAC portaled popups into React Aria's own overlay stack: all
 * outside-press and topmost LIFO Escape decisions run through `useOverlay`
 * (the same module-level `visibleOverlays` stack RAC ModalOverlay and Popover
 * use), never a parallel stack. Pointer-down outside dismissal additionally
 * covers the app's pointerdown contract (React Aria's outside interact closes
 * on pointerup).
 */
export function usePopupDismissal(options: UsePopupDismissalOptions): void {
  const {
    popupRef,
    anchorRefs,
    respectFleetPopups = false,
    isOpen,
    onClose,
    closeOnEscape = true,
    closeOnOutsidePress = true,
  } = options;

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const anchorsRef = useRef(anchorRefs);
  anchorsRef.current = anchorRefs;

  const { overlayProps } = useOverlay(
    {
      isOpen,
      onClose,
      isDismissable: false,
      isKeyboardDismissDisabled: !closeOnEscape,
      shouldCloseOnInteractOutside: (element: Element) => {
        if (!(element instanceof Element)) return true;
        if (anchorsRef.current?.some((ref) => ref.current?.contains(element))) return false;
        if (respectFleetPopups && element.closest(`[${FLEET_POPUP_ATTR}]`)) return false;
        if (popupRef.current?.contains(element)) return false;
        return true;
      },
    },
    popupRef,
  );
  const onKeyDownRef = useRef(overlayProps.onKeyDown);
  onKeyDownRef.current = overlayProps.onKeyDown;

  useEffect(() => {
    if (!isOpen) return;
    openPopupCount += 1;
    notifyListeners();
    return () => {
      openPopupCount = Math.max(0, openPopupCount - 1);
      notifyListeners();
    };
  }, [isOpen]);

  // Bridge document-level Escape through useOverlay's own keyboardProps handler so
  // React Aria's topmost-only check (`visibleOverlays[last] === ref`) decides close.
  useEffect(() => {
    if (!isOpen || !closeOnEscape) return;
    const onDocKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.defaultPrevented) return;
      const el = popupRef.current;
      const handler = onKeyDownRef.current;
      if (!el || !handler) return;
      const bridge = {
        key: ev.key,
        code: ev.code,
        altKey: ev.altKey,
        ctrlKey: ev.ctrlKey,
        metaKey: ev.metaKey,
        shiftKey: ev.shiftKey,
        currentTarget: el,
        target: el,
        nativeEvent: { target: el, repeat: ev.repeat, isComposing: ev.isComposing },
        preventDefault: () => ev.preventDefault(),
        stopPropagation: () => ev.stopPropagation(),
        continuePropagation: () => {},
      } as unknown as ReactKeyboardEvent;
      (handler as unknown as (e: ReactKeyboardEvent) => void)(bridge);
    };
    document.addEventListener('keydown', onDocKeyDown);
    return () => document.removeEventListener('keydown', onDocKeyDown);
  }, [isOpen, closeOnEscape, popupRef]);

  // Pointer-down outside dismissal (pointerdown contract, anchor and fleet popup exceptions).
  useEffect(() => {
    if (!isOpen || !closeOnOutsidePress) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && popupRef.current?.contains(target)) return;
      if (target instanceof Node && anchorsRef.current?.some((r) => r.current?.contains(target))) return;
      if (respectFleetPopups && target instanceof Element && target.closest(`[${FLEET_POPUP_ATTR}]`)) return;
      onCloseRef.current();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [isOpen, closeOnOutsidePress, respectFleetPopups, popupRef]);

  // Stamp popup root and keep it exposed to assistive tech inside modals.
  useEffect(() => {
    if (!isOpen) return;
    const popup = popupRef.current;
    if (!popup) return;

    popup.setAttribute(FLEET_POPUP_ATTR, '');
    const previousAriaHidden = popup.getAttribute('aria-hidden');
    const lift = () => {
      if (popup.hasAttribute('aria-hidden')) popup.removeAttribute('aria-hidden');
    };
    lift();
    const observer = new MutationObserver(lift);
    observer.observe(popup, { attributes: true, attributeFilter: ['aria-hidden'] });

    return () => {
      observer.disconnect();
      popup.removeAttribute(FLEET_POPUP_ATTR);
      if (previousAriaHidden !== null) popup.setAttribute('aria-hidden', previousAriaHidden);
    };
  }, [isOpen, popupRef]);
}
