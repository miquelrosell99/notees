"""Regression pins for strict ephemeral presence frames and caret offsets."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from notees_gtk.core.protocol.presence import PresenceClientFrame, parse_remote_presence, utf16_offsets


def test_client_frame_requires_nullable_caret_fields_and_rejects_unknown_keys() -> None:
    with pytest.raises(ValidationError):
        PresenceClientFrame()
    with pytest.raises(ValidationError):
        PresenceClientFrame(nodeId=None, anchor=None, head=None, actorId="spoofed")
    frame = PresenceClientFrame(nodeId=None, anchor=None, head=None, deviceId="device")
    dumped = frame.model_dump(mode="json", by_alias=True)
    assert dumped == {
        "type": "presence",
        "nodeId": None,
        "anchor": None,
        "head": None,
        "typing": None,
        "deviceId": "device",
    }


def test_remote_frame_requires_server_identity_and_literal_type() -> None:
    frame = {
        "type": "presence",
        "workspaceId": "ws",
        "actorId": "actor",
        "userId": None,
        "displayName": "Peer",
        "deviceId": "device",
        "nodeId": None,
        "anchor": None,
        "head": None,
        "at": 1,
    }
    assert parse_remote_presence(frame).display_name == "Peer"
    with pytest.raises(ValidationError):
        parse_remote_presence({**frame, "type": "ops"})
    with pytest.raises(ValidationError):
        parse_remote_presence({key: value for key, value in frame.items() if key != "actorId"})


def test_utf16_offsets_match_web_caret_units_for_astral_text() -> None:
    assert utf16_offsets("a😀b", 0, 2) == (0, 3)
    assert utf16_offsets("a😀b", 3, 3) == (4, 4)
    with pytest.raises(ValueError, match="outside"):
        utf16_offsets("short", 0, 6)
