# Search, sustained sync, and replay scale audit

Date: 2026-12-19 · Method: deterministic synthetic logs, native SQLite and sql.js benchmarks, a disposable sealed relay, and production browser builds. No owner workspace or personal data was read.

## Scope

Implements the three follow-ups from the web performance/UX audit: `/search?q=` deep-link stability, search scaling plus relay 429 behavior, and million-envelope replay measurement. The target is measured improvement, not an assumed universal 100× claim.

## Search URL and behavior

- The answered query replaces the current `/search?q=` history slot; it does not add one entry per keystroke.
- External query changes update the mounted field and stream, including an empty query.
- The production A/B probe confirms that typing `unique-search-needle` updates the URL, navigating to Pages and going Back restores that query and its result.
- Search snippets are memoized by hit set, query, and client revision; filter-only renders do not recompute them.
- Literal title/text matches skip token-array construction. All 67 ranking tests pass with identical result signatures.

## Search measurements

Native FTS5, 100,000 envelopes, ten sequential iterations per query, 25 hits and snippets per iteration:

| Query | Baseline search p50 | Final search p50 | Result signature |
|---|---:|---:|---|
| `lorem` | 18.9 ms | 17.3 ms | `6f339c0d2f596da381c7327b` |
| `lorem ipsum` | 40.0 ms | 38.4 ms | `55109b857868213092f6d1d1` |
| `dolor sit amet` | 85.9 ms | 83.6 ms | `a353b7460511adcf348b9755` |
| `lorem zzz-no-match` | 70.7 ms | 69.3 ms | `f9ff0b9b3e53eb1c10061a84` |
| `123` | 1.3 ms | 1.1 ms | `ef4e78c30b42d1c5bd87d746` |

Snippets add about 0.5–1.2 ms per 25-hit page on native SQLite. The production A/B browser check at 500 blocks is debounce-bound and effectively tied (179 ms for a changed 25-result query on both builds), so no browser speedup is claimed from these changes.

The sql.js FTS4 fallback scans the full match set and remains much slower on broad multi-term queries: about 1.0 s for `dolor sit amet` at 100k envelopes. Lazy tokenization did not materially change it. That is a fallback-specific candidate-generation constraint, not something hidden by the native FTS5 figures.

## Sustained writes and relay limits

- Relay 429 responses carry `Retry-After` seconds, exposed to browser CORS clients. Global and workspace limiters compute the remaining fixed-window delay.
- The transport parses seconds and HTTP-date forms. A missing header falls back to 60 seconds.
- Rate-limited envelopes stay ordered in failed/retry state and do not quarantine. Push calls before the deadline issue no request; recovery converges the same write exactly once.
- Regression coverage includes repeated 429s, early-push suppression, eventual success, the old-relay fallback, CORS exposure, and normal non-rate-limit quarantine behavior.

## One-million-envelope replay

Deterministic classic mix, seed 42, better-sqlite3 bulk path, one million valid envelopes, zero skipped writes. Both runs produced **614,110 nodes**, **71,372 edges**, and semantic hash **`a9b493179663b7f51622897c`**.

| Measurement | Baseline | v43 ordered-position index |
|---|---:|---:|
| Replay wall | 332.266 s | 239.902 s |
| Throughput | 3,010 envelopes/s | 4,168 envelopes/s (+38%) |
| SQL inside statements | 247.703 s | 153.877 s |
| Non-statement work | 84.562 s | 86.025 s |
| `SELECT position FROM node_child_order` | 91.840 s | 2.338 s (about 39× less) |
| Clean reopen | 6.3 ms | 6.3 ms |

The composite `(parent_id, position)` index cuts replay wall time by **27.8%** while preserving the exact semantic hash. Longer end-to-end task time also includes deterministic log generation and host load; the replay timer above is the comparison metric.

## Verification so far

- Search page: 16 tests, including URL changes and filter-only snippet stability.
- Store ranking: 67 tests. Store migration and full-file replay suites cover all three backends, including bulk journal-mode restoration.
- Focused sync transport/engine: 53 tests; full sync suite: 99 tests.
- Replica/worker: 48 tests, including scale fallback and detachment. Relay batch and CORS: 20 tests.
- Full workspace typecheck and test gate passes: web **344 files / 4,017 tests**, CLI **25 / 386**, store **1,235 passed + 2 skipped**, sync **99**, server **383**, and all protocol/domain/export/query suites. CSS token gate **CLEAN**; production web build passes.

## Production relay/browser replay

