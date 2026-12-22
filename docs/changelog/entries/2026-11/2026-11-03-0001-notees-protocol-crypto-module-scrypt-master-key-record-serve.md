### E2EE crypto core (TS reference)
- `@notees/protocol` crypto module: scrypt master-key record (server-format parity), master/workspace key wrap-unwrap (WebCrypto AES-GCM, `wrapKey`), envelope payload encryption into the reserved `{"$e": {iv, ct}}` slot with `id.workspaceId` AAD binding, and snapshot-byte sealing. New canonical fixture `envelope-encrypted.json` extends the lockstep corpus — the gate asserts the slot shape and that the fixture key opens a payload validating against the op schema.
- `@notees/sync`: optional `EnvelopeCrypto` boundary (`keyCryptoProvider(workspaceKey)`) — encrypts at the push boundary, decrypts before remote apply (keeps conflict detection and change-info exact), seals client snapshot uploads (streaming path bypassed under crypto) and opens snapshot downloads. Opt-in via `SyncEngineOptions.crypto`; no behavior change without it.
- Store test harnesses open encrypted fixtures before replay; a golden-vector test pins client↔server record interop (node:crypto-built record unwraps; wrong password fails at the verifier). Verification: +12 protocol crypto tests (+ the fixture's two decrypt-and-validate gate assertions, fixture count 48 → 49), +6 sync crypto tests, store corpus replays the encrypted fixture decrypted (no new store cases — harness change); protocol/store/sync suites green (758 / 1100 / 40). GTK/Flutter convergence on `envelope-encrypted.json` is tracked lockstep debt due before any workspace enables encryption (key custody is a later phase).
- **feat(web): the focused block view's root row Enter nests — never
  sibling-splits.** In the zoom view the focused block IS the parent of
  everything below it, so Enter on its own row (edit mode, outline grammar)
  now always descends: mid-text the tail right of the caret becomes the
  focused block's FIRST CHILD (before any existing children); at the end —
  or with nothing to the right — a new empty FIRST CHILD is created; at the
  start the whole text moves into the first child and the row is left empty.
  Previously the childless cases sibling-split (the tail escaped to the
  focused block's real parent, leaving the zoom) and Enter-at-start inserted
  an empty sibling before it. The flag rides the focused grammar
  (`NodeCollection`'s `parent` prop → `rootEnterNests` → the parent row's
  `BlockTextEditor`); every other row in the focused view — and the whole
  page body — keeps the ordinary sibling-split contract. Prose mode
  unchanged (the focused block renders as the title-variant row there; the
  title's Enter contract is flush-and-leave). Pin: 4 new cases in
  `apps/web/test/outliner-keys.test.tsx` (14 in the file, all green);
  scoped gate: `tsc --noEmit` clean on the touched files (two pre-existing
  `pmcid` errors in the sources feature belong to the in-flight
  zotero-alignment slice, untouched here).
