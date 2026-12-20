"""Regression pins for native class/property context reads and writes."""

from __future__ import annotations

import math
from dataclasses import replace

import pytest

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.data.store import EffectiveProperty, EffectivePropertySchema
from notees_gtk.ui.context_model import format_property_value, number_value, property_set_envelope, wire_element_id


def prop(kind: str, value: object) -> EffectiveProperty:
    return EffectiveProperty(
        property_schema_id="schema",
        idx=0,
        element_id="element",
        schema=EffectivePropertySchema(id="schema", name="Field", type=kind, multi=False),
        value=value,
        metadata=None,
        source="authored",
        bound_by=None,
        hide_when_empty=None,
    )


def test_formats_references_selects_ranges_and_empty_values() -> None:
    assert format_property_value(prop("object", {"nodeId": "node"}), resolve_name=lambda _id: "Target") == "Target"
    assert format_property_value(prop("select", "option"), option_labels={"schema": {"option": "Doing"}}) == "Doing"
    ranged = {"start": {"nodeId": "from"}, "end": {"nodeId": "to"}}
    assert format_property_value(prop("datetime", ranged), resolve_name=lambda _id: "Day") == "Day → Day"
    assert format_property_value(prop("text", None)) == "Empty"


def test_number_validation_rejects_non_finite_and_invalid_input() -> None:
    assert number_value("42.5") == 42.5
    for value in ("", "abc", "NaN", "inf"):
        with pytest.raises(ValueError):
            number_value(value)
    assert not math.isnan(number_value("1"))


def test_property_set_envelope_addresses_the_effective_slot() -> None:
    envelope = property_set_envelope(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        node_id="019c0000-0000-7000-8000-000000001001",
        schema_id="00000000-0000-0000-0003-000000000001",
        idx=2,
        value="value",
        clock=Clock("device"),
    )
    assert envelope.op_type == "property.set"
    assert envelope.payload == {
        "objectId": "019c0000-0000-7000-8000-000000001001",
        "propertySchemaId": "00000000-0000-0000-0003-000000000001",
        "idx": 2,
        "value": "value",
    }
    assert envelope.affected_node_ids == ["019c0000-0000-7000-8000-000000001001"]


def test_wire_element_id_accepts_only_native_uuid_identities() -> None:
    node = "019c0000-0000-7000-8000-000000001001"
    element = "01a292a7-d304-72e9-8b9e-d320fd318eb1"
    assert wire_element_id(replace(prop("text", "value"), element_id=f"{node}:{element}:0")) is None
    assert wire_element_id(replace(prop("text", "value"), element_id=element)) == element
    assert wire_element_id(replace(prop("text", "value"), source="default", element_id="default:schema:0")) is None
    assert wire_element_id(replace(prop("text", "value"), element_id="legacy-row")) is None
