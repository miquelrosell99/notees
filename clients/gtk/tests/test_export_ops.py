"""Regression pins for Markdown import and export."""

from __future__ import annotations

import json
from dataclasses import replace

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.features import system_class_uuid
from notees_gtk.data.store import NodeRow
from notees_gtk.ui.export_ops import (
    bibtex_for_sources,
    markdown_for_node,
    markdown_import_envelopes,
    serialize_inline,
    vcard_for_contacts,
    vcard_import_envelopes,
)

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


def test_vcard_and_bibtex_exports_and_vcard_import() -> None:
    contact = replace(row(CHILD, None, [{"type": "text", "text": "Ada Lovelace"}], embedded=False), content_plain="Ada Lovelace")
    card = vcard_for_contacts([contact], {CHILD: {"givenName": "Ada", "familyName": "Lovelace", "email": "ada@example.test", "phone": "+1 555"}})
    assert "FN:Ada Lovelace" in card
    assert "EMAIL:ada@example.test" in card
    envelopes = vcard_import_envelopes(
        card,
        schema_ids={"personClassId": ROOT, "givenName": CHILD, "familyName": GRANDCHILD, "email": ROOT, "phone": CHILD},
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        clock=Clock("device"),
    )
    assert envelopes[0].payload["classIds"] == [ROOT]
    assert any(envelope.payload.get("propertySchemaId") == ROOT for envelope in envelopes)
    source = replace(row(ROOT, None, [{"type": "text", "text": "Structured Notes"}], embedded=False), content_plain="Structured Notes", class_ids=(system_class_uuid("book"),))
    bib = bibtex_for_sources([source], {ROOT: {"authors": "Ada Lovelace", "publicationDate": "1843", "doi": "10.1/example"}}, {ROOT: "lovelace1843structured"})
    assert "@book{lovelace1843structured" in bib
    assert "author = {Ada Lovelace}" in bib
    assert "year = {1843}" in bib
