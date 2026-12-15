"""Mixed-epoch envelope replay and epoch-prefixed snapshot contracts."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from notees_gtk.core.protocol.crypto import (
    WorkspaceKeyCrypto,
    WorkspaceKeyringCrypto,
    b64u_decode,
    decrypt_snapshot_bytes,
    encrypt_bytes,
    encrypt_snapshot_bytes,
    envelope_key_epoch,
    snapshot_key_epoch,
)
from notees_gtk.core.protocol.models import MAX_KEY_EPOCH, RelayEnvelope
from notees_gtk.core.protocol.payloads import validate_payload
from notees_gtk.data.store import LocalStore

FIXTURE_PATH = Path(__file__).resolve().parent / "fixtures" / "wire" / "envelope-encrypted-mixed-epochs.json"


@pytest.fixture()
def fixture() -> dict[str, Any]:
    return json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))


@pytest.fixture()
def keys(fixture: dict[str, Any]) -> dict[int, bytes]:
    return {int(epoch): b64u_decode(key) for epoch, key in fixture["crypto"]["workspaceKeys"].items()}


@pytest.fixture()
def provider(keys: dict[int, bytes]) -> WorkspaceKeyringCrypto:
    return WorkspaceKeyringCrypto(keys=keys, current_epoch=1)


def test_mixed_epoch_fixture_replays_through_the_store(
    fixture: dict[str, Any], provider: WorkspaceKeyringCrypto, tmp_path: Path
) -> None:
    envelopes = [RelayEnvelope.model_validate(item) for item in fixture["envelopes"]]
    assert [envelope_key_epoch(envelope) for envelope in envelopes] == [0, 1]
    store = LocalStore(tmp_path / "mixed.db")
    try:
        for envelope in envelopes:
            opened = provider.decrypt_envelope(envelope)
            validate_payload(opened.op_type, opened.payload)
            assert store.apply_remote(opened) is True
        row = store.node(envelopes[0].workspace_id, "0192a000-0000-7000-8000-0000000000fc")
        assert row is not None
        assert row.content_plain == "Encrypted fixture page"
        assert row.icon == "book"
    finally:
        store.close()


def test_new_envelopes_use_current_epoch_while_single_key_writes_stay_legacy(
    fixture: dict[str, Any], keys: dict[int, bytes], provider: WorkspaceKeyringCrypto
) -> None:
    plain = provider.decrypt_envelope(RelayEnvelope.model_validate(fixture["envelopes"][0]))
    sealed = provider.encrypt_envelope(plain)
    assert sealed.key_epoch == 1
    assert provider.decrypt_envelope(sealed).payload == plain.payload

    legacy = WorkspaceKeyCrypto(keys[0]).encrypt_envelope(plain)
    assert legacy.key_epoch is None
    assert envelope_key_epoch(legacy) == 0
    assert provider.decrypt_envelope(legacy).payload == plain.payload


def test_snapshot_epoch_prefix_preserves_legacy_seal_and_aead_inputs(keys: dict[int, bytes]) -> None:
    data = b"derived SQLite snapshot\x00\xff"
    legacy = encrypt_snapshot_bytes(keys[0], data, 0)
    assert not legacy.startswith(b"notees-key-epoch:")
    assert snapshot_key_epoch(legacy) == 0
    assert decrypt_snapshot_bytes(keys[0], legacy) == data

    provider = WorkspaceKeyringCrypto(keys=keys, current_epoch=1)
    current = provider.encrypt_bytes(data)
    assert current.startswith(b"notees-key-epoch:v1:1\n")
    assert snapshot_key_epoch(current) == 1
    assert provider.decrypt_bytes(current) == data
    assert provider.decrypt_bytes(encrypt_bytes(keys[0], data)) == data


@pytest.mark.parametrize(
    "header",
    [
        b"notees-key-epoch:v2:1\n",
        b"notees-key-epoch:v1:01\n",
        b"notees-key-epoch:v1:-1\n",
        b"notees-key-epoch:v1:1.5\n",
        b"notees-key-epoch:v1:9007199254740992\n",
        b"notees-key-epoch:v1:1",
    ],
)
def test_malformed_snapshot_epoch_headers_fail_loud(header: bytes, provider: WorkspaceKeyringCrypto) -> None:
    with pytest.raises(ValueError, match="snapshot key-epoch|snapshot keyEpoch"):
        provider.decrypt_bytes(header + b"not-a-snapshot")


def test_missing_and_wrong_epoch_keys_fail_loud(fixture: dict[str, Any], keys: dict[int, bytes]) -> None:
    envelopes = [RelayEnvelope.model_validate(item) for item in fixture["envelopes"]]
    without_legacy = WorkspaceKeyringCrypto(keys={1: keys[1]}, current_epoch=1)
    with pytest.raises(ValueError, match="missing workspace key for epoch 0"):
        without_legacy.decrypt_envelope(envelopes[0])

    wrong_legacy = WorkspaceKeyringCrypto(keys={0: keys[1], 1: keys[1]}, current_epoch=1)
    with pytest.raises(ValueError, match="payload decryption failed"):
        wrong_legacy.decrypt_envelope(envelopes[0])

    current_snapshot = encrypt_snapshot_bytes(keys[1], b"snapshot", 1)
    with pytest.raises(ValueError, match="missing workspace key for epoch 1"):
        WorkspaceKeyringCrypto(keys={0: keys[0]}, current_epoch=0).decrypt_bytes(current_snapshot)


def test_plaintext_envelopes_are_refused(fixture: dict[str, Any], keys: dict[int, bytes]) -> None:
    plain = RelayEnvelope.model_validate(fixture["envelopes"][0]).model_copy(update={"payload": {"objectId": "x"}})
    provider = WorkspaceKeyringCrypto(keys={0: keys[0]}, current_epoch=0)
    with pytest.raises(ValueError, match="refusing plaintext envelope"):
        provider.decrypt_envelope(plain)


@pytest.mark.parametrize("key_epoch", [-1, 1.5, MAX_KEY_EPOCH + 1, "1", None, True])
def test_envelope_rejects_malformed_key_epoch_metadata(fixture: dict[str, Any], key_epoch: Any) -> None:
    raw = {**fixture["envelopes"][0], "keyEpoch": key_epoch}
    with pytest.raises(ValidationError, match="keyEpoch|key_epoch"):
        RelayEnvelope.model_validate(raw)


def test_envelope_model_accepts_safe_epochs_and_preserves_absence(fixture: dict[str, Any]) -> None:
    legacy = RelayEnvelope.model_validate(fixture["envelopes"][0])
    assert legacy.key_epoch is None and envelope_key_epoch(legacy) == 0
    assert "keyEpoch" not in legacy.model_dump(mode="json", by_alias=True, exclude_none=True)
    current = RelayEnvelope.model_validate({**fixture["envelopes"][0], "keyEpoch": MAX_KEY_EPOCH})
    assert envelope_key_epoch(current) == MAX_KEY_EPOCH
