"""Headless formatting and write builders for the node context panel."""

from __future__ import annotations

import math
import uuid
from collections.abc import Callable, Mapping
from typing import Any

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.models import RelayEnvelope, new_envelope
from notees_gtk.data.store import EffectiveProperty

__all__ = ["format_property_value", "number_value", "property_set_envelope", "wire_element_id"]


def format_property_value(
    prop: EffectiveProperty,
    *,
    resolve_name: Callable[[str], str | None] | None = None,
    option_labels: Mapping[str, Mapping[str, str]] | None = None,
) -> str:
    """Render one effective value without leaking raw reference ids by default."""
    value = prop.value
    kind = prop.schema.type if prop.schema is not None else "text"

    def reference(ref: object) -> str:
        if isinstance(ref, Mapping) and isinstance(ref.get("nodeId"), str):
            node_id = str(ref["nodeId"])
            return (resolve_name(node_id) if resolve_name is not None else None) or node_id
        return str(ref)

    if value is None or value == "":
        return "Empty"
    if kind == "boolean":
        return "Yes" if value else "No"
    if kind == "datetime" and isinstance(value, Mapping) and "start" in value:
        return f"{reference(value.get('start'))} → {reference(value.get('end'))}"
    if kind in {"object", "datetime"}:
        return reference(value)
    if kind in {"select", "multi_select"}:
        labels = (option_labels or {}).get(prop.property_schema_id, {})
        if isinstance(value, list):
            return ", ".join(labels.get(str(item), str(item)) for item in value)
        return labels.get(str(value), str(value))
    if isinstance(value, list):
        return ", ".join(str(item) for item in value)
    return str(value)


def number_value(text: str) -> float | int:
    """Parse a finite numeric property value, retaining integers when exact."""
    value = float(text.strip())
    if not math.isfinite(value):
        raise ValueError("Number must be finite")
    return int(value) if value.is_integer() else value


def wire_element_id(prop: EffectiveProperty) -> str | None:
    """Use native UUID element ids; composite local rows stay positional."""
    if prop.source != "authored" or not prop.element_id or ":" in prop.element_id:
        return None
    try:
        uuid.UUID(prop.element_id)
    except ValueError:
        return None
    return prop.element_id


def property_set_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    node_id: str,
    schema_id: str,
    idx: int,
    value: Any,
    clock: Clock,
    element_id: str | None = None,
    metadata: dict[str, Any] | None = None,
) -> RelayEnvelope:
    """Author one typed value into its effective ``(schema, idx)`` slot."""
    payload: dict[str, Any] = {
        "objectId": node_id,
        "propertySchemaId": schema_id,
        "idx": idx,
        "value": value,
    }
    if metadata is not None:
        payload["metadata"] = metadata
    if element_id is not None:
        payload["elementId"] = element_id
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="property.set",
        payload=payload,
        clock=clock,
        affected_node_ids=(node_id,),
    )
