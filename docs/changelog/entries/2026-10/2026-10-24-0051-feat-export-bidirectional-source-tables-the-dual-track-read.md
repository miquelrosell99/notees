- **feat(export): bidirectional source tables + the dual-track read
  contract, and web .bib/CSL-JSON export (source-library slices 3–6
  tasks 1–2).** The export half of the source library. The pre-roster
  8-class mapping tables in `packages/export/src/csl.ts` had been
  mechanically renamed in slice 1 and the SCHEMA.md read rule had no shipped
  caller — these tasks implement the contract and ship it to the web.
  `SourceClassName` is now the full 39-class source roster (the 9 everyday
  classes + the 30 Zotero long-tail + the 3 judgment classes), and all three
  mappings are DERIVED at module scope instead of hand-written per direction:
  `SOURCE_CLASS_NAMES` builds from `ZOTERO_ITEM_TYPE_TO_CLASS` (+
  `conference`/`song`/`tv_series`, the documented no-exact-counterpart
  classes), and `CLASS_BIBLIOGRAPHY` — the one hand-written table, 39
  entries of BibTeX entry type + CSL type per class (Zotero-schema CSL
  types; Zotero/citeproc BibTeX conventions, keeping the established
  nonstandard `movie`/`series`; `misc` + the `document` fallback where
  BibTeX has no type) — feeds `BIB_TYPE_TO_CLASS_NAME` (first-wins +
  canonical picks: `inproceedings`→conference, `song`→song,
  `series`→tv_series; legacy aliases `incollection`/`conference`/`proceedings`/
  `mastersthesis`/`video`/`tv`), `CLASS_NAME_TO_CSL_TYPE`,
  `CSL_TYPE_TO_CLASS_NAME` (canonical picks: `article`→journal_article,
  `broadcast`→tv_series, `personal_communication`→letter,
  `paper-conference`→conference, `legal_case`→document) and
  `CSL_TYPE_TO_BIB_TYPE` (`broadcast`→series, `article`→article).
  `nodeToCsl` implements the dual-track read contract: `authors` text rows
  parse straight to CSL names ("Family, Given" comma form wins; stale
  post-flip `{nodeId}` elements read as empty); when NO authors row
  resolves, names derive from `linkedAuthors` targets via the caller's
  `resolveAgentName` (agent givenName/familyName, title fallback);
  `editors` rows project to CSL `editor` and the BibTeX `editor` field on
  serialize; the per-class pool fields (container-title/volume/issue/page/
  ISSN) read through `SYSTEM_SOURCE_CLASS_BINDINGS` — the binding list is
  the locality authority, PG15 schema-name convention stays the pre-pool
  fallback. `CslItem` gains `editor` + `ISSN`; `CslNodeSpec` gains additive
  optional `editors`. **Breaking**: `nodeToCsl`'s third/fourth positional
  params (caller-supplied author strings, `resolveName`) move into a
  `NodeToCslOptions` bag — in-repo caller latex.ts updated; the CLI adapts
  at its next vendor bump.
  **Web (task 2):** the export modal registers two bibliography cards —
  **BibTeX** and **CSL JSON** — alongside the existing formats. Both are
  node-set formats in the JSON-archive mold: ONE document over the whole
  selection (batch included — no per-root zip), the entry set the markdown
  single-file walk (each root plus, with "Include child pages", every
  child-page subtree; inline body blocks are content, not sources, and never
  become entries), deduped by node id across overlapping batch roots. Each
  node projects through the package's `nodeToCsl` (the task-1 read contract
  — the agent's citation name resolved web-side from givenName/familyName
  with the display-title fallback); `.bib` re-serializes through the
  package's own `cslToBib` bridge, CSL-JSON is the item array verbatim. No
  package API change — existing serializers only; delivery metadata
  (MIME/extension) is a web-registry table row like the JSON archive card.
  - **Tests**: `packages/export/test/csl.test.ts` pins the roster, the
    39-entry table, and all three derived mappings verbatim + the read
    contract (authors rows, linkedAuthors fallback + stale-element
    emptiness, editors, per-class pool bindings + the locality rule);
    `bibtex.test.ts` updated to the roster mappings; `latex.test.ts`
    exercises the linkedAuthors fallback through the serializer. Review
    focus #1: `apps/server/test/migrate-authors-to-text.test.ts` gains the
    regression — a pre-flip object `authors` value replaying late (older
    HLC) applies throw-free (a text schema accepts a `{nodeId}` shape) and
    LOSES the element LWW to the migrated text value.
  - **Verification**: root `pnpm -r build` + `pnpm test` green; export
    package 14 files / 263 tests. Docs same-pass: SCHEMA.md "Citations"
    (the read contract marked SHIPPED), `docs/feature-status.md`, the
    changelog; the csl.ts/latex.ts "designed-not-built" headers now say
    shipped.
