"""Regression pins for authored shared-space bootstrap projection."""

from __future__ import annotations

from pathlib import Path

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.protocol.models import new_envelope
from notees_gtk.core.shared_space_runtime import authored_projection
from notees_gtk.data.store import LocalStore
from notees_gtk.ui.editor_ops import update_envelope
from notees_gtk.ui.navigation_ops import object_create_envelope


def test_document_chrome_rich_content_gets_lossless_bootstrap_update(tmp_path: Path) -> None:
    store = LocalStore(tmp_path / "projection.db")
    workspace = "ws"
    clock = Clock("device")
    root = object_create_envelope(workspace_id=workspace, actor_id="actor", device_id="device", title="Rich page", clock=clock)
    store.apply_remote(root)
    root_id = str(root.payload["objectId"])
    asset_id = new_uuid7()
    content = [{"type": "text", "text": "Rich page"}, {"type": "asset_ref", "assetId": asset_id}]
    store.apply_remote(
        update_envelope(
            workspace_id=workspace,
            actor_id="actor",
            device_id="device",
            node_id=root_id,
            content_ast=content,
            clock=clock,
        )
    )
    store.apply_remote(
        new_envelope(
            workspace_id=workspace,
            actor_id="actor",
            device_id="device",
            op_type="asset.attach",
            payload={
                "objectId": root_id,
                "assetId": asset_id,
                "hash": "a" * 64,
                "size": 12,
                "mimeType": "text/plain",
                "originalName": "note.txt",
            },
            clock=clock,
            affected_node_ids=(root_id, asset_id),
        )
    )
    projection = authored_projection(store, workspace, root_id)
    updates = [operation for operation in projection["nodes"][0]["operations"] if operation["opType"] == "object.update"]
    assert any(operation["payload"].get("contentAst") == content for operation in updates)
    assert projection["assets"][asset_id]["originalName"] == "note.txt"


def test_schema_projection_reads_migrated_column_order(tmp_path: Path) -> None:
    store = LocalStore(tmp_path / "migrated.db")
    store._conn.execute("DROP TABLE property_schema")
    store._conn.execute(
        "CREATE TABLE property_schema ("
        "id TEXT PRIMARY KEY, workspace_id TEXT, name TEXT, type TEXT, multi INTEGER, icon TEXT, scope_class_ids TEXT,"
        "validation_rules TEXT, options TEXT, date_precision TEXT, date_qualified INTEGER, number_pad INTEGER,"
        "number_decimals INTEGER, number_rounding TEXT, display TEXT, hide_when_empty INTEGER, default_value TEXT,"
        "active INTEGER, created_at TEXT, updated_at TEXT)"
    )
    store._conn.execute(
        "INSERT INTO property_schema (id, workspace_id, name, type, multi, options, display, default_value, active) "
        "VALUES ('schema', 'ws', 'Review', 'text', 0, '[]', 'bullet', '\"fallback\"', 1)"
    )
    row = store.shared_space_schema_payloads("ws")[0]
    assert row["display"] == "bullet"
    assert row["defaultValue"] == "fallback"
    assert "targetClassFilter" not in row
