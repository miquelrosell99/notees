"""Headless CAS asset upload/download orchestration for the GTK UI.

Ports the web client's asset boundary (``apps/web/src/ui/AssetView.tsx`` +
``client-server.ts``): uploads seal bytes under the active workspace key
epoch before ``POST /api/assets``, then author ``asset.attach`` (and an
``asset_ref`` content token on non-class targets) through the local outbox
so the derived ``node_asset`` row is immediately readable. Downloads open
sealed bytes under their DECLARED key epoch (never substituting the active
key) and cache plaintext per session in memory only. No GTK imports.
"""

from __future__ import annotations

import threading
from collections.abc import Callable
from typing import Protocol

from notees_gtk.core.api import AssetUploadResult, NoteesClient
from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.content import parse_content_ast
from notees_gtk.core.protocol.crypto import EpochSealedAsset, b64u_decode, b64u_encode
from notees_gtk.core.protocol.models import new_envelope
from notees_gtk.data.store import LocalStore

__all__ = [
    "AssetByteCache",
    "AssetCrypto",
    "download_asset_bytes",
    "format_bytes",
    "upload_and_attach_asset",
]


class AssetCrypto(Protocol):
    """The epoch-aware asset seal/open surface (``KeyringCrypto`` / ``WorkspaceKeyCrypto``)."""

    def seal_asset(self, data: bytes) -> EpochSealedAsset: ...
    def open_asset(self, iv: bytes, blob: bytes, key_epoch: int | None = None) -> bytes: ...


def format_bytes(size: int) -> str:
    """Human byte sizes for the asset chip: 412 B / 1.9 KB / 3.1 MB (AssetView.tsx)."""
    if size < 0:
        return ""
    if size < 1024:
        return f"{size} B"
    value = float(size)
    for unit in ("KB", "MB", "GB", "TB"):
        value /= 1024
        if value < 1024 or unit == "TB":
            return f"{round(value) if value >= 100 else f'{value:.1f}'} {unit}"
    return f"{round(value)} TB"


class AssetByteCache:
    """In-memory per-session plaintext cache (mirrors the web card-thumb cache)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._data: dict[str, bytes] = {}

    def get(self, asset_id: str) -> bytes | None:
        with self._lock:
            return self._data.get(asset_id)

    def put(self, asset_id: str, data: bytes) -> None:
        with self._lock:
            self._data[asset_id] = data


def download_asset_bytes(
    client: NoteesClient,
    crypto: AssetCrypto,
    *,
    workspace_id: str,
    asset_id: str,
    cache: AssetByteCache | None = None,
) -> bytes:
    """Download and open CAS asset bytes under their declared key epoch.

    Plaintext (legacy ``iv is None``) downloads pass through; a GCM failure
    or an unknown epoch raises ``ValueError`` so the UI keeps its honest
    filename-chip fallback rather than rendering corrupted bytes.
    """
    if cache is not None:
        cached = cache.get(asset_id)
        if cached is not None:
            return cached
    download = client.download_asset(asset_id, workspace_id=workspace_id)
    if download.iv is None:
        plain = download.data
    else:
        plain = crypto.open_asset(b64u_decode(download.iv), download.data, download.key_epoch)
    if cache is not None:
        cache.put(asset_id, plain)
    return plain


def upload_and_attach_asset(
    client: NoteesClient,
    store: LocalStore,
    crypto: AssetCrypto,
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    node_id: str,
    filename: str,
    data: bytes,
    mime_type: str,
    clock: Clock,
    push: Callable[[], object] | None = None,
) -> AssetUploadResult:
    """Seal + upload + attach + insert an ``asset_ref`` token on ``node_id``.

    The two envelopes (``asset.attach`` and, on non-class nodes, the
    ``object.update`` appending the ``asset_ref`` token) are enqueued and
    applied optimistically before the optional push runs, so the page view
    re-renders with the local ``node_asset`` metadata immediately.
    """
    sealed = crypto.seal_asset(data)
    result = client.post_asset(
        sealed.sealed.blob,
        filename=filename,
        mime_type=mime_type,
        iv=b64u_encode(sealed.sealed.iv),
        key_epoch=sealed.key_epoch,
        workspace_id=workspace_id,
    )
    attach = new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="asset.attach",
        payload={
            "objectId": node_id,
            "assetId": result.asset_id,
            "hash": result.hash,
            "mimeType": result.mime_type,
            "size": result.size,
            "originalName": result.original_name,
        },
        clock=clock,
        affected_node_ids=(node_id, result.asset_id),
    )
    store.enqueue(attach)
    store.apply_remote(attach)

    target = store.node(workspace_id, node_id)
    if target is not None and not target.is_class:
        tokens = parse_content_ast(target.content)
        next_ast = [*tokens, {"type": "asset_ref", "assetId": result.asset_id}]
        update = new_envelope(
            workspace_id=workspace_id,
            actor_id=actor_id,
            device_id=device_id,
            op_type="object.update",
            payload={"objectId": node_id, "contentAst": next_ast},
            clock=clock,
            affected_node_ids=(node_id,),
        )
        store.enqueue(update)
        store.apply_remote(update)
    if push is not None:
        push()
    return result
