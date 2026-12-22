- **fix(web): menus and floating chrome ride the elevated popup register —
  the surface-container-low blend the calendar-popup fix solved returns; plus
  context-menu flyouts close when the pointer leaves the menu.** the context menu and its Copy flyout rendered on a
  surface indistinguishable from the dark content behind. `surface-container-
  low` (+3 L* over surface) was not enough on the flat night; every menu and
  floating panel now rides the register the calendar-popup fix proved:
  `surface-container-high` + the level-2 shadow. Sweep: the ContextMenu card +
  flyout, the Dropdown menu + catalog command, the NotificationToast (the
  flagged "follow-up elevation audit" this closes), the block FloatingToolbar,
  the block TriggerPopup, the TemplateListPopup, the FloatingEditor windows,
  and the find/replace widget (surface-bright + no shadow → elevated + level
  2). The M3 menus-sit-on-surfaceContainerLow ruling is superseded in practice
  by the owner's readability report. Second fix (same report): an open
  flyout stayed up when the pointer walked off the menu entirely — the menu
  card now carries an `onMouseLeave` that closes the submenu (the menu itself
  still rides onClose; the flyout is a no-Portal DOM child of the card, so
  entering it never fires the leave). The enter-only BETWEEN-items seam is
  unchanged.
  - **Files**: `apps/web/src/components/ui/kit/ContextMenu.css` (+ the
    `onMouseLeave` in `ContextMenu.tsx`), `components/ui/fleet/Dropdown.css`,
    `components/ui/fleet/NotificationToast.css`,
    `ui/editor-popups/FloatingToolbar.css`, `ui/editor-popups/TriggerPopup.css`,
    `ui/templates/TemplateListPopup.css`, `features/block-editor/FloatingEditor.css`,
    `ui/editor-popups/FindReplaceWidget.css`,
    `apps/web/test/submenu-chevron.test.tsx` (register assertions moved to
    -high + elevation-2; new tests: leave-closes-flyout, flyout-is-DOM-child).
  - **Verification**: the affected suites; the FULL web suite green.
