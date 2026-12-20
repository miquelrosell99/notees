"""Regression pins for sealed publication formats and live-share orchestration."""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from test_outline import row
from test_sync_engine import TEST_CRYPTO, WS, FakeRelayClient, create_env, uid

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.crypto import (
    b64u_decode,
    b64u_encode,
    generate_key_distribution_keypair,
    wrap_workspace_key,
)
from notees_gtk.core.publications import (
    ShareArtifactContext,
    decrypt_live_bundle,
    generate_confidential_passphrase,
    html_for_node,
    live_bundle_nodes,
    open_confidential_artifact,
    open_share_artifact,
    publish_confidential,
    publish_live,
    publish_snapshot,
    seal_share_html,
)
from notees_gtk.core.sharing import ensure_subtree_key
from notees_gtk.core.sync import SyncEngine
from notees_gtk.data.store import LocalStore

MASTER = b"\x24" * 32
SELF = "01a29226-c96c-72ec-a13d-f367056e8eaa"
PAIR = generate_key_distribution_keypair()


class PublishRelay(FakeRelayClient):
    def __init__(self) -> None:
        super().__init__(WS)
        self.share_calls: list[dict[str, Any]] = []
        self.confidential_calls: list[dict[str, Any]] = []
        self.subtree_puts: list[tuple[str, dict[str, Any]]] = []
        self._subtree_rows: list[dict[str, Any]] = []

    def submit_batch(self, envelopes: list[Any], *, actor_id: str | None = None, write_capability: str | None = None) -> list[str]:
        assert write_capability is not None if envelopes[0].key_id is not None else True
        return super().submit_batch(envelopes, actor_id=actor_id)

    def fetch_account_keypair(self) -> dict[str, str]:
        return {
            "publicKey": b64u_encode(PAIR.public_key),
            "wrappedPrivateKey": wrap_workspace_key(MASTER, PAIR.private_key),
        }

    def list_workspace_members(self, workspace_id: str) -> dict[str, Any]:
        return {
            "activeEpoch": 0,
            "members": [{"userId": SELF, "email": "owner@example.invalid", "role": "owner", "keyPublic": b64u_encode(PAIR.public_key)}],
        }

    def list_subtree_keys(self, workspace_id: str) -> dict[str, Any]:
        return {"keys": self._subtree_rows}

    def put_subtree_key(self, workspace_id: str, key_id: str, body: dict[str, Any]) -> dict[str, Any]:
        self.subtree_puts.append((key_id, body))
        wrap = body["wraps"][0]
        self._subtree_rows.append(
            {
                "keyId": key_id,
                "rootNodeId": body["rootNodeId"],
                "wrappedKey": wrap["wrappedKey"],
                "canWrite": wrap["role"] == "edit",
            }
        )
        return {"ok": True, "keyId": key_id}

    def create_share(self, body: dict[str, Any]) -> dict[str, Any]:
        self.share_calls.append(body)
        token = f"token-{len(self.share_calls)}"
        return {
            "share": {
                "id": f"share-{len(self.share_calls)}",
                "token": token,
                "urlPath": f"/s/{token}",
                "nodeId": body["nodeId"],
                "workspaceId": WS,
            }
        }

    def create_confidential_share(self, body: dict[str, Any]) -> dict[str, Any]:
        self.confidential_calls.append(body)
        return {"share": {"id": "confidential-1", "nodeId": body["nodeId"], "createdAt": 1}}


def seeded_store(path: Path) -> tuple[LocalStore, str]:
    store = LocalStore(path)
    root = uid("share-root")
    store.apply_remote(create_env(root, content="Shared research"))
    store.apply_remote(create_env(uid("body"), parent_id=root, content="Included descendant"))
    return store, root


def test_versioned_artifact_decrypts_and_authenticates_revision() -> None:
    context = ShareArtifactContext(WS, uid("artifact"), 7, 1234)
    key = bytes(range(32))
    artifact = seal_share_html(b"<h1>Sealed</h1>", key, context)
    assert b"Sealed" not in artifact.encode()
    assert open_share_artifact(artifact, key) == b"<h1>Sealed</h1>"
    tampered = json.loads(artifact)
    tampered["sourceRevision"] = 8
    with pytest.raises(ValueError, match="tampered"):
        open_share_artifact(json.dumps(tampered), key)


