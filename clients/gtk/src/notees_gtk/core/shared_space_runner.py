"""Durable single-leader shared-space bootstrap and mirror runner."""

from __future__ import annotations

import copy
import json
import os
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol

from notees_gtk.core.protocol.models import RelayEnvelope
from notees_gtk.core.shared_space_mirror import (
    SharedSpaceMirrorError,
    create_shared_space_mirror_state,
    plan_shared_space_mirror,
    plan_source_to_shared_space,
)

__all__ = [
    "JsonMirrorStateStore",
    "SharedSpaceMirrorRunner",
    "SharedSpaceMirrorSession",
    "historical_content_mappings",
    "plan_shared_space_bootstrap",
]


class SharedSpaceMirrorSession(Protocol):
    """A keyed local-first session with plaintext envelopes at this boundary."""

    def catch_up(self, after_cursor: int | None) -> dict[str, Any]: ...
    def submit(self, envelope: RelayEnvelope) -> None: ...
    def flush(self) -> None: ...


class JsonMirrorStateStore:
    """Replace one runner's complete JSON snapshot atomically."""

    def __init__(self, path: str | Path) -> None:
        self._path = Path(path)

    def load(self) -> dict[str, Any] | None:
        if not self._path.exists():
            return None
        value = json.loads(self._path.read_text(encoding="utf-8"))
        if not isinstance(value, dict):
            raise ValueError("shared-space mirror state must be a JSON object")
        return value

    def save(self, state: dict[str, Any]) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self._path.with_suffix(self._path.suffix + ".tmp")
        temporary.write_text(json.dumps(state, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
        os.replace(temporary, self._path)


def plan_shared_space_bootstrap(
    projection: dict[str, Any],
    config: dict[str, Any],
    create_envelope: Callable[[dict[str, Any]], RelayEnvelope],
    initial_state: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Plan support definitions and the complete source subtree before live input."""
    expected = {*config["sharedNodeIds"], config["rootNodeId"]}
    projected: set[str] = set()
    seen: set[str] = set()
    for node in projection["nodes"]:
        object_id = node["create"]["objectId"]
        if object_id in projected:
            raise ValueError(f"shared-space bootstrap contains duplicate node {object_id}")
        projected.add(object_id)
        if object_id not in expected:
            raise ValueError(f"shared-space bootstrap node {object_id} is outside the configured subtree")
        parent_id = node["create"].get("parentId")
        if object_id != config["rootNodeId"] and isinstance(parent_id, str) and parent_id in expected and parent_id not in seen:
            raise ValueError(f"shared-space bootstrap node {object_id} precedes its parent {parent_id}")
        seen.add(object_id)
    missing = expected - projected
    if missing:
        raise ValueError(f"shared-space bootstrap is missing configured node {sorted(missing)[0]}")
    if not projection["nodes"] or projection["nodes"][0]["create"]["objectId"] != config["rootNodeId"]:
        raise ValueError("shared-space bootstrap must start with the shared root")

    state = initial_state or create_shared_space_mirror_state()
    sequence = 0
    operations: list[dict[str, Any]] = []

    def convert(op_type: str, payload: dict[str, Any], affected: list[str]) -> None:
        nonlocal state, sequence
        envelope = create_envelope({"sequence": sequence, "opType": op_type, "payload": payload, "affectedNodeIds": affected})
        sequence += 1
        plan = plan_source_to_shared_space(envelope, config, state)
        if plan["kind"] != "converted":
            raise ValueError(f"shared-space bootstrap input {envelope.id} was {plan['kind']}; bootstrap requires new operations")
        state = plan["state"]
        operations.append({"inputId": envelope.id, "envelope": plan["envelope"]})

    def node_operations(object_id: str, operations: list[dict[str, Any]] | None) -> None:
        for operation in operations or []:
            payload = {**operation["payload"], "objectId": object_id}
            affected = [object_id, operation["payload"]["assetId"]] if operation["opType"] == "asset.attach" else [object_id]
            convert(operation["opType"], payload, affected)

    support = projection.get("support", {})
    for schema in support.get("propertySchemas", []):
        convert("propertySchema.create", schema, [])
    for support_class in support.get("classes", []):
        convert("class.create", support_class["create"], [support_class["create"]["classId"]])
    for support_class in support.get("classes", []):
        if "parentClassIds" in support_class:
            convert("class.setExtends", {"classId": support_class["create"]["classId"], "parentClassIds": list(support_class["parentClassIds"])}, [support_class["create"]["classId"]])
    for support_class in support.get("classes", []):
        for binding in support_class.get("bindings", []):
            convert("class.property.set", {**binding, "classId": support_class["create"]["classId"]}, [support_class["create"]["classId"]])
    for collection in support.get("collections", []):
        convert("object.create", collection["create"], [collection["create"]["objectId"]])
        node_operations(collection["create"]["objectId"], collection.get("operations"))
    for node in projection["nodes"]:
        convert("object.create", node["create"], [node["create"]["objectId"]])
        node_operations(node["create"]["objectId"], node.get("operations"))
    for collection in support.get("collections", []):
        for object_id in collection.get("memberIds", []):
            convert("collection.member.add", {"collectionId": collection["create"]["objectId"], "objectId": object_id}, [collection["create"]["objectId"], object_id])
    return {"operations": operations, "state": state}


def historical_content_mappings(
    plan: dict[str, Any],
    inputs: list[RelayEnvelope],
) -> dict[str, Any]:
    """Map pre-bootstrap content ids to the corresponding converted snapshots."""
    latest: dict[str, RelayEnvelope] = {}
    for envelope in inputs:
        if envelope.op_type not in {"object.create", "object.update"} or not isinstance(envelope.payload.get("contentAst"), list):
            continue
        object_id = envelope.payload.get("objectId")
        if not isinstance(object_id, str):
            continue
        previous = latest.get(object_id)
        if previous is None or (envelope.hlc.physical, envelope.hlc.logical, envelope.actor_id) > (
            previous.hlc.physical,
            previous.hlc.logical,
            previous.actor_id,
        ):
            latest[object_id] = envelope
    snapshots: dict[str, RelayEnvelope] = {}
    for operation in plan["operations"]:
        converted = operation["envelope"]
        if converted.op_type not in {"object.create", "object.update"} or not isinstance(converted.payload.get("contentAst"), list):
            continue
        object_id = converted.payload.get("objectId")
        if isinstance(object_id, str):
            snapshots[object_id] = converted
    mappings: dict[str, Any] = {}
    for object_id, original in latest.items():
        converted = snapshots.get(object_id)
        if converted is not None:
            mappings[original.id] = {
                "direction": "source-to-shared",
                "envelope": converted.model_dump(mode="json", by_alias=True),
            }
    return mappings


class SharedSpaceMirrorRunner:
    """Serialize conversion and durable submissions for one shared-space link."""

    def __init__(
        self,
        *,
        source_session: SharedSpaceMirrorSession,
        shared_session: SharedSpaceMirrorSession,
        config: dict[str, Any],
        store: JsonMirrorStateStore,
        mode: str | None = None,
        resolve_scope: Callable[[dict[str, Any]], dict[str, Any] | None] | None = None,
        on_error: Callable[[Exception], None] | None = None,
    ) -> None:
        self.source_session = source_session
        self.shared_session = shared_session
        self.config = config
        self.store = store
        self.resolve_scope = resolve_scope
        self.on_error = on_error
        persisted = store.load()
        if persisted is not None and persisted.get("version") != 1:
            raise ValueError(f"unsupported shared-space mirror runner state version {persisted.get('version')}")
        self._state = persisted or self._initial_state(mode or "read-write")
        self._mode = mode or (persisted or {}).get("mode", "read")
        if self._mode not in {"read", "read-write"}:
            raise ValueError("shared-space mirror mode must be read or read-write")
        if persisted is None:
            self.store.save(copy.deepcopy(self._state))
        self._lock = threading.RLock()
        self._started = False
        self._automatic = False
        self._flush_again = False
        self._change_counter = 0

    def _initial_state(self, mode: str) -> dict[str, Any]:
        scope = {
            "sharedNodeIds": copy.deepcopy(self.config["sharedNodeIds"]),
            "supportIds": copy.deepcopy(self.config["supportIds"]),
        }
        for key in ("assetIds", "assetMetadata", "propertyValueTypes"):
            if key in self.config:
                scope[key] = copy.deepcopy(self.config[key])
        return {
            "version": 1,
            "mirror": create_shared_space_mirror_state(),
            "scope": scope,
            "cursors": {"source": None, "shared": None},
            "incoming": [],
            "outgoing": [],
            "rejected": {},
            "nextSequence": 0,
            "bootstrapped": False,
            "mode": mode,
        }

    def get_state(self) -> dict[str, Any]:
        return copy.deepcopy(self._state)

    def get_rejected_inputs(self) -> list[dict[str, Any]]:
        return copy.deepcopy(sorted(self._state["rejected"].values(), key=lambda item: item["sequence"]))

    def _effective_config(self) -> dict[str, Any]:
        return {
            **self.config,
            "sharedNodeIds": self._state["scope"]["sharedNodeIds"],
            "supportIds": self._state["scope"]["supportIds"],
            **{key: self._state["scope"][key] for key in ("assetIds", "assetMetadata", "propertyValueTypes") if key in self._state["scope"]},
        }

    def _commit(self, update: Callable[[dict[str, Any]], None]) -> None:
        draft = copy.deepcopy(self._state)
        update(draft)
        self.store.save(copy.deepcopy(draft))
        self._state = draft
        self._change_counter += 1

    def enqueue_source(self, envelope: RelayEnvelope) -> None:
        self._enqueue("source-to-shared", envelope)

    def enqueue_shared(self, envelope: RelayEnvelope) -> None:
        self._enqueue("shared-to-source", envelope)

    def _known(self, direction: str, input_id: str) -> bool:
        if any(item["direction"] == direction and item["envelope"]["id"] == input_id for item in self._state["incoming"]):
            return True
        if self._state["rejected"].get(input_id, {}).get("direction") == direction:
            return True
        if self._state["mirror"]["operations"].get(input_id, {}).get("direction") == direction:
            return True
        opposite = "shared-to-source" if direction == "source-to-shared" else "source-to-shared"
        return bool(self._state["mirror"]["origins"].get(input_id, {}).get("direction") == opposite)

    def _enqueue(self, direction: str, envelope: RelayEnvelope) -> None:
        with self._lock:
            if direction == "shared-to-source" and self._mode == "read" or self._known(direction, envelope.id):
                return

            def update(draft: dict[str, Any]) -> None:
                draft["incoming"].append(
                    {
                        "sequence": draft["nextSequence"],
                        "direction": direction,
                        "envelope": envelope.model_dump(mode="json", by_alias=True),
                    }
                )
                draft["nextSequence"] += 1

            self._commit(update)

    def bootstrap(
        self,
        projection: dict[str, Any],
        create_envelope: Callable[[dict[str, Any]], RelayEnvelope],
        *,
        historical_inputs: list[RelayEnvelope] | None = None,
    ) -> None:
        with self._lock:
            if not self._state["bootstrapped"]:
                if self._state["incoming"] or self._state["outgoing"] or self._state["mirror"]["operations"]:
                    raise ValueError("shared-space bootstrap must run before live mirroring")
                plan = plan_shared_space_bootstrap(projection, self._effective_config(), create_envelope, self._state["mirror"])

                def update(draft: dict[str, Any]) -> None:
                    draft["mirror"] = plan["state"]
                    for operation in plan["operations"]:
                        draft["outgoing"].append(
                            {
                                "sequence": draft["nextSequence"],
                                "direction": "source-to-shared",
                                "inputId": operation["inputId"],
                                "envelope": operation["envelope"].model_dump(mode="json", by_alias=True),
                            }
                        )
                        draft["nextSequence"] += 1
                    draft["bootstrapped"] = True

                self._commit(update)
                if historical_inputs:
                    mappings = historical_content_mappings(plan, historical_inputs)
                    self._commit(lambda draft: draft["mirror"]["operations"].update(mappings))
            self._flush_internal()

    def flush(self) -> None:
        with self._lock:
            self._flush_internal()

    def initialize_cursors(self, *, source: int, shared: int) -> None:
        """Persist the remote watermarks a fresh bootstrap must start after."""
        with self._lock:
            self._commit(lambda draft: draft["cursors"].update(source=source, shared=shared))

    def refresh_scope(self, scope: dict[str, Any]) -> None:
        with self._lock:
            self._commit(lambda draft: draft.update(scope=copy.deepcopy(scope)))

    def checkpoint_scope(self, scope: dict[str, Any]) -> None:
        self._commit(lambda draft: draft.update(scope=copy.deepcopy(scope)))

    def retry_rejected(self) -> None:
        with self._lock:
            rejected = sorted(self._state["rejected"].values(), key=lambda item: item["sequence"])
            if not rejected:
                return

            def update(draft: dict[str, Any]) -> None:
                for item in rejected:
                    draft["incoming"].append({"sequence": item["sequence"], "direction": item["direction"], "envelope": copy.deepcopy(item["envelope"])})
                    del draft["rejected"][item["envelope"]["id"]]
                draft["incoming"].sort(key=lambda item: item["sequence"])

            self._commit(update)

    def start(self) -> None:
        if self._started:
            return
        self._started = True
        self.request_automatic_flush()

    def stop(self) -> None:
        self._started = False

    def request_automatic_flush(self) -> None:
        if not self._started:
            return
        if self._automatic:
            self._flush_again = True
            return
        self._automatic = True
        try:
            self.flush()
        except Exception as exc:
            if self.on_error is not None:
                self.on_error(exc)
        finally:
            self._automatic = False
            if self._flush_again:
                self._flush_again = False
                self.request_automatic_flush()

    def _pull(self, direction: str) -> None:
        source = direction == "source-to-shared"
        session = self.source_session if source else self.shared_session
        cursor_key = "source" if source else "shared"
        cursor = self._state["cursors"][cursor_key]
        page = session.catch_up(cursor)
        if page["envelopes"] and page["nextCursor"] == cursor:
            raise ValueError(f"{cursor_key} session returned new envelopes without advancing its cursor")
        additions = [
            envelope
            for envelope in page["envelopes"]
            if not (direction == "shared-to-source" and self._mode == "read") and not self._known(direction, envelope.id)
        ]
        if not additions and page["nextCursor"] == cursor:
            return

        def update(draft: dict[str, Any]) -> None:
            for envelope in additions:
                draft["incoming"].append(
                    {
                        "sequence": draft["nextSequence"],
                        "direction": direction,
                        "envelope": envelope.model_dump(mode="json", by_alias=True),
                    }
                )
                draft["nextSequence"] += 1
            draft["cursors"][cursor_key] = page["nextCursor"]

        self._commit(update)

    def _process_incoming(self) -> None:
        while self._state["incoming"]:
            item = self._state["incoming"][0]
            direction = item["direction"]
            if direction == "shared-to-source" and self._mode == "read":
                self._commit(lambda draft: draft["incoming"].pop(0))
                continue
            if self.resolve_scope is not None:
                resolved = self.resolve_scope(
                    {
                        "direction": direction,
                        "envelope": RelayEnvelope.model_validate(item["envelope"]),
                        "scope": copy.deepcopy(self._state["scope"]),
                    }
                )
                if resolved is not None:
                    def apply_scope(draft: dict[str, Any], value: dict[str, Any] = resolved) -> None:
                        draft["scope"] = copy.deepcopy(value)

                    self._commit(apply_scope)
            try:
                plan = plan_shared_space_mirror(direction, RelayEnvelope.model_validate(item["envelope"]), self._effective_config(), self._state["mirror"])
            except SharedSpaceMirrorError as exc:
                def reject(draft: dict[str, Any], item: dict[str, Any] = item, exc: SharedSpaceMirrorError = exc, direction: str = direction) -> None:
                    draft["incoming"].pop(0)
                    draft["rejected"][item["envelope"]["id"]] = {
                        "sequence": item["sequence"],
                        "direction": direction,
                        "envelope": copy.deepcopy(item["envelope"]),
                        "code": exc.code,
                        "message": str(exc),
                    }

                self._commit(reject)
                if self.on_error is not None:
                    self.on_error(exc)
                continue

            def update(draft: dict[str, Any], item: dict[str, Any] = item, plan: dict[str, Any] = plan, direction: str = direction) -> None:
                draft["incoming"].pop(0)
                if plan["kind"] == "converted":
                    draft["mirror"] = plan["state"]
                    converted = plan["envelope"]
                    if isinstance(converted, RelayEnvelope):
                        converted = converted.model_dump(mode="json", by_alias=True)
                    draft["outgoing"].append(
                        {
                            "sequence": draft["nextSequence"],
                            "direction": direction,
                            "inputId": item["envelope"]["id"],
                            "envelope": copy.deepcopy(converted),
                        }
                    )
                    draft["nextSequence"] += 1

            self._commit(update)

    def _submit_outgoing(self) -> None:
        while self._state["outgoing"]:
            item = self._state["outgoing"][0]
            session = self.shared_session if item["direction"] == "source-to-shared" else self.source_session
            session.submit(RelayEnvelope.model_validate(item["envelope"]))
            self._commit(lambda draft: draft["outgoing"].pop(0))

    def _flush_internal(self) -> None:
        try:
            while True:
                starting_change = self._change_counter
                self._process_incoming()
                self._submit_outgoing()
                self._pull("source-to-shared")
                self._pull("shared-to-source")
                self._process_incoming()
                self._submit_outgoing()
                self.source_session.flush()
                self.shared_session.flush()
                self._pull("source-to-shared")
                self._pull("shared-to-source")
                self._process_incoming()
                self._submit_outgoing()
                if self._change_counter == starting_change:
                    return
        except Exception as exc:
            if self.on_error is not None:
                self.on_error(exc)
            raise
