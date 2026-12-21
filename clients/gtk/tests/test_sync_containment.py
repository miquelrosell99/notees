"""Containment specs: checkpoint upload gate, outbox survival across
wipes/epochs, cursor-halting envelope validation errors, and fail-closed
snapshot preflight before any wipe or cursor advance.
"""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import NAMESPACE_URL, uuid5

import pytest
from conftest import make_server_snapshot

from notees_gtk.core.api import (
    LegacyCatchUpResponse,
    NoteesClient,
    SnapshotMeta,
    SnapshotUploadResult,
)
from notees_gtk.core.protocol.clock import Clock, Hlc
from notees_gtk.core.protocol.crypto import WorkspaceKeyCrypto, encrypt_bytes
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.protocol.models import (
    PROTOCOL_VERSION,
    CatchUpPaginatedResponse,
    RelayEnvelope,
    WireEnvelope,
)
from notees_gtk.core.sync import SnapshotRestoreRefusedError, SyncEngine, snapshot_image_preflight_reason
from notees_gtk.data.errors import EnvelopeValidationError
from notees_gtk.data.store import LocalStore

WS = "ws-containment"
ACTOR = "actor-containment"
KEY = bytes([0x42] * 32)
CRYPTO = WorkspaceKeyCrypto(KEY)
BASE_TS = datetime(2026, 1, 1, 12, 0, 0, tzinfo=UTC)


def uid(name: str) -> str:
    return str(uuid5(NAMESPACE_URL, f"notees-gtk/containment/{name}"))


def make_env(
    op_type: str,
    payload: dict[str, Any],
    *,
    hlc: tuple[int, int] = (1, 0),
    affected: tuple[str, ...] = (),
) -> RelayEnvelope:
    return RelayEnvelope(
        id=new_uuid7(),
        protocolVersion=PROTOCOL_VERSION,
        workspaceId=WS,
        actorId=ACTOR,
        deviceId="containment-device",
        hlc=Hlc(physical=hlc[0], logical=hlc[1]),
        affectedNodeIds=list(affected),
        opType=op_type,
        payload=payload,
        timestamp=BASE_TS,
    )


def create_env(node_id: str, content: str = "node", *, hlc: tuple[int, int] = (1, 0)) -> RelayEnvelope:
    return make_env(
        "object.create",
        {
            "objectId": node_id,
            "parentId": None,
            "isEmbedded": False,
            "classIds": [],
            "contentAst": [{"type": "text", "text": content}],
        },
        hlc=hlc,
        affected=(node_id,),
    )


