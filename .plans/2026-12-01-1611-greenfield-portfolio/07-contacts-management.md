# 7. Contacts management

[Portfolio](plan.md) · **Status:** SHIPPED · **Priority:** first

**Reconciliation 2026-12-23:** All four slices shipped: the web `/contacts`
hub, the Flutter Contacts hub, dry-run vCard import, and vCard 4.0 export
tested against an independent parser.

## Goal and current-state evidence

Make people and organizations manageable as ordinary graph nodes, add a focused
contacts surface, and provide repeatable vCard import/export without a parallel
contacts database.

Port corpus: the `agent`/`person`/`organization` seeds, name and birthday
properties, `external_ref`, existing list/view machinery, and
`packages/export`. The contact-channel roster and hub remain proposed until
slice approval; the seeded `email` source class is not a contact channel.

## Model decisions

- Contacts are ordinary `agent`-family nodes written with existing object,
  class, and property ops. Backlinks supply meetings, authored sources, and
  other relationships.
- Proposed channel roster: multi text `email`, `phone`, `address`, single text
  `website` on `agent`; `jobTitle` and multi object `worksAt` on `person`, with
  `worksAt` filtered to organizations. Email/phone are pinned and previewed;
  other fields are not.
- Work/personal qualifiers use qualified values on email/phone. vCard `TYPE`
  values map to a documented qualifier vocabulary; unknown/custom qualifiers
  survive import/export metadata where the model supports them and otherwise
  produce an explicit loss report.
- Quick-add creates either a person or an organization. A person requires only
  the display title; given/family name fields are optional structured metadata,
  never a mandatory culturally specific split. Organization quick-add is a
  first-class path.
- The recommended dedicated hub earns its place through quick-add, channel-at-
  a-glance editing, and search. A generic collection remains the fallback if
  the owner does not approve the hub.

## vCard identity and conflict contract

- Accept vCard 3.x and 4.0 input; export 4.0. Node identity remains UUIDv7.
  `external_ref` maps `(workspace, source, externalKey)` to that UUIDv7.
- `externalKey` is the vCard UID when present. For UID-less cards, the importer
  computes a documented stable fingerprint from normalized `FN`, `N`, `ORG`,
  email, and phone fields. If that fingerprint changes, import creates a new
  candidate and reports a possible duplicate rather than silently merging.
- Re-import is idempotent by `external_ref`. Default reconciliation is
  Notees-wins/fills-empty; vCard `REV` never authorizes silent overwrite.
  Source-wins replacement requires an explicit per-import option and preview.
- Vanished cards never delete nodes. Multiple sources feeding one contact are
  not auto-merged; duplicate review is explicit.
- Export documents mappings and losses for `FN`, `N`, `ORG`, `TITLE`, `EMAIL`,
  `TEL`, `ADR`, `URL`, `UID`, `REV`, qualifiers, and unsupported extensions.
  Photos/assets are out of v1 unless an asset mapping slice is approved.

## Non-goals

- No contacts table/API, reverse `worksAt` storage, CardDAV connection runtime,
  automatic person merging, or source-class reuse for contact channels.

## Slices and acceptance gates

### 1. Property roster and seed convergence

Spec first in `SCHEMA.md`; additive seed specs/bindings and a dry-run Path A
migration. GTK/Flutter manifests and CLI seed consumers are checked in the same
Law-10 slice. A person and an organization can be managed through existing
property UI before the hub exists.

### 2. Contacts hub

- `/contacts` owns URL and title, searches agents, and quick-adds both people
  and organizations without splitting names.
- Rows show email/phone previews, edit channels and qualifiers, and handle
  empty, read-only, failed-write, offline, and long-name states.
- Keyboard, screen-reader, mobile, and reduced-motion behavior passes real UI
  probes; kit components and token-only CSS are mandatory.

### 3. vCard import

Golden fixtures cover 3.x/4.0, UID and UID-less cards, repeated import, changed
fingerprints, escaped text, multi-values, qualifiers, `REV`, malformed cards,
and vanished entries. A dry-run preview lists creates, fills, conflicts,
duplicates, and losses before any op batch. Two identical imports produce no
new semantic ops on the second run.

### 4. vCard export

Exported fixtures parse with an independent vCard parser and preserve the
supported mapping through export → import. Unsupported data is reported, never
silently dropped. Large exports stream or use a documented bounded batch.

## Verification and rollback

Run domain seeds, migration dry-run/apply, web contacts, import/export golden,
and independent-parser tests plus the full gate. Seed and import migrations are
additive and reversible without deleting contacts; live data operations are
reported to the owner, not the changelog. Add/update contacts docs, feature
status, normative seed notes, and app changelog per shipped slice.
