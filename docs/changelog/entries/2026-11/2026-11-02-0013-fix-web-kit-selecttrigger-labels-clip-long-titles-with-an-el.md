- **fix(web): kit SelectTrigger labels clip long titles with an ellipsis.**
  The trigger's value span had `min-w-0` but no overflow rule, so a long
  node title (the Edit Link modal's target line, any node-picker trigger)
  outgrew the control and read as a hard cut against the panel edge. The
  kit `SelectTrigger` now wraps the label in a truncating span
  (`overflow-hidden text-ellipsis whitespace-nowrap`, the chevron kept
  `shrink-0`) — every consumer (LinkEditModal, kit Dropdown, class
  multi-pick) inherits the clip. The picker dropdown rows already clipped
  (`node-selector__item-name` / `__option-name` /
  `node-result-item__crumbs`); no change there. Also corrected a stale
  `Dropdown.css` comment that pointed at a nonexistent `SelectTrigger.css`
  (the trigger chrome is Tailwind-only in the TSX). **Verification:** web
  typecheck clean; link-convert,
  broken-link-create, node-link-label suites green (18 tests); deployed
  stack visually verified — the Edit Link target clips with "…".
