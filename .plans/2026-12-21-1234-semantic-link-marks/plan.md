# Semantic link marks + canonical rich-text codec

**Status:** APPROVED (2026-12-21) — Phase 1 in flight on branch `feat/semantic-link-marks` (worktree `.worktrees/semantic-link-marks`).
**Related proposals:** `../2026-12-01-1611-greenfield-portfolio/01-node-linking.md` (edge projection and mention lifecycle), `../2026-12-01-1611-greenfield-portfolio/04-block-editor.md` (per-block editor kernel and framework POC gate).

## Final decision record (owner, 2026-12-21)

1. **Link boundary — APPROVED:** typing at a link's trailing edge continues the link by default, with an explicit exit gesture (Right arrow at the trailing edge, an unlink command, or moving/clicking the caret outside the link). **Stored marks are local editor state, never persistent document state:** moving the caret outside the link clears the inherited link mark immediately.
2. **Implementation — APPROVED:** proceed directly to Phase 1; skip temporary fixes to the Markdown-span representation. **First-class RGA `mark` edits are a Phase 1 architectural requirement**, independently testable against concurrent insert, delete, and mark operations. Critical invariant: **formatting changes must never change character identity or duplicate character content.** If the legacy implementation shows a production data-loss vulnerability during the work, fix it independently rather than leaving it exposed during migration.
3. **Migration — APPROVED:** convert explicit `[label](href)` spans and existing `typed_link` tokens only. **Never retroactively linkify existing bare URLs during migration** — bare URLs are not necessarily intended as links, and migration must not change document semantics. Bare-URL autolinking remains only for newly authored or imported content per the render grammar.

## 1. Goal and context

Promote external URLs and typed-link verbs from string conventions and pseudo-atomic tokens into first-class parameterized marks on text runs, backed by a pure, shared rich-text subsystem in `packages/domain`. Keep `[label](href)` as the canonical plain-text/Markdown interchange encoding at every external boundary (imports, paste, CLI, exports, promotion/title flattening).

Why change:

- Formatting a `[label](href)` span across a token boundary today splits the Markdown syntax into separate `text` tokens, silently turning the link into literal text (`apps/web/src/editor/marks.ts`, `InlineTokens.tsx`).
- Edit mode displays raw `[label](https://…)` Markdown while read mode displays only the label; there is no external-link edit/unlink gesture (`Cmd+K` opens the typed-verb popover).
- `typed_link` is documented as a word mark but stored as an atomic token; typing inside it flattens the verb away (`edit-apply.ts` ambiguous-span fallback).
- GTK and Flutter omit the spec's bare-URL autolink pass, GTK drops marks on link runs, and DOCX/PDF print literal `[label](href)` instead of real hyperlinks.
- In the current RGA (`packages/domain/src/text-crdt.ts`), toggling a mark tombstones and re-inserts every covered character. Two concurrent mark edits over overlapping ranges duplicate characters.

## 2. Goals and non-goals

### Goals

- Semantic external-link marks and true typed-verb marks on text runs.
- Deterministic, cross-client mark inheritance and boundary semantics.
- Character-level RGA mark updates that commute with concurrent typing, mark edits, and structural splices without character duplication.
- A pure rich-text codec shared by web/CLI and ported in lockstep to GTK and Flutter, gated by protocol fixtures.
- Lossless Markdown/HTML import-export and real hyperlinks in Markdown, HTML, LaTeX, DOCX, and PDF.
- Idempotent, dry-run-first keyed migration of existing `[label](href)` spans.

### Non-goals

- Changing `mention` or `class_link` into marks (they stay atomic tokens whose labels resolve dynamically from graph identity).
- Adding `linkId` to external-link marks (deferred until an independently addressable annotation requirement exists; device-local visit analytics remain mention-only).
- Replacing the per-block editor with a multi-block document model, or swapping editor frameworks without the POC gate in `04-block-editor.md`.
- Synced or server-side link analytics.

## 3. Semantic content model

```ts
export type TextMark =
  | "bold"
  | "italic"
  | "strike"
  | "highlight"
  | "code"
  | { type: "link"; href: string }
  | {
      type: "verb";
      verb: TypedLinkVerb; // string | { propertySchemaId: string }
      metadata?: {
        locator?: string;
        candidateSpans?: string[]; // ordered nearest-first; record-don't-resolve
      };
    };

export interface TextToken {
  type: "text";
  text: string;
  marks?: TextMark[];
}
```

Rules:

