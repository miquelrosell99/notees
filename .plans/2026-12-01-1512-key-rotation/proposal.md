# Workspace key rotation — design proposal

> Status: **proposed, not scheduled.** This is the greenfield-E2EE backlog item
> "key rotation as a first-class log op". It is written to be implementable,
> not to be implemented today: landing it is a multi-slice, five-client
> lockstep project (see §7), and the current single-key design has no known
> live need for rotation.

## 1. Why

The workspace key is immutable today: first-write-wins at creation, forever.
Two capabilities need it to move:

- **Compromise response.** A workspace key that leaked (device lost with an
  extractable Firefox custody record, a wrap exfiltrated from a backup) cannot
  be replaced — every envelope ever written stays readable to the holder.
- **Member removal / sharing.** Per-workspace keys are already the sharing
  primitive (sharing = wrapping the workspace key under a recipient's key —
  see §6 of the fragment-shares line of work). Removing someone's access
  credibly requires a key the ex-member never had.

## 2. The core decision: rotate + re-seal, never per-envelope key chains

Two architectures were considered:

- **Key chains** (each envelope sealed under the key of its epoch; readers
  hold K1..Kn and resolve per-seq). Rejected: every read path (engine replay,
  snapshot restore, catch-up decrypt, asset open, the CLI's direct store
  access, GTK/Flutter ports) grows epoch-resolution state; snapshots span
  epochs; the blast radius is the entire client fleet.
- **Rotate + re-seal** (chosen): at rotation, the old prefix is re-sealed
  under the new key — client-driven, through the log — and afterwards the
  workspace has ONE live key again, exactly like today. The re-seal is the
  same machinery as `migrate-e2ee.mts` (payload-only rewrite, metadata
  preserved byte-for-byte), but driven by an op and convergent through sync
  instead of a stopped-stack operator run.

## 3. The op

New envelope op type `workspace.key.rotate` (additive; fixture-gated per the
development workflow):

```json
{
  "workspaceKeyB64u": "<the new raw workspace key>",
  "prevWrapB64u": "<new key wrapped under the OLD key>",
  "rotateAtSeq": <seq of the last envelope under the old key>
}
```

- `workspaceKeyB64u` rides the log in plaintext-of-the-log form like every
  payload — i.e. it is **sealed as a normal payload** under the CURRENT
  (old) workspace key. After replay past this op, holders of the old key
  learn the new key; holders of neither learn nothing. (`prevWrapB64u` lets a
  device that missed the rotation window unwrap the new key from the old one
  it still holds — the recovery path.)
- `rotateAtSeq` makes the rotation marker deterministic across devices: the
  re-seal boundary is a seq, not a time.
- A second rotation before the re-seal of the first converges by LWW on the
  op (last rotation wins; `prevWrap` chains).

The wrapped-key row (user custody) gains an **epoch** column: the server key
route serves `{ wrappedKey, epoch }`; epoch N's wrap wraps the key that is
live after rotation N. `PUT /key` (first-write-wins) is retired in favor of
the op as the only key-establishing write — creation's bundle still seeds
epoch 0.

## 4. Client flow

1. **Initiate** (Settings → Security → "Rotate workspace key", or automatic
   on detected compromise): mint K2; append `workspace.key.rotate`
   (sealed under K1, with `prevWrap` = K2 under K1); PUT the new wrap under
   the master with epoch+1.
2. **Converge**: every client's engine, on applying the rotation op,
   switches its sealing key to K2 (outbox and new envelopes). The old prefix
   (seq ≤ rotateAtSeq) is still sealed under K1, which the client holds.
3. **Re-seal**: the initiating device (or any device that notices the prefix
   still under K1) rewrites old-prefix payloads under K2 — envelope-id and
   metadata preserved, payload replaced, exactly `migrate-e2ee`'s transform —
   through the normal op path. This is log *content* the same way compaction
   is: readers converge by replay. The old key's copies in device custody are
   dropped once no sealed-under-K1 bytes remain (the verify pass proves it).
4. **Devices that missed the window** (offline through the rotation): hold
   K1, replay the rotation op, learn K2 from the sealed payload (or
   `prevWrap`), re-seal lazily as they touch old content — or run the same
   sweep.

## 5. Server changes

- Key row: `epoch` column; key route serves it; first-write-wins relaxed to
  "epoch must increase".
- Nothing else. The relay stays coordination-only — rotation is log content.

## 6. Lockstep + gates

- Protocol: payload schema + fixture (`workspace.key.rotate` exercising the
  acceptance scenario); SCHEMA.md statement; the rotation row in migrations.md
  is NOT needed (no log rewrite — the re-seal is op-driven).
- TS reference engine + web client first; GTK/Flutter/CLI over byte-identical
  fixtures before the slice counts as shipped (the fixture gate).
- The five-client appliers treat the op as a no-op on the derived store (it
  carries no node state) but MUST handle the epoch in their custody layers.

## 7. Risks and why this is multi-slice

- Re-seal throughput on a 1.3M-op workspace (measured: the stopped-stack
  migration seals ~16k envelopes in seconds; a full live-graph sweep is
  minutes of background work — fine, but it needs the background-task
  plumbing, not a modal).
- Snapshot interplay: a snapshot must never mix epochs; the snapshot writer
  refuses to checkpoint while a rotation's re-seal is in flight (the
  verified-rebuild self-heal already knows how to recover from a stale
  checkpoint).
- The lockstep surface: every client's open path reads `{wrappedKey, epoch}`.
- Rollback story: rotation is append-only and idempotent — a re-seal that
  half-runs simply continues; the verify pass is the green signal.

## 8. Test plan (headline)

- Protocol fixture + payload round-trip.
- Engine: rotation op switches the sealing key; re-seal converges two
  clients; a K1-only client replays into K2.
- The decision table (deployment.md) gains no rows — rotation changes the
  key material, not the resolution arms.
- `verify-e2ee-wire.mts` passes unchanged after a rotation + re-seal (the
  acceptance proof: the whole log opens under the LIVE key).
