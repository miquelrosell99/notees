"""Regression pins for class and property lifecycle writes."""

from __future__ import annotations

import json

import pytest

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.dates import chain_node_ids
from notees_gtk.data.store import NodeRow
from notees_gtk.ui.metadata_ops import (
    SchemaDraft,
    class_assign_envelope,
    class_reorder_envelope,
    class_set_extends_envelope,
    class_unassign_envelope,
    class_update_envelope,
    datetime_property_envelopes,
    property_lifecycle_envelope,
    property_schema_update_envelope,
    property_unset_envelope,
    schema_draft_envelopes,
)

NODE = "019c0000-0000-7000-8000-00000000000a"
CLASS = "019c0000-0000-7000-8000-00000000000b"
SCHEMA = "019c0000-0000-7000-8000-00000000000c"
ELEMENT = "019c0000-0000-7000-8000-00000000000d"


def row() -> NodeRow:
    return NodeRow(
        id=NODE,
        workspace_id="ws",
        parent_id=None,
        is_class=False,
        is_embedded=False,
        name=None,
        class_ids=(),
        tag_ids=(),
        icon=None,
        color=None,
        is_active=True,
        content=json.dumps([{"type": "text", "text": "Page"}]),
        content_plain="Page",
        cover_asset_id=None,
        banner_asset_id=None,
        aliased_node_id=None,
        description=None,
        list_style=None,
        parentless_role=None,
    )


def test_class_membership_uses_or_set_add_and_remove_carriers() -> None:
    assigned = class_assign_envelope(
        workspace_id="ws", actor_id="actor", device_id="device", node=row(), class_id=CLASS, clock=Clock("device")
    )
    assert assigned.op_type == "object.create"
    assert assigned.payload["objectId"] == NODE
    assert assigned.payload["classIds"] == [CLASS]
    assert assigned.payload["contentAst"] == [{"type": "text", "text": "Page"}]
    removed = class_unassign_envelope(
        workspace_id="ws", actor_id="actor", device_id="device", node_id=NODE, class_id=CLASS, clock=Clock("device")
    )
    assert removed.op_type == "class.unassign"
    assert removed.payload == {"objectId": NODE, "classId": CLASS}


def test_property_assignment_empty_and_element_unset_preserve_their_contracts() -> None:
    for op_type in ("property.assign", "property.unassign", "property.empty"):
        envelope = property_lifecycle_envelope(
            op_type,  # type: ignore[arg-type]
            workspace_id="ws",
            actor_id="actor",
            device_id="device",
            node_id=NODE,
            schema_id=SCHEMA,
            clock=Clock("device"),
        )
        assert envelope.op_type == op_type
        assert envelope.payload == {"objectId": NODE, "propertySchemaId": SCHEMA}
    unset = property_unset_envelope(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        node_id=NODE,
        schema_id=SCHEMA,
        idx=2,
        element_id=ELEMENT,
        clock=Clock("device"),
    )
    assert unset.payload["elementId"] == ELEMENT
    assert unset.payload["idx"] == 2


def test_datetime_write_ensures_both_chains_and_emits_a_timed_range() -> None:
    envelopes = datetime_property_envelopes(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        node_id=NODE,
        schema_id=SCHEMA,
        idx=0,
        element_id=ELEMENT,
        metadata={"qualifier": "deadline"},
        start_day="2026-12-20",
        start_time="09:30",
        end_day="2026-12-21",
        end_time="17:45",
        is_range=True,
        store_reads=lambda _id: None,
        clock=Clock("device"),
    )
    assert len(envelopes) == 7
    written = envelopes[-1]
    assert written.payload["elementId"] == ELEMENT
    assert written.payload["metadata"] == {"qualifier": "deadline"}
    assert written.payload["value"] == {
        "start": {"nodeId": chain_node_ids("2026-12-20")["day"], "time": "09:30"},
        "end": {"nodeId": chain_node_ids("2026-12-21")["day"], "time": "17:45"},
    }


