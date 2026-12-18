"""Headless tests for the GTK CAS asset UI boundary (core/assets.py + LocalStore.asset_info)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

import httpx
import pytest

from notees_gtk.core.api import NoteesClient
from notees_gtk.core.assets import (
    AssetByteCache,
    download_asset_bytes,
    format_bytes,
    upload_and_attach_asset,
)
from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.crypto import WorkspaceKeyCrypto, generate_workspace_key
from notees_gtk.core.protocol.models import new_envelope
from notees_gtk.core.sync.engine import SyncEngine
from notees_gtk.data.store import LocalStore

WS = "ws-assets"
ACTOR = "actor-assets"


def _uid(label: str) -> str:
    return str(uuid5(NAMESPACE_URL, f"notees-gtk/test/assets/{label}"))


@pytest.mark.parametrize(
    ("size", "expected"),
    [
        (-1, ""),
        (0, "0 B"),
        (412, "412 B"),
        (1946, "1.9 KB"),
        (3_253_248, "3.1 MB"),
        (104857600, "100 MB"),
    ],
)
def test_format_bytes(size: int, expected: str) -> None:
    assert format_bytes(size) == expected


def _make_cas_client(workspace_key: bytes) -> tuple[NoteesClient, dict[str, tuple[bytes, str | None, int]]]:
    """A minimal CAS server: stores raw blobs + their external iv/epoch metadata."""
    blobs: dict[str, tuple[bytes, str | None, int]] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path == "/api/assets":
            assert b'name="encrypted"' in request.content
            assert b'name="iv"' in request.content
            asset_id = _uid(f"asset-{len(blobs)}")
            body = request.content
            boundary = request.headers["content-type"].split("boundary=", 1)[1].strip('"').encode()
            parts = body.split(b"--" + boundary)
            file_part = next(part for part in parts if b'name="file"' in part)
            sealed_blob = file_part.split(b"\r\n\r\n", 1)[1].removesuffix(b"\r\n")
            iv = next(
                part.split(b"\r\n\r\n", 1)[1].removesuffix(b"\r\n").decode()
                for part in parts
                if b'name="iv"' in part
            )
            epoch = int(
                next(
                    part.split(b"\r\n\r\n", 1)[1].removesuffix(b"\r\n").decode()
                    for part in parts
                    if b'name="keyEpoch"' in part
                )
            )
            blobs[asset_id] = (sealed_blob, iv, epoch)
            plain_size = 8
            return httpx.Response(
                201,
                json={
                    "assetId": asset_id,
                    "hash": hashlib.sha256(b"plaintext").hexdigest(),
                    "mimeType": "image/png",
                    "size": plain_size,
                    "originalName": "cover.png",
                    "refs": 0,
                    "iv": iv,
                },
            )
        if request.method == "GET" and request.url.path.startswith("/api/assets/"):
            asset_id = request.url.path.rsplit("/", 1)[1]
            blob, iv, epoch = blobs[asset_id]
            headers = {"x-notees-asset-key-epoch": str(epoch)}
            if iv is not None:
                headers["x-notees-asset-iv"] = iv
            return httpx.Response(200, content=blob, headers=headers)
        raise AssertionError(f"unexpected request: {request.method} {request.url}")

    return NoteesClient("http://relay.fake", transport=httpx.MockTransport(handler)), blobs


def test_upload_attach_and_epoch_aware_download_round_trip(tmp_path: Path) -> None:
    key0 = generate_workspace_key()
    crypto = WorkspaceKeyCrypto(key0, active_epoch=2)
    client, blobs = _make_cas_client(key0)
    store = LocalStore(tmp_path / "assets.db")
    page_id = _uid("page")
    clock = Clock(device_id="device-assets")
    try:
        create = new_envelope(
            workspace_id=WS,
            actor_id=ACTOR,
            device_id="device-assets",
            op_type="object.create",
            payload={"objectId": page_id, "parentId": None, "contentAst": [{"type": "text", "text": "Title"}]},
            clock=clock,
        )
        store.enqueue(create)
        store.apply_remote(create)
        engine = SyncEngine(
            client,
            store,
            actor_id=ACTOR,
            workspace_id=WS,
            clock=clock,
            crypto=crypto,
        )
        plaintext = b"PNG-bytes"
        result = upload_and_attach_asset(
            client,
            store,
            engine.crypto,
            workspace_id=WS,
            actor_id=ACTOR,
            device_id="device-assets",
            node_id=page_id,
            filename="cover.png",
            data=plaintext,
            mime_type="image/png",
            clock=clock,
        )
        # Local-first: the node_asset row and the asset_ref token exist before any server echo.
        local_info = store.asset_info(result.asset_id)
        assert local_info is not None and local_info.original_name == "cover.png"
        row = store.node(WS, page_id)
        assert row is not None and json.loads(row.content)[-1] == {"type": "asset_ref", "assetId": result.asset_id}
        assert store.pending_outbox_count(WS) == 3

        # Another device (holding the same epoch-2 key) downloads and opens the sealed bytes.
        cache = AssetByteCache()
        opened = download_asset_bytes(
            client, WorkspaceKeyCrypto(key0, active_epoch=2), workspace_id=WS, asset_id=result.asset_id, cache=cache
        )
        assert opened == plaintext
        assert cache.get(result.asset_id) == plaintext
        # Tampering or a wrong key fails loud (never a corrupted render).
        blob, iv, epoch = blobs[result.asset_id]
        with pytest.raises(ValueError, match="asset decryption failed"):
            download_asset_bytes(
                client, WorkspaceKeyCrypto(generate_workspace_key(), active_epoch=2), workspace_id=WS, asset_id=result.asset_id
            )
        blobs[result.asset_id] = (bytes([blob[0] ^ 1]) + blob[1:], iv, epoch)
        with pytest.raises(ValueError, match="asset decryption failed"):
            download_asset_bytes(client, crypto, workspace_id=WS, asset_id=result.asset_id)
    finally:
        store.close()