- **Atomic graph tokens stay tokens:** `mention` (`targetNodeId`, `customLabel?`, `linkId?`, `isEmbedded?`) and `class_link` (`classId`, `displayText?`) remain indivisible RGA token atoms. Their visible labels re-resolve from the graph; external URL labels are user-authored prose and live in `text`.
- **One slot per parameterized family:** a text run carries at most one `link` mark and at most one `verb` mark. Two adjacent runs with equal `link` payloads coalesce into one rendered `<a>` (and one logical link range for editing), even though they are distinct character atoms.
- **Lifecycle:** deleting the last character carrying a mark deletes that mark instance. Splitting a run preserves the mark on both halves; unlinking clears only the `link` slot on the targeted characters.
- **`linkId` omitted:** identical URLs on two ranges remain independent editing ranges; mark-set or intern identifiers never become protocol identity.

## 4. Domain subsystem layout

Create a pure, DOM-free subsystem in `packages/domain/src/rich-text/` (re-exported from `@notees/domain`), mirrored by GTK `core/protocol/rich_text/` and Flutter `domain/models/content/rich_text/`:

- `ast.ts` — rich-text run/atom types, guards, and `normalizeAst` (canonical boolean-mark order, drop empty runs, merge adjacent runs with equal marks).
- `marks.ts` — parameterized mark equality, per-family get/set/remove, run splitting and merging.
- `links.ts` — `normalizeExternalHref`, Markdown link-span scanning, bare-URL scanning.
- `markdown-codec.ts` — Markdown ⇄ AST inline codec (`decodeInlineMarkdown`, `encodeInlineMarkdown`, `flattenAstToMarkdown`).
- `mark-operations.ts` — pure range operations (`applyMark`, `removeMark`, `updateLink`, `resolveInsertionMarks`).
- `normalize.ts` — canonical Markdown escaping/nesting and round-trip helpers.

Protocol fixtures under `packages/protocol/fixtures/` are the interoperability contract across TS, GTK, Flutter, and CLI; no client implements its own regex-only variant.

## 5. URL policy and codec laws

### Centralized href validation

```ts
export function normalizeExternalHref(
  input: string,
  mode: "parse" | "author",
): string | null;
```

- Trims outer whitespace; rejects empty strings, embedded whitespace, ASCII control characters (`U+0000`–`U+001F`, `U+007F`), and backslashes.
- Scheme allow-list (case-insensitive): `https:`, `http:`, `mailto:`. `http(s)` requires a non-empty host; `mailto:` requires a non-empty address with no whitespace/control characters.
- Rejects `javascript:`, `data:`, `file:`, `blob:`, protocol-relative `//…`, relative paths, and unsupported schemes.
- Never silently rewrites URL semantics (no forced https upgrade or host normalization in stored content).
- `mode: "parse"` (Markdown/HTML decode): unsafe or malformed spans stay literal text.
- `mode: "author"` (link popover, slash command): returns `null` so the UI shows a validation error and refuses to author an invalid mark.
- Renderers re-validate before setting `href` as a second boundary; `target="_blank"` anchors always carry `rel="noreferrer"`.

### Round-trip invariants (fixture-gated)

- `decodeInlineMarkdown(encodeInlineMarkdown(ast)) === normalizeAst(ast)`
- `encodeInlineMarkdown(decodeInlineMarkdown(md)) === canonicalizeMarkdown(md)`
- Adjacent runs with the same link payload serialize as one `[label](href)` span; formatting inside the label round-trips (`[the **API** docs](https://example.com)`).
- `stringifyContentAst` encodes link marks back to `[label](href)` so block→page/class promotion never drops the URL. Display-name flattening reduces links to their label text.

## 6. Deterministic mark inheritance and boundary semantics

All clients implement one shared `resolveInsertionMarks` rule set and verify it against the same fixtures:

| Operation | Resulting marks on inserted/replacement text |
| --- | --- |
| Insert strictly inside a link or verb (`start < pos < end`) | Inherit that mark |
| Insert strictly before or after a link/verb | Do not inherit |
| Collapsed caret at link start (`pos === start`) | Do not inherit `link` (typing a prefix before a link must not join it) |
| Collapsed caret at link end (`pos === end`) | Inherit `link` by default while the caret remains at the trailing edge; Right arrow at the trailing edge, the unlink command, or clicking/moving outside the link exits and clears the inherited mark. Stored marks are local editor state, never persisted. Plain-text and codec contexts never inherit at `end` |
| Delete part of a link label | Remaining characters keep their existing marks |
| Delete the entire label | Mark disappears with its last character |
| Replace a selection strictly inside one link with plain text | Preserve the enclosing link on the replacement |
| Replace a selection covering a whole link | Link dies with its characters; replacement inherits only surrounding non-link marks per splice rules |
| Paste plain text or external HTML | Pasted runs carry only marks parsed from the clipboard payload; pasted text never inherits an ambient link mark |

The WYSIWYG editor shows an active-link indicator at the trailing edge and offers a one-keystroke escape so trailing-edge inheritance is visible and reversible.

## 7. RGA CRDT mark semantics

### 7.1 Problem with mark-by-reinsert

