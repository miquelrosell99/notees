"""Headless class-membership and property-lifecycle envelope builders."""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.content import parse_content_ast
from notees_gtk.core.protocol.dates import chain_node_ids, parse_iso_date
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.protocol.models import RelayEnvelope, new_envelope
from notees_gtk.data.store import NodeRow
from notees_gtk.ui.card_ops import StoreReads, date_chain_envelopes

__all__ = [
    "SchemaDraft",
    "class_assign_envelope",
    "class_property_set_envelope",
    "class_reorder_envelope",
    "class_set_extends_envelope",
    "class_unassign_envelope",
    "class_update_envelope",
    "datetime_property_envelopes",
    "property_lifecycle_envelope",
    "property_schema_create_envelope",
    "property_schema_delete_envelope",
    "property_schema_update_envelope",
    "property_unset_envelope",
    "object_restore_envelope",
    "object_update_fields_envelope",
    "schema_draft_envelopes",
    "workspace_feature_set_envelope",
]

PropertyLifecycle = Literal["property.assign", "property.unassign", "property.empty"]


@dataclass(frozen=True)
class SchemaDraft:
    """User-authored property schema settings before ids are generated."""

    name: str
    property_type: str
    multi: bool = False
    option_labels: tuple[str, ...] = ()
    default_text: str = ""
    scope_class_ids: tuple[str, ...] = ()
    target_class_ids: tuple[str, ...] = ()
    date_precision: str | None = None


def class_assign_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    node: NodeRow,
    class_id: str,
    clock: Clock,
) -> RelayEnvelope:
    """Carry one OR-Set class add on a re-issued object create."""
    payload: dict[str, Any] = {"objectId": node.id, "parentId": node.parent_id, "classIds": [class_id]}
    if node.content is not None:
        payload["contentAst"] = parse_content_ast(node.content)
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="object.create",
        payload=payload,
        clock=clock,
        affected_node_ids=(node.id,),
    )


def class_unassign_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    node_id: str,
    class_id: str,
    clock: Clock,
) -> RelayEnvelope:
    """Tombstone one class-membership pair."""
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="class.unassign",
        payload={"objectId": node_id, "classId": class_id},
        clock=clock,
        affected_node_ids=(node_id,),
    )


def property_lifecycle_envelope(
    op_type: PropertyLifecycle,
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    node_id: str,
    schema_id: str,
    clock: Clock,
) -> RelayEnvelope:
    """Assign, unassign, or empty one node/schema declaration."""
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type=op_type,
        payload={"objectId": node_id, "propertySchemaId": schema_id},
        clock=clock,
        affected_node_ids=(node_id,),
    )


def property_unset_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    node_id: str,
    schema_id: str,
    idx: int,
    element_id: str | None,
    clock: Clock,
) -> RelayEnvelope:
    """Remove one positional or stable-element property value."""
    payload: dict[str, Any] = {"objectId": node_id, "propertySchemaId": schema_id, "idx": idx}
    if element_id is not None:
        payload["elementId"] = element_id
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="property.unset",
        payload=payload,
        clock=clock,
        affected_node_ids=(node_id,),
    )


def workspace_feature_set_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    feature: str,
    enabled: bool,
    clock: Clock,
    settings: dict[str, Any] | None = None,
) -> RelayEnvelope:
    """Set one workspace feature toggle and optional feature settings."""
    payload: dict[str, Any] = {"feature": feature, "enabled": enabled}
    if settings is not None:
        payload["settings"] = settings
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="workspace.feature.set",
        payload=payload,
        clock=clock,
        affected_node_ids=(),
    )


def object_update_fields_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    node_id: str,
    fields: dict[str, Any],
    clock: Clock,
) -> RelayEnvelope:
    """Patch non-content node fields such as archive state or page chrome."""
    allowed = {"active", "isEmbedded", "icon", "color", "coverAssetId", "bannerAssetId", "aliasedNodeId", "description", "listStyle"}
    if unknown := set(fields) - allowed:
        raise ValueError(f"Unsupported object fields: {sorted(unknown)}")
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="object.update",
        payload={"objectId": node_id, **fields},
        clock=clock,
        affected_node_ids=(node_id,),
    )


