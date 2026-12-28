# Notees Mobile

A first-class Flutter companion app for [Notees](https://github.com/notees/notees) — your self-hosted notes, journals, and tasks.

## Features

- **Self-hosted first**: connect to any Notees server you control.
- **Biometric lock**: protect the app with fingerprint/face unlock.
- **Quick capture**: jot down notes or receive shared text and one or more images from other apps. Incoming shares wait for authentication instead of being dropped, and multi-image captures attach every image to the chosen Inbox block, journal, or page.
- **Offline queue**: save quick notes locally and sync when connectivity returns.
- **Android capture surfaces**: an opt-in draggable overlay captures over other apps, Quick Settings tiles and app shortcuts open note/task/journal flows, and home-screen widgets cover Quick capture, today's tasks, favorites, and the Inbox.
- **Native editor**: edit pages with a native block-based editor. Local-first autosave writes only changed blocks, preserves single- and multi-block drag order plus nested duplication, and flushes pending edits on navigation or backgrounding. Selection rows offer a dedicated drag handle with an N-block preview and guarded before/after/child drops. Inline styles, node/class/tag links, positioned image assets, voice recording, block selection, and an accessible phone-width toolbar are supported. Enter splits blocks, Shift+Enter inserts hard breaks, class pills reorder through `class.reorder`, and numbered/alphabetical/Roman list styles derive from sibling runs.
- **Native table grids**: the Table command scaffolds one row of 1–20 ordinary cell nodes (three by default) and focuses the first cell. Cells keep their own UUIDs and use standard block controllers, autosave, rich content, and split/join/indent keys. The responsive grid shows blank slots in ragged rows, scrolls horizontally on narrow screens, and provides always-visible row/column additions plus inline-confirmed deletion.
- **Reading modes**: outline, flattened prose with live editing, and condensed one-line excerpts. A dedicated stretch mark expands/re-condenses blocks in place, with per-page view and stretch state persisted locally.
- **Live embeds**: lone embed blocks render a read-only recursive target subtree from the derived store, with cycle/unavailable guards. Small and wide cards stay bounded identity cards and work offline.
- **Page context**: a lazy local graph explores one to three levels around the open node with alias-anchor resolution, live refresh, and node navigation. Backlinks resolves direct, containment, and alias-chain references offline; Unlinked mentions searches names and aliases with Promote and device-local Ignore. A heading-only table of contents jumps to blocks through collapsed ancestors, Activity shows the page’s own Created/Edited stamps, and heading text survives editor round-trips. Native threaded comments stay outside the block body and support replies, open, and confirmed deletion. Page history loads lazily from the device’s operation archive, previews content snapshots, and restores them through new local-first edits, including offline.
- **Session undo/redo**: a bounded operation-inverse journal coalesces typing and restores content, structure, RGA text merges, class/tag membership, class creation and updates, class ordering and inheritance, class property bindings and flags, workspace feature toggles and settings, collection membership, external-reference mappings, property schemas, property values, property declarations, and asset attachments with exact metadata through ordinary outbox writes. Empty restores every cleared element with its metadata; redundant writes stay unjournaled. Disabled-aware controls, a live history sheet, and text-safe keyboard chords are included.
- **Property lifecycle**: searchable, scope-filtered Add property assigns global or class-bound schemas and realizes virtual rows. Unknown names open native schema creation across all nine wire types with legal cardinality, options, and datetime controls, followed by immediate assignment. Assigned/bound empty cells use the normative effective read; native row actions empty values while preserving the declaration or remove the declaration and all authored values, with class-bound removal disabled. Object/datetime editors write canonical node references, select writes option UUIDs, and multi-select edits the complete UUID array. Per-property Value history reads the device’s operation archive offline with lifecycle labels, timestamps, value previews, slots, and actor ids. Property settings renames schemas, edits options, scopes eligibility to classes, and constrains object/asset/datetime targets while preserving retired values as unavailable. Creation and settings also edit text, finite-number, boolean, and select defaults with explicit clearing; bound nodes derive them without materialized writes until an authored value shadows the default. Value-free properties convert through a fresh schema id with compatible options/defaults, scope, render metadata, and class bindings preserved; authored usage locks conversion. The class editor also replaces full parent sets through `class.setExtends`, with read-only seeded system mappings. Class pages bind eligible schemas, create-and-bind new ones, edit active/pinned/node-row preview flags, and open shared schema settings. Inherited rows identify their nearest ancestor; direct user-schema removal confirms while preserving authored values. An expandable Extended by tree nests direct subclasses under their own parents and opens their editors. Class Templates bind/open/unbind reusable bodies and apply them to existing nodes with static/dynamic variables, ordered subtree cloning, marker stripping, and generated-from provenance. Library's New page offers From template, and the editor's Template command creates and links a fresh instance at the caret.
- **Live collaborator presence**: online peers appear as named chips on the block they are editing, with a compact app-bar collaborator count. Caret and selection updates ride the existing ephemeral WebSocket channel, expire when stale, and clear on blur, backgrounding, or editor disposal; presence never enters the operation log, snapshots, database, or offline outbox.
- **Live public links**: choose Live in the editor Share sheet to register or reuse an X25519-wrapped subtree capability, author and flush the sealed binding, and publish a deterministic encrypted `{v, rootNodeId, html, nodes}` bundle. The native share sheet receives the one-time fragment-key URL, which opens the live read-only web stream with later updates. Snapshot and live links share expiry, view limits, history, and revocation.
- **Markdown file import**: the command palette imports one `.md` into the current workspace with frontmatter identity/classes/tags, node fields, typed properties, and a rich body in one undoable batch. UUID conflicts and unknown classes fail before writing; skipped values surface in the report before opening the imported page.
- **Rich document export**: the editor's page-options menu opens Markdown, Markdown ZIP bundle, HTML, PDF, Word (.docx), LaTeX, or JSON archive export with live text or raster preview where applicable, copy, and native file sharing. A shared IR preserves fresh subtrees, child pages, effective properties and qualifiers, class labels, embeds, assets, queries, whiteboards, outlines, and escaping. Markdown bundles package every page with relative links and identity-anchored filenames, a v2 manifest, whiteboard sidecars, and optional decrypted asset bytes with content-hash paths. PDF renders real multi-page documents with bundled Gentium/MDI fonts, Notes/Essay/Academic layouts, A4/Letter pages, rich properties/outlines, class pills, and decrypted images, with a live raster preview. Word emits a structured OOXML package with native marks, borderless properties, bullet outlines, and layout-aware fonts/spacing; its binary state replaces text preview and copy with explicit file-delivery guidance. LaTeX emits a complete article with Notes/Essay and Academic two-column layouts plus a deduplicated source bibliography using text or linked authors. The versioned `notees-json-archive` document retains raw rich text, class memberships, typed property values and qualifiers, ordered children, wire node fields, and graph edges for high-fidelity archival.
- **Isolated shared spaces**: create Reader or Editor mirrors in independently encrypted target workspaces with complete authored content, class/property support, collections, and re-encrypted assets. Durable leaders resume after interruption and expose following/error/rejected states. Open the target directly or revoke the link while retaining its content.
- **Workspace security**: invite members with X25519-sealed epoch keys, rotate the active workspace with live keyring adoption and a synced rotation marker, confirm member removal with atomic key rotation, and permanently delete workspaces with confirmation plus local custody cleanup, retire old key history after confirming an active-epoch sealed checkpoint, and pad sealed envelopes into per-device 256 B / 1 KiB / 4 KiB / 16 KiB size buckets that persist and apply to new envelopes. Member/key administration is scoped to the open workspace; switches await the previous pull before replacing key custody, and failed member loads remain retryable.
- **Unified Shares hub**: outgoing links, per-node grants, and confidential shares show lifecycle metadata, local titles, and view counters with Open, confirmed Delete copy, and Revoke. The aggregated inbox opens grants and password-sealed snapshots, and Activity loads the privacy-safe audit trail on demand.
- **Confidential sharing**: publish password-sealed static snapshots to a recipient account with generated 130-bit passphrases, expiry and view limits. The recipient opens `/shares`, enters the out-of-band password, and reads inert native HTML only after local scrypt/AES-GCM authentication succeeds. Wrong passwords and tampering render nothing, requests carry no password, and owners can revoke each sealed row.
- **Recurring tasks and events**: the seeded Repeat property offers every-N day/week/month/year rules, weekday and month-day selection, occurrence-count or end-date bounds, and live summaries. The editor reads and writes canonical RR5 `RRULE` values, preserves exception and completion metadata, requires a driving date, and schedules task reminders from computed occurrences without materializing occurrence nodes. Journal's 14-day Agenda and `/calendar`'s Day/Week/Month/Year surfaces expand RRULE occurrences and ranges on read with per-day completion styling, timed labels, period navigation, and direct event opening; no occurrence nodes are created. Day-context moves and deletes offer Only this event (detached ordinary node plus EXDATE), This and following events (continuation with future EXDATEs plus previous-occurrence UNTIL), or All (series date move or soft trash), with undo and reminder reconciliation.
- **Sources hub**: browse the extends-aware source family with live type facets and counts, title/author/citekey search, linkable filter/sort state, sortable desktop columns, adaptive source cards, attachment counts, and hidden-type enablement. Open source pages or add through the shared DOI, ISBN, PMID, ADS, arXiv, PDF-link, and PDF-file resolver with normalized duplicate protection and saved-pattern citekeys; picked PDFs upload sealed bytes before source creation and attach through the canonical operation; offline resolution declares missing source classes and inheritance before metadata writes. Duplicate mode clusters DOI/ISBN/citekey and fuzzy title/year/author matches, previews every merge leg with stale-state refusal, and applies one undoable batch per merged source. Bibliography export shares the filtered library as canonical BibTeX or CSL-JSON with all 39 type mappings and class-bound fields. Native BibTeX/CSL-JSON import parses tolerant LaTeX text, previews create/update/adopt actions and fills without writes, reconciles by citekey or `@citekey` title adoption, repairs class eligibility, replaces stale author tails, and converges on repeated imports. Literature Matrix adds deep-linked source rows, live field picks, shared display values, CSV sharing, and comparison-node creation with ordered live embeds after one-click Research workflow installation. Detail sheets edit titles and typed properties, fetch DOI/PMID metadata with Notees-wins fills, and support confirmed trash. Sources settings include citekey pattern preview, resolver and reading-tracker toggles, all 39 type switches, and reading completion/abandon workflows.
- **Workflow settings**: enable, disable, and re-enable the Research vocabulary from native Settings. Disable confirms the number of user instances, hides workflow vocabulary from pickers and hubs, and preserves every user node and class membership.
- **Automation settings and execution**: create and edit workflow rules with local QueryAST v2 and action validation, pause/resume them without reactivating paused rules during edits, inspect newest-run outcomes, refresh the audit, and confirm deletion. Freshly applied remote envelopes evaluate on-device against the local projection, write durable `rules-engine` actions with acknowledged-id audit and loop/depth guards, and never re-fire on idempotent relay replays.
- **Plugin settings**: server administrators can validate and install manifest JSON, inspect declared capabilities, toggle the inert enable flag, and confirm uninstall. The UI states plainly that no plugin runtime executes yet.
- **Contacts hub**: browse people, organizations, and agents with kind badges and channel previews. Create contacts natively, search names/channels, filter by kind, and edit email/phone labels without dropping custom metadata. Import vCard 3.x/4.0 through a dry-run plan with conflicts, duplicates, vanished entries, and source-wins control, with UID/fingerprint idempotence and one-batch apply. Export the filtered address book as a standards-compliant vCard 4.0 file with organization relations and stable UIDs.
- **Assets hub**: browse every asset-classed node in a responsive gallery or persisted list layout, with filename/MIME search, type filters, and edited/name/size sorting. Upload multiple arbitrary files through the sealed online pipeline or local/offline queue, preview local images, open nodes, share decrypted files natively, and move assets to Trash with Undo. Waiting/failed uploads link to the existing Settings queue.
- **Peek reference cards**: shift-click a link or class pill, use a Peek menu action, or Shift+Enter from the command palette to open live read-only node cards beside your work — docked in a right rail on wide layouts and in a bottom sheet on phones, with per-card collapse, alias-terminal resolution, live store-derived titles, and Open in main view that preserves back navigation. Card order persists device-locally per workspace and never writes an operation.
- **Query nodes**: default and hosted custom tabs execute locally, with create/rename/reorder/delete, outline/table result views, and Markdown export. Offline reads use the last synchronized views; offline writes fail honestly.
- **Class-aware titles**: list/card/table/search/picker/breadcrumb chrome resolves class `displayTemplate` and derived citekeys over effective properties with deterministic collision handling. Content titles remain the offline and unresolved fallback, and the node's own editor title stays unchanged.
- **Sealed public snapshots**: share a static, read-only page through the native share sheet. Flutter renders and encrypts the snapshot on-device, authenticates it with the versioned web-viewer envelope, supports expiry/view limits, and lists/revokes digest-only link metadata. Live links, confidential shares, and shared spaces use the native workflows documented above.
- **Table CSV and Excel round trips**: export the current table's visible columns as RFC-4180 CSV or a real SpreadsheetML `.xlsx` with a leading UUID column and schema-typed numbers, then import either format through a dry-run mapping preview. UUID rows update existing nodes; other rows create nodes with title/class/property mapping, typed select/number/date/text values, one undo batch, and per-cell failure reporting. Native sharing delivers the real files.
- **View modes, multi-sort, and grouping**: browse nodes as a list, cards, table, kanban, calendar, Pivot, or Gantt, with the choice persisted locally. Shared sheets add structural and non-text property fields for multi-level sorting and generic grouping. Pivot computes two-axis effective-property grids with count/sum/average measures; Gantt renders start/end properties on a DST-safe month timeline with an Unscheduled lane and direct node opening. Grouping adds date zoom, semantic option/numeric/date order, multi-membership, trailing no-value groups, and sorted collapsible sections with counts. Typed comparisons follow select option order, numeric/boolean/date values, and referenced titles; empty values trail and equal rows stay stable. Row-based reorders preserve node identity.
- **Ranked boards**: switch between Automatic collection order and Ranked order backed by an ordinary finite-number `Board rank` property. Drag cards or use Alt+arrow keys to reorder within a column or move across select columns. Midpoint writes rebalance when needed, multi-select values merge, None clears group and rank, and every move is one undo entry. Effective/default select membership and collapsed columns persist correctly. Column actions reorder select options through the synced schema editor and set device-local WIP limits with non-blocking count/limit warnings.
- **Bottom navigation**: Home, Tasks, Pages, and Search tabs.
- **Advanced search**: plain text search plus an Immich-style bottom-sheet filter for node type, task state, date range, and sort order.
- **Reusable node picker**: the same search UI is available as a bottom sheet for inserting links and selecting pages anywhere in the app.

### Sync & local checkpoints

Outbox push, catch-up pull, and ephemeral WebSocket realtime sync always run through the keyed E2EE session. Publishing workspace checkpoints back to the relay (both automatic post-pull uploads and Settings → Sync → Upload workspace snapshot) is **enabled by default under strict freshness and purity gates** (`snapshotUploadEnabled = true` by default): an upload happens only when `projectionHealth()` is `fresh` (cursor at observed relay head, drain complete, zero unresolved `pending_dependency` rows and zero remote dispositions in local `quarantined_envelope`), `verifiedSeq >= cursorSeq`, and `relay_outbox` holds zero unacknowledged rows. Setting `snapshotUploadEnabled: false` disables only checkpoint publishing — push, pull, realtime, and manual rebuild-from-relay all work identically, and Settings snackbar/subtitle copy reports disabled or skipped uploads honestly. Snapshot export and restore are **canonical (`storeSchemaVersion: 1`)** (`lib/data/local/canonical_snapshot.dart`): images carry exactly the 28 semantic tables pinned in `packages/protocol/conformance/snapshot/manifest-v1.json` at `PRAGMA user_version` (`@notees/store` `SCHEMA_VERSION`, constant `canonicalStoreSchemaVersion` = 45), `app_meta` restricted to `workspace:<id>:activeKeyEpoch` (the full rotation marker JSON), and zero outbox/cursor bookkeeping, and `importCanonicalSnapshot` restores every canonical table in one transaction with zero post-adopt backfill. Before downloading a newer relay checkpoint, `SyncV2Service` refuses missing or unsupported `storeSchemaVersion` (anything other than `1`); after decryption it verifies the SQLite header, `user_version == canonicalStoreSchemaVersion` (45), exact table/column manifest, `app_meta` allowlist, and empty `quarantined_envelope` — any refusal fails loudly without modifying local nodes, cursors, or the outbox (pre-v4 migrated history can live only in a checkpoint once the relay archive is cleared, so catch-up never silently substitutes for a refused snapshot).

Deterministic remote apply and materialization health (DB v53): remote pull and WS frames apply through `RemoteDeterministicApplier` with whole-page preflight (decrypt + `validateRemoteEnvelopePreflight` on known `opType` and strict payload before any page write — decrypt/schema/unknown-op failures halt with cursor unchanged at the page boundary and zero failing-page writes). `NotFound` equivalents (`NodeNotFoundError` in Dart, `NotFoundError` in TS) park in `pending_dependency` (never in `relay_operations` until applied) and drain to fixpoint in `(seq, envelope_id)` order after every clean apply; other non-validation `StoreError`s move atomically to local `quarantined_envelope` rows with full `envelope_json`, `relay_seq`, canonical `error_class`/`disposition_kind` (`disposition_policy.dart`), and `relay_operations` dedupe records; generation-end `finalizeRemoteGeneration()` terminalizes remaining parks to `not_found_unresolved` before WS drain and upload. Per-envelope atomicity uses zone-bound `AppDatabase.executor` (`runWithDatabaseExecutor` inside `rootDb.transaction`), never raw `db.batch()` or `database` calls inside `db.transaction`. `projectionHealth()` reports `fresh`/`behind`/`quarantined`/`restoring`/`unavailable`; sync chrome (`SyncStatusProvider`) shows `SyncPhase.degraded` with explicit non-"Up to date" labels whenever health is not `fresh`, and remote counts stay separate from outbox counts. `test/sync_conformance_test.dart` runs the shared monorepo vectors (`packages/protocol/conformance/sync/*.json`) against `SyncV2Service` in place.

Local outbox durability and push/pull independence (DB v52): `relay_outbox` rows (`envelope_id` + `error_class`, migrated via guarded `migrateRelayOutboxV52`) live outside canonical projection tables and survive cache clears and rebuilds. `in_flight` rows are leases reset to `pending` on service open. Network, timeout, HTTP 5xx, 429 (honoring `Retry-After`), auth (401/403), and workspace-key (`custody_unavailable`) push failures retry indefinitely with jittered capped backoff and never quarantine. Only deterministic 4xx rejections enter recursive bisection after grouping contiguous `keyId` runs in causal order, quarantining solely individually rejected singletons; the first transient failure stops the round and releases unsent leases. `flushDetailed()` coalesces concurrent callers and returns real relay-acknowledged ids, `syncCycle()` runs push and pull independently, and `remapWorkspace` preserves deterministic 4xx quarantines while resetting transient/custody failures for retry.

## Build

Install the Flutter SDK and Android toolchain, then run the native Flutter
commands:

```bash
flutter pub get
python3 scripts/patch_kgp_plugins.py
python3 scripts/patch_mdi_icons.py
flutter build apk --release
```

The APK is written to `build/app/outputs/flutter-apk/app-release.apk`.

Run the native Android audit on a GitHub-hosted emulator. It builds and tests the app, then verifies overlay capture, home-screen widgets, text and multi-image sharing, native outbound sharing, TalkBack, enlarged text, dark mode, and system Back. Screenshots, logcat, and the verification report are uploaded as the `notees-native-audit-<run-id>` artifact. For a native-only repeat after the full Flutter gate has passed on the same app code, add `-f verify-flutter=false` to skip the duplicate analysis and test preflight.

```bash
gh workflow run flutter-android.yml --ref <branch> -f git-ref=<branch> -f build-mode=debug
```

### Pub-cache patches

A few published Flutter plugins still apply the legacy Kotlin Gradle Plugin
(KGP), which causes Flutter to emit a migration warning during Android builds.
`scripts/patch_kgp_plugins.py` removes `apply plugin: 'kotlin-android'` from the
remaining plugin build files in the pub cache. It is idempotent and only touches
the pub cache.

`material_design_icons_flutter` also needs a small patch because `IconData` is
`final` in recent Flutter versions. Run `scripts/patch_mdi_icons.py` after every
`flutter pub get`.

`share_plus`, `package_info_plus`, and `record` were upgraded to KGP-free major
versions, so they no longer need patching. Remove the KGP workaround once
`cryptography_flutter`, `dynamic_color`, and `workmanager_android` also ship
built-in Kotlin releases.

## Protocol lockstep

This app parses the Notees envelope-v4 operation log at the **4.0.0** protocol
level: the Revision-11 render-state model (`is_class` + `present_as_main`), the
batch (`workspace.feature.set` for the five class-family toggles, the
`code_block` and `hr` content tokens, `embed_ref.view`), the
property-wire batch (per-element property value ids, `class_property.active`,
date-node-backed qualifiers), the number formats (pad / decimals /
rounding), the property-display batch — `propertySchema.create/
update` gain the PROPERTY-level render contracts: the `display` position
(`panel` | `bullet` | `inline`, nullable+optional — absent keeps, null clears;
stored NULL = the `panel` default) plus `hideWhenEmpty` (same
keep/clear contract) — and the binding-default batch: `class.property.set` keeps ONLY the genuinely per-class
mechanic (`active`); its retired `readonly` / `hideWhenEmpty`,
the never-released binding-level `display`, and the retired `required` /
`defaultValue` keys reject there like any retired key — and the
binding-sequence + readonly retirements: the
retired `sequence` key joins them (class panels render alphabetically by
property name, a read-time derivation; the binding is `{classId,
propertySchemaId, active?}`), and the `readonly` render contract retires
from the schema payloads too — never user configuration, it DERIVES from
the system property list (`isReadonlyProperty`, core/constants: the
platform-provenance schemas `generatedFrom` + `alias`), rejected like any
retired key. `defaultValue` MOVED to the property schema — one GLOBAL default
per property (any JSON value, nullable+optional, the same keep/clear
contract; PC2-typed at apply). Select options keep
the `icon` (MDI name, ≤ 64 chars, on a
deliberately non-strict option record so icon-carrying options sync through
older parsers). The app DB carries the batches as **v34**
(`property_schema.display` + `default_value` and the
rebuilt `class_property` without every retired column, `sequence`
included). The
block-bullet value button renders a select / multi_select / boolean value next
to the bullet (or before the content, per the SCHEMA's display position — the
same for every carrier, class-bound or not) as its option's MDI icon tinted
with its color token — unset reads as a dimmed hollow circle — and opens the
bottom-sheet picker to author `property.set` / `property.unset` through the
sync service; it is the first lockstep-batch surface this app writes (the rest
parse and replay). Per the three-client lockstep law, peers released before
this batch reject the schema-side `display` envelope outright — do not flip display
settings or run the task-status restyle against a workspace older clients sync
with. Releases use plain `vX.Y.Z` tags; the pubspec version tracks the same
X.Y.Z (build number `X·1000000 + Y·10000 + Z·100`).

## Advanced search & node picker

The Search tab supports plain text search and advanced filters via a slide-up bottom sheet. Filters include node type, task state, date range, and sort order. The Flutter client calls the structured endpoint `POST /nodes/search`, which returns the same `SearchResponse` shape as the plain GET search.

The same UI powers `NodePicker`, a reusable bottom sheet for selecting a node anywhere in the app.

## Development

Run in debug mode:

```bash
flutter run
```

Lint and analyze:

```bash
flutter analyze
```
