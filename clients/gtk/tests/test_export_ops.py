"""Regression pins for Markdown import and export."""

from __future__ import annotations

import json

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.data.store import NodeRow
from notees_gtk.ui.export_ops import markdown_for_node, markdown_import_envelopes, serialize_inline

ROOT = "019c0000-0000-7000-8000-000000000001"
CHILD = "019c0000-0000-7000-8000-000000000002"
GRANDCHILD = "019c0000-0000-7000-8000-000000000003"


def row(node_id: str, parent_id: str | None, content: object, embedded: bool = True) -> NodeRow:
    return NodeRow(
        id=node_id,
        workspace_id="ws",
        parent_id=parent_id,
        is_class=False,
        is_embedded=embedded,
        name=None,
        class_ids=(),
        tag_ids=(),
        icon=None,
        color=None,
        is_active=True,
        content=json.dumps(content),
        content_plain="plain",
        cover_asset_id=None,
        banner_asset_id=None,
        aliased_node_id=None,
        description=None,
        list_style=None,
        parentless_role=None,
    )


def test_markdown_export_preserves_rich_inline_content_and_nested_blocks() -> None:
    root = row(ROOT, None, [{"type": "text", "text": "Review"}], embedded=False)
    child = row(CHILD, ROOT, [{"type": "text", "text": "bold", "marks": ["bold"]}, {"type": "mention", "targetNodeId": ROOT, "customLabel": "Review"}])
    grandchild = row(GRANDCHILD, CHILD, [{"type": "math", "expression": "E=mc^2"}])
    exported = markdown_for_node(root, [child, grandchild])
    assert exported == "# Review\n\n- **bold**[[Review]]\n  - $E=mc^2$\n"
    assert serialize_inline([{"type": "query", "queryAst": {"version": 2}}]) == '```query\n{"version": 2}\n```'


def test_markdown_import_creates_one_anchored_envelope_per_block() -> None:
    envelopes = markdown_import_envelopes(
        "# Imported\n\n- Parent\n  - Child\n- Sibling\n",
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        clock=Clock("device"),
    )
    assert len(envelopes) == 4
    root, parent, child, sibling = envelopes
    assert root.payload["contentAst"] == [{"type": "text", "text": "Imported"}]
    assert parent.payload["parentId"] == root.payload["objectId"]
    assert child.payload["parentId"] == parent.payload["objectId"]
    assert child.payload.get("afterId") is None
    assert sibling.payload["parentId"] == root.payload["objectId"]
    assert sibling.payload["afterId"] == parent.payload["objectId"]
