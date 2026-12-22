- **feat(server,operations): apply-through-server migrations, the
  self-heal sweep, and an API-level migration verify.** The 2026-11-02 pmid
  migration post-check burned hours on false "not converged" readings —
  every layer had actually converged — because the only verification
  available was raw sqlite probes of `derived/*.db`, which lie (a live
  store may be served from a snapshot-restore temp file with a stub at the
  derived path; WAL makes side reads racy; a mistyped UUID returns
  honest-looking nulls). Three fixes ship together. **(1) Admin surface**
  (`apps/server/src/routes-admin.ts`, OPERATOR KEY ONLY): `POST
  /api/admin/append` applies pre-built migration batches through the ONE
  write path (relay ingest + derived apply) — whole-batch protocol
  validation before anything is ingested, idempotent on envelope id, the
  server's stores converge before the response; `GET /api/admin/convergence`
  reports the handle watermark, pending skips, and whether specific
  envelope ids are applied. **(2a) The hydrate wedge fix**
  (`apps/server/src/workspace-store.ts`): hydration restored a snapshot
  ONLY when it covered the whole log — a snapshot one envelope behind the
  head (the normal live case) triggered a full from-zero replay that
  blocked the event loop for 20+ minutes on a 308k-envelope workspace
  (API dead, healthchecks failing). An empty store now restores the latest
  snapshot unconditionally and replays only the tail from `up_to_seq` —
  hasApplied already made the overlap harmless; seconds instead of
  minutes. **(2b) The self-heal sweep**
  (`apps/server/src/workspace-store.ts`): `WorkspaceManager` now tracks a
  per-handle `lastSeq` watermark and pages the log from it on a 20 s
  interval (plus `sweepNow` for manual/tests) — a direct external append
  (the legacy Path A script idiom writing relay.db under a running server)
  converges open derived handles between boots, restart-free. **(3) The
  migration tooling**: `scripts/migrate-pmid-property.mts` gains the
  `--apply --server <url>` template (operator key from `api_key.txt`;
  `appendViaServer` — future migrations copy the shape), and the new
  `scripts/verify-migration.mts --device <DEVICE> [--all]` is the honest
  post-migration check through the server's own read path. Docs:
  migrations.md's tail, the operations skill. **Verification:** server 361
  passed (incl. the new `apps/server/test/admin.test.ts` — operator auth,
  batch validation, idempotency, derived-converged-before-response, and the
  external-append sweep test); migration e2e green; full gate + smoke.
