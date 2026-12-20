"""Workspace-backed shared-space creation, recovery, leases, and live mirroring."""

from __future__ import annotations

import contextlib
import copy
import hashlib
import json
import time
from pathlib import Path
from typing import Any, cast
from uuid import UUID

from notees_gtk.core.api import ApiError, NoteesClient
from notees_gtk.core.assets import download_asset_bytes
from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.content import parse_content_ast
from notees_gtk.core.protocol.crypto import (
    WorkspaceKeyCrypto,
    b64u_encode,
    generate_workspace_key,
    keyring_from_wraps,
    unwrap_workspace_key,
    wrap_workspace_key,
)
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.protocol.models import RelayEnvelope
from notees_gtk.core.shared_space_mirror import plan_shared_space_mirror
from notees_gtk.core.shared_space_runner import (
    JsonMirrorStateStore,
    SharedSpaceMirrorRunner,
    plan_shared_space_bootstrap,
)
from notees_gtk.core.sharing import load_subtree_keyring
from notees_gtk.core.sync.engine import EnvelopeCrypto, SyncEngine
from notees_gtk.data.store import LocalStore, NodeAssetRow, NodeRow

__all__ = ["EngineSession", "SharedSpaceRuntime", "authored_projection", "placeholder_id"]


def placeholder_id(kind: str, source_id: str) -> str:
    """Allocate one stable neutral UUID for a private source reference."""
    digest = bytearray(hashlib.sha256(f"notees-shared-space:{kind}:{source_id}".encode()).digest()[:16])
    digest[6] = digest[6] & 0x0F | 0x80
    digest[8] = digest[8] & 0x3F | 0x80
    return str(UUID(bytes=bytes(digest)))


def _asset_payload(info: NodeAssetRow) -> dict[str, Any]:
    return {"assetId": info.asset_id, "hash": info.hash, "mimeType": info.mime_type, "size": info.size, "originalName": info.original_name}


def _collect_asset_references(value: Any, into: set[str], *, asset_nodes: bool = False) -> None:
    if isinstance(value, list):
        for entry in value:
            _collect_asset_references(entry, into, asset_nodes=asset_nodes)
        return
    if not isinstance(value, dict):
        return
    for key, entry in value.items():
        if key in {"assetId", "coverAssetId", "bannerAssetId"} and isinstance(entry, str) or asset_nodes and key == "nodeId" and isinstance(entry, str):
            into.add(entry)
        else:
            _collect_asset_references(entry, into, asset_nodes=asset_nodes)


def _node_projection(store: LocalStore, row: NodeRow) -> dict[str, Any]:
    update = {
        key: value
        for key, value in (
            ("icon", row.icon),
            ("color", row.color),
            ("coverAssetId", row.cover_asset_id),
            ("bannerAssetId", row.banner_asset_id),
            ("aliasedNodeId", row.aliased_node_id),
            ("description", row.description),
            ("listStyle", row.list_style),
        )
        if value is not None
    }
    operations: list[dict[str, Any]] = []
    if update:
        operations.append({"opType": "object.update", "payload": update})
    if not row.is_embedded:
        operations.append({"opType": "object.update", "payload": {"contentAst": parse_content_ast(row.content)}})
    operations.extend({"opType": "property.assign", "payload": {"propertySchemaId": schema_id}} for schema_id in store.shared_space_assignments(row.id))
    operations.extend({"opType": "property.set", "payload": value} for value in store.shared_space_property_values(row.id))
    operations.extend({"opType": "asset.attach", "payload": _asset_payload(info)} for info in store.shared_space_node_assets(row.id))
    return {
        "create": {
            "objectId": row.id,
            "parentId": row.parent_id,
            "isEmbedded": row.is_embedded,
            "classIds": list(row.class_ids),
            "tagIds": list(row.tag_ids),
            "contentAst": parse_content_ast(row.content),
        },
        "operations": operations,
    }