class ContainmentRelay(NoteesClient):
    """Minimal in-memory v4 relay for containment specs (no HTTP)."""

    def __init__(self) -> None:
        super().__init__("http://containment.test", api_key="k")
        self._ops: dict[str, tuple[int, WireEnvelope]] = {}
        self._next_seq = 0
        self.restore_epoch = 0
        self._snapshot_blob: bytes | None = None
        self._snapshot_gen = 0
        self.snapshot_up_to_seq: int | None = None
        self.snapshot_key_epoch = 0
        self.snapshot_sealed = False
        self.oldest_seq: int | None = None
        self.pruned_envelope_count: int | None = None
        self.legacy_ops: list[dict[str, Any]] = []
        self.uploaded_snapshots: list[tuple[bytes, int, int]] = []
        self.snapshot_data_calls = 0

    @property
    def snapshot_blob(self) -> bytes | None:
        return self._snapshot_blob

    @snapshot_blob.setter
    def snapshot_blob(self, value: bytes | None) -> None:
        self._snapshot_blob = value
        if value is not None:
            self._snapshot_gen += 1

    def receive_remote(self, *envelopes: RelayEnvelope) -> None:
        for env in envelopes:
            self._ingest_wire(CRYPTO.encrypt_envelope(env))

    def _ingest_wire(self, wire: WireEnvelope) -> int:
        existing = self._ops.get(wire.id)
        if existing is not None:
            return existing[0]
        self._next_seq += 1
        self._ops[wire.id] = (self._next_seq, wire)
        return self._next_seq

    def submit_batch(self, envelopes: list[WireEnvelope], *, actor_id: str | None = None) -> list[str]:
        saved: list[str] = []
        for env in envelopes:
            if env.id not in self._ops:
                saved.append(env.id)
            self._ingest_wire(env)
        return saved

    def catch_up(self, workspace_id: str, after_seq: int = 0, limit: int = 1000) -> CatchUpPaginatedResponse:
        assert workspace_id == WS
        ordered = sorted((row for row in self._ops.values() if row[0] > after_seq), key=lambda r: r[0])
        page = ordered[:limit]
        return CatchUpPaginatedResponse(
            envelopes=[wire for _, wire in page],
            next_after_seq=page[-1][0] if page else None,
            has_more=len(ordered) > len(page),
            restore_epoch=self.restore_epoch,
            total_remaining=len(ordered),
        )

    def catch_up_legacy(self, workspace_id: str, after_seq: int = 0, limit: int = 1000) -> LegacyCatchUpResponse:
        return LegacyCatchUpResponse(envelopes=[], next_after_seq=None, has_more=False, total_remaining=0)

    def snapshot_probe(self, workspace_id: str) -> SnapshotMeta:
        assert workspace_id == WS
        has_snapshot = self.snapshot_blob is not None
        latest = max((seq for seq, _ in self._ops.values()), default=0)
        return SnapshotMeta(
            snapshot_id=f"snap-{self._snapshot_gen}" if has_snapshot else "",
            has_snapshot=has_snapshot,
            restore_epoch=self.restore_epoch,
            up_to_seq=self.snapshot_up_to_seq if has_snapshot else None,
            key_epoch=self.snapshot_key_epoch,
            sealed=self.snapshot_sealed,
            oldest_seq=self.oldest_seq,
            latest_seq=latest,
            pruned_envelope_count=self.pruned_envelope_count,
            legacy_envelope_count=len(self.legacy_ops),
            legacy_max_seq=self.legacy_ops[-1]["seq"] if self.legacy_ops else 0,
        )

    def snapshot_data(self, workspace_id: str) -> bytes:
        assert workspace_id == WS
        self.snapshot_data_calls += 1
        assert self.snapshot_blob is not None
        return self.snapshot_blob

    def upload_snapshot(
        self, workspace_id: str, data: bytes, *, up_to_seq: int, key_epoch: int = 0
    ) -> SnapshotUploadResult:
        self.uploaded_snapshots.append((data, up_to_seq, key_epoch))
        return SnapshotUploadResult(
            snapshot_id="uploaded",
            workspace_id=workspace_id,
            up_to_seq=up_to_seq,
            key_epoch=key_epoch,
        )


@pytest.fixture
def store(tmp_path: Path) -> Iterator[LocalStore]:
    local = LocalStore(tmp_path / "store.db")
    yield local
    local.close()


def make_default_engine(relay: ContainmentRelay, store: LocalStore, *, page_size: int = 1000) -> SyncEngine:
    """Construct SyncEngine with production defaults (upload gate NOT opted in)."""
    return SyncEngine(
        relay,
        store,
        actor_id=ACTOR,
        workspace_id=WS,
        clock=Clock(device_id="containment-clock"),
        sleeper=lambda _seconds: None,
        page_size=page_size,
        crypto=CRYPTO,
    )


def outbox_rows(store: LocalStore) -> list[tuple[str, str, str | None]]:
    rows = store._conn.execute(  # noqa: SLF001
        "SELECT envelope_json, state, quarantine_reason FROM relay_outbox ORDER BY id ASC"
    ).fetchall()
    result: list[tuple[str, str, str | None]] = []
    for raw_json, state, reason in rows:
        result.append((json.loads(raw_json)["id"], state, reason))
    return sorted(result)


