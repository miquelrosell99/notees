# Security policy

Notees handles private notes and workspace keys under mandatory end-to-end encryption. Security reports are welcome and taken seriously.

## Supported versions

Notees is a rolling-release project rather than a multi-branch LTS product:

- **Server and web (`notees-sync`, `notees-web`):** current `main` / `:nightly` images receive security fixes first. Dated `nightly-YYYYMMDD` tags are immutable rollback pins — if you run a pinned snapshot, verify the issue still reproduces on current `:nightly` or `main` (or report which snapshot and `main` commit it affects).
- **CLI (`cli-v*`):** latest released `cli-vX.Y.Z` (`notees update` upgrades to the newest release).
- **Flutter, Word, connector (`flutter-v*`, `word-v*`, `connector-v*`):** latest published component release.
- Check `curl -s <server>/api/version` and confirm it reports `"protocolVersion":4`; the `:latest` Docker tag may lag behind current nightly security fixes (see the image-channel notes in [docs/developers/deployment.md](docs/developers/deployment.md#9-docker--compose-shipped-2026-09-26-plain-docker-deploy-since-2026-10-04)).

Only the current rolling line is patched — older nightly pins and older component tags are not backported to. Upgrading a server relay (`docker compose pull && docker compose up -d`) is the normal remediation path; back up the data directory first ([deployment.md §6](docs/developers/deployment.md#6-backups)).

## How to report a vulnerability

**Please do not open a public GitHub issue with exploit details.**

1. Open a **private security advisory** on GitHub at <https://github.com/miquelrosell99/notees/security/advisories/new> (repository → **Security** → **Report a vulnerability**). Private vulnerability reporting is enabled on this repository — the advisory is visible only to the maintainer.
2. Only if the advisory form itself fails to load, open a minimal public issue titled `Security report — private channel needed` with **no proof-of-concept or technical details** so the maintainer can reach out privately on GitHub.

Include in your private report:

- Affected component and version (`/api/version` output, Docker image digest, CLI version, or client tag).
- Attack scenario and required preconditions (network access, authenticated account role, workspace membership, local device access, etc.).
- Steps to reproduce or proof-of-concept, and the concrete security impact (confidentiality, integrity, availability, key custody).
- Suggested mitigation if you have one (optional).

Reporters can expect best-effort review and coordination with the maintainer on disclosure timing once a fix is available. Please keep a report private until a fix or mitigation has shipped and we have agreed on disclosure. Good-faith security research that stays within your own deployments and test workspaces (never other users' accounts or workspaces) is welcome.

## Scope: what to test against

Useful targets for high-quality reports:

- **Sealing and transport confidentiality** — any path where the relay stores or returns plaintext envelope content, unsealed snapshots, or unencrypted CAS asset bytes (`encrypted=1`, `iv`, `keyEpoch` checks).
- **Key custody and epoch authorization** — unwrapping another user's workspace key, wrapping for non-members without owner authority, key-rotation or remove-and-rotate bypass, account master-key or recovery-code verifier weaknesses, or accepting `keyEpoch > activeEpoch` writes.
- **Authorization and subtree capability boundaries** — cross-workspace or non-member access to envelopes, snapshots, CAS assets, shares, grants, or coordination routes; restricted `"member"` or subtree-capability writes escaping their authorized subtree closure (`keyId` / `X-Write-Capability` enforcement).
- **Sharing lifecycle** — public share tokens, live share `keyId` streams (`/api/shares/:token/events`, `catch-up`), confidential password-sealed shares, or isolated shared-space mirroring leaking source-workspace keys or non-shared content. Normative contract: [sharing-threat-model.md](docs/developers/sharing-threat-model.md).
- **Web client and share viewer script safety** — stored or reflected XSS in the editor, rich tokens, HTML/Markdown imports, or share viewer surfaces, and CSRF/auth-origin issues on account, session, or API-key routes (CORS defaults, `NOTEES_CORS_ORIGIN`).
- **Network egress and SSRF guards** — SSRF guard bypasses on `POST /api/resolve/pdf?url=` (loopback/private/link-local hosts are supposed to be refused), or outbound metadata requests leaking workspace content (only identifiers should leave).
- **Local bridges and CLI** — remote attacks against `notees serve` (citation bridge), `notees word serve` (loopback gateway + `/api` proxy), or `notees mcp serve` (stdio) from other machines or untrusted web origins (CSRF/DNS-rebinding/origin checks, pairing token leakage).

## Documented design boundaries (not vulnerabilities by themselves)

Check these first so reports target real breaks in the security model rather than documented trade-offs:

- **Compromised or unlocked client device** — plaintext exists in the client's derived SQLite store and unlocked workspace keys live in device custody. Someone with access to your unlocked device, browser profile, or account password can read what you can read. E2EE protects against the **server operator**, host theft, disk, and backup disclosure — not an already-compromised endpoint. Details: [docs/features/e2ee.md § The threat model](docs/features/e2ee.md#the-threat-model).
- **Active-server script delivery on public link viewer** — for fragment-key public share URLs, the relay serves the viewer JavaScript that reads the `#fragment` key. A malicious relay replacing that viewer is an explicitly documented active-delivery boundary, not a passive-leak bug.
- **Forward-only member revocation** — removing a member rotates to a fresh epoch so future envelopes are sealed for remaining members, but ciphertext already synced to the removed member's device is not remotely wiped and historical envelopes stay readable to holders of historical keys.
- **Operator API key vs user custody** — the operator `nk_` key is a trusted machine credential with broad coordination/relay access by design, but it **cannot** read user-custody wrapped workspace keys. Conversely, machine API keys minted *with custody* carry key-unwrap material by explicit user opt-in: possession of that token is possession of content.
- **UI hiding is not confidentiality** — within a shared workspace log, every member receives sealed envelopes for the log; per-node grants for `"member"` roles restrict writes and UI scope, not cryptographic receipt of the workspace log. When recipients must never receive the source log or source key, the supported mechanism is an **isolated shared space** or a static share. See [sharing.md](docs/features/sharing.md) and the threat model.
- **Plugin runtime is inert by design** — the plugin registry stores validated manifests and enablement bits; no plugin code executes.

## Operator deployment hygiene

- Serve browser clients over **HTTPS** (or `localhost`) so Web Crypto keying and OPFS work and session/API credentials never cross the network in cleartext. Plain HTTP on a trusted loopback interface is fine for local probing; do not expose relay ports to untrusted networks over plain HTTP.
- Set `NOTEES_CORS_ORIGIN` to explicit origins on non-`*` deployments and keep open self-registration (`NOTEES_SIGNUP_ENABLED`) off unless you intend public signups (default off → signup route answers 404).
- Protect `<dataDir>/api_key.txt` and your backups: the bootstrap operator key and wrapped-key blobs are sensitive coordination material, and relay.db backups contain ciphertext but also account/membership metadata.
- Account password recovery requires a saved **recovery code** — there is no server-side reset of content encryption keys. Lost password with no recovery code means lost workspace content by design ([docs/api.md](docs/api.md)).

To verify the encryption guarantee yourself rather than take this document's word for it, follow the standalone trustless checks in [docs/features/e2ee.md](docs/features/e2ee.md#verifying-it-yourself) or run `scripts/gates/verify-e2ee-wire.mts` against your own stack.
