"""Client-side recovery and machine-key custody generation."""

from __future__ import annotations

import hashlib
import hmac
import secrets
from typing import Any

from notees_gtk.core.protocol.crypto import b64u_encode, scrypt_key_bytes, wrap_workspace_key

__all__ = ["build_recovery_records", "machine_key_custody", "recovery_code_id", "recovery_key_verifier"]


def recovery_code_id(code: str) -> str:
    """Return the public lookup id for a plaintext recovery code."""
    return b64u_encode(hashlib.sha256(code.encode("utf-8")).digest())


def recovery_key_verifier(key: bytes) -> str:
    """Return the redeem-time proof for a code-derived recovery key."""
    return b64u_encode(hmac.new(key, b"notees-recovery-check", hashlib.sha256).digest())


def build_recovery_records(master_key: bytes, *, count: int = 8) -> list[tuple[str, dict[str, Any]]]:
    """Generate plaintext codes and their opaque server records locally."""
    generated = []
    for _ in range(count):
        code = b64u_encode(secrets.token_bytes(10))
        salt = secrets.token_bytes(16)
        recovery_key = scrypt_key_bytes(code, salt, 16384, 8, 1)
        generated.append(
            (
                code,
                {
                    "id": recovery_code_id(code),
                    "salt": b64u_encode(salt),
                    "wrappedRecovery": wrap_workspace_key(recovery_key, master_key),
                    "verifier": recovery_key_verifier(recovery_key),
                },
            )
        )
    return generated


def machine_key_custody(master_key: bytes, token: str, *, salt: bytes | None = None) -> dict[str, str]:
    """Wrap the account master key under a newly minted machine token."""
    actual_salt = salt or secrets.token_bytes(16)
    derived = scrypt_key_bytes(token, actual_salt, 16384, 8, 1)
    return {"salt": b64u_encode(actual_salt), "wrappedMaster": wrap_workspace_key(derived, master_key)}
