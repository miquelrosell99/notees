"""Source-input vectors, resolver HTTP routing, and resolved graph writes."""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path

import httpx
import pytest

from notees_gtk.core.api import NoteesClient
from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.dates import year_node_id
from notees_gtk.core.protocol.features import system_class_uuid
from notees_gtk.core.protocol.models import new_envelope
from notees_gtk.core.source_resolver import classify_source_input, resolve_source_input
from notees_gtk.data.store import LocalStore
from notees_gtk.ui.metadata_ops import SchemaDraft, schema_draft_envelopes
from notees_gtk.ui.source_ops import find_source_duplicate, resolved_source_envelopes

VECTORS = json.loads(
    (Path(__file__).resolve().parents[3] / "packages" / "domain" / "fixtures" / "sources" / "source-input.json").read_text()
)
WS = "ws-source-resolver"


@pytest.mark.parametrize("vector", VECTORS["vectors"], ids=lambda vector: vector["name"])
def test_source_input_vectors(vector: dict[str, object]) -> None:
    classified = classify_source_input(str(vector["input"]))
    expected = vector["expect"]
    if expected is None:
        assert classified is None
    else:
        assert classified is not None
        assert classified.kind == expected["kind"]
        assert classified.value == expected.get("value", expected.get("url"))


def _resolver_body() -> dict[str, object]:
    return {
        "classKey": "article",
        "title": "A resolved paper",
        "authors": ["Doe, Jane", "Roe, Richard"],
        "editors": [],
        "fields": {"containerTitle": "Journal of Tests"},
        "doi": "10.1000/xyz123",
        "year": 2024,
        "url": "https://publisher.invalid/paper",
        "pdf": {"url": "https://publisher.invalid/paper.pdf"},
    }


def test_resolver_routes_identifier_and_pdf_url() -> None:
    paths: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        paths.append(str(request.url))
        return httpx.Response(200, json=_resolver_body())

    client = NoteesClient("http://relay.fake", transport=httpx.MockTransport(handler))
    doi = resolve_source_input(client, "https://doi.org/10.1000/xyz123")
    url = resolve_source_input(client, "https://example.invalid/paper.pdf")
    assert doi.doi == "10.1000/xyz123"
    assert doi.pdf_url == "https://publisher.invalid/paper.pdf"
    assert url.class_key == "article"
    assert paths[0].startswith("http://relay.fake/api/resolve?doi=")
    assert paths[1].startswith("http://relay.fake/api/resolve/pdf?url=")


def test_missing_source_schemas_self_heal_before_values(tmp_path: Path) -> None:
    """A fresh workspace must not silently drop resolved bibliographic metadata."""
    store = LocalStore(tmp_path / "fresh-sources.db")
    clock = Clock("source-test")
    try:
        class_create = new_envelope(
            workspace_id=WS,
            actor_id="actor",
            device_id="device",
            op_type="class.create",
            payload={"classId": system_class_uuid("source"), "contentAst": [{"type": "text", "text": "Source"}]},
            clock=clock,
        )
        store.apply_remote(class_create)
        from notees_gtk.core.source_resolver import normalize_resolved_source

        record = replace(normalize_resolved_source(_resolver_body()), class_key="source")
        envelopes = resolved_source_envelopes(
            record,
            store=store,
            workspace_id=WS,
            actor_id="actor",
            device_id="device",
            clock=clock,
        )
        assert "propertySchema.create" in {envelope.op_type for envelope in envelopes}
        assert "class.property.set" in {envelope.op_type for envelope in envelopes}
        for envelope in envelopes:
            store.apply_remote(envelope)
        node_id = str(envelopes[0].payload["objectId"])
        values = {
            prop.schema.name: prop.value
            for prop in store.get_effective_properties(node_id)
            if prop.schema is not None
        }
        assert values["DOI"] == "10.1000/xyz123"
        assert values["Publication date"] == {"nodeId": year_node_id("2024-01-01")}
        assert values["Container Title"] == "Journal of Tests"
    finally:
        store.close()


def test_resolved_source_writes_typed_fields_and_detects_duplicate(tmp_path: Path) -> None:
    store = LocalStore(tmp_path / "sources.db")
    clock = Clock("source-test")
    try:
        class_create = new_envelope(
            workspace_id=WS,
            actor_id="actor",
            device_id="device",
            op_type="class.create",
            payload={"classId": system_class_uuid("source"), "contentAst": [{"type": "text", "text": "Source"}]},
            clock=clock,
        )
        store.apply_remote(class_create)
        for name, kind in (("DOI", "text"), ("Publication date", "datetime"), ("Authors", "text"), ("URL", "text")):
            for envelope in schema_draft_envelopes(
                workspace_id=WS,
                actor_id="actor",
                device_id="device",
                draft=SchemaDraft(name=name, property_type=kind),
                clock=clock,
            ):
                store.apply_remote(envelope)
        from notees_gtk.core.source_resolver import normalize_resolved_source

        record = replace(normalize_resolved_source(_resolver_body()), class_key="source")
        envelopes = resolved_source_envelopes(
            record,
            store=store,
            workspace_id=WS,
            actor_id="actor",
            device_id="device",
            clock=clock,
        )
        for envelope in envelopes:
            store.apply_remote(envelope)
        node_id = str(envelopes[0].payload["objectId"])
        values = {
            prop.schema.name: prop.value
            for prop in store.get_effective_properties(node_id)
            if prop.schema is not None
        }
        assert values["DOI"] == "10.1000/xyz123"
        assert values["Authors"] == "Doe, Jane; Roe, Richard"
        assert values["Publication date"] == {"nodeId": year_node_id("2024-01-01")}
        assert values["URL"] == "https://publisher.invalid/paper.pdf"
        store._conn.execute("UPDATE class_member_set SET class_id = 'journal-subclass' WHERE node_id = ?", (node_id,))
        duplicate = find_source_duplicate(store, WS, record)
        assert duplicate is not None and duplicate.id == node_id
    finally:
        store.close()
