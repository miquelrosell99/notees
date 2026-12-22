- **feat(protocol,store,web): external_ref — the plugin external-id mapping
  store (owner requirement 2026-10-23, the google-calendar proposal's
  mapping substrate).** Importers and sync plugins (calendar providers,
  Readwise, read-it-later) get a durable external → internal id mapping —
  a Google event UID, a Readwise highlight id resolving to the notees node
  uuid — so re-runs update instead of duplicating. The home is the
  operation log (not a device table — derived DBs are wipe-rebuildable;
  not server prefs — mappings are per-workspace, plugin-owned). New
  additive op family, envelope v3: `external_ref.set {ref, nodeId}` /
  `external_ref.delete {ref}` — LWW by envelope (hlc, actor) on the
  `(workspace, ref)` key; `ref` is the caller-namespaced
  `<provider>:<kind>:<externalId>` (opaque to the protocol, ≤ 512 chars,
  empty/oversize fail loud); a re-set moves the mapping; a node may carry
  many refs, one node per ref, no reverse payload. The delete keeps a
  per-key **tombstone** in the derived state (the `property_value_tombstone`
  precedent), including deletes of unmapped refs — it is what kills a
  stale concurrent set delivered after the winning delete on every
  replica, so wipe → replay converges under any delivery order. No
  referential integrity (the `property_value` precedent): a mapping may
  name a not-yet-synced node; a node's hard delete (the `subtreeIds`
  pattern in the `object.delete`/`trash.empty` appliers) purges its live
  rows — soft-trash keeps them. Derived schema v30 (purely additive, the
  `workspace_feature` precedent): `external_ref` + `external_ref_tombstone`,
  PK `(workspace_id, ref)`, envelope causality columns, node_id index.
  Client surface: `resolveExternalRef` / `externalRefsOf` reads,
  `setExternalRef` / `removeExternalRef` writes (worker RPC + read-cache
  classes: `externalRefsOf` node-scoped via the applier's ChangeSummary,
  `resolveExternalRef` content-global — its key never appears in an
  affected set, the `resolveAlias` precedent); the session undo journal
  inverts both writes through the normal write path. Canonical fixture
  `external-ref.json` (fixture gate 39→40) pins set/move/delete, the
  racing-set winner, the tombstone's stale-set drop after reorder, and
  the hard-delete purge.
  - **LOCKSTEP SHIPPED**: GTK `23bcc28` + Flutter `fdf14fd` vendored the fixture
    byte-identical (sha256-matched on all three) and converged their appliers
    (912 + 695 tests green); the store's fixture test now replays the real
    fixture JSON forward and reversed.
  - **Verification**: `pnpm typecheck` clean; protocol gate (fixture set
    39→40, strict-schema reject tails, the fixture's LWW races), store
    suites on both adapters (LWW convergence under both delivery orders,
    tombstone revival, hard/soft delete, malformed-payload rejects,
    fixture forward/reverse convergence + idempotent replay), web client
    suites (two-client convergence over MemoryRelay, undo inversions,
    worker RPC passthrough incl. multiRead) — full gate below.
