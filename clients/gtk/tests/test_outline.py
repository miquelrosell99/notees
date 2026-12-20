"""Regression pins for the recursive, non-destructive outliner model."""

from __future__ import annotations

import json

import pytest

from notees_gtk.data.store import NodeRow
from notees_gtk.ui.outline import embedded_outline, plaintext_tokens, split_plaintext


def row(node_id: str, *, embedded: bool = True, content: object = None, class_ids: tuple[str, ...] = ()) -> NodeRow:
    return NodeRow(
        id=node_id,
        workspace_id="ws",
        parent_id=None,
        is_class=False,
        is_embedded=embedded,
        name=None,
        class_ids=class_ids,
        tag_ids=(),
        icon=None,
        color=None,
        is_active=True,
        content=json.dumps(content if content is not None else [{"type": "text", "text": node_id}]),
        content_plain=node_id,
        cover_asset_id=None,
        banner_asset_id=None,
        aliased_node_id=None,
        description=None,
        list_style=None,
        parentless_role=None,
    )


def test_outline_walks_embedded_descendants_in_child_order() -> None:
    children = {
        "root": [row("a"), row("standalone", embedded=False), row("b")],
        "a": [row("a1")],
        "a1": [row("a2")],
        "b": [],
    }
    entries = embedded_outline(lambda parent: children.get(parent, []), "root")
    assert [(entry.row.id, entry.depth) for entry in entries] == [("a", 0), ("a1", 1), ("a2", 2), ("b", 0)]


def test_outline_excludes_comment_threads_at_every_level() -> None:
    from notees_gtk.core.protocol.features import system_class_uuid

    comment = system_class_uuid("comment")
    children = {
        "root": [row("body"), row("comment", class_ids=(comment,))],
        "body": [row("nested-comment", class_ids=(comment,)), row("nested-body")],
        "comment": [row("reply")],
        "nested-comment": [row("nested-reply")],
        "nested-body": [],
    }
    entries = embedded_outline(lambda parent: children.get(parent, []), "root")
    assert [entry.row.id for entry in entries] == ["body", "nested-body"]


def test_outline_cuts_cycles_instead_of_recursing_forever() -> None:
    children = {"root": [row("a")], "a": [row("b")], "b": [row("a")]}
    entries = embedded_outline(lambda parent: children.get(parent, []), "root")
    assert [entry.row.id for entry in entries] == ["a", "b", "a"]
    assert entries[-1].cycle is True


def test_plaintext_tokens_reject_every_lossy_source() -> None:
    for content in (
        [{"type": "text", "text": "bold", "marks": ["bold"]}],
        [{"type": "mention", "targetNodeId": "target"}],
        [{"type": "query", "queryAst": {}}],
        [{"type": "quote", "children": []}],
    ):
        with pytest.raises(ValueError, match="rich content"):
            plaintext_tokens(json.dumps(content), "replacement")


def test_plaintext_tokens_accept_text_and_hard_breaks() -> None:
    source = [{"type": "text", "text": "one"}, {"type": "hard_break"}, {"type": "text", "text": "two"}]
    assert plaintext_tokens(json.dumps(source), "one\ntwo") == source


def test_split_plaintext_preserves_both_sides_exactly() -> None:
    assert split_plaintext("before\nafter", 7) == ("before", "after")
    assert split_plaintext("whole", 0) == ("", "whole")
    assert split_plaintext("whole", 5) == ("whole", "")
    with pytest.raises(ValueError, match="cursor"):
        split_plaintext("whole", 6)
