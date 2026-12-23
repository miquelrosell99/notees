# 6. Share management

[Portfolio](plan.md) · **Status:** SHIPPED · **Priority:** security and
migration review before code

**Reconciliation 2026-12-23:** Slices 0–4 landed: the CHECK-constrained
`share_envelope`/`share_audit` tables with digest-only tokens, idempotent
backfill, and dual-write; the owner-only audit read surface; and legacy-path
retirement — the legacy `share_tokens`/`confidential_share` tables are gone
from the schema. The honest-client `affectedNodeIds` boundary stays
documented in the threat model.

## Goal and current-state evidence

Unify share lifecycle, inbox, and audit without conflating the three trust
models or claiming that sealed artifacts have live descendant coverage.

Port corpus: `apps/server/src/{shares,routes-shares,routes-grants,
routes-confidential,share-viewer}.ts` and `apps/web/src/features/sharing/`.
The current write guard is confirmed to trust client-declared
`affectedNodeIds`; the other current-state claims are revalidated in slice 0.

## Authority and coverage decisions

- Shares are relay coordination state, never semantic op-log state.
- **Grants have dynamic authorization coverage:** the root's current descendant
  closure, so later children are covered automatically.
- **Sealed/public-link artifacts have snapshot coverage:** the client exports
  and seals a specific subtree revision. New children do not appear by magic.
  v1 artifacts are immutable snapshots labeled with export time. Refresh means
  an authorized client mints a replacement artifact and rotates or updates the
  share under a new audit event. The server cannot refresh E2EE content.
- Public link and confidential artifacts remain ciphertext-only. Their coverage,
  expiry, and revocation are server-enforced for access to the stored artifact;
  previously downloaded plaintext is outside the revocation threat model.

## Envelope, tokens, and policy

A unified coordination envelope may use one table only if database CHECKs make
invalid kind/subject/capability/artifact combinations unrepresentable:

- `link`: random capability, read-only, sealed artifact, no subject;
- `grant`: workspace user/email subject, read/edit, no artifact;
- `sealed`: email subject, read-only, password-sealed artifact.

Each kind retains its own validated policy schema and enforcement module. The
internal row id is independent of public secrets. Public tokens contain at
least 24 random bytes; only a keyed or cryptographic digest is stored, with a
unique index, and raw tokens never enter logs or audit rows. Fragment keys are
never sent to the server. Expiry is server-side, revocation immediate, unknown
or revoked links return the same 404, and responses use privacy-sane cache and
content headers.

## Restricted-member boundary

VIEW remains client-side filtering and is not confidentiality against a member
holding the workspace key. WRITE validates that `affectedNodeIds` is present,
correctly shaped, and within granted closures, but **this remains an
honest-client declaration boundary for sealed payloads**. Required fields do
not prove completeness. The threat model must say so plainly. Closing that gap
requires a separately designed unforgeable binding between sealed ops and their
affected ids; it is not claimed by this proposal.

## Audit and privacy

Audit starts with the first schema/API slice, not last. Mint, refresh, revoke,
expire, failed/succeeded artifact access, and migration events record share id,
kind, actor where known, timestamp, and outcome. Raw tokens, fragment keys,
passwords, IPs, user agents, titles, and plaintext are excluded. Retention and
owner export/deletion behavior are documented. Audit access is owner/admin only.

## Non-goals

- No uniform crypto/policy abstraction across grants and sealed shares.
- No filtered-replication confidentiality claim.
- No server-side resealing of E2EE workspaces.

## Slices and acceptance gates

### 0. Threat model and migration rehearsal

Record token theft, replay, enumeration, revocation races, artifact downloads,
malicious restricted members, expiry, cache behavior, and legacy plaintext.
Add authorization parity tests for every existing route before consolidation.

### 1. Audit plus additive schema and dual-write

Create the constrained envelope and audit tables additively. Backfill dry-run,
verify counts and per-kind invariants, then dual-write old/new paths. Read-
compare old and new APIs; source tables remain intact for rollback. Re-running
backfill is idempotent and does not duplicate audit events.

### 2. Unified API and client cutover

Old routes become thin aliases with byte-compatible behavior during transition.
The aggregated inbox preserves pending grants and confidential shares. Token
lookup uses digests; revocation takes effect on the next request; every failure
has the same external response. Rollback switches reads to retained old tables
while dual-write remains active.

### 3. Sealed-only migration

Authorized owner clients reseal live source subtrees into replacement artifacts.
The server never attempts this itself. Legacy rows not resealed by the announced
cutoff are revoked and listed to the owner; no plaintext row is silently deleted
before reporting. Snapshot export time and refresh behavior are visible.

### 4. Audit read surface and old-path retirement

The hub exposes audit without secrets or content metadata. Old aliases/tables
retire only after a complete verification window and a separate reversible
migration slice.

## Verification and rollback

Run all share/grant/confidential route suites, authorization parity, migration
rehearsal, token-at-rest inspection, cache/CSP checks, and web sharing tests,
then the full gate. Test malformed and incomplete affected-id declarations but
report the residual malicious-client boundary honestly. Update sharing docs,
OpenAPI threat models, migration runbooks, and the changelog per app slice.
