"""E2EE crypto primitives — the GTK port of ``packages/protocol/src/crypto.ts ``.

Both halves of the reference module now live here: the decrypt paths (the
``{"$e": {iv, ct}} `` envelope payload slot) and the custody half (the scrypt
KDF record, master/workspace key wrap, envelope/bytes encryption). Formats
match the server-side groundwork in ``apps/server/src/auth.ts ``: wrapped keys
and verifiers are ``base64url(iv ‖ tag ‖ ct) `` / ``base64url(HMAC-SHA256(...)) ``.

CAS asset bytes (contract, shared byte-for-byte with the TS and
Flutter ports — cross-client asset sharing depends on it):
- stored bytes = ``tag(16) ‖ ct `` — TAG FIRST, same order as the payload
  slot's ``ct `` field;
- the IV is EXTERNAL server metadata (the ``asset.iv `` column, b64u on the
  wire) — never part of the blob, never op-log state;
- legacy plaintext assets stay readable: an ``iv ``-absent blob (uploaded
  before E2EE) passes through unchanged, and a sealed blob opened without a
  key surfaces the caller's honest-fallback path (never a throw).

Wire formats (``tests/fixtures/wire/envelope-encrypted.json `` is the
byte-pinned contract for the slot, and its comment is authoritative):
- slot ``iv `` = base64url of the 12-byte GCM nonce;
- slot ``ct `` = base64url of ``tag(16) ‖ ct `` — TAG FIRST, unlike the
  wrapped-key record format (``iv ‖ tag ‖ ct `` in the server's auth.ts);
- plaintext payload = UTF-8 JSON of the payload object;
- GCM AAD = ``{envelope.id}.{envelope.workspaceId} ``.

Keys are raw 32-byte strings in this port (no WebCrypto ``CryptoKey ``
equivalent — ``cryptography `` takes bytes throughout). Every custody key
stays memory-only; nothing here touches disk.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import secrets
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt

from notees_gtk.core.protocol.models import MAX_KEY_EPOCH, RelayEnvelope

__all__ = [
    "GCM_NONCE_BYTES",
    "GCM_TAG_BYTES",
    "SCRYPT_DKLEN",
    "SCRYPT_N",
    "SCRYPT_P",
    "SCRYPT_R",
    "KdfRecord",
    "SealedAsset",
    "WorkspaceKeyCrypto",
    "WorkspaceKeyringCrypto",
    "b64u_decode",
    "b64u_encode",
    "create_kdf_record",
    "decrypt_asset_bytes",
    "decrypt_bytes",
    "decrypt_envelope",
    "decrypt_payload",
    "decrypt_snapshot_bytes",
    "encrypt_asset_bytes",
    "encrypt_bytes",
    "encrypt_envelope",
    "encrypt_payload",
    "encrypt_snapshot_bytes",
    "envelope_aad",
    "envelope_key_epoch",
    "generate_master_key",
    "generate_workspace_key",
    "key_verifier_of",
    "open_asset_if_sealed",
    "scrypt_key_bytes",
    "seal_asset_if_keyed",
    "snapshot_key_epoch",
    "unwrap_master_key",
    "unwrap_workspace_key",
    "wrap_workspace_key",
]

GCM_NONCE_BYTES = 12
GCM_TAG_BYTES = 16

#: scrypt minting defaults — new records are created with this triple (the
#: TS reference's ``SCRYPT_PARAMS ``); the unwrap side derives with the
#: RECORD-carried parameters instead (see ``_scrypt_params_from_record ``).
SCRYPT_N = 131072
SCRYPT_R = 8
SCRYPT_P = 1
SCRYPT_DKLEN = 32

#: The accepted window for the record-carried scrypt parameters, mirroring
#: the TS reference's ``SCRYPT_PARAM_LIMITS ``: below the floor a record is
#: weaker than the accepted minimum (fail loud rather than unwrap under a
#: weak KDF), above the ceiling a corrupted or hostile record would
#: allocate unreasonable scrypt scratch before any verifier can be checked
#: (worst case inside the window is 256 MiB).
SCRYPT_MIN_N = 2**14
SCRYPT_MAX_N = 2**18
SCRYPT_MAX_R = 8
SCRYPT_MAX_P = 4


def _scrypt_params_from_record(record: KdfRecord) -> tuple[int, int, int]:
    """The record's scrypt parameters, validated against the accepted window."""
    n, r, p = record.n, record.r, record.p
    if n < SCRYPT_MIN_N or n > SCRYPT_MAX_N or n & (n - 1):
        raise ValueError(f"unsupported scrypt N in kdf record: {n}")
    if not 1 <= r <= SCRYPT_MAX_R:
        raise ValueError(f"unsupported scrypt r in kdf record: {r}")
    if not 1 <= p <= SCRYPT_MAX_P:
        raise ValueError(f"unsupported scrypt p in kdf record: {p}")
    return n, r, p

