# End-to-end encryption

Notees is end-to-end encrypted, with no opt-out: every workspace is keyed at
creation, the server stores only ciphertext plus the opaque wrapped key, and
an unencrypted workspace cannot be created or opened at all. This page says
what that protects, what it doesn't, and — most importantly — how to verify
it yourself without trusting this text, the app, or the server.

## The threat model

E2EE protects your content from whoever runs the server. The operator of a
Notees deployment (or someone who steals the host, its disk, or its backups;
or an authority serving a request on the operator) sees only ciphertext:
envelope payloads are sealed before upload, snapshots and assets are sealed,
and server-side content reads of a keyed workspace answer 404 — there is no
route that returns your notes to the server.

What E2EE does **not** protect against: a compromised device. On a device
you have opened a workspace, the working copy is plaintext like every
derived store (encryption rides the transport, not your screen), and the
workspace keys live in device custody so offline work stays sealed — anyone
with access to your unlocked device, your browser profile, or your account
password can read what you can read. That trade is the same one every
offline-capable E2EE product makes, stated here rather than assumed.

The public share viewer has the related active-delivery boundary: although
fragment keys never appear in HTTP requests, the relay serves the JavaScript
that reads them. A malicious relay could replace that script to capture a key
or decrypted page. Use a verified native client or independently obtained
viewer when that active-server case matters; passive host, disk, and backup
disclosure still exposes only ciphertext.

## How it works, in five sentences

Your account has a master key, derived from your password via scrypt the
moment you sign in — the server never sees the password or the key, only a
key-check record. It also has a P-256 agreement identity whose private half is
wrapped under that master key and whose public half has a comparable SHA-256
fingerprint. Each workspace key epoch has its own independent random 256-bit
key; the server stores a separate wrap for each recipient and epoch, opened
through ephemeral ECDH + HKDF + AES-GCM. Every operation's payload is sealed
before it leaves your device, with the ciphertext cryptographically bound to
its envelope's id and workspace and tagged with its key epoch. Snapshots and
file assets carry the same epoch selection. While the server is unreachable,
your device keeps every retained epoch in local custody, so history stays
readable and new edits are sealed under the current epoch — never plaintext.
Legacy single-wrap workspaces are epoch 0. Removing a member stops their later
membership and wraps; previously synced history remains readable to them,
while continuing and rejoining members can receive every epoch.

