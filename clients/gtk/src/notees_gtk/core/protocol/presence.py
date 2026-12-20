"""Ephemeral presence frame models (never persisted)."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

__all__ = ["PresenceClientFrame", "RemotePresence", "parse_remote_presence", "utf16_offsets"]


class PresenceClientFrame(BaseModel):
    """Client caret/typing frame; identity is stamped by the relay."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    type: Literal["presence"] = "presence"
    node_id: str | None = Field(alias="nodeId")
    anchor: int | None = Field(ge=0, le=10_000_000)
    head: int | None = Field(ge=0, le=10_000_000)
    typing: bool | None = None
    device_id: str | None = Field(default=None, alias="deviceId", min_length=1, max_length=64)


class RemotePresence(BaseModel):
    """Server-stamped ephemeral peer state."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    type: Literal["presence"]
    workspace_id: str = Field(alias="workspaceId")
    actor_id: str = Field(alias="actorId", min_length=1, max_length=64)
    user_id: str | None = Field(alias="userId")
    display_name: str | None = Field(alias="displayName", max_length=200)
    device_id: str = Field(alias="deviceId", min_length=1, max_length=64)
    node_id: str | None = Field(alias="nodeId")
    anchor: int | None = Field(ge=0, le=10_000_000)
    head: int | None = Field(ge=0, le=10_000_000)
    typing: bool | None = None
    left: bool | None = None
    at: int = Field(ge=0)


def parse_remote_presence(frame: Any) -> RemotePresence:
    """Validate one server frame without touching storage."""
    return RemotePresence.model_validate(frame)


def utf16_offsets(text: str, anchor: int, head: int) -> tuple[int, int]:
    """Convert Python code-point offsets to the wire's UTF-16 code units."""
    if not 0 <= anchor <= len(text) or not 0 <= head <= len(text):
        raise ValueError("caret offset is outside the text buffer")
    return len(text[:anchor].encode("utf-16-le")) // 2, len(text[:head].encode("utf-16-le")) // 2
