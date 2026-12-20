"""Selection planning and cross-surface history regressions."""

from __future__ import annotations

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.ui.editor_ops import NodeSnapshot, PropertySnapshot, restore_envelopes
from notees_gtk.ui.selection_model import SelectionStack, selection_move_anchors
from notees_gtk.ui.undo_journal import UndoEntry, UndoJournal

SCHEMA = "019c0000-0000-7000-8000-0000000000a1"
NODE = "019c0000-0000-7000-8000-0000000000a2"
ALIAS = "019c0000-0000-7000-8000-0000000000a3"
PREVIOUS = "019c0000-0000-7000-8000-0000000000a4"
NEXT = "019c0000-0000-7000-8000-0000000000a5"


def test_selection_preserves_click_order_and_plans_both_move_directions() -> None:
    selection = SelectionStack()
    selection.toggle("b", True)
    selection.toggle("d", True)
    selection.toggle("b", True)
    assert selection.ids == ("b", "d")
    assert selection_move_anchors(["a", "b", "c", "d", "e"], selection.ids, above=True) == [
        ("b", "a", None),
        ("d", "c", None),
    ]
    assert selection_move_anchors(["a", "b", "c", "d", "e"], selection.ids, above=False) == [
        ("d", None, "e"),
        ("b", None, "c"),
    ]
    selection.toggle("b", False)
    assert selection.ids == ("d",)
    selection.clear()
    assert selection.ids == ()


def test_shared_journal_preserves_origin_and_redo_direction() -> None:
    journal = UndoJournal()
    first = UndoEntry(before={}, after={"node": None}, origin="metadata")
    journal.push(first)
    second = UndoEntry(before={"node": None}, after={}, origin="editor")
    journal.push(second)
    assert journal.undo() == second
    assert journal.undo() == first
    assert journal.redo() == first
    journal.push(second)
    assert not journal.can_redo


def test_inverse_restores_single_value_properties_and_alias_fields() -> None:
    before = NodeSnapshot(
        id=NODE,
        parent_id=None,
        is_embedded=False,
        content_ast=[],
        class_ids=(),
        tag_ids=(),
        properties=(PropertySnapshot(schema_id=SCHEMA, idx=0, value="old"),),
        aliased_node_id=ALIAS,
        before_sibling_id=PREVIOUS,
    )
    after = NodeSnapshot(
        id=NODE,
        parent_id=None,
        is_embedded=False,
        content_ast=[],
        class_ids=(),
        tag_ids=(),
        properties=(PropertySnapshot(schema_id=SCHEMA, idx=0, value="new"),),
        after_sibling_id=NEXT,
    )
    envelopes = restore_envelopes(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        before=after,
        after=before,
        clock=Clock("device"),
    )
    by_type = {envelope.op_type: envelope.payload for envelope in envelopes}
    assert by_type["property.set"]["value"] == "old"
    assert by_type["property.set"]["idx"] == 0
    assert by_type["object.update"]["aliasedNodeId"] == ALIAS
    assert by_type["object.move"]["beforeId"] == PREVIOUS
    removed = NodeSnapshot(
        id=NODE,
        parent_id=None,
        is_embedded=False,
        content_ast=[],
        class_ids=(),
        tag_ids=(),
        properties=(PropertySnapshot(schema_id=SCHEMA, idx=0, value="new"),),
        is_active=False,
    )
    empty = NodeSnapshot(
        id=NODE,
        parent_id=None,
        is_embedded=False,
        content_ast=[],
        class_ids=(),
        tag_ids=(),
        properties=(),
    )
    removals = restore_envelopes(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        before=removed,
        after=empty,
        clock=Clock("device"),
    )
    assert any(envelope.op_type == "property.unset" for envelope in removals)
    assert any(envelope.op_type == "object.restore" for envelope in removals)
