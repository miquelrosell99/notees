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

## Snapshot uploads (engine path shipped)

The engine publishes the local derived image at the end of every pull (the
TS `maybeUploadSnapshot` port): buffered, VACUUMed past the compact
threshold, sealed and declared `sealed=1` (multipart part+commit
above the 48 MiB comfort threshold, single PUT below — the e7c9c69
transport — every upload seals; E2EE is the only mode). Watermarks gate re-uploads
(server coverage + per-session upload seq); a quarantined projection never
uploads (reported once); the never-heals 413/over-limit is reported once
per session; no upload failure ever fails the round. `LocalStore` gained
`snapshot_image` (the complete semantic projection: canonical singular `node`
plus child order, class/property state, and the other derived tables; relay
bookkeeping never rides the wire), `compact` (VACUUM), and
`quarantined_outbox_count`. Auxiliary tables have no workspace id, so
multi-workspace stores refuse checkpoint export/restore and use log replay
instead of risking another workspace's state. Restore preserves the pending
outbox and reconstructs legacy child order when an old node-only image lacks
it. `class_property.pinned` and the `property.assign` / `property.unassign` /
`property.empty` family are in lockstep with the canonical fixtures, including
assigned/bound-empty effective rows and pinned presentation tiers.

Nothing recorded here today.

