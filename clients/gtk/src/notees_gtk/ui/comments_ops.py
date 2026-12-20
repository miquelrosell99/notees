"""Classed comment creation and relay-backed version history."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from notees_gtk.core.api import NoteesClient
from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.content import plaintext_excerpt
from notees_gtk.core.protocol.features import system_class_uuid
from notees_gtk.core.protocol.models import RelayEnvelope
from notees_gtk.core.sync.engine import EnvelopeCrypto
from notees_gtk.data.store import LocalStore
from notees_gtk.ui.editor_ops import create_envelope, update_envelope

__all__ = ["VersionRecord", "comment_envelope", "restore_version_envelope", "version_history_for_node"]

_UPDATE_FIELD_LABELS = {
    "isEmbedded": "present as main",
    "icon": "icon",
    "color": "color",
    "coverAssetId": "cover",
    "bannerAssetId": "banner",
    "aliasedNodeId": "alias",
    "description": "description",
}


def comment_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    parent_id: str,
    text: str,
    clock: Clock,
) -> RelayEnvelope:
    """Create one comment or reply under its page/comment parent."""
    return create_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        parent_id=parent_id,
        content_ast=[{"type": "text", "text": text}],
        class_ids=[system_class_uuid("comment")],
        clock=clock,
    )


@dataclass(frozen=True)
class VersionRecord:
    """One operation targeting a node, with a restorable snapshot when present."""

    id: str
    timestamp: str
    actor_id: str
    summary: str
    content_ast: list[Any] | None
    preview: str


def _history_summary(envelope: RelayEnvelope, schema_names: Mapping[str, str]) -> str:
    payload = envelope.payload
    match envelope.op_type:
        case "object.create":
            return "Created"
        case "object.update":
            if isinstance(payload.get("contentAst"), list) or "contentDeltaB64" in payload:
                return "Edited content"
            fields = [label for key, label in _UPDATE_FIELD_LABELS.items() if key in payload]
            return f"Updated {', '.join(fields)}" if fields else "Updated"
        case "object.delete":
            return "Deleted permanently" if payload.get("permanent") is True else "Moved to trash"
        case "object.restore":
            return "Restored from trash"
        case "object.move":
            return "Moved"
        case "property.set" | "property.unset":
            verb = "Set" if envelope.op_type == "property.set" else "Unset"
            schema_id = payload.get("propertySchemaId")
            name = schema_names.get(schema_id, "property") if isinstance(schema_id, str) else "property"
            return f"{verb} {name}"
        case "class.unassign":
            return "Removed class"
        case "tag.unassign":
            return "Removed tag"
        case "asset.attach":
            return "Attached asset"
        case "asset.detach":
            return "Detached asset"
        case _:
            return envelope.op_type


def version_history_for_node(
    client: NoteesClient,
    crypto: EnvelopeCrypto,
    *,
    workspace_id: str,
    node_id: str,
    schema_names: Mapping[str, str] | None = None,
) -> list[VersionRecord]:
    """Read newest-first operations for one node from the sealed log."""
    records: list[tuple[RelayEnvelope, VersionRecord]] = []
    names = schema_names or {}
    after = 0
    for _page in range(30):
        page = client.catch_up(workspace_id, after_seq=after, limit=10_000)
        for wire in page.envelopes:
            envelope = crypto.decrypt_envelope(wire)
            if envelope.payload.get("objectId") != node_id:
                continue
            content = envelope.payload.get("contentAst")
            content_ast = content if isinstance(content, list) else None
            records.append(
                (
                    envelope,
                    VersionRecord(
                        id=envelope.id,
                        timestamp=envelope.timestamp.isoformat(),
                        actor_id=envelope.actor_id,
                        summary=_history_summary(envelope, names),
                        content_ast=content_ast,
                        preview=plaintext_excerpt(content_ast) if content_ast is not None else "",
                    ),
                )
            )
        if not page.has_more or page.next_after_seq is None:
            break
        after = page.next_after_seq
    records.sort(key=lambda item: (item[0].hlc.physical, item[0].hlc.logical, item[0].actor_id), reverse=True)
    return [record for _envelope, record in records]


def restore_version_envelope(
    store: LocalStore,
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    node_id: str,
    content_ast: list[Any],
    clock: Clock,
) -> RelayEnvelope:
    """Restore one historical content snapshot with an author-observed splice."""
    return update_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        node_id=node_id,
        content_ast=content_ast,
        clock=clock,
        text_splice=store.build_text_splice(node_id, content_ast),
    )