def test_default_engine_uploads_zero_checkpoints_but_syncs_push_pull_and_rebuild(
    store: LocalStore, tmp_path: Path
) -> None:
    relay = ContainmentRelay()
    relay.receive_remote(create_env(uid("remote-1"), "remote page", hlc=(1, 0)))
    pending = create_env(uid("local-1"), "local page", hlc=(2, 0))
    store.enqueue(pending)

    engine = make_default_engine(relay, store)
    assert engine.snapshot_upload_enabled is False

    push_result = engine.push()
    assert push_result.sent == 1
    assert store.pending_outbox(WS) == []

    pull_result = engine.pull()
    assert pull_result.applied == 1
    assert store.node(WS, uid("remote-1")) is not None
    assert store.cursor(WS) == 2
    assert relay.uploaded_snapshots == []

    # Explicit local rebuild still works with uploads disabled — never publishing a checkpoint.
    engine.rebuild_from_server()
    assert store.node(WS, uid("remote-1")) is not None
    assert store.node(WS, uid("local-1")) is not None
    assert relay.uploaded_snapshots == []

    # When explicitly opted in, the same engine publishes a restorable sealed checkpoint.
    opt_in = SyncEngine(
        relay,
        store,
        actor_id=ACTOR,
        workspace_id=WS,
        clock=Clock(device_id="containment-clock-2"),
        sleeper=lambda _seconds: None,
        crypto=CRYPTO,
        snapshot_upload_enabled=True,
    )
    assert opt_in.snapshot_upload_enabled is True
    relay.uploaded_snapshots.clear()
    opt_in.pull()
    assert len(relay.uploaded_snapshots) == 1
    sealed_blob, up_to_seq, key_epoch = relay.uploaded_snapshots[0]
    assert up_to_seq == store.cursor(WS)
    assert key_epoch == 0
    other = LocalStore(tmp_path / "other.db")
    try:
        assert other.restore_snapshot(CRYPTO.decrypt_bytes(sealed_blob), workspace_id=WS) is True
        assert other.node(WS, uid("remote-1")) is not None
    finally:
        other.close()


def test_wipe_and_rebuild_and_epoch_preserve_all_unacknowledged_outbox_states(store: LocalStore) -> None:
    pending = create_env(uid("pending-op"), "pending", hlc=(1, 0))
    quarantined = create_env(uid("quarantined-op"), "quarantined", hlc=(2, 0))
    store.enqueue(pending)
    store.enqueue(quarantined)
    store.quarantine_outbox([quarantined.id], "permanent 4xx")

    relay = ContainmentRelay()
    relay.receive_remote(pending)
    engine = make_default_engine(relay, store)

    store.apply_remote(create_env(uid("old-derived"), "derived", hlc=(1, 0)))
    store.wipe_derived(WS, keep_outbox=True)
    assert store.node(WS, uid("old-derived")) is None
    assert outbox_rows(store) == sorted(
        [
            (pending.id, "pending", None),
            (quarantined.id, "quarantined", "permanent 4xx"),
        ]
    )

    # Verified rebuild pushes the pending row once and never deletes the quarantined row.
    store.apply_remote(create_env(uid("old-derived-2"), "derived 2", hlc=(1, 0)))
    engine.rebuild_from_server()
    assert outbox_rows(store) == [(quarantined.id, "quarantined", "permanent 4xx")]
    assert quarantined.id not in relay._ops
    assert pending.id in relay._ops

    # restore_epoch wipe (no checkpoint needed on complete log) also preserves quarantined rows.
    pending2 = create_env(uid("pending-op-2"), "pending 2", hlc=(5, 0))
    store.enqueue(pending2)
    relay.restore_epoch = 4
    assert engine.maybe_restore_snapshot() is False
    assert store.stored_restore_epoch(WS) == 4
    assert outbox_rows(store) == sorted(
        [
            (pending2.id, "pending", None),
            (quarantined.id, "quarantined", "permanent 4xx"),
        ]
    )


def test_unknown_op_type_halts_cursor_fail_loud_without_recording_or_skipping(
    store: LocalStore,
) -> None:
    relay = ContainmentRelay()
    relay.receive_remote(create_env(uid("n1"), "first", hlc=(1, 0)))
    unknown = make_env("plugin.future_op", {"x": 1}, hlc=(2, 0))
    relay.receive_remote(unknown)
    relay.receive_remote(create_env(uid("n2"), "after unknown", hlc=(3, 0)))

    engine = make_default_engine(relay, store, page_size=1)
    with pytest.raises(EnvelopeValidationError, match="plugin.future_op"):
        engine.pull()

    # Page 1 committed cursor=1; page 2 aborted BEFORE cursor advance — never skipped to 3.
    assert store.cursor(WS) == 1
    assert store.node(WS, uid("n1")) is not None
    assert store.node(WS, uid("n2")) is None
    recorded = store._conn.execute(  # noqa: SLF001
        "SELECT COUNT(*) FROM relay_operations WHERE op_id = ?", (unknown.id,)
    ).fetchone()
    assert recorded[0] == 0


