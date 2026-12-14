# Lockstep debt register

Known divergences from the Notees monorepo (the TS reference is the source
of truth; this app adapts to it — never the other way around). Entries are
removed when the corresponding lockstep slice ships. Newest first.

## 2026-11-03 — GTK asset-UI boundary follow-up (GTK repo owns its side)

Flutter ships the full asset channel against the zero-knowledge CAS routes:
`AssetRepository` posts sealed bytes to `POST /api/assets` (always declaring
`encrypted`/`mimeType`/`iv`; attach is a separate client-authored
`asset.attach` via `SyncV2Service.attachUploadedAsset`) and downloads via
`GET /api/assets/:id` with the `x-notees-asset-iv` header → /info IV
resolution, opening sealed bytes through the custody cache's active workspace
key. The GTK port has the matching transport
(`NoteesClient.post_asset`/`get_asset`/`get_asset_info`) and the
`seal_asset_if_keyed`/`open_asset_if_sealed` helpers, but no UI caller wires
them into GTK's asset upload/download surfaces yet — that boundary slice is
GTK's own follow-up; this app tracks it here so the cross-client contract
stays visible.

## 2026-11-05 — locked-skip cursor rewind (TS `firstSkippedSeq`) — RETIRED, never ported

The fail-loud ruling and the in-session unlock re-prompt both ship (see the
2026-11-05 changelog entries): a keyed workspace refuses to open keyless,
and the workspace manager's refusal banner offers the W2 unlock dialog —
`POST /auth/unlock` (no session minted; the login rate limits/lockout)
re-derives the master key into custody and re-opens the refused workspace
in place. The register item this entry once tracked — the TS engine's
locked-skip cursor rewind (`firstSkippedSeq`, persisted in `app_meta`,
self-heal on unlock) — retired UNPORTED with the E2EE-only removal: the
entire locked-skip machinery (`skipEncryptedWithoutKey`, `lockedSkipTotal`/
`firstSkippedSeq`, `applyRewindIfNeeded`) was deleted from the reference,
and this client's copy died in the same sweep. There is nothing left to
port; a locked workspace never syncs, so no frame is ever skipped.
## 2026-11-03 — Mention token model drifts from the TS reference

The monorepo's content grammar retired the mention token's captured-text
keys (`text`, `displayText`) in favor of the optional `customLabel` — the
link's visible text is computed at render time (`customLabel ??` the
target's current display name), so renames re-resolve and no stored text
can drift (`content-mark.ts` `mentionTokenSchema`, fixture
`mention-custom-label.json`). The Flutter `MentionToken` /
`AstBuilder.nodeLink` / the editor surfaces still model `text` /
`displayText`.

The 2026-11-03 E2EE fixture lockstep slice verified this drift does NOT
break the gate: contentAst tokens are not strictly validated at the payload
or applier boundary, so the new fixtures replay verbatim and the corpus
converges. The divergence is read-side: display-name / excerpt derivation
for custom-labeled mentions differs from the TS reference until the
content-grammar lockstep slice ports `customLabel` (and rejects the retired
keys) across `lib/domain/models/content/content_token.dart`,
`lib/core/utils/ast_builder.dart`, `lib/core/utils/ast_stringifier.dart`,
and the editor render surfaces.

> **2026-12-07 update (the audit's live pull):** the strict read-time
> rejection DID break production — the immutable log carries pre-cutover
> mentions, and one `text` key in a catch-up page aborted the whole pull
> (`FormatException: mention: unknown key text`). Fixed: `fromJson` now
> tolerates the retired keys on read (reads nothing from them; `toJson`
> never re-emits). The render-side `customLabel` port above remains the
> open divergence.
