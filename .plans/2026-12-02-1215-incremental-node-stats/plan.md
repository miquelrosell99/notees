# Incremental node_stats maintenance — killing the replay quadratic (B2)

Date: 2026-12-02 · Status: SHIPPED 2026-12-02 (implemented as designed; the pins caught one move-path bug — new-parent child_count — fixed before landing; bench 20k 58s→5.6s, 100k 54.5s)

## Evidence (measured, this repo's bench)

`scripts/bench-replay.mts`, mix=classic, this host:

| envelopes | wall (clean) | rate |
|---|---|---|
| 20,000 | 58 s | 345/s |
| 50,000 | 289 s | 173/s |

2.5× envelopes → 5× wall: superlinear. The bucket instrumentation names the
culprit: ONE statement — `replaceStatsRows`' `WITH RECURSIVE targeted …`
insert (packages/store/src/stats.ts) — is **93% of replay SQL time**
(63.2 s of 68.2 s at 20k). Per call it recomputes `descendant_count` for
every rebuilt id via a full-subtree recursive CTE; `rebuildNodeStats` adds
every ANCESTOR of the touched node to the rebuild set, so each envelope —
including every keystroke's `object.update` — recomputes the journal ROOT's
whole subtree. Cost per call grows with tree size ⇒ O(n²) replay.

B1 (shipped with this proposal's evidence): content-only rebuilds
(`object.update`'s edge re-derive, the re-create tag re-derive) skip the
ancestor closure — their ancestors' counts provably cannot move. Exactness
preserved (stateHash byte-identical; 1198 store tests incl. the
descendant_count pins green). Edit-heavy replay wins big; the bench's
create-dominated mix keeps the quadratic — creates still recompute every
ancestor exactly.

## Why B2 is needed

`object.create` (the dominant op in log growth: imports, journal churn)
still pays O(root subtree) per create. Your live log measured 1.24M
envelopes; a full replay at the measured superlinear rate is hours-to-days.
Snapshots shield everyday sync, and the prune endpoint bounds the log — but
migration replays and disaster rebuilds still hit whatever remains.

## Design sketch (exactness-preserving incremental counters)

Maintain `descendant_count` (and the parent's `child_count`) incrementally
on structural ops instead of recomputing subtrees:

- **create(parent P)**: `child_count(P) += 1`; `descendant_count(a) += 1`
  for every ancestor a of the new node (the closure walk itself is cheap —
  measured 575 ms/30k calls).
- **delete/restore/trash**: `∓ subtreeSize` along the chain (ONE subtree
  CTE per delete — deletes are rare; size must be captured BEFORE removal).
- **move**: `−size` along the old chain, `+size` along the new.

First-touch problem (the pitfall that makes this a design task, not a
drive-by): an increment UPSERT that births a row writes zeros for
child/backlink/reference counts — wrong until that ancestor is explicitly
rebuilt, and the pin tests (store.test.ts:424-479, an INDEPENDENT
recompute asserting equality over ALL rows) will catch any miss. The
workable shape: `INSERT … ON CONFLICT(node_id) DO UPDATE SET
descendant_count = descendant_count + δ` where the INSERT arm computes the
other counts exactly via the indexed subselects (cheap) and
descendant_count via one subtree CTE — paid ONCE per ancestor per replay
(amortized linear), thereafter increments only.

## Contract notes

- The pin tests are the safety net AND the spec: exact `descendant_count`
  on every stats row at all times. Any B2 implementation that leaves a
  stale row fails them — that is the point of the pins ("review finding 4").
- Trash semantics must mirror the pin's independent counter exactly
  (whether trashed subtrees count as descendants — read
  `descendantCountOf` in store.test.ts before implementing).
- `rebuildAllNodeStats` (the bulk tail) stays the exact full recompute —
  unchanged.
- No wire/protocol surface; derived-state maintenance only. GTK/Flutter
  keep their own derived stores — nothing to lockstep.

## Verification plan

1. `packages/store` suite green — especially the descendant_count pins and
   the online-vs-bulk parity tests.
2. `scripts/bench-replay.mts` 20k/50k/100k before/after: expect ~linear
   (target: 100k ≤ 3× the 20k wall); `stateHash` byte-identical per scale.
3. The store fuzz/golden suites (merge-golden, property-elements) green.
