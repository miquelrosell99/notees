"""P-256 account identities and per-recipient workspace-key wraps.

Ports ``packages/protocol/src/recipient-crypto.ts`` using ``cryptography``.
Wrapped keys retain the base64url ``iv(12) ‖ tag(16) ‖ ct`` layout, and HKDF
binds every wrap to its suite, version, workspace, recipient, and key epoch.
"""

from __future__ import annotations

import hashlib
import json
import secrets
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from notees_gtk.core.protocol.crypto import (
    GCM_NONCE_BYTES,
    GCM_TAG_BYTES,
    SCRYPT_DKLEN,
    b64u_decode,
    b64u_encode,
)

__all__ = [
    "RECIPIENT_WRAP_SUITE",
    "RECIPIENT_WRAP_VERSION",
    "AccountAgreementKeyPair",
    "AccountAgreementPrivateJwk",
    "AccountAgreementPublicJwk",
    "RecipientKeyContext",
    "RecipientWorkspaceKeyWrap",
    "account_agreement_public_key_fingerprint",
    "export_account_agreement_private_key",
    "export_account_agreement_public_key",
    "generate_account_agreement_key_pair",
    "import_account_agreement_private_key",
    "import_account_agreement_public_key",
    "open_workspace_key_for_recipient",
    "recipient_wrap_hkdf_context",
    "unwrap_account_agreement_private_key",
    "wrap_account_agreement_private_key",
    "wrap_workspace_key_for_recipient",
]

RECIPIENT_WRAP_SUITE = "notees-p256-ecdh-hkdf-sha256-aes-256-gcm"
RECIPIENT_WRAP_VERSION = 1
_MAX_SAFE_INTEGER = 2**53 - 1
_WRAP_FIELDS = {
    "suite",
    "version",
    "workspaceId",
    "recipientId",
    "keyEpoch",
    "ephemeralPublicJwk",
    "salt",
    "sealedKey",
}

type AccountAgreementPublicJwk = dict[str, str]
type AccountAgreementPrivateJwk = dict[str, str]


@dataclass(frozen=True)
class AccountAgreementKeyPair:
    """An ECDH P-256 account identity."""

    public_key: ec.EllipticCurvePublicKey
    private_key: ec.EllipticCurvePrivateKey


@dataclass(frozen=True)
class RecipientKeyContext:
    """The workspace, recipient, and epoch bound into one wrap's HKDF info."""

    workspace_id: str
    recipient_id: str
    key_epoch: int

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> RecipientKeyContext:
        """Read the context fields from a wire-shaped mapping."""
        return cls(
            workspace_id=raw["workspaceId"],
            recipient_id=raw["recipientId"],
            key_epoch=raw["keyEpoch"],
        )

    def to_dict(self) -> dict[str, Any]:
        """Return the camelCase context fields."""
        return {
            "workspaceId": self.workspace_id,
            "recipientId": self.recipient_id,
            "keyEpoch": self.key_epoch,
        }


@dataclass(frozen=True)
class RecipientWorkspaceKeyWrap:
    """One ephemeral-ECDH wrap of a raw workspace key."""

    suite: str
    version: int
    context: RecipientKeyContext
    ephemeral_public_jwk: AccountAgreementPublicJwk
    salt: str
    sealed_key: str

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> RecipientWorkspaceKeyWrap:
        """Validate the exact wrap record shape and return its typed form."""
        if set(raw) != _WRAP_FIELDS:
            raise ValueError("recipient workspace-key wrap has missing or unknown fields")
        suite = raw["suite"]
        version = raw["version"]
        if suite != RECIPIENT_WRAP_SUITE:
            raise ValueError(f"unsupported recipient wrap suite: {suite}")
        if type(version) is not int or version != RECIPIENT_WRAP_VERSION:
            raise ValueError(f"unsupported recipient wrap version: {version}")
        context = RecipientKeyContext.from_dict(raw)
        _assert_context(context)
        ephemeral = raw["ephemeralPublicJwk"]
        if not isinstance(ephemeral, Mapping):
            raise ValueError("recipient wrap ephemeralPublicJwk must be an object")
        salt = raw["salt"]
        if not isinstance(salt, str):
            raise ValueError("recipient wrap salt must be canonical base64url for 16 bytes")
        _decode_canonical_bytes(salt, 16, "recipient wrap salt")
        sealed_key = raw["sealedKey"]
        if not isinstance(sealed_key, str) or not sealed_key:
            raise ValueError("recipient wrap sealedKey must be nonempty base64url")
        return cls(
            suite=suite,
            version=version,
            context=context,
            ephemeral_public_jwk=_canonical_public_jwk(ephemeral),
            salt=salt,
            sealed_key=sealed_key,
        )

    def to_dict(self) -> dict[str, Any]:
        """Return the exact camelCase wire record."""
        return {
            "suite": self.suite,
            "version": self.version,
            **self.context.to_dict(),
            "ephemeralPublicJwk": self.ephemeral_public_jwk,
            "salt": self.salt,
            "sealedKey": self.sealed_key,
        }


