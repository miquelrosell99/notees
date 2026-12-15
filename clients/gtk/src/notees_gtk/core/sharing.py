"""Headless X25519 workspace membership + epoch-rotation helpers (no GTK imports)."""

from __future__ import annotations

from typing import Any

from notees_gtk.core.api.client import NoteesClient
from notees_gtk.core.protocol.crypto import (
    b64u_decode,
    b64u_encode,
    generate_key_distribution_keypair,
    generate_workspace_key,
    seal_key_for_public_key,
    unwrap_workspace_key,
    wrap_workspace_key,
)


def ensure_account_seed(client: NoteesClient, master_key: bytes) -> bytes:
    """Read the account's raw 32-byte X25519 seed, minting + publishing it on first use."""
    existing = client.fetch_account_keypair()
    if existing is not None:
        return unwrap_workspace_key(master_key, existing["wrappedPrivateKey"])
    pair = generate_key_distribution_keypair()
    client.store_account_keypair(
        b64u_encode(pair.public_key),
        wrap_workspace_key(master_key, pair.private_key),
    )
    return pair.private_key


def invite_member(
    client: NoteesClient,
    master_key: bytes,
    workspace_id: str,
    email: str,
    *,
    role: str = "editor",
) -> dict[str, Any]:
    """Seal every workspace epoch key to ``email``'s X25519 public key and add them."""
    ensure_account_seed(client, master_key)
    target = client.lookup_user(email)
    public_key = target.get("keyPublic")
    if not isinstance(public_key, str) or not public_key:
        raise ValueError(f"{target.get('email', email)} has no account keypair yet — ask them to sign in once first")
    keyring = client.fetch_workspace_keyring(workspace_id)
    if keyring is None or not keyring["keys"]:
        raise ValueError(f"workspace {workspace_id} has no readable keyring")
    recipient = b64u_decode(public_key)
    keys = [
        {
            "epoch": int(row["epoch"]),
            "wrappedKey": seal_key_for_public_key(recipient, unwrap_workspace_key(master_key, row["wrappedKey"])),
        }
        for row in keyring["keys"]
    ]
    return client.invite_workspace_member(workspace_id, str(target["email"]), role, keys)


def rotate_workspace(
    client: NoteesClient,
    master_key: bytes,
    workspace_id: str,
    self_user_id: str,
    *,
    remove_user_id: str | None = None,
) -> int:
    """Mint the next epoch key, seal it for every remaining member, and publish the rotation."""
    ensure_account_seed(client, master_key)
    members = client.list_workspace_members(workspace_id)["members"]
    next_key = generate_workspace_key()
    wraps: list[dict[str, str]] = []
    for member in members:
        user_id = str(member["userId"])
        if user_id == remove_user_id:
            continue
        public_key = member.get("keyPublic")
        if not isinstance(public_key, str) or not public_key:
            raise ValueError(f"{member.get('email', user_id)} has no account keypair yet — cannot rotate")
        wrapped = (
            wrap_workspace_key(master_key, next_key)
            if user_id == self_user_id
            else seal_key_for_public_key(b64u_decode(public_key), next_key)
        )
        wraps.append({"userId": user_id, "wrappedKey": wrapped})
    if remove_user_id is not None:
        result = client.remove_workspace_member(workspace_id, remove_user_id, wraps)
    else:
        result = client.rotate_workspace_keys(workspace_id, wraps, reason="manual")
    return int(result["activeEpoch"])