`buildTextMergeEdits` today compares full atoms (`char` + `marks`). A formatting change over characters 0–20 tombstones those atoms and inserts 20 replacements. If a second client concurrently formats characters 10–30, both clients tombstone the overlap and insert their own copies, duplicating characters 10–20 on merge.

### 7.2 Additive `mark` edit in `object.text.merge`

Extend `textEditSchema` with a third edit arm (reusing the existing per-node Lamport clock, envelope HLC, quarantine, and subtree scope checks — no new op type):

```ts
{
  type: "mark";
  targets: TextElementId[]; // 1..100_000 existing RGA element ids
  ops: Array<
    | { key: "bold" | "italic" | "strike" | "highlight" | "code"; value: boolean }
    | { key: "link"; value: { href: string } | null }
    | { key: "verb"; value: VerbMarkPayload | null }
  >; // 1..16 operations applied to every target
}
```

### 7.3 State and deterministic conflict resolution

- Each `TextElement` keeps its immutable `id`, `origin`, `char`/`token`, and `deleted` tombstone, plus a per-key mark register:
  `marks[key] = { value: MarkValue | null, version: [hlcPhysical, hlcLogical, replicaId] }`.
- Applying a `mark` edit updates `marks[key]` on each live target iff `[envelope.hlc, envelope.id] > existing.version` (strict LWW per `(elementId, markKey)`).
  - Disjoint ranges never touch the same registers → commute with zero duplication.
  - Overlapping ranges resolve deterministically per character by `(hlc, replicaId)`.
  - Two concurrent URL edits on the same range resolve by HLC; an unlink (`value: null`) competes under the same rule.
  - Characters typed concurrently inside a range carry the marks resolved by the author's editor at insert time; they are new element ids with their own registers, so they never duplicate and resolve independently.
- **Out-of-order targets:** if a `mark` edit references an element id not yet present, the store records a pending mark update keyed by `elementKey` and applies it if that insert arrives later (same pattern as `origin_known = 0` tombstones). Hard delete purges pending registers with the node.
- **Structural `object.update` splices:** diff character/token identity separately from marks. Matching characters at the same anchor index whose marks changed emit a `mark` edit against `baseAnchors[i]` instead of delete+reinsert. Non-RGA-aware legacy updates fall back to the `baseAst` diff.
- **Projection interning (non-semantic):** `node_text_crdt` may store a per-node `mark_set_id` referencing a dictionary in `node_text_crdt_state` to avoid repeating long URLs per character. Intern ids never appear on the wire, in fixtures, or in logical dump comparisons; materialized `contentAst` and canonical `TextCrdtState` always expand full marks.
- **Mark canonicalization:** boolean marks serialize in `MARKS` declaration order; parameterized marks compare by canonical JSON payload, fixing the order-sensitive `sameMarks` check in `text-crdt.ts`.

## 8. Editor UX (web)

- Read and edit modes render the link label as a clean hyperlink; raw Markdown syntax never appears in the editable.
- One link gesture (toolbar button, right-click, and `Cmd/Ctrl+K` chooser) offers: **Link to URL**, **Link to Notees page** (authors a `mention` with `customLabel`), and **Typed verb**.
- Link hover/edit popover: Open (new tab), Copy URL, Edit label/URL (validated via `normalizeExternalHref`), Unlink (keeps label text), Remove.
- Paste handling: `<a href>` in clipboard HTML decodes to link marks; plain-text `[label](href)` decodes via the shared codec; unsafe hrefs stay literal text.

## 9. Export and import

- **Markdown / HTML / LaTeX:** encode from semantic marks; multi-file mention rewrites keep their existing `[name](<file>.md)` convention.
- **DOCX:** emit real Word `w:hyperlink` relationships with formatted label runs (replacing verbatim `[label](href)` text).
- **PDF (web):** emit `@react-pdf/renderer` `<Link src>` with styled label runs.
- **Import:** `markdownInlineToAst` decodes `[label](href)` and bare URLs into link marks while preserving existing mark behavior.

## 10. Phased rollout and gates

