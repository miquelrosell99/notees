"""Voice takes stay durable offline and project into ordinary asset nodes."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, cast
from uuid import NAMESPACE_URL, uuid5

import pytest

from notees_gtk.core.api import AssetUploadResult, NoteesClient
from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.crypto import WorkspaceKeyCrypto, generate_workspace_key
from notees_gtk.core.protocol.features import system_class_uuid
from notees_gtk.core.protocol.models import new_envelope
from notees_gtk.core.recording import (
    PendingRecording,
    RecordingLibrary,
    bookmark_text,
    drain_recordings,
    format_bookmark_time,
    save_recording,
)
from notees_gtk.data.store import LocalStore

WS = "ws-recording"
ACTOR = "actor-recording"
PAGE = str(uuid5(NAMESPACE_URL, "notees-gtk/test/recording/page"))


def _uid(label: str) -> str:
    return str(uuid5(NAMESPACE_URL, f"notees-gtk/test/recording/{label}"))


class FakeAssetClient:
    def __init__(self) -> None:
        self.uploads: list[bytes] = []

    def post_asset(self, data: bytes, **kwargs: Any) -> AssetUploadResult:
        self.uploads.append(data)
        return AssetUploadResult(
            assetId=_uid(f"asset-{len(self.uploads)}"),
            hash=hashlib.sha256(data).hexdigest(),
            mimeType=kwargs["mime_type"],
            size=len(data),
            originalName=kwargs["filename"],
            refs=0,
            iv=kwargs["iv"],
            keyEpoch=kwargs["key_epoch"],
        )


def _store(tmp_path: Path) -> LocalStore:
    store = LocalStore(tmp_path / "recording.db")
    create = new_envelope(
        workspace_id=WS,
        actor_id=ACTOR,
        device_id="device-recording",
        op_type="object.create",
        payload={"objectId": PAGE, "parentId": None, "contentAst": [{"type": "text", "text": "Meeting"}]},
        clock=Clock("device-recording"),
    )
    store.apply_remote(create)
    return store


def test_bookmark_convention_preserves_minutes_and_labels() -> None:
    assert format_bookmark_time(754) == "12:34"
    assert bookmark_text(754, " Decision ") == "⚑ 12:34 Decision"
    assert bookmark_text(5) == "⚑ 0:05"
    with pytest.raises(ValueError, match="nonnegative"):
        format_bookmark_time(-1)


def test_pending_take_survives_restart_and_failed_upload(tmp_path: Path) -> None:
    library = RecordingLibrary(tmp_path / "takes")
    saved = library.save(
        workspace_id=WS,
        node_id=PAGE,
        filename="Recording.wav",
        mime_type="audio/wav",
        data=b"RIFF-test-audio",
        bookmarks=[{"seconds": 12, "label": "Decision"}],
    )

    restored = RecordingLibrary(tmp_path / "takes").pending()
    assert restored == [saved]
    assert restored[0].bookmarks == ({"seconds": 12, "label": "Decision"},)
    assert library.data(saved.id) == b"RIFF-test-audio"

    def fail(_record: PendingRecording, _data: bytes) -> None:
        raise ConnectionError("relay offline")

    assert drain_recordings(library, fail) == [(saved.id, "relay offline")]
    assert library.pending()[0].last_error == "relay offline"
    assert library.data(saved.id) == b"RIFF-test-audio"


def test_drain_never_uploads_another_workspaces_take(tmp_path: Path) -> None:
    """Switching workspaces must leave foreign audio pending instead of misattaching it."""
    library = RecordingLibrary(tmp_path / "takes")
    other = library.save(
        workspace_id="other-workspace",
        node_id=PAGE,
        filename="Other.wav",
        mime_type="audio/wav",
        data=b"other-audio",
        bookmarks=[],
    )
    calls: list[str] = []
    failures = drain_recordings(library, lambda record, _data: calls.append(record.id), workspace_id=WS)
    assert failures == []
    assert calls == []
    assert library.pending() == [other]
    assert library.data(other.id) == b"other-audio"


def test_successful_drain_creates_web_shaped_recording_graph(tmp_path: Path) -> None:
    library = RecordingLibrary(tmp_path / "takes")
    library.save(
        workspace_id=WS,
        node_id=PAGE,
        filename="Recording.wav",
        mime_type="audio/wav",
        data=b"RIFF-test-audio",
        bookmarks=[{"seconds": 12, "label": "Decision"}],
    )
    store = _store(tmp_path)
    client = FakeAssetClient()
    crypto = WorkspaceKeyCrypto(generate_workspace_key(), active_epoch=2)
    try:
        failures = drain_recordings(
            library,
            lambda pending, data: save_recording(
                cast(NoteesClient, client),
                store,
                crypto,
                workspace_id=WS,
                actor_id=ACTOR,
                device_id="device-recording",
                node_id=pending.node_id,
                filename=pending.filename,
                data=data,
                mime_type=pending.mime_type,
                bookmarks=list(pending.bookmarks),
                clock=Clock("device-recording"),
            ),
        )
        assert failures == []
        assert library.pending() == []
        assert len(client.uploads) == 1
        blocks = store.children(WS, PAGE)
        assert len(blocks) == 1
        audio_ref = json.loads(blocks[0].content)[0]
        asset_node = store.node(WS, audio_ref["assetId"])
        assert asset_node is not None
        assert asset_node.class_ids == (system_class_uuid("asset"),)
        markers = store.children(WS, asset_node.id)
        assert len(markers) == 1
        assert json.loads(markers[0].content) == [{"type": "text", "text": "⚑ 0:12 Decision"}]
        assert store.pending_outbox_count(WS) == 4
    finally:
        store.close()
