"""Headless navigation, creation, quick-capture, and prefs helpers."""

from __future__ import annotations

from dataclasses import dataclass

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.protocol.models import RelayEnvelope, new_envelope

__all__ = [
    "NavigationHistory",
    "class_create_envelope",
    "object_create_envelope",
    "quick_capture_envelopes",
    "recently_opened",
]


@dataclass
class NavigationHistory:
    """Back/forward node history with forward truncation on a new visit."""

    entries: tuple[str, ...] = ()
    index: int = -1

    def visit(self, node_id: str) -> None:
        if self.index >= 0 and self.entries[self.index] == node_id:
            return
        entries = (*self.entries[: self.index + 1], node_id)
        self.entries = entries
        self.index = len(entries) - 1

    def back(self) -> str | None:
        if self.index <= 0:
            return None
        self.index -= 1
        return self.entries[self.index]

    def forward(self) -> str | None:
        if self.index < 0 or self.index >= len(self.entries) - 1:
            return None
        self.index += 1
        return self.entries[self.index]


def recently_opened(
    favorites: tuple[str, ...], recents: tuple[str, ...], node_id: str, *, limit: int = 20
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Prepend one recent without duplicating it or changing favorites."""
    return favorites, (node_id, *(recent for recent in recents if recent != node_id))[:limit]


def object_create_envelope(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    title: str,
    clock: Clock,
    parent_id: str | None = None,
    embedded: bool = False,
) -> RelayEnvelope:
    """Create one ordinary page or embedded block."""
    node_id = new_uuid7()
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="object.create",
        payload={
            "objectId": node_id,
            "parentId": parent_id,
            "isEmbedded": embedded,
            "contentAst": [{"type": "text", "text": title.strip()}],
        },
        clock=clock,
        affected_node_ids=(node_id, parent_id) if parent_id is not None else (node_id,),
    )


def class_create_envelope(*, workspace_id: str, actor_id: str, device_id: str, title: str, clock: Clock) -> RelayEnvelope:
    """Create one root class with a text title."""
    class_id = new_uuid7()
    return new_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        op_type="class.create",
        payload={"classId": class_id, "contentAst": [{"type": "text", "text": title.strip()}]},
        clock=clock,
        affected_node_ids=(class_id,),
    )


def quick_capture_envelopes(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    parent_id: str,
    text: str,
    clock: Clock,
) -> list[RelayEnvelope]:
    """Create one ordered embedded block per nonempty input line."""
    lines = [line.strip() for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n") if line.strip()]
    envelopes: list[RelayEnvelope] = []
    previous_id: str | None = None
    for line in lines:
        node_id = new_uuid7()
        payload: dict[str, object] = {
            "objectId": node_id,
            "parentId": parent_id,
            "isEmbedded": True,
            "contentAst": [{"type": "text", "text": line}],
        }
        if previous_id is not None:
            payload["afterId"] = previous_id
        envelopes.append(
            new_envelope(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                op_type="object.create",
                payload=payload,
                clock=clock,
                affected_node_ids=(node_id, parent_id),
            )
        )
        previous_id = node_id
    return envelopes
