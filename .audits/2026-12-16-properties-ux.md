# Properties UI/UX audit — 2026-12-16

## Scope and method

Web properties panel, property creation, supported value editors, and the local
write/read-replica update path. Static register review plus real Chromium
against the dev stack at 1440×900, using scratch pages/schemas in the disposable
test workspace. Comparison references: Notion, Capacities, and Anytype official
documentation (links in the implementation plan). Mobile and post-fix passes are
recorded below when completed.

## Headline

Two blocking defects were reproduced: local writes can remain invisible until
reload, and text-property creation hits that failure on its primary path. The
editor register also has concrete discovery, validation, keyboard, and touch
gaps. The underlying property models are strong; the repair keeps them.

## Findings

- **W1 — Replica-routed reads can stay stale after any local write.**
  `apps/web/src/core/worker-client.ts:575-599` applies only ack-provided values
  and emits no invalidation, while `apps/web/src/worker/worker-core.ts:772-778`
  folds the normal change notification into that ack. A replica-served key is
  absent from the writer's refreshed set. Browser evidence: a text schema and
  assignment appeared only after reload.
  Fix shape: invalidate impacted keys on the ack, suppress keys already
  refreshed, and drain through the active read route before notifying when
  needed.

- **W2 — Saved page/block title edits require reload in affected surfaces.**
  Browser evidence: after rename + Enter, the header and visible title matches
  stayed on the old string; after reload, the Pages hub showed the new string.
  `apps/web/src/core/workspace-client/read-revisions.ts:252-258` stamps title-
  bearing listings only with structural revisions.
  Fix shape: repair W1 and include the content family in title-bearing listing
  stamps and invalidation.

- **W3 — Text-carrier creation has an auto-unset race and an unclear entry
  label.** `apps/web/src/features/metadata/TextPropertyRow.tsx:552-572` records
  the fresh carrier only after awaited create/set writes; cleanup runs on store
  notifications. `apps/web/src/ui/GhostRow.tsx:74-84` calls every text-property
  entry “Add block”.
  Fix shape: allocate and protect the id before the first await; name the
  property-level action while retaining rich block semantics.

- **W4 — Scalar editing is generic and has no honest validation feedback.**
  `apps/web/src/features/metadata/ScalarPropertyValue.tsx:80-120` uses one
  uncontrolled text input and JSON coercion, with fire-and-forget writes. Number
  formatting already exists in `features/collection/propertyDisplay.ts:94-125`
  but is not used by the editor.
  Fix shape: controlled type-specific drafts, validation, busy/error states,
  and formatted committed numbers.

- **W5 — Selection and add-property flows lack expected creation/keyboard
  mechanics.** `features/pickers/SelectionPropertyControl.tsx` has no search or
  inline option creation and optionless schemas fall back to the generic scalar
  input (`propertyGroups.ts:49-68`). `AddPropertyRow.tsx:103-179` implements an
  ad-hoc popup without the shared dismissal seam or arrow-key navigation.
  Fix shape: searchable keyboard pickers, inline option creation, always-grouped
  select types, shared dismissal, and responsive containment.

- **N1 — Type and value states are harder to scan than necessary.** Checkbox
  rows expose no visible state text, date/object placeholders are both
  “Select”, and the create-type grid lacks type icons. The create grid also
  offers the explicitly undefined `image` shape (`PropertyCreateModal.tsx:51-63`)
  although Asset already supports image upload and thumbnails.
  Fix shape: specific labels/placeholders/icons and supported creation choices.

- **N2 — Hover-only value actions need touch equivalents.** Asset item actions
  in `MetadataSection.css:947-959` and the select-cell chrome at `:628-657`
  depend on hover/focus discovery. Fix shape: persistent compact/touch actions,
  visible focus, and adaptive rows.

## Verified good

- Text values are genuine rich block carriers with single/multi Enter semantics,
  not plain strings flattened into a generic input.
- Datetime already has natural-language input, precision, all-day/time, ranges,
  and remove behavior.
- Object properties support targeted classes, single/multi links, and create.
- Asset properties support upload, link, drop, thumbnails, download, and removal.
- Property scope, defaults, assignment, history, conversion, broken references,
  citation helpers, and recurrence already have dedicated model/UI contracts.

## Retracted

- The create dialog screenshot that initially looked transparent was captured
  during its entry animation; it is not filed as a defect.
- The rename and assignment failures are persistence failures: **retracted**.
  Reload proved both writes had reached the graph; the defect is live rendering.

## Fix verification — completed 2026-12-17

All supported editors were exercised in Chromium against a disposable E2EE
workspace: text, number, checkbox, datetime, email, select, multi-select, object,
and asset. The run covered schema/assignment creation, value writes, inline
option creation, validation failure/recovery, an actual PNG upload, and a page
rename without reload. Every flow passed. The desktop populated capture is
`/tmp/notees-properties-all--1440-populated.png`; compact captures are
`/tmp/notees-properties-compact--768-populated.png` and
`/tmp/notees-properties-compact--390-populated.png`; the Add property compact
capture is `/tmp/notees-properties-compact--390-add-property.png`; the light
capture is `/tmp/notees-properties-compact--1440-light.png`.

At 200% root text the initial capture exposed a real compact-cascade defect:
the desktop flex shorthand and doubled horizontal insets collapsed the panel to
one-character wrapping. The compact stacking and padding rules were corrected
and re-captured; the panel now measures 340 px with a 306 px content area and a
readable 135 px section title at 390 px/200%. Evidence:
`/tmp/notees-properties-compact--390-text-200-element.png`.

The 200% capture also has offscreen page chrome in the crop; the audit verdict
is based on the measured property panel and visible controls, not a claim that
every app surface was swept at 200%. No unnamed interactive controls were found
by the probe's DOM name scan. The small-count metric measures glyph boxes, not
complete hit areas; hover-only actions were made visible and keyboard/touch
flows exercised, but this audit does not claim every custom row control meets a
48px target floor.

Regression coverage added for replica-served write acknowledgements, title-bearing
listing revisions, text-carrier handoff, numeric limits/formatting, email
validation/links, optionless inline option creation, consecutive multi-pick state,
keyboard Add property, and picker dismissal semantics. The CSS token gate is
CLEAN. The full sequential TypeScript pre-landing gate passed: protocol 1067,
domain 360, export 334, store 1213, query 538, sync 85, server 382, web 3975
(342 files), and CLI 361 tests. Full workspace typecheck and the web build also
passed.

## Scope not covered

No GTK/Flutter UI changes (wire/model behavior was untouched), no formulas,
rollups, person-specific schema type, or new image value shape. Asset remains the
working image/file editor. The screenshot set covers the changed property
surfaces, not an all-app UI audit.
