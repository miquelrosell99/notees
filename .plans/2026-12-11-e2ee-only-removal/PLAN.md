# E2EE-only removal — the keyless-trace register + phased plan

**Ruling (owner, 2026-12-11):** E2EE is the only mode. The non-E2EE (keyless) approach is removed entirely; there must not even remain an *option* for non-E2EE workspaces — no code path, no config seam, no test hatch, no fixture, no doc.

Current state (already shipped, per `CHANGELOG.md`): server creation/clone gating is unconditional (`NOTEES_REQUIRE_KEYED` env retired); the web client refuses to open plaintext workspaces (`PlaintextWorkspaceRefusedError` + `KeyWorkspaceModal`). What remains is everything that still *supports* a keyless workspace or a keyless session existing at all. That is this register.

## 1. The keyless-trace register

### 1.1 apps/server

| Item | Where | Keyless-only? | Fate |
|---|---|---|---|
| `ServerConfig.requireKeyed` + `loadConfig` hardcode | `apps/server/src/config.ts` | Yes — test-only seam | Delete field + comments |
| `KEYING_EXEMPT_WORKSPACE_IDS` (2 demo fixture ids) | `apps/server/src/auth.ts` | Yes — fixtures are keyless by construction | Phase-0 owner decision: key with the published test key, or retire; then delete |
| `keyingRequiredFor()` | `apps/server/src/auth.ts` | Yes | Collapses to constant-true; delete |
| Creation gate 422 arm | `routes-auth.ts` | Gate stays; the *conditional* is keyless residue | Unconditional 422 |
| Clone gate + fresh-bundle ruling | `routes-auth.ts` | Same | Unconditional 422; `wrappedKey` required in the create schema |
| GET/PUT `/workspaces/:id/key` | `routes-auth.ts` | No — user custody, stays | Stays |
| First-ingest mint allowlist pass | `apps/server/src/routes-relay.ts` | Yes (fixture mint) | Dies with the allowlist |
| Snapshot `sealed` query param + plaintext arms | `routes-relay.ts` | Partially — the sealed flag stays; the unsealed producer set dies | `sealed` mandatory, or param deleted and sealed implied |
| `mode=import` plaintext install branch | `routes-relay.ts` | Yes — installs a plaintext derived image by construction | **Collision — see §3** |
| `seed.ts` whole module | `apps/server/src/seed.ts` | Yes — "Keyless workspaces only" header | Delete module |
| `ensureSeeded` + shim gate | `apps/server/src/context.ts` | Yes — the keyed branch is already a no-op | Delete function + call sites |
| Hydrate plaintext snapshot restore | `apps/server/src/workspace-store.ts` | Yes | Delete arm |
| `auditDanglingRefs` | `workspace-store.ts` | Yes — "KEYLESS-ONLY, by construction" | Delete (client quarantine owns poisoning) |
| Seed-parity audit arms | `workspace-store.ts` | Effectively keyless-only | Delete or gate per §3 evidence |
| `ensureSnapshotAfterReplay` self-heal | `workspace-store.ts` | Yes — content-empty plaintext images for sealed logs | Delete |
| `assertContentReadsAllowed` keyless arm | `apps/server/src/routes-objects.ts`; `parked-decisions.md`, `docs/api.md` | Yes | Content reads become keyed → 404 unconditionally (or routes retire) |
| Prefs unwrapped-blob arm | `routes-prefs.ts`, `routes-objects.ts`, `openapi.ts` | Yes | Prefs always-wrapped; unwrapped arm dies |
| Keyed-state route branches (calendars 409, feeds/capture 404) | `routes-calendars.ts`, `routes-calendar-feeds.ts`, `routes-capture.ts` | No — the E2EE boundary; stays | Unconditional refusals |
| Test seam + suites (`requireKeyed: false` default — 45 test files, ~361 `makeTestServer` call sites) | `apps/server/test/helpers.ts`; `keying-gate.test.ts`; `verify-e2ee-wire.test.ts` | Yes | Phase-1 conversion, then delete |
| OpenAPI copy | `apps/server/src/openapi.ts` | Partial | Rewrite keyless arms |

### 1.2 packages/store + packages/sync

- `packages/store/src/appliers.ts` — the `$e` rejection is fail-loud defense-in-depth, **stays**.
- `packages/sync/src/sync-engine.ts` — the entire **no-provider mode** is keyless residue: `skipEncryptedWithoutKey`, `lockedSkipTotal`/`firstSkippedSeq`, `applyRewindIfNeeded`, the locked branch of `applyRemote`, the constructor rewind, the `crypto?: EnvelopeCrypto` optional ("Absent → plaintext wire"), and the unsealed snapshot-upload branch. With E2EE-only the engine always holds a provider: the locked paths and the plaintext wire default die; `crypto` becomes required (or the engine refuses to construct).
- `packages/sync/src/types.ts` + `test/crypto.test.ts` — the "keyless engine pulls a mixed batch" and "locked engine advances the cursor" suites convert to locked-refusal pins or retire.
- `packages/store/test/store.test.ts` — the crypto corpus already documents the conversion idiom: `$e` payloads **opened with the published test workspace key before apply** (`fixtures/envelope-encrypted.json` `crypto.workspaceKey`).