def authored_projection(store: LocalStore, workspace_id: str, root_node_id: str) -> dict[str, Any]:
    """Project the complete authored subtree and its support/asset definitions."""
    root = store.node(workspace_id, root_node_id)
    if root is None or not root.is_active:
        raise ValueError("shared-space root is missing, deleted, or outside this workspace")
    rows: list[NodeRow] = []

    def walk(row: NodeRow, path: frozenset[str]) -> None:
        if row.id in path:
            return
        rows.append(row)
        for child in store.children(workspace_id, row.id):
            walk(child, path | {row.id})

    walk(root, frozenset())
    nodes = [_node_projection(store, row) for row in rows]
    for index, node in enumerate(nodes):
        if index == 0 or node["create"]["parentId"] is None or node["create"]["objectId"] == root_node_id:
            continue
        previous = nodes[index - 1]
        if previous["create"]["parentId"] == node["create"]["parentId"]:
            node["create"]["afterId"] = previous["create"]["objectId"]
    subtree_ids = [node["create"]["objectId"] for node in nodes]
    class_ids = {class_id for node in nodes for key in ("classIds", "tagIds") for class_id in node["create"].get(key, [])}
    schema_ids = {
        operation["payload"]["propertySchemaId"]
        for node in nodes
        for operation in node["operations"]
        if operation["opType"] in {"property.set", "property.assign"}
    }
    extends = store.class_extends_edges()

    def add_ancestors(class_id: str) -> None:
        for parent in extends.get(class_id, ()):
            if parent not in class_ids:
                class_ids.add(parent)
                add_ancestors(parent)

    for class_id in list(class_ids):
        add_ancestors(class_id)
    classes = []
    for class_id in sorted(class_ids):
        row = store.node(workspace_id, class_id)
        if row is None:
            raise ValueError(f"shared-space support class {class_id} is missing")
        create: dict[str, Any] = {"classId": class_id, "contentAst": parse_content_ast(row.content)}
        for key, value in (("icon", row.icon), ("color", row.color), ("description", row.description), ("parentlessRole", row.parentless_role)):
            if value is not None:
                create[key] = value
        template = store.get_class_display_template(class_id)
        if template is not None:
            create["displayTemplate"] = template
        bindings = [
            {
                "propertySchemaId": binding.property_schema_id,
                "active": binding.active,
                "pinned": binding.pinned,
                "showInNodeRows": binding.show_in_node_rows,
            }
            for binding in store.class_property_bindings(class_id)
        ]
        schema_ids.update(binding["propertySchemaId"] for binding in bindings)
        classes.append({"create": create, "parentClassIds": list(extends.get(class_id, ())), "bindings": bindings})
    schemas = [schema for schema in store.shared_space_schema_payloads(workspace_id) if schema["propertySchemaId"] in schema_ids]
    property_types = {
        schema["propertySchemaId"]: "asset" if schema["type"] == "asset" else "node" if schema["type"] in {"object", "datetime"} else "scalar"
        for schema in schemas
    }
    collections = []
    for collection_id, member_ids in store.shared_space_collections(subtree_ids).items():
        row = store.node(workspace_id, collection_id)
        if row is None:
            raise ValueError(f"shared-space collection {collection_id} is missing")
        projected = _node_projection(store, row)
        projected["memberIds"] = [node_id for node_id in member_ids if node_id in subtree_ids]
        collections.append(projected)

    assets: dict[str, NodeAssetRow] = {}
    for node in [*nodes, *collections]:
        references: set[str] = set()
        _collect_asset_references(node["create"], references)
        for operation in node["operations"]:
            _collect_asset_references(operation["payload"], references)
            if operation["opType"] == "property.set" and property_types.get(operation["payload"]["propertySchemaId"]) == "asset":
                _collect_asset_references(operation["payload"].get("value"), references, asset_nodes=True)
        for asset_id in references:
            info = store.asset_info(asset_id)
            if info is None:
                raise ValueError(f"shared-space referenced asset {asset_id} is missing metadata")
            assets[asset_id] = info
    attached = {operation["payload"]["assetId"] for node in [*nodes, *collections] for operation in node["operations"] if operation["opType"] == "asset.attach"}
    for asset_id, info in assets.items():
        if asset_id not in attached:
            nodes[0]["operations"].append({"opType": "asset.attach", "payload": _asset_payload(info)})
    return {
        "nodes": nodes,
        "support": {"propertySchemas": schemas, "classes": classes, "collections": collections},
        "sourceNodeIds": store.all_node_ids(workspace_id),
        "assets": {asset_id: _asset_payload(info) for asset_id, info in assets.items()},
        "propertyValueTypes": property_types,
    }