def object_restore_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    node_id: str,
    clock: Clock,
) -> RelayEnvelope:
    """Restore one trashed subtree."""
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="object.restore",
        payload={"objectId": node_id},
        clock=clock,
        affected_node_ids=(node_id,),
    )


def class_update_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    class_id: str,
    fields: dict[str, Any],
    clock: Clock,
) -> RelayEnvelope:
    """Patch class chrome and display behavior."""
    allowed = {"contentAst", "icon", "color", "description", "parentlessRole", "displayTemplate"}
    if unknown := set(fields) - allowed:
        raise ValueError(f"Unsupported class fields: {sorted(unknown)}")
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="class.update",
        payload={"classId": class_id, **fields},
        clock=clock,
        affected_node_ids=(class_id,),
    )


def class_set_extends_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    class_id: str,
    parent_class_ids: Sequence[str],
    clock: Clock,
) -> RelayEnvelope:
    """Replace a class's direct extends parents."""
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="class.setExtends",
        payload={"classId": class_id, "parentClassIds": list(parent_class_ids)},
        clock=clock,
        affected_node_ids=(class_id,),
    )


def class_reorder_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    node_id: str,
    class_ids: Sequence[str],
    clock: Clock,
) -> RelayEnvelope:
    """Set the node's explicit class-pill order."""
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="class.reorder",
        payload={"objectId": node_id, "classIds": list(class_ids)},
        clock=clock,
        affected_node_ids=(node_id,),
    )


def property_schema_update_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    schema_id: str,
    fields: dict[str, Any],
    clock: Clock,
) -> RelayEnvelope:
    """Patch one property schema without changing its type."""
    allowed = {
        "name",
        "icon",
        "scopeClassIds",
        "targetClassFilter",
        "multi",
        "validationRules",
        "options",
        "datePrecision",
        "dateQualified",
        "numberPad",
        "numberDecimals",
        "numberRounding",
        "defaultValue",
        "display",
        "hideWhenEmpty",
    }
    if unknown := set(fields) - allowed:
        raise ValueError(f"Unsupported property schema fields: {sorted(unknown)}")
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="propertySchema.update",
        payload={"propertySchemaId": schema_id, **fields},
        clock=clock,
        affected_node_ids=(),
    )


def property_schema_delete_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    schema_id: str,
    clock: Clock,
) -> RelayEnvelope:
    """Deactivate one property schema."""
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="propertySchema.delete",
        payload={"propertySchemaId": schema_id},
        clock=clock,
        affected_node_ids=(),
    )


def schema_draft_envelopes(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    draft: SchemaDraft,
    clock: Clock,
    context_class_id: str | None = None,
) -> list[RelayEnvelope]:
    """Create a drafted schema and optionally bind it to its class context."""
    default: Any = None
    if draft.default_text.strip():
        raw = draft.default_text.strip()
        if draft.property_type == "number":
            default = float(raw)
        elif draft.property_type == "boolean":
            if raw.casefold() not in {"true", "false"}:
                raise ValueError("Boolean default must be true or false")
            default = raw.casefold() == "true"
        elif draft.property_type in {"text", "email", "select"}:
            default = raw
        elif draft.property_type == "multi_select":
            default = [label.strip() for label in raw.split(",") if label.strip()]
    created = property_schema_create_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        name=draft.name,
        property_type=draft.property_type,
        multi=draft.multi,
        option_labels=draft.option_labels,
        clock=clock,
        scope_class_ids=draft.scope_class_ids,
        target_class_ids=draft.target_class_ids,
        date_precision=draft.date_precision,
        default_value=default,
    )
    envelopes = [created]
    if context_class_id is not None:
        envelopes.append(
            class_property_set_envelope(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                class_id=context_class_id,
                schema_id=str(created.payload["propertySchemaId"]),
                clock=clock,
            )
        )
    return envelopes


