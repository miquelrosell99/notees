# Node search starvation during sync pushes — diagnosis + fix proposal

## Problem

While the web client is syncing (the status shows pushing/pulling), the node
pickers' search sits at "Searching…" with an empty list and fresh queries
answer nothing until the burst ends. Search itself is healthy — the read
path is being starved by the sync cycle on the shared, single-threaded store
worker.

## Mechanism (traced 2026-12-04)

- Picker search is a **cached read**: `WorkerClient.cachedRead("search", …)`
  seeds `[]` synchronously and converges through one batched `multiRead`
  round-trip (`apps/web/src/core/worker-client.ts:487`, drain at `:507`).
  While the query's key sits in `refreshDirty`, `searchPending()` is true and
  the picker renders the spinner + empty list
  (`apps/web/src/features/pickers/NodeSelector.tsx:1343`, `:1773`).
- Reads and sync share **one worker thread** (`apps/web/src/worker/store-worker.ts`).
  Any long synchronous stretch on that thread queues every read RPC behind it.
- The blocking stretches, by suspicion rank:
  1. **Persist export (sql.js fallback backend only).** Every mutation
     notification re-arms a 500 ms debounced save whose body is a full
     `db.export()` of the whole database
     (`apps/web/src/worker/worker-core.ts:444-471` → `exportBytes()` →
     `store.snapshot()`). On a large workspace this is seconds of blocked
     worker, and it fires in the quiescence gap right after the user stops
     typing — exactly when they reach for search. The primary sqlite-wasm
     OPFS-VFS backend self-persists (`persistent: true`, store-worker.ts:106)
     and does NOT have this problem.
  2. **Microtask-starved drain loops.** `await` on an already-resolved
     promise yields only to the microtask queue; posted worker messages are
     macrotasks. The realtime drain (`drainWsBuffer`,
     `packages/sync/src/sync-engine.ts:1353`) and the unkeyed
     `applyRemotePlain` path (`:1217`, fully synchronous) can run long
     apply loops without ever releasing the event loop to queued read RPCs.
     Catch-up pages do breathe (the `transport.catchUp` fetch is a real
     macrotask), but each page is ONE `applyMany` transaction
     (`packages/store/src/store.ts:445`) of up to `catchUpLimit` envelopes —
     one uninterruptible stretch.
  3. **Snapshot sealing.** `maybeUploadSnapshot`'s compact + encrypt runs
     inline in the pull and "can block the worker for seconds on a large
     sealed workspace" (`packages/sync/src/types.ts:160-168`).
- Amplifier: **search invalidation is content-global** (`search: "change"`,
  `worker-client.ts:170`), and pulls/realtime notify per applied batch
  (`apps/web/src/core/workspace-client/client-sync.ts:109-112`). During a
  burst the active query's key is re-dirtied after every batch, so each
  refresh either waits behind apply work or lands just in time to be
  re-dirtied — the spinner never clears.
- NOT the cause: E2EE envelope sealing at the push boundary (WebCrypto,
  async/off-thread); pushes themselves (they don't even notify —
  `client-sync.ts:103-108`).

## Fix plan (measured first, per repo gate culture)

### Slice 0 — instrument the worker's blocking stretches

Add duration logging (dev-console + counters on the sync-details surface)
for: each `applyMany` page, each persist export, each snapshot seal, and the
queue-wait of each `multiRead`. Verify against the test workspace which
stretch dominates on both backends before touching behavior. The repo's perf
slices are measured-first; this one is no exception.

### Slice 1 — macrotask yields in the apply loops (packages/sync)

- `drainWsBuffer`: explicit `await new Promise(r => setTimeout(r, 0))` every
  N frames (or T ms), not just `await` on the apply promise.
- Pull loop: split each catch-up page into sub-batches (~100 envelopes per
  `applyMany`) with a macrotask yield between sub-batches. Atomicity is
  preserved per sub-transaction; a mid-page crash resumes from the persisted
  cursor exactly like a mid-page-set crash today (idempotent replay).
