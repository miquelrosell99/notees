# Lockstep debt — E2EE custody

The tracker for deliberately deferred E2EE work in this client. Each entry
names what ships today, what's missing, and the reference design to port.

## Locked-state UI (shipped — residual polish only)

The fail-loud ruling and its UI are GTK-ported (2026-11-05):

- **Refusal**: a workspace with a key row server-side and no usable master
  key sets `SyncEngine.encrypted_locked`; push/pull/snapshot-restore refuse
  with a warning until `set_crypto` installs a key.
- **In-session unlock re-prompt**: the banner's Sign in opens
  `UnlockWorkspaceDialog` (`ui/unlock_dialog.py`) — the web's W2 modal. It
  re-authenticates through `POST /api/auth/unlock` (session-less: `{kdf}`
  only, no session minted; the login lockout applies — 429 surfaces the
  server's retry), derives the master key on the worker thread, and re-opens
  the workspace without a sign-out. Wrong password shows the form error
  (401 / verifier mismatch); success adopts the key, refreshes the badges,
  and re-selects the workspace.
- **Selector lock badges**: keyed workspaces show a lock emblem in the
  sidebar dropdown while no master key is available (web parity via the
  `encrypted` flag on `GET /api/workspaces`) — `Gtk.SignalListItemFactory`
  rows with the `system-lock-screen-symbolic` emblem.
- **Keyless refusals (by design, logged)** — RETIRED the silent-keyless
  survivors with the E2EE-only removal: the undetectable cases (operator/
  API-key configs the server 403s off `/key`, offline starts), genuinely
  unkeyed workspaces (a pre-E2EE legacy row — the migrate-e2ee script is the
  named remediation), and every no-usable-key arm now REFUSE content sync
  (the locked banner) instead of proceeding plaintext; each refusal logs
  loudly.

Residual (not reference debt, GTK-accepted divergence): editing a locked
workspace stays possible locally — the sync round is refused and the writes
wait in the outbox until unlock.

## Date-chain journal-role normalization (TS 2026-12-18 — NOT yet ported)

The TS reference closed the last gap in the date-chain embedding lock
(SCHEMA.md "Datetime", the embedding-lock bullet): the `isEmbedded` bit is
platform-fixed on a date node **at birth as on update**, and the derived
projection now enforces the invariant structurally instead of only refusing
writes.

- **Birth normalization (`object.create` applier):** a date-chain id is born
  `is_embedded = 0` regardless of the payload or the parented default — a
  flag-omitting writer can no longer nest the journal page as an inline
  block. Pre-guard writers did exactly that (live case: a month node
  `…00aa-202701000000` persisted with the embedded bit, which then blocked
  every deeper level's standalone create via the parent-chrome check, and
  which no log op could heal — the update lock refuses the bit and the
  delete lock refuses the row).
- **Projection repair (TS store schema v42 migration):**
  `UPDATE node SET is_embedded = 0 WHERE is_embedded != 0 AND (id LIKE
  '00000000-0000-0000-00aa-%' OR …00bb-% OR …00dd-%)` — pure derived-state
  repair over the reserved date namespace; no HLC/actor stamps move.

Port both: the create applier's effective-bit computation (date id →
standalone before the link-class/content-flatten/chrome-check chain), and
the equivalent row normalization under this client's next schema version
(currently v33). TS pins: `store.test.ts` "date-chain nodes are BORN
standalone" + "store v42 normalizes legacy embedded date-chain rows".
Flutter needs the same pair. The canonical fixture bytes are unchanged
(the new expectations ride hand-built TS tests until the ports land; the
fixture corpus' global-replay projections shift for date nodes created
with the flag absent — `property-date-qualifier.json` and
`property-datetime.json` — which is the recorded divergence this debt
tracks).

## Snapshot uploads (engine path shipped)