### 1.3 The server audit arms' keyless-only shape

`auditDanglingRefs` is self-declared keyless-only (sealed payloads are opaque; keyed workspaces ride the client quarantine). The seed-parity arms are keyless-*effective* (they judge the derived store, which for a sealed log is content-empty). When every workspace is keyed: both arms can only ever see an empty plaintext prefix — they become client-delegated (the quarantine table + client reconcile already carry this) and the server's convergence surface narrows to metadata (seq/cursor/epoch, envelope counts). Deleting both arms + the self-heal snapshot is the honest end state. Open evidence question (§3) before committing.

### 1.4 clients/*

- **cli**: test harness boots (`requireKeyed: false`); `local-workspace.ts` keyless detection; `cli.ts` `auth unlock` keySource-null arm + status copy. Note: the zotero importer's "keylessSkipped" is citekey-less RDF items — a name collision, **not** E2EE keyless; keep.
- **gtk**: `ui/window.py` (three keyless arms), `core/sync/engine.py` (`set_crypto(None)` plaintext mode), `ui/unlock_dialog.py`, `ui/login.py`, `core/api/client.py` key-route arms.
- **flutter**: `auth_provider.dart` (keyless open), `sync_v2_service.dart` (keyed+plaintext snapshot arm), `local_asset_store.dart`, `asset_crypto.dart`, `pending_asset_service.dart` (plaintext asset rounds), `relay_requests.dart` (`sealed` semantics).
- **word + connector**: no keyless code found — they ride the web client. Verify once in Phase 3.

### 1.5 Tests/fixtures — conversion cost per suite

- **Server: 45 files / ~361 call sites** inherit the keyless hatch. Suites that POST `/api/workspaces` without a bundle need a bundle or the exempt id; relay-mint suites keep working until the allowlist dies. Conversion is Phase 1, slice by slice, each landing green.
- **Web: 13 test files** carry keyless/plaintext pins — `keying-unconditional`, `key-workspace-modal` (the component retires), `adoption-offer`, `create-keying`, `prefs-wire` + `node-prefs`, `offline-keying`, `master-key-persistence`, `asset-crypto`, `client-seed`, `workspace-key-bootstrap`, `workspace-key-custody-cleanup`, `migrations-runner`.
- **sync/store**: as §1.2. **CLI**: 4 harness files. **GTK/Flutter**: the no-provider arms in their sync/crypto suites.
- **The conversion pattern** (already shipped and gate-proven): the published test keys idiom — `packages/protocol/fixtures/envelope-encrypted.json` `crypto.workspaceKey` (b64u 32 bytes, public test key), consumed by TS/GTK/Flutter byte-identically (sha256-checked); `scripts/verify-e2ee-wire.mts` is the runnable proof.

### 1.6 Dev/ops surfaces

- `scripts/screenshots/verify-min.mjs` — the "keyless read ok" canary arm converts to a keyed smoke.
- `scripts/migrate-e2ee.mts` — the one-time keyless→keyed history migration: becomes the **mandatory remediation** for deployments with pre-E2EE history, then retires.
- `scripts/sweep-reference-ghosts-keyed.mts` stays; the keyless arm and the `requireKeyed: false` boot die.
- `scripts/lib/scratch-store.ts` / `refuseIfContentOnKeyed` / `verify-migration.mts` — the "unkeyed workspaces pass silent" arm dies.
- Docs sweep: `docs/getting-started.md`, `docs/api.md`, `docs/features/e2ee.md`, `docs/features/offline-and-sync.md`, `docs/developers/deployment.md`, `docs/developers/architecture.md`, `docs/developers/migrations.md`, `packages/protocol/WIRE.md`, `packages/protocol/SCHEMA.md`, `.agents/parked-decisions.md`, the `notees-development` skill, `clients/cli/README.md`, `clients/{gtk,flutter}/docs/lockstep-debt.md`.

## 2. The phased removal plan