The validated fixture contains exactly **1,000,000 sealed envelopes** with consistent key custody; the browser also authors its normal seed envelopes on first open. The first fresh-browser run reached the shell in **629.6 s** and a real search result in **633.5 s**. At sequence **702,000**, the sql.js fallback attempted a **1.97 GB whole-database export** and failed with `RangeError: Array buffer allocation failed`; Sync details confirmed the error. A later run reproduced the same boundary at 605.8 s and first search at 609.6 s.

The persistence contract now defers whole-file exports during measured catch-up instead of repeatedly allocating the growing image. Local writes and explicit flush still persist immediately, and one export lands after replay settlement. The regression test covers deferred replay saves, forced local-write durability, and a subsequent remote settlement export.

The deeper failure is the sql.js/WASM heap ceiling itself: `object.move` fails during apply once the store approaches 2 GB. The OPFS backend avoids that model by keeping pages in OPFS and only the working set in WASM memory. It requires SharedArrayBuffer/Atomics, so nginx and Vite now send `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless`; a deployment-config regression test pins both. The backend probe reports durable `sqlite-wasm-opfs`.

The OPFS adapter now reuses up to 1,000 prepared statements. Every call clears old bindings and resets the statement on return, including errors, so cached cursors cannot lock later schema changes; close and cache eviction finalize them. Regression coverage checks statement identity, parameter isolation, schema changes after reads, and close.

A cursor-zero cold pull also enters the store's existing bulk maintenance window and applies whole relay pages (up to 10,000 envelopes on the default path), while live pulls retain 1,000-envelope pages split into 100-envelope sub-batches: search and node statistics rebuild once after the log applies instead of incrementally for every small transaction. Bulk rollback journals use MEMORY to avoid a second OPFS file write per journal page, then restore the prior journal mode; the corpus replay pins the temporary and restored modes on all three backends. The bulk tail runs before snapshot upload, so a checkpoint cannot capture deferred indexes or the open-window marker. A regression proves one cold bulk window, no bulk window on the following incremental pull, correct rebuilt search results, and correct search after a second device restores the uploaded snapshot.

Two remaining scale boundaries are guarded. Snapshot upload reads OPFS file metadata before whole-image serialization, without opening a second SQLite connection, and skips an already-over-cap image through the existing best-effort error path. The sql.js read replica declines a cold tail above 100,000 envelopes, keeping reads on the OPFS writer; `detachReader` closes the channel, clears its timer, and stops later forwarding so the deferred replica cannot accumulate a million queued envelopes. Regressions cover no fetch/export after the replica guard, no post-detach forwarding, and no `snapshot()`/upload after the size guard.

The first full-page run reached the final partial catch-up page but hit the 3,600-second probe timeout before producing a search result; the full workspace gate overlapped part of that run. Its OPFS profile was retained for a resume probe. The final rebuild now reads `id, content` in one node query, computes the property-bearing ID set once, skips property queries for property-free nodes and deletes on the already-cleared index, writes 400 rows per FTS/mapping statement with explicit docids, and restores file-backed journaling before the large maintenance transaction. A regression pins batched reads and the single property-ID query on all three backends. Two resumed production probes reproduce a **0.72-second shell** and a real indexed `lorem` result in **11.1 seconds** on the persisted million-envelope store. Later sync tracing found **265,886 quarantined envelopes** being retried synchronously on every open, including pulls with zero new operations. The drain now skips those no-op pulls and caps each batch at 1,000 attempts; regressions cover later recovery and the no-op guard.

The final resumed run completes with **Sync: up to date in 26.325 seconds**, shell **716 ms**, and first indexed result **11.241 seconds**, with no allocation errors. This is evidence of a completed full-log application plus resumed production settlement, not a single uninterrupted cold-start wall-time claim.

| Query | Completed UI time |
|---|---:|
| `lorem` | 207 ms |
| `lorem ipsum` | 2,126 ms |
| `dolor sit amet` | 209 ms |
| `lorem zzz-no-match` | 6,218 ms |
| `123` | 207 ms |

The final page uses 291 MB JS heap; rAF p95 is 16.67 ms. The expected warnings are the bounded read-replica fallback and the fixture's quarantine-blocked snapshot upload. The broad no-match query remains expensive at this scale and is not presented as a uniform search speedup.

## Final gate and release

Post-rebase workspace typecheck and full tests are green: web **344 files / 4,017 tests**, CLI **25 / 386**, store **1,235 passed + 2 skipped**, and all protocol/domain/export/query/sync/server suites. CSS token gate **CLEAN**; production web build passes. The resumed production replay and all final query timings pass.

Landed on main as `694015bb3`. Both changed services rebuilt and recreated successfully and are healthy. A fresh synthetic encrypted workspace completed unlock, page creation, and search with **VERIFY-PASS**. The per-push Docker publish completed successfully in **4m30s** (run `50552201483`).
