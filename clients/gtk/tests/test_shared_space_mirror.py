"""Regression pins for scoped shared-space conversion and durable mirroring."""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import NAMESPACE_URL, uuid5

import pytest

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.models import RelayEnvelope, new_envelope
from notees_gtk.core.shared_space_mirror import (
    SharedSpaceMirrorError,
    create_shared_space_mirror_state,
    plan_shared_space_to_source,
    plan_source_to_shared_space,
)
from notees_gtk.core.shared_space_runner import JsonMirrorStateStore, SharedSpaceMirrorRunner

SOURCE = "00000000-0000-4000-8000-000000000001"
SHARED = "00000000-0000-4000-8000-000000000002"
ROOT = "00000000-0000-4000-8000-000000000010"
CHILD = "00000000-0000-4000-8000-000000000011"
PRIVATE = "00000000-0000-4000-8000-000000000020"
PRIVATE_B = "00000000-0000-4000-8000-000000000021"
SCHEMA = "00000000-0000-4000-8000-000000000030"
SOURCE_ASSET = "00000000-0000-4000-8000-000000000040"
SHARED_ASSET = "00000000-0000-4000-8000-000000000041"


def envelope(workspace: str, op_type: str, payload: dict[str, Any], *, affected: list[str] | None = None) -> RelayEnvelope:
    created = new_envelope(
        workspace_id=workspace,
        actor_id="actor",
        device_id="device",
        op_type=op_type,
        payload=payload,
        clock=Clock("device"),
        affected_node_ids=affected or [],
    )
    return created.model_copy(update={"timestamp": datetime(2026, 1, 2, tzinfo=UTC)})


def config() -> dict[str, Any]:
    return {
        "sourceWorkspaceId": SOURCE,
        "sharedWorkspaceId": SHARED,
        "rootNodeId": ROOT,
        "sharedNodeIds": [ROOT, CHILD],
        "sourceNodeIds": [ROOT, CHILD, PRIVATE, PRIVATE_B],
        "supportIds": {"classIds": [], "propertySchemaIds": [SCHEMA], "collectionIds": []},
        "assetIds": {SOURCE_ASSET: SHARED_ASSET},
        "assetMetadata": {SHARED_ASSET: {"hash": "b" * 64, "size": 34}},
        "propertyValueTypes": {SCHEMA: "node"},
        "allocateEnvelopeId": lambda _input, _direction: str(uuid5(NAMESPACE_URL, f"shared-output/{_input.id}/{_input.op_type}")),
        "placeholderId": lambda kind, source_id: str(uuid5(NAMESPACE_URL, f"shared-placeholder/{kind}/{source_id}")),
    }


def test_conversion_redacts_references_and_suppresses_reflection() -> None:
    state = create_shared_space_mirror_state()
    source = envelope(
        SOURCE,
        "object.update",
        {"objectId": ROOT, "contentAst": [{"type": "mention", "targetNodeId": PRIVATE}]},
        affected=[ROOT],
    )
    forward = plan_source_to_shared_space(source, config(), state)
    assert forward["kind"] == "converted"
    converted = forward["envelope"]
    placeholder = converted.payload["contentAst"][0]["targetNodeId"]
    assert placeholder != PRIVATE
    assert converted.id != source.id
    assert converted.workspace_id == SHARED
    assert converted.actor_id == source.actor_id
    assert converted.hlc == source.hlc
    assert converted.timestamp == source.timestamp
    assert forward["state"]["references"]["byPlaceholder"][placeholder]["sourceId"] == PRIVATE

    reverse_input = envelope(SHARED, "object.update", converted.payload, affected=[ROOT])
    reverse = plan_shared_space_to_source(reverse_input, config(), forward["state"])
    assert reverse["kind"] == "converted"
    assert reverse["envelope"].payload["contentAst"][0]["targetNodeId"] == PRIVATE
    duplicate = plan_source_to_shared_space(source, config(), forward["state"])
    assert duplicate["kind"] == "duplicate"
    reflected = plan_shared_space_to_source(converted, config(), forward["state"])
    assert reflected["kind"] == "suppressed"


def test_scope_guards_private_reverse_create_and_support_writes() -> None:
    state = create_shared_space_mirror_state()
    created = envelope(SOURCE, "object.create", {"objectId": PRIVATE, "parentId": ROOT, "isEmbedded": True, "contentAst": []})
    forward = plan_source_to_shared_space(created, config(), state)
    assert forward["kind"] == "converted"
    reverse_collision = plan_shared_space_to_source
    with pytest.raises(SharedSpaceMirrorError, match="private source node"):
        reverse_collision(envelope(SHARED, "object.create", {"objectId": PRIVATE_B, "parentId": ROOT, "contentAst": []}), config(), forward["state"])
    with pytest.raises(SharedSpaceMirrorError, match="source-authoritative"):
        plan_shared_space_to_source(envelope(SHARED, "object.delete", {"objectId": ROOT}), config(), forward["state"])
    with pytest.raises(SharedSpaceMirrorError, match="outside the shared space"):
        plan_shared_space_to_source(envelope(SHARED, "object.update", {"objectId": PRIVATE_B, "icon": "x"}), config(), forward["state"])


