"""Headless X25519 workspace membership + epoch-rotation helpers (no GTK imports)."""

from __future__ import annotations

from dataclasses import replace
from typing import Any

from notees_gtk.core.api.client import NoteesClient
from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.crypto import (
    KeyringCrypto,
    WorkspaceKeyCrypto,
    b64u_decode,
    b64u_encode,
    derive_subtree_write_token,
    generate_key_distribution_keypair,
    generate_subtree_key_bytes,
    generate_workspace_key,
    open_sealed_key,
    seal_key_for_public_key,
    subtree_key_id_of,
    unwrap_workspace_key,
    wrap_workspace_key,
    write_capability_hash_of,
)
from notees_gtk.core.protocol.models import RelayEnvelope, new_envelope
from notees_gtk.core.sync.engine import EnvelopeCrypto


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


def _ring(crypto: EnvelopeCrypto) -> tuple[Any, Any]:
    if not isinstance(crypto, KeyringCrypto | WorkspaceKeyCrypto):
        raise ValueError("subtree sharing requires a workspace keyring provider")
    return crypto, crypto.keyring


def load_subtree_keyring(
    client: NoteesClient,
    master_key: bytes,
    workspace_id: str,
    crypto: EnvelopeCrypto,
) -> EnvelopeCrypto:
    """Add every readable subtree key and write capability to the current provider."""
    provider, ring = _ring(crypto)
    seed = ensure_account_seed(client, master_key)
    subtree_keys = dict(ring.subtree_keys)
    write_capabilities = dict(ring.write_capabilities)
    for row in client.list_subtree_keys(workspace_id)["keys"]:
        key_id = str(row["keyId"])
        raw = subtree_keys.get(key_id) or open_sealed_key(seed, str(row["wrappedKey"]))
        subtree_keys[key_id] = raw
        if row.get("canWrite"):
            write_capabilities[key_id] = b64u_encode(derive_subtree_write_token(raw))
    updated = replace(ring, subtree_keys=subtree_keys, write_capabilities=write_capabilities)
    return KeyringCrypto(updated)


def ensure_subtree_key(
    client: NoteesClient,
    master_key: bytes,
    workspace_id: str,
    root_node_id: str,
    crypto: EnvelopeCrypto,
    *,
    role: str = "edit",
) -> tuple[str, bytes, EnvelopeCrypto]:
    """Reuse or register a subtree key sealed independently for every workspace member."""
    if role not in {"read", "edit"}:
        raise ValueError("subtree key role must be read or edit")
    provider, ring = _ring(crypto)
    seed = ensure_account_seed(client, master_key)
    for row in client.list_subtree_keys(workspace_id)["keys"]:
        if row["rootNodeId"] != root_node_id:
            continue
        key_id = str(row["keyId"])
        raw = ring.subtree_keys.get(key_id) or open_sealed_key(seed, str(row["wrappedKey"]))
        subtree_keys = {**ring.subtree_keys, key_id: raw}
        write_capabilities = dict(ring.write_capabilities)
        if row.get("canWrite"):
            write_capabilities[key_id] = b64u_encode(derive_subtree_write_token(raw))
        updated = replace(ring, subtree_keys=subtree_keys, write_capabilities=write_capabilities)
        upgraded = replace(provider, keyring=updated) if isinstance(provider, KeyringCrypto) else WorkspaceKeyCrypto(
            updated.epoch_keys[updated.active_epoch],
            active_epoch=updated.active_epoch,
            padding_bucket=updated.padding_bucket,
        )
        return key_id, raw, upgraded

    raw = generate_subtree_key_bytes()
    key_id = subtree_key_id_of(raw)
    write_hash = write_capability_hash_of(derive_subtree_write_token(raw))
    wraps: list[dict[str, Any]] = []
    for member in client.list_workspace_members(workspace_id)["members"]:
        public_key = member.get("keyPublic")
        if not isinstance(public_key, str) or not public_key:
            raise ValueError(f"{member.get('email', member['userId'])} has no account keypair yet — cannot seal subtree key")
        wraps.append(
            {
                "userId": member["userId"],
                "wrappedKey": seal_key_for_public_key(b64u_decode(public_key), raw),
                "role": role,
                **({"writeTokenHash": write_hash} if role == "edit" else {}),
            }
        )
    client.put_subtree_key(workspace_id, key_id, {"rootNodeId": root_node_id, "wraps": wraps})
    updated = replace(
        ring,
        subtree_keys={**ring.subtree_keys, key_id: raw},
        write_capabilities={
            **ring.write_capabilities,
            **({key_id: b64u_encode(derive_subtree_write_token(raw))} if role == "edit" else {}),
        },
    )
    upgraded = KeyringCrypto(updated)
    return key_id, raw, upgraded


def capability_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    key_id: str,
    root_node_id: str,
    role: str,
    clock: Clock,
) -> RelayEnvelope:
    """Bind or revoke a subtree capability in the sealed operation log."""
    if role not in {"read", "edit", "revoked"}:
        raise ValueError("capability role must be read, edit, or revoked")
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="workspace.capability.set",
        payload={"keyId": key_id, "rootNodeId": root_node_id, "role": role},
        clock=clock,
        affected_node_ids=(root_node_id,),
    )
