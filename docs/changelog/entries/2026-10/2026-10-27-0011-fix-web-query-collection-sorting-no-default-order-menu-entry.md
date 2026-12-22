- **fix(web,query): collection sorting — no "Default order" menu entry, the
  shell hubs open on Dates first, and every A–Z sort folds case.** Three
  reported confusions, one slice. (1) The list view's sort panel offered
  Dates first / Name A–Z / Default order, with the Pages hub (which names no
  sort default) opening on the last — an unsorted container order the user
  couldn't map to any entry. "Default order" is retired as a user-selectable
  option: `position` is the un-picked state (the container's default mode
  applies), never a menu row, and `CollectionHub` gains a `defaultSortMode`
  pass-through so the Pages / Classes / Whiteboards / Inbox hubs name theirs
  — all four open **Dates first** (date pages lead, then A–Z), so the sort
  panel shows the effective order checked. (2) Alphabetical ordering was
  case-sensitive in the SQL path: the query compiler's name sort rode SQLite
  BINARY collation (every uppercase title before any lowercase), and the
  Sources-hub sort, the filter's class browse, the calendar day chips, the
  template pickers, the class view's property definitions, and the block
  row's property-widget groups used a bare `localeCompare` (same default).
  The compiler's name sort now emits `COLLATE NOCASE` and every client-side
  comparator rides `localeCompare(…, { numeric: true, sensitivity: "base" })`
  — "a" sorts before "B" everywhere (the outline/table/cards comparators
  already did). Query package gains a both-adapters case-folding sort test;
  `docs/features/views.md`'s sort-button paragraph records the vocabulary
  and the case rule.
