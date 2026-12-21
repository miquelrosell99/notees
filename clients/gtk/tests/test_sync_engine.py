"""Tests for the sync engine against a scripted in-memory fake relay.

The fake subclasses :class:`NoteesClient` (mypy-friendly, no mocking framework)
and overrides the four network methods with in-memory behavior. The engine's
injectable ``sleeper`` records backoff durations so retry schedules can be
asserted without waiting real seconds.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import NAMESPACE_URL, uuid5

import httpx
import pytest
from conftest import WsRelayStub, make_server_snapshot, wait_until

from notees_gtk.core.api import (
    AuthenticationError,
    ForbiddenError,
    LegacyCatchUpResponse,
    NetworkError,
    NoteesClient,
    QuarantinedError,
    RateLimitedError,
    ServerError,
    SnapshotMeta,
    SnapshotUploadResult,
    WorkspaceRef,
)
from notees_gtk.core.protocol.clock import Clock, Hlc
from notees_gtk.core.protocol.crypto import (
    WorkspaceKeyCrypto,
    decrypt_bytes,
    encrypt_bytes,
    encrypt_payload,
    generate_workspace_key,
)
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.protocol.models import (
    PROTOCOL_VERSION,
    CatchUpPaginatedResponse,
    RelayEnvelope,
    WireEnvelope,
    new_envelope,
)
from notees_gtk.core.sync import (
    SNAPSHOT_CHUNK_THRESHOLD,
    SNAPSHOT_COMPACT_THRESHOLD,
    SNAPSHOT_PART_SIZE,
    SNAPSHOT_UPLOAD_BODY_LIMIT,
    EnvelopeCrypto,
    PrunedRebuildSkippedError,
    PushResult,
    SnapshotRestoreRefusedError,
    SyncEngine,
)
from notees_gtk.data.store import LocalStore

WS = "ws-a"
ACTOR_A = "actor-a"
ACTOR_B = "actor-b"
# The fixed harness workspace key (the TS test-suite constant): every
# engine constructs WITH a provider — E2EE is the only mode — and tests
# that need a distinct key opt in explicitly.
TEST_WORKSPACE_KEY = bytes([0x42] * 32)
TEST_CRYPTO = WorkspaceKeyCrypto(TEST_WORKSPACE_KEY)
BASE_TS = datetime(2026, 1, 1, tzinfo=UTC)


def uid(label: str) -> str:
    """Deterministic test UUID — the strict payload validator requires UUID shapes."""
    from uuid import NAMESPACE_URL, uuid5

    return str(uuid5(NAMESPACE_URL, f"notees-gtk/test/{label}"))


def make_env(
    op_type: str,
    payload: dict[str, object],
    *,
    hlc: tuple[int, int] = (1, 0),
    actor: str = ACTOR_A,
    affected: tuple[str, ...] = (),
) -> RelayEnvelope:
    """Build a minimal valid envelope for engine tests."""
    return RelayEnvelope(
        id=new_uuid7(),
        protocolVersion=PROTOCOL_VERSION,
        workspaceId=WS,
        actorId=actor,
        deviceId="engine-test-device",
        hlc=Hlc(physical=hlc[0], logical=hlc[1]),
        affectedNodeIds=list(affected),
        opType=op_type,
        payload=payload,
        timestamp=BASE_TS,
    )


def create_env(
    node_id: str,
    *,
    parent_id: str | None = None,
    is_embedded: bool | None = None,
    content: object = None,
    hlc: tuple[int, int] = (1, 0),
    actor: str = ACTOR_A,
    **extra: object,
) -> RelayEnvelope:
    """Build an ``object.create`` envelope; ``content`` may be a token list or a bare string."""
    payload: dict[str, object] = {"objectId": node_id, "parentId": parent_id}
    if is_embedded is not None:
        payload["isEmbedded"] = is_embedded
    payload.update(extra)
    if content is not None:
        payload["contentAst"] = [{"type": "text", "text": content}] if isinstance(content, str) else content
    return make_env("object.create", payload, hlc=hlc, actor=actor, affected=(node_id,))


def content_env(node_id: str, content: object, *, hlc: tuple[int, int], actor: str = ACTOR_A) -> RelayEnvelope:
    """Build an ``object.update`` content envelope (token list or bare string)."""
    tokens = [{"type": "text", "text": content}] if isinstance(content, str) else content
    return make_env(
        "object.update", {"objectId": node_id, "contentAst": tokens}, hlc=hlc, actor=actor, affected=(node_id,)
    )


def _no_http(request: httpx.Request) -> httpx.Response:
    raise AssertionError(f"unexpected HTTP request: {request.url}")


class FakeRelayClient(NoteesClient):
    """Scripted in-memory relay standing in for the Notees server.

    Envelopes land in a seq-ordered operation log; ``batch_script`` queues
    exceptions to raise on subsequent ``submit_batch`` calls (one per call).
    """

    def __init__(self, workspace_id: str, *, base_url: str = "http://relay.fake", api_key: str | None = None) -> None:
        super().__init__(base_url, api_key=api_key, transport=httpx.MockTransport(_no_http))
        self.workspace_id = workspace_id
        self.crypto: EnvelopeCrypto = TEST_CRYPTO
        self._ops: dict[str, tuple[int, WireEnvelope]] = {}
        self.legacy_ops: list[dict[str, Any]] = []
        self.legacy_catch_up_calls = 0
        self._next_seq = 0
        self.restore_epoch = 0
        self.snapshot_blob: bytes | None = None
        self.snapshot_up_to_seq: int | None = None
        self.snapshot_key_epoch = 0
        self.snapshot_sealed = False
        self.pruned_envelope_count: int | None = None
        self.oldest_seq: int | None = None
        # Snapshot-upload recordings: (bytes, upToSeq, keyEpoch).
        self.uploaded_snapshots: list[tuple[bytes, int, int]] = []
        self.uploaded_parts: list[tuple[str, int, bytes]] = []
        self.committed_snapshots: list[tuple[str, int, int, int]] = []
        self.batch_script: list[BaseException] = []
        self.batch_calls: list[list[WireEnvelope]] = []
        self.catch_up_calls: list[int] = []
        self.snapshot_data_calls = 0

    def receive_remote(self, *envelopes: RelayEnvelope | WireEnvelope) -> None:
        """Simulate another device having pushed envelopes (sealed onto the v4 wire log)."""
        for item in envelopes:
            env = self.crypto.encrypt_envelope(item) if isinstance(item, RelayEnvelope) else item
            if env.id not in self._ops:
                self._next_seq += 1
                self._ops[env.id] = (self._next_seq, env)

    def submit_batch(self, envelopes: list[WireEnvelope], *, actor_id: str | None = None) -> list[str]:
        self.batch_calls.append(list(envelopes))
        if self.batch_script:
            raise self.batch_script.pop(0)
        saved: list[str] = []
        for env in envelopes:
            assert env.workspace_id == self.workspace_id
            if env.id in self._ops:
                continue  # duplicate envelope ids are silently ignored server-side
            self._next_seq += 1
            self._ops[env.id] = (self._next_seq, env)
            saved.append(env.id)
        return saved

    def catch_up(self, workspace_id: str, after_seq: int = 0, limit: int = 1000) -> CatchUpPaginatedResponse:
        assert workspace_id == self.workspace_id
        self.catch_up_calls.append(after_seq)
        ordered = sorted((seq, env) for seq, env in self._ops.values() if seq > after_seq)
        page = ordered[:limit]
        return CatchUpPaginatedResponse(
            envelopes=[env for _, env in page],
            next_after_seq=page[-1][0] if page else None,
            has_more=len(ordered) > len(page),
            restore_epoch=self.restore_epoch,
            total_remaining=len(ordered),
        )

    def snapshot_probe(self, workspace_id: str) -> SnapshotMeta:
        assert workspace_id == self.workspace_id
        has_snapshot = self.snapshot_blob is not None
        return SnapshotMeta(
            snapshot_id="snap-1" if has_snapshot else "",
            has_snapshot=has_snapshot,
            restore_epoch=self.restore_epoch,
            up_to_seq=self.snapshot_up_to_seq if has_snapshot else None,
            key_epoch=self.snapshot_key_epoch,
            sealed=self.snapshot_sealed,
            oldest_seq=self.oldest_seq,
            pruned_envelope_count=self.pruned_envelope_count,
            legacy_envelope_count=len(self.legacy_ops),
            legacy_max_seq=self.legacy_ops[-1]["seq"] if self.legacy_ops else 0,
        )

    def catch_up_legacy(self, workspace_id: str, after_seq: int = 0, limit: int = 1000) -> LegacyCatchUpResponse:
        assert workspace_id == self.workspace_id
        self.legacy_catch_up_calls += 1
        ordered = [row for row in self.legacy_ops if row["seq"] > after_seq]
        page = ordered[:limit]
        return LegacyCatchUpResponse(
            envelopes=page,
            next_after_seq=page[-1]["seq"] if page else None,
            has_more=len(ordered) > len(page),
            total_remaining=len(ordered),
        )

    def snapshot_data(self, workspace_id: str) -> bytes:
        assert workspace_id == self.workspace_id
        self.snapshot_data_calls += 1
        if self.snapshot_blob is None:
            raise AssertionError("no snapshot staged")
        return self.snapshot_blob

    def upload_snapshot(
        self, workspace_id: str, data: bytes, *, up_to_seq: int, key_epoch: int = 0
    ) -> SnapshotUploadResult:
        assert workspace_id == self.workspace_id
        self.uploaded_snapshots.append((data, up_to_seq, key_epoch))
        self.snapshot_blob = data
        self.snapshot_up_to_seq = up_to_seq
        self.snapshot_key_epoch = key_epoch
        self.snapshot_sealed = True
        if up_to_seq >= (self.legacy_ops[-1]["seq"] if self.legacy_ops else 0):
            self.legacy_ops = [row for row in self.legacy_ops if row["seq"] > up_to_seq]
        return SnapshotUploadResult(
            snapshot_id="uploaded-snap",
            workspace_id=workspace_id,
            up_to_seq=up_to_seq,
            key_epoch=key_epoch,
        )

    def upload_snapshot_part(self, workspace_id: str, upload: str, index: int, data: bytes) -> None:
        assert workspace_id == self.workspace_id
        if any(staged_upload == upload and staged_index == index for staged_upload, staged_index, _ in self.uploaded_parts):
            raise QuarantinedError(f"duplicate snapshot part {index}", status=422)
        self.uploaded_parts.append((upload, index, data))

    def commit_snapshot(
        self, workspace_id: str, upload: str, *, parts: int, up_to_seq: int, key_epoch: int = 0
    ) -> SnapshotUploadResult:
        assert workspace_id == self.workspace_id
        staged = sorted(
            (index, data) for staged_upload, index, data in self.uploaded_parts if staged_upload == upload
        )
        if len(staged) != parts or (staged and staged[-1][0] != parts - 1):
            raise QuarantinedError("parts mismatch", status=422)
        self.committed_snapshots.append((upload, parts, up_to_seq, key_epoch))
        self.snapshot_blob = b"".join(data for _, data in staged)
        self.snapshot_up_to_seq = up_to_seq
        self.snapshot_key_epoch = key_epoch
        self.snapshot_sealed = True
        return SnapshotUploadResult(
            snapshot_id="committed-snap",
            workspace_id=workspace_id,
            up_to_seq=up_to_seq,
            key_epoch=key_epoch,
        )


class RecordingSleeper:
    """Injectable engine sleeper that records durations instead of sleeping."""

    def __init__(self) -> None:
        self.durations: list[float] = []

    def __call__(self, seconds: float) -> None:
        self.durations.append(seconds)


def make_engine(
    relay: FakeRelayClient,
    store: LocalStore,
    *,
    actor: str = ACTOR_A,
    sleeper: RecordingSleeper | None = None,
    clock: Clock | None = None,
    page_size: int = 1000,
    crypto: EnvelopeCrypto = TEST_CRYPTO,
    snapshot_upload_limit: int = SNAPSHOT_UPLOAD_BODY_LIMIT,
    snapshot_compact_threshold: int = SNAPSHOT_COMPACT_THRESHOLD,
    snapshot_chunk_threshold: int = SNAPSHOT_CHUNK_THRESHOLD,
    snapshot_part_size: int = SNAPSHOT_PART_SIZE,
    snapshot_self_heal_behind_ops: int = 10_000,
    snapshot_upload_enabled: bool = True,
    on_diagnostic: Any = None,
) -> SyncEngine:
    """Build an engine for engine specs (upload pipeline opted in by default).

    Production ``SyncEngine`` defaults ``snapshot_upload_enabled`` to False;
    containment specs pass ``snapshot_upload_enabled=False`` explicitly.
    """
    return SyncEngine(
        relay,
        store,
        actor_id=actor,
        workspace_id=WS,
        sleeper=sleeper if sleeper is not None else RecordingSleeper(),
        clock=clock,
        page_size=page_size,
        crypto=crypto,
        snapshot_upload_limit=snapshot_upload_limit,
        snapshot_compact_threshold=snapshot_compact_threshold,
        snapshot_chunk_threshold=snapshot_chunk_threshold,
        snapshot_part_size=snapshot_part_size,
        snapshot_self_heal_behind_ops=snapshot_self_heal_behind_ops,
        snapshot_upload_enabled=snapshot_upload_enabled,
        on_diagnostic=on_diagnostic,
    )


@pytest.fixture
def store(tmp_path: Path) -> LocalStore:
    return LocalStore(tmp_path / "store.db")


class TestPush:
    def test_push_drains_outbox_in_chunks_of_100(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        for i in range(150):
            store.enqueue(create_env(str(uuid5(NAMESPACE_URL, f"notees-gtk/test/n{i}"))))
        result = make_engine(relay, store).push()
        assert result == PushResult(sent=150, quarantined=0)
        assert [len(call) for call in relay.batch_calls] == [100, 50]
        assert store.pending_outbox(WS) == []

    def test_pushed_chunk_is_applied_to_local_cache(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        store.enqueue(create_env(uid("n1"), content="hello", hlc=(2, 0)))
        result = make_engine(relay, store).push()
        assert result.sent == 1
        row = store.node(WS, uid("n1"))
        assert row is not None and row.content_plain == "hello"

    def test_whole_chunk_ack_despite_saved_ids_omitting_duplicates(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        env = create_env(uid("n1"))
        store.enqueue(env)
        relay._ops[env.id] = (1, env)  # server already stored it → saved_ids omits it
        result = make_engine(relay, store).push()
        assert result.sent == 1
        assert store.pending_outbox(WS) == []

    def test_quarantined_chunk_is_parked_and_never_retried(self, store: LocalStore, tmp_path: Path) -> None:
        relay = FakeRelayClient(WS)
        relay.batch_script = [QuarantinedError("unknown op type", status=422)]
        store.enqueue(create_env(uid("n1")))
        engine = make_engine(relay, store)
        assert engine.push() == PushResult(sent=0, quarantined=1)
        assert engine.push() == PushResult(sent=0, quarantined=0)
        assert len(relay.batch_calls) == 1  # quarantined chunk is not retried
        store.close()
        with sqlite3.connect(tmp_path / "store.db") as raw:
            row = raw.execute("SELECT state, quarantine_reason FROM relay_outbox").fetchone()
        assert row == ("quarantined", "unknown op type")

    def test_quarantined_chunk_does_not_stop_later_chunks(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.batch_script = [QuarantinedError("bad chunk", status=422)]
        for i in range(101):
            store.enqueue(create_env(str(uuid5(NAMESPACE_URL, f"notees-gtk/test/n{i}"))))
        result = make_engine(relay, store).push()
        assert result == PushResult(sent=1, quarantined=100)
        assert [len(call) for call in relay.batch_calls] == [100, 1]

    @pytest.mark.parametrize("failure", [AuthenticationError("expired"), ForbiddenError("no access")])
    def test_auth_failures_abort_push_and_keep_outbox(self, store: LocalStore, failure: BaseException) -> None:
        relay = FakeRelayClient(WS)
        relay.batch_script = [failure]
        store.enqueue(create_env(uid("n1")))
        store.enqueue(create_env(uid("n2")))
        engine = make_engine(relay, store)
        with pytest.raises(type(failure)):
            engine.push()
        assert len(relay.batch_calls) == 1  # no retries on auth failure
        assert len(store.pending_outbox(WS)) == 2

    def test_network_errors_follow_backoff_schedule_then_give_up(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.batch_script = [NetworkError("boom")] * 5
        sleeper = RecordingSleeper()
        store.enqueue(create_env(uid("n1")))
        result = make_engine(relay, store, sleeper=sleeper).push()
        assert result == PushResult(sent=0, quarantined=0)
        assert sleeper.durations == [5, 15, 60, 300]
        assert len(relay.batch_calls) == 5
        assert len(store.pending_outbox(WS)) == 1  # outbox left intact for next round

    def test_retry_succeeds_after_transient_failures(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.batch_script = [NetworkError("x"), ServerError("y", status=500)]
        sleeper = RecordingSleeper()
        store.enqueue(create_env(uid("n1")))
        result = make_engine(relay, store, sleeper=sleeper).push()
        assert result == PushResult(sent=1, quarantined=0)
        assert sleeper.durations == [5, 15]
        assert store.pending_outbox(WS) == []

    def test_rate_limited_honors_retry_after_then_schedule(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.batch_script = [RateLimitedError("slow", retry_after=2.5), RateLimitedError("slow")]
        sleeper = RecordingSleeper()
        store.enqueue(create_env(uid("n1")))
        result = make_engine(relay, store, sleeper=sleeper).push()
        assert result.sent == 1
        assert sleeper.durations == [2.5, 15]

    def test_auth_error_mid_retry_aborts_immediately(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.batch_script = [NetworkError("x"), AuthenticationError("expired")]
        sleeper = RecordingSleeper()
        store.enqueue(create_env(uid("n1")))
        engine = make_engine(relay, store, sleeper=sleeper)
        with pytest.raises(AuthenticationError):
            engine.push()
        assert sleeper.durations == [5]


class TestPull:
    def test_pull_pages_until_final_next_after_seq_is_adopted(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.receive_remote(*(create_env(str(uuid5(NAMESPACE_URL, f"notees-gtk/test/n{i}"))) for i in range(250)))
        result = make_engine(relay, store, page_size=100).pull()
        assert result.applied == 250
        assert result.cursor == 250
        assert relay.catch_up_calls == [0, 100, 200]
        assert store.cursor(WS) == 250

    def test_pull_continues_from_persisted_cursor(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.receive_remote(create_env(uid("n1")), create_env(uid("n2")))
        store.set_cursor(WS, 1)
        result = make_engine(relay, store).pull()
        assert result.applied == 1
        assert relay.catch_up_calls == [1]
        assert result.cursor == 2

    def test_pull_never_double_applies_overlap_with_live_apply(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        env = create_env(uid("n1"), content="hi", hlc=(2, 0))
        relay.receive_remote(env)
        assert store.apply_remote(env) is True  # live frame arrives first
        result = make_engine(relay, store).pull()
        assert result.applied == 0  # catch-up overlap deduped by op id
        assert len(store.nodes(WS)) == 1
        assert store.node(WS, uid("n1")).content_plain == "hi"

    def test_pull_applies_newest_content_and_skips_stale_lww(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        # Server log order (ascending seq) but the HLC clocks are out of order.
        relay.receive_remote(create_env(uid("n1"), content="first", hlc=(1, 0)))
        relay.receive_remote(content_env(uid("n1"), "newer", hlc=(20, 0)))
        relay.receive_remote(content_env(uid("n1"), "stale", hlc=(10, 0)))
        result = make_engine(relay, store).pull()
        assert result.applied == 2  # create + newer content; stale skipped
        row = store.node(WS, uid("n1"))
        assert row is not None and row.content_plain == "newer"

    def test_pull_empty_page_keeps_cursor(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        store.set_cursor(WS, 9)
        result = make_engine(relay, store).pull()
        assert result.applied == 0
        assert result.cursor == 9
        assert store.cursor(WS) == 9


class TestSyncConvergence:
    def test_full_sync_loop_converges_two_clients(self, tmp_path: Path) -> None:
        relay = FakeRelayClient(WS)
        store_a = LocalStore(tmp_path / "a.db")
        store_b = LocalStore(tmp_path / "b.db")
        engine_a = make_engine(relay, store_a, actor=ACTOR_A)
        engine_b = make_engine(relay, store_b, actor=ACTOR_B)

        store_a.enqueue(create_env(uid("root")))
        store_a.enqueue(create_env(uid("child"), parent_id=uid("root")))
        store_a.enqueue(
            make_env(
                "object.update",
                {"objectId": uid("root"), "icon": "📄", "contentAst": [{"type": "text", "text": "Hello"}]},
                hlc=(5, 0),
                affected=(uid("root"),),
            )
        )
        assert engine_a.push() == PushResult(sent=3, quarantined=0)

        pulled = engine_b.pull()
        assert pulled.applied == 3
        assert pulled.cursor == 3
        assert store_b.node(WS, uid("root")) is not None and store_b.node(WS, uid("root")).icon == "📄"
        assert store_b.node(WS, uid("child")) is not None and store_b.node(WS, uid("child")).parent_id == uid("root")
        assert store_b.node(WS, uid("root")).content_plain == "Hello"

        # The catch-up echo of A's own pushed ops must not double-apply anywhere.
        assert engine_a.pull().applied == 0
        assert engine_b.pull().applied == 0

        # B edits; both sides converge after one sync round each.
        store_b.enqueue(content_env(uid("root"), "v2", hlc=(9, 0), actor=ACTOR_B))
        engine_b.sync()
        engine_a.sync()
        row_a = store_a.node(WS, uid("root"))
        row_b = store_b.node(WS, uid("root"))
        assert row_a is not None and row_a.content_plain == "v2"
        assert row_a == row_b


class TestSync:
    def test_sync_pushes_then_pulls(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.receive_remote(create_env(uid("theirs"), actor=ACTOR_B))
        relay.receive_remote(content_env(uid("theirs"), "remote text", hlc=(3, 0), actor=ACTOR_B))
        store.enqueue(create_env(uid("mine")))
        make_engine(relay, store).sync()
        assert store.pending_outbox(WS) == []
        assert store.node(WS, uid("mine")) is not None
        row = store.node(WS, uid("theirs"))
        assert row is not None and row.content_plain == "remote text"
        assert store.cursor(WS) == 3


class TestSnapshotRestore:
    def test_restore_epoch_change_wipes_cursor_and_cache(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.restore_epoch = 3
        store.apply_remote(create_env(uid("old")))
        store.set_cursor(WS, 12)
        store.set_restore_epoch(WS, 0)
        engine = make_engine(relay, store)
        assert engine.maybe_restore_snapshot() is False  # no snapshot staged
        assert store.cursor(WS) == 0
        assert store.node(WS, uid("old")) is None
        assert store.stored_restore_epoch(WS) == 3

    def test_newer_snapshot_restores_nodes_and_sets_cursor(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        # Every client is keyed: the snapshot restores sealed (the harness key).
        relay.snapshot_blob = encrypt_bytes(
            TEST_WORKSPACE_KEY,
            make_server_snapshot(
                [
                    {"id": uid("n1"), "workspace_id": WS, "is_class": 0, "is_embedded": 0, "content": "one", "updated_at": None},
                    {
                        "id": uid("n2"),
                        "workspace_id": WS,
                        "is_class": 0,
                        "is_embedded": 1,
                        "parent_id": uid("n1"),
                        "content": "two",
                        "updated_at": None,
                    },
                ]
            ),
        )
        relay.snapshot_sealed = True
        relay.snapshot_up_to_seq = 42
        engine = make_engine(relay, store)
        assert engine.maybe_restore_snapshot() is True
        rows = store.nodes(WS, include_inactive=True)
        assert sorted(row.id for row in rows) == [uid("n1"), uid("n2")]
        assert store.node(WS, uid("n1")).content == "one"
        assert store.cursor(WS) == 42
        # Second call: snapshot no longer newer than the cursor → no re-download.
        assert engine.maybe_restore_snapshot() is False
        assert relay.snapshot_data_calls == 1

    def test_epoch_change_plus_snapshot_wipes_then_restores(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.restore_epoch = 7
        relay.snapshot_blob = encrypt_bytes(
            TEST_WORKSPACE_KEY,
            make_server_snapshot(
                [{"id": uid("fresh"), "workspace_id": WS, "is_class": 0, "is_embedded": 0, "content": "restored", "updated_at": None}]
            ),
        )
        relay.snapshot_sealed = True
        relay.snapshot_up_to_seq = 42
        store.apply_remote(create_env(uid("stale-local")))
        store.set_cursor(WS, 100)
        engine = make_engine(relay, store)
        assert engine.maybe_restore_snapshot() is True
        assert store.node(WS, uid("stale-local")) is None
        row = store.node(WS, uid("fresh"))
        assert row is not None and row.content == "restored"
        assert store.cursor(WS) == 42
        assert store.stored_restore_epoch(WS) == 7

    def test_corrupt_snapshot_blob_fails_loud_and_keeps_state(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.snapshot_blob = encrypt_bytes(TEST_WORKSPACE_KEY, b"this is not a sqlite database")
        relay.snapshot_sealed = True
        relay.snapshot_up_to_seq = 9
        store.apply_remote(create_env(uid("local"), content="kept", hlc=(2, 0)))
        store.set_cursor(WS, 5)
        engine = make_engine(relay, store)
        with pytest.raises(SnapshotRestoreRefusedError, match="not a complete SQLite database image"):
            engine.maybe_restore_snapshot()
        row = store.node(WS, uid("local"))
        assert row is not None and row.content_plain == "kept"
        assert store.cursor(WS) == 5
        # Refused checkpoints re-raise without re-downloading or falling through.
        with pytest.raises(SnapshotRestoreRefusedError):
            engine.maybe_restore_snapshot()
        assert relay.snapshot_data_calls == 1

    def test_snapshot_older_than_cursor_is_skipped(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.snapshot_blob = make_server_snapshot(
            [{"id": uid("n1"), "workspace_id": WS, "is_class": 0, "is_embedded": 0, "updated_at": None}]
        )
        relay.snapshot_up_to_seq = 42
        store.set_cursor(WS, 100)
        engine = make_engine(relay, store)
        assert engine.maybe_restore_snapshot() is False
        assert relay.snapshot_data_calls == 0


class TestClockMerge:
    """Pull must merge received HLCs into the local clock.

    With a server clock ahead of the client's wall clock, an unmerged local
    clock restarts at Hlc(0,0) each launch and the server-side LWW gate drops
    the client's edits ("Save" appears to do nothing).
    """

    def test_pull_advances_shared_clock_past_received_hlc(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        future = (10**15, 0)  # far-future server clock, ahead of any wall time
        relay.receive_remote(create_env(uid("remote-node"), hlc=future))
        clock = Clock("device-under-test")
        make_engine(relay, store, clock=clock).pull()
        stamped = new_envelope(
            workspace_id=WS,
            actor_id=ACTOR_A,
            device_id="device-under-test",
            op_type="object.update",
            payload={"objectId": uid("remote-node"), "contentAst": []},
            clock=clock,
        )
        assert (stamped.hlc.physical, stamped.hlc.logical) > future

    def test_pull_merges_across_pages(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.receive_remote(
            create_env(uid("a"), hlc=(10**15, 0)),
            create_env(uid("b"), hlc=(10**15, 5)),
        )
        clock = Clock("device-under-test")
        make_engine(relay, store, clock=clock, page_size=1).pull()
        stamped = new_envelope(
            workspace_id=WS,
            actor_id=ACTOR_A,
            device_id="device-under-test",
            op_type="object.update",
            payload={"objectId": uid("a"), "contentAst": []},
            clock=clock,
        )
        assert (stamped.hlc.physical, stamped.hlc.logical) > (10**15, 5)


def test_window_wires_shared_clock_into_engine() -> None:
    """Static guard: the GTK window cannot be imported headless, so assert on
    source that the engine receives the same Clock instance the editor stamps
    envelopes with (otherwise merged HLC state would not be shared)."""
    source = (Path(__file__).resolve().parent.parent / "src" / "notees_gtk" / "ui" / "window.py").read_text(
        encoding="utf-8"
    )
    assert "clock=self._clock" in source


class _NoProgressRelay(FakeRelayClient):
    """Relay that claims more data but never advances the seq cursor."""

    def catch_up(self, workspace_id: str, after_seq: int = 0, limit: int = 1000) -> CatchUpPaginatedResponse:
        self.catch_up_calls.append(after_seq)
        return CatchUpPaginatedResponse(
            envelopes=[TEST_CRYPTO.encrypt_envelope(create_env(uid("stuck")))],
            next_after_seq=after_seq,
            has_more=True,
        )


class TestPullNoProgressGuard:
    def test_pull_breaks_when_the_server_makes_no_progress(self, store: LocalStore) -> None:
        relay = _NoProgressRelay(WS)
        result = make_engine(relay, store).pull()
        assert relay.catch_up_calls == [0]  # exactly one call — no infinite loop
        assert result.cursor == 0
        assert store.cursor(WS) == 0


# ---------------------------------------------------------------- realtime


def _ops_frame(*envelopes: RelayEnvelope | WireEnvelope) -> dict[str, object]:
    serialized = [
        (TEST_CRYPTO.encrypt_envelope(env) if isinstance(env, RelayEnvelope) else env).model_dump(
            mode="json", by_alias=True, exclude_none=True
        )
        for env in envelopes
    ]
    return {"type": "ops", "wsProtocolVersion": 2, "envelopes": serialized, "seqs": {}}


def _hello(restore_epoch: int, latest_seq: int) -> dict[str, object]:
    return {"type": "hello", "wsProtocolVersion": 2, "restoreEpoch": restore_epoch, "latestSeq": latest_seq}


class TestRealtime:
    """Engine wiring for the WS acceleration path (in-process stub relay).

    Each test uses ONE client for both paths: HTTP methods are the fake
    relay's in-memory overrides; the WS subscription connects to the real
    in-process stub server (via base_url + api_key).
    """

    def test_start_realtime_applies_remote_ops_frame_end_to_end(self, store: LocalStore, tmp_path: Path) -> None:
        def on_connect(conn: object, _index: int) -> None:
            conn.send(json.dumps(_hello(0, 0)))
            conn.send(json.dumps(_ops_frame(create_env(uid("live-node"), content="live"))))

        with WsRelayStub(on_connect=on_connect) as stub:
            relay = FakeRelayClient(WS, base_url=f"http://127.0.0.1:{stub.port}", api_key="k")
            engine = make_engine(relay, store)
            engine.start_realtime()
            try:
                assert wait_until(lambda: store.node(WS, uid("live-node")) is not None)
                assert store.node(WS, uid("live-node")).content_plain == "live"
            finally:
                engine.stop_realtime()
            # The stub records the close code on its own handler thread; wait
            # for it instead of asserting immediately after stop.
            assert wait_until(lambda: stub.close_codes == [1000])

    def test_hello_with_newer_latest_seq_triggers_pull_from_cursor(self, store: LocalStore) -> None:
        def on_connect(conn: object, _index: int) -> None:
            conn.send(json.dumps(_hello(0, 1)))

        with WsRelayStub(on_connect=on_connect) as stub:
            relay = FakeRelayClient(WS, base_url=f"http://127.0.0.1:{stub.port}", api_key="k")
            relay.receive_remote(create_env(uid("pulled-node"), content="via catch-up"))
            engine = make_engine(relay, store)
            engine.start_realtime()
            try:
                assert wait_until(lambda: store.node(WS, uid("pulled-node")) is not None)
                assert store.node(WS, uid("pulled-node")).content_plain == "via catch-up"
                assert relay.catch_up_calls == [0]  # the pull ran from the stored cursor
            finally:
                engine.stop_realtime()

    def test_hello_restore_epoch_bump_wipes_and_pulls(self, store: LocalStore) -> None:
        def on_connect(conn: object, _index: int) -> None:
            conn.send(json.dumps(_hello(7, 1)))

        with WsRelayStub(on_connect=on_connect) as stub:
            relay = FakeRelayClient(WS, base_url=f"http://127.0.0.1:{stub.port}", api_key="k")
            relay.restore_epoch = 7  # consistent with the hello the stub sends
            relay.receive_remote(create_env(uid("post-restore-node")))
            store.apply_remote(create_env(uid("stale-local")))
            store.set_restore_epoch(WS, 0)
            engine = make_engine(relay, store)
            engine.start_realtime()
            try:
                assert wait_until(lambda: store.node(WS, uid("post-restore-node")) is not None)
                assert store.node(WS, uid("stale-local")) is None  # wiped
                assert store.stored_restore_epoch(WS) == 7
                assert engine.realtime_restore_epoch == 7
            finally:
                engine.stop_realtime()

    def test_buffer_during_pull_applies_envelope_exactly_once(self, store: LocalStore, tmp_path: Path) -> None:
        """An ops frame arriving mid-catch-up buffers; the pull applies the same
        envelope through the page and the drain dedupes — one relay_operations
        row, one node."""

        class RtRelay(FakeRelayClient):
            def __init__(self, workspace_id: str, stub: WsRelayStub) -> None:
                super().__init__(workspace_id, base_url=f"http://127.0.0.1:{stub.port}", api_key="k")
                self._stub = stub
                self.pushed_during_pull = False

            def catch_up(self, workspace_id: str, after_seq: int = 0, limit: int = 1000) -> CatchUpPaginatedResponse:
                if not self.pushed_during_pull:
                    self.pushed_during_pull = True
                    self._stub.send_all(_ops_frame(shared))  # same envelope, live path
                return super().catch_up(workspace_id, after_seq=after_seq, limit=limit)

        def on_connect(conn: object, _index: int) -> None:
            conn.send(json.dumps(_hello(0, 1)))

        with WsRelayStub(on_connect=on_connect) as stub:
            relay = RtRelay(WS, stub)
            shared = create_env(uid("overlap-node"), content="once")
            relay.receive_remote(shared)
            engine = make_engine(relay, store)
            engine.start_realtime()
            try:
                assert wait_until(lambda: store.node(WS, uid("overlap-node")) is not None)
                assert wait_until(lambda: relay.pushed_during_pull)
                assert wait_until(lambda: not engine._pull_in_flight)  # pull + drain finished
                with sqlite3.connect(tmp_path / "store.db") as raw:
                    op_count = raw.execute("SELECT COUNT(*) FROM relay_operations").fetchone()[0]
                assert op_count == 1  # catch-up applied it; the buffered copy deduped
            finally:
                engine.stop_realtime()

    def test_stop_realtime_does_not_reconnect(self, store: LocalStore) -> None:
        def on_connect(conn: object, _index: int) -> None:
            conn.send(json.dumps(_hello(0, 0)))

        with WsRelayStub(on_connect=on_connect) as stub:
            relay = FakeRelayClient(WS, base_url=f"http://127.0.0.1:{stub.port}", api_key="k")
            engine = make_engine(relay, store)
            engine.start_realtime()
            assert wait_until(lambda: stub.connection_count() == 1)
            engine.stop_realtime()
            time.sleep(0.5)  # beyond the fast reconnect schedule
            assert stub.connection_count() == 1
            assert engine.realtime_latest_seq is None

    def test_pull_restore_epoch_change_wipes_and_repulls(self, store: LocalStore) -> None:
        """A catch-up page advertising a new restore epoch wipes and restarts
        from seq 0 (HTTP path — no realtime needed)."""
        relay = FakeRelayClient(WS)
        relay.receive_remote(create_env(uid("post-epoch-node")))
        relay.restore_epoch = 5
        store.apply_remote(create_env(uid("stale-local")))
        store.set_restore_epoch(WS, 0)
        store.set_cursor(WS, 9)
        result = make_engine(relay, store).pull()
        assert store.node(WS, uid("stale-local")) is None  # wiped
        assert store.node(WS, uid("post-epoch-node")) is not None  # re-pulled from 0
        assert store.stored_restore_epoch(WS) == 5
        assert result.cursor == 1


# --- E2EE boundary: wire ciphertext, plaintext mirror ------------------


class TestE2eeBoundary:
    """The engine's custody boundary on the FakeRelayClient harness: push seals
    a copy (outbox + mirror stay plaintext), pull decrypts at the apply
    chokepoint, snapshot blobs decrypt at download, and two devices converge
    on the same key. Every engine constructs WITH a provider — E2EE is the
    only mode; a workspace whose key the client cannot resolve never gets an
    engine (the UI's locked banner), and there is no plaintext fallback."""

    def _keyed_engine(self, relay: FakeRelayClient, store: LocalStore, key: bytes) -> SyncEngine:
        relay.crypto = WorkspaceKeyCrypto(key)
        return make_engine(relay, store, crypto=relay.crypto)

    def test_push_seals_the_wire_copy_but_keeps_the_mirror_plaintext(self, store: LocalStore) -> None:
        key = generate_workspace_key()
        relay = FakeRelayClient(WS)
        relay.crypto = WorkspaceKeyCrypto(key)
        store.enqueue(create_env(uid("n1"), content="secret meeting notes", hlc=(2, 0)))
        engine = self._keyed_engine(relay, store, key)
        assert engine.push() == PushResult(sent=1, quarantined=0)

        # The wire saw ciphertext; the local mirror kept the plaintext.
        wire_env = relay._ops[relay.batch_calls[0][0].id][1]
        assert "$e" in wire_env.payload
        row = store.node(WS, uid("n1"))
        assert row is not None and row.content_plain == "secret meeting notes"
        assert store.pending_outbox(WS) == []

    def test_pull_decrypts_before_apply_and_converges_a_second_device(self, tmp_path: Path) -> None:
        key = generate_workspace_key()
        relay = FakeRelayClient(WS)
        relay.crypto = WorkspaceKeyCrypto(key)
        pusher_store = LocalStore(tmp_path / "a.db")
        pusher = self._keyed_engine(relay, pusher_store, key)
        pusher_store.enqueue(create_env(uid("shared"), content="shared secret", hlc=(2, 0)))
        assert pusher.push().sent == 1

        # Second device, same workspace key, fresh replica.
        b_store = LocalStore(tmp_path / "b.db")
        b_engine = self._keyed_engine(relay, b_store, key)
        result = b_engine.pull()
        assert result.applied == 1
        row = b_store.node(WS, uid("shared"))
        assert row is not None and row.content_plain == "shared secret"

    def test_tampered_ciphertext_with_a_key_fails_loud(self, store: LocalStore) -> None:
        key = generate_workspace_key()
        relay = FakeRelayClient(WS)
        relay.crypto = WorkspaceKeyCrypto(key)
        sealed = WorkspaceKeyCrypto(key).encrypt_envelope(create_env(uid("sealed"), content="hidden"))
        tampered_payload = dict(sealed.payload["$e"])
        tampered_payload["ct"] = tampered_payload["ct"][:-2] + (
            "AA" if not tampered_payload["ct"].endswith("AA") else "BB"
        )
        relay.receive_remote(sealed.model_copy(update={"payload": {"$e": tampered_payload}}))
        engine = self._keyed_engine(relay, store, key)
        with pytest.raises(ValueError, match="decryption failed"):
            engine.pull()

    def test_set_crypto_swaps_the_provider_between_rounds(self, store: LocalStore) -> None:
        key = generate_workspace_key()
        relay = FakeRelayClient(WS)
        relay.crypto = WorkspaceKeyCrypto(key)
        store.enqueue(create_env(uid("n1"), content="first key", hlc=(2, 0)))
        engine = make_engine(relay, store)  # the harness key seals from the start
        engine.push()
        assert "$e" in relay.batch_calls[0][0].payload

        engine.set_crypto(WorkspaceKeyCrypto(key))
        store.enqueue(create_env(uid("n2"), content="sealed now", hlc=(3, 0)))
        engine.push()
        wire = relay._ops[relay.batch_calls[1][0].id][1]
        assert "$e" in wire.payload  # the new chunk seals under the swapped key
        assert engine._crypto.decrypt_envelope(wire).id == wire.id  # …which opens it

        assert store.node(WS, uid("n2")) is not None  # mirror self-apply stayed plaintext throughout

    def test_snapshot_download_decrypts_when_keyed(self, store: LocalStore, tmp_path: Path) -> None:
        key = generate_workspace_key()
        blob = make_server_snapshot([{"id": uid("snap-node"), "is_class": 1, "workspace_id": WS}])
        relay = FakeRelayClient(WS)
        relay.snapshot_blob = encrypt_bytes(key, blob)
        relay.snapshot_sealed = True  # the meta's declaration is what authorizes the decrypt
        relay.snapshot_up_to_seq = 7
        store.set_cursor(WS, 1)
        engine = self._keyed_engine(relay, store, key)
        assert engine.maybe_restore_snapshot() is True
        assert store.node(WS, uid("snap-node")) is not None
        assert store.cursor(WS) == 7

class TestSealedSnapshotContract:
    """The `sealed` meta declaration is the restore contract (WIRE.md):
    clients decrypt and restore ONLY sealed images; a plaintext server image
    is skipped with a counted warning and the log is replayed instead."""

    def test_keyed_client_skips_plaintext_server_image_and_replays_the_log(
        self, store: LocalStore, caplog: pytest.LogCaptureFixture
    ) -> None:
        """The empty-store trap: a plaintext self-heal image claiming
        up_to_seq=latest must never be restored into a keyed workspace —
        catch-up from the durable cursor covers the content instead."""
        key = generate_workspace_key()
        relay = FakeRelayClient(WS)
        relay.crypto = WorkspaceKeyCrypto(key)
        # The server's self-heal image: a plaintext derived store, meta NOT sealed.
        relay.snapshot_blob = make_server_snapshot(
            [{"id": uid("img-node"), "workspace_id": WS, "is_class": 0, "is_embedded": 0, "updated_at": None}]
        )
        relay.snapshot_sealed = False
        relay.snapshot_up_to_seq = 42
        # The real content lives in the log past the durable cursor (seq 5).
        for i in range(5):
            relay.receive_remote(create_env(uid(f"filler-{i}"), hlc=(1, i)))
        relay.receive_remote(create_env(uid("log-node"), content="from the log", hlc=(2, 0)))
        store.set_cursor(WS, 5)
        relay.crypto = WorkspaceKeyCrypto(key)
        engine = make_engine(relay, store, crypto=relay.crypto)

        with caplog.at_level(logging.WARNING):
            assert engine.maybe_restore_snapshot() is False
        assert engine.skipped_snapshots == 1
        assert store.node(WS, uid("img-node")) is None  # the image never installed
        assert store.cursor(WS) == 5  # cursor stays put — the log replays
        assert any("plaintext for an encrypted workspace" in r.message for r in caplog.records)

        # The same call again declines BEFORE re-downloading.
        caplog.clear()
        with caplog.at_level(logging.WARNING):
            assert engine.maybe_restore_snapshot() is False
        assert relay.snapshot_data_calls == 1
        assert not any("plaintext for an encrypted workspace" in r.message for r in caplog.records)

        # Catch-up replays the log from the durable cursor — no blanking:
        # the covered prefix (seqs 1–5) is already under the cursor, and the
        # content past it applies op by op instead of the image jumping it.
        result = engine.pull()
        assert result.applied == 1
        row = store.node(WS, uid("log-node"))
        assert row is not None and row.content_plain == "from the log"
        assert store.cursor(WS) == 6  # advanced by the replay, not by the image
        assert store.node(WS, uid("img-node")) is None  # still: the image never installed

    def test_keyed_client_restores_only_meta_declared_sealed_blobs(self, store: LocalStore) -> None:
        key = generate_workspace_key()
        relay = FakeRelayClient(WS)
        relay.crypto = WorkspaceKeyCrypto(key)
        relay.snapshot_blob = encrypt_bytes(
            key, make_server_snapshot([{"id": uid("sealed-node"), "is_class": 1, "workspace_id": WS}])
        )
        relay.snapshot_sealed = True
        relay.snapshot_up_to_seq = 9
        store.set_cursor(WS, 1)
        relay.crypto = WorkspaceKeyCrypto(key)
        engine = make_engine(relay, store, crypto=relay.crypto)
        assert engine.maybe_restore_snapshot() is True
        assert store.node(WS, uid("sealed-node")) is not None

class TestEncryptedLockedModel:
    """WorkspaceRef carries the server's `encrypted` flag (selector chrome
    and locked detection parity with the web's lock badges)."""

    def test_workspace_ref_defaults_to_unencrypted(self) -> None:
        ref = WorkspaceRef(id="w1")
        assert ref.encrypted is False

    def test_workspace_ref_parses_the_flag(self) -> None:
        ref = WorkspaceRef(id="w1", encrypted=True)
        assert ref.model_dump(by_alias=True)["encrypted"] is True


# --- snapshot-upload engine path (recorded-debt slice): buffered + sealed, ----
# --- chunked over the threshold, single PUT below, latch semantics per TS. ----


class TestSnapshotUpload:
    """The maybeUploadSnapshot port: publish the derived image when the server
    snapshot lags it — sealed+declared when keyed, chunked over the comfort
    threshold, skipped (never failing sync) under quarantine/oversize."""

    def test_keyed_pull_seals_and_declares_the_upload(self, store: LocalStore, tmp_path: Path) -> None:
        key = generate_workspace_key()
        relay = FakeRelayClient(WS)
        relay.crypto = WorkspaceKeyCrypto(key)
        relay.receive_remote(WorkspaceKeyCrypto(key).encrypt_envelope(create_env(uid("n1"), content="sealed", hlc=(3, 0))))
        relay.crypto = WorkspaceKeyCrypto(key)
        engine = make_engine(relay, store, crypto=relay.crypto)
        assert engine.pull().applied == 1

        assert len(relay.uploaded_snapshots) == 1
        image, up_to_seq, key_epoch = relay.uploaded_snapshots[0]
        assert up_to_seq == 1
        assert key_epoch == 0
        # The sealed image opens under the workspace key and restores.
        other = LocalStore(tmp_path / "restored.db")
        assert other.restore_snapshot(decrypt_bytes(key, image), workspace_id=WS) is True
        assert other.node(WS, uid("n1")) is not None

    def test_keyed_upload_chunks_above_the_threshold(self, store: LocalStore, tmp_path: Path) -> None:
        key = generate_workspace_key()
        relay = FakeRelayClient(WS)
        relay.crypto = WorkspaceKeyCrypto(key)
        relay.receive_remote(create_env(uid("n1"), content="chunk me", hlc=(2, 0)))
        relay.crypto = WorkspaceKeyCrypto(key)
        engine = make_engine(
            relay,
            store,
            crypto=relay.crypto,
            snapshot_chunk_threshold=64,  # tiny thresholds exercise the multipart flow
            snapshot_part_size=32,
        )
        assert engine.pull().applied == 1

        assert relay.uploaded_snapshots == []  # the single PUT stayed unused
        assert len(relay.committed_snapshots) == 1
        upload_id, parts, up_to_seq, key_epoch = relay.committed_snapshots[0]
        assert up_to_seq == 1
        assert key_epoch == 0
        assert parts == len(relay.uploaded_parts)
        assert [index for _upload, index, _data in relay.uploaded_parts] == list(range(parts))
        assert all(upload == upload_id for upload, _index, _data in relay.uploaded_parts)
        # The parts reassemble the sealed image exactly (the commit's contract).
        reassembled = b"".join(data for _upload, _index, data in sorted(relay.uploaded_parts, key=lambda part: part[1]))
        other = LocalStore(tmp_path / "chunk-restored.db")
        assert other.restore_snapshot(decrypt_bytes(key, reassembled), workspace_id=WS) is True
        assert other.node(WS, uid("n1")) is not None

    def test_upload_skips_when_the_server_snapshot_covers_the_cursor(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.receive_remote(create_env(uid("n1"), hlc=(2, 0)))
        relay.snapshot_blob = make_server_snapshot(
            [{"id": uid("srv"), "workspace_id": WS, "is_class": 0, "is_embedded": 0, "updated_at": None}]
        )
        relay.snapshot_up_to_seq = 50  # the server image already covers the local cursor
        engine = make_engine(relay, store)
        engine.pull()
        assert relay.uploaded_snapshots == []

    def test_quarantined_projection_never_uploads_and_reports_once(self, store: LocalStore, caplog: pytest.LogCaptureFixture) -> None:
        """The poisoned-snapshot lineage ruling: a projection that skipped ops
        must not become other devices' bootstrap source."""
        relay = FakeRelayClient(WS)
        relay.batch_script = [QuarantinedError("bad op", status=422)]
        store.enqueue(create_env(uid("poison")))
        engine = make_engine(relay, store)
        engine.push()  # the chunk lands in quarantine
        relay.receive_remote(create_env(uid("n1"), hlc=(2, 0)))

        with caplog.at_level(logging.ERROR):
            engine.pull()
        assert relay.uploaded_snapshots == []
        assert sum("quarantined" in record.message for record in caplog.records) == 1
        caplog.clear()
        with caplog.at_level(logging.ERROR):
            engine.pull()
        assert sum("quarantined" in record.message for record in caplog.records) == 0

    def test_oversize_image_skips_with_a_once_per_session_report(self, store: LocalStore, caplog: pytest.LogCaptureFixture) -> None:
        relay = FakeRelayClient(WS)
        relay.receive_remote(create_env(uid("n1"), hlc=(2, 0)))
        engine = make_engine(relay, store, snapshot_upload_limit=16)  # any image meets the cap
        with caplog.at_level(logging.ERROR):
            engine.pull()
        assert relay.uploaded_snapshots == []
        assert sum("body cap" in record.message for record in caplog.records) == 1
        caplog.clear()
        with caplog.at_level(logging.ERROR):
            engine.pull()
        assert relay.uploaded_snapshots == []
        assert sum("body cap" in record.message for record in caplog.records) == 0

    def test_a_413_from_the_relay_is_reported_once_and_never_fails_sync(self, store: LocalStore, caplog: pytest.LogCaptureFixture) -> None:
        relay = FakeRelayClient(WS)
        relay.receive_remote(create_env(uid("n1"), hlc=(2, 0)))

        def reject(_workspace_id: str, _data: bytes, *, up_to_seq: int, key_epoch: int = 0) -> SnapshotUploadResult:
            raise QuarantinedError("entity too large", status=413)

        relay.upload_snapshot = reject  # type: ignore[method-assign]
        engine = make_engine(relay, store)
        with caplog.at_level(logging.ERROR):
            result = engine.pull()  # the upload failure must not fail the round
        assert result.applied == 1
        assert sum("body cap" in record.message for record in caplog.records) == 1

    def test_upload_failure_is_best_effort_and_resets_the_watermark_on_success(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.receive_remote(create_env(uid("n1"), hlc=(2, 0)))
        engine = make_engine(relay, store)
        relay.snapshot_probe = lambda workspace_id: (_ for _ in ()).throw(NetworkError("boom"))  # type: ignore[method-assign]
        assert engine.pull().applied == 1  # the probe failure is swallowed
        assert relay.uploaded_snapshots == []


class TestLegacyArchiveImport:
    def test_rewound_relay_head_below_cursor_without_epoch_bump_fails_loud(self, store: LocalStore) -> None:
        relay = FakeRelayClient(WS)
        relay.receive_remote(create_env(uid("n1"), hlc=(2, 0)))
        engine = make_engine(relay, store)
        assert engine.pull().applied == 1
        relay.snapshot_probe = lambda workspace_id: SnapshotMeta(  # type: ignore[method-assign]
            snapshot_id="",
            has_snapshot=False,
            restore_epoch=0,
            up_to_seq=None,
            latest_seq=0,
        )
        with pytest.raises(RuntimeError, match="rewound without bumping restore_epoch"):
            engine.pull()

    def test_new_device_imports_archived_pre_v4_envelopes_and_publishes_v4_checkpoint(
        self, store: LocalStore, tmp_path: Path
    ) -> None:
        relay = FakeRelayClient(WS)
        env = create_env(uid("legacy-block"), content="from pre-v4")
        legacy_slot = encrypt_payload(
            TEST_WORKSPACE_KEY,
            f"{env.id}.{env.workspace_id}",
            env.payload,
        )
        relay.legacy_ops.append(
            {
                "seq": 1,
                "id": env.id,
                "workspaceId": env.workspace_id,
                "keyEpoch": 0,
                "actorId": env.actor_id,
                "deviceId": env.device_id,
                "hlc": {"physical": env.hlc.physical, "logical": env.hlc.logical},
                "timestamp": env.timestamp.isoformat(),
                "opType": env.op_type,
                "affectedNodeIds": [uid("legacy-block")],
                "payload": legacy_slot,
            }
        )
        engine = make_engine(relay, store)
        result = engine.pull()
        assert result.applied == 1
        assert relay.legacy_catch_up_calls == 1
        assert store.cursor(WS) == 1
        row = store.node(WS, uid("legacy-block"))
        assert row is not None
        assert json.loads(row.content) == [{"type": "text", "text": "from pre-v4"}]
        # The pull published a v4 sealed checkpoint, clearing the archive for future devices.
        assert len(relay.uploaded_snapshots) == 1
        assert relay.uploaded_snapshots[0][1] == 1
        assert relay.legacy_ops == []

        # A second device now bootstraps from the checkpoint without touching legacy-catch-up.
        store2 = LocalStore(tmp_path / "second.db")
        try:
            engine2 = make_engine(relay, store2)
            engine2.maybe_restore_snapshot()
            assert relay.legacy_catch_up_calls == 1
            row2 = store2.node(WS, uid("legacy-block"))
            assert row2 is not None
            assert store2.cursor(WS) == 1
        finally:
            store2.close()


class TestVerifiedRebuild:
    """The verifiedSeq upload gate + client verified-rebuild self-heal
    (packages/sync sync-engine.ts parity)."""

    def _seed_stale_checkpoint(self, relay: FakeRelayClient, tmp_path: Path) -> LocalStore:
        for i in range(1, 43):
            relay.receive_remote(create_env(uid(f"head-{i}"), content=f"head {i}", hlc=(i, 0)))
        producer = LocalStore(tmp_path / "producer.db")
        producer_engine = make_engine(relay, producer)
        assert producer_engine.pull().applied == 42
        producer.close()
        # The relay's checkpoint sits at seq 42; three more envelopes land.
        for i in range(43, 46):
            relay.receive_remote(create_env(uid(f"tail-{i}"), content=f"tail {i}", hlc=(i, 0)))
        restored = LocalStore(tmp_path / "restored.db")
        return restored

    def test_snapshot_restore_pins_verified_seq_at_zero_and_blocks_upload_below_threshold(
        self, store: LocalStore, tmp_path: Path, caplog: pytest.LogCaptureFixture
    ) -> None:
        relay = FakeRelayClient(WS)
        restored = self._seed_stale_checkpoint(relay, tmp_path)
        try:
            relay.uploaded_snapshots.clear()
            engine = make_engine(relay, restored, snapshot_self_heal_behind_ops=10)
            assert engine.maybe_restore_snapshot() is True
            assert restored.cursor(WS) == 42
            assert restored.verified_seq(WS) == 0
            with caplog.at_level(logging.WARNING):
                assert engine.pull().applied == 3
            assert restored.cursor(WS) == 45
            assert restored.verified_seq(WS) == 0
            assert relay.uploaded_snapshots == []
            assert sum("upstream trust" in r.message for r in caplog.records) == 1
        finally:
            restored.close()

    def test_verified_rebuild_self_heals_stale_checkpoint_and_uploads_fresh_image(
        self, store: LocalStore, tmp_path: Path
    ) -> None:
        relay = FakeRelayClient(WS)
        restored = self._seed_stale_checkpoint(relay, tmp_path)
        try:
            relay.uploaded_snapshots.clear()
            engine = make_engine(relay, restored, snapshot_self_heal_behind_ops=2)
            assert engine.maybe_restore_snapshot() is True
            assert engine.pull().applied == 3
            assert restored.verified_seq(WS) == 45
            assert restored.rebuild_pending(WS) is False
            assert len(relay.uploaded_snapshots) == 1
            assert relay.uploaded_snapshots[0][1] == 45
            # A fresh device now restores the refreshed checkpoint with the tail included.
            third = LocalStore(tmp_path / "third.db")
            try:
                assert third.restore_snapshot(
                    decrypt_bytes(TEST_WORKSPACE_KEY, relay.uploaded_snapshots[0][0]), workspace_id=WS
                )
                assert third.node(WS, uid("tail-45")) is not None
            finally:
                third.close()
        finally:
            restored.close()

    def test_pruned_log_never_wipes_restored_snapshot_and_manual_rebuild_raises(
        self, store: LocalStore, tmp_path: Path
    ) -> None:
        relay = FakeRelayClient(WS)
        restored = self._seed_stale_checkpoint(relay, tmp_path)
        relay.pruned_envelope_count = 5
        relay.oldest_seq = 6
        diagnostics: list[Exception] = []
        try:
            relay.uploaded_snapshots.clear()
            engine = make_engine(
                relay, restored, snapshot_self_heal_behind_ops=2, on_diagnostic=diagnostics.append
            )
            assert engine.maybe_restore_snapshot() is True
            assert engine.pull().applied == 3
            assert restored.node(WS, uid("head-1")) is not None
            assert restored.cursor(WS) == 45
            assert relay.uploaded_snapshots == []
            assert len(diagnostics) == 1 and isinstance(diagnostics[0], PrunedRebuildSkippedError)
            with pytest.raises(PrunedRebuildSkippedError, match="server log is pruned"):
                engine.rebuild_from_server()
            assert restored.node(WS, uid("head-1")) is not None
        finally:
            restored.close()