def test_open_range_and_invalid_time() -> None:
    envelopes = datetime_property_envelopes(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        node_id=NODE,
        schema_id=SCHEMA,
        idx=0,
        element_id=None,
        metadata=None,
        start_day="2026-12-20",
        is_range=True,
        store_reads=lambda _id: None,
        clock=Clock("device"),
    )
    assert envelopes[-1].payload["value"]["end"] is None
    with pytest.raises(ValueError, match="HH:MM"):
        datetime_property_envelopes(
            workspace_id="ws",
            actor_id="actor",
            device_id="device",
            node_id=NODE,
            schema_id=SCHEMA,
            idx=0,
            element_id=None,
            metadata=None,
            start_day="2026-12-20",
            start_time="25:00",
            store_reads=lambda _id: None,
            clock=Clock("device"),
        )


def test_schema_draft_maps_defaults_and_binds_to_class_context() -> None:
    envelopes = schema_draft_envelopes(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        draft=SchemaDraft(
            name="Status",
            property_type="select",
            multi=True,
            option_labels=("Active", "Done"),
            default_text="Done",
            scope_class_ids=(CLASS,),
            target_class_ids=(CLASS,),
        ),
        context_class_id=CLASS,
        clock=Clock("device"),
    )
    assert len(envelopes) == 2
    created, binding = envelopes
    done = next(option["id"] for option in created.payload["options"] if option["label"] == "Done")
    assert created.payload["defaultValue"] == done
    assert created.payload["multi"] is True
    assert created.payload["scopeClassIds"] == [CLASS]
    assert "targetClassFilter" not in created.payload
    assert binding.op_type == "class.property.set"
    assert binding.payload == {"classId": CLASS, "propertySchemaId": created.payload["propertySchemaId"]}


def test_schema_draft_rejects_invalid_boolean_and_unknown_select_defaults() -> None:
    with pytest.raises(ValueError, match="true or false"):
        schema_draft_envelopes(
            workspace_id="ws",
            actor_id="actor",
            device_id="device",
            draft=SchemaDraft(name="Flag", property_type="boolean", default_text="perhaps"),
            clock=Clock("device"),
        )
    with pytest.raises(ValueError, match="must name one"):
        schema_draft_envelopes(
            workspace_id="ws",
            actor_id="actor",
            device_id="device",
            draft=SchemaDraft(name="State", property_type="select", option_labels=("One",), default_text="Two"),
            clock=Clock("device"),
        )


def test_class_and_schema_update_builders_validate_fields() -> None:
    updated = class_update_envelope(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        class_id=CLASS,
        fields={"displayTemplate": "{{title}}", "parentlessRole": "page"},
        clock=Clock("device"),
    )
    assert updated.payload["displayTemplate"] == "{{title}}"
    extends = class_set_extends_envelope(
        workspace_id="ws", actor_id="actor", device_id="device", class_id=CLASS, parent_class_ids=(CLASS,), clock=Clock("device")
    )
    assert extends.payload["parentClassIds"] == [CLASS]
    reordered = class_reorder_envelope(
        workspace_id="ws", actor_id="actor", device_id="device", node_id=NODE, class_ids=(CLASS,), clock=Clock("device")
    )
    assert reordered.payload == {"objectId": NODE, "classIds": [CLASS]}
    schema = property_schema_update_envelope(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        schema_id=SCHEMA,
        fields={"name": "Renamed", "defaultValue": "x"},
        clock=Clock("device"),
    )
    assert schema.payload == {"propertySchemaId": SCHEMA, "name": "Renamed", "defaultValue": "x"}
    with pytest.raises(ValueError, match="Unsupported class fields"):
        class_update_envelope(
            workspace_id="ws",
            actor_id="actor",
            device_id="device",
            class_id=CLASS,
            fields={"classIds": []},
            clock=Clock("device"),
        )
