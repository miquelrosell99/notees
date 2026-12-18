# Lockstep debt register

Known divergences from the Notees monorepo (the TS reference is the source
of truth; this app adapts to it — never the other way around). Entries are
removed when the corresponding lockstep slice ships. Newest first.

No open lockstep debts.

## 2026-11-05 — locked-skip cursor rewind (TS `firstSkippedSeq`) — RETIRED, never ported

The fail-loud ruling and the in-session unlock re-prompt both ship (see the
2026-11-05 changelog entries): a keyed workspace refuses to open keyless,
and the workspace manager's refusal banner offers the W2 unlock dialog —
`POST /auth/unlock` (no session minted; the login rate limits/lockout)
re-derives the master key into custody and re-opens the refused workspace
in place. The register item this entry once tracked — the TS engine's
locked-skip cursor rewind (`firstSkippedSeq`, persisted in `app_meta`,
self-heal on unlock) — retired UNPORTED with the E2EE-only removal: the
entire locked-skip machinery (`skipEncryptedWithoutKey`, `lockedSkipTotal`/
`firstSkippedSeq`, `applyRewindIfNeeded`) was deleted from the reference,
and this client's copy died in the same sweep. There is nothing left to
port; a locked workspace never syncs, so no frame is ever skipped.