def test_invalid_payload_schema_halts_cursor_fail_loud(store: LocalStore) -> None:
    relay = ContainmentRelay()
    relay.receive_remote(make_env("object.create", {"objectId": "not-a-uuid", "parentId": None}))
    engine = make_default_engine(relay, store, page_size=1)
    with pytest.raises(EnvelopeValidationError):
        engine.pull()
    assert store.cursor(WS) == 0


def test_unversioned_snapshot_refused_untouched_and_explicit_rebuild_recovers(
    store: LocalStore, tmp_path: Path
) -> None:
    relay = ContainmentRelay()
    relay.receive_remote(create_env(uid("from-log"), "log content", hlc=(1, 0)))
    partial_blob = encrypt_bytes(
        KEY,
        make_server_snapshot(
            [{"id": uid("phantom"), "workspace_id": WS, "is_class": 0, "is_embedded": 0}],
            user_version=0,
        ),
    )
    relay.snapshot_blob = partial_blob
    relay.snapshot_sealed = True
    relay.snapshot_up_to_seq = 1

    store.apply_remote(create_env(uid("local-keep"), "kept", hlc=(1, 0)))
    pending = create_env(uid("pending-keep"), "pending", hlc=(2, 0))
    store.enqueue(pending)

    engine = make_default_engine(relay, store)
    with pytest.raises(SnapshotRestoreRefusedError, match="user_version = 0"):
        engine.maybe_restore_snapshot()
    assert store.cursor(WS) == 0
    assert store.node(WS, uid("local-keep")) is not None
    assert store.node(WS, uid("phantom")) is None
    assert store.node(WS, uid("from-log")) is None
    assert outbox_rows(store) == [(pending.id, "pending", None)]
    assert relay.snapshot_data_calls == 1

    # Hard refusal re-raises without re-downloading or silently falling through to catch-up.
    with pytest.raises(SnapshotRestoreRefusedError):
        engine.maybe_restore_snapshot()
    assert relay.snapshot_data_calls == 1

    # Explicit rebuildFromServer recovers from the complete unpruned log and pushes pending intent.
    engine.rebuild_from_server()
    assert store.node(WS, uid("from-log")) is not None
    assert store.node(WS, uid("phantom")) is None
    assert relay.uploaded_snapshots == []

    # Contrast: a versioned (user_version = 1) sealed snapshot restores through the snapshot path.
    valid_blob = encrypt_bytes(
        KEY,
        make_server_snapshot(
            [{"id": uid("valid-snap"), "workspace_id": WS, "is_class": 0, "is_embedded": 0}],
            user_version=1,
        ),
    )
    fresh = LocalStore(tmp_path / "fresh.db")
    try:
        relay2 = ContainmentRelay()
        relay2.snapshot_blob = valid_blob
        relay2.snapshot_sealed = True
        relay2.snapshot_up_to_seq = 7
        engine2 = make_default_engine(relay2, fresh)
        assert engine2.maybe_restore_snapshot() is True
        assert fresh.node(WS, uid("valid-snap")) is not None
        assert fresh.cursor(WS) == 7
        assert fresh.verified_seq(WS) == 0
    finally:
        fresh.close()


