"""Headless structural editor envelopes and undo snapshots."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.protocol.models import RelayEnvelope, new_envelope
from notees_gtk.data.store import NodeRow

__all__ = [
    "NodeSnapshot",
    "create_envelope",
    "delete_envelope",
    "drop_before_target",
    "inverse_envelopes",
    "merge_text_envelope",
    "move_envelope",
    "multiline_create_envelopes",
    "restore_envelopes",
    "snapshot_of",
    "update_envelope",
]


@dataclass(frozen=True)
class NodeSnapshot:
    """The editor-owned portion of a node's structural state."""

    id: str
    parent_id: str | None
    is_embedded: bool
    content_ast: list[Any]
    class_ids: tuple[str, ...]
    tag_ids: tuple[str, ...]


def snapshot_of(row: NodeRow) -> NodeSnapshot:
    """Capture one node's undo-relevant state without borrowing its AST."""
    from notees_gtk.core.protocol.content import parse_content_ast

    return NodeSnapshot(
        id=row.id,
        parent_id=row.parent_id,
        is_embedded=row.is_embedded,
        content_ast=list(parse_content_ast(row.content)),
        class_ids=tuple(row.class_ids),
        tag_ids=tuple(row.tag_ids),
    )


def create_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    parent_id: str | None,
    content_ast: list[Any],
    clock: Clock,
    after_id: str | None = None,
    node_id: str | None = None,
    embedded: bool = True,
    class_ids: Sequence[str] = (),
) -> RelayEnvelope:
    """Create one node at an optional sibling anchor."""
    object_id = node_id or new_uuid7()
    payload: dict[str, Any] = {"objectId": object_id, "parentId": parent_id, "isEmbedded": embedded, "contentAst": content_ast}
    if class_ids:
        payload["classIds"] = list(class_ids)
    if after_id is not None:
        payload["afterId"] = after_id
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="object.create",
        payload=payload,
        clock=clock,
        affected_node_ids=(object_id, parent_id) if parent_id is not None else (object_id,),
    )


def update_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    node_id: str,
    content_ast: list[Any],
    clock: Clock,
    text_splice: dict[str, Any] | None = None,
) -> RelayEnvelope:
    """Replace one node's content, carrying its author-observed splice when present."""
    payload: dict[str, Any] = {"objectId": node_id, "contentAst": content_ast}
    if text_splice is not None:
        payload["textSplice"] = text_splice
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="object.update",
        payload=payload,
        clock=clock,
        affected_node_ids=(node_id,),
    )


def merge_text_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    node_id: str,
    lamport: int,
    edits: list[dict[str, Any]],
    clock: Clock,
) -> RelayEnvelope:
    """Author one incremental rich-text merge against the author's RGA state."""
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="object.text.merge",
        payload={"objectId": node_id, "lamport": lamport, "edits": edits},
        clock=clock,
        affected_node_ids=(node_id,),
    )


def move_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    node_id: str,
    parent_id: str | None,
    clock: Clock,
    after_id: str | None = None,
    before_id: str | None = None,
) -> RelayEnvelope:
    """Move one node to a parent and optional sibling anchor."""
    payload: dict[str, Any] = {"objectId": node_id, "parentId": parent_id}
    if after_id is not None:
        payload["afterId"] = after_id
    if before_id is not None:
        payload["beforeId"] = before_id
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="object.move",
        payload=payload,
        clock=clock,
        affected_node_ids=(node_id, parent_id) if parent_id is not None else (node_id,),
    )


def delete_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    node_id: str,
    descendant_ids: tuple[str, ...],
    clock: Clock,
) -> RelayEnvelope:
    """Soft-delete a subtree and declare its complete pre-delete closure."""
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="object.delete",
        payload={"objectId": node_id},
        clock=clock,
        affected_node_ids=(node_id, *descendant_ids),
    )