#: The HMAC message binding a derived wrap key to its record — the verifier
#: is computed over the scrypt-DERIVED key, not the master key, so a wrong
#: password is detectable before the unwrap is attempted (auth.ts parity).
KEY_CHECK_MESSAGE = b"notees-key-check"


def b64u_encode(data: bytes) -> str:
    """Encode unpadded base64url (``b64uEncode `` in the reference crypto.ts)."""
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64u_decode(text: str) -> bytes:
    """Decode unpadded base64url (``b64uDecode `` in the reference crypto.ts)."""
    padded = text.replace("-", "+").replace("_", "/")
    return base64.b64decode(padded + "=" * (-len(padded) % 4))


# --- scrypt KDF record (password-wrapped master key, server-shape) -------------------


@dataclass(frozen=True)
class KdfRecord:
    """The password-KDF record (``KdfRecord `` in the reference crypto.ts).

    Wire shape (camelCase, exactly the server's record): ``algorithm ``
    (always ``"scrypt" ``), ``N ``, ``r ``, ``p ``, ``salt ``, ``wrappedMasterKey ``
    (b64u ``iv ‖ tag ‖ ct `` of the master key under the scrypt-derived wrap
    key), ``keyVerifier `` (b64u HMAC-SHA256 of the derived key over
    ``"notees-key-check" ``).
    """

    algorithm: str
    n: int
    r: int
    p: int
    salt: str
    wrapped_master_key: str
    key_verifier: str

    @classmethod
    def from_dict(cls, raw: Any) -> KdfRecord:
        """Validate a server/AuthResult ``kdf `` body, failing loud on drift.

        Raises:
            ValueError: The body is not a scrypt KDF record with the full
                field grammar.
        """
        if not isinstance(raw, dict):
            raise ValueError(f"malformed kdf record: expected a JSON object, got {type(raw).__name__}")
        algorithm = raw.get("algorithm")
        if algorithm != "scrypt":
            raise ValueError(f"unsupported kdf algorithm: {algorithm!r}")
        try:
            n = int(raw["N"])
            r = int(raw["r"])
            p = int(raw["p"])
            salt = raw["salt"]
            wrapped_master_key = raw["wrappedMasterKey"]
            key_verifier = raw["keyVerifier"]
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"malformed kdf record: {exc}") from exc
        for name, value in (("salt", salt), ("wrappedMasterKey", wrapped_master_key), ("keyVerifier", key_verifier)):
            if not isinstance(value, str) or not value:
                raise ValueError(f"malformed kdf record: {name} must be a non-empty string")
        return cls(algorithm=algorithm, n=n, r=r, p=p, salt=salt, wrapped_master_key=wrapped_master_key,
                    key_verifier=key_verifier)

    def to_dict(self) -> dict[str, Any]:
        """The camelCase wire body (``to_dict `` for the server round-trip)."""
        return {
            "algorithm": self.algorithm,
            "N": self.n,
            "r": self.r,
            "p": self.p,
            "salt": self.salt,
            "wrappedMasterKey": self.wrapped_master_key,
            "keyVerifier": self.key_verifier,
        }


def scrypt_key_bytes(password: str, salt: bytes, n: int = SCRYPT_N, r: int = SCRYPT_R, p: int = SCRYPT_P) -> bytes:
    """Derive the 32-byte wrap key (the minting defaults unless overridden).

    The unwrap path passes the RECORD-carried parameters (validated by
    ``_scrypt_params_from_record ``) — the record is the versioned KDF
    contract, so a future strengthening opens on every shipped client
    without a format break.
    """
    kdf = Scrypt(salt=salt, length=SCRYPT_DKLEN, n=n, r=r, p=p)
    return kdf.derive(password.encode("utf-8"))