def _assert_key_epoch(key_epoch: int) -> None:
    if type(key_epoch) is not int or not 0 <= key_epoch <= _MAX_SAFE_INTEGER:
        raise ValueError(f"keyEpoch must be a nonnegative safe integer: {key_epoch}")


def _assert_context(context: RecipientKeyContext) -> None:
    if not isinstance(context.workspace_id, str) or not context.workspace_id:
        raise ValueError("recipient wrap workspaceId must be a nonempty string")
    if not isinstance(context.recipient_id, str) or not context.recipient_id:
        raise ValueError("recipient wrap recipientId must be a nonempty string")
    _assert_key_epoch(context.key_epoch)


def _decode_canonical_bytes(value: str, length: int, field: str) -> bytes:
    if not isinstance(value, str):
        raise ValueError(f"{field} must be canonical base64url for {length} bytes")
    try:
        decoded = b64u_decode(value)
    except (ValueError, TypeError) as exc:
        raise ValueError(f"{field} must be canonical base64url for {length} bytes") from exc
    if len(decoded) != length or b64u_encode(decoded) != value:
        raise ValueError(f"{field} must be canonical base64url for {length} bytes")
    return decoded


def _canonical_public_jwk(jwk: Mapping[str, Any]) -> AccountAgreementPublicJwk:
    if not isinstance(jwk, Mapping) or jwk.get("kty") != "EC" or jwk.get("crv") != "P-256":
        raise ValueError("agreement public key must be an EC P-256 JWK")
    if "d" in jwk:
        raise ValueError("agreement public JWK must not contain private material")
    x, y = jwk.get("x"), jwk.get("y")
    if not isinstance(x, str) or not isinstance(y, str):
        raise ValueError("agreement public key must have canonical P-256 x and y coordinates")
    _decode_canonical_bytes(x, 32, "P-256 x")
    _decode_canonical_bytes(y, 32, "P-256 y")
    return {"crv": "P-256", "kty": "EC", "x": x, "y": y}


def _canonical_private_jwk(jwk: Mapping[str, Any]) -> AccountAgreementPrivateJwk:
    public = _canonical_public_jwk({key: jwk.get(key) for key in ("kty", "crv", "x", "y")})
    d = jwk.get("d")
    if not isinstance(d, str):
        raise ValueError("P-256 d must be canonical base64url for 32 bytes")
    _decode_canonical_bytes(d, 32, "P-256 d")
    return {**public, "d": d}


def _check_aes_key(name: str, key: bytes) -> None:
    if len(key) != SCRYPT_DKLEN:
        raise ValueError(f"{name} must be {SCRYPT_DKLEN} raw bytes, got {len(key)}")


def generate_account_agreement_key_pair() -> AccountAgreementKeyPair:
    """Generate a fresh ECDH P-256 account identity."""
    private_key = ec.generate_private_key(ec.SECP256R1())
    return AccountAgreementKeyPair(public_key=private_key.public_key(), private_key=private_key)


