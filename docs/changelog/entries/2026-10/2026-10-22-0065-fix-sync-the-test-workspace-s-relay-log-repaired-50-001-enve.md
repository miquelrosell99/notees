- **fix(sync): the test workspace's relay log repaired — 50,001 envelopes the
  relay had accepted but no strict applier could ever apply.** fresh clients syncing the shared test
  workspace wedged ("Backend unreachable — working locally") on a
  `class.setExtends` naming Meeting 34s before Meeting's `class.create`. The
  full-replay diagnosis (`scripts/repair-log-conformance.mts`, dry-run by
  default, catalogued in `migrations.md`) found three poison shapes, all in
  the test workspace (the personal workspace replays clean): the reordered
  extends (payload rewrite — drop the not-yet-existing parent), a probe
  clearing Meeting's parents against the system-extends lock (payload rewrite
  — converge to the seeded set), and 50,000 `object.delete` envelopes from
  the 2026-10-14 graph-loadtest naming nodes that were never created in that
  workspace, plus one guard-failing negative-test `object.create` (envelope
  deletion — no payload to neuter). `restore_epoch` bumped (now 8), stale
  snapshot + derived cache dropped; verify = fresh full replay, zero throws,
  and a fresh-browser boot probe against the test workspace (PROBE-PASS).
  - **Verification**: dry-run 50,001 repairable / 0 unknown; post-repair full
    replay VERIFY-PASS; live `verify-min.mjs` VERIFY-PASS; fresh-client boot
    probe against the repaired workspace PROBE-PASS.
