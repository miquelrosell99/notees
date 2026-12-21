"""Pure bidirectional shared-space envelope conversion and durable mirror state."""

from __future__ import annotations

import copy
import re
from dataclasses import dataclass
from typing import Any, Literal, NoReturn, cast

from notees_gtk.core.protocol.content import parse_content_ast
from notees_gtk.core.protocol.models import RelayEnvelope
from notees_gtk.core.protocol.payloads import payload_schema_for, validate_payload
from notees_gtk.core.protocol.query_ast import dump_query_ast, parse_query_ast

__all__ = [
    "SHARED_SPACE_MIRROR_SUPPORTED_OP_TYPES",
    "SharedSpaceMirrorError",
    "create_shared_space_mirror_state",
    "plan_shared_space_mirror",
    "plan_shared_space_to_source",
    "plan_source_to_shared_space",
]

Direction = Literal["source-to-shared", "shared-to-source"]
ReferenceKind = Literal["node", "class", "propertySchema", "collection", "asset"]
PropertyValueType = Literal["scalar", "node", "asset"]
SHARED_SPACE_MIRROR_SUPPORTED_OP_TYPES = (
    "object.create",
    "object.update",
    "object.text.merge",
    "object.delete",
    "object.restore",
    "object.move",
    "class.create",
    "class.update",
    "class.unassign",
    "class.reorder",
    "tag.unassign",
    "class.setExtends",
    "class.property.set",
    "class.property.unset",
    "propertySchema.create",
    "propertySchema.update",
    "propertySchema.delete",
    "property.set",
    "property.unset",
    "property.assign",
    "property.unassign",
    "property.empty",
    "asset.attach",
    "asset.detach",
    "collection.member.add",
    "collection.member.remove",
)
_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
_SEED_REPLICA_ID = "00000000-0000-0000-0000-000000000000"


class SharedSpaceMirrorError(ValueError):
    """A scoped conversion rejected its input without changing mirror state."""

    def __init__(self, code: str, op_id: str, op_type: str, message: str, path: str | None = None) -> None:
        self.code = code
        self.op_id = op_id
        self.op_type = op_type
        self.path = path
        super().__init__(f"{op_type} ({op_id}){'' if path is None else f' at {path}'}: {message}")


def create_shared_space_mirror_state() -> dict[str, Any]:
    """Create an empty JSON-serializable durable mirror mapping."""
    return {"version": 1, "operations": {}, "origins": {}, "references": {"bySource": {}, "byPlaceholder": {}}, "createdNodeIds": []}


@dataclass
class _Context:
    input: RelayEnvelope
    config: dict[str, Any]
    direction: Direction
    forward: bool
    state: dict[str, Any]
    draft: dict[str, Any]
    shared_node_ids: set[str]
    source_node_ids: set[str]
    class_ids: set[str]
    property_schema_ids: set[str]
    collection_ids: set[str]
    source_asset_ids: dict[str, str]
    shared_asset_ids: dict[str, str]


def _fail(ctx: _Context, code: str, message: str, path: str | None = None) -> NoReturn:
    raise SharedSpaceMirrorError(code, ctx.input.id, ctx.input.op_type, message, path)


def _uuid(value: Any) -> bool:
    return isinstance(value, str) and _UUID.fullmatch(value) is not None


def _reference_key(kind: ReferenceKind, source_id: str) -> str:
    return f"{kind}:{source_id}"


def _asset_maps(ctx: _Context) -> None:
    for source_id, shared_id in ctx.source_asset_ids.items():
        if not _uuid(source_id) or not _uuid(shared_id):
            _fail(ctx, "INVALID_STATE", "asset mappings must contain UUIDs", "config.assetIds")
        existing = ctx.shared_asset_ids.get(shared_id)
        if existing is not None and existing != source_id:
            _fail(ctx, "INVALID_STATE", "two source assets map to the same shared asset", "config.assetIds")
        ctx.shared_asset_ids[shared_id] = source_id


def _initially_shared(ctx: _Context, kind: ReferenceKind, node_id: str) -> bool:
    if kind == "node":
        return node_id in ctx.shared_node_ids or node_id in ctx.class_ids or node_id in ctx.collection_ids
    if kind == "class":
        return node_id in ctx.class_ids
    if kind == "propertySchema":
        return node_id in ctx.property_schema_ids
    if kind == "collection":
        return node_id in ctx.collection_ids
    return node_id in ctx.shared_node_ids