What the relay still sees: which workspace an op belongs to, who wrote it
and when, what *kind* of change it was (the op type), and which nodes it
touched — never values or content. That plaintext minimum is deliberate (a
relay that routes, orders, and compacts cannot do its job blind) and is
documented op by op in [Offline & sync](offline-and-sync.md#what-the-relay-sees-on-a-keyed-workspace).

Two honest boundaries:

- **History written before keying stays readable to the server** — the log
  is immutable, and keying applies from a workspace's creation, never
  retroactively. For workspaces that predate mandatory keying, a one-time
  migration (`scripts/migrate-e2ee.mts` in the developer docs) seals the
  history in place; until it runs, the honest state is "new content sealed,
  old content plaintext".
- **Losing the password loses the content.** There is no backdoor: recovery
  codes (Settings → Account) are the only account-recovery path.

One active-attacker defense worth naming: the password proves you know the
secret, but a malicious server could in theory serve you a *different* wrapped
master key and hope you don't notice. Notees notices — the account master key's
fingerprint pins on your device at first sign-in, and the agreement identity's
public fingerprint is available for out-of-band comparison before invitation
handoff. A later sign-in whose master fingerprint differs is refused before any
workspace opens. An account re-create or backup restore also changes the key —
exactly when the warning should fire — and the pin reset there is the deliberate
escape hatch.

## Verifying it yourself

Don't trust the claim — check it. Three levels, from one command to a fully
manual decryption that uses no Notees code at all.

### 1. The one-command proof

The repo ships a verification script that does the whole trustless dance
against a running server — it logs in with your credentials, derives the
master key from your password alone, unwraps each workspace key, pages the
relay log, and decrypts and schema-validates every envelope:

```sh
pnpm --filter @notees/server exec tsx ../../scripts/verify-e2ee-wire.mts \
  --server http://localhost:8377 --email you@example.com
```

It prints one line per workspace and a verdict: `VERIFY-E2EE-PASS — N
workspace(s), M envelope(s), M decrypted and schema-validated, ZERO
plaintext` — or a `VERIFY-E2EE-FAIL` that names the exact seq numbers of any
plaintext payload, any envelope that fails to decrypt, or any workspace with
no key. The run is read-only (one login plus reads). Because the key
derivation starts from your password and the kdf record the server hands
you, a server that stored anything readable would fail the decrypt step
here — this is the check that catches a lying server, not just a
misconfigured one. Recipient and legacy wraps are opened per epoch, so a
mixed-epoch log passes only when every ciphertext opens under its own key.

### 2. The operator checks (no account needed)

Anyone with shell access to the host can confirm the server is content-blind
in a minute:

- `GET /api/workspaces/<id>/key` with the operator API key answers **403** —
  key custody is per-user, the operator's own key is refused.
- The legacy content routes (`/api/objects…`, `/api/properties/:id/values`)
  answer **404** on a keyed workspace.
- `POST /api/relay/v2/catch-up` with a workspace credential returns
  envelopes whose `payload` is always the reserved `{"$e": {"iv": …, "ct":
  …}}` slot — never a readable operation. (History written before keying
  legitimately shows plaintext until the history migration runs; that is the
  visible, honest boundary, not a hidden one.)

### 3. The fully manual variant — no Notees code at all

The strongest verification is one where none of the vendor's code runs.
Capture an envelope from your browser and decrypt it with a standalone Node
snippet, using only Node's built-ins and the published wire shapes
(`packages/protocol/WIRE.md`). Open the app's Network tab, trigger a sync,
and copy one element of the `envelopes` array from a `catch-up` response.
Then, in a Node 22 REPL (`node --input-type=module`):

```js
import { scrypt } from "node:crypto";
import { webcrypto } from "node:crypto";
const subtle = webcrypto.subtle;
const b64u = (s) => Buffer.from(s.replaceAll("-", "+").replaceAll("_", "/"), "base64");
const SERVER = "https://your-server:8377", EMAIL = "you@example.com",
      PASSWORD = "your-password", WORKSPACE_ID = "…", ENVELOPE = { /* the pasted envelope */ };

// 1. Sign in. The response carries your key-check record (kdf).
const login = await fetch(`${SERVER}/api/auth/login`,
  { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }) }).then((r) => r.json());

// 2. Master key = scrypt(password, kdf.salt) → AES-GCM decrypt of kdf.wrappedMasterKey.
//    The stored wrap lays out iv(12) ‖ tag(16) ‖ ct; WebCrypto wants ct ‖ tag.
const wrapBytes = scrypt(PASSWORD, b64u(login.kdf.salt),
  { N: login.kdf.N, r: login.kdf.r, p: login.kdf.p, maxmem: 256 * 1024 * 1024 }, 32);
const wrapKey = await subtle.importKey("raw", wrapBytes, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
const km = b64u(login.kdf.wrappedMasterKey);
const masterBytes = await subtle.decrypt({ name: "AES-GCM", iv: km.subarray(0, 12) }, wrapKey,
  Buffer.concat([km.subarray(28), km.subarray(12, 28)]));
const master = await subtle.importKey("raw", masterBytes, { name: "AES-GCM", length: 256 }, false, ["unwrapKey"]);

// 3. The workspace key is user custody: fetch its wrap and open it under the master.
const keyRow = await fetch(`${SERVER}/api/workspaces/${WORKSPACE_ID}/key`,
  { headers: { authorization: `Bearer ${login.token}` } }).then((r) => r.json());
const wk = b64u(keyRow.wrappedKey); // same iv ‖ tag ‖ ct layout
const workspaceKey = await subtle.unwrapKey("raw",
  Buffer.concat([wk.subarray(28), wk.subarray(12, 28)]), master,
  { name: "AES-GCM", iv: wk.subarray(0, 12) }, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);

// 4. Decrypt the captured envelope. The AAD binds the payload to its envelope:
//    `${envelope.id}.${envelope.workspaceId}`. The ct field is tag(16) ‖ ct.
const iv = b64u(ENVELOPE.payload.$e.iv), body = b64u(ENVELOPE.payload.$e.ct);
const plain = await subtle.decrypt(
  { name: "AES-GCM", iv, additionalData: Buffer.from(`${ENVELOPE.id}.${ENVELOPE.workspaceId}`) },
  workspaceKey, Buffer.concat([body.subarray(16), body.subarray(0, 16)]));
console.log(JSON.parse(Buffer.from(plain).toString("utf8"))); // ← the operation, in plaintext, opened by a key only you hold
```

If that last line prints your operation, three things are proven at once:
the server stored ciphertext (it handed you bytes that only decrypt with a
password-derived key), the seal is sound (AES-GCM rejects tampering — the
ciphertext is bound to this envelope and this workspace), and the plaintext
is well-formed (it's the JSON operation you wrote).

### The deep pass

The two checks above prove the *wire*. To prove every stored byte — all
envelopes in the log, every snapshot, every asset — run the read-only deep
verification from the developer docs: `scripts/migrate-e2ee.mts --verify`
decrypts and strictly validates the whole relay log and reopens every sealed
asset. It is the same script that seals pre-keying history, run in its
read-only mode; a green `--verify` after a migration is the only "the seal
is sound" signal that covers the ciphertext itself. See
[Deployment → Verifying the seal](developers/deployment.md).

### Known-answer vectors

`packages/protocol/test-vectors/e2ee.json` pins the seal byte-for-byte:
fixed keys, IVs, and AADs with their committed ciphertexts (the slot's `ct`
is `tag(16) ‖ ct`; key wraps are `iv(12) ‖ tag(16) ‖ ct`). An independent
implementation that reproduces the ciphertext from the plaintext has a
working, compatible encryptor — no source reading required. The vectors are
covered by `packages/protocol/test/e2ee-vectors.test.ts`; a vector change is
a wire change. `packages/protocol/test-vectors/recipient-crypto.json` likewise
pins the account fingerprint, private-JWK wrap, and recipient wrap across
TypeScript, GTK, and Flutter, while
`packages/protocol/fixtures/envelope-encrypted-mixed-epochs.json` pins replay
across multiple workspace key epochs.
