"""Contents keeps only headings and their outline depth."""

from __future__ import annotations

import json

from notees_gtk.data.store import NodeRow
from notees_gtk.ui.ast_render import HeadingView, ast_to_view
from notees_gtk.ui.outline import OutlineEntry
from notees_gtk.ui.page_toc import toc_entries


def row(node_id: str, tokens: list[dict[str, object]]) -> NodeRow:
    return NodeRow(
        id=node_id,
        workspace_id="ws",
        parent_id=None,
        is_class=False,
        is_embedded=True,
        name=None,
        class_ids=(),
        tag_ids=(),
        icon=None,
        color=None,
        is_active=True,
        content=json.dumps(tokens),
        content_plain="",
        cover_asset_id=None,
        banner_asset_id=None,
        aliased_node_id=None,
        description=None,
        list_style=None,
        parentless_role=None,
    )


def test_toc_filters_body_text_and_preserves_marks_and_depth() -> None:
    entries = toc_entries(
        [
            OutlineEntry(row=row("root", [{"type": "text", "text": "Body"}]), depth=0),
            OutlineEntry(
                row=row(
                    "heading",
                    [{"type": "heading", "children": [{"type": "text", "text": "Opening", "marks": ["bold"]}]}],
                ),
                depth=1,
            ),
            OutlineEntry(row=row("nested", [{"type": "heading", "children": [{"type": "text", "text": "Detail"}]}]), depth=2),
        ]
    )
    assert [(entry.node_id, entry.title, entry.depth) for entry in entries] == [
        ("heading", "Opening", 1),
        ("nested", "Detail", 2),
    ]


def test_heading_tokens_render_inline_content_instead_of_placeholder() -> None:
    view = ast_to_view([{"type": "heading", "children": [{"type": "text", "text": "Opening", "marks": ["bold"]}]}])
    assert len(view.items) == 1
    assert isinstance(view.items[0], HeadingView)
    assert view.items[0].children[0].text == "Opening"
    assert view.items[0].children[0].marks == frozenset({"bold"})
