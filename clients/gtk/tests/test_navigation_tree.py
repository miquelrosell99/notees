"""Navigation excludes every block role and follows authored child order."""

from __future__ import annotations

import json

from notees_gtk.data.store import NodeRow
from notees_gtk.ui.navigation_tree import navigation_rows, ordered_navigation_siblings


def row(
    node_id: str,
    *,
    parent_id: str | None = None,
    embedded: bool = False,
    is_class: bool = False,
    class_ids: tuple[str, ...] = (),
) -> NodeRow:
    return NodeRow(
        id=node_id,
        workspace_id="ws",
        parent_id=parent_id,
        is_class=is_class,
        is_embedded=embedded,
        name=None,
        class_ids=class_ids,
        tag_ids=(),
        icon=None,
        color=None,
        is_active=True,
        content=json.dumps([{"type": "text", "text": node_id}]),
        content_plain=node_id,
        cover_asset_id=None,
        banner_asset_id=None,
        aliased_node_id=None,
        description=None,
        list_style=None,
        parentless_role="block" if is_class and node_id == "block-class" else None,
    )


def test_navigation_excludes_classes_and_all_block_roles() -> None:
    rows = [
        row("page"),
        row("block-class", is_class=True),
        row("root-block", class_ids=("block-class",)),
        row("embedded", parent_id="page", embedded=True),
        row("standalone-under-block", parent_id="embedded"),
        row("standalone-page", parent_id="page"),
    ]

    assert [node.id for node in navigation_rows(rows, {})] == ["page", "standalone-page"]


def test_navigation_order_uses_positions_then_readable_fallback() -> None:
    rows = [row("z-last", parent_id="page"), row("a-first", parent_id="page"), row("m-fallback", parent_id="page")]
    ordered = ordered_navigation_siblings(rows, {"a-first": "b", "z-last": "a"})
    assert [node.id for node in ordered] == ["z-last", "a-first", "m-fallback"]