| Phase | Deliverable | Blocking gate |
| --- | --- | --- |
| 1 | Versioned AST schema + boundary/inheritance spec + `mark` edit wire spec (`SCHEMA.md`, `content-mark.ts`, `op-types.ts`) | Owner protocol review; strict-schema rejection tests for retired `typed_link` token and legacy string-only mark assumptions |
| 2 | `packages/domain/src/rich-text/` codec, `normalizeExternalHref`, mark operations + protocol fixtures (`rich-text-marks.json`, markdown round-trip vectors) | Round-trip property tests + fixture suite green |
| 3 | RGA `mark` edit + structural-splice mark diffing in TS store + CRDT concurrency fixtures (`object-text-mark-merge.json`) | Overlapping mark edits, concurrent typing + unlink, and structural splice permutations converge byte-identically with zero character duplication |
| 4 | GTK, Flutter, and CLI ports + seed/manifest parity check | Byte-identical fixtures green in all three clients; GTK link-run marks and bare-URL autolink parity verified |
| 5 | Web WYSIWYG link/verb editing, boundary policy, unified link gesture and popover, HTML paste `<a>` decode | Editor regression suite + real-browser matrix (Chromium, Firefox, WebKit) covering caret boundaries, IME, selection replacement, and paste |
| 6 | DOCX `w:hyperlink` + PDF `<Link>` serializers | Export fixtures verifying real hyperlinks and escaped labels |
| 7 | Keyed Path A migration `scripts/migrate-rich-text-marks.mts` | Dry-run default; idempotence test `migrate(migrate(ast)) === migrate(ast)`; migrated fixtures survive a full Markdown export→import cycle with zero semantic loss |

## 11. Migration details

- Runs through a keyed client session (E2EE-only law), dry-run by default, appending ordinary `object.update` envelopes with `textSplice`.
- Rewrites each valid `[label](href)` span into text runs carrying `{ type: "link", href }`; non-linkable spans stay literal.
- Converts stored `typed_link` tokens into `{ type: "verb", ... }` marks on the word's characters.
- Never rewrites bare URLs on existing nodes (migration changes representation only, never link semantics).
- Idempotent by construction: spans already carrying link marks contain no `[label](href)` syntax in plain prose unless the user literally typed escaped brackets, and re-encoding/re-decoding is a fixed point.

## 12. Verification

### Phase 1 required concurrency matrix (independently testable `mark` edit)

- Concurrent `mark` edits on **overlapping character ranges** (disjoint keys and same-key conflicting values) preserve every character's RGA identity and materialize the exact same sequence under every delivery permutation.
- Concurrent `mark` edit + `insert` inside/beside the marked range: zero duplicated or lost characters; inserted atoms resolve their own marks deterministically.
- Concurrent `mark` edit + `delete` (partial and full range): tombstoned characters stay deleted; surviving characters keep the LWW-resolved marks.
- `mark` edit arriving **before** its target atom's `insert`: queued as a pending mark update and applied deterministically once the insert arrives (and ignored if the atom was already tombstoned before the insert replayed).
- Structural `object.update { contentAst, textSplice }` carrying mark-only changes commutes with concurrent `insert`/`delete`/`mark` edits without re-minting character ids.

- Scoped per phase: rebuild changed package dists (`pnpm -r --workspace-concurrency=1 build`), then package typechecks and vitest suites (`packages/protocol`, `packages/domain`, `packages/store`, `packages/export`, `apps/web`).
- Full gate before landing any protocol/CRDT phase: `pnpm install && pnpm typecheck && pnpm test` (sequential suites on the host).
- Changelog + docs updates ride each shipped phase (`docs/features/links.md`, `docs/features/outliner.md`, `docs/developers/architecture.md`, `packages/protocol/SCHEMA.md` + `WIRE.md`).

## 13. Phase 1 implementation status (branch `feat/semantic-link-marks`)

Landed in the worktree:

- Additive `textMarkSchema` (`linkMarkSchema`, `verbMarkSchema`) on text tokens and RGA atoms (`packages/protocol/src/content-mark.ts`, `op-types.ts`); legacy `typed_link` token kept transitional until Phase 4 parity + Phase 7 migration.
- `markEditOpSchema` + `{ type: "mark", targets, ops }` arm on `textEditSchema` (`1..16` ops, strict).
- `packages/domain/src/rich-text/links.ts` (`normalizeExternalHref`) and `marks.ts` (`sameTextMark`, `sameMarks`, `normalizeTextMarks`), replacing order-sensitive mark comparison in `text-crdt.ts` and `text-crdt-store.ts`.
- `packages/store/src/text-crdt-store.ts` and `text-crdt.ts` fail loud on incoming `mark` edits until the mark-register projection lands (Phase 3).
- Wire + URL-policy + mark-equality unit tests (`protocol.test.ts`, `rich-text.test.ts`) and the normative `SCHEMA.md` contract.

Next (Phase 2 → Phase 3):

1. `rich-text/markdown-codec.ts` (`decodeInlineMarkdown`, `encodeInlineMarkdown`, `flattenAstToMarkdown`) + `mark-operations.ts` (`applyMark`, `removeMark`, `updateLink`, `resolveInsertionMarks`) + `rich-text-marks.json` fixtures.
2. Per-element mark registers (`version: [hlcPhysical, hlcLogical, replicaId]`) in `applyTextMerge` + pending-mark queue for out-of-order targets; SQL projection arm in `text-crdt-store.ts`; `buildTextMergeEdits` / `buildStoredTextMergeEdits` emit `mark` edits for mark-only changes; `object-text-mark-merge.json` permutation fixture.