class EngineSession:
    """A plaintext mirror-session boundary over one independently keyed engine."""

    def __init__(self, client: NoteesClient, engine: SyncEngine, store: LocalStore, workspace_id: str) -> None:
        self.client = client
        self.engine = engine
        self.store = store
        self.workspace_id = workspace_id

    def catch_up(self, after_cursor: int | None) -> dict[str, Any]:
        after = after_cursor or 0
        page = self.client.catch_up(self.workspace_id, after_seq=after, limit=1000)
        next_cursor = page.next_after_seq
        if next_cursor is None and page.envelopes:
            next_cursor = self.client.stats(self.workspace_id).latest_seq
        return {
            "envelopes": [self.engine.crypto.decrypt_envelope(wire) for wire in page.envelopes],
            "nextCursor": after if next_cursor is None else next_cursor,
        }

    def submit(self, envelope: RelayEnvelope) -> None:
        if envelope.workspace_id != self.workspace_id:
            raise ValueError(f"mirrored envelope targets {envelope.workspace_id}, expected {self.workspace_id}")
        self.store.enqueue(envelope)
        self.store.apply_remote(envelope)
        self.engine.push()
        if any(pending.id == envelope.id for pending in self.store.pending_outbox(self.workspace_id, limit=10_000)):
            raise ValueError(f"mirrored envelope {envelope.id} was not relay-acknowledged")

    def flush(self) -> None:
        self.engine.sync()


def _creation_id(workspace_id: str, root_node_id: str) -> str:
    return f"creation:{workspace_id}:{root_node_id}"


def _config(record: dict[str, Any], scope: dict[str, Any], source_node_ids: Any) -> dict[str, Any]:
    return {
        "sourceWorkspaceId": record["sourceWorkspaceId"],
        "sharedWorkspaceId": record["sharedWorkspaceId"],
        "rootNodeId": record["rootNodeId"],
        "sharedNodeIds": scope["sharedNodeIds"],
        "sourceNodeIds": source_node_ids,
        "supportIds": scope["supportIds"],
        **{key: scope[key] for key in ("assetIds", "assetMetadata", "propertyValueTypes") if key in scope},
        "allocateEnvelopeId": lambda _input, _direction: new_uuid7(),
        "placeholderId": placeholder_id,
    }


