# Flutter parity implementation audit

Date: 2026-12-19. Scope: open-node navigation, query nodes, class pills,
list styles, and core outliner keyboard gestures.

## Shipped in this slice

- **Bottom shelve:** per-workspace, device-local opened-node stack with recency
  on reopen, active highlighting, close / close others / close all, stale-id
  pruning, and link/class peek actions. Available below every route.
- **Hosted query tabs:** default token AST plus hosted custom tabs with create,
  rename, reorder, delete, outline/table switching, and Markdown export. The
  in-flight run identity prevents duplicate executions; offline reads use the
  last synchronized copy and offline writes fail honestly.
- **Class pills:** draggable user-defined order through `class.reorder`, with
  optimistic rendering, failure rollback, and shelve actions.
- **List styles:** numbered, alphabetical, and Roman markers derived from the
  contiguous same-style sibling run, written through `object.update.listStyle`.
- **Keyboard:** Enter splits at the caret and Shift+Enter inserts a hard break;
  Tab / Shift+Tab indent/outdent. IME composition is never intercepted.
- **Theme and accessibility:** active color-scheme text, 48dp targets,
  accessible labels, phone/tablet/desktop captures.

## Evidence

- 39 focused tests before the final compatibility pins, plus serverless hosted
  views and isolated-shell provider coverage.
- `flutter analyze`: clean.
- Strict editor-only live walk with real query results, drag order, immediate
  Back persistence, and a two-node shelve at 390 and 768 logical pixels.
- Final full `flutter test` result is recorded in the completion note.

## Retracted / corrected during verification

- The router builder is outside the Navigator overlay and GoRouter lookup;
  shelve controls now use explicit semantics and the app navigator key.
- Isolated shell harnesses may omit the open-node provider; production behavior
  is unchanged but the shell tolerates their composition.
- Local/serverless mode must not call the placeholder relay: query views use
  cached rows or an empty list without showing a transport error.

## Remaining full-parity work

This is not a claim of full application parity. The durable register tracks the
rest: live query-builder preview/revert, class overflow/inline deduplication,
Backspace/Delete joins, multi-line paste, undo/redo, prose/condensed layers,
selection-stack drag previews, templates, tables, embeds, comments/history,
full metadata editing, recurrence, advanced workspace surfaces, administration,
and presence. Those remain open in `clients/flutter/docs/feature-parity.md`.

## Completion

The final strict editor-only walk passed with real query results and close-all
navigation, and full `flutter test` passed 1,569 tests. `flutter analyze` is
clean. Final phone and tablet captures are in `captures/after/`; serverless
query tabs render cached/default behavior without a transport error.
