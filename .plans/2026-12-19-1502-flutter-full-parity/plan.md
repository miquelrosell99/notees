# Flutter full feature and interaction parity

## Objective

Bring the Flutter client to feature and interaction parity with the current web
client, adapting desktop idioms to native phone/tablet patterns. The web is the
authority. Desktop-only presentation becomes native sheets, rails, pickers, and
a bottom open-node shelve; the operation log and client lockstep stay intact.

## Parity slices

1. **Open-node shelve**
   - App-level, device-local ordered stack of opened nodes with titles/icons,
     active state, close/close others/close all, recency-on-reopen, and stale-id
     pruning.
   - Bottom panel available above every editor route and the main shell; open in
     shelve affordances mirror the web's right-rail peek.
   - Persist UI state locally, never through the operation log.
2. **Editor text and structure**
   - Enter split, Shift+Enter hard break, Backspace/Delete joins, Tab/Shift+Tab,
     caret movement, keyboard shortcuts, multi-line paste, undo/redo.
   - List styles, prose/condensed views, full selection and multi-block moves.
3. **Query nodes and relation chrome**
   - Default/custom tabs, create/rename/reorder/delete/reset, seeded builder
     with live preview/revert, view switcher, result export.
   - Class pills: add/remove/reorder, inline-link deduplication, overflow
     management, locked-class behavior, consistent open/peek actions.
   - Complete drag/drop including selection stacks and insertion previews.
4. **Content and metadata**
   - Templates, table editing, rich assets, embeds, comments/activity/version
     history, displayTemplate titles and citekey chrome.
   - Full property editors and class management.
5. **Workspace surfaces**
   - Remaining view modes, recurrence, sources/contacts/assets hubs, sharing and
     presence, import/export, administration, and plugin surfaces that exist on
     the web. Features only designed on the web are tracked separately and are
     not presented as shipped there either.
6. **Mobile-native capture and sharing**
   - Reliable share intake (text, single/multiple images, pre-authentication
     custody), outbound content sharing, and client-sealed public snapshots over
     the current digest-only sharing API.
   - Floating capture in-app and over other Android apps, quick Settings tiles,
     and themed task/favorites/Inbox/capture home-screen widgets.
   - Verify native-only behavior with focused channel regressions and Android
     debug builds; compositor captures cover the in-app surfaces.

Each slice ships independently with regression tests, accessibility checks,
live captures where visual, documentation, and a changelog entry. The durable
register records exactly what remains after every landed slice.

## Verification

- `flutter analyze` and scoped tests per slice; full `flutter test` pre-landing.
- Real populated local workspace flows on the compositor at 390/768/1440,
  including shelve navigation, query authoring, class pills, drag/drop, light
  theme, and 200% text.
- No wire changes without the three-client fixture gate.