def key_verifier_of(derived_key_bytes: bytes) -> bytes:
    """The record's verifier: HMAC-SHA256(derived wrap key, ``notees-key-check ``)."""
    return hmac.new(derived_key_bytes, KEY_CHECK_MESSAGE, hashlib.sha256).digest()


def generate_master_key() -> bytes:
    """A fresh random 32-byte master key (the ``generateMasterKey `` port)."""
    return secrets.token_bytes(SCRYPT_DKLEN)


def create_kdf_record(master_key: bytes, password: str) -> KdfRecord:
    """Wrap ``master_key `` under ``password `` into a fresh server-shape record.

    Mirrors ``createKdfRecord ``: random 16-byte salt, scrypt-derived wrap key,
    random 12-byte GCM iv; the record's ``wrappedMasterKey `` is b64u
    ``iv ‖ tag ‖ ct `` (the server's layout, NOT the payload slot's tag-first).
    """
    if len(master_key) != SCRYPT_DKLEN:
        raise ValueError(f"master key must be {SCRYPT_DKLEN} raw bytes, got {len(master_key)}")
    salt = secrets.token_bytes(16)
    derived = scrypt_key_bytes(password, salt)
    iv = secrets.token_bytes(GCM_NONCE_BYTES)
    sealed = AESGCM(derived).encrypt(iv, master_key, None)  # ct ‖ tag
    ct, tag = sealed[:-GCM_TAG_BYTES], sealed[-GCM_TAG_BYTES:]
    return KdfRecord(
        algorithm="scrypt",
        n=SCRYPT_N,
        r=SCRYPT_R,
        p=SCRYPT_P,
        salt=b64u_encode(salt),
        wrapped_master_key=b64u_encode(iv + tag + ct),
        key_verifier=b64u_encode(key_verifier_of(derived)),
    )


def unwrap_master_key(password: str, record: KdfRecord) -> bytes:
    """Open a :class:`KdfRecord`, returning the raw 32-byte master key.

    Fail fast on a wrong password: the verifier is over the derived key, so
    it is checkable (constant-time) before touching the wrapped master key
    (auth.ts parity). A verifier match with an unopenable wrap (a tampered
    record) fails loud at the GCM tag. The derivation honors the record's
    scrypt parameters — validated against the accepted window BEFORE any
    scratch is allocated.
    """
    salt = b64u_decode(record.salt)
    derived = scrypt_key_bytes(password, salt, *_scrypt_params_from_record(record))
    if not hmac.compare_digest(key_verifier_of(derived), b64u_decode(record.key_verifier)):
        raise ValueError("master-key verifier mismatch (wrong password)")
    raw = b64u_decode(record.wrapped_master_key)
    iv, tag, ct = raw[:GCM_NONCE_BYTES], raw[GCM_NONCE_BYTES:28], raw[28:]
    if not iv or len(tag) != GCM_TAG_BYTES or not ct:
        raise ValueError("malformed wrapped master key: not iv ‖ tag ‖ ct")
    try:
        return AESGCM(derived).decrypt(iv, ct + tag, None)
    except InvalidTag as exc:
        raise ValueError("master-key unwrap failed: tampered wrapped key") from exc


# --- workspace keys (master-key-wrapped) ----------------------------------------------


def _check_key_bytes(name: str, key: bytes) -> None:
    if len(key) != SCRYPT_DKLEN:
        raise ValueError(f"{name} must be {SCRYPT_DKLEN} raw bytes, got {len(key)}")


def generate_workspace_key() -> bytes:
    """A fresh random 32-byte workspace key (the ``generateWorkspaceKey `` port)."""
    return secrets.token_bytes(SCRYPT_DKLEN)


