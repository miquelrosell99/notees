- **fix(store,sync): poison-history quarantine covers missing-node ops, and a
  quarantined store can no longer upload snapshots — the broken-op incident
  closes.** A merge batch in the live log (server-planned duplicate merge,
  `class.unassign` + `object.delete` over two trashed nodes) failed on every
  client that booted from one poisoned snapshot with
  `class.unassign: node … does not exist`: `applyMany`'s remote path
  quarantined only `MoveGuardError`, so the `NotFoundError` rolled back its
  whole batch, stuck the cursor, and `status=error` repeated on every
  catch-up retry. `applyMany`'s remote option is renamed
  `quarantinePoisonOps` (from `quarantineMoveGuards`) and now quarantines
  both poison classes — move-guard violations AND ops whose target node the
  applying store never received — recorded, surfaced, cursor advancing;
  local authoring stays fail-loud and data-quality failures
  (`PropertyValueShapeError`) still throw. `SyncEngine.maybeUploadSnapshot`
  gains the second guard: a store with a non-empty quarantine table skips
  the snapshot upload (one loud report per session) — a diverged projection
  must not become other devices' bootstrap source, which is exactly how the
  poisoned snapshot that started the lineage was minted. Store quarantine
  suite 8/8 (two new cases: remote quarantine of a missing-node
  unassign/delete pair with re-apply idempotency; local fail-loud); sync
  suite 28/28; `pnpm test` green repo-wide; `tsc` green for every package
  except `apps/web`, whose working tree carries a concurrent slice's
  in-flight edit (`PropertiesSidebar`) — unrelated to this change. The log
  itself needed no rewrite: the server's derived projection had converged on
  every envelope, and the live repair replaces the poisoned client-uploaded
  snapshot with a healthy one rebuilt from that converged projection.
