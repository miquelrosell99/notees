"""Regression pins for structural editor operations and undo snapshots."""

from __future__ import annotations

import json

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.models import RelayEnvelope
from notees_gtk.data.store import NodeRow
from notees_gtk.ui.editor_ops import (
    NodeSnapshot,
    create_envelope,
    delete_envelope,
    inverse_envelopes,
    move_envelope,
    multiline_create_envelopes,
    restore_envelopes,
    snapshot_of,
    update_envelope,
)

NODE = "019c0000-0000-7000-8000-00000000000a"
PARENT = "019c0000-0000-7000-8000-00000000000b"
AFTER = "019c0000-0000-7000-8000-00000000000c"


def row(node_id: str, parent: str | None, text: str, embedded: bool = True) -> NodeRow:
    return NodeRow(
        id=node_id,
        workspace_id="ws",
        parent_id=parent,
        is_class=False,
        is_embedded=embedded,
        name=None,
        class_ids=(),
        tag_ids=(),
        icon=None,
        color=None,
        is_active=True,
        content=json.dumps([{"type": "text", "text": text}]),
        content_plain=text,
        cover_asset_id=None,
        banner_asset_id=None,
        aliased_node_id=None,
        description=None,
        list_style=None,
        parentless_role=None,
    )


def test_move_supports_anchors_and_delete_declares_subtree() -> None:
    moved = move_envelope(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        node_id=NODE,
        parent_id=PARENT,
        after_id=AFTER,
        clock=Clock("device"),
    )
    assert moved.payload["afterId"] == AFTER
    deleted = delete_envelope(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        node_id=NODE,
        descendant_ids=("child", "grandchild"),
        clock=Clock("device"),
    )
    assert deleted.affected_node_ids == [NODE, "child", "grandchild"]


def test_multiline_paste_creates_anchored_siblings() -> None:
    envelopes = multiline_create_envelopes(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        parent_id=PARENT,
        after_id=AFTER,
        lines=("one", "two", "three"),
        clock=Clock("device"),
    )
    assert len(envelopes) == 3
    assert envelopes[0].payload["afterId"] == AFTER
    assert envelopes[1].payload["afterId"] == envelopes[0].payload["objectId"]
    assert envelopes[2].payload["afterId"] == envelopes[1].payload["objectId"]


def test_snapshot_roundtrip_restores_deleted_and_created_nodes() -> None:
    before = snapshot_of(row(NODE, PARENT, "before"))
    after = snapshot_of(row(NODE, PARENT, "after"))
    update = restore_envelopes(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        before=after,
        after=before,
        clock=Clock("device"),
    )
    assert update[0].op_type == "object.update"
    assert update[0].payload["contentAst"] == [{"type": "text", "text": "before"}]
    created = restore_envelopes(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        before=None,
        after=before,
        clock=Clock("device"),
    )
    assert created[0].op_type == "object.delete"
    deleted = restore_envelopes(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        before=before,
        after=None,
        clock=Clock("device"),
    )
    assert deleted[0].op_type == "object.restore"


def test_create_and_update_preserve_text_splice_when_available() -> None:
    created = create_envelope(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        parent_id=PARENT,
        content_ast=[{"type": "text", "text": "new"}],
        clock=Clock("device"),
    )
    assert created.payload["isEmbedded"] is True
    updated = update_envelope(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        node_id=NODE,
        content_ast=[{"type": "text", "text": "next"}],
        clock=Clock("device"),
    )
    assert updated.payload["contentAst"] == [{"type": "text", "text": "next"}]


def test_inverse_journal_handles_create_delete_and_content_in_both_directions() -> None:
    original = snapshot_of(row(NODE, PARENT, "before"))
    changed = snapshot_of(row(NODE, PARENT, "after"))

    def inverse(before: NodeSnapshot | None, after: NodeSnapshot | None, redo: bool = False) -> list[RelayEnvelope]:
        return inverse_envelopes(
            workspace_id="ws",
            actor_id="actor",
            device_id="device",
            before=before,
            after=after,
            clock=Clock("device"),
            redo=redo,
        )

    assert inverse(None, original)[0].op_type == "object.delete"
    assert inverse(None, original, redo=True)[0].op_type == "object.restore"
    assert inverse(original, None)[0].op_type == "object.restore"
    assert inverse(original, None, redo=True)[0].op_type == "object.delete"
    assert inverse(original, changed)[0].payload["contentAst"] == original.content_ast
    assert inverse(original, changed, redo=True)[0].payload["contentAst"] == changed.content_ast
