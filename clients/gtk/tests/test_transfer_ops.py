"""Rich transfer signatures and document/archive round trips."""

from __future__ import annotations

import csv
import json
import zipfile
from pathlib import Path
from xml.etree import ElementTree

import pytest

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.data.store import LocalStore, NodeRow
from notees_gtk.ui.metadata_ops import SchemaDraft, schema_draft_envelopes
from notees_gtk.ui.transfer_ops import (
    docx_import_envelopes,
    export_document,
    html_import_envelopes,
    json_archive_import_envelopes,
    latex_import_envelopes,
)


def row(node_id: str, parent_id: str | None, content: list[dict[str, object]]) -> NodeRow:
    return NodeRow(
        id=node_id,
        workspace_id="ws",
        parent_id=parent_id,
        is_class=False,
        is_embedded=parent_id is not None,
        name=None,
        class_ids=(),
        tag_ids=(),
        icon=None,
        color=None,
        is_active=True,
        content=json.dumps(content),
        content_plain="",
        cover_asset_id=None,
        banner_asset_id=None,
        aliased_node_id=None,
        description=None,
        list_style=None,
        parentless_role=None,
    )


ROOT_ID = "019c0000-0000-7000-8000-0000000000a1"
CHILD_ID = "019c0000-0000-7000-8000-0000000000a2"
SCHEMA_ID = "019c0000-0000-7000-8000-0000000000a3"
NOTE_SCHEMA_ID = "019c0000-0000-7000-8000-0000000000a4"

ROOT = row(ROOT_ID, None, [{"type": "text", "text": "Café résumé"}])
CHILD = row(
    CHILD_ID,
    ROOT_ID,
    [
        {"type": "text", "text": "Bold naïve", "marks": ["bold"]},
        {"type": "mention", "targetNodeId": CHILD_ID, "linkId": "link-1"},
    ],
)
PROPERTIES = {
    ROOT_ID: [
        {
            "schemaId": SCHEMA_ID,
            "schemaName": "Relation",
            "schemaType": "object",
            "schemaOptions": [],
            "value": {"nodeId": CHILD_ID},
        },
        {
            "schemaId": NOTE_SCHEMA_ID,
            "schemaName": "Note",
            "schemaType": "text",
            "schemaOptions": [],
            "value": "archive note",
        },
    ]
}


def test_html_docx_latex_csv_and_pdf_exports(tmp_path: Path) -> None:
    for format_id in ("html", "docx", "latex", "csv", "pdf"):
        if format_id == "pdf":
            pytest.importorskip("cairo")
        export_document(format_id, root=ROOT, children=[CHILD], properties=PROPERTIES, path=tmp_path / f"out.{format_id}")

    html = (tmp_path / "out.html").read_text()
    assert "Café résumé" in html and "<strong>Bold naïve</strong>" in html
    with zipfile.ZipFile(tmp_path / "out.docx") as archive:
        document = archive.read("word/document.xml")
        assert b"Bold na" in document and b"<w:b/>" in document
        ElementTree.fromstring(document)
    latex = (tmp_path / "out.latex").read_text()
    assert "Café résumé" in latex and "\\section*" in latex
    with (tmp_path / "out.csv").open(newline="") as handle:
        rows = list(csv.DictReader(handle))
    assert len(rows) == 2 and rows[0]["displayName"] == "Café résumé"
    pdf = (tmp_path / "out.pdf").read_bytes()
    assert pdf.startswith(b"%PDF") and len(pdf) > 500


def test_html_docx_and_latex_import_round_trip(tmp_path: Path) -> None:
    kwargs = {"workspace_id": "ws", "actor_id": "actor", "device_id": "device", "clock": Clock("device")}
    for format_id in ("html", "docx", "latex"):
        path = tmp_path / f"transfer-{format_id}"
        export_document(format_id, root=ROOT, children=[CHILD], properties=PROPERTIES, path=path)
        if format_id == "docx":
            envelopes = docx_import_envelopes(path.read_bytes(), **kwargs)
        elif format_id == "html":
            envelopes = html_import_envelopes(path.read_text(), **kwargs)
        else:
            envelopes = latex_import_envelopes(path.read_text(), **kwargs)
        assert envelopes[0].payload["contentAst"] == [{"type": "text", "text": "Café résumé"}]
        assert any("Bold naïve" in str(envelope.payload.get("contentAst")) for envelope in envelopes[1:])
        path.unlink()


def test_json_archive_reimport_remaps_identity_references_and_properties(tmp_path: Path) -> None:
    archive_path = tmp_path / "archive.json"
    export_document("json", root=ROOT, children=[CHILD], properties=PROPERTIES, path=archive_path)
    body = json.loads(archive_path.read_text())
    assert body["format"] == "notees-json-archive" and body["version"] == 2
    assert body["nodes"][0]["edges"] == [{"kind": "property", "schemaId": SCHEMA_ID, "targetNodeId": CHILD_ID}]

    store = LocalStore(tmp_path / "target.db")
    clock = Clock("device")
    try:
        for name, kind, schema_id in (("Relation", "object", SCHEMA_ID), ("Note", "text", NOTE_SCHEMA_ID)):
            for envelope in schema_draft_envelopes(
                workspace_id="ws",
                actor_id="actor",
                device_id="device",
                draft=SchemaDraft(name=name, property_type=kind),
                clock=clock,
            ):
                envelope.payload["propertySchemaId"] = schema_id
                store.apply_remote(envelope)
        envelopes = json_archive_import_envelopes(
            archive_path.read_text(),
            workspace_id="ws",
            actor_id="actor",
            device_id="device",
            clock=clock,
        )
        for envelope in envelopes:
            store.apply_remote(envelope)
        imported_root_id = str(envelopes[0].payload["objectId"])
        assert imported_root_id != ROOT_ID
        children = store.children("ws", imported_root_id)
        assert len(children) == 1 and children[0].id != CHILD_ID
        mention = json.loads(children[0].content)[-1]
        assert mention["targetNodeId"] == children[0].id
        values = [prop for prop in store.get_effective_properties(imported_root_id) if prop.schema is not None]
        assert len(values) == 2
        assert {prop.schema.name: prop.value for prop in values} == {
            "Relation": {"nodeId": children[0].id},
            "Note": "archive note",
        }
    finally:
        store.close()


def test_archive_import_rejects_unversioned_input() -> None:
    with pytest.raises(ValueError, match="version-2"):
        json_archive_import_envelopes(
            json.dumps({"format": "notees-json-archive", "version": 1, "nodes": []}),
            workspace_id="ws",
            actor_id="actor",
            device_id="device",
            clock=Clock("device"),
        )