def property_schema_create_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    name: str,
    property_type: str,
    multi: bool,
    option_labels: Sequence[str],
    clock: Clock,
    scope_class_ids: Sequence[str] = (),
    target_class_ids: Sequence[str] = (),
    date_precision: str | None = None,
    default_value: Any = None,
) -> RelayEnvelope:
    """Create one property schema with stable generated schema/option ids."""
    supported = {"text", "number", "boolean", "datetime", "email", "select", "multi_select", "object", "asset"}
    if not name.strip():
        raise ValueError("Property name is required")
    if property_type not in supported:
        raise ValueError(f"Unsupported property type: {property_type}")
    payload: dict[str, Any] = {
        "propertySchemaId": new_uuid7(),
        "name": name.strip(),
        "type": property_type,
        "multi": multi,
    }
    options: list[dict[str, str]] = []
    if option_labels and property_type in {"select", "multi_select"}:
        options = [{"id": new_uuid7(), "label": label.strip()} for label in option_labels if label.strip()]
        payload["options"] = options
    if scope_class_ids:
        payload["scopeClassIds"] = list(scope_class_ids)
    if target_class_ids and property_type in {"object", "asset", "datetime"}:
        payload["targetClassFilter"] = list(target_class_ids)
    if date_precision is not None and property_type == "datetime":
        payload["datePrecision"] = date_precision
    if default_value is not None:
        if property_type == "select" and options:
            matches = [option["id"] for option in options if option["label"] == default_value]
            if not matches:
                raise ValueError("Select default must name one of its options")
            default_value = matches[0]
        elif property_type == "multi_select" and options:
            labels = {option["label"]: option["id"] for option in options}
            if any(label not in labels for label in default_value):
                raise ValueError("Every multi-select default must name an option")
            default_value = [labels[label] for label in default_value]
        payload["defaultValue"] = default_value
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="propertySchema.create",
        payload=payload,
        clock=clock,
        affected_node_ids=(),
    )


def class_property_set_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    class_id: str,
    schema_id: str,
    clock: Clock,
    active: bool | None = None,
    pinned: bool | None = None,
    show_in_node_rows: bool | None = None,
) -> RelayEnvelope:
    """Bind or configure one schema on a class."""
    payload: dict[str, Any] = {"classId": class_id, "propertySchemaId": schema_id}
    if active is not None:
        payload["active"] = active
    if pinned is not None:
        payload["pinned"] = pinned
    if show_in_node_rows is not None:
        payload["showInNodeRows"] = show_in_node_rows
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="class.property.set",
        payload=payload,
        clock=clock,
        affected_node_ids=(class_id,),
    )


def datetime_property_envelopes(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    node_id: str,
    schema_id: str,
    idx: int,
    element_id: str | None,
    metadata: dict[str, Any] | None,
    start_day: str,
    start_time: str = "",
    end_day: str = "",
    end_time: str = "",
    is_range: bool = False,
    store_reads: StoreReads,
    clock: Clock,
) -> list[RelayEnvelope]:
    """Ensure date-chain anchors and write one point or closed/open range."""
    parse_iso_date(start_day)
    if end_day:
        parse_iso_date(end_day)
    envelopes = date_chain_envelopes(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        iso_day=start_day,
        store_reads=store_reads,
        clock=clock,
    )
    if end_day:
        envelopes.extend(
            date_chain_envelopes(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                iso_day=end_day,
                store_reads=store_reads,
                clock=clock,
            )
        )

    def slot(day: str, time: str) -> dict[str, str]:
        value = {"nodeId": chain_node_ids(day)["day"]}
        if time:
            if re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", time) is None:
                raise ValueError("Time must use 24-hour HH:MM format")
            value["time"] = time
        return value

    start = slot(start_day, start_time)
    value: dict[str, Any] = {"start": start, "end": slot(end_day, end_time) if end_day else None} if is_range else start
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
    envelopes.append(
        new_envelope(
            workspace_id=workspace_id,
            actor_id=actor_id,
            device_id=device_id,
            op_type="property.set",
            payload=payload,
            clock=clock,
            affected_node_ids=(node_id,),
        )
    )
    return envelopes