def wrap_workspace_key(master_key: bytes, workspace_key: bytes) -> str:
    """Wrap a workspace key under the master key: b64u ``iv ‖ tag ‖ ct ``.

    NOTE the byte order — the OPPOSITE of the payload slot's ``ct `` field
    (``tag ‖ ct ``): wrapped-key records carry the iv first, per the server's
    auth.ts, while payload slots omit the iv from ``ct `` and lead with the
    tag. The fixture comment is authoritative for the slot; auth.ts for this.
    """
    _check_key_bytes("master key", master_key)
    _check_key_bytes("workspace key", workspace_key)
    iv = secrets.token_bytes(GCM_NONCE_BYTES)
    sealed = AESGCM(master_key).encrypt(iv, workspace_key, None)  # ct ‖ tag
    ct, tag = sealed[:-GCM_TAG_BYTES], sealed[-GCM_TAG_BYTES:]
    return b64u_encode(iv + tag + ct)


def unwrap_workspace_key(master_key: bytes, wrapped: str) -> bytes:
    """Open :func:`wrap_workspace_key`'s record, returning the raw workspace key."""
    _check_key_bytes("master key", master_key)
    raw = b64u_decode(wrapped)
    iv, tag, ct = raw[:GCM_NONCE_BYTES], raw[GCM_NONCE_BYTES:28], raw[28:]
    if not iv or len(tag) != GCM_TAG_BYTES or not ct:
        raise ValueError("malformed wrapped workspace key: not iv ‖ tag ‖ ct")
    try:
        key = AESGCM(master_key).decrypt(iv, ct + tag, None)
    except InvalidTag as exc:
        raise ValueError("workspace-key unwrap failed: wrong master key or tampered record") from exc
    _check_key_bytes("unwrapped workspace key", key)
    return key


# --- envelope payload encryption (the {"$e": {iv, ct}} slot) -------------------------


def envelope_aad(envelope: RelayEnvelope) -> str:
    """The GCM AAD binding a payload to its envelope: ``{id}.{workspaceId} ``."""
    return f"{envelope.id}.{envelope.workspace_id}"


def decrypt_payload(workspace_key: bytes, aad: str, slot: dict[str, str]) -> dict[str, Any]:
    """Open an encrypted payload slot and return the plaintext payload object.

    ``slot `` is ``{"iv": ..., "ct": ...} `` with the tag-first ``ct `` layout.
    ``cryptography `` wants the seal back as ``ct ‖ tag `` (the WebCrypto
    layout), so the tag is moved back behind the ciphertext before decrypt.

    Raises:
        ValueError: wrong key length, malformed slot, or any GCM failure
            (wrong key, wrong AAD, tampered ciphertext, or a port that
            misread the tag-first layout as ``ct ‖ tag ``).
    """
    _check_key_bytes("workspace key", workspace_key)
    iv = b64u_decode(slot["iv"])
    raw = b64u_decode(slot["ct"])
    if len(iv) != GCM_NONCE_BYTES:
        raise ValueError(f"nonce must be {GCM_NONCE_BYTES} bytes, got {len(iv)}")
    if len(raw) <= GCM_TAG_BYTES:
        raise ValueError("sealed payload shorter than the 16-byte tag")
    tag, ct = raw[:GCM_TAG_BYTES], raw[GCM_TAG_BYTES:]
    try:
        plain = AESGCM(workspace_key).decrypt(iv, ct + tag, aad.encode("utf-8"))
    except InvalidTag as exc:
        raise ValueError(
            "payload decryption failed: wrong key, wrong AAD, or tampered ciphertext",
        ) from exc
    payload: dict[str, Any] = json.loads(plain.decode("utf-8"))
    return payload


def encrypt_payload(workspace_key: bytes, aad: str, payload: dict[str, Any]) -> dict[str, Any]:
    """Seal a payload object into the ``{"$e": {iv, ct}} `` slot (tag-first ``ct ``).

    The exact inverse of :func:`decrypt_payload`: UTF-8 JSON of the payload
    object, GCM AAD bound to the envelope, and the slot's ``ct `` field is
    b64u ``tag(16) ‖ ct `` — the payload slot leads with the tag (no iv inside
    ``ct ``), unlike the wrapped-key record's ``iv ‖ tag ‖ ct ``.
    """
    _check_key_bytes("workspace key", workspace_key)
    iv = secrets.token_bytes(GCM_NONCE_BYTES)
    # Compact separators — byte parity with the reference's JSON.stringify.
    sealed = AESGCM(workspace_key).encrypt(
        iv, json.dumps(payload, separators=(",", ":")).encode("utf-8"), aad.encode("utf-8")
    )
    ct, tag = sealed[:-GCM_TAG_BYTES], sealed[-GCM_TAG_BYTES:]
    return {"$e": {"iv": b64u_encode(iv), "ct": b64u_encode(tag + ct)}}


