"""Delete and trash-empty envelope subtree declarations."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import patch
from uuid import NAMESPACE_URL, uuid5

import pytest

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.models import new_envelope
from notees_gtk.data.store import LocalStore
from notees_gtk.ui.delete_ops import object_delete_envelope, trash_empty_envelope

WS = "0192a000-0000-7000-8000-000000000001"
ACTOR = "0192a000-0000-7000-8000-000000000002"
DEVICE = "delete-ops-test"


def uid(label: str) -> str:
    return str(uuid5(NAMESPACE_URL, f"notees-gtk/delete-ops/{label}"))


@pytest.fixture()
def store(tmp_path: Path) -> LocalStore:
    instance = LocalStore(tmp_path / "store.db")
    yield instance
    instance.close()


def create_node(store: LocalStore, clock: Clock, node_id: str, parent_id: str | None = None) -> None:
    envelope = new_envelope(
        workspace_id=WS,
        actor_id=ACTOR,
        device_id=DEVICE,
        op_type="object.create",
        payload={
            "objectId": node_id,
            "parentId": parent_id,
            "isEmbedded": parent_id is not None,
            "classIds": [],
            "contentAst": [{"type": "text", "text": node_id}],
        },
        clock=clock,
        affected_node_ids=(node_id,),
    )
    assert store.apply_remote(envelope) is True


def authoring_kwargs(store: LocalStore, clock: Clock) -> dict[str, object]:
    return {"store": store, "workspace_id": WS, "actor_id": ACTOR, "device_id": DEVICE, "clock": clock}


def test_object_delete_authors_the_complete_predelete_subtree(store: LocalStore) -> None:
    clock = Clock(DEVICE)
    root, child, grandchild = uid("root"), uid("child"), uid("grandchild")
    create_node(store, clock, root)
    create_node(store, clock, child, root)
    create_node(store, clock, grandchild, child)

    envelope = object_delete_envelope(**authoring_kwargs(store, clock), object_id=root)

    assert envelope.op_type == "object.delete"
    assert envelope.payload == {"objectId": root, "permanent": False}
    assert envelope.affected_node_ids == sorted([root, child, grandchild])


def test_trash_empty_authors_every_trashed_descendant_without_duplicates(store: LocalStore) -> None:
    clock = Clock(DEVICE)
    root, child, grandchild = uid("root"), uid("child"), uid("grandchild")
    create_node(store, clock, root)
    create_node(store, clock, child, root)
    create_node(store, clock, grandchild, child)

    child_delete = object_delete_envelope(**authoring_kwargs(store, clock), object_id=child)
    assert store.apply_remote(child_delete) is True
    root_delete = object_delete_envelope(**authoring_kwargs(store, clock), object_id=root)
    assert root_delete.affected_node_ids == sorted([root, child, grandchild])
    assert store.apply_remote(root_delete) is True

    envelope = trash_empty_envelope(**authoring_kwargs(store, clock))

    assert envelope.op_type == "trash.empty"
    assert envelope.payload == {}
    assert envelope.affected_node_ids == sorted([root, child, grandchild])
    assert len(envelope.affected_node_ids) == len(set(envelope.affected_node_ids))


def test_object_delete_fails_loud_above_the_affected_id_cap(store: LocalStore) -> None:
    with (
        patch.object(store, "subtree_ids", return_value=[f"node-{index}" for index in range(10_001)]),
        pytest.raises(ValueError, match="Cannot delete a subtree with more than 10,000 nodes"),
    ):
        object_delete_envelope(**authoring_kwargs(store, Clock(DEVICE)), object_id=uid("root"))


def test_trash_empty_fails_loud_above_the_affected_id_cap(store: LocalStore) -> None:
    with (
        patch.object(store, "trashed_subtree_ids", return_value=[f"node-{index}" for index in range(10_001)]),
        pytest.raises(ValueError, match="Cannot empty a trash with more than 10,000 nodes"),
    ):
        trash_empty_envelope(**authoring_kwargs(store, Clock(DEVICE)))