- Soundness: reads served mid-batch see a consistent prefix (each sub-batch
  is its own transaction); the end-of-batch notify re-dirties the read cache,
  so convergence is unchanged. This is scheduling only — no wire, no
  semantics, no fixture gate. GTK/Flutter engine ports get the sibling-check
  note in the changelog (reference-debt register if they share the pattern).

### Slice 2 — persist discipline (apps/web worker, sql.js fallback)

- Track in-flight read RPCs in the worker; `persistNow` defers (re-arms
  short) while reads are queued, so an export never jumps ahead of a waiting
  search.
- Flush on `pagehide`/`visibilitychange` from the main thread so deferral
  never widens the durability window on exit. (Unpushed local envelopes live
  in the same DB — the deferral window must stay small; the deferral only
  reorders export vs. reads, it does not skip saves.)
- Record in the slice notes: the fallback backend remains degraded by
  construction (monolithic export); the durable fix is the sqlite-wasm
  OPFS-VFS backend, which the storage probe already steers toward.

### Slice 3 — snapshot seal scheduling (packages/sync + worker)

Move the seal (compact + export + encrypt) out of the inline pull path:
run it after the sync cycle completes, only when the worker has no queued
reads, yielding before starting. The 6 h upload throttle already bounds
frequency; this bounds *when* the seconds-long block may happen.

### Slice 4 — read-drain backpressure + picker stale-while-revalidate (apps/web)

- `drainRefresh`: when the dirty set keeps refilling (burst detection: the
  previous iteration re-dirtied ≥1 key), enforce a minimum interval (~100 ms)
  between iterations so refreshes stop competing with applies; normal typing
  (no refill) is unaffected.
- `NodeSelector`: while `searchPending` for the current query, keep the
  previous settled result list rendered (dimmed, spinner riding) instead of
  collapsing to empty + spinner. Honest: the spinner says a search is in
  flight; the dimmed list is visibly stale, never presented as the answer.

## Strategic direction (2026-12-04 discussion): read/write separation

Slices 0–4 bound the stalls; they do not remove the structural coupling —
reads and the sync writer share one thread. The industry pattern for
SQLite-sync-in-the-browser is read/write separation (PowerSync: WAL + a read
connection pool, `additionalReaders` over a WAL-like VFS on web; a dedicated
sync worker on Flutter web). The parallelism that matters is reads vs. the
writer — the write side stays single-connection by SQLite law everywhere.

**Phase 2 — a read worker over the `opfs-wl` VFS.** The pinned
`@sqlite.org/sqlite-wasm` 3.54.1 already ships the write-lock VFS
(3.53+: multi-connection concurrency across workers/tabs). A second worker
opens the SAME OPFS file read-only; all read RPCs route to it; the writer
worker keeps the single write connection. WAL means readers never block on
the writer — catch-up applies, snapshot seals, and exports stop mattering to
search entirely. The derived DB being a disposable projection makes failure
handling trivial (close + reopen the reader, never repair). Prerequisites:

- COOP/COEP response headers (`Cross-Origin-Opener-Policy: same-origin`,
  `Cross-Origin-Embedder-Policy: credentialless` or `require-corp`) in the
  Caddyfile — `opfs-wl` needs SharedArrayBuffer + Atomics.waitAsync; every
  cross-origin subresource must then carry CORP/CORS (Tauri shell check too).
- WAL journal mode on the writer.
- A happens-after edge for read-your-writes: the writer posts "committed
  rev N" after each commit; the main thread refreshes the read cache from the
  reader only after that message (postMessage ordering gives transitivity).
- A capability probe with fallback to today's single-worker path (the
  backend-selection seam in `store-worker.ts` already exists); the sql.js
  fallback stays single-worker degraded by construction.