def _placeholder_collides(ctx: _Context, placeholder: str) -> bool:
    return (
        placeholder in ctx.shared_node_ids
        or placeholder in ctx.class_ids
        or placeholder in ctx.property_schema_ids
        or placeholder in ctx.collection_ids
        or placeholder in ctx.shared_asset_ids
    )


def _placeholder_for(ctx: _Context, kind: ReferenceKind, source_id: str) -> str:
    key = _reference_key(kind, source_id)
    existing = ctx.draft["references"]["bySource"].get(key)
    if existing is not None:
        return str(existing)
    placeholder = ctx.config["placeholderId"](kind, source_id)
    if not _uuid(placeholder) or placeholder == source_id or _placeholder_collides(ctx, placeholder):
        _fail(ctx, "INVALID_PLACEHOLDER", "placeholder must be a neutral UUID outside the shared id set")
    owner = ctx.draft["references"]["byPlaceholder"].get(placeholder)
    if owner is not None and (owner["kind"] != kind or owner["sourceId"] != source_id):
        _fail(ctx, "PLACEHOLDER_COLLISION", "placeholder already belongs to another source reference")
    ctx.draft["references"]["bySource"][key] = placeholder
    ctx.draft["references"]["byPlaceholder"][placeholder] = {"kind": kind, "sourceId": source_id}
    return cast(str, placeholder)


def _map_reference(ctx: _Context, kind: ReferenceKind, node_id: Any) -> str:
    if not _uuid(node_id):
        _fail(ctx, "OUT_OF_SCOPE", f"{kind} reference must be a UUID, got {node_id}")
    if kind in {"node", "asset"}:
        mapped = ctx.source_asset_ids.get(node_id) if ctx.forward else ctx.shared_asset_ids.get(node_id)
        if mapped is not None:
            return mapped
    if _initially_shared(ctx, kind, node_id):
        return cast(str, node_id)
    if ctx.forward:
        return _placeholder_for(ctx, kind, node_id)
    owner = ctx.draft["references"]["byPlaceholder"].get(node_id)
    if owner is None or owner["kind"] != kind:
        _fail(ctx, "UNKNOWN_SHARED_REFERENCE", "shadow reference is neither shared nor a known placeholder")
    return str(owner["sourceId"])


def _require_subject(ctx: _Context, node_id: Any, include_support: bool = False) -> str:
    if not isinstance(node_id, str):
        _fail(ctx, "OUT_OF_SCOPE", "operation subject is outside the shared space", "payload")
    if node_id in ctx.shared_node_ids or include_support and (node_id in ctx.class_ids or node_id in ctx.collection_ids):
        return node_id
    _fail(ctx, "OUT_OF_SCOPE", "operation subject is outside the shared space", "payload")


def _require_parent(ctx: _Context, node_id: Any, path: str) -> str:
    if not isinstance(node_id, str) or node_id not in ctx.shared_node_ids:
        _fail(ctx, "ROOT_ESCAPE", "parent must be a node inside the shared root", path)
    return node_id


def _require_sibling(ctx: _Context, node_id: Any, path: str) -> str:
    if not isinstance(node_id, str) or node_id not in ctx.shared_node_ids:
        _fail(ctx, "OUT_OF_SCOPE", "sibling anchor must be inside the shared root", path)
    return node_id


def _reject_support_write(ctx: _Context, node_id: str) -> None:
    if not ctx.forward and (node_id in ctx.class_ids or node_id in ctx.collection_ids):
        _fail(ctx, "SUPPORT_DEFINITION_WRITE", "support definitions are source-authoritative")


def _map_reference_array(ctx: _Context, value: Any, kind: ReferenceKind) -> Any:
    return [_map_reference(ctx, kind, node_id) for node_id in value] if isinstance(value, list) else value


def _map_text_element_id(ctx: _Context, value: Any, path: str) -> list[Any]:
    if (
        not isinstance(value, list)
        or len(value) != 3
        or not isinstance(value[0], int)
        or isinstance(value[0], bool)
        or value[0] < 0
        or not isinstance(value[1], str)
        or not isinstance(value[2], int)
        or isinstance(value[2], bool)
        or value[2] < 0
    ):
        _fail(ctx, "INVALID_ENVELOPE", "invalid RGA element id", path)
    lamport, replica_id, index = value
    if replica_id == _SEED_REPLICA_ID:
        return [lamport, replica_id, index]
    converted = ctx.state["operations"].get(replica_id)
    if converted is not None:
        return [lamport, converted["envelope"]["id"], index]
    origin = ctx.state["origins"].get(replica_id)
    if origin is not None:
        return [lamport, origin["inputId"], index]
    _fail(ctx, "OUT_OF_SCOPE", "RGA element anchor is outside the mirrored history", path)


