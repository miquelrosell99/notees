- **feat(web): every header action row button retires once its gap is filled
  — Add icon hides when an icon is defined (the icon element takes over as
  the picker entry), Add aliases when the page has an alias (the metadata
  panel's row is the entry); the row itself disappears once all three are
  set (Add description already retired when set).** the row is a fill-the-gaps surface,
  not permanent chrome — an empty row is chrome for nothing. Day pages and
  the embedded/preview/focus surfaces are unchanged (no row there at all).
  Verified: `page-header-actions` suite green (8 specs — the icon and alias
  flows now assert the button retires after the pick, plus the all-set row
  disappears while the icon element and subtitle stay).