- Feasibility spike FIRST: a test page proving multi-connection
  reader-during-writer behavior with our pinned 3.54.1 build (the VFS is
  new — upstream's own words: "much sweat and blood… caveats").

**Dist recon (2026-12-04, pinned 3.54.1-build1):** the build registers BOTH
VFSes at init — `sqlite3.oo1.OpfsDb` (classic "opfs") and
`sqlite3.oo1.OpfsWlDb` ("opfs-wl", WebLocks-based xLock/xUnlock) — the
latter only when `Atomics.waitAsync` exists (cross-origin isolation), and
`sqlite3.config.disable.vfs["opfs-wl"]` opts out. The library spawns its
async-proxy worker itself with the `?vfs=<name>` URL argument, so no worker
URL surgery is needed on our side. The capability probe is
`sqlite3.capi.sqlite3_vfs_find("opfs-wl") !== null && sqlite3.oo1.OpfsWlDb
!== undefined` inside a `crossOriginIsolated` context. The spike harness
(page + COOP/COEP static server + playwright runner) lives at
`/tmp/opfs-wl-spike/` — writer holds a ~seconds-long write transaction while
a second worker reads the same file; PASS = reader latency < 500 ms
throughout, no uncommitted visibility, post-commit visibility.

**Spike result (2026-12-04): FAIL — the opfs-wl read-worker premise is
dead.** Measured on the pinned build: the VFS installs and serves a second
connection fine while idle (3.3 ms reads), but it implements NO WAL (no
xShm* methods — rollback journaling only) and its WebLock is held for the
writer's WHOLE transaction: a reader query issued mid-transaction blocked
1914 ms (the full 2 s transaction) and returned only the committed state;
post-transaction reads were 1.2 ms. A reader connection would serialize
behind every write transaction — the exact starvation this plan fixes —
while adding the COOP/COEP deploy surface. The OO1 OPFS classes also only
install inside workers (the main thread gets neither OpfsDb nor OpfsWlDb).

**Phase 2 pivots to the envelope-fed read-replica worker (Option C).** True
read/write parallelism with no shared file and no headers: the writer worker
keeps the authoritative store + sync engine; a reader worker runs its own
in-memory sql.js store, bootstraps from a one-time read-gated export, and
stays converged by applying every freshly-applied envelope the writer
forwards over a MessageChannel (FIFO ordering gives the happens-after edge:
the writer forwards before it acks/notifies the main thread, so a drain
triggered by the ack finds the reader already converged). Reads
(multiRead/searchPage/snippets) route to the reader; writes, sync, status
stay on the writer; until the reader reports ready, reads fall back to the
writer (today's path). The write ack keeps carrying the change notification
(main drains the reader immediately on it); the reader owns the
servedStamps delta ledger. Costs (accepted): ~2× memory (the reader holds
the whole projection in the WASM heap), double apply CPU, one read-gated
export per session for the bootstrap.

**Phase 2 SHIPPED (2026-12-04, `read-replica-worker`).** As designed above,
with these settled details: the routing set is exactly `multiRead` +
`searchPage` + `getSearchSnippet` (the interactive, stale-tolerant surface —
uncached fresh reads stay on the writer because write-time guards need
authoritative state); the replication feed wraps the store's three
state-changing seams (`applyMany` fresh-only, `reset`, `restoreAsync`) so
epoch wipes and snapshot restores converge the replica too; the bootstrap
export is read-idle gated (the slice-A probe) and the FIFO channel ordering
makes the bootstrap-vs-forward race harmless (restore is a full replace,
envelope application idempotent); both workers serve reads through the
shared `read-dispatch.ts` so the two stores cannot drift; a replica failure
flips routing back to the writer for the session (loud). Pins: 4
reader-core integration tests over a real MessageChannel + 2 worker-client
routing tests.

**Fallback — an envelope-fed read-replica worker.** If cross-origin
isolation proves too invasive: a second worker applies the same envelope
stream to its own in-memory sql.js DB and serves reads. The op log IS the
replication protocol and a store is BY DEFINITION a rebuildable projection,
so this is architecturally native — no headers, no shared file, works in
every browser. Costs: ~2× memory, double apply CPU, bootstrap snapshot +
lag management.

## Explicitly rejected

- **Main-thread in-memory read model (the Logseq shape)** — synchronous
  in-memory reads are unstarvable and writes never block, and it is the
  right architecture for a DataScript-first app. Notees is the opposite:
  the SQL projection is canonical — one read semantics across three store
  backends, a QueryAST→SQL compiler, and a fixture gate enforcing
  byte-identical convergence across the TS/GTK/Flutter/CLI fleet. An
  in-memory model adds a PERMANENT second implementation of the whole read
  surface (FTS ranking + folding, extends-aware eligibility, backlinks,
  stats closures, query evaluation) with drift enforced by convention, moves
  heavy queries onto the UI thread (Logseq's own large-graph disease:
  memory, startup hydration, query jank), and throws away the compiler
  investment. The one genuine win (unblocked writes) is had cheaper via the
  yield slices. A mini version (main-thread title index for picker
  typeahead only) is rejected on the same drift grounds — the
  `sectionViewResolve` parity saga is the scar tissue.
- **Narrowing search invalidation** — search is genuinely content-global
  (any title/body edit can change the result set); scoping it would be a
  correctness lie.

## Verification

- Slice 0 counters before/after on the test workspace: multiRead queue-wait
  p95 during a forced push burst (seed a few thousand outbox ops) drops from
  seconds to <100 ms.
- New worker-level test: a `multiRead` posted mid-drain (realtime frames +
  catch-up pages) is served within one yield window.
- Store/sync suites green (`applyMany` sub-batching is engine-internal; the
  fixture gate is untouched — no wire change).
- Web suite + typecheck; live probe over the test workspace: type in the `@`
  picker during a forced push burst, results land while the status shows
  syncing.
- Docs in the same pass: `docs/developers/architecture.md` (worker scheduling
  contract), CHANGELOG entry; no user-docs surface changes (behavior is
  "search stays live during sync", which the docs already promise).

## Open questions

- Whether the live workspace runs the sqlite-wasm OPFS-VFS backend or the
  sql.js fallback (decides if slice 2 is the dominant win) — the boot
  `storageHealth` probe message answers this from the console.
- Sub-batch size / yield cadence (100 envelopes vs. time-boxed 8 ms) — pick
  from slice-0 measurements.

## Follow-up register (2026-12-04 design review — the next slices, in priority order)

The review's framing: the architecture is the INVARIANT SET, not the replica
topology (the replica is scaffolding; the read model is the durable idea).
Four invariants, made testable, are the acceptance frame for everything
below: **(1) read isolation** (a writer transaction never blocks a reader
query — the spike harness is the test); **(2) monotonic replication WITH THE
EPOCH QUALIFIER** (within an epoch the reader never serves an older position
than one it served; across an epoch boundary it never serves a TORN state —
reset + replay are atomic from consumers' perspective or the reader reports
not-ready); **(3) recoverable divergence** (any replication discontinuity
converges to a consistent reader from an authoritative snapshot); **(4)
semantic equivalence** (writer and reader answer the same query corpus
identically at the same log position).

1. **Differential writer/reader semantic testing FIRST** — it is the
   acceptance test for items 2–4. The harness shape already exists twice
   (the fixture gate; the adapter-parametrized store suite). The gap is
   precise: sqlite-wasm is not in the adapter matrix, and the diff runs at
   the store level, not the read-method level. Extend the matrix and add a
   read-method-level diff over the fixture corpus (writer sqlite-wasm vs
   reader sql.js).
2. **Relay-snapshot bootstrap for the replica** (replaces the writer
   export — removes the last writer-blocking moment, the 133 MiB serialize
   at replica boot). **SHIPPED 2026-12-04** (`reader-relay-bootstrap`): the
   replica fetches the relay snapshot pinned by snapshotId (a new optional
   pin on `GET /snapshot/data` — the storage layer's `snapshotById` already
   existed; route + OpenAPI + WIRE.md + Transport gained it, additive),
   honoring the engine's exact restore contract (keyed ⇒ sealed-only, the
   empty-store trap skipped loud; keyless ⇒ magic-header skip; `$e`
   catch-up pages decrypt or skip locked), then catches up from the
   watermark to the live edge ONLINE (no bulk window — maintenance parity
   with the writer), buffering channel messages until the live edge. The
   writer export stays as the offline/fallback path (brokered via
   `needWriterBootstrap`; the export IS the writer's live image, so no
   catch-up follows it) and now records a `reader-bootstrap` block sample
   (the measurement gap closed). The review's catch-up-phase correction
   applied to the relay path; the fallback needed none.
3. **Bounded replication (flow control).** **SHIPPED 2026-12-04**
   (`reader-flow-control`): every forwarded batch carries the writer's
   applied watermark (`Store.appliedWatermark()`) + cumulative forwarded
   bytes; the replica acks its own watermark per batch; the writer's
   unacked gap is the replica's backlog. Bounds: 5,000 envelopes / 64 MiB /
   30 s ack staleness (checked per forward + a 10 s unref'd timer). A
   breach posts `rebootstrap` — the replica drops + re-bootstraps from the
   relay (never a resume), buffering inbound messages during the recovery
   and draining at the live edge, where the drain's acks re-baseline the
   writer's counters. One request per recovery. The review's adaptive-bound
   refinement applied (envelopes AND bytes AND staleness); the explicit
   recovery state machine is streaming → rebootstrapping → streaming, with
   failed as the terminal loud state.
4. **Trusted-apply fast path LAST** — skip re-validation on the reader for
   the FORWARDED stream only (the writer already validated those envelopes);
   halves the double-apply CPU. Gated on item 1 existing as the acceptance
   test. Never applies to the snapshot image. **SHIPPED 2026-12-04**
   (`reader-trusted-apply`) — and the gate earned its keep: the first shape
   (forward raw inputs, validate nowhere on the reader) crashed the
   harness, because validation is also NORMALIZATION (the schema defaults
   the appliers rely on) and the writer forwarded raw pre-validation
   inputs. The shipped shape moves the writer's validation INTO the
   forwarding wrapper (same single validation per envelope) and forwards
   the NORMALIZED envelopes; the replica applies them with the store's new
   `prevalidated` option. Validation happens exactly once, at the trust
   boundary; the relay catch-up and the snapshot image keep full
   validation. The harness's fourth rig (validated-once + prevalidated) is
   byte-identical to the baseline across the whole corpus.

Small gaps noticed during the live measurement (same register, no priority):

- `exportForReader` records no block sample — the once-per-session bootstrap
  export is invisible to blockStats (a 133 MiB serialize with no
  instrumentation). One-line addition when touched next.
- Optional: a reader self-memory debug RPC (`WebAssembly.Memory` size) —
  Chrome exposes no per-worker heap, so the replica's RAM figure is currently
  derived, not measured.

Watch items (no action until the platform moves):

- **`OPFSWriteAheadVFS`** (wa-sqlite, April 2026): the first browser VFS
  with reads concurrent to a writer, no COOP/COEP needed — but Chrome-only
  (`readwrite-unsafe`), months old, and a different SQLite distribution than
  the repo's pinned official build. If it matures cross-browser, re-evaluate:
  the replica collapses into plain read connections, and the SQLite
  distribution question (official sqlite-wasm vs wa-sqlite) gets re-opened
  at the same time.
- **JSPI** (Chrome 137+, Firefox flagged): lowers the cost of async VFSes;
  does not change the topology.
