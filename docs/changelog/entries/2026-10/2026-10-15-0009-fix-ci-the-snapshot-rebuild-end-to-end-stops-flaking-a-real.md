- **fix(ci): the snapshot-rebuild end-to-end stops flaking — a real 30s
  budget replaces the 5s default (the email-per-push killer).** Every push
  mailed the owner a CI failure because
  `workspace-snapshot-rebuild.test.ts`'s "serves the rebuilt snapshot to a
  fresh SyncEngine client end-to-end" timed out at vitest's default 5s on
  shared CI runners (two failures 2026-10-15 — including a docs-only push —
  both timeouts here, both green on re-run). The test is genuinely heavy —
  1,050 seeded objects, two full server boots (replay + snapshot rebuild),
  then a real-socket HTTP pull — IO- and CPU-bound, not assertion-lenient;
  it gets a budget matching the work, not a weaker assertion.
  **Verification:** the suite passes locally in ~5s; the push's CI run is
  watched green.
