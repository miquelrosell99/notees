"""Headless delete and trash-empty envelope authoring.

Ports the pre-write subtree declarations from
``apps/web/src/core/workspace-client/client-writes.ts`` so downstream consumers
can revoke every affected descendant, including nodes hidden by ordinary
active-row reads. No GTK imports.
"""

from __future__ import annotations

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.models import RelayEnvelope, new_envelope
from notees_gtk.core.protocol.payloads import build_object_delete, build_trash_empty
from notees_gtk.data.store import LocalStore

__all__ = ["MAX_AFFECTED_NODE_IDS", "object_delete_envelope", "trash_empty_envelope"]

MAX_AFFECTED_NODE_IDS = 10_000


def object_delete_envelope(
    *,
    store: LocalStore,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    object_id: str,
    clock: Clock,
    permanent: bool = False,
) -> RelayEnvelope:
    """Build ``object.delete`` with the complete pre-delete subtree declared.

    Raises:
        ValueError: The subtree exceeds the wire's 10,000-id affected-set cap.
    """
    affected_node_ids = store.subtree_ids(workspace_id, (object_id,))
    if len(affected_node_ids) > MAX_AFFECTED_NODE_IDS:
        raise ValueError("Cannot delete a subtree with more than 10,000 nodes in one operation.")
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="object.delete",
        payload=build_object_delete(object_id, permanent=permanent),
        clock=clock,
        affected_node_ids=affected_node_ids,
    )


def trash_empty_envelope(
    *,
    store: LocalStore,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    clock: Clock,
) -> RelayEnvelope:
    """Build ``trash.empty`` with every pre-empty trashed subtree id declared.

    Raises:
        ValueError: The trashed subtrees exceed the wire's 10,000-id cap.
    """
    affected_node_ids = store.trashed_subtree_ids(workspace_id)
    if len(affected_node_ids) > MAX_AFFECTED_NODE_IDS:
        raise ValueError("Cannot empty a trash with more than 10,000 nodes in one operation.")
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="trash.empty",
        payload=build_trash_empty(),
        clock=clock,
        affected_node_ids=affected_node_ids,
    )
