- **chore(migrations): the classes-gallery stored-log migration ran live — 3
  envelopes rewritten, epoch bumped, VERIFY-PASS.** `migrate-class-delete.mts
  --apply` against the production relay: 3 `class.delete` envelopes rewritten
  to their routing equivalents (2 personal workspace, 1 test workspace), 0
  drops, 29 class-addressed `object.delete` envelopes inspected and correctly
  left unchanged (user-class trash arms); snapshots + derived caches purged,
  `restore_epoch` bumped for both workspaces. The full-log rehydration
  replayed 238k envelopes into a fresh derived store in ~39 minutes; backup at
  `relay.db.bak-20261022-091640` (`quick_check` ok); post-restart
  `verify-min.mjs` VERIFY-PASS. The LOCKSTEP-PENDING gate held: GTK `0537d39`,
  Flutter `7b07a01`, CLI `6214b26` converged before the rewrite.
