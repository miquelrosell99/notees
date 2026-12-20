"""Headless navigation, creation, quick-capture, and prefs helpers."""

from __future__ import annotations

from dataclasses import dataclass
from urllib.parse import urlparse
from uuid import UUID

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.protocol.models import RelayEnvelope, new_envelope

__all__ = [
    "DeepLinkTarget",
    "NavigationHistory",
    "ResponsiveLayout",
    "class_create_envelope",
    "deep_link_uri",
    "parse_deep_link",
    "object_create_envelope",
    "quick_capture_envelopes",
    "recently_opened",
    "responsive_layout",
]


@dataclass(frozen=True)
class DeepLinkTarget:
    """A validated native deep-link destination."""

    node_id: str
    workspace_id: str | None = None


@dataclass(frozen=True)
class ResponsiveLayout:
    """Width-driven chrome states; an unmeasured window keeps full chrome."""

    compact_navigation: bool = False
    compact_context: bool = False
    compact_chrome: bool = False
    narrow_chrome: bool = False


def responsive_layout(width: int) -> ResponsiveLayout:
    """Return the native shell's desktop, compact, and narrow states."""
    measured = width > 0
    return ResponsiveLayout(
        compact_navigation=measured and width < 900,
        compact_context=measured and width < 1200,
        compact_chrome=measured and width < 900,
        narrow_chrome=measured and width < 900,
    )


def deep_link_uri(workspace_id: str, node_id: str) -> str:
    """Build the canonical workspace-scoped native deep link."""
    return f"notees://workspace/{UUID(workspace_id)}/node/{UUID(node_id)}"


def parse_deep_link(uri: str) -> DeepLinkTarget | None:
    """Parse a native node link, rejecting non-UUID or unexpected paths."""
    parsed = urlparse(uri.strip())
    if parsed.scheme != "notees" or parsed.query or parsed.fragment:
        return None
    parts = [part for part in parsed.path.split("/") if part]
    if parsed.netloc == "node" and len(parts) == 1:
        try:
            return DeepLinkTarget(node_id=str(UUID(parts[0])))
        except ValueError:
            return None
    if parsed.netloc == "workspace" and len(parts) == 3 and parts[1] == "node":
        try:
            return DeepLinkTarget(workspace_id=str(UUID(parts[0])), node_id=str(UUID(parts[2])))
        except ValueError:
            return None
    return None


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