def _checked_key_epoch(key_epoch: Any) -> int:
    if type(key_epoch) is not int or not 0 <= key_epoch <= MAX_KEY_EPOCH:
        raise ValueError(f"keyEpoch must be a nonnegative safe integer: {key_epoch}")
    return key_epoch


def envelope_key_epoch(envelope: RelayEnvelope) -> int:
    """Return the envelope's key epoch, with absent metadata meaning epoch 0."""
    if envelope.key_epoch is None:
        return 0
    return _checked_key_epoch(envelope.key_epoch)


def encrypt_envelope(
    workspace_key: bytes,
    envelope: RelayEnvelope,
    key_epoch: int | None = None,
) -> RelayEnvelope:
    """Seal an envelope's payload, optionally stamping its workspace key epoch.

    Mirrors ``encryptEnvelope `` in the reference crypto.ts. Omitting the epoch
    preserves the envelope's existing metadata and the legacy ciphertext form.
    """
    slot = encrypt_payload(workspace_key, envelope_aad(envelope), envelope.payload)
    if key_epoch is None:
        return envelope.model_copy(update={"payload": slot})
    return envelope.model_copy(update={"payload": slot, "key_epoch": _checked_key_epoch(key_epoch)})


def decrypt_envelope(workspace_key: bytes, envelope: RelayEnvelope) -> RelayEnvelope:
    """Open an envelope's payload; plaintext envelopes pass through unchanged.

    Mirrors ``decryptEnvelope `` in the reference crypto.ts (the
    ``isEncryptedPayload `` passthrough gate).
    """
    if "$e" not in envelope.payload:
        return envelope
    envelope_key_epoch(envelope)
    opened = decrypt_payload(workspace_key, envelope_aad(envelope), envelope.payload["$e"])
    return envelope.model_copy(update={"payload": opened})


# --- byte encryption (snapshot blobs) --------------------------------------------------


def encrypt_bytes(workspace_key: bytes, data: bytes) -> bytes:
    """Seal a snapshot blob: ``iv ‖ tag ‖ ct `` (the wrapped-key record layout)."""
    _check_key_bytes("workspace key", workspace_key)
    iv = secrets.token_bytes(GCM_NONCE_BYTES)
    sealed = AESGCM(workspace_key).encrypt(iv, data, None)  # ct ‖ tag
    ct, tag = sealed[:-GCM_TAG_BYTES], sealed[-GCM_TAG_BYTES:]
    return iv + tag + ct


def decrypt_bytes(workspace_key: bytes, data: bytes) -> bytes:
    """Open :func:`encrypt_bytes`'s blob (``iv ‖ tag ‖ ct `` back to plaintext)."""
    _check_key_bytes("workspace key", workspace_key)
    iv, tag, ct = data[:GCM_NONCE_BYTES], data[GCM_NONCE_BYTES:28], data[28:]
    if not iv or len(tag) != GCM_TAG_BYTES or not ct:
        raise ValueError("malformed sealed bytes: not iv ‖ tag ‖ ct")
    try:
        return AESGCM(workspace_key).decrypt(iv, ct + tag, None)
    except InvalidTag as exc:
        raise ValueError("byte decryption failed: wrong key or tampered blob") from exc


_SNAPSHOT_EPOCH_PREFIX = b"notees-key-epoch:"
_SNAPSHOT_EPOCH_HEADER = re.compile(rb"notees-key-epoch:v1:(0|[1-9][0-9]*)\n")


def _snapshot_epoch_header(data: bytes) -> tuple[int, int]:
    if not data.startswith(_SNAPSHOT_EPOCH_PREFIX):
        return 0, 0
    newline = data.find(b"\n", len(_SNAPSHOT_EPOCH_PREFIX))
    if newline < 0 or newline > 80:
        raise ValueError("malformed snapshot key-epoch header")
    match = _SNAPSHOT_EPOCH_HEADER.fullmatch(data[: newline + 1])
    if match is None:
        raise ValueError("unsupported snapshot key-epoch header")
    key_epoch = int(match.group(1))
    if key_epoch > MAX_KEY_EPOCH:
        raise ValueError("snapshot keyEpoch exceeds the safe integer range")
    return key_epoch, newline + 1