class SharedSpaceRuntime:
    """Own target sessions, durable bootstrap, and source-owner leader leases."""

    def __init__(
        self,
        *,
        client: NoteesClient,
        source_store: LocalStore,
        source_engine: SyncEngine,
        master_key: bytes,
        workspace_id: str,
        state_dir: str | Path,
        actor_id: str,
        device_id: str,
    ) -> None:
        self.client = client
        self.source_store = source_store
        self.source_engine = source_engine
        self.master_key = master_key
        self.workspace_id = workspace_id
        self.state_dir = Path(state_dir)
        self.actor_id = actor_id
        self.device_id = device_id
        self._mirrors: dict[str, dict[str, Any]] = {}

    def _resolve_crypto(self, workspace_id: str) -> EnvelopeCrypto:
        keyring = self.client.fetch_workspace_keyring(workspace_id)
        if keyring is not None and keyring["keys"]:
            pair = self.client.fetch_account_keypair()
            seed = unwrap_workspace_key(self.master_key, pair["wrappedPrivateKey"]) if pair is not None else None
            crypto = keyring_from_wraps(self.master_key, int(keyring["activeEpoch"]), keyring["keys"], private_seed=seed)
            return load_subtree_keyring(self.client, self.master_key, workspace_id, crypto)
        wrapped = self.client.fetch_workspace_key(workspace_id)
        if wrapped is None:
            raise ValueError("shared target key custody is unavailable")
        return WorkspaceKeyCrypto(unwrap_workspace_key(self.master_key, wrapped))

    def _target_session(self, workspace_id: str) -> EngineSession:
        state = self._mirrors.get(workspace_id)
        if state is not None:
            return cast(EngineSession, state["session"])
        crypto = self._resolve_crypto(workspace_id)
        store = LocalStore(self.state_dir / f"target-{workspace_id}.db")
        engine = SyncEngine(
            self.client,
            store,
            actor_id=self.actor_id,
            workspace_id=workspace_id,
            clock=Clock(self.device_id),
            crypto=crypto,
        )
        session = EngineSession(self.client, engine, store, workspace_id)
        self._mirrors[workspace_id] = {"session": session}
        return session

    def _creation_path(self, root_node_id: str) -> Path:
        digest = hashlib.sha256(_creation_id(self.workspace_id, root_node_id).encode()).hexdigest()
        return self.state_dir / f"creation-{digest}.json"

    def _load_creation(self, root_node_id: str) -> dict[str, Any] | None:
        path = self._creation_path(root_node_id)
        return json.loads(path.read_text(encoding="utf-8")) if path.exists() else None

    def _save_creation(self, root_node_id: str, creation: dict[str, Any]) -> None:
        path = self._creation_path(root_node_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(".tmp")
        temporary.write_text(json.dumps(creation, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
        temporary.replace(path)

    def _delete_creation(self, root_node_id: str) -> None:
        self._creation_path(root_node_id).unlink(missing_ok=True)

    def _seal_asset(self, source_workspace: str, target_crypto: EnvelopeCrypto, asset_id: str, destination_id: str | None = None) -> dict[str, Any]:
        source_crypto = self.source_engine.crypto if source_workspace == self.workspace_id else self._target_session(source_workspace).engine.crypto
        plain = download_asset_bytes(self.client, source_crypto, workspace_id=source_workspace, asset_id=asset_id)
        sealed = target_crypto.seal_asset(plain)
        return {
            "assetId": destination_id or new_uuid7(),
            "hash": hashlib.sha256(sealed.sealed.blob).hexdigest(),
            "mimeType": self.client.get_asset_info(asset_id).mime_type,
            "size": len(sealed.sealed.blob),
            "originalName": self.client.get_asset_info(asset_id).original_name,
            "iv": b64u_encode(sealed.sealed.iv),
            "blob": sealed.sealed.blob,
            "keyEpoch": sealed.key_epoch,
            "uploaded": False,
        }

    def _upload_asset(self, target_workspace: str, plan: dict[str, Any]) -> dict[str, Any]:
        result = self.client.post_asset(
            plan["blob"],
            filename=plan["originalName"],
            mime_type=plan["mimeType"],
            iv=plan["iv"],
            key_epoch=plan["keyEpoch"],
            workspace_id=target_workspace,
        )
        return {**plan, "assetId": result.asset_id, "hash": result.hash, "size": result.size, "uploaded": True}

    def _prepare_creation(self, root_node_id: str, mode: str) -> dict[str, Any]:
        projected_at = int(time.time() * 1000)
        projection = authored_projection(self.source_store, self.workspace_id, root_node_id)
        target_id = new_uuid7()
        target_key = generate_workspace_key()
        target_crypto = WorkspaceKeyCrypto(target_key)
        scope: dict[str, Any] = {
            "sharedNodeIds": [node["create"]["objectId"] for node in projection["nodes"]],
            "supportIds": {
                "classIds": [item["create"]["classId"] for item in projection["support"]["classes"]],
                "propertySchemaIds": [item["propertySchemaId"] for item in projection["support"]["propertySchemas"]],
                "collectionIds": [item["create"]["objectId"] for item in projection["support"]["collections"]],
            },
            "assetIds": {},
            "assetMetadata": {},
            "propertyValueTypes": projection["propertyValueTypes"],
        }
        uploads: dict[str, Any] = {}
        for source_asset, info in projection["assets"].items():
            sealed = self._seal_asset(self.workspace_id, target_crypto, source_asset)
            scope["assetIds"][source_asset] = sealed["assetId"]
            scope["assetMetadata"][source_asset] = {"hash": info["hash"], "size": info["size"]}
            scope["assetMetadata"][sealed["assetId"]] = {"hash": sealed["hash"], "size": sealed["size"]}
            uploads[source_asset] = {key: value for key, value in sealed.items() if key != "blob"}
        creation = {
            "projection": projection,
            "scope": scope,
            "sourceCursor": self._latest_seq(self.source_engine, self.workspace_id),
            "projectedAt": projected_at,
            "targetWorkspaceId": target_id,
            "targetCreated": False,
            "wrappedKey": wrap_workspace_key(self.master_key, target_key),
            "ownerUserId": str(self.client._get_json("/api/auth/me")["id"]),
            "mode": mode,
            "assetUploads": uploads,
        }
        self._validate_creation(creation, root_node_id)
        self._save_creation(root_node_id, creation)
        return creation

    def _latest_seq(self, engine: SyncEngine, workspace_id: str) -> int:
        del engine
        workspace = next((item for item in self.client.list_workspaces() if item.id == workspace_id), None)
        if workspace is None:
            raise ValueError("shared-space workspace is unavailable")
        return int(self.client.stats(workspace_id).latest_seq)

    def _validate_creation(self, creation: dict[str, Any], root_node_id: str) -> None:
        record = {
            "sourceWorkspaceId": self.workspace_id,
            "sharedWorkspaceId": creation["targetWorkspaceId"],
            "rootNodeId": root_node_id,
        }
        projected_at = creation["projectedAt"]

        def create(input: dict[str, Any]) -> RelayEnvelope:
            return RelayEnvelope.model_validate(
                {
                    "protocolVersion": 4,
                    "workspaceId": self.workspace_id,
                    "actorId": creation["ownerUserId"],
                    "deviceId": "shared-space-bootstrap-validation",
                    "hlc": {"physical": max(0, projected_at - 1), "logical": input["sequence"]},
                    "affectedNodeIds": input["affectedNodeIds"],
                    "opType": input["opType"],
                    "timestamp": creation["projectedAt"],
                    "payload": input["payload"],
                }
            )

        plan_shared_space_bootstrap(creation["projection"], _config(record, creation["scope"], self.source_store.all_node_ids(self.workspace_id)), create)

    def create(self, root_node_id: str, *, mode: str = "read") -> dict[str, Any]:
        """Create or resume an independently keyed shared-space link."""
        if mode not in {"read", "read-write"}:
            raise ValueError("shared-space mirror mode must be read or read-write")
        creation = self._load_creation(root_node_id) or self._prepare_creation(root_node_id, mode)
        target_id = creation["targetWorkspaceId"]
        if not creation["targetCreated"]:
            try:
                self.client.create_workspace(name=f"Shared {root_node_id}", wrapped_key=creation["wrappedKey"], workspace_id=target_id)
            except ApiError as exc:
                if exc.status != 409:
                    raise
                self._resolve_crypto(target_id)
            creation["targetCreated"] = True
            self._save_creation(root_node_id, creation)
        records = self.client.list_shared_spaces(self.workspace_id)["sharedSpaces"]
        record = next((item for item in records if item["sharedWorkspaceId"] == target_id and item["revokedAt"] is None), None)
        if record is None:
            record = self.client.create_shared_space(
                {"sourceWorkspaceId": self.workspace_id, "rootNodeId": root_node_id, "sharedWorkspaceId": target_id}
            )["sharedSpace"]
        mirror = self._open_mirror(record, initial_scope=creation["scope"])
        if mirror["lease"] is None:
            raise ValueError(mirror.get("lastError") or "shared-space leader acquisition failed")
        return cast(dict[str, Any], record)

    def _open_mirror(self, record: dict[str, Any], *, initial_scope: dict[str, Any] | None = None) -> dict[str, Any]:
        existing = self._mirrors.get(record["id"])
        if existing is not None:
            return existing
        target = self._target_session(record["sharedWorkspaceId"])
        source = EngineSession(self.client, self.source_engine, self.source_store, self.workspace_id)
        creation = self._load_creation(record["rootNodeId"])
        runner_store = JsonMirrorStateStore(self.state_dir / f"mirror-{record['id']}.json")
        persisted = runner_store.load()
        scope = (persisted or {}).get("scope") or (creation or {}).get("scope") or initial_scope
        if scope is None:
            raise ValueError(f"shared space {record['id']} has no bootstrap scope on this device")
        leader_id = f"{self.device_id}:{record['id']}:{new_uuid7()}"
        mirror: dict[str, Any] = {
            "record": record,
            "target": target,
            "source": source,
            "leaderId": leader_id,
            "lease": None,
            "lastError": None,
        }

        def on_error(exc: Exception) -> None:
            mirror["lastError"] = str(exc)

        runner = SharedSpaceMirrorRunner(
            source_session=source,
            shared_session=target,
            config=_config(record, scope, lambda: self.source_store.all_node_ids(self.workspace_id)),
            store=runner_store,
            mode=(persisted or creation or {}).get("mode", "read"),
            resolve_scope=lambda input: self._resolve_live_scope(mirror, input),
            on_error=on_error,
        )
        mirror["runner"] = runner
        if persisted is None:
            runner.initialize_cursors(
                source=(creation or {}).get("sourceCursor", self._latest_seq(self.source_engine, self.workspace_id)),
                shared=self._latest_seq(target.engine, record["sharedWorkspaceId"]),
            )
        self._mirrors[record["id"]] = mirror
        try:
            self._acquire(mirror)
            if mirror["lease"] is not None and not runner.get_state()["bootstrapped"]:
                self._complete_bootstrap(mirror)
            if mirror["lease"] is not None:
                runner.start()
            return mirror
        except Exception:
            self._stop(mirror)
            raise

    def _acquire(self, mirror: dict[str, Any]) -> None:
        try:
            mirror["lease"] = self.client.acquire_shared_space_leader(mirror["record"]["id"], mirror["leaderId"])["lease"]
            mirror["lastError"] = None
        except Exception as exc:
            mirror["lease"] = None
            mirror["lastError"] = str(exc)

    def _source_content_history(self) -> list[RelayEnvelope]:
        """Read sealed source content history needed to rebase RGA anchors."""
        output: list[RelayEnvelope] = []
        after = 0
        for _page in range(30):
            page = self.client.catch_up(self.workspace_id, after_seq=after, limit=10_000)
            for wire in page.envelopes:
                envelope = self.source_engine.crypto.decrypt_envelope(wire)
                if envelope.op_type in {"object.create", "object.update"} and isinstance(envelope.payload.get("contentAst"), list):
                    output.append(envelope)
            if not page.has_more or page.next_after_seq is None:
                break
            after = page.next_after_seq
        return output

    def _complete_bootstrap(self, mirror: dict[str, Any]) -> None:
        record = mirror["record"]
        creation = self._load_creation(record["rootNodeId"])
        if creation is None:
            raise ValueError(f"shared space {record['id']} has no durable bootstrap plan")
        for source_asset in creation["projection"]["assets"]:
            plan = creation["assetUploads"].get(source_asset)
            if plan is not None and plan.get("uploaded"):
                try:
                    self.client.get_asset_info(plan["assetId"])
                    continue
                except ApiError:
                    pass
            sealed = self._seal_asset(self.workspace_id, mirror["target"].engine.crypto, source_asset, plan.get("assetId") if plan else None)
            uploaded = self._upload_asset(record["sharedWorkspaceId"], sealed)
            previous = creation["scope"]["assetIds"].get(source_asset)
            creation["assetUploads"][source_asset] = {key: value for key, value in uploaded.items() if key != "blob"}
            creation["scope"]["assetIds"][source_asset] = uploaded["assetId"]
            if previous is not None and previous != uploaded["assetId"]:
                creation["scope"]["assetMetadata"].pop(previous, None)
            creation["scope"]["assetMetadata"][uploaded["assetId"]] = {"hash": uploaded["hash"], "size": uploaded["size"]}
            self._save_creation(record["rootNodeId"], creation)
            mirror["runner"].refresh_scope(creation["scope"])
        self._validate_creation(creation, record["rootNodeId"])
        projected_at = creation["projectedAt"]

        def create(input: dict[str, Any]) -> RelayEnvelope:
            return RelayEnvelope.model_validate(
                {
                    "protocolVersion": 4,
                    "workspaceId": self.workspace_id,
                    "actorId": creation["ownerUserId"],
                    "deviceId": "shared-space-bootstrap",
                    "client": "shared-space-bootstrap",
                    "hlc": {"physical": max(0, projected_at - 1), "logical": input["sequence"]},
                    "affectedNodeIds": input["affectedNodeIds"],
                    "opType": input["opType"],
                    "timestamp": projected_at,
                    "payload": input["payload"],
                }
            )

        mirror["runner"].bootstrap(creation["projection"], create, historical_inputs=self._source_content_history())
        self._delete_creation(record["rootNodeId"])

    def _resolve_live_scope(self, mirror: dict[str, Any], input: dict[str, Any]) -> dict[str, Any]:
        scope: dict[str, Any] = copy.deepcopy(input["scope"])
        planned = copy.deepcopy(scope)
        planned.setdefault("assetIds", {})
        planned.setdefault("assetMetadata", {})
        payload = input["envelope"].payload
        referenced: set[str] = set()
        _collect_asset_references(payload, referenced)
        schema_id = payload.get("propertySchemaId")
        if isinstance(schema_id, str) and scope.get("propertyValueTypes", {}).get(schema_id) == "asset":
            _collect_asset_references(payload.get("value"), referenced, asset_nodes=True)
            if payload.get("type") == "asset":
                _collect_asset_references(payload.get("defaultValue"), referenced, asset_nodes=True)
        direction = input["direction"]
        for asset_id in referenced:
            if direction == "source-to-shared" and asset_id not in planned["assetIds"]:
                destination = new_uuid7()
                planned["assetIds"][asset_id] = destination
                planned["assetMetadata"][destination] = {"hash": "0" * 64, "size": 0}
            if direction == "shared-to-source" and asset_id not in planned["assetIds"].values():
                destination = new_uuid7()
                planned["assetIds"][destination] = asset_id
                planned["assetMetadata"][destination] = {"hash": "0" * 64, "size": 0}
        try:
            plan = plan_shared_space_mirror(
                direction,
                input["envelope"],
                _config(mirror["record"], planned, self.source_store.all_node_ids(self.workspace_id)),
                mirror["runner"].get_state()["mirror"],
            )
        except Exception:
            return scope
        if plan["kind"] != "converted":
            return scope
        forward = direction == "source-to-shared"
        for asset_id in referenced:
            mapped = asset_id in scope.get("assetIds", {}) if forward else asset_id in scope.get("assetIds", {}).values()
            if mapped:
                continue
            source_workspace = self.workspace_id if forward else mirror["record"]["sharedWorkspaceId"]
            target_workspace = mirror["record"]["sharedWorkspaceId"] if forward else self.workspace_id
            sealed = self._seal_asset(source_workspace, mirror["target"].engine.crypto if forward else self.source_engine.crypto, asset_id)
            uploaded = self._upload_asset(target_workspace, sealed)
            scope.setdefault("assetIds", {})
            if forward:
                scope["assetIds"][asset_id] = uploaded["assetId"]
            else:
                scope["assetIds"][uploaded["assetId"]] = asset_id
            scope.setdefault("assetMetadata", {})[uploaded["assetId"]] = {"hash": uploaded["hash"], "size": uploaded["size"]}
            mirror["runner"].checkpoint_scope(scope)
        return scope

    def resume(self) -> None:
        """Resume every active source link whose durable scope exists on this device."""
        for record in self.client.list_shared_spaces(self.workspace_id)["sharedSpaces"]:
            if record["revokedAt"] is not None:
                continue
            try:
                self._open_mirror(record)
            except Exception:
                continue

    def flush(self) -> None:
        """Renew active leases and drain both mirror directions."""
        for mirror in list(self._mirrors.values()):
            if "runner" not in mirror:
                continue
            try:
                mirror["lease"] = self.client.renew_shared_space_leader(mirror["record"]["id"], mirror["leaderId"])["lease"]
                mirror["runner"].flush()
                mirror["lastError"] = None
            except Exception as exc:
                mirror["lastError"] = str(exc)
                self._acquire(mirror)

    def retry_rejected(self, shared_space_id: str) -> None:
        """Requeue rejected inputs for another scoped conversion pass."""
        mirror = self._mirrors.get(shared_space_id)
        if mirror is None or "runner" not in mirror:
            raise ValueError("shared space is not open on this client")
        mirror["runner"].retry_rejected()
        mirror["runner"].flush()

    def status(self, shared_space_id: str) -> dict[str, Any] | None:
        """Return leader, error, and rejected-input state for one link."""
        mirror = self._mirrors.get(shared_space_id)
        if mirror is None or "runner" not in mirror:
            return None
        return {
            "leader": mirror["lease"] is not None,
            "leaderId": (mirror["lease"] or {}).get("leaderId"),
            "expiresAt": (mirror["lease"] or {}).get("expiresAt"),
            "lastError": mirror["lastError"],
            "rejected": mirror["runner"].get_rejected_inputs(),
        }

    def _stop(self, mirror: dict[str, Any]) -> None:
        runner = mirror.get("runner")
        if runner is not None:
            runner.stop()
        if mirror.get("lease") is not None:
            with contextlib.suppress(Exception):
                self.client.release_shared_space_leader(mirror["record"]["id"], mirror["leaderId"])
        self._mirrors.pop(mirror["record"]["id"], None)

    def revoke(self, shared_space_id: str) -> None:
        """Stop the local runner and revoke the shared-space link."""
        mirror = self._mirrors.get(shared_space_id)
        if mirror is not None:
            self._stop(mirror)
        self.client.revoke_shared_space(shared_space_id)

    def close(self) -> None:
        """Release every held leader lease and stop all runners."""
        for mirror in list(self._mirrors.values()):
            if "record" in mirror:
                self._stop(mirror)
        self._mirrors.clear()
