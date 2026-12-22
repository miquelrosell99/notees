- **feat(protocol,store,web): `trash.empty` — the Trash hub's Empty trash is
  a first-class bulk op, with GTK + Flutter lockstep.** A new additive op
  (envelope v3 unchanged, payload the strict empty object — any field is
  rejected outright) permanently deletes every soft-trashed subtree root,
  sharing the `object.delete {permanent: true}` subtree-purge body (extracted
  to `permanentlyDeleteSubtree` in the store appliers). The set is evaluated
  at APPLY time against the trash table, not authored as an id list: the
  envelope stays small at any trash size, and `object.restore` keeps plain
  log-order LWW — a restore landing before the empty survives it (no trash
  row at apply time), one landing after is LWW against the permanent
  tombstones. Roots are snapshotted in id order; a root consumed by an
  earlier iteration (its subtree contained another independently-trashed
  root) is skipped by the missing-row check, and a stale non-permanent trash
  row with no node row is swept rather than failing replay. Replay is
  idempotent. Web surface: the Trash hub header gains an **Empty trash**
  button (hidden when the trash is empty), confirmed through the danger
  ConfirmationModal, emitting one `trash.empty` via
  `client.emptyTrash()` on both the direct and worker clients; permanent
  deletes stay outside the undo journal by design. `trash.empty` joins the
  sync package's listing-affecting ops so remote empties invalidate
  conservatively. Spec: SCHEMA.md deletion/restore semantics; op catalog
  entry; canonical `trash-empty.json` fixture (gate list 26→27: two trashed
  pages, one with an independently-trashed child, a restore-before-empty
  page that must survive).
  **Verification:** `pnpm install && pnpm -r build && pnpm typecheck &&
  pnpm test` green — protocol 366, store 552 (both adapters, incl. the new
  fixture semantic + idempotency pins), sync 25, server 231 (incl. relay
  ingest accept/reject + catch-up round-trip for the payload-less op), web
  1645. **Lockstep:** `notees-gtk` and `notees-flutter` ports of the same
  fixture bytes + applier semantics land in the same window (their
  changelogs record the hashes).
