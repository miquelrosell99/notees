"""Recipient custody, invitation verification, and epoch refresh tests."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from notees_gtk.core.api.client import AccountIdentityRecord, NoteesClient, WorkspaceInvitation
from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.crypto import (
    WorkspaceKeyCrypto,
    encrypt_asset_bytes,
    generate_master_key,
    generate_workspace_key,
    snapshot_key_epoch,
    wrap_workspace_key,
)
from notees_gtk.core.protocol.models import RelayEnvelope, new_envelope
from notees_gtk.core.protocol.recipient_crypto import (
    RecipientKeyContext,
    account_agreement_public_key_fingerprint,
    export_account_agreement_public_key,
    generate_account_agreement_key_pair,
    import_account_agreement_public_key,
    wrap_account_agreement_private_key,
    wrap_workspace_key_for_recipient,
)
from notees_gtk.core.recipient_custody import (
    FingerprintVerificationRequiredError,
    RecipientCustody,
    WorkspaceHandoffRequiredError,
    WorkspaceRecipientKeyError,
)
from notees_gtk.core.sync import SyncEngine
from notees_gtk.data.store import LocalStore

BASE = "http://custody.test"
WS = "0192a000-0000-7000-8000-000000000001"
OWNER = "0192a000-0000-7000-8000-000000000002"
RECIPIENT = "0192a000-0000-7000-8000-000000000003"
DEVICE = "custody-test"


def identity(master: bytes, user_id: str) -> tuple[AccountIdentityRecord, Any]:
    pair = generate_account_agreement_key_pair()
    public = export_account_agreement_public_key(pair.public_key)
    return (
        AccountIdentityRecord(
            public_jwk=public,
            wrapped_private_jwk=wrap_account_agreement_private_key(master, pair.private_key),
            fingerprint=account_agreement_public_key_fingerprint(public),
        ),
        pair,
    )


def wrap(public: dict[str, str], key: bytes, recipient: str, epoch: int) -> dict[str, Any]:
    return wrap_workspace_key_for_recipient(
        import_account_agreement_public_key(public),
        key,
        RecipientKeyContext(workspace_id=WS, recipient_id=recipient, key_epoch=epoch),
    ).to_dict()


def envelope() -> RelayEnvelope:
    return new_envelope(
        workspace_id=WS,
        actor_id=OWNER,
        device_id=DEVICE,
        op_type="object.create",
        payload={
            "objectId": "0192a000-0000-7000-8000-0000000000fc",
            "classIds": [],
            "contentAst": [{"type": "text", "text": "secret"}],
            "isEmbedded": False,
        },
        clock=Clock(DEVICE),
    )


def client_for(handler: Any) -> NoteesClient:
    return NoteesClient(BASE, transport=httpx.MockTransport(handler))


def test_identity_publishes_lazily_once_and_reuses_the_opened_private_key() -> None:
    master = generate_master_key()
    record: dict[str, Any] | None = None
    calls: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal record
        calls.append((request.method, request.url.path))
        if request.url.path == "/api/auth/keys" and request.method == "GET":
            return httpx.Response(404, json={"detail": "missing"}) if record is None else httpx.Response(200, json=record)
        if request.url.path == "/api/auth/keys" and request.method == "POST":
            record = json.loads(request.content)
            return httpx.Response(201, json=record)
        raise AssertionError(request.url)

    custody = RecipientCustody(client_for(handler), master, user_id=OWNER)
    first = custody.ensure_account_identity()
    second = custody.ensure_account_identity()
    assert first is second
    assert first.user_id == OWNER
    assert len(first.fingerprint) == 43
    assert calls == [("GET", "/api/auth/keys"), ("POST", "/api/auth/keys")]
    assert record is not None and record["publicJwk"] == first.public_jwk


def test_legacy_singleton_dual_reads_as_unprefixed_epoch_zero() -> None:
    master = generate_master_key()
    key = generate_workspace_key()
    wrapped = wrap_workspace_key(master, key)

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == f"/api/workspaces/{WS}/keys"
        return httpx.Response(
            200,
            json={
                "workspaceId": WS,
                "currentEpoch": 0,
                "wraps": [],
                "legacyWrappedKey": {"keyEpoch": 0, "wrappedKey": wrapped},
            },
        )

    resolution = RecipientCustody(client_for(handler), master, user_id=OWNER).resolve_workspace(WS)
    assert resolution.legacy is True and resolution.current_epoch == 0
    assert resolution.keys[0] == key
    sealed = resolution.provider.encrypt_envelope(envelope())
    assert sealed.key_epoch is None
    assert snapshot_key_epoch(resolution.provider.encrypt_bytes(b"snapshot")) == 0


def test_legacy_singleton_falls_back_to_the_singleton_route() -> None:
    master = generate_master_key()
    key = generate_workspace_key()
    wrapped = wrap_workspace_key(master, key)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == f"/api/workspaces/{WS}/keys":
            return httpx.Response(404, json={"detail": "legacy relay"})
        if request.url.path == f"/api/workspaces/{WS}/key":
            return httpx.Response(200, json={"wrappedKey": wrapped})
        raise AssertionError(request.url)

    resolution = RecipientCustody(client_for(handler), master, user_id=OWNER).resolve_workspace(WS)
    assert resolution.legacy is True and resolution.keys == {0: key}


def test_mixed_epoch_history_current_snapshots_and_assets() -> None:
    master = generate_master_key()
    record, _pair = identity(master, RECIPIENT)
    keys = {0: generate_workspace_key(), 1: generate_workspace_key()}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/auth/keys":
            return httpx.Response(200, json=record.model_dump(mode="json", by_alias=True))
        if request.url.path == f"/api/workspaces/{WS}/keys":
            return httpx.Response(
                200,
                json={
                    "workspaceId": WS,
                    "currentEpoch": 1,
                    "wraps": [wrap(record.public_jwk, keys[epoch], RECIPIENT, epoch) for epoch in (0, 1)],
                },
            )
        raise AssertionError(request.url)

    provider = RecipientCustody(client_for(handler), master, user_id=RECIPIENT).refreshing_crypto(WS)
    plain = envelope()
    legacy = WorkspaceKeyCrypto(keys[0]).encrypt_envelope(plain)
    current = provider.encrypt_envelope(plain)
    assert current.key_epoch == 1
    assert provider.decrypt_envelope(legacy).payload == plain.payload
    assert provider.decrypt_envelope(current).payload == plain.payload
    assert provider.decrypt_bytes(WorkspaceKeyCrypto(keys[0]).encrypt_bytes(b"old")) == b"old"
    current_snapshot = provider.encrypt_bytes(b"new")
    assert snapshot_key_epoch(current_snapshot) == 1
    assert provider.decrypt_bytes(current_snapshot) == b"new"
    old_asset = encrypt_asset_bytes(keys[0], b"asset")
    assert provider.open_asset(old_asset.iv, old_asset.blob, 0) == b"asset"
    new_asset = provider.seal_asset(b"asset")
    assert new_asset.key_epoch == 1
    assert provider.open_asset(new_asset.sealed.iv, new_asset.sealed.blob, 1) == b"asset"


def test_removed_member_push_fails_closed_and_keeps_the_outbox(tmp_path: Path) -> None:
    master = generate_master_key()
    record, _pair = identity(master, RECIPIENT)
    key = generate_workspace_key()
    page: dict[str, Any] | None = {
        "workspaceId": WS,
        "currentEpoch": 0,
        "wraps": [wrap(record.public_jwk, key, RECIPIENT, 0)],
    }

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/auth/keys":
            return httpx.Response(200, json=record.model_dump(mode="json", by_alias=True))
        if request.url.path == f"/api/workspaces/{WS}/keys":
            if page is None:
                return httpx.Response(404, json={"detail": "removed"})
            return httpx.Response(200, json=page)
        if request.url.path == f"/api/workspaces/{WS}/key":
            return httpx.Response(404, json={"detail": "removed"})
        if request.url.path == "/api/relay/v2/batch":
            raise AssertionError("a removed member must never submit the old key")
        raise AssertionError(request.url)

    client = client_for(handler)
    custody = RecipientCustody(client, master, user_id=RECIPIENT)
    provider = custody.refreshing_crypto(WS)
    store = LocalStore(tmp_path / "store.db")
    try:
        store.enqueue(envelope())
        engine = SyncEngine(client, store, actor_id=RECIPIENT, workspace_id=WS, crypto=provider)
        page = None
        with pytest.raises(WorkspaceHandoffRequiredError):
            engine.push()
        assert len(store.pending_outbox(WS)) == 1
    finally:
        store.close()


def test_missing_current_epoch_fails_instead_of_writing_with_an_old_key() -> None:
    master = generate_master_key()
    record, _pair = identity(master, RECIPIENT)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/auth/keys":
            return httpx.Response(200, json=record.model_dump(mode="json", by_alias=True))
        return httpx.Response(
            200,
            json={
                "workspaceId": WS,
                "currentEpoch": 1,
                "wraps": [wrap(record.public_jwk, generate_workspace_key(), RECIPIENT, 0)],
            },
        )

    with pytest.raises(WorkspaceRecipientKeyError, match="current epoch 1"):
        RecipientCustody(client_for(handler), master, user_id=RECIPIENT).resolve_workspace(WS)


def invitation(record: AccountIdentityRecord, key: bytes, status: str = "pending") -> WorkspaceInvitation:
    return WorkspaceInvitation.model_validate(
        {
            "id": "0192a000-0000-7000-8000-0000000000aa",
            "workspaceId": WS,
            "email": "recipient@example.com",
            "recipientUserId": RECIPIENT,
            "role": "editor",
            "status": status,
            "createdBy": OWNER,
            "createdAt": 1,
            "updatedAt": 1,
            "recipientPublicJwk": record.public_jwk,
            "recipientFingerprint": record.fingerprint,
            "wrap": wrap(record.public_jwk, key, RECIPIENT, 0) if status == "pending" else None,
        }
    )


def test_invitation_requires_explicit_verification_and_pending_handoff() -> None:
    owner_record, _owner_pair = identity(generate_master_key(), OWNER)
    master = generate_master_key()
    recipient_record, _recipient_pair = identity(master, RECIPIENT)
    key = generate_workspace_key()
    pending = invitation(recipient_record, key)
    accept_calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal accept_calls
        if request.url.path == "/api/auth/keys":
            return httpx.Response(200, json=recipient_record.model_dump(mode="json", by_alias=True))
        if request.url.path == f"/api/users/{OWNER}/key":
            return httpx.Response(
                200,
                json={
                    "userId": OWNER,
                    "publicJwk": owner_record.public_jwk,
                    "fingerprint": owner_record.fingerprint,
                },
            )
        if request.url.path.endswith("/accept"):
            accept_calls += 1
            return httpx.Response(200, json={"invitation": pending.model_dump(mode="json", by_alias=True)})
        if request.url.path == f"/api/workspaces/{WS}/keys":
            return httpx.Response(
                200,
                json={"workspaceId": WS, "currentEpoch": 0, "wraps": [pending.wrap]},
            )
        raise AssertionError(request.url)

    custody = RecipientCustody(client_for(handler), master, user_id=RECIPIENT)
    with pytest.raises(FingerprintVerificationRequiredError):
        custody.accept_invitation(pending, verified_inviter_fingerprint="unverified")
    assert accept_calls == 0
    resolution = custody.accept_invitation(
        pending, verified_inviter_fingerprint=owner_record.fingerprint
    )
    assert resolution.keys[0] == key and accept_calls == 1
    with pytest.raises(WorkspaceHandoffRequiredError):
        custody.accept_invitation(
            invitation(recipient_record, key, status="awaiting-key"),
            verified_inviter_fingerprint=owner_record.fingerprint,
        )
