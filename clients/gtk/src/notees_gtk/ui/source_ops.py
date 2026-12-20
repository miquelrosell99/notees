"""Headless resolved-source creation and duplicate detection."""

from __future__ import annotations

import re
from typing import Any

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.dates import year_node_id
from notees_gtk.core.protocol.features import system_class_uuid
from notees_gtk.core.protocol.models import RelayEnvelope
from notees_gtk.core.source_resolver import ResolvedSource
from notees_gtk.data.store import LocalStore, NodeRow, PropertySchemaSummary
from notees_gtk.ui.context_model import property_set_envelope
from notees_gtk.ui.editor_ops import create_envelope
from notees_gtk.ui.metadata_ops import SchemaDraft, datetime_property_envelopes, schema_draft_envelopes

__all__ = ["find_source_duplicate", "resolved_source_envelopes"]

_FIELD_LABELS = {
    "authors": "Authors",
    "editors": "Editors",
    "publicationDate": "Publication date",
    "doi": "DOI",
    "isbn": "ISBN",
    "issn": "ISSN",
    "pmid": "PMID",
    "pmcid": "PMCID",
    "url": "URL",
    "publisher": "Publisher",
}


def _schema_key(name: str) -> str:
    return name.replace(" ", "").replace("_", "").casefold()


def find_source_duplicate(store: LocalStore, workspace_id: str, record: ResolvedSource) -> NodeRow | None:
    """Find a source already carrying the resolved DOI, ISBN, or PMID."""
    identifiers = {key: value.casefold() for key in ("doi", "isbn", "pmid") if (value := getattr(record, key))}
    if not identifiers:
        return None
    for row in store.nodes(workspace_id):
        for prop in store.get_effective_properties(row.id):
            if prop.schema is None or prop.value is None:
                continue
            key = _schema_key(prop.schema.name)
            if key in identifiers and str(prop.value).casefold() == identifiers[key]:
                return row
    return None


def resolved_source_envelopes(
    record: ResolvedSource,
    *,
    store: LocalStore,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    clock: Clock,
) -> list[RelayEnvelope]:
    """Create the resolved class and map every available bibliographic field."""
    try:
        class_id = system_class_uuid(record.class_key)
    except KeyError:
        class_id = system_class_uuid("book")
    created = create_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        parent_id=None,
        content_ast=[{"type": "text", "text": record.title}],
        class_ids=[class_id],
        clock=clock,
        embedded=False,
    )
    node_id = str(created.payload["objectId"])
    envelopes = [created]
    schemas = {_schema_key(schema.name): schema for schema in store.property_schema_summaries(workspace_id)}
    values: dict[str, Any] = {
        "authors": "; ".join(record.authors),
        "editors": "; ".join(record.editors),
        "publicationDate": record.year,
        "doi": record.doi,
        "isbn": record.isbn,
        "pmid": record.pmid,
        "pmcid": record.pmcid,
        "url": record.pdf_url or record.url,
        "publisher": record.publisher,
        **record.fields,
    }
    for name, value in values.items():
        if value is None or value == "":
            continue
        key = _schema_key(name)
        schema = schemas.get(key)
        if schema is None:
            label = _FIELD_LABELS.get(name)
            if label is None:
                label = name[0].upper() + " ".join(re.findall(r"[A-Z]?[a-z]+|[A-Z]+(?=[A-Z]|$)|\d+", name[1:]))
            kind = "datetime" if name == "publicationDate" else "text"
            created_schemas = schema_draft_envelopes(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                draft=SchemaDraft(
                    name=label,
                    property_type=kind,
                    date_precision="year" if kind == "datetime" else None,
                ),
                context_class_id=class_id,
                clock=clock,
            )
            envelopes.extend(created_schemas)
            schema = PropertySchemaSummary(
                id=str(created_schemas[0].payload["propertySchemaId"]),
                name=label,
                type=kind,
                options=(),
                date_precision="year" if kind == "datetime" else None,
            )
            schemas[key] = schema
        if name == "publicationDate" and schema.type == "datetime":
            year = int(value)
            date_envelopes = datetime_property_envelopes(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                node_id=node_id,
                schema_id=schema.id,
                idx=0,
                element_id=None,
                metadata=None,
                start_day=f"{year:04d}-01-01",
                store_reads=lambda node_id: store.node(workspace_id, node_id),
                clock=clock,
            )
            date_envelopes[-1].payload["value"] = {"nodeId": year_node_id(f"{year:04d}-01-01")}
            envelopes.extend(date_envelopes)
            continue
        envelopes.append(
            property_set_envelope(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                node_id=node_id,
                schema_id=schema.id,
                idx=0,
                value=value,
                clock=clock,
            )
        )
    return envelopes
