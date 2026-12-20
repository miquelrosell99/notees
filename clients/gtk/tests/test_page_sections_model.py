"""Integration pins for class definitions and lazy page-section reads."""

from __future__ import annotations

from pathlib import Path

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.models import new_envelope
from notees_gtk.data.store import LocalStore
from notees_gtk.ui.display_template import templated_title_of

WS = "019c0000-0000-7000-8000-000000000001"
CLASS = "019c0000-0000-7000-8000-000000000002"
SCHEMA = "019c0000-0000-7000-8000-000000000003"
SOURCE = "019c0000-0000-7000-8000-000000000004"
TARGET = "019c0000-0000-7000-8000-000000000005"
UNLINKED = "019c0000-0000-7000-8000-000000000006"
LINKED = "019c0000-0000-7000-8000-000000000007"


def apply(store: LocalStore, op_type: str, payload: dict[str, object]) -> None:
    affected = tuple(str(value) for key, value in payload.items() if key in {"objectId", "classId"} and value)
    store.apply_remote(
        new_envelope(
            workspace_id=WS,
            actor_id="actor",
            device_id="device",
            op_type=op_type,
            payload=payload,
            clock=Clock("device"),
            affected_node_ids=affected,
        )
    )


def test_class_template_bindings_and_page_section_reads(tmp_path: Path) -> None:
    store = LocalStore(tmp_path / "store.db")
    apply(store, "class.create", {"classId": CLASS, "displayTemplate": "@{{citekey}}", "contentAst": [{"type": "text", "text": "Source"}]})
    apply(store, "propertySchema.create", {"propertySchemaId": SCHEMA, "name": "Citekey", "type": "text", "multi": False})
    apply(store, "class.property.set", {"classId": CLASS, "propertySchemaId": SCHEMA, "pinned": True, "showInNodeRows": True})
    binding = store.class_property_bindings(CLASS)[0]
    assert binding.pinned is True
    assert binding.show_in_node_rows is True

    apply(store, "object.create", {"objectId": SOURCE, "parentId": None, "classIds": [CLASS], "contentAst": [{"type": "text", "text": "Fallback"}]})
    apply(store, "property.set", {"objectId": SOURCE, "propertySchemaId": SCHEMA, "idx": 0, "value": "doe2026"})
    row = store.node(WS, SOURCE)
    assert row is not None
    assert templated_title_of(row, store, lambda target: store.node(WS, target).content_plain if store.node(WS, target) else None) == "@doe2026"

    apply(store, "object.create", {"objectId": TARGET, "parentId": None, "contentAst": [{"type": "text", "text": "Weekly product review"}]})
    apply(store, "class.update", {"classId": CLASS, "displayTemplate": None})
    apply(
        store,
        "object.create",
        {
            "objectId": UNLINKED,
            "parentId": None,
            "contentAst": [{"type": "text", "text": "Weekly product review should be linked"}],
        },
    )
    assert store.unlinked_mentions(WS, TARGET, "Weekly product review")[0].id == UNLINKED
    apply(
        store,
        "object.create",
        {
            "objectId": LINKED,
            "parentId": TARGET,
            "isEmbedded": True,
            "contentAst": [{"type": "mention", "targetNodeId": TARGET, "customLabel": "Weekly product review"}],
        },
    )
    assert store.unlinked_mentions(WS, TARGET, "Weekly product review")[0].id == UNLINKED
    assert store.backlinks(WS, TARGET)[0].id == LINKED
    activity = store.node_activity(WS, TARGET)
    assert activity["created_at"]
    assert activity["updated_at"]