def export_account_agreement_public_key(key: ec.EllipticCurvePublicKey) -> AccountAgreementPublicJwk:
    """Export a canonical public P-256 JWK."""
    if not isinstance(key.curve, ec.SECP256R1):
        raise ValueError("agreement public key must use P-256")
    numbers = key.public_numbers()
    return _canonical_public_jwk(
        {
            "kty": "EC",
            "crv": "P-256",
            "x": b64u_encode(numbers.x.to_bytes(32, "big")),
            "y": b64u_encode(numbers.y.to_bytes(32, "big")),
        }
    )


def export_account_agreement_private_key(key: ec.EllipticCurvePrivateKey) -> AccountAgreementPrivateJwk:
    """Export a canonical private P-256 JWK with public fields before ``d``."""
    if not isinstance(key.curve, ec.SECP256R1):
        raise ValueError("agreement private key must use P-256")
    public = export_account_agreement_public_key(key.public_key())
    return {**public, "d": b64u_encode(key.private_numbers().private_value.to_bytes(32, "big"))}


def import_account_agreement_public_key(jwk: Mapping[str, Any]) -> ec.EllipticCurvePublicKey:
    """Import a validated public P-256 JWK, rejecting points off the curve."""
    canonical = _canonical_public_jwk(jwk)
    try:
        return ec.EllipticCurvePublicNumbers(
            x=int.from_bytes(b64u_decode(canonical["x"]), "big"),
            y=int.from_bytes(b64u_decode(canonical["y"]), "big"),
            curve=ec.SECP256R1(),
        ).public_key()
    except ValueError as exc:
        raise ValueError("agreement public JWK is not a valid P-256 point") from exc


def import_account_agreement_private_key(jwk: Mapping[str, Any]) -> ec.EllipticCurvePrivateKey:
    """Import a private P-256 JWK and verify its public/private consistency."""
    canonical = _canonical_private_jwk(jwk)
    public = import_account_agreement_public_key({key: canonical[key] for key in ("kty", "crv", "x", "y")})
    try:
        return ec.EllipticCurvePrivateNumbers(
            private_value=int.from_bytes(b64u_decode(canonical["d"]), "big"),
            public_numbers=public.public_numbers(),
        ).private_key()
    except ValueError as exc:
        raise ValueError("agreement private JWK is not a valid P-256 key") from exc


def account_agreement_public_key_fingerprint(jwk: Mapping[str, Any]) -> str:
    """Return b64u(SHA-256(canonical public JWK)) for an account identity."""
    thumbprint = json.dumps(_canonical_public_jwk(jwk), separators=(",", ":")).encode("utf-8")
    return b64u_encode(hashlib.sha256(thumbprint).digest())


def _split_iv_tag_ct(raw: bytes) -> tuple[bytes, bytes, bytes]:
    if len(raw) < GCM_NONCE_BYTES + GCM_TAG_BYTES:
        raise ValueError("sealed key is shorter than iv ‖ tag")
    return raw[:GCM_NONCE_BYTES], raw[GCM_NONCE_BYTES:28], raw[28:]


def wrap_account_agreement_private_key(master_key: bytes, private_key: ec.EllipticCurvePrivateKey) -> str:
    """AES-GCM-wrap a private account JWK under the account master key."""
    _check_aes_key("master key", master_key)
    iv = secrets.token_bytes(GCM_NONCE_BYTES)
    plaintext = json.dumps(export_account_agreement_private_key(private_key), separators=(",", ":")).encode("utf-8")
    sealed = AESGCM(master_key).encrypt(iv, plaintext, None)
    ct, tag = sealed[:-GCM_TAG_BYTES], sealed[-GCM_TAG_BYTES:]
    return b64u_encode(iv + tag + ct)