def snapshot_key_epoch(data: bytes) -> int:
    """Read a sealed snapshot's epoch; an unprefixed legacy seal is epoch 0."""
    key_epoch, _offset = _snapshot_epoch_header(data)
    return key_epoch


def encrypt_snapshot_bytes(workspace_key: bytes, data: bytes, key_epoch: int) -> bytes:
    """Seal snapshot bytes, prefixing nonzero epochs outside the legacy seal."""
    checked_epoch = _checked_key_epoch(key_epoch)
    sealed = encrypt_bytes(workspace_key, data)
    if checked_epoch == 0:
        return sealed
    return f"notees-key-epoch:v1:{checked_epoch}\n".encode("ascii") + sealed


def decrypt_snapshot_bytes(workspace_key: bytes, data: bytes) -> bytes:
    """Open a legacy or epoch-prefixed snapshot without changing its AEAD inputs."""
    _key_epoch, ciphertext_offset = _snapshot_epoch_header(data)
    return decrypt_bytes(workspace_key, data[ciphertext_offset:])


# --- CAS asset bytes (external IV, tag-first blob) ----------------------------


@dataclass(frozen=True)
class SealedAsset:
    """The seal of one asset upload (the ``encryptAssetBytes `` return shape).

    ``iv `` is the random 12-byte GCM nonce — EXTERNAL to the blob, carried as
    server-side asset metadata (b64u on the wire, the ``asset.iv `` column);
    ``blob `` is what CAS stores and dedupes on, ``tag(16) ‖ ct ``.
    """

    iv: bytes
    blob: bytes


def encrypt_asset_bytes(workspace_key: bytes, data: bytes) -> SealedAsset:
    """Seal CAS asset bytes for upload (the ``encryptAssetBytes `` port).

    The blob layout is ``tag(16) ‖ ct `` — tag first, exactly like the payload
    slot's ``ct `` field and unlike :func:`encrypt_bytes`' snapshot layout
    (``iv ‖ tag ‖ ct ``). The IV never enters the blob: it rides the upload
    multipart + the server's ``asset.iv `` metadata column instead.
    """
    _check_key_bytes("workspace key", workspace_key)
    iv = secrets.token_bytes(GCM_NONCE_BYTES)
    sealed = AESGCM(workspace_key).encrypt(iv, data, None)  # ct ‖ tag
    ct, tag = sealed[:-GCM_TAG_BYTES], sealed[-GCM_TAG_BYTES:]
    return SealedAsset(iv=iv, blob=tag + ct)


def decrypt_asset_bytes(workspace_key: bytes, iv: bytes, blob: bytes) -> bytes:
    """Open :func:`encrypt_asset_bytes`'s seal (tag-first blob, external IV).

    Raises:
        ValueError: wrong key length, malformed IV/blob, or any GCM failure
            (wrong key or tampered ciphertext — an honest error the caller
            surfaces, never a corrupted render).
    """
    _check_key_bytes("workspace key", workspace_key)
    if len(iv) != GCM_NONCE_BYTES:
        raise ValueError(f"asset iv must be {GCM_NONCE_BYTES} bytes, got {len(iv)}")
    if len(blob) < GCM_TAG_BYTES:
        raise ValueError("sealed asset shorter than the 16-byte tag")
    tag, ct = blob[:GCM_TAG_BYTES], blob[GCM_TAG_BYTES:]
    try:
        return AESGCM(workspace_key).decrypt(iv, ct + tag, None)
    except InvalidTag as exc:
        raise ValueError("asset decryption failed: wrong key or tampered blob") from exc


def seal_asset_if_keyed(workspace_key: bytes | None, data: bytes) -> tuple[bytes, str | None]:
    """Encrypt-at-upload boundary (the ``sealAssetIfKeyed `` port).

    Keyed ⇒ the sealed blob + b64u iv for the multipart ``iv `` field. Keyless
    (a locked/API-key session with no workspace key) is legal: the bytes pass
    through plaintext and the iv stays ``None `` — the server sniffs and stores
    ``asset.iv NULL `` exactly as an unkeyed client always has.
    """
    if workspace_key is None:
        return data, None
    sealed = encrypt_asset_bytes(workspace_key, data)
    return sealed.blob, b64u_encode(sealed.iv)