### Phase 0 — outcomes (2026-12-11, closed)
- **Evidence (probes at /tmp/sealed-audit-probe.mts, /tmp/sealed-unlatch-probe.mts):** a fully-sealed workspace latches `diverged` PERMANENTLY today — the seed-parity arm judges the server's content-empty derived store against the full manifest (the exact atlas `projection ready` FAIL). `auditDanglingRefs` never fires (sealed payloads are skipped). The self-heal snapshot mints `sealed:0` content-empty images of sealed workspaces (the poisoned-snapshot class). **Decision: (a) — delete both audit arms + the self-heal snapshot outright.** `/stats`: `seedsConverged` dies, `projectionReady` collapses to `hydrated`. `seedParityMissing` survives ONLY for the snapshot upload/compact/clone gates (plaintext images). Note for the transition: every fully-sealed workspace latches `diverged` on first server touch until Phase 2 lands — expected noise, not an incident.
- **Owner decision: `mode=import`** (plaintext-by-construction) → **refuse and delegate to the client-side sealed import flows** (the branch dies in Phase 2).
- **Owner decision: the two seeded demo fixtures** → **key them with the published test key** (the `KEYING_EXEMPT_WORKSPACE_IDS` allowlist then dies in Phase 2).
- Consumer inventory: `planSeedSweep`/`buildSeedSweepEnvelopes`/`seedParityManifest` — the web client reconcile, the domain suite, and `scripts/migrate-seed-class-creates.mts` KEEP them; only `apps/server/src/seed.ts` dies (Phase 2). No GTK/Flutter/CLI imports.

Each phase below lands as one or more slices in a worktree: scoped gate red-green, then full gate, `CHANGELOG.md` entry, commit + push. Owner go per phase.

### Phase 1 — the option disappears for new workspaces + harness conversion
- `apps/server/test/helpers.ts` default `requireKeyed: true`, then the 45 suites in dependency order.
- Conversions: mint-with-bundle, or relay-mint with a keyed fixture id.
- Risk: suite volume; mitigated by the exempt id surviving until Phase 2.
- Gate: server suite green per slice; `keying-gate.test.ts` gains "no seam" pins.

### Phase 2 — server keyless code paths
- Delete: `requireKeyed`, `keyingRequiredFor`, `KEYING_EXEMPT_WORKSPACE_IDS`, `seed.ts`, `ensureSeeded` + machinery, hydrate plaintext-restore, `auditDanglingRefs`, seed-parity arms (per Phase-0 evidence), self-heal snapshot, prefs unwrapped arms, `mode=import` plaintext branch (per §3), snapshot `sealed` default arms, content-read keyless arms.
- The derived-store layer: with only sealed logs, server derived stores are always content-empty — decide keep-as-metadata vs remove (defer if risky).
- Gate: full server suite + `verify-migration`/scratch-lib pins updated.

### Phase 3 — client keyless paths (fixture-gated lockstep)
- `packages/sync`: locked paths deleted, `crypto` always present (public-API change → dist rebuilds, then dependents typecheck).
- Web: retire `KeyWorkspaceModal` + `PlaintextWorkspaceRefusedError` flow, prefs unwrapped passthrough, asset-crypto null-arm; convert the 13 test files.
- CLI/GTK/Flutter lockstep per the fixture gate; CLI harness converts to a keyed boot.
- Gate: `pnpm test` everywhere + typecheck all.

### Phase 4 — fixtures/docs/dev-ops sweep
- Retire fixtures pinning keyless behavior (with lockstep); keep `envelope-encrypted.json` (now the only shape).
- `verify-min.mjs` keyed smoke; `migrate-e2ee.mts` retirement ruling + docs.
- Docs sweep (§1.6). `CHANGELOG.md` records each shipped phase.

## 3. Designed-not-built check — ruling vs shipped reality

1. **Imported/cloned workspaces are checkpoint-based** (SCHEMA.md, WIRE.md `PUT /snapshot/data?mode=import`). The import branch installs a **plaintext** image (`sealed:false`). In an E2EE-only world the server cannot honestly accept plaintext content. Options: (a) import refuses and delegates to the client-side sealed import flows; (b) import accepts only client-sealed images (needs a sealed-aware sanity gate). **Collision — owner decision required before Phase 2.**
2. **Legacy plaintext history is immutable** (keying never retroactive). "No plaintext anywhere" is satisfiable only by running `migrate-e2ee.mts` on deployments with pre-E2EE history; post-removal `verify-e2ee-wire.mts` is the proof. The removal makes the migration *mandatory* onboarding for such deployments.
3. **The two seeded demo fixtures are keyless by construction** — the allowlist is itself keyless-option residue inside the very gate that enforces the ruling. Recommended: key them with the published test key.
4. **Docs already claim the end state** (law 6: "keying is unconditional — no plaintext path") while the code retains the locked/keyless arms — the removal aligns code with the claim.
5. **API-key sessions are not keyless workspaces** — machine-key custody lets API-key sessions unlock sealed workspaces; the ruling narrows *workspaces*, not *session types*.
6. **Offline "Work offline" workspaces already key at rest** — no collision.
