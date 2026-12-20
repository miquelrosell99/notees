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
- plaintext = UTF-8 JSON of the inner v4 record (``InnerEnvelopeV4 `` + optional ``pad ``);
- GCM AAD = ``{id}.{workspaceId}.{keyEpoch}.{keyId ?? ""} ``.

Keys are raw 32-byte strings in this port (no WebCrypto ``CryptoKey ``
equivalent — ``cryptography `` takes bytes throughout). Every custody key
stays memory-only; nothing here touches disk.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
from dataclasses import dataclass, field
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt

from notees_gtk.core.protocol.clock import Hlc
from notees_gtk.core.protocol.models import PROTOCOL_VERSION, InnerEnvelopeV4, RelayEnvelope, WireEnvelope

__all__ = [
    "GCM_NONCE_BYTES",
    "GCM_TAG_BYTES",
    "PADDING_BUCKET_SIZES",
    "SCRYPT_DKLEN",
    "SCRYPT_N",
    "SCRYPT_P",
    "SCRYPT_R",
    "SEALED_KEY_INFO",
    "SEALED_KEY_RAW_BYTES",
    "KeyDistributionKeypair",
    "KdfRecord",
    "KeyringCrypto",
    "SealedAsset",
    "WorkspaceKeyCrypto",
    "WorkspaceKeyring",
    "b64u_decode",
    "b64u_encode",
    "create_kdf_record",
    "decrypt_asset_bytes",
    "decrypt_bytes",
    "decrypt_envelope",
    "decrypt_payload",
    "derive_subtree_write_token",
    "encrypt_asset_bytes",
    "encrypt_bytes",
    "encrypt_envelope",
    "encrypt_payload",
    "envelope_aad",
    "generate_key_distribution_keypair",
    "generate_master_key",
    "master_key_fp",
    "generate_subtree_key_bytes",
    "generate_workspace_key",
    "generate_write_capability_token",
    "key_verifier_of",
    "keyring_from_wraps",
    "open_asset_if_sealed",
    "open_sealed_key",
    "pad_inner_envelope",
    "public_key_from_private",
    "scrypt_key_bytes",
    "seal_asset_if_keyed",
    "seal_key_for_public_key",
    "subtree_key_id_of",
    "unwrap_master_key",
    "unwrap_workspace_key",
    "wrap_workspace_key",
    "write_capability_hash_of",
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
    key_fp: str | None = None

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
        return cls(
            algorithm=algorithm,
            n=n,
            r=r,
            p=p,
            salt=salt,
            wrapped_master_key=wrapped_master_key,
            key_verifier=key_verifier,
            key_fp=raw.get("keyFp") if isinstance(raw.get("keyFp"), str) else None,
        )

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
            **({"keyFp": self.key_fp} if self.key_fp is not None else {}),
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


def master_key_fp(master_key: bytes) -> str:
    """Return the non-secret fingerprint used for key-continuity checks."""
    return b64u_encode(hmac.new(master_key, b"notees-key-fp", hashlib.sha256).digest())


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
        key_fp=master_key_fp(master_key),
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


def envelope_aad(envelope: WireEnvelope | RelayEnvelope) -> str:
    """The v4 GCM AAD: ``{id}.{workspaceId}.{keyEpoch}.{keyId ?? ""} ``."""
    return f"{envelope.id}.{envelope.workspace_id}.{envelope.key_epoch}.{envelope.key_id or ''}"


PADDING_BUCKET_SIZES = (256, 1024, 4096, 16384)


def _json_bytes(value: dict[str, Any]) -> bytes:
    """Compact UTF-8 JSON matching JS ``JSON.stringify`` (literal non-ASCII)."""
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def pad_inner_envelope(inner: dict[str, Any], bucket_size: int) -> dict[str, Any]:
    """Pad ``inner `` with random ``pad `` so its JSON reaches a bucket multiple.

    Exact port of ``padInnerEnvelope `` in crypto.ts: ``bucket_size <= 0 ``
    leaves ``inner `` untouched; otherwise the target is
    ``ceil((base + 10) / bucket) * bucket `` bytes (10 = ``,\"pad\":\"\" ``).
    """
    if bucket_size <= 0:
        return inner
    base = len(_json_bytes(inner))
    target = ((base + 10 + bucket_size - 1) // bucket_size) * bucket_size
    raw_pad_bytes = max(1, ((target - base - 10) * 3 + 3) // 4)
    return {**inner, "pad": b64u_encode(secrets.token_bytes(raw_pad_bytes))}


def generate_subtree_key_bytes() -> bytes:
    """Fresh random 256-bit subtree key."""
    return secrets.token_bytes(32)


def subtree_key_id_of(subtree_key_bytes: bytes) -> str:
    """Public routing id of a subtree key: ``b64u(SHA-256(key))[0..32] ``."""
    _check_key_bytes("subtree key", subtree_key_bytes)
    return b64u_encode(hashlib.sha256(subtree_key_bytes).digest())[:32]


def generate_write_capability_token() -> bytes:
    """Fresh random 256-bit bearer write-capability token."""
    return secrets.token_bytes(32)


def write_capability_hash_of(token_bytes: bytes) -> str:
    """Server-stored hash of a write-capability token: ``b64u(SHA-256(token)) ``."""
    _check_key_bytes("write capability token", token_bytes)
    return b64u_encode(hashlib.sha256(token_bytes).digest())


def derive_subtree_write_token(subtree_key_bytes: bytes) -> bytes:
    """Derive the 32-byte bearer write token from the subtree key (HMAC-SHA256)."""
    _check_key_bytes("subtree key", subtree_key_bytes)
    return hmac.new(subtree_key_bytes, b"notees-subtree-write-token-v1", hashlib.sha256).digest()


SEALED_KEY_INFO = b"notees-sealed-key-v1"
SEALED_KEY_RAW_BYTES = 32 + 12 + 16 + 32


@dataclass(frozen=True)
class KeyDistributionKeypair:
    """Raw 32-byte X25519 account key-distribution keypair."""

    public_key: bytes
    private_key: bytes


def public_key_from_private(private_key_seed: bytes) -> bytes:
    """Derive the raw 32-byte X25519 public key from a raw 32-byte seed."""
    _check_key_bytes("X25519 private seed", private_key_seed)
    return X25519PrivateKey.from_private_bytes(private_key_seed).public_key().public_bytes_raw()


def generate_key_distribution_keypair() -> KeyDistributionKeypair:
    """Mint a fresh X25519 account key-distribution keypair (raw 32-byte keys)."""
    priv = X25519PrivateKey.generate()
    seed = priv.private_bytes_raw()
    return KeyDistributionKeypair(public_key=public_key_from_private(seed), private_key=seed)


def _sealed_wrap_key(shared: bytes, salt: bytes) -> bytes:
    return HKDF(algorithm=SHA256(), length=32, salt=salt, info=SEALED_KEY_INFO).derive(shared)


def seal_key_for_public_key(
    recipient_public_key: bytes,
    key_bytes: bytes,
    *,
    ephemeral_private_key: bytes | None = None,
    iv: bytes | None = None,
) -> str:
    """Seal 32 key bytes to a recipient's X25519 public key.

    Layout (92 raw bytes): ``b64u(ephemeralPublic(32) ‖ iv(12) ‖ tag(16) ‖ ct(32)) ``.
    ``ephemeral_private_key `` / ``iv `` exist for deterministic known-answer
    vectors; production callers omit them.
    """
    _check_key_bytes("recipient public key", recipient_public_key)
    _check_key_bytes("sealed key", key_bytes)
    recipient_pub = X25519PublicKey.from_public_bytes(recipient_public_key)
    eph_priv = X25519PrivateKey.from_private_bytes(ephemeral_private_key or secrets.token_bytes(32))
    eph_public = eph_priv.public_key().public_bytes_raw()
    wrap_key = _sealed_wrap_key(eph_priv.exchange(recipient_pub), eph_public + recipient_public_key)
    nonce = iv or secrets.token_bytes(GCM_NONCE_BYTES)
    sealed = AESGCM(wrap_key).encrypt(nonce, key_bytes, recipient_public_key)
    ct, tag = sealed[:-GCM_TAG_BYTES], sealed[-GCM_TAG_BYTES:]
    return b64u_encode(eph_public + nonce + tag + ct)


def open_sealed_key(recipient_private_key: bytes, sealed_text: str) -> bytes:
    """Open a :func:`seal_key_for_public_key` wrap with the recipient's raw 32-byte X25519 seed."""
    _check_key_bytes("X25519 private seed", recipient_private_key)
    raw = b64u_decode(sealed_text)
    if len(raw) != SEALED_KEY_RAW_BYTES:
        raise ValueError(f"malformed sealed key: expected {SEALED_KEY_RAW_BYTES} bytes, got {len(raw)}")
    eph_public = raw[:32]
    iv, tag, ct = raw[32:44], raw[44:60], raw[60:]
    priv = X25519PrivateKey.from_private_bytes(recipient_private_key)
    recipient_public = priv.public_key().public_bytes_raw()
    shared = priv.exchange(X25519PublicKey.from_public_bytes(eph_public))
    wrap_key = _sealed_wrap_key(shared, eph_public + recipient_public)
    try:
        opened = AESGCM(wrap_key).decrypt(iv, ct + tag, recipient_public)
    except InvalidTag as exc:
        raise ValueError("sealed key decryption failed") from exc
    _check_key_bytes("opened sealed key", opened)
    return opened


def keyring_from_wraps(
    master_key: bytes,
    active_epoch: int,
    wraps: list[dict[str, Any]],
    *,
    private_seed: bytes | None = None,
    padding_bucket: int = 0,
) -> KeyringCrypto:
    """Open a member's ``GET /workspaces/:id/keys `` rows into a :class:`KeyringCrypto`.

    92-byte wraps open with ``private_seed `` (X25519); 60-byte wraps open
    directly under ``master_key ``. Fails loud when the active epoch is absent.
    """
    epoch_keys: dict[int, bytes] = {}
    for row in wraps:
        epoch = int(row["epoch"])
        wrapped = str(row["wrappedKey"])
        if len(b64u_decode(wrapped)) == SEALED_KEY_RAW_BYTES:
            if private_seed is None:
                raise ValueError(f"workspace key epoch {epoch} is X25519-sealed but no account keypair is available")
            epoch_keys[epoch] = open_sealed_key(private_seed, wrapped)
        else:
            epoch_keys[epoch] = unwrap_workspace_key(master_key, wrapped)
    if active_epoch not in epoch_keys:
        raise ValueError(f"workspace active key epoch {active_epoch} is missing from this member's keyring")
    return KeyringCrypto(
        WorkspaceKeyring(active_epoch=active_epoch, epoch_keys=epoch_keys, padding_bucket=padding_bucket)
    )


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
    sealed = AESGCM(workspace_key).encrypt(iv, _json_bytes(payload), aad.encode("utf-8"))
    ct, tag = sealed[:-GCM_TAG_BYTES], sealed[-GCM_TAG_BYTES:]
    return {"$e": {"iv": b64u_encode(iv), "ct": b64u_encode(tag + ct)}}


def encrypt_envelope(
    workspace_key: bytes,
    envelope: RelayEnvelope,
    *,
    padding_bucket: int = 0,
    key_epoch: int | None = None,
) -> WireEnvelope:
    """Seal a local v4 envelope into the clear wire stub (``encryptEnvelope `` port).

    Only ``{ id, protocolVersion: 4, workspaceId, keyEpoch, keyId?, payload: { $e } } ``
    stays clear; actor, device, client, HLC, timestamp, opType, affectedNodeIds,
    and payload seal inside ``$e `` (optionally bucket-padded).
    """
    epoch = envelope.key_epoch if key_epoch is None else key_epoch
    stub_data: dict[str, Any] = {
        "id": envelope.id,
        "protocolVersion": PROTOCOL_VERSION,
        "workspaceId": envelope.workspace_id,
        "keyEpoch": epoch,
        "payload": {"$e": {"iv": "", "ct": ""}},
    }
    if envelope.key_id is not None:
        stub_data["keyId"] = envelope.key_id
    stub = WireEnvelope.model_validate(stub_data)
    inner = pad_inner_envelope(
        envelope.to_inner().model_dump(mode="json", by_alias=True, exclude_none=True),
        padding_bucket,
    )
    slot = encrypt_payload(workspace_key, envelope_aad(stub), inner)
    return stub.model_copy(update={"payload": slot})


def decrypt_envelope(workspace_key: bytes, wire: WireEnvelope) -> RelayEnvelope:
    """Open a sealed v4 wire stub back into the flat local envelope.

    Plaintext payloads, v3 stubs, and malformed inner records fail loud.
    """
    parsed = wire if isinstance(wire, WireEnvelope) else WireEnvelope.model_validate(wire)
    if "$e" not in parsed.payload:
        raise ValueError(f"refusing plaintext envelope {parsed.id} on the E2EE wire")
    opened = decrypt_payload(workspace_key, envelope_aad(parsed), parsed.payload["$e"])
    return RelayEnvelope.from_wire(parsed, InnerEnvelopeV4.model_validate(opened))


def decrypt_legacy_envelope(workspace_key: bytes, legacy: dict[str, Any]) -> RelayEnvelope:
    """Open an archived pre-v4 envelope (``POST /legacy-catch-up``) under the legacy ``<id>.<workspaceId>`` AAD.

    Pre-E2EE plaintext payloads pass through so the member client re-seals them
    into the v4 E2EE checkpoint (lockstep with ``decryptLegacyEnvelope`` in TS).
    """
    raw_payload = legacy["payload"]
    if isinstance(raw_payload, dict) and "$e" in raw_payload:
        aad = f"{legacy['id']}.{legacy['workspaceId']}"
        payload = decrypt_payload(workspace_key, aad, raw_payload["$e"])
    else:
        payload = dict(raw_payload)
    return RelayEnvelope.model_validate(
        {
            "id": str(legacy["id"]),
            "protocolVersion": PROTOCOL_VERSION,
            "workspaceId": str(legacy["workspaceId"]),
            "keyEpoch": int(legacy.get("keyEpoch") or 0),
            "actorId": str(legacy["actorId"]),
            "deviceId": str(legacy["deviceId"]),
            **({"client": legacy["client"]} if legacy.get("client") is not None else {}),
            "hlc": Hlc.model_validate(legacy["hlc"]),
            "affectedNodeIds": list(legacy.get("affectedNodeIds") or []),
            "opType": str(legacy["opType"]),
            "timestamp": legacy["timestamp"],
            "payload": payload,
        }
    )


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


@dataclass(frozen=True)
class EpochSealedAsset:
    """An asset seal paired with the workspace key epoch that sealed it."""

    sealed: SealedAsset
    key_epoch: int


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


def seal_asset_if_keyed(workspace_key: bytes, data: bytes) -> tuple[bytes, str]:
    """Encrypt-at-upload boundary (E2EE-only — the ``sealAssetBytes `` port).

    Always seals under the workspace key and returns ``(tag ‖ ct blob, b64u iv) ``.
    A missing key (``None ``) raises :class:`ValueError` — uploads never fall
    back to plaintext.
    """
    if workspace_key is None:
        raise ValueError("workspace key required to seal asset uploads — E2EE is the only mode")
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
class WorkspaceKeyring:
    """Epoch keys + optional subtree capability keys held by one device."""

    active_epoch: int
    epoch_keys: dict[int, bytes]
    subtree_keys: dict[str, bytes] = field(default_factory=dict)
    write_capabilities: dict[str, str] = field(default_factory=dict)
    padding_bucket: int = 0

    def __post_init__(self) -> None:
        for key in self.epoch_keys.values():
            _check_key_bytes("workspace key", key)
        for key in self.subtree_keys.values():
            _check_key_bytes("subtree key", key)
        if self.active_epoch not in self.epoch_keys:
            raise ValueError(f"active epoch {self.active_epoch} is missing from epoch_keys")


@dataclass(frozen=True)
class KeyringCrypto:
    """The engine's E2EE provider closed over a :class:`WorkspaceKeyring`.

    Outgoing envelopes + snapshots seal under ``active_epoch ``; incoming
    envelopes select the key by ``keyId `` (subtree) or ``keyEpoch `` (epoch).
    """

    keyring: WorkspaceKeyring

    @property
    def active_epoch(self) -> int:
        return self.keyring.active_epoch

    def encrypt_envelope(self, envelope: RelayEnvelope) -> WireEnvelope:
        key = (
            self._subtree_key(envelope.key_id)
            if envelope.key_id is not None
            else self._epoch_key(self.keyring.active_epoch)
        )
        return encrypt_envelope(key, envelope, padding_bucket=self.keyring.padding_bucket, key_epoch=self.keyring.active_epoch)

    def decrypt_envelope(self, wire: WireEnvelope | dict[str, Any]) -> RelayEnvelope:
        parsed = wire if isinstance(wire, WireEnvelope) else WireEnvelope.model_validate(wire)
        key = (
            self._subtree_key(parsed.key_id)
            if parsed.key_id is not None
            else self._epoch_key(parsed.key_epoch)
        )
        return decrypt_envelope(key, parsed)

    def decrypt_legacy_envelope(self, legacy: dict[str, Any]) -> RelayEnvelope:
        return decrypt_legacy_envelope(self._epoch_key(int(legacy.get("keyEpoch") or 0)), legacy)

    def encrypt_bytes(self, data: bytes) -> bytes:
        return encrypt_bytes(self._epoch_key(self.keyring.active_epoch), data)

    def decrypt_bytes(self, data: bytes, key_epoch: int | None = None) -> bytes:
        return decrypt_bytes(self._epoch_key(self.keyring.active_epoch if key_epoch is None else key_epoch), data)

    def _epoch_key(self, epoch: int) -> bytes:
        key = self.keyring.epoch_keys.get(epoch)
        if key is None:
            raise ValueError(f"workspace key epoch {epoch} is not in this device's keyring")
        return key

    def _subtree_key(self, key_id: str) -> bytes:
        key = self.keyring.subtree_keys.get(key_id)
        if key is None:
            raise ValueError(f"subtree key {key_id} is not in this device's keyring")
        return key

    def write_capability_for(self, key_id: str) -> str | None:
        """Bearer write-capability token for a subtree keyId (restricted writers)."""
        return self.keyring.write_capabilities.get(key_id)

    def seal_asset(self, data: bytes) -> EpochSealedAsset:
        """Seal CAS asset bytes under the active epoch, reporting that epoch."""
        return EpochSealedAsset(
            sealed=encrypt_asset_bytes(self._epoch_key(self.keyring.active_epoch), data),
            key_epoch=self.keyring.active_epoch,
        )

    def open_asset(self, iv: bytes, blob: bytes, key_epoch: int | None = None) -> bytes:
        """Open CAS asset bytes under their declared epoch (never substituting the active key)."""
        return decrypt_asset_bytes(self._epoch_key(self.keyring.active_epoch if key_epoch is None else key_epoch), iv, blob)


@dataclass(frozen=True)
class WorkspaceKeyCrypto:
    """Single-epoch :class:`KeyringCrypto` (epoch 0 unless ``active_epoch `` is given)."""

    workspace_key: bytes
    active_epoch: int = 0
    padding_bucket: int = 0

    def __post_init__(self) -> None:
        _check_key_bytes("workspace key", self.workspace_key)

    def _provider(self) -> KeyringCrypto:
        return KeyringCrypto(
            WorkspaceKeyring(
                active_epoch=self.active_epoch,
                epoch_keys={self.active_epoch: self.workspace_key},
                padding_bucket=self.padding_bucket,
            )
        )

    @property
    def keyring(self) -> WorkspaceKeyring:
        return self._provider().keyring

    def encrypt_envelope(self, envelope: RelayEnvelope) -> WireEnvelope:
        return self._provider().encrypt_envelope(envelope)

    def decrypt_envelope(self, wire: WireEnvelope) -> RelayEnvelope:
        return self._provider().decrypt_envelope(wire)

    def decrypt_legacy_envelope(self, legacy: dict[str, Any]) -> RelayEnvelope:
        return self._provider().decrypt_legacy_envelope(legacy)

    def encrypt_bytes(self, data: bytes) -> bytes:
        return encrypt_bytes(self.workspace_key, data)

    def decrypt_bytes(self, data: bytes, key_epoch: int | None = None) -> bytes:
        if key_epoch is not None and key_epoch != self.active_epoch:
            raise ValueError(f"workspace key epoch {key_epoch} is not in this device's keyring")
        return decrypt_bytes(self.workspace_key, data)

    def seal_asset(self, data: bytes) -> EpochSealedAsset:
        return self._provider().seal_asset(data)

    def open_asset(self, iv: bytes, blob: bytes, key_epoch: int | None = None) -> bytes:
        return self._provider().open_asset(iv, blob, key_epoch)
