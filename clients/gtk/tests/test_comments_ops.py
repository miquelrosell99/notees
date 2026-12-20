"""Regression pins for threaded comments and sealed version-history restores."""

from __future__ import annotations

from pathlib import Path

from test_sync_engine import TEST_CRYPTO, WS, FakeRelayClient, content_env, create_env, make_env, uid

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.features import system_class_uuid
from notees_gtk.data.store import LocalStore
from notees_gtk.ui.comments_ops import comment_envelope, restore_version_envelope, version_history_for_node


def test_comment_and_reply_use_the_seeded_class_and_requested_parent() -> None:
    parent = uid("page")
    envelope = comment_envelope(
        workspace_id=WS,
        actor_id="actor",
        device_id="device",
        parent_id=parent,
        text="A threaded remark",
        clock=Clock("device"),
    )
    assert envelope.op_type == "object.create"
    assert envelope.payload["parentId"] == parent
    assert envelope.payload["classIds"] == [system_class_uuid("comment")]
    assert envelope.payload["contentAst"] == [{"type": "text", "text": "A threaded remark"}]


def test_history_decrypts_filters_exact_target_and_sorts_newest_first() -> None:
    relay = FakeRelayClient(WS)
    target = uid("history-target")
    other = uid("other")
    relay.receive_remote(
        create_env(target, content="Original", hlc=(10, 0)),
        create_env(other, parent_id=target, content="Child", hlc=(11, 0), affected=(other, target)),
        content_env(target, "Edited", hlc=(12, 0)),
        make_env("object.move", {"objectId": target, "parentId": None}, hlc=(13, 0)),
        make_env("property.set", {"objectId": target, "propertySchemaId": "schema", "idx": 0}, hlc=(14, 0)),
    )
    records = version_history_for_node(
        relay,
        TEST_CRYPTO,
        workspace_id=WS,
        node_id=target,
        schema_names={"schema": "Status"},
    )
    assert [record.summary for record in records] == [
        "Set Status",
        "Moved",
        "Edited content",
        "Created",
    ]
    assert [record.preview for record in records if record.content_ast is not None] == ["Edited", "Original"]
    assert all(record.content_ast is None for record in records[:2])


def test_history_follows_relay_pagination() -> None:
    class OneEnvelopePages(FakeRelayClient):
        def catch_up(self, workspace_id: str, after_seq: int = 0, limit: int = 1000):  # type: ignore[no-untyped-def]
            return super().catch_up(workspace_id, after_seq=after_seq, limit=1)

    relay = OneEnvelopePages(WS)
    target = uid("paged-target")
    relay.receive_remote(create_env(target, content="One"), content_env(target, "Two", hlc=(2, 0)))
    records = version_history_for_node(relay, TEST_CRYPTO, workspace_id=WS, node_id=target)
    assert [record.preview for record in records] == ["Two", "One"]
    assert relay.catch_up_calls == [0, 1]


def test_restore_carries_author_observed_splice_and_replaces_content(tmp_path: Path) -> None:
    store = LocalStore(tmp_path / "history.db")
    target = uid("restore-target")
    store.apply_remote(create_env(target, content="Current text"))
    historical = [{"type": "text", "text": "Historical text"}]
    envelope = restore_version_envelope(
        store,
        workspace_id=WS,
        actor_id="actor-a",
        device_id="device",
        node_id=target,
        content_ast=historical,
        clock=Clock("device"),
    )
    assert envelope.op_type == "object.update"
    assert envelope.payload["contentAst"] == historical
    assert envelope.payload["textSplice"] is not None
    store.apply_remote(envelope)
    assert store.node(WS, target).content_plain == "Historical text"  # type: ignore[union-attr]