def test_epoch_change_refuses_before_wipe_on_pruned_or_bad_snapshot_and_preserves_outbox_on_valid(
    store: LocalStore,
) -> None:
    store.apply_remote(create_env(uid("old-local"), "old", hlc=(1, 0)))
    store.set_cursor(WS, 12)
    store.set_restore_epoch(WS, 0)
    pending = create_env(uid("epoch-pending"), "pending", hlc=(1, 0))
    quarantined = create_env(uid("epoch-quarantined"), "quarantined", hlc=(2, 0))
    store.enqueue(pending)
    store.enqueue(quarantined)
    store.quarantine_outbox([quarantined.id], "bad request")
    expected_outbox = sorted(
        [
            (pending.id, "pending", None),
            (quarantined.id, "quarantined", "bad request"),
        ]
    )

    # A: pruned new-epoch log with NO checkpoint refuses before wiping anything.
    relay = ContainmentRelay()
    relay.restore_epoch = 3
    relay.pruned_envelope_count = 5
    relay.oldest_seq = 6
    engine = make_default_engine(relay, store)
    with pytest.raises(SnapshotRestoreRefusedError, match="restore_epoch changed"):
        engine.maybe_restore_snapshot()
    assert store.node(WS, uid("old-local")) is not None
    assert store.cursor(WS) == 12
    assert store.stored_restore_epoch(WS) == 0
    assert outbox_rows(store) == expected_outbox

    # B: pruned new-epoch log with an UNVERSIONED checkpoint also refuses BEFORE wiping.
    relay.snapshot_blob = encrypt_bytes(
        KEY,
        make_server_snapshot(
            [{"id": uid("new-epoch-node"), "workspace_id": WS, "is_class": 0, "is_embedded": 0}],
            user_version=0,
        ),
    )
    relay.snapshot_sealed = True
    relay.snapshot_up_to_seq = 42
    with pytest.raises(SnapshotRestoreRefusedError, match="user_version = 0"):
        engine.maybe_restore_snapshot()
    assert store.node(WS, uid("old-local")) is not None
    assert store.cursor(WS) == 12
    assert store.stored_restore_epoch(WS) == 0
    assert outbox_rows(store) == expected_outbox

    # C: valid versioned sealed checkpoint restores cleanly, resets old dedupe/watermark,
    # and preserves BOTH pending and quarantined outbox rows.
    relay.snapshot_blob = encrypt_bytes(
        KEY,
        make_server_snapshot(
            [{"id": uid("new-epoch-node"), "workspace_id": WS, "is_class": 0, "is_embedded": 0}],
            user_version=1,
        ),
    )
    assert engine.maybe_restore_snapshot() is True
    assert store.node(WS, uid("old-local")) is None
    assert store.node(WS, uid("new-epoch-node")) is not None
    assert store.cursor(WS) == 42
    assert store.stored_restore_epoch(WS) == 3
    assert outbox_rows(store) == expected_outbox


def test_plaintext_snapshot_on_pruned_log_refuses_without_skipping_or_touching_store(
    store: LocalStore,
) -> None:
    relay = ContainmentRelay()
    relay.receive_remote(create_env(uid("log-node"), "log", hlc=(1, 0)))
    relay.snapshot_blob = make_server_snapshot(
        [{"id": uid("plain-snap"), "workspace_id": WS, "is_class": 0, "is_embedded": 0}],
        user_version=1,
    )
    relay.snapshot_sealed = False
    relay.snapshot_up_to_seq = 9
    relay.pruned_envelope_count = 5
    relay.oldest_seq = 6
    store.set_cursor(WS, 1)
    engine = make_default_engine(relay, store)

    with pytest.raises(SnapshotRestoreRefusedError, match="plaintext \\(sealed=false\\) on a pruned relay log"):
        engine.maybe_restore_snapshot()
    assert store.cursor(WS) == 1
    assert store.node(WS, uid("plain-snap")) is None
    assert relay.snapshot_data_calls == 1
    with pytest.raises(SnapshotRestoreRefusedError):
        engine.maybe_restore_snapshot()
    assert relay.snapshot_data_calls == 1


def test_snapshot_image_preflight_reason_unit() -> None:
    assert snapshot_image_preflight_reason(b"short") is not None
    assert snapshot_image_preflight_reason(b"X" * 100) is not None
    unversioned = sqlite3.connect(":memory:")
    try:
        unversioned.execute("CREATE TABLE t (id TEXT)")
        assert snapshot_image_preflight_reason(unversioned.serialize()) is not None
        unversioned.execute("PRAGMA user_version = 1")
        assert snapshot_image_preflight_reason(unversioned.serialize()) is None
    finally:
        unversioned.close()
