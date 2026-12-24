import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type MouseEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Menu, MenuItem, SubmenuTrigger, Popover, Separator } from 'react-aria-components';
import { ChevronRight } from 'lucide-react';
import { Icon } from './Icon.js';
import { MdiIcon } from '../../../lib/MdiIcon.js';
import { cn } from './cn.js';
import './ContextMenu.css';

export interface ContextMenuItem {
  id: string;
  label: string;
  tooltip?: string | undefined;
  icon?: string | undefined;
  shortcut?: string | undefined;
  badge?: string | undefined;
  danger?: boolean | undefined;
  disabled?: boolean | undefined;
  separator?: boolean | undefined;
  keepOpen?: boolean | undefined;
  submenu?: ReactNode | undefined;
  submenuItems?: ContextMenuItem[] | undefined;
  content?: ReactNode | undefined;
  onClick?: ((event?: MouseEvent) => void) | undefined;
}

export interface ContextMenuAnchor {
  element?: HTMLElement | null | undefined;
  position?: { x: number; y: number } | undefined;
}

export interface ContextMenuProps {
  items: ContextMenuItem[];
  position?: { x: number; y: number } | undefined;
  anchorEl?: HTMLElement | null | undefined;
  onClose: () => void;
  title?: string | undefined;
  activeItem?: string | undefined;
  containerRef?: RefObject<HTMLElement | null> | undefined;
  inline?: boolean | undefined;
  alignRight?: boolean | undefined;
  className?: string | undefined;
  companion?: boolean | undefined;
}

export function ContextMenu({
  items,
  position,
  anchorEl,
  onClose,
  title,
  activeItem,
  containerRef,
  inline = false,
  alignRight = false,
  className = '',
  companion = false,
}: ContextMenuProps) {
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const rootMenuRef = useRef<HTMLDivElement | null>(null);
  const flyoutElsRef = useRef<Set<HTMLElement>>(new Set());
  const closedRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const closeOnce = useCallback(() => {
    if (closedRef.current) return;
    closedRef.current = true;
    onCloseRef.current();
  }, []);

  const anchorPoint = useMemo(() => {
    if (anchorEl) {
      const rect = anchorEl.getBoundingClientRect();
      return { x: alignRight ? rect.right : rect.left, y: rect.bottom };
    }
    return { x: position?.x ?? 0, y: position?.y ?? 0 };
  }, [anchorEl, position?.x, position?.y, alignRight]);

  // Escape closes the topmost layer only: an open RAC flyout handles its own
  // Escape through React Aria's topmost-overlay stack; with no flyout open,
  // Escape closes this root menu if it is the topmost context menu.
  useEffect(() => {
    if (inline) return;
    const onKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.defaultPrevented) return;
      if (ev.target instanceof Element && ev.target.closest('[data-fleet-popup]')) return;
      if (ev.target instanceof Element && ev.target.closest('.context-menu-flyout-popover')) return;
      for (const el of flyoutElsRef.current) {
        if (el.isConnected) return;
      }
      const openMenus = document.querySelectorAll('.context-menu-popover');
      if (openMenus[openMenus.length - 1] !== shellRef.current?.closest('.context-menu-popover')) return;
      ev.preventDefault();
      ev.stopPropagation();
      closeOnce();
    };
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target;
      if (!(target instanceof Element)) return;
      if (shellRef.current?.contains(target)) return;
      if (target.closest('.context-menu-flyout-popover')) return;
      if (isExceptionTarget(target, containerRef)) return;
      closeOnce();
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [inline, containerRef, closeOnce]);

  const fireAction = (item: ContextMenuItem) => {
    if (item.disabled) return;
    item.onClick?.();
    if (!item.keepOpen) closeOnce();
  };

  const renderItems = (list: ContextMenuItem[], inSubmenu = false, menuRef: RefObject<HTMLDivElement | null> = rootMenuRef): ReactNode => {
    const out: ReactNode[] = [];
    list.forEach((item, idx) => {
      if (item.separator) {
        out.push(<Separator key={`sep-${item.id}-${idx}`} className="context-menu-separator separator" />);
        return;
      }
      const hasSubmenu = item.submenu !== undefined || (item.submenuItems !== undefined && item.submenuItems.length > 0);
      const itemClass = cn(
        'context-menu-item',
        inSubmenu && 'context-menu-subitem',
        item.danger && 'danger',
        item.disabled && 'disabled',
        activeItem !== undefined && (item.id === activeItem || item.label === activeItem) && 'active',
        hasSubmenu && 'has-submenu',
      );

      const inner = item.content !== undefined ? (
        item.content
      ) : (
        <>
          {item.icon && (
            <span className="context-menu-icon-wrapper">
              <MdiIcon path={item.icon} size={0.75} className="context-menu-icon" />
            </span>
          )}
          <span className="context-menu-label">{item.label}</span>
          {item.badge && <span className="context-menu-badge">{item.badge}</span>}
          {item.shortcut && <span className="context-menu-shortcut">{item.shortcut}</span>}
          {hasSubmenu && (
            <span className="context-menu-arrow">
              <Icon icon={ChevronRight} size="xs" />
            </span>
          )}
        </>
      );

      if (hasSubmenu) {
        out.push(
          <ContextSubmenuItem
            key={item.id}
            item={item}
            itemClass={itemClass}
            inner={inner}
            parentMenuRef={menuRef}
            flyoutElsRef={flyoutElsRef}
            renderItems={renderItems}
          />,
        );
        return;
      }

      out.push(
        <MenuItem
          key={item.id}
          id={item.id}
          textValue={item.label}
          isDisabled={item.disabled ?? false}
          ref={(node) => { if (node && item.tooltip) node.setAttribute('title', item.tooltip); }}
          onAction={() => fireAction(item)}
          className={itemClass}
          {...(item.tooltip ? ({ title: item.tooltip } as Record<string, unknown>) : {})}
        >
          {inner}
        </MenuItem>,
      );
    });
    return out;
  };

  const menuTree = (
    <div ref={shellRef} className="context-menu-shell" data-editor-companion={companion ? 'true' : undefined}>
      {title && <div className="context-menu-title">{title}</div>}
      <Menu
        ref={rootMenuRef}
        aria-label={title ?? 'Context menu'}
        autoFocus={!inline}
        className={cn('context-menu', 'card', className)}
        shouldCloseOnSelect={false}
      >
        {renderItems(items)}
      </Menu>
    </div>
  );

  if (inline) {
    return <div className="context-menu-inline">{menuTree}</div>;
  }

  return (
    <>
      {createPortal(
        <span
          ref={anchorRef}
          aria-hidden="true"
          className="context-menu-anchor"
          style={{ position: 'fixed', left: anchorPoint.x, top: anchorPoint.y, width: 0, height: 0, pointerEvents: 'none' }}
        />,
        document.body,
      )}
      <Popover
        isOpen
        isKeyboardDismissDisabled
        onOpenChange={(open) => { if (!open) closeOnce(); }}
        triggerRef={anchorRef}
        isNonModal
        placement={alignRight ? 'bottom end' : 'bottom start'}
        offset={0}
        crossOffset={0}
        shouldCloseOnInteractOutside={() => false}
        className="context-menu-popover"
      >
        {menuTree}
      </Popover>
    </>
  );
}