def open_asset_if_sealed(workspace_key: bytes | None, iv: str | None, blob: bytes) -> bytes | None:
    """Decrypt-at-download boundary (the ``openAssetIfSealed `` port).

    Plaintext asset (``iv is None `` — a legacy pre-E2EE upload) ⇒ the blob
    passes through. Sealed asset ⇒ the opened bytes (a GCM failure raises
    :class:`ValueError` — the caller's honest-error surface, never a
    corrupted render). A sealed asset with no key available (a session whose
    key never resolved — the UI's locked state) ⇒ ``None `` — the caller shows
    its existing asset error/fallback UI; this function never throws in that
    case.
    """
    if iv is None:
        return blob
    if workspace_key is None:
        return None
    return decrypt_asset_bytes(workspace_key, b64u_decode(iv), blob)


# --- engine provider (the sync ``EnvelopeCrypto `` surface) ----------------------------


@dataclass(frozen=True)
class WorkspaceKeyCrypto:
    """The engine's E2EE provider closed over a raw workspace key.

    The GTK shape of the TS ``EnvelopeCrypto `` (``packages/sync ``): the sync
    engine is key-agnostic and drives this surface — encrypt/decrypt envelope
    at the push/apply boundaries, seal/open snapshot bytes. Immutable; the
    client swaps providers via ``SyncEngine.set_crypto ``.
    """

    workspace_key: bytes

    def __post_init__(self) -> None:
        _check_key_bytes("workspace key", self.workspace_key)

    def encrypt_envelope(self, envelope: RelayEnvelope) -> RelayEnvelope:
        return encrypt_envelope(self.workspace_key, envelope)

    def decrypt_envelope(self, envelope: RelayEnvelope) -> RelayEnvelope:
        return decrypt_envelope(self.workspace_key, envelope)

    def encrypt_bytes(self, data: bytes) -> bytes:
        return encrypt_bytes(self.workspace_key, data)

    def decrypt_bytes(self, data: bytes) -> bytes:
        return decrypt_bytes(self.workspace_key, data)


@dataclass(frozen=True)
class WorkspaceKeyringCrypto:
    """Epoch-aware engine provider backed by independent workspace keys.

    New envelopes and snapshots use ``current_epoch``; replay selects each
    ciphertext's own epoch. The four-method surface is the existing sync
    engine's ``EnvelopeCrypto`` protocol (``keyringCryptoProvider`` parity).
    """

    keys: Mapping[int, bytes]
    current_epoch: int

    def __post_init__(self) -> None:
        _checked_key_epoch(self.current_epoch)
        for key_epoch, key in self.keys.items():
            _checked_key_epoch(key_epoch)
            _check_key_bytes(f"workspace key for epoch {key_epoch}", key)

    def _key_for_epoch(self, key_epoch: int) -> bytes:
        checked_epoch = _checked_key_epoch(key_epoch)
        try:
            return self.keys[checked_epoch]
        except KeyError as exc:
            raise ValueError(f"missing workspace key for epoch {checked_epoch}") from exc

    def encrypt_envelope(self, envelope: RelayEnvelope) -> RelayEnvelope:
        key_epoch = self.current_epoch
        return encrypt_envelope(self._key_for_epoch(key_epoch), envelope, key_epoch)

    def decrypt_envelope(self, envelope: RelayEnvelope) -> RelayEnvelope:
        if "$e" not in envelope.payload:
            return envelope
        return decrypt_envelope(self._key_for_epoch(envelope_key_epoch(envelope)), envelope)

    def encrypt_bytes(self, data: bytes) -> bytes:
        key_epoch = self.current_epoch
        return encrypt_snapshot_bytes(self._key_for_epoch(key_epoch), data, key_epoch)

    def decrypt_bytes(self, data: bytes) -> bytes:
        return decrypt_snapshot_bytes(self._key_for_epoch(snapshot_key_epoch(data)), data)