def test_confidential_password_and_passphrase_contract() -> None:
    context = ShareArtifactContext(WS, uid("confidential"), 1, 2)
    password = generate_confidential_passphrase()
    assert len(password) == 31 and password.count("-") == 5
    key = bytes(reversed(range(32)))
    artifact = seal_share_html(b"recipient only", key, context)
    from notees_gtk.core.protocol.crypto import scrypt_key_bytes

    salt = b64u_encode(b"salt" * 4)
    derived = scrypt_key_bytes(password, b64u_decode(salt))
    encrypted = seal_share_html(b"recipient only", derived, context)
    kdf = {"algorithm": "scrypt", "N": 131072, "r": 8, "p": 1}
    assert open_confidential_artifact(encrypted, password, salt, kdf) == b"recipient only"
    with pytest.raises(ValueError, match="wrong password"):
        open_confidential_artifact(encrypted, "incorrect", salt, kdf)
    assert artifact != encrypted


def test_html_and_live_bundle_include_descendants_but_not_comment_threads() -> None:
    root = row("root")
    body = replace(row("body"), parent_id="root")
    nested = replace(row("nested"), parent_id="body")
    from notees_gtk.core.protocol.features import system_class_uuid

    comment = replace(row("comment"), parent_id="root", class_ids=(system_class_uuid("comment"),))
    children = {"root": [body, comment], "body": [nested], "nested": [], "comment": []}
    document = html_for_node(root, lambda parent: children.get(parent, [])).decode()
    assert "root" in document and "body" in document and "nested" in document
    assert "comment" not in document
    records = live_bundle_nodes(root, lambda parent: children.get(parent, []))
    assert [record["id"] for record in records] == ["root", "body", "nested", "comment"]
    assert [record["position"] for record in records] == ["000000", "000000", "000000", "000001"]


def test_snapshot_and_confidential_publish_only_ciphertext(tmp_path: Path) -> None:
    store, root = seeded_store(tmp_path / "publish.db")
    relay = PublishRelay()
    published = publish_snapshot(relay, store, workspace_id=WS, node_id=root)
    key = b64u_decode(published.url.rsplit("#", 1)[1])
    artifact = relay.share_calls[0]["artifact"]
    assert "Shared research" not in artifact
    assert b"Included descendant" in open_share_artifact(artifact, key)
    assert published.url.startswith("http://relay.fake/s/token-1#")

    password = "out-of-band-password"
    publish_confidential(
        relay,
        store,
        workspace_id=WS,
        node_id=root,
        recipient_email="recipient@example.invalid",
        display_name="Research",
        password=password,
    )
    confidential = relay.confidential_calls[0]
    assert "Shared research" not in confidential["artifact"]
    assert "password" not in confidential
    assert b"Included descendant" in open_confidential_artifact(
        confidential["artifact"], password, confidential["salt"], confidential["kdf"]
    )


def test_live_share_registers_subtree_key_syncs_binding_and_reuses_it(tmp_path: Path) -> None:
    store, root = seeded_store(tmp_path / "live.db")
    relay = PublishRelay()
    engine = SyncEngine(relay, store, actor_id="actor-a", workspace_id=WS, clock=Clock("device"), crypto=TEST_CRYPTO)
    published = publish_live(
        relay,
        engine,
        store,
        MASTER,
        workspace_id=WS,
        node_id=root,
        actor_id="actor-a",
        device_id="device",
        clock=Clock("device"),
    )
    call = relay.share_calls[0]
    assert call["mode"] == "live" and len(call["keyId"]) == 32
    assert relay.batch_calls[0][0].payload.get("$e") is not None
    assert relay.batch_calls[0][0].key_id is None
    key = b64u_decode(published.url.rsplit("#", 1)[1])
    bundle = decrypt_live_bundle(call["artifact"], key)
    assert bundle["rootNodeId"] == root
    assert "Included descendant" in bundle["html"]
    assert len(bundle["nodes"]) == 2
    assert len(relay.subtree_puts) == 1

    key_id, raw, _crypto = ensure_subtree_key(relay, MASTER, WS, root, engine.crypto)
    assert key_id == call["keyId"] and raw == key
    assert len(relay.subtree_puts) == 1

    from test_sync_engine import content_env

    edited = content_env(root, "Updated through the live subtree", hlc=(20, 0))
    store.enqueue(edited)
    assert edited.key_id == key_id
    store.apply_remote(edited)
    engine.sync()
    assert relay.batch_calls[-1][0].key_id == key_id
    assert engine.crypto.decrypt_envelope(relay.batch_calls[-1][0]).payload["contentAst"][0]["text"] == "Updated through the live subtree"

    created = create_env(uid("live-child"), parent_id=root, content="New live child", hlc=(21, 0))
    store.enqueue(created)
    assert created.key_id == key_id
    store.apply_remote(created)
    engine.sync()
    assert relay.batch_calls[-1][0].key_id == key_id

    store.set_available_subtree_keys(())
    unscoped = content_env(root, "Workspace epoch fallback", hlc=(22, 0))
    store.enqueue(unscoped)
    assert unscoped.key_id is None
