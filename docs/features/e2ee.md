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
key-check record. It also has an X25519 key-distribution keypair whose private
seed is wrapped under that master key. Each workspace key epoch has its own
independent random 256-bit key; the server stores a separate sealed wrap for
each member and epoch, opened through ephemeral X25519 + HKDF-SHA256 +
AES-256-GCM. Every operation's metadata and payload are sealed before they
leave your device, with the ciphertext cryptographically bound to its
envelope's id, workspace, key epoch, and subtree key id. Snapshots and file
assets carry the same epoch selection. While the server is unreachable, your
device keeps every retained epoch in local custody, so history stays readable
and new edits are sealed under the current epoch — never plaintext. Removing a
member stops their later membership and wraps; previously synced history
remains readable to them, while remaining members receive the fresh epoch.

```mermaid
flowchart LR
    subgraph Device["Your device (plaintext zone)"]
        PW["Password"] -->|"scrypt"| MK["Account master key"]
        MK -->|"unwraps seed"| X25519["Account X25519 keypair"]
        X25519 -->|"unwraps member wrap"| EK["Workspace epoch key"]
        Plain["Plaintext op + metadata"] --> Seal["AES-256-GCM seal<br>AAD binds id, workspace, epoch, keyId"]
        EK --> Seal
    end
    Seal -->|"cleartext envelope header + $e ciphertext"| Relay["Zero-knowledge relay<br>stores and orders ciphertext only"]
    Relay -->|"catch-up / WebSocket ciphertext"| Peer["Member device"]
    EK -. "epoch key never sent unsealed" .- Peer
```

What the relay still sees (envelope v4): which workspace an op belongs to,
its id, its key epoch (and subtree key id, when scoped sharing is used), the
server-assigned order, and coarse size/timing — never who wrote it, when they
wrote it, what *kind* of change it was, which nodes it touched, or its
content. All of that seals inside the `$e` ciphertext, bound to the clear
routing fields by AES-GCM additional authenticated data.

## Key rotation, member removal, and size padding

Every account publishes an X25519 public key (its private key is stored only
wrapped under your password-derived master key). Workspace owners use it to
share the workspace keyring and rotate it from **Settings → Security**:

- **Rotate workspace key** mints a fresh epoch key and delivers a sealed copy
  to every current member — wrapped under your own master key for you, and
  sealed to each member's X25519 public key for them. Synced peers pick up
  the new epoch automatically through a key-free `workspace.key.rotate`
  marker in the log; no key material ever enters the log.
- **Remove & rotate** (Settings → Security → Workspace Members) revokes a
  member's membership and grants and rotates to a new epoch in one atomic
  step. Like Anytype or Signal, a removed member keeps whatever they already
  synced before removal, but can never decrypt anything written afterwards.
- **Retire old keys** uploads a fresh checkpoint under the new epoch and
  physically prunes every older envelope from the relay, so pre-rotation
  ciphertext no longer exists on the server. Keep a backup before retiring.
- **Traffic analysis protection** (optional, per device) pads sealed envelopes
  with random bytes into 256 B / 1 KiB / 4 KiB / 16 KiB size buckets so exact
  note lengths are hidden at the cost of extra bandwidth and storage.

Flutter owners manage the active workspace from **Workspaces → Members & keys**. Invitations seal every retained epoch to the recipient, rotation refetches and adopts the fresh keyring into the live sync engine before authoring the same key-free marker through the outbox, and member removal requires confirmation. Open a workspace before administering it. Workspace switches wait for the previous pull to settle before replacing key custody. Owners can also permanently delete a workspace with confirmation; local key custody and an active selection are cleared after deletion. Per-device envelope padding is available from the same native sheet and persists across restarts and key rotations. Old-key retirement is also native: the client syncs first, refuses a missing or stale-epoch checkpoint, and only then prunes covered relay history after confirmation.

Two honest boundaries:

- **History written before keying was retired.** Pre-E2EE plaintext logs and
  the one-time plaintext history migrator (`scripts/migrate-e2ee.mts`) are
  retired with the E2EE-only cutover: the relay accepts only `$e`-sealed
  envelopes, and this codebase no longer reads pre-E2EE backups.
- **Losing the password loses the content.** There is no backdoor: recovery
  codes (Settings → Account) are the only account-recovery path.

One active-attacker defense worth naming: the password proves you know the
secret, but a malicious server could in theory serve you a *different* wrapped
master key and hope you don't notice. Notees notices — the account master key's
fingerprint pins on your device at first sign-in, and your X25519 public key
is visible and copyable from Settings → Security for out-of-band comparison.
A later sign-in whose master fingerprint differs is refused before any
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
pnpm --filter @notees/server exec tsx ../../scripts/gates/verify-e2ee-wire.mts \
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
- The server has **no content routes at all** (`/api/classes`,
  `/api/objects…`, `/api/properties/:id/values`, `/api/search` all answer
  **404**), and no derived workspace database on disk — only `relay.db`
  (ciphertext envelopes + coordination rows), sealed snapshots, and sealed
  CAS blobs.
- `POST /api/relay/v2/batch` with a plaintext payload answers **422**, and
  `POST /api/relay/v2/catch-up` returns envelopes whose `payload` is always
  the reserved `{"$e": {"iv": …, "ct": …}}` slot — never a readable
  operation.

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

### Known-answer vectors

`packages/protocol/test-vectors/e2ee.json` pins the seal byte-for-byte:
fixed keys, IVs, and AADs with their committed ciphertexts (the slot's `ct`
is `tag(16) ‖ ct`; key wraps are `iv(12) ‖ tag(16) ‖ ct`). An independent
implementation that reproduces the ciphertext from the plaintext has a
working, compatible encryptor — no source reading required. The vectors are
covered by `packages/protocol/test/e2ee-vectors.test.ts`; a vector change is
a wire change. The `sealedKeyWrap` vector in `e2ee.json` pins the X25519 +
HKDF-SHA256 + AES-256-GCM member wrap byte-for-byte across TypeScript and
Flutter, while `packages/protocol/fixtures/envelope-encrypted-mixed-epochs.json`
pins replay across multiple workspace key epochs.