function isExceptionTarget(el: Element, containerRef?: RefObject<HTMLElement | null>): boolean {
  if (el.closest('.ep--popup, .color-btn-picker')) return true;
  if (el.closest('[data-fleet-popup]')) return true;
  if (el.closest('.context-menu-popover, .context-menu-flyout-popover')) return true;
  if (containerRef?.current?.contains(el)) return true;
  return false;
}


interface ContextSubmenuItemProps {
  item: ContextMenuItem;
  itemClass: string;
  inner: ReactNode;
  parentMenuRef: RefObject<HTMLDivElement | null>;
  flyoutElsRef: RefObject<Set<HTMLElement>>;
  renderItems: (items: ContextMenuItem[], inSubmenu: boolean, menuRef: RefObject<HTMLDivElement | null>) => ReactNode;
}

function ContextSubmenuItem({ item, itemClass, inner, parentMenuRef, flyoutElsRef, renderItems }: ContextSubmenuItemProps) {
  const [offsetX, setOffsetX] = useState(0);
  const itemRef = useRef<HTMLDivElement | null>(null);
  const flyMenuRef = useRef<HTMLDivElement | null>(null);

  const nodeRef = useRef<HTMLElement | null>(null);
  const handlePopoverRef = (node: HTMLElement | null) => {
    if (nodeRef.current) flyoutElsRef.current.delete(nodeRef.current);
    nodeRef.current = node;
    if (node) {
      flyoutElsRef.current.add(node);
      const menuRect = parentMenuRef.current?.getBoundingClientRect();
      const itemRect = itemRef.current?.getBoundingClientRect();
      if (menuRect && itemRect) {
        setOffsetX(Math.max(0, menuRect.right - itemRect.right));
      }
    }
  };

  return (
    <SubmenuTrigger>
      <MenuItem
        ref={(node: HTMLDivElement | null) => {
          itemRef.current = node;
          if (node && item.tooltip) node.setAttribute('title', item.tooltip);
        }}
        id={item.id}
        textValue={item.label}
        isDisabled={item.disabled ?? false}
        className={itemClass}
      >
        {inner}
      </MenuItem>
      <Popover
        ref={handlePopoverRef}
        placement="end top"
        offset={offsetX}
        crossOffset={0}
        className="context-menu-flyout-popover"
      >
        {item.submenu !== undefined ? (
          <div ref={(node) => { flyMenuRef.current = node; }} className="context-menu-flyout-custom context-menu-submenu-flyout">{item.submenu}</div>
        ) : (
          <Menu
            ref={flyMenuRef}
            aria-label={item.label}
            autoFocus
            className="context-menu context-menu--submenu context-menu-submenu-flyout"
            shouldCloseOnSelect={false}
          >
            {renderItems(item.submenuItems ?? [], true, flyMenuRef)}
          </Menu>
        )}
      </Popover>
    </SubmenuTrigger>
  );
}