def unwrap_account_agreement_private_key(master_key: bytes, wrapped: str) -> ec.EllipticCurvePrivateKey:
    """Open an account private-JWK wrap and import its P-256 private key."""
    _check_aes_key("master key", master_key)
    iv, tag, ct = _split_iv_tag_ct(b64u_decode(wrapped))
    try:
        plaintext = AESGCM(master_key).decrypt(iv, ct + tag, None)
    except InvalidTag as exc:
        raise ValueError("account private-key unwrap failed: wrong master key or tampered record") from exc
    raw = json.loads(plaintext.decode("utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("wrapped account private key must contain a JWK object")
    return import_account_agreement_private_key(raw)


def recipient_wrap_hkdf_context(context: RecipientKeyContext) -> str:
    """Return the exact compact JSON HKDF info string for a recipient wrap."""
    _assert_context(context)
    return json.dumps(
        [
            "notees-recipient-workspace-key",
            RECIPIENT_WRAP_SUITE,
            RECIPIENT_WRAP_VERSION,
            context.workspace_id,
            context.recipient_id,
            context.key_epoch,
        ],
        separators=(",", ":"),
    )


def _derive_wrap_key(
    private_key: ec.EllipticCurvePrivateKey,
    public_key: ec.EllipticCurvePublicKey,
    salt: bytes,
    context: RecipientKeyContext,
) -> bytes:
    shared = private_key.exchange(ec.ECDH(), public_key)
    return HKDF(
        algorithm=hashes.SHA256(),
        length=SCRYPT_DKLEN,
        salt=salt,
        info=recipient_wrap_hkdf_context(context).encode("utf-8"),
    ).derive(shared)


def wrap_workspace_key_for_recipient(
    recipient_public_key: ec.EllipticCurvePublicKey,
    workspace_key: bytes,
    context: RecipientKeyContext,
) -> RecipientWorkspaceKeyWrap:
    """Wrap a raw workspace key with fresh ephemeral ECDH, salt, and nonce."""
    _assert_context(context)
    _check_aes_key("workspace key", workspace_key)
    ephemeral = generate_account_agreement_key_pair()
    salt = secrets.token_bytes(16)
    wrap_key = _derive_wrap_key(ephemeral.private_key, recipient_public_key, salt, context)
    iv = secrets.token_bytes(GCM_NONCE_BYTES)
    sealed = AESGCM(wrap_key).encrypt(iv, workspace_key, None)
    ct, tag = sealed[:-GCM_TAG_BYTES], sealed[-GCM_TAG_BYTES:]
    return RecipientWorkspaceKeyWrap(
        suite=RECIPIENT_WRAP_SUITE,
        version=RECIPIENT_WRAP_VERSION,
        context=context,
        ephemeral_public_jwk=export_account_agreement_public_key(ephemeral.public_key),
        salt=b64u_encode(salt),
        sealed_key=b64u_encode(iv + tag + ct),
    )


def open_workspace_key_for_recipient(
    recipient_private_key: ec.EllipticCurvePrivateKey,
    wrap: RecipientWorkspaceKeyWrap | Mapping[str, Any],
    expected_context: RecipientKeyContext,
) -> bytes:
    """Open a recipient wrap only under its exact expected context."""
    _assert_context(expected_context)
    checked = wrap if isinstance(wrap, RecipientWorkspaceKeyWrap) else RecipientWorkspaceKeyWrap.from_dict(wrap)
    if checked.suite != RECIPIENT_WRAP_SUITE:
        raise ValueError(f"unsupported recipient wrap suite: {checked.suite}")
    if type(checked.version) is not int or checked.version != RECIPIENT_WRAP_VERSION:
        raise ValueError(f"unsupported recipient wrap version: {checked.version}")
    _assert_context(checked.context)
    _canonical_public_jwk(checked.ephemeral_public_jwk)
    _decode_canonical_bytes(checked.salt, 16, "recipient wrap salt")
    if not isinstance(checked.sealed_key, str) or not checked.sealed_key:
        raise ValueError("recipient wrap sealedKey must be nonempty base64url")
    if checked.context != expected_context:
        raise ValueError("recipient wrap context does not match the expected workspace, recipient, and epoch")
    ephemeral_public = import_account_agreement_public_key(checked.ephemeral_public_jwk)
    wrap_key = _derive_wrap_key(
        recipient_private_key,
        ephemeral_public,
        b64u_decode(checked.salt),
        expected_context,
    )
    iv, tag, ct = _split_iv_tag_ct(b64u_decode(checked.sealed_key))
    try:
        workspace_key = AESGCM(wrap_key).decrypt(iv, ct + tag, None)
    except InvalidTag as exc:
        raise ValueError("recipient workspace-key unwrap failed: wrong key or tampered wrap") from exc
    _check_aes_key("unwrapped workspace key", workspace_key)
    return workspace_key