def test_copied_asset_metadata_and_property_references_round_trip() -> None:
    state = create_shared_space_mirror_state()
    attach = envelope(
        SOURCE,
        "asset.attach",
        {"objectId": ROOT, "assetId": SOURCE_ASSET, "hash": "a" * 64, "size": 12, "mimeType": "text/plain", "originalName": "note.txt"},
        affected=[ROOT, SOURCE_ASSET],
    )
    forward = plan_source_to_shared_space(attach, config(), state)
    assert forward["envelope"].payload["assetId"] == SHARED_ASSET
    assert forward["envelope"].payload["hash"] == "b" * 64
    assert forward["envelope"].payload["size"] == 34
    prop = envelope(SOURCE, "property.set", {"objectId": ROOT, "propertySchemaId": SCHEMA, "idx": 0, "value": {"nodeId": PRIVATE}})
    converted = plan_source_to_shared_space(prop, config(), forward["state"])
    placeholder = converted["envelope"].payload["value"]["nodeId"]
    assert placeholder != PRIVATE
    reverse = plan_shared_space_to_source(envelope(SHARED, "property.set", converted["envelope"].payload), config(), converted["state"])
    assert reverse["envelope"].payload["value"]["nodeId"] == PRIVATE


class Session:
    def __init__(self, workspace: str) -> None:
        self.workspace = workspace
        self.envelopes: list[RelayEnvelope] = []

    def author(self, op_type: str, payload: dict[str, Any], *, affected: list[str] | None = None) -> RelayEnvelope:
        created = envelope(self.workspace, op_type, payload, affected=affected)
        self.envelopes.append(created)
        return created

    def catch_up(self, after_cursor: int | None) -> dict[str, Any]:
        after = after_cursor or 0
        return {"envelopes": self.envelopes[after:], "nextCursor": len(self.envelopes)}

    def submit(self, envelope: RelayEnvelope) -> None:
        self.envelopes.append(envelope)

    def flush(self) -> None:
        return


def create_input(input: dict[str, Any]) -> RelayEnvelope:
    return envelope(SOURCE, input["opType"], input["payload"], affected=input["affectedNodeIds"])


def test_bootstrap_bidirectional_mirror_and_restart_are_durable(tmp_path: Path) -> None:
    source = Session(SOURCE)
    shared = Session(SHARED)
    store = JsonMirrorStateStore(tmp_path / "mirror.json")
    runner = SharedSpaceMirrorRunner(source_session=source, shared_session=shared, config=config(), store=store, mode="read-write")
    historical = create_input(
        {
            "sequence": 0,
            "opType": "object.create",
            "payload": {"objectId": ROOT, "parentId": None, "isEmbedded": False, "contentAst": [{"type": "text", "text": "Root"}]},
            "affectedNodeIds": [ROOT],
        }
    )
    runner.bootstrap(
        {
            "nodes": [
                {"create": {"objectId": ROOT, "parentId": None, "isEmbedded": False, "contentAst": [{"type": "text", "text": "Root"}]}},
                {"create": {"objectId": CHILD, "parentId": ROOT, "isEmbedded": True, "contentAst": [{"type": "text", "text": "Child"}]}},
            ],
            "support": {},
        },
        create_input,
        historical_inputs=[historical],
    )
    assert [item.op_type for item in shared.envelopes] == ["object.create", "object.create"]
    assert historical.id in runner.get_state()["mirror"]["operations"]
    source.author(
        "object.update",
        {
            "objectId": ROOT,
            "contentAst": [{"type": "text", "text": "Source edit"}],
            "textSplice": {
                "prefixAnchors": [],
                "delete": [[0, historical.id, 0]],
                "after": None,
                "atoms": [{"kind": "text", "char": "S"}],
                "suffixAnchors": [],
            },
        },
    )
    runner.flush()
    assert shared.envelopes[-1].payload["contentAst"][0]["text"] == "Source edit"
    assert shared.envelopes[-1].payload["textSplice"]["delete"][0][1] == shared.envelopes[0].id
    shared_count = len(shared.envelopes)

    shared.author("object.update", {"objectId": ROOT, "contentAst": [{"type": "text", "text": "Shared edit"}]})
    runner.flush()
    assert source.envelopes[-1].payload["contentAst"][0]["text"] == "Shared edit"
    assert len(shared.envelopes) == shared_count + 1
    counts = (len(source.envelopes), len(shared.envelopes))

    resumed = SharedSpaceMirrorRunner(source_session=source, shared_session=shared, config=config(), store=store)
    resumed.flush()
    assert (len(source.envelopes), len(shared.envelopes)) == counts
    assert resumed.get_state()["bootstrapped"] is True
    assert resumed.get_state()["mode"] == "read-write"

    shared.author("object.delete", {"objectId": ROOT})
    resumed.flush()
    rejected = resumed.get_rejected_inputs()
    assert len(rejected) == 1 and rejected[0]["code"] == "SOURCE_AUTHORITATIVE_DELETE"
    resumed.retry_rejected()
    resumed.flush()
    assert len(resumed.get_rejected_inputs()) == 1


def test_read_mode_never_mirrors_target_writes(tmp_path: Path) -> None:
    source = Session(SOURCE)
    shared = Session(SHARED)
    runner = SharedSpaceMirrorRunner(
        source_session=source,
        shared_session=shared,
        config=config(),
        store=JsonMirrorStateStore(tmp_path / "read.json"),
        mode="read",
    )
    shared.author("object.update", {"objectId": ROOT, "contentAst": [{"type": "text", "text": "Private target edit"}]})
    runner.flush()
    assert source.envelopes == []



def test_reserved_system_node_ids_survive_bootstrap_conversion() -> None:
    reserved_date = "00000000-0000-0000-0002-000000000002"
    scoped = config()
    scoped["sharedNodeIds"] = [ROOT, CHILD, reserved_date]
    created = envelope(
        SOURCE,
        "object.create",
        {
            "objectId": reserved_date,
            "parentId": ROOT,
            "isEmbedded": False,
            "classIds": [],
            "tagIds": [],
            "contentAst": [],
        },
    )
    converted = plan_source_to_shared_space(created, scoped, create_shared_space_mirror_state())
    assert converted["kind"] == "converted"
    assert converted["envelope"].payload["objectId"] == reserved_date
    assert converted["envelope"].payload["parentId"] == ROOT