def multiline_create_envelopes(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    parent_id: str | None,
    after_id: str | None,
    lines: tuple[str, ...],
    clock: Clock,
) -> list[RelayEnvelope]:
    """Create an anchored sibling for every supplied line."""
    envelopes: list[RelayEnvelope] = []
    previous = after_id
    for line in lines:
        node_id = new_uuid7()
        envelopes.append(
            create_envelope(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                parent_id=parent_id,
                after_id=previous,
                content_ast=[{"type": "text", "text": line}],
                clock=clock,
                node_id=node_id,
            )
        )
        previous = node_id
    return envelopes


def drop_before_target(pointer_y: float, target_height: float) -> bool:
    """Choose the before/after sibling anchor from the pointer's target-half."""
    return pointer_y < target_height / 2


def inverse_envelopes(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    before: NodeSnapshot | None,
    after: NodeSnapshot | None,
    clock: Clock,
    redo: bool = False,
) -> list[RelayEnvelope]:
    """Author the undo or redo transition for one journaled node."""
    if before is None and after is not None or before is not None and after is None:
        return restore_envelopes(
            workspace_id=workspace_id,
            actor_id=actor_id,
            device_id=device_id,
            before=after if redo else before,
            after=before if redo else after,
            clock=clock,
        )
    return restore_envelopes(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        before=before if redo else after,
        after=after if redo else before,
        clock=clock,
    )


def restore_envelopes(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    before: NodeSnapshot | None,
    after: NodeSnapshot | None,
    clock: Clock,
) -> list[RelayEnvelope]:
    """Restore a snapshot, creating, deleting, moving, or updating as needed."""
    if before is None and after is None:
        return []
    if before is None:
        assert after is not None
        return [
            delete_envelope(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                node_id=after.id,
                descendant_ids=(),
                clock=clock,
            )
        ]
    if after is None:
        return [
            new_envelope(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                op_type="object.restore",
                payload={"objectId": before.id},
                clock=clock,
                affected_node_ids=(before.id,),
            )
        ]
    if before.id != after.id:
        raise ValueError("undo snapshots must describe the same node")
    envelopes: list[RelayEnvelope] = []
    if before.parent_id != after.parent_id:
        envelopes.append(
            move_envelope(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                node_id=before.id,
                parent_id=after.parent_id,
                clock=clock,
            )
        )
    if before.is_embedded != after.is_embedded:
        envelopes.append(
            new_envelope(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                op_type="object.update",
                payload={"objectId": before.id, "isEmbedded": after.is_embedded},
                clock=clock,
                affected_node_ids=(before.id,),
            )
        )
    if before.content_ast != after.content_ast:
        envelopes.append(
            update_envelope(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                node_id=before.id,
                content_ast=after.content_ast,
                clock=clock,
            )
        )
    for class_id in sorted(set(before.class_ids) - set(after.class_ids)):
        envelopes.append(
            new_envelope(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                op_type="class.unassign",
                payload={"objectId": before.id, "classId": class_id},
                clock=clock,
                affected_node_ids=(before.id,),
            )
        )
    for tag_id in sorted(set(before.tag_ids) - set(after.tag_ids)):
        envelopes.append(
            new_envelope(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                op_type="tag.unassign",
                payload={"objectId": before.id, "tagId": tag_id},
                clock=clock,
                affected_node_ids=(before.id,),
            )
        )
    for kind, added in (
        ("classIds", sorted(set(after.class_ids) - set(before.class_ids))),
        ("tagIds", sorted(set(after.tag_ids) - set(before.tag_ids))),
    ):
        for target_id in added:
            envelopes.append(
                new_envelope(
                    workspace_id=workspace_id,
                    actor_id=actor_id,
                    device_id=device_id,
                    op_type="object.create",
                    payload={
                        "objectId": before.id,
                        "parentId": after.parent_id,
                        "contentAst": after.content_ast,
                        kind: [target_id],
                    },
                    clock=clock,
                    affected_node_ids=(before.id,),
                )
            )
    return envelopes