def _map_text_element_ids(ctx: _Context, value: Any, path: str) -> list[Any]:
    if not isinstance(value, list):
        _fail(ctx, "INVALID_ENVELOPE", "expected an RGA element id list", path)
    return [_map_text_element_id(ctx, node_id, f"{path}[{index}]") for index, node_id in enumerate(value)]


def _map_text_atom(ctx: _Context, value: Any, path: str) -> dict[str, Any]:
    if not isinstance(value, dict) or value.get("kind") not in {"text", "token"}:
        _fail(ctx, "INVALID_ENVELOPE", "invalid RGA text atom", path)
    if value["kind"] == "text":
        return dict(value)
    return {**value, "token": _map_content_token(ctx, value["token"])}


def _map_text_splice(ctx: _Context, value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        _fail(ctx, "INVALID_ENVELOPE", "invalid object.update textSplice", "payload.textSplice")
    if not isinstance(value.get("atoms"), list):
        _fail(ctx, "INVALID_ENVELOPE", "textSplice atoms must be a list", "payload.textSplice.atoms")
    return {
        "prefixAnchors": _map_text_element_ids(ctx, value.get("prefixAnchors"), "payload.textSplice.prefixAnchors"),
        "delete": _map_text_element_ids(ctx, value.get("delete"), "payload.textSplice.delete"),
        "after": None if value.get("after") is None else _map_text_element_id(ctx, value["after"], "payload.textSplice.after"),
        "atoms": [_map_text_atom(ctx, atom, f"payload.textSplice.atoms[{index}]") for index, atom in enumerate(value["atoms"])],
        "suffixAnchors": _map_text_element_ids(ctx, value.get("suffixAnchors"), "payload.textSplice.suffixAnchors"),
    }


def _map_object_text_merge(ctx: _Context, payload: dict[str, Any]) -> dict[str, Any]:
    object_id = _require_subject(ctx, payload.get("objectId"), True)
    _reject_support_write(ctx, object_id)
    if not isinstance(payload.get("edits"), list):
        _fail(ctx, "INVALID_ENVELOPE", "edits must be a list", "payload.edits")
    edits = []
    for index, raw in enumerate(payload["edits"]):
        if not isinstance(raw, dict):
            _fail(ctx, "INVALID_ENVELOPE", "edit must be an object", f"payload.edits[{index}]")
        if raw.get("type") == "insert":
            if not isinstance(raw.get("atoms"), list):
                _fail(ctx, "INVALID_ENVELOPE", "insert atoms must be a list", f"payload.edits[{index}].atoms")
            edits.append(
                {
                    "type": "insert",
                    "after": None if raw.get("after") is None else _map_text_element_id(ctx, raw["after"], f"payload.edits[{index}].after"),
                    "atoms": [_map_text_atom(ctx, atom, f"payload.edits[{index}].atoms[{atom_index}]") for atom_index, atom in enumerate(raw["atoms"])],
                }
            )
        elif raw.get("type") == "delete":
            edits.append({"type": "delete", "targets": _map_text_element_ids(ctx, raw.get("targets"), f"payload.edits[{index}].targets")})
        else:
            _fail(ctx, "INVALID_ENVELOPE", "unknown object.text.merge edit type", f"payload.edits[{index}]")
    return {"objectId": object_id, "lamport": payload.get("lamport"), "edits": edits}


def _property_value_type(ctx: _Context, schema_id: str) -> PropertyValueType:
    declared = ctx.config.get("propertyValueTypes", {}).get(schema_id)
    if declared is not None:
        return cast(PropertyValueType, declared)
    if not ctx.forward:
        owner = ctx.draft["references"]["byPlaceholder"].get(schema_id)
        if owner is not None and owner["kind"] == "propertySchema":
            return cast(PropertyValueType, ctx.config.get("propertyValueTypes", {}).get(owner["sourceId"], "scalar"))
    return "scalar"


def _map_property_value(ctx: _Context, value: Any, kind: PropertyValueType, legacy_bare_uuid: bool) -> Any:
    if kind == "scalar":
        return value
    if isinstance(value, str):
        return _map_reference(ctx, kind, value) if legacy_bare_uuid and _uuid(value) else value
    if isinstance(value, list):
        return [_map_property_value(ctx, entry, kind, legacy_bare_uuid) for entry in value]
    if not isinstance(value, dict):
        return value
    output: dict[str, Any] = {}
    for key, entry in value.items():
        if key == "nodeId" and isinstance(entry, str):
            output[key] = _map_reference(ctx, kind, entry)
        else:
            output[key] = _map_property_value(ctx, entry, kind, key in {"start", "end", "startDate", "endDate"})
    return output


def _map_target(ctx: _Context, target: dict[str, Any], family: str) -> dict[str, Any]:
    if target.get("mode") == "self":
        return dict(target)
    if target.get("mode") == "query":
        return {"mode": "query", "root": _map_group(ctx, target["root"])}
    kind: ReferenceKind = "class" if family in {"class", "tags"} else "node"
    return {"mode": "ids", "ids": [_map_reference(ctx, kind, node_id) for node_id in target["ids"]]}


def _map_condition(ctx: _Context, condition: dict[str, Any]) -> dict[str, Any]:
    kind = condition.get("type")
    if kind == "member":
        return {**condition, "target": _map_target(ctx, condition["target"], condition["family"])} if "target" in condition else dict(condition)
    if kind == "property":
        schema_id = _map_reference(ctx, "propertySchema", condition["schemaId"])
        value_kind = _property_value_type(ctx, condition["schemaId"])
        output = {**condition, "schemaId": schema_id}
        for key in ("value", "from", "to"):
            if key in condition:
                output[key] = _map_property_value(ctx, condition[key], value_kind, True)
        return output
    if kind == "nodeField":
        if "value" not in condition or condition.get("op") == "exists":
            return dict(condition)
        reference_kind: ReferenceKind | None = (
            "asset" if condition.get("field") in {"coverAsset", "bannerAsset"} else "node" if condition.get("field") == "aliasedNode" else None
        )
        return dict(condition) if reference_kind is None else {**condition, "value": _map_reference(ctx, reference_kind, condition["value"])}
    return dict(condition)


def _map_group(ctx: _Context, group: dict[str, Any]) -> dict[str, Any]:
    children = []
    for child in group["children"]:
        if child.get("type") == "group":
            children.append(_map_group(ctx, child))
        elif child.get("type") == "not":
            nested = child["child"]
            children.append({**child, "child": _map_group(ctx, nested) if nested.get("type") == "group" else _map_condition(ctx, nested)})
        else:
            children.append(_map_condition(ctx, child))
    return {**group, "children": children}


def _map_query_ast(ctx: _Context, value: Any) -> dict[str, Any]:
    try:
        ast = dump_query_ast(parse_query_ast(value))
    except (TypeError, ValueError) as exc:
        raise SharedSpaceMirrorError("UNSUPPORTED_OP", ctx.input.id, ctx.input.op_type, "only QueryAST v2 can be mirrored safely", "payload.contentAst") from exc
    scope = ast["scope"]
    if scope["type"] == "subtree":
        scope = {**scope, "pageId": _map_reference(ctx, "node", scope["pageId"])}
    elif scope["type"] == "linkedTo":
        scope = {**scope, "nodeId": _map_reference(ctx, "node", scope["nodeId"])}
    output = {**ast, "scope": scope, "root": _map_group(ctx, ast["root"])}
    aggregation = ast.get("aggregation")
    if aggregation is not None:
        dimensions = []
        for dimension in aggregation["dimensions"]:
            if dimension["kind"] == "class":
                dimensions.append({**dimension, "id": _map_reference(ctx, "class", dimension["id"])})
            elif dimension["kind"] == "property":
                dimensions.append({**dimension, "id": _map_reference(ctx, "propertySchema", dimension["id"])})
            else:
                dimensions.append(dimension)
        measures = [
            {**measure, "id": _map_reference(ctx, "propertySchema", measure["id"])} if measure["kind"] == "property" else measure
            for measure in aggregation["measures"]
        ]
        output["aggregation"] = {"dimensions": dimensions, "measures": measures}
    return output


def _map_whiteboard_layout(ctx: _Context, value: Any) -> Any:
    if not isinstance(value, dict) or "cards" not in value:
        return value
    if not isinstance(value["cards"], dict):
        _fail(ctx, "UNSUPPORTED_OP", "whiteboard cards must be an object keyed by node id")
    return {**value, "cards": {_map_reference(ctx, "node", node_id): geometry for node_id, geometry in value["cards"].items()}}


def _map_content_token(ctx: _Context, token: Any) -> Any:
    if not isinstance(token, dict) or not isinstance(token.get("type"), str):
        _fail(ctx, "INVALID_ENVELOPE", "content token must be an object", "payload.contentAst")
    kind = token["type"]
    if kind == "mention":
        return {**token, "targetNodeId": _map_reference(ctx, "node", token.get("targetNodeId"))}
    if kind == "embed_ref":
        return {**token, "nodeId": _map_reference(ctx, "node", token.get("nodeId"))}
    if kind == "class_link":
        return {**token, "classId": _map_reference(ctx, "class", token.get("classId"))}
    if kind == "typed_link":
        output = dict(token)
        if isinstance(token.get("verb"), dict) and isinstance(token["verb"].get("propertySchemaId"), str):
            output["verb"] = {**token["verb"], "propertySchemaId": _map_reference(ctx, "propertySchema", token["verb"]["propertySchemaId"])}
        return output
    if kind == "asset_ref":
        return {**token, "assetId": _map_reference(ctx, "asset", token.get("assetId"))}
    if kind == "query":
        return {**token, "queryAst": _map_query_ast(ctx, token.get("queryAst"))}
    if kind == "whiteboard":
        return {**token, "layout": _map_whiteboard_layout(ctx, token.get("layout"))}
    if kind in {"quote", "heading"}:
        return {**token, "children": [_map_content_token(ctx, child) for child in token["children"]] if isinstance(token.get("children"), list) else token.get("children")}
    if kind in {"text", "math", "hard_break", "code_block", "hr"}:
        return dict(token)
    _fail(ctx, "UNSUPPORTED_OP", f"unsupported content token {kind}", "payload.contentAst")


def _map_content_ast(ctx: _Context, value: Any) -> Any:
    if value is None:
        return value
    try:
        tokens = parse_content_ast(value)
    except (TypeError, ValueError) as exc:
        raise SharedSpaceMirrorError("INVALID_ENVELOPE", ctx.input.id, ctx.input.op_type, "invalid contentAst", "payload.contentAst") from exc
    return [_map_content_token(ctx, token) for token in tokens]


def _map_copied_asset(ctx: _Context, node_id: Any) -> str:
    if not _uuid(node_id):
        _fail(ctx, "ASSET_NOT_COPIED", "asset id must be a UUID")
    mapped = ctx.source_asset_ids.get(node_id) if ctx.forward else ctx.shared_asset_ids.get(node_id)
    if mapped is not None:
        return mapped
    if node_id in ctx.shared_node_ids:
        return cast(str, node_id)
    _fail(ctx, "ASSET_NOT_COPIED", "asset attach/detach requires an injected copied-asset mapping")


def _map_ordinary_subject(ctx: _Context, payload: dict[str, Any]) -> str:
    object_id = _require_subject(ctx, payload.get("objectId"), True)
    _reject_support_write(ctx, object_id)
    return object_id


def _map_asset_attach(ctx: _Context, payload: dict[str, Any]) -> dict[str, Any]:
    object_id = _map_ordinary_subject(ctx, payload)
    input_asset_id = payload.get("assetId")
    asset_id = _map_copied_asset(ctx, input_asset_id)
    copied = input_asset_id in ctx.source_asset_ids if ctx.forward else input_asset_id in ctx.shared_asset_ids
    if not copied:
        return {**payload, "objectId": object_id, "assetId": asset_id}
    metadata = ctx.config.get("assetMetadata", {}).get(asset_id)
    if metadata is None or "hash" not in metadata or "size" not in metadata:
        _fail(ctx, "INVALID_STATE", "copied asset attach requires destination hash and size metadata", f"config.assetMetadata.{asset_id}")
    return {**payload, "objectId": object_id, "assetId": asset_id, "hash": metadata["hash"], "size": metadata["size"]}


def _map_object_create(ctx: _Context, payload: dict[str, Any]) -> dict[str, Any]:
    object_id = payload["objectId"]
    is_root = object_id == ctx.config["rootNodeId"]
    is_support = object_id in ctx.class_ids or object_id in ctx.collection_ids
    known = object_id in ctx.shared_node_ids or is_support
    if not ctx.forward and not known and object_id in ctx.source_node_ids:
        _fail(ctx, "OP_ID_COLLISION", "reverse create would capture an existing private source node", "payload.objectId")
    _reject_support_write(ctx, object_id)
    if not known and not is_root:
        _require_parent(ctx, payload.get("parentId"), "payload.parentId")
    output = dict(payload)
    if "classIds" in payload:
        output["classIds"] = _map_reference_array(ctx, payload["classIds"], "class")
    if "tagIds" in payload:
        output["tagIds"] = _map_reference_array(ctx, payload["tagIds"], "class")
    if "contentAst" in payload:
        output["contentAst"] = _map_content_ast(ctx, payload["contentAst"])
    if is_root:
        output.pop("parentId", None)
        output.pop("afterId", None)
        output.pop("beforeId", None)
    else:
        if payload.get("parentId") is not None:
            output["parentId"] = _require_parent(ctx, payload["parentId"], "payload.parentId")
        elif "parentId" in payload and not is_support:
            _fail(ctx, "ROOT_ESCAPE", "only the detached root may be parentless", "payload.parentId")
        if "afterId" in payload:
            output["afterId"] = _require_sibling(ctx, payload["afterId"], "payload.afterId")
        if "beforeId" in payload:
            output["beforeId"] = _require_sibling(ctx, payload["beforeId"], "payload.beforeId")
    if not known:
        ctx.shared_node_ids.add(object_id)
        if object_id not in ctx.draft["createdNodeIds"]:
            ctx.draft["createdNodeIds"].append(object_id)
    return output


def _map_object_update(ctx: _Context, payload: dict[str, Any]) -> dict[str, Any]:
    object_id = _require_subject(ctx, payload.get("objectId"), True)
    _reject_support_write(ctx, object_id)
    if "contentDeltaB64" in payload:
        _fail(ctx, "UNSUPPORTED_OP", "opaque contentDeltaB64 cannot be reference-remapped", "payload.contentDeltaB64")
    output = dict(payload)
    if "contentAst" in payload:
        output["contentAst"] = _map_content_ast(ctx, payload["contentAst"])
    if "textSplice" in payload:
        output["textSplice"] = _map_text_splice(ctx, payload["textSplice"])
    if payload.get("coverAssetId") is not None:
        output["coverAssetId"] = _map_reference(ctx, "asset", payload["coverAssetId"])
    if payload.get("bannerAssetId") is not None:
        output["bannerAssetId"] = _map_reference(ctx, "asset", payload["bannerAssetId"])
    if payload.get("aliasedNodeId") is not None:
        output["aliasedNodeId"] = _map_reference(ctx, "node", payload["aliasedNodeId"])
    return output


def _map_object_move(ctx: _Context, payload: dict[str, Any]) -> dict[str, Any]:
    object_id = _map_ordinary_subject(ctx, payload)
    if object_id == ctx.config["rootNodeId"]:
        _fail(ctx, "ROOT_ESCAPE", "the shared root cannot be moved", "payload.objectId")
    output = {**payload, "objectId": object_id, "parentId": _require_parent(ctx, payload.get("parentId"), "payload.parentId")}
    if "afterId" in payload:
        output["afterId"] = _require_sibling(ctx, payload["afterId"], "payload.afterId")
    if "beforeId" in payload:
        output["beforeId"] = _require_sibling(ctx, payload["beforeId"], "payload.beforeId")
    return output


def _map_support_class(ctx: _Context, payload: dict[str, Any]) -> str:
    class_id = payload.get("classId")
    if class_id not in ctx.class_ids:
        _fail(ctx, "OUT_OF_SCOPE", "class is not an explicit support id", "payload.classId")
    return str(class_id)


def _map_support_schema(ctx: _Context, payload: dict[str, Any]) -> str:
    schema_id = payload.get("propertySchemaId")
    if schema_id not in ctx.property_schema_ids:
        _fail(ctx, "OUT_OF_SCOPE", "schema is not an explicit support id", "payload.propertySchemaId")
    return str(schema_id)


def _map_payload(ctx: _Context) -> dict[str, Any]:
    payload = ctx.input.payload
    kind = ctx.input.op_type

    def reverse_support_write() -> None:
        if not ctx.forward:
            _fail(ctx, "SUPPORT_DEFINITION_WRITE", "support definitions are source-authoritative")

    if kind == "object.create":
        return _map_object_create(ctx, payload)
    if kind == "object.update":
        return _map_object_update(ctx, payload)
    if kind == "object.text.merge":
        return _map_object_text_merge(ctx, payload)
    if kind in {"object.delete", "object.restore"}:
        if not ctx.forward:
            _fail(ctx, "SOURCE_AUTHORITATIVE_DELETE", "deletion and restore are source-authoritative")
        return {**payload, "objectId": _require_subject(ctx, payload.get("objectId"), True)}
    if kind == "object.move":
        return _map_object_move(ctx, payload)
    if kind in {"class.create", "class.update"}:
        reverse_support_write()
        output = {**payload, "classId": _map_support_class(ctx, payload)}
        if "contentAst" in payload:
            output["contentAst"] = _map_content_ast(ctx, payload["contentAst"])
        return output
    if kind == "class.unassign":
        return {**payload, "objectId": _map_ordinary_subject(ctx, payload), "classId": _map_reference(ctx, "class", payload.get("classId"))}
    if kind == "class.reorder":
        return {**payload, "objectId": _map_ordinary_subject(ctx, payload), "classIds": _map_reference_array(ctx, payload.get("classIds"), "class")}
    if kind == "tag.unassign":
        return {**payload, "objectId": _map_ordinary_subject(ctx, payload), "tagId": _map_reference(ctx, "class", payload.get("tagId"))}
    if kind == "class.setExtends":
        reverse_support_write()
        parents = payload.get("parentClassIds")
        if isinstance(parents, list) and any(node_id not in ctx.class_ids for node_id in parents):
            _fail(ctx, "OUT_OF_SCOPE", "extends parents must be included as support class definitions", "payload.parentClassIds")
        return {**payload, "classId": _map_support_class(ctx, payload), "parentClassIds": list(parents) if isinstance(parents, list) else parents}
    if kind in {"class.property.set", "class.property.unset"}:
        reverse_support_write()
        return {**payload, "classId": _map_support_class(ctx, payload), "propertySchemaId": _map_reference(ctx, "propertySchema", payload.get("propertySchemaId"))}
    if kind in {"propertySchema.create", "propertySchema.update"}:
        reverse_support_write()
        schema_id = _map_support_schema(ctx, payload)
        declared_kind: PropertyValueType | None = "asset" if payload.get("type") == "asset" else "node" if payload.get("type") in {"object", "datetime"} else None
        value_kind = declared_kind or _property_value_type(ctx, schema_id)
        output = dict(payload)
        for key in ("scopeClassIds", "targetClassFilter"):
            if payload.get(key) is not None:
                output[key] = _map_reference_array(ctx, payload[key], "class")
        if payload.get("defaultValue") is not None:
            output["defaultValue"] = _map_property_value(ctx, payload["defaultValue"], value_kind, True)
        return output
    if kind == "propertySchema.delete":
        reverse_support_write()
        return {**payload, "propertySchemaId": _map_support_schema(ctx, payload)}
    if kind == "property.set":
        schema_id = _map_reference(ctx, "propertySchema", payload.get("propertySchemaId"))
        value_kind = _property_value_type(ctx, payload["propertySchemaId"])
        output = {**payload, "objectId": _map_ordinary_subject(ctx, payload), "propertySchemaId": schema_id, "value": _map_property_value(ctx, payload.get("value"), value_kind, True)}
        if "metadata" in payload:
            output["metadata"] = _map_property_value(ctx, payload["metadata"], "node", False)
        return output
    if kind in {"property.unset", "property.assign", "property.unassign", "property.empty"}:
        return {**payload, "objectId": _map_ordinary_subject(ctx, payload), "propertySchemaId": _map_reference(ctx, "propertySchema", payload.get("propertySchemaId"))}
    if kind == "asset.attach":
        return _map_asset_attach(ctx, payload)
    if kind == "asset.detach":
        return {**payload, "objectId": _map_ordinary_subject(ctx, payload), "assetId": _map_copied_asset(ctx, payload.get("assetId"))}
    if kind in {"collection.member.add", "collection.member.remove"}:
        collection_id = payload.get("collectionId")
        if collection_id not in ctx.collection_ids:
            _fail(ctx, "OUT_OF_SCOPE", "collection is not an explicit support id", "payload.collectionId")
        return {**payload, "collectionId": collection_id, "objectId": _map_reference(ctx, "node", payload.get("objectId"))}
    if kind == "trash.empty":
        _fail(ctx, "TRASH_EMPTY_UNSUPPORTED", "bulk trash emptying cannot be scoped safely")
    _fail(ctx, "UNSUPPORTED_OP", "operation type is not supported by shared-space mirroring")


def _opposite(direction: Direction) -> Direction:
    return "shared-to-source" if direction == "source-to-shared" else "source-to-shared"


def plan_shared_space_mirror(
    direction: Direction,
    input_envelope: RelayEnvelope | dict[str, Any],
    config: dict[str, Any],
    state: dict[str, Any],
) -> dict[str, Any]:
    """Plan one conversion atomically, or return a duplicate/suppressed plan."""
    input_model = input_envelope if isinstance(input_envelope, RelayEnvelope) else RelayEnvelope.model_validate(input_envelope)
    if state.get("version") != 1:
        raise SharedSpaceMirrorError("INVALID_STATE", input_model.id, input_model.op_type, "unsupported mirror state version")
    forward = direction == "source-to-shared"
    expected_workspace = config["sourceWorkspaceId"] if forward else config["sharedWorkspaceId"]
    if input_model.workspace_id != expected_workspace or "$e" in input_model.payload:
        raise SharedSpaceMirrorError("INVALID_ENVELOPE", input_model.id, input_model.op_type, "input workspace or encryption state is invalid")
    origin = state["origins"].get(input_model.id)
    if origin is not None:
        if origin["direction"] != _opposite(direction):
            raise SharedSpaceMirrorError("OP_ID_COLLISION", input_model.id, input_model.op_type, "origin direction is inconsistent")
        return {"kind": "suppressed", "direction": direction, "inputId": input_model.id, "originalInputId": origin["inputId"], "state": state}
    previous = state["operations"].get(input_model.id)
    if previous is not None:
        if previous["direction"] != direction:
            raise SharedSpaceMirrorError("OP_ID_COLLISION", input_model.id, input_model.op_type, "input id was converted in the other direction")
        return {"kind": "duplicate", "direction": direction, "envelope": previous["envelope"], "state": state}
    if payload_schema_for(input_model.op_type) is None:
        raise SharedSpaceMirrorError("UNSUPPORTED_OP", input_model.id, input_model.op_type, "unknown operation type")
    try:
        validate_payload(input_model.op_type, input_model.payload)
    except ValueError as exc:
        raise SharedSpaceMirrorError("INVALID_ENVELOPE", input_model.id, input_model.op_type, "invalid operation payload") from exc
    source_node_ids = config["sourceNodeIds"]() if callable(config["sourceNodeIds"]) else config["sourceNodeIds"]
    ctx = _Context(
        input=input_model,
        config=config,
        direction=direction,
        forward=forward,
        state=state,
        draft=copy.deepcopy(state),
        shared_node_ids={*config["sharedNodeIds"], config["rootNodeId"], *state["createdNodeIds"]},
        source_node_ids=set(source_node_ids),
        class_ids=set(config["supportIds"]["classIds"]),
        property_schema_ids=set(config["supportIds"]["propertySchemaIds"]),
        collection_ids=set(config["supportIds"]["collectionIds"]),
        source_asset_ids=dict(config.get("assetIds", {})),
        shared_asset_ids={},
    )
    _asset_maps(ctx)
    payload = _map_payload(ctx)
    affected = [_map_reference(ctx, "node", node_id) for node_id in input_model.affected_node_ids]
    output_id = config["allocateEnvelopeId"](input_model, direction)
    if not _uuid(output_id) or output_id == input_model.id:
        _fail(ctx, "INVALID_ALLOCATED_ID", "allocator must return a fresh UUID")
    if output_id in state["operations"] or output_id in state["origins"]:
        _fail(ctx, "OP_ID_COLLISION", "allocated envelope id already has a mirror mapping")
    output = RelayEnvelope.model_validate(
        {
            "id": output_id,
            "protocolVersion": input_model.protocol_version,
            "workspaceId": config["sharedWorkspaceId"] if forward else config["sourceWorkspaceId"],
            "keyEpoch": 0,
            "actorId": input_model.actor_id,
            "deviceId": input_model.device_id,
            "client": input_model.client,
            "hlc": input_model.hlc.model_dump(),
            "affectedNodeIds": affected,
            "opType": input_model.op_type,
            "timestamp": input_model.timestamp,
            "payload": payload,
        }
    )
    output_data = output.model_dump(mode="json", by_alias=True)
    ctx.draft["operations"][input_model.id] = {"direction": direction, "envelope": output_data}
    ctx.draft["origins"][output.id] = {"direction": direction, "inputId": input_model.id}
    return {"kind": "converted", "direction": direction, "envelope": output, "state": ctx.draft}


def plan_source_to_shared_space(input_envelope: RelayEnvelope, config: dict[str, Any], state: dict[str, Any]) -> dict[str, Any]:
    """Convert a source operation into the independently keyed target log."""
    return plan_shared_space_mirror("source-to-shared", input_envelope, config, state)


def plan_shared_space_to_source(input_envelope: RelayEnvelope, config: dict[str, Any], state: dict[str, Any]) -> dict[str, Any]:
    """Convert an eligible target edit back into the source log."""
    return plan_shared_space_mirror("shared-to-source", input_envelope, config, state)
