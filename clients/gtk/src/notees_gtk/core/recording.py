"""Durable voice takes and their ordinary asset/operation-log projection."""

from __future__ import annotations

import json
import os
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from notees_gtk.core.api import AssetUploadResult, NoteesClient
from notees_gtk.core.assets import AssetCrypto
from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.features import system_class_uuid
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.protocol.models import new_envelope
from notees_gtk.data.store import LocalStore

__all__ = [
    "PendingRecording",
    "RecordingLibrary",
    "bookmark_text",
    "drain_recordings",
    "format_bookmark_time",
    "save_recording",
]


@dataclass(frozen=True)
class PendingRecording:
    id: str
    workspace_id: str
    node_id: str
    filename: str
    mime_type: str
    bookmarks: tuple[dict[str, Any], ...]
    created_at: str
    last_error: str | None = None


def format_bookmark_time(total_seconds: int) -> str:
    """Format a recording marker as minutes and zero-padded seconds."""
    if total_seconds < 0:
        raise ValueError("bookmark seconds must be nonnegative")
    return f"{total_seconds // 60}:{total_seconds % 60:02d}"


def bookmark_text(seconds: int, label: str | None = None) -> str:
    """Serialize the editable marker convention consumed by audio players."""
    suffix = f" {label.strip()}" if label is not None and label.strip() else ""
    return f"⚑ {format_bookmark_time(seconds)}{suffix}"


class RecordingLibrary:
    """Keep audio and take metadata on device until the CAS upload succeeds."""

    def __init__(self, directory: Path) -> None:
        self._directory = directory
        self._directory.mkdir(parents=True, exist_ok=True)

    @property
    def directory(self) -> Path:
        return self._directory

    def save(
        self,
        *,
        workspace_id: str,
        node_id: str,
        filename: str,
        mime_type: str,
        data: bytes,
        bookmarks: list[dict[str, Any]],
    ) -> PendingRecording:
        if not data:
            raise ValueError("an empty recording cannot be saved")
        recording_id = new_uuid7()
        created_at = datetime.now(UTC).isoformat().replace("+00:00", "Z")
        record = PendingRecording(
            id=recording_id,
            workspace_id=workspace_id,
            node_id=node_id,
            filename=filename,
            mime_type=mime_type,
            bookmarks=tuple(bookmarks),
            created_at=created_at,
        )
        self._write(record, data)
        return record

    def pending(self) -> list[PendingRecording]:
        records = [self._read(path) for path in self._directory.glob("*.json")]
        return sorted(records, key=lambda record: (record.created_at, record.id))

    def data(self, recording_id: str) -> bytes:
        return self._audio_path(recording_id).read_bytes()

    def mark_error(self, recording_id: str, error: str) -> None:
        path = self._metadata_path(recording_id)
        record = self._read(path)
        self._write(replace(record, last_error=error), self._audio_path(recording_id).read_bytes())

    def remove(self, recording_id: str) -> None:
        self._metadata_path(recording_id).unlink(missing_ok=True)
        self._audio_path(recording_id).unlink(missing_ok=True)

    def _read(self, path: Path) -> PendingRecording:
        raw = json.loads(path.read_text(encoding="utf-8"))
        record = PendingRecording(
            id=str(raw["id"]),
            workspace_id=str(raw["workspaceId"]),
            node_id=str(raw["nodeId"]),
            filename=str(raw["filename"]),
            mime_type=str(raw["mimeType"]),
            bookmarks=tuple(raw["bookmarks"]),
            created_at=str(raw["createdAt"]),
            last_error=raw.get("lastError"),
        )
        if record.id != path.stem or not self._audio_path(record.id).is_file():
            raise ValueError(f"invalid pending recording: {path.name}")
        return record

    def _write(self, record: PendingRecording, data: bytes) -> None:
        audio_tmp = self._directory / f".{record.id}.audio.tmp"
        metadata_tmp = self._directory / f".{record.id}.json.tmp"
        audio_tmp.write_bytes(data)
        metadata_tmp.write_text(
            json.dumps(
                {
                    "id": record.id,
                    "workspaceId": record.workspace_id,
                    "nodeId": record.node_id,
                    "filename": record.filename,
                    "mimeType": record.mime_type,
                    "bookmarks": list(record.bookmarks),
                    "createdAt": record.created_at,
                    **({"lastError": record.last_error} if record.last_error is not None else {}),
                },
                ensure_ascii=False,
                separators=(",", ":"),
            ),
            encoding="utf-8",
        )
        os.replace(audio_tmp, self._audio_path(record.id))
        os.replace(metadata_tmp, self._metadata_path(record.id))

    def _audio_path(self, recording_id: str) -> Path:
        return self._directory / f"{recording_id}.audio"

    def _metadata_path(self, recording_id: str) -> Path:
        return self._directory / f"{recording_id}.json"


