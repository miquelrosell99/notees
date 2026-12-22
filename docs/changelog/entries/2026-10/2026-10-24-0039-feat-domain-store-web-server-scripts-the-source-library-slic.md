- **feat(domain,store,web,server,scripts): the source library — slice 1, the
  Zotero-faithful source model ships** (reversed, dated, in SCHEMA.md's
  rewritten Citations section). One object-graph source family modeled on
  Zotero, seeds + derived projections + live-workspace convergence, no wire
  change (everything is ordinary config ops every port applies):
  - **The roster — 39 source type-classes, all `extends: [source]`.** Thirty
    NEW seeded classes at …-0001-000000000048–…000000000065 (hex suffixes,
    alphabetical by key — `audio_recording`…`video_recording`), plus three
    rekeys at their fixed UUIDs (`article`→`journal_article` …0026,
    `weblink`→`web_page` …0034, `movie`→`film` …0035) and the WITHDRAWAL of
    `paper` (…0025, never reused — Zotero has no "paper" type). The sources
    family grows 10 → 40 (base + 39 children); the feature-toggle flip list
    derives from it.
  - **Dual-track authorship** (the 2026-09-27 node-typed-only commitment
    reversed): `authors` (…0012) RETYPED object→text-multi — free strings in
    the BibTeX "Family, Given" convention, the citation/export source of
    truth; `linkedAuthors` REINSTATED at its own UUID …0006-…0001 (object,
    multi, targetClassFilter `agent`) — the independent people-graph track.
    The two never write each other; authorship reads fall back from `authors`
    to linkedAuthors-derived names at READ time — a NORMATIVE READ CONTRACT
    (no shipped caller implements the fallback yet; the consuming export
    rework is designed-not-built, below). `editors` (…0006-…0002) is
    the same text shape. `issn` completed the pool (its alphabetical slot
    renumbered the …0006- block to 85 seeds, hex …0001–…0055).
  - **The Zotero manifest** (`packages/domain/src/zotero-types.ts`):
    `ZOTERO_ITEM_TYPE_TO_CLASS` maps the 37 citable `zotero/zotero-schema`
    item types onto the roster; the 3 internal types carry no entry;
    `case`→`document` documents the fallback (the legal-case class is
    dropped).
  - **The pool + per-class bindings** (`SYSTEM_SOURCE_CLASS_BINDINGS`): one
    schema per Zotero field, all `bindTo: "source"`; each of the 39 classes
    narrows to its Zotero field list, derived MECHANICALLY from the schema
    snapshot (title/citationKey/the source-base family never repeated per
    class; fields with no pool property dropped — the full skipped list in
    the file). Judgment calls documented: `song`←audioRecording,
    `tv_series`←tvBroadcast, `conference`←conferencePaper∪presentation.
  - **Materialization** (`apps/server/src/seed.ts` + web
    `deploySystemClass`): every roster class, pool schema, binding row, and
    the archived-by-default flips land in fresh AND drifted workspaces — 18
    long-tail types seed `active = false` via `object.update` after the rows
    exist (`class.create` carries no active field). Two store applier fixes
    found in the same pass: `rebuildClassHierarchy` now builds the closure
    from EVERY class row (archived classes never lose queries/eligibility/
    export/backlinks — **archiving is visibility, never absence**), and
    `applyClassCreate`'s conflict arm preserves the archival bit (a
    re-issued create never revives an archived class).
  - **Live-workspace convergence** (Path A, both dry-run first, cataloged in
    `docs/developers/migrations.md`): `migrate-source-library-roster.mts`
    (paper→journal_article reclass, exact-title-gated renames, manifest
    materialization for drifted workspaces, archived flips — with a
    pre-ingest in-order testApplyEnvelopes gate so a poison envelope aborts
    with zero writes) and `migrate-authors-to-text.mts` (the wire-mandated
    order: the schema-type UPSERT flip RIDES FIRST via
    `propertySchema.create`, the "Family, Given" value rewrites + the
    linkedAuthors ref copies immediately after — values-first is impossible
    because one-shape-per-type validation rejects strings under an object
    schema; scratch-seeded broken-ref/user-rename corners pinned by server
    tests).
  - **Lockstep notes**: no wire change, no fixture gate. GTK/Flutter
    seed-manifest alignment (roster rekeys, pool, archived set) LANDED in
    this slice — committed on the client repos' mains (GTK `9a5bda7` +
    `eacf5c3`, Flutter `d3a755a` + `17b5863`; UUID parity + fixture
    sha256 verified); push/release to the client remotes is parked with
    owner authorization. The two store applier semantics
    (closure-never-filters, create-preserves-bit) are a client applier
    convergence item, also recorded.
  - **Designed-not-built (honest register)**: the resolver, sources settings
    UI, the web "Add source" flow, and the export rework over the new roster
    (the dual-track read-rule fallback + the .bib/CSL class tables + the web
    .bib format) are follow-up slices — not
    part of this ship.
  - **Verification**: domain/store/query/web/server suites green at every
    task boundary (roster/binding/table snapshots pinned verbatim,
    source-seed replay test, archived-class query tests, migration
    scratch round-trips incl. idempotent second runs); final root gate
    `pnpm typecheck && pnpm test` green. Docs same-pass: SCHEMA.md's
    Citations + Sources-as-containers sections rewritten final, this entry,
    feature-status.
