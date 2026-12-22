- **feat(protocol,store): date-chain delete lock — `object.delete` on a
  journal day/month/year node fails loud, the permanent-address model's
  fourth lock.** A date node realizes on first write and never leaves the
  graph: `applyObjectDelete` throws `MoveGuardError` for BOTH arms (soft —
  the trash row never lands — and `permanent: true` — the purge throws
  before any deletion), placed above the class delete routing (the guard
  matches node ids; the locked-system-class arm for the date CLASSES is
  untouched). Canonical fixture `object-delete-date-chain.json`
  (chain prefix applies, both deletes throw, nodes stay live), in
  REPLAY_EXCLUDED_FIXTURES and pinned by a deliberate-apply store test.
  Web UI mirrors the "no UI for impossible states" law: the node context
  menu offers neither Delete nor Archive on a date node. SCHEMA.md
  "Datetime" carries the normative bullet; pre-lock trashed date nodes
  stay restorable (`object.restore`). The undo journal stops inverting a
  date-chain create as a delete (the inverse is now illegal — an ensured
  day node persists; undo removes the gesture, never the scaffolding).
  Verified: store suite (544) + corpus replay + dates suite green; web
  client-level lock test. **Lockstep complete: GTK (1099 green, pushed)
  + Flutter (815 green, pushed) converge on the same fixture
  (sha256-matched).**
