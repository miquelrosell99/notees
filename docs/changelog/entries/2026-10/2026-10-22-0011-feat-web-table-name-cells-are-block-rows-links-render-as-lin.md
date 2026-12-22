- **feat(web): table name cells ARE block rows — links render as links,
  click edits inline, the hover tint is gone.**.
  The collection table's Name cell retired its flattened-text button (a
  title carrying a markdown link showed the raw `[label](href)` source) and
  the single-text-token rename input (rich titles couldn't edit without
  flattening). The cell now renders the **page header's title projection**
  (`BlockRow variant="title"`): read mode shows the real inline tokens —
  markdown links as anchors, class chips resolved — and a click inside the
  cell swaps in the **full block editor** (the title variant's relaxed
  contract: Enter flushes and leaves edit, no split/structural gestures).
  The row icon stays, and navigation rides the pinned **Open button**
  exactly as before (click opens, shift+click peeks). The name cell's
  hover color change (the label tinting primary) retired with the old
  button.
  - **Files**: `TableView.tsx` (the `NameCell` rewrite; the table hosts its
    OWN `OutlinerContext` via `useOutlinerValue` — the FlatCards precedent,
    `visible[0]`'s node as the root id — so the block rows edit on every
    host, shell hubs with no enclosing context included; the dead
    `InlineInput autoFocus` prop retired with the rename path), `TableView.css`
    (the `.nt-table-name-btn` rules including the hover tint deleted; the
    cell's flex-lane layout + the headline-typography override ride
    `td.nt-table-name`; the cell's `.nt-block--title` is `display: block` —
    the outline grid's fixed bullet-gutter tracks otherwise set the cell's
    min-content to gutter width — and the column keeps a `min-width: 32ch`
    lane: the retired button's `width: 100%` used to claim the free space,
    and the block-row cell's nested flex min-content (the longest word)
    collapsed the auto-layout column to ~85px under contention while the
    nowrap property headers kept theirs — percentage cell widths are no-ops
    in a content-sized table, the ch floor is the claim that holds).
  - **Tests**: the row-count/name selectors in `windowing`, `filter-builder`,
    `filter-layer`, `query-block`, `view-modes`, `class-view` follow the new
    DOM (`td.nt-table-name` / its `.nt-title-content` — the name cell is no
    longer a button); a new `view-modes` test pins the ruling: a
    markdown-link title renders as a real anchor (href + label, never the
    raw source) and a click in the cell mounts the block editor.
  - **Docs**: `docs/features/views.md` (the table name-cell paragraph; the
    read-only sentence now scopes to cards).
  - **Verification**: `pnpm --filter @notees/web typecheck` clean; web
    suite green except the pre-existing property-definition/editor failures
    (another session's in-flight cog slice) and one flaky block-dnd case —
    none touch the table. Live probe (`scripts/screenshots/namecol-probe.mjs`,
    TEST workspace, 8 bound property columns): the name cell measured 87px
    with a 32px content lane (= the gutter tracks) and a 28-line title;
    after the fix the column holds a 288px (32ch) lane — the link title on
    one line, the long title wrapping to 3 — and the link renders as a real
    anchor (href present, no raw markdown). Redeployed: `notees-web`
    rebuilt (clean worktree at the slice commit — the checkout carried the
    parallel session's uncommitted edits) + stack recreated from the live
    stack folder, `verify-min.mjs` VERIFY-PASS.