The engine publishes the local derived image at the end of every pull (the
TS `maybeUploadSnapshot` port): buffered, VACUUMed past the compact
threshold, sealed and declared `sealed=1` (multipart part+commit
above the 48 MiB comfort threshold, single PUT below — the e7c9c69
transport — every upload seals; E2EE is the only mode). Watermarks gate re-uploads
(server coverage + per-session upload seq); a quarantined projection never
uploads (reported once); the never-heals 413/over-limit is reported once
per session; no upload failure ever fails the round. `LocalStore` gained
`snapshot_image` (one `node` table, canonical columns, workspace-filtered —
relay bookkeeping never rides the wire), `compact` (VACUUM), and
`quarantined_outbox_count`.

Nothing recorded here today. Remaining lockstep arms: Flutter for the whole
custody surface.

### Content-verification upload gate (TS 2026-11-24 — NOT yet ported)

The TS engine gained a `verifiedSeq` invariant: a snapshot is a promise
that its image reflects every envelope ≤ its watermark, so an upload now
requires the store's content to be verified by LOCAL apply — the seq
catch-up and realtime frames advance it contiguously; a snapshot restore
and an epoch wipe reset it to 0 (a restored image is upstream trust; its
bytes may lag the watermark they claim). A restored device stays
upload-gated until it replays the log itself. Without the gate, a
restored-but-stale client re-uploads its lagging image under a fresh id and
re-poisons every fresh restore (the 2026-11-24 live poisoned-checkpoint
incident: one stale upload cycled through clients, each restore+re-upload
cloning the poison). Companion change: the server's `bumpRestoreEpoch` now
DELETES the workspace's snapshot rows+files — a bump alone used to leave
the stale image being served, re-restored right after every client wipe, so
the documented repair (bump + restart) could never fix a poisoned
checkpoint. Port both to this engine; Flutter needs the same pair.

### Server-side snapshot mint — RETIRED; client verified-rebuild self-heal — NOT yet ported

The TS server's `ensureSnapshotAfterReplay` self-heal AND the whole server
derived store (`WorkspaceManager`, `derived/<workspaceId>.db`) were DELETED
with the E2EE-only cutover: a zero-knowledge server never mints snapshots.
`saveSnapshot` always writes `sealed = 1`, and `/compact`, `/clone`, and
`mode=import` are retired (404 / 422). Clients refuse `sealed: false`
snapshot meta loud rather than skipping into a replay.

The TS **client** engine (`@notees/sync`) separately ships a client-side
verified rebuild (`snapshotSelfHealBehindOps`, default 10,000, plus the
manual `rebuildFromServer()`): when an upload-gated restored device faces a
critically stale relay checkpoint on a COMPLETE log, it parks unsent ops,
wipes the local store, replays from seq 0 (`ignoreSnapshot: true`), and
uploads a fresh sealed checkpoint. Neither that heal nor `rebuildFromServer`
is ported to GTK yet. When porting either, the relay's `GET /snapshot` meta
now carries optional `oldestSeq` and `prunedEnvelopeCount` (accepted by GTK's
`SnapshotMeta`/`RelayStats`): gate the wipe on `isServerLogComplete(meta)`
(`prunedEnvelopeCount === 0`, falling back to `oldestSeq <= 1`, else `true`)
so a pruned relay log NEVER wipes a valid restored sealed snapshot — skip
with a non-destructive diagnostic and keep snapshot + tail replay, and clear
any persisted `rebuildPending` flag on a pruned log. Flutter needs the same
gate (`LatestSnapshotResponse.isServerLogComplete`).

A companion guard landed across TS, GTK, and Flutter: `GET /snapshot` carries
optional `latestSeq`, and when `latestSeq < cursorSeq` with an unchanged
`restoreEpoch` the client fails loud rather than silently pulling zero rows
against a rewound log (`RelayStorage` also refuses to boot when a checkpoint
watermark exceeds the global envelope seq). GTK and Flutter accept `latestSeq`
in their snapshot-meta models and enforce the rewind refusal; neither has the
TS `verifiedSeq` gate yet, so the epoch-resync verified-upload refinement in
TS (`verifiedSeq = cursorSeq` after a clean wiped replay) rides their port of
the upload gate above.