def save_recording(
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
    bookmarks: list[dict[str, Any]],
    clock: Clock,
) -> dict[str, Any]:
    """Upload one take and author its asset node, embedded block, and markers."""
    from notees_gtk.core.protocol.crypto import b64u_encode

    sealed = crypto.seal_asset(data)
    result: AssetUploadResult = client.post_asset(
        sealed.sealed.blob,
        filename=filename,
        mime_type=mime_type,
        iv=b64u_encode(sealed.sealed.iv),
        key_epoch=sealed.key_epoch,
        workspace_id=workspace_id,
    )
    asset_node_id = new_uuid7()
    block_id = new_uuid7()
    operations: list[tuple[str, dict[str, Any], tuple[str, ...]]] = [
        (
            "object.create",
            {
                "objectId": asset_node_id,
                "parentId": None,
                "isEmbedded": False,
                "contentAst": [{"type": "text", "text": result.original_name}],
                "classIds": [system_class_uuid("asset")],
            },
            (asset_node_id,),
        ),
        (
            "asset.attach",
            {
                "objectId": asset_node_id,
                "assetId": result.asset_id,
                "hash": result.hash,
                "mimeType": result.mime_type,
                "size": result.size,
                "originalName": result.original_name,
            },
            (asset_node_id, result.asset_id),
        ),
        (
            "object.create",
            {
                "objectId": block_id,
                "parentId": node_id,
                "isEmbedded": True,
                "contentAst": [{"type": "asset_ref", "assetId": asset_node_id}],
            },
            (block_id, node_id),
        ),
    ]
    for bookmark in bookmarks:
        marker_id = new_uuid7()
        operations.append(
            (
                "object.create",
                {
                    "objectId": marker_id,
                    "parentId": asset_node_id,
                    "isEmbedded": True,
                    "contentAst": [
                        {
                            "type": "text",
                            "text": bookmark_text(int(bookmark["seconds"]), bookmark.get("label")),
                        }
                    ],
                },
                (marker_id, asset_node_id),
            )
        )
    for op_type, payload, affected in operations:
        envelope = new_envelope(
            workspace_id=workspace_id,
            actor_id=actor_id,
            device_id=device_id,
            op_type=op_type,
            payload=payload,
            clock=clock,
            affected_node_ids=affected,
        )
        store.enqueue(envelope)
        store.apply_remote(envelope)
    return {"assetNodeId": asset_node_id, "blockId": block_id, "upload": result}


def drain_recordings(
    library: RecordingLibrary,
    save: Callable[[PendingRecording, bytes], object],
    *,
    workspace_id: str | None = None,
) -> list[tuple[str, str]]:
    """Upload pending takes in capture order; failures remain durable."""
    failures: list[tuple[str, str]] = []
    for record in library.pending():
        if workspace_id is not None and record.workspace_id != workspace_id:
            continue
        try:
            save(record, library.data(record.id))
        except Exception as exc:
            message = str(exc)
            library.mark_error(record.id, message)
            failures.append((record.id, message))
            continue
        library.remove(record.id)
    return failures
