- **feat(web): Move inline — the class pill's right-click menu turns the
  pill into an inline chip.** The pill↔chip conversion pair completes: the
  chip menu's "Remove from inline" (chip → plain text, membership kept) now
  has its inverse on the pill's context menu (the shared NodeContextMenu
  every pill surface renders — page classes row, block-row classes column,
  the "+N" popup): **Move inline** prepends a `class_link` token to the
  owner's content — the chip leads (the class-as-subject position), a
  separating space is merged into the leading text run when text follows,
  empty content becomes the chip alone — and the pill's derived view hides
  it automatically. The membership stays: the pill only renders for
  assigned classes, so no assign/unassign rides the gesture, and the write
  is one plain `object.update` (session-undo composes it). Two guards: the
  item only renders when the owner actually carries the class in its
  classIds — the class view's EXTENDS pills share this menu, and a
  class_link there would falsely assert instance-of, not an extends edge —
  and the write is idempotent (content already referencing the class is
  left untouched; undo interleavings can re-expose the pill row). Date
  nodes never reach it (their classes rows are locked read-only). Docs:
  classes.md. Verification: web typecheck + 5 new tests in
  move-inline.test.tsx (menu shape, prepend + membership kept, empty
  content, idempotency, the non-membership/extends gate).
